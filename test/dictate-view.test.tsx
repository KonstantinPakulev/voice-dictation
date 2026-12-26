// The composer's dictate button on page stand-ins: it renders, records and posts to the transcribe route, inserts the
// text with a space, and shows a short inline error when the microphone or transcription fails.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { type PageStandIns, pageStandIns } from "@earendil-works/pi-roam/v1/testing/page";
import type { ComposerButtonProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { waitFor } from "@testing-library/dom";
import voiceDictationWeb, { Dictate } from "../web.tsx";

class FakeMediaRecorder {
	static isTypeSupported(type: string): boolean {
		return type === "audio/webm;codecs=opus";
	}
	state: "inactive" | "recording" = "inactive";
	readonly mimeType: string;
	ondataavailable: ((event: { readonly data: Blob }) => void) | null = null;
	onstop: (() => void) | null = null;
	onerror: (() => void) | null = null;
	constructor(_stream: unknown, options?: { readonly mimeType?: string }) {
		this.mimeType = options?.mimeType ?? "";
	}
	start(): void {
		this.state = "recording";
	}
	stop(): void {
		if (this.state === "inactive") return;
		this.state = "inactive";
		this.ondataavailable?.({ data: new Blob(["recorded"], { type: this.mimeType }) });
		this.onstop?.();
	}
}

type FetchCall = { readonly url: string; readonly init: RequestInit };

function stopTrack(): void {
	tracksStopped += 1;
}

let page: PageStandIns;
let originalFetch: typeof fetch;
let originalMediaRecorder: unknown;
let fetchCalls: FetchCall[];
let inserted: string[];
let focused: number;
let tracksStopped: number;
let getUserMedia: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
let constraintsSeen: MediaStreamConstraints[];
let fetchAnswer: () => Promise<Response>;

const where = {} as ComposerButtonProps["where"];

beforeEach(async () => {
	originalFetch = globalThis.fetch;
	originalMediaRecorder = (globalThis as { MediaRecorder?: unknown }).MediaRecorder;
	fetchCalls = [];
	inserted = [];
	focused = 0;
	tracksStopped = 0;
	constraintsSeen = [];
	globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
		fetchCalls.push({ url: String(input), init: init ?? {} });
		return fetchAnswer();
	}) as typeof fetch;
	(globalThis as { MediaRecorder?: unknown }).MediaRecorder = FakeMediaRecorder;
	fetchAnswer = () =>
		Promise.resolve({ ok: true, status: 200, json: async () => ({ text: "  hello world  " }) } as Response);
	page = await pageStandIns(
		{
			builtIns: ["things", "transcript", "preferences"],
			facets: [{ name: "voice-dictation", facet: voiceDictationWeb }],
			address: "/",
		},
		context,
	);
	getUserMedia = async (constraints) => {
		constraintsSeen.push(constraints);
		return { getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream;
	};
	Object.defineProperty(globalThis.navigator, "mediaDevices", {
		value: {
			getUserMedia: (constraints: MediaStreamConstraints) => getUserMedia(constraints),
		},
		configurable: true,
	});
});

afterEach(async () => {
	globalThis.fetch = originalFetch;
	if (originalMediaRecorder === undefined) {
		delete (globalThis as { MediaRecorder?: unknown }).MediaRecorder;
	} else {
		(globalThis as { MediaRecorder?: unknown }).MediaRecorder = originalMediaRecorder;
	}
	await page?.close(context);
});

function renderDictate() {
	page.render(
		<Dictate
			focus={() => {
				focused += 1;
			}}
			insert={(value) => {
				if (typeof value === "string") inserted.push(value);
			}}
			where={where}
		/>,
	);
}

describe("the dictate composer button", () => {
	it("renders an accessible dictate button", async () => {
		renderDictate();
		await page.screen.findByRole("button", { name: "Dictate" });
		assert.deepEqual(page.errors, []);
	});

	it("records, posts the audio and inserts the transcribed text with a space", async () => {
		renderDictate();
		await page.user.click(await page.screen.findByRole("button", { name: "Dictate" }));
		await page.screen.findByRole("button", { name: "Stop dictating" });
		assert.deepEqual(constraintsSeen, [{ audio: true }]);
		assert.equal(tracksStopped, 0);

		await page.user.click(await page.screen.findByRole("button", { name: "Stop dictating" }));
		await waitFor(() => assert.equal(inserted.length, 1));
		assert.equal(inserted[0], "hello world ");
		assert.equal(focused, 1);
		assert.equal(tracksStopped, 1);
		assert.equal(fetchCalls.length, 1);
		const call = fetchCalls[0]!;
		assert.equal(call.url, "/x/voice-dictation/transcribe?language=ru");
		assert.equal(call.init.method, "POST");
		assert.deepEqual(call.init.headers, { "content-type": "audio/webm;codecs=opus" });
		assert.ok(call.init.body instanceof Blob);
		assert.equal((call.init.body as Blob).type, "audio/webm;codecs=opus");
		assert.ok(call.init.signal instanceof AbortSignal);
		await page.screen.findByRole("button", { name: "Dictate" });
		assert.deepEqual(page.errors, []);
	});

	it("shows an inline error when the microphone fails, cleared on the next start", async () => {
		getUserMedia = async () => {
			throw new Error("denied");
		};
		renderDictate();
		await page.user.click(await page.screen.findByRole("button", { name: "Dictate" }));
		await page.screen.findByText("Couldn't use the microphone.");
		await page.screen.findByRole("button", { name: "Dictate" });
		assert.equal(fetchCalls.length, 0);

		getUserMedia = async () => ({ getTracks: () => [{ stop: stopTrack }] }) as unknown as MediaStream;
		await page.user.click(await page.screen.findByRole("button", { name: "Dictate" }));
		await page.screen.findByRole("button", { name: "Stop dictating" });
		assert.equal(page.screen.queryByText("Couldn't use the microphone."), null);
		await page.user.click(await page.screen.findByRole("button", { name: "Stop dictating" }));
		await waitFor(() => assert.equal(inserted.length, 1));
		assert.deepEqual(page.errors, []);
	});

	it("shows an inline error when the transcription fails", async () => {
		fetchAnswer = () =>
			Promise.resolve({ ok: false, status: 502, json: async () => ({ error: "down" }) } as Response);
		renderDictate();
		await page.user.click(await page.screen.findByRole("button", { name: "Dictate" }));
		await page.screen.findByRole("button", { name: "Stop dictating" });
		await page.user.click(await page.screen.findByRole("button", { name: "Stop dictating" }));
		await page.screen.findByText("Transcription failed.");
		assert.equal(inserted.length, 0);
		await page.screen.findByRole("button", { name: "Dictate" });
		assert.deepEqual(page.errors, []);
	});
});
