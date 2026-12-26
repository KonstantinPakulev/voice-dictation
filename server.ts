// The voice dictation server facet: the transcribe route forwarding audio to a local Speaches server, its config file
// (`voice-dictation.json`) and its preferences.

import {
	BACKGROUND_CONTEXT,
	contribute,
	defineFacet,
	obj,
	opt,
	reportError,
	type Static,
	str,
} from "@earendil-works/pi-roam/v1";
import {
	ConfigFiles,
	type ConfigState,
	configFile,
	defineConfigFile,
	Http,
	type HttpRequest,
	type HttpResponse,
	type ServerConfig,
	ServerRuntime,
} from "@earendil-works/pi-roam/v1/server";
import { Preferences } from "@earendil-works/pi-roam/v1/server/preferences";
import { voiceDictationPlugin } from "./plugin.ts";
import { LanguagePreference, PromptPreference } from "./preferences.ts";

/** Largest audio body accepted, in bytes. */
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
/** How long a transcription request may take. */
const SPEACHES_TIMEOUT_MS = 60_000;
const DEFAULT_SPEACHES_URL = "http://127.0.0.1:8001";
const DEFAULT_MODEL = "deepdml/faster-whisper-large-v3-turbo-ct2";
const LANGUAGE = /^[a-z]{2,3}$/;
const PROMPT_MAX = 500;

const ConfigSchema = obj({
	speachesUrl: opt(str({ pattern: "^https?://" })),
	model: opt(str()),
});

type VoiceDictationConfig = Static<typeof ConfigSchema>;

/** This Pi's `voice-dictation.json`: the Speaches server's address and the model to transcribe with. */
export const VoiceDictationFile = defineConfigFile({
	name: "voice-dictation.json",
	format: "json",
	schema: ConfigSchema,
	display: {},
	reporters: [voiceDictationPlugin.id("config")],
});

const CONFIG_REPORTER = voiceDictationPlugin.id("config");

/** What a transcribe request runs with; tests may use a smaller limit or a stand-in fetch. */
export type TranscribeOptions = {
	readonly limit?: number;
	readonly fetch?: typeof fetch;
};

export default defineFacet((host, self) => {
	self.contribute(Preferences, [LanguagePreference, PromptPreference]);
	self.contribute(ConfigFiles, [VoiceDictationFile]);
	contribute(host, CONFIG_REPORTER, (own) => {
		const file = configFile(own, VoiceDictationFile);
		own.on(own.follow(file.attach), ({ value: state }) => {
			file.report({ generation: state.generation, reporter: CONFIG_REPORTER, entries: [] });
		});
	});
	contribute(host, voiceDictationPlugin.id("transcribe"), (own) => {
		const runtime = own.registry(ServerRuntime);
		own.contribute(Http, {
			routes: {
				[`POST ${voiceDictationPlugin.route("transcribe")}`]: {
					handler: (request) => transcribe(request, runtime.value.config),
				},
			},
		});
	});
});

/** The transcribe route: forwards the request body to Speaches and answers `{ text }`. */
export async function transcribe(
	request: HttpRequest,
	config: ServerConfig,
	options: TranscribeOptions = {},
): Promise<HttpResponse> {
	const mediaType = (request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
	const filename = filenameOf(mediaType);
	if (filename === undefined) return failure(400, "unsupported audio type");

	const language = request.query.get("language");
	if (language !== null && !LANGUAGE.test(language)) return failure(400, "invalid language");
	const prompt = request.query.get("prompt");
	if (prompt !== null && [...prompt].length > PROMPT_MAX) return failure(400, "prompt too long");
	const partial = request.query.get("partial");
	if (partial !== null && partial !== "" && partial !== "1") return failure(400, "invalid partial");

	const resolved = resolveConfig(config.state(VoiceDictationFile));
	if (resolved === undefined) {
		reportError("voice-dictation: speachesUrl is no http or https URL", new Error("invalid configuration"));
		return failure(500, "invalid configuration");
	}

	const limit = options.limit ?? MAX_AUDIO_BYTES;
	const chunks: Uint8Array[] = [];
	let total = 0;
	for await (const chunk of request.body(limit)) {
		chunks.push(chunk);
		total += chunk.byteLength;
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}

	const form = new FormData();
	form.set("file", new Blob([bytes], { type: mediaType }), filename);
	form.set("model", resolved.model);
	if (language !== null && language !== "") form.set("language", language);
	if (prompt !== null && prompt !== "") form.set("prompt", prompt);
	// A partial window is short and often starts or ends in silence: let Speaches cut silent parts.
	if (partial === "1") form.set("vad_filter", "true");

	const endpoint = `${resolved.speachesUrl.replace(/\/+$/, "")}/v1/audio/transcriptions`;
	const send = options.fetch ?? fetch;
	let response: Response;
	try {
		response = await send(endpoint, {
			method: "POST",
			body: form,
			signal: AbortSignal.timeout(SPEACHES_TIMEOUT_MS),
		});
	} catch (error) {
		reportError("voice-dictation: the transcription request to Speaches failed", error, BACKGROUND_CONTEXT);
		const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
		return failure(502, timedOut ? "transcription server timed out" : "transcription server unavailable");
	}
	if (!response.ok) {
		const detail = shortError(await response.text().catch(() => ""));
		reportError(
			`voice-dictation: Speaches answered ${response.status}`,
			new Error(detail === "" ? "no details" : detail),
			BACKGROUND_CONTEXT,
		);
		return failure(502, detail === "" ? `transcription server answered ${response.status}` : detail);
	}
	let body: unknown;
	try {
		body = await response.json();
	} catch (error) {
		reportError("voice-dictation: Speaches answered with invalid JSON", error, BACKGROUND_CONTEXT);
		return failure(502, "invalid transcription response");
	}
	const text = typeof body === "object" && body !== null ? (body as { readonly text?: unknown }).text : undefined;
	if (typeof text !== "string") {
		reportError("voice-dictation: Speaches answered without text", new Error("missing text"));
		return failure(502, "invalid transcription response");
	}
	return { kind: "json", value: { text } };
}

/** The multipart filename for a media type, or `undefined` when the type is not audio. */
function filenameOf(mediaType: string): string | undefined {
	if (mediaType === "audio/webm") return "audio.webm";
	if (mediaType === "audio/mp4") return "audio.mp4";
	return mediaType.startsWith("audio/") && mediaType.length > "audio/".length ? "audio.bin" : undefined;
}

/** A short error answer: JSON `{ error }` with the status. */
function failure(status: number, error: string): HttpResponse {
	return { kind: "json", status, value: { error } };
}

/** The effective configuration: defaults, then the Pi's file, then the device policy's. */
function resolveConfig(
	state: ConfigState<VoiceDictationConfig, VoiceDictationConfig> | undefined,
): { readonly speachesUrl: string; readonly model: string } | undefined {
	let speachesUrl = DEFAULT_SPEACHES_URL;
	let model = DEFAULT_MODEL;
	for (const layer of [state?.layers.pi, state?.layers.admin]) {
		const value = layer?.kind === "read" ? layer.value : layer?.kind === "unreadable" ? layer.held?.value : undefined;
		if (value?.speachesUrl !== undefined && value.speachesUrl !== "") speachesUrl = value.speachesUrl;
		if (value?.model !== undefined && value.model !== "") model = value.model;
	}
	if (!isHttpUrl(speachesUrl)) return undefined;
	return { speachesUrl, model };
}

function isHttpUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return url.protocol === "http:" || url.protocol === "https:";
	} catch {
		return false;
	}
}

/** One line of an upstream failure, stripped of markup and control characters and cut short. */
function shortError(text: string): string {
	const clean = [...text.replace(/<[^>]*>/g, " ")]
		.map((char) => {
			const code = char.codePointAt(0) ?? 0;
			return code < 32 || code === 127 ? " " : char;
		})
		.join("")
		.replace(/\s+/g, " ")
		.trim();
	if (clean.length <= 160) return clean;
	return `${clean.slice(0, 157)}…`;
}
