// The composer's dictate button on page stand-ins: it renders, records and posts to the transcribe route, inserts the
// text with a space, shows a short inline error when the microphone or transcription fails, and puts the live
// transcript into the composer field while recording, replacing it as hypotheses change.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Composer } from "@earendil-works/elanor-react";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { type PageStandIns, pageStandIns } from "@earendil-works/pi-roam/v1/testing/page";
import type { ComposerButtonProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { waitFor } from "@testing-library/dom";
import voiceDictationWeb, { Dictate, previewTail, ToggleDictation, tokensOf } from "../web.tsx";

type Actions = ReturnType<typeof Composer.useActions>;

let capturedActions: Actions | undefined;

function Capture() {
	capturedActions = Composer.useActions();
	return null;
}

function toText(value: readonly unknown[]): string {
	return value.map((segment) => (typeof segment === "string" ? segment : "")).join("");
}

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
		lastRecorder = this;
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
	emit(): void {
		this.ondataavailable?.({ data: new Blob(["chunk"], { type: this.mimeType }) });
	}
}

let lastRecorder: FakeMediaRecorder | undefined;

type FetchCall = { readonly url: string; readonly init: RequestInit };

function stopTrack(): void {
	tracksStopped += 1;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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
let submitted: string[];

const where = {} as ComposerButtonProps["where"];

beforeEach(async () => {
	originalFetch = globalThis.fetch;
	originalMediaRecorder = (globalThis as { MediaRecorder?: unknown }).MediaRecorder;
	capturedActions = undefined;
	lastRecorder = undefined;
	fetchCalls = [];
	inserted = [];
	submitted = [];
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
		<div data-composer="">
			<Composer.Root toText={toText} onSubmit={(value) => submitted.push(toText(value as readonly unknown[]))}>
				<Capture />
				<Composer.Prompt placeholder="message" />
				<Dictate
					focus={() => {
						focused += 1;
					}}
					insert={(value) => {
						if (typeof value === "string") inserted.push(value);
					}}
					where={where}
				/>
			</Composer.Root>
			<button type="button" data-composer-send="">
				Send
			</button>
		</div>,
	);
}

const composerText = () => toText((capturedActions?.getValue() ?? []) as readonly unknown[]).trim();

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
		await waitFor(() => assert.equal(composerText(), "hello world"));
		assert.equal(focused, 1);
		assert.equal(tracksStopped, 1);
		assert.equal(fetchCalls.length, 1);
		const call = fetchCalls[0]!;
		assert.equal(call.url, "/x/voice-dictation/transcribe?language=en");
		assert.equal(call.init.method, "POST");
		assert.deepEqual(call.init.headers, { "content-type": "audio/webm;codecs=opus" });
		assert.ok(call.init.body instanceof Blob);
		assert.equal((call.init.body as Blob).type, "audio/webm;codecs=opus");
		assert.ok(call.init.signal instanceof AbortSignal);
		await page.screen.findByRole("button", { name: "Dictate" });
		assert.deepEqual(page.errors, []);
	});

	it("puts the focus into the field at its end when recording starts", async () => {
		renderDictate();
		await page.user.click(await page.screen.findByRole("button", { name: "Dictate" }));
		await page.screen.findByRole("button", { name: "Stop dictating" });
		assert.equal(document.activeElement?.getAttribute("contenteditable"), "true");
		await page.user.click(await page.screen.findByRole("button", { name: "Stop dictating" }));
		await waitFor(() => assert.equal(composerText(), "hello world"));
	});

	it("shows the live transcript in the field while recording, revising it and replacing it with the final text", async () => {
		const answers = ["Hello", "Hello, this is", "Hello, this is a test."];
		fetchAnswer = () =>
			Promise.resolve({
				ok: true,
				status: 200,
				json: async () => ({ text: answers.shift() ?? "" }),
			} as Response);
		renderDictate();
		await page.user.click(await page.screen.findByRole("button", { name: "Dictate" }));
		await page.screen.findByRole("button", { name: "Stop dictating" });
		assert.ok(lastRecorder !== undefined);
		lastRecorder.emit();
		await sleep(1400);
		assert.equal(fetchCalls.length, 1);
		assert.match(fetchCalls[0]!.url, /partial=1/);
		assert.equal(composerText(), "Hello");

		lastRecorder.emit();
		await sleep(1400);
		assert.equal(fetchCalls.length, 2);
		assert.equal(composerText(), "Hello, this is");

		await page.user.click(await page.screen.findByRole("button", { name: "Stop dictating" }));
		await waitFor(() => assert.equal(composerText(), "Hello, this is a test."));
		assert.equal(fetchCalls.length, 3);
		assert.doesNotMatch(fetchCalls[2]!.url, /partial=1/);
		assert.deepEqual(page.errors, []);
	});

	it("sends on plain Enter and keeps Shift+Enter as a line break", async () => {
		renderDictate();
		const field = await page.screen.findByRole("textbox");
		capturedActions?.insert("hello", { space: true });
		field.dispatchEvent(
			new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }),
		);
		await sleep(20);
		assert.equal(submitted.length, 0);
		field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		await waitFor(() => assert.equal(submitted.length, 1));
		assert.equal(submitted[0], "hello");
		assert.deepEqual(page.errors, []);
	});

	it("stops recording and sends on plain Enter while dictating", async () => {
		fetchAnswer = () =>
			Promise.resolve({ ok: true, status: 200, json: async () => ({ text: "Final words" }) } as Response);
		renderDictate();
		await page.user.click(await page.screen.findByRole("button", { name: "Dictate" }));
		await page.screen.findByRole("button", { name: "Stop dictating" });
		await sleep(20);
		const field = await page.screen.findByRole("textbox");
		field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		await page.screen.findByRole("button", { name: "Dictate" });
		await waitFor(() => assert.equal(submitted.length, 1));
		assert.equal(submitted[0], "Final words");
		assert.deepEqual(page.errors, []);
	});

	it("stops recording and sends the final transcript when Send is pressed while dictating", async () => {
		fetchAnswer = () =>
			Promise.resolve({ ok: true, status: 200, json: async () => ({ text: "Final words" }) } as Response);
		renderDictate();
		await page.user.click(await page.screen.findByRole("button", { name: "Dictate" }));
		await page.screen.findByRole("button", { name: "Stop dictating" });
		await page.user.click(page.screen.getByRole("button", { name: "Send" }));
		await page.screen.findByRole("button", { name: "Dictate" });
		await waitFor(() => assert.equal(submitted.length, 1));
		assert.equal(submitted[0], "Final words");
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
		await waitFor(() => assert.equal(composerText(), "hello world"));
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
		assert.equal(composerText(), "");
		await page.screen.findByRole("button", { name: "Dictate" });
		assert.deepEqual(page.errors, []);
	});

	it("splits a transcript into words and cuts a preview tail", () => {
		assert.deepEqual(tokensOf("  Hello, world.  "), ["Hello,", "world."]);
		assert.equal(previewTail("  hello there  "), "hello there");
		assert.equal(previewTail("one two three four", 12), "…three four");
		assert.deepEqual(ToggleDictation.keys, [
			{ key: "alt+[Space]", platform: "mac" },
			{ key: "ctrl+alt+[Space]", platform: "other" },
		]);
	});
});
