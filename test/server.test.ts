// The voice dictation server facet on a real server: its route forwards the audio and fields to a fake Speaches
// server, re-reads voice-dictation.json per request, rejects bad queries and unauthenticated calls, and answers 502 when
// Speaches fails; the body cap refuses an oversized request with 413.

import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { HttpFailure, type HttpRequest, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { owner, standInConfig, type TestServer, testServer } from "@earendil-works/pi-roam/v1/testing";
import { voiceDictationPlugin } from "../plugin.ts";
import { MAX_AUDIO_BYTES, transcribe, VoiceDictationFile } from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const PATH = voiceDictationPlugin.route("transcribe");
const SOURCES = ["package.json", "plugin.json", "plugin.ts", "preferences.ts", "server.ts", "web.tsx", "messages.ts"];

let pluginDir: string;

before(async () => {
	pluginDir = await mkdtemp(join(tmpdir(), "voice-dictation-plugin-"));
	for (const file of SOURCES) await copyFile(join(ROOT, file), join(pluginDir, file));
});

after(async () => {
	await rm(pluginDir, { recursive: true, force: true });
});

type Captured = { readonly url: string; readonly contentType: string; readonly body: Buffer };

/** A fake Speaches server on loopback, recording every request it receives. */
async function fakeSpeaches(
	answer: (captured: Captured) => { readonly status?: number; readonly body: string },
): Promise<{ readonly url: string; readonly requests: Captured[]; close(): Promise<void> }> {
	const requests: Captured[] = [];
	const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(Buffer.from(chunk));
		const captured: Captured = {
			url: request.url ?? "",
			contentType: String(request.headers["content-type"] ?? ""),
			body: Buffer.concat(chunks),
		};
		requests.push(captured);
		const reply = answer(captured);
		response.writeHead(reply.status ?? 200, { "content-type": "application/json" });
		response.end(reply.body);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("fake Speaches has no port");
	return {
		url: `http://127.0.0.1:${address.port}`,
		requests,
		close: () =>
			new Promise<void>((resolve, reject) => {
				server.close((error) => (error === undefined ? resolve() : reject(error)));
				server.closeAllConnections();
			}),
	};
}

/** Writes voice-dictation.json and waits for the config reader to read it. */
async function configure(server: TestServer, config: Record<string, unknown>): Promise<void> {
	await writeFile(join(server.dataDir, "voice-dictation.json"), JSON.stringify(config));
	const runtime = (await server.host.registry(ServerRuntime, context)).value;
	await runtime.config.reconcile(context);
}

/** Posts audio to the transcribe route, signed in with `token` when given. */
function send(
	server: TestServer,
	token: string | undefined,
	audio: Uint8Array,
	contentType: string,
	query = "",
): Promise<Response> {
	const headers: Record<string, string> = { "content-type": contentType };
	if (token !== undefined) headers.authorization = `Bearer ${token}`;
	const body = new Uint8Array(audio.byteLength);
	body.set(audio);
	return fetch(`http://127.0.0.1:${server.port}${PATH}${query}`, {
		method: "POST",
		headers,
		body,
	});
}

/** Reads a multipart body as the form it carries. */
async function formOf(captured: Captured): Promise<FormData> {
	const request = new Request("http://127.0.0.1/", {
		method: "POST",
		headers: { "content-type": captured.contentType },
		body: new Uint8Array(captured.body),
	});
	return request.formData();
}

describe("the transcribe route", () => {
	let t: TestServer;
	let token: string;

	beforeEach(async () => {
		t = await testServer({ plugins: [pluginDir] }, context);
		token = t.token(await owner(t, context));
	});

	afterEach(async () => {
		await t?.close(context);
	});

	it("forwards the audio and fields to Speaches and answers its text", async () => {
		const speaches = await fakeSpeaches(() => ({ body: JSON.stringify({ text: "hello there" }) }));
		try {
			await configure(t, { speachesUrl: speaches.url });
			const audio = new Uint8Array([1, 2, 3, 4]);
			const response = await send(
				t,
				token,
				audio,
				"audio/webm;codecs=opus",
				"?language=ru&prompt=Names%20and%20terms",
			);
			assert.equal(response.status, 200);
			assert.deepEqual(await response.json(), { text: "hello there" });

			assert.equal(speaches.requests.length, 1);
			const captured = speaches.requests[0]!;
			assert.equal(captured.url, "/v1/audio/transcriptions");
			assert.match(captured.contentType, /^multipart\/form-data; boundary=/);
			const form = await formOf(captured);
			assert.equal(form.get("model"), "deepdml/faster-whisper-large-v3-turbo-ct2");
			assert.equal(form.get("language"), "ru");
			assert.equal(form.get("prompt"), "Names and terms");
			assert.equal(form.get("vad_filter"), null);
			const file = form.get("file");
			assert.ok(file instanceof File);
			assert.equal(file.name, "audio.webm");
			assert.deepEqual(new Uint8Array(await file.arrayBuffer()), audio);

			// A partial preview asks Speaches to cut silence from the short window.
			const partial = await send(t, token, audio, "audio/webm", "?partial=1");
			assert.equal(partial.status, 200);
			const partialForm = await formOf(speaches.requests[1]!);
			assert.equal(partialForm.get("vad_filter"), "true");
		} finally {
			await speaches.close();
		}
	});

	it("reads voice-dictation.json again on the next request", async () => {
		const first = await fakeSpeaches(() => ({ body: JSON.stringify({ text: "first" }) }));
		const second = await fakeSpeaches(() => ({ body: JSON.stringify({ text: "second" }) }));
		try {
			await configure(t, { speachesUrl: first.url, model: "my-model" });
			const one = await send(t, token, new Uint8Array([1]), "audio/mp4");
			assert.equal(one.status, 200);
			assert.deepEqual(await one.json(), { text: "first" });
			const formOne = await formOf(first.requests[0]!);
			assert.equal(formOne.get("model"), "my-model");
			const fileOne = formOne.get("file");
			assert.ok(fileOne instanceof File);
			assert.equal(fileOne.name, "audio.mp4");

			await configure(t, { speachesUrl: second.url });
			const two = await send(t, token, new Uint8Array([2]), "audio/ogg");
			assert.equal(two.status, 200);
			assert.deepEqual(await two.json(), { text: "second" });
			const formTwo = await formOf(second.requests[0]!);
			assert.equal(formTwo.get("model"), "deepdml/faster-whisper-large-v3-turbo-ct2");
			const fileTwo = formTwo.get("file");
			assert.ok(fileTwo instanceof File);
			assert.equal(fileTwo.name, "audio.bin");
		} finally {
			await first.close();
			await second.close();
		}
	});

	it("refuses unauthenticated calls, bad queries and non-audio bodies", async () => {
		const unauthenticated = await send(t, undefined, new Uint8Array([1]), "audio/webm");
		assert.equal(unauthenticated.status, 401);

		const badLanguage = await send(t, token, new Uint8Array([1]), "audio/webm", "?language=english");
		assert.equal(badLanguage.status, 400);

		const longPrompt = await send(t, token, new Uint8Array([1]), "audio/webm", `?prompt=${"a".repeat(501)}`);
		assert.equal(longPrompt.status, 400);

		const badType = await send(t, token, new Uint8Array([1]), "text/plain");
		assert.equal(badType.status, 400);

		const badPartial = await send(t, token, new Uint8Array([1]), "audio/webm", "?partial=yes");
		assert.equal(badPartial.status, 400);
	});

	it("answers 502 when Speaches is down or fails, without leaking details", async () => {
		const gone = await fakeSpeaches(() => ({ body: "{}" }));
		const deadUrl = gone.url;
		await gone.close();
		await configure(t, { speachesUrl: deadUrl });
		const down = await send(t, token, new Uint8Array([1]), "audio/webm");
		assert.equal(down.status, 502);
		const downBody = (await down.json()) as { error?: unknown };
		assert.equal(typeof downBody.error, "string");
		assert.ok((downBody.error as string).length > 0);
		assert.ok(!/\n|\bat\s+\S+\s*\(/.test(downBody.error as string), "no stack leaked");

		const failing = await fakeSpeaches(() => ({
			status: 500,
			body: "<html>internal error\n  at secret (/srv/speaches.js:1:1)</html>",
		}));
		try {
			await configure(t, { speachesUrl: failing.url });
			const failed = await send(t, token, new Uint8Array([1]), "audio/webm");
			assert.equal(failed.status, 502);
			const failedBody = (await failed.json()) as { error?: unknown };
			assert.equal(typeof failedBody.error, "string");
			assert.match(failedBody.error as string, /internal error/);
			assert.ok(!/\n|<[a-z]/i.test(failedBody.error as string), "sanitized message");
		} finally {
			await failing.close();
		}
	});

	it("reads the config file's declared schema", () => {
		assert.equal(VoiceDictationFile.name, "voice-dictation.json");
	});
});

/** A stand-in request over `bytes`, enforcing `request.body(limit)` as the router does. */
function fakeRequest(bytes: Uint8Array, contentType: string): HttpRequest {
	return {
		method: "POST",
		path: PATH,
		params: {},
		query: new URLSearchParams(),
		headers: new Headers({ "content-type": contentType }),
		body: async function* (limit = 1024 * 1024) {
			if (bytes.byteLength > limit) throw new HttpFailure(413, `the body is larger than ${limit} bytes`);
			yield bytes;
		},
	} as unknown as HttpRequest;
}

it("rejects an oversized body with 413 (through the route helper's limit)", async () => {
	assert.equal(MAX_AUDIO_BYTES, 25 * 1024 * 1024);
	await assert.rejects(
		transcribe(fakeRequest(new Uint8Array(5), "audio/webm"), standInConfig(), { limit: 4 }),
		(error: unknown) => error instanceof HttpFailure && error.status === 413,
	);
});
