// The voice dictation page facet: the composer's dictate button and the preferences' rows.

import { Composer, IconButton } from "@earendil-works/elanor-react";
import { defineFacet, SIGN_IN_STORAGE } from "@earendil-works/pi-roam/v1";
import {
	type Command,
	command,
	ErrorLine,
	StopCircleIcon,
	useAction,
	useCommand,
	useMessages,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import {
	PreferenceChoice,
	type PreferenceControlProps,
	preferenceView,
	usePreference,
} from "@earendil-works/pi-roam/v1/web/preferences";
import { type ComposerButtonProps, composerPart } from "@earendil-works/pi-roam/v1/web/transcript";
import { useCallback, useEffect, useRef, useState } from "react";
import { messages } from "./messages.ts";
import { voiceDictationPlugin } from "./plugin.ts";
import { type DictationLanguage, LanguagePreference, PromptPreference } from "./preferences.ts";

/** How long a recording stops itself, in milliseconds. */
const MAX_RECORDING_MS = 120_000;
/** How long a transcription request may take, in milliseconds. */
const TRANSCRIBE_TIMEOUT_MS = 60_000;
/** How often the recorder delivers a chunk, in milliseconds. */
const CHUNK_MS = 500;
/** How often a partial transcription of the recent audio is asked for, in milliseconds. */
const PARTIAL_STEP_MS = 1200;
/** Up to how long a recording asks for partial transcriptions, in milliseconds. */
const PARTIAL_MAX_MS = 60_000;
/** How long a partial transcription request may take, in milliseconds. */
const PARTIAL_TIMEOUT_MS = 15_000;
/** The recording formats to try, in order. */
const RECORDER_MIMES = ["audio/webm;codecs=opus", "audio/mp4"] as const;

type Phase = "idle" | "requesting" | "recording" | "transcribing";
type ErrorKind = "microphone" | "recorder" | "transcribe";
type Failure = { readonly kind: ErrorKind; readonly detail?: string };
/** The transcript the button currently holds in the composer field, and the snapshots that let it replace it. */
type Live = {
	readonly placed: boolean;
	readonly degraded: boolean;
	readonly prefix: string | undefined;
	readonly expected: string | undefined;
	readonly text: string;
};

function freshLive(): Live {
	return { placed: false, degraded: false, prefix: undefined, expected: undefined, text: "" };
}

const ERROR_MESSAGES: Readonly<Record<ErrorKind, "errorMicrophone" | "errorRecorder" | "errorTranscribe">> = {
	microphone: "errorMicrophone",
	recorder: "errorRecorder",
	transcribe: "errorTranscribe",
};

/** The command that toggles dictation (in ⌘K, and on Option+Space on Apple devices, Ctrl+Alt+Space elsewhere). */
export const ToggleDictation: Command = {
	id: voiceDictationPlugin.id("toggle"),
	title: messages.message("commandTitle"),
	searchTerms: [messages.message("commandSearch")],
	keys: [
		{ key: "alt+[Space]", platform: "mac" },
		{ key: "ctrl+alt+[Space]", platform: "other" },
	],
};

export default defineFacet((_host, self) => {
	composerPart(self, {
		slot: "controls",
		part: voiceDictationPlugin.id("dictate"),
		component: Dictate,
	});
	command(self, ToggleDictation);
	preferenceView(self, {
		preference: LanguagePreference,
		title: messages.message("languageTitle"),
		group: messages.message("group"),
		description: messages.message("languageDescription"),
		component: LanguagePicker,
	});
	preferenceView(self, {
		preference: PromptPreference,
		title: messages.message("promptTitle"),
		group: messages.message("group"),
		description: messages.message("promptDescription"),
		component: PromptEditor,
	});
});

/** The composer's dictate button: records, transcribes and inserts the text at the caret. */
export function Dictate({ focus }: ComposerButtonProps) {
	const { t } = useMessages(messages);
	const [language] = usePreference(LanguagePreference);
	const [prompt] = usePreference(PromptPreference);
	const [phase, setPhase] = useState<Phase>("idle");
	const [error, setError] = useState<Failure | undefined>(undefined);
	const [elapsed, setElapsed] = useState(0);
	const [preview, setPreview] = useState("");
	const recorderRef = useRef<MediaRecorder | null>(null);
	const streamRef = useRef<MediaStream | null>(null);
	const chunksRef = useRef<Blob[]>([]);
	const mimeRef = useRef<string>("audio/webm");
	const recordingRef = useRef(false);
	const partialSeqRef = useRef(0);
	const partialInFlightRef = useRef(false);
	const partialSentRef = useRef(0);
	const startedAtRef = useRef(0);
	const liveRef = useRef<Live>(freshLive());
	const rootRef = useRef<HTMLSpanElement | null>(null);
	const pendingSendRef = useRef(false);
	const actions = Composer.useActions();
	const runRef = useRef(0);
	const aliveRef = useRef(true);

	const releaseStream = useCallback(() => {
		const stream = streamRef.current;
		streamRef.current = null;
		if (stream === null) return;
		for (const track of stream.getTracks()) track.stop();
	}, []);

	const clearRecorder = useCallback(() => {
		const recorder = recorderRef.current;
		recorderRef.current = null;
		if (recorder === null) return;
		recorder.ondataavailable = null;
		recorder.onstop = null;
		recorder.onerror = null;
		if (recorder.state !== "inactive") {
			try {
				recorder.stop();
			} catch {
				// Already stopped or unsupported: nothing to release.
			}
		}
	}, []);

	useEffect(() => {
		aliveRef.current = true;
		return () => {
			aliveRef.current = false;
			recordingRef.current = false;
			runRef.current += 1;
			clearRecorder();
			releaseStream();
			chunksRef.current = [];
			liveRef.current = freshLive();
			pendingSendRef.current = false;
		};
	}, [clearRecorder, releaseStream]);

	useEffect(() => {
		if (phase !== "recording") {
			setElapsed(0);
			return;
		}
		const timer = setInterval(() => setElapsed((seconds) => seconds + 1), 1000);
		return () => clearInterval(timer);
	}, [phase]);

	const stopRecording = useCallback(() => {
		recordingRef.current = false;
		partialSeqRef.current += 1;
		partialInFlightRef.current = false;
		const recorder = recorderRef.current;
		if (recorder === null || recorder.state === "inactive") {
			recorderRef.current = null;
			releaseStream();
			setPreview("");
			pendingSendRef.current = false;
			setPhase("idle");
			return;
		}
		setPhase("transcribing");
		try {
			recorder.stop();
			releaseStream();
		} catch {
			recorderRef.current = null;
			releaseStream();
			setPreview("");
			pendingSendRef.current = false;
			setError({ kind: "transcribe" });
			setPhase("idle");
		}
	}, [releaseStream]);

	useEffect(() => {
		if (phase !== "recording") return;
		const timer = setTimeout(stopRecording, MAX_RECORDING_MS);
		return () => clearTimeout(timer);
	}, [phase, stopRecording]);

	// While dictating, Enter or Mod+Enter (or a click on Send) stops the recording and sends once the final text is in.
	useEffect(() => {
		if (phase !== "recording" && phase !== "transcribing") return;
		const inComposer = (target: EventTarget | null): Element | undefined => {
			if (!(target instanceof Element)) return undefined;
			const area = rootRef.current?.closest("[data-composer]");
			if (area === null || area === undefined || !area.contains(target)) return undefined;
			return area;
		};
		const onClick = (event: MouseEvent) => {
			const area = inComposer(event.target);
			if (area === undefined || !(event.target instanceof Element)) return;
			if (event.target.closest("[data-composer-send]") === null) return;
			event.preventDefault();
			event.stopPropagation();
			pendingSendRef.current = true;
			if (phase === "recording") stopRecording();
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Enter" || event.shiftKey || event.altKey || event.isComposing) return;
			// While dictating, Enter anywhere in the page stops the recording and sends: focus may have left the field.
			event.preventDefault();
			event.stopPropagation();
			pendingSendRef.current = true;
			if (phase === "recording") stopRecording();
		};
		document.addEventListener("click", onClick, true);
		document.addEventListener("keydown", onKeyDown, true);
		return () => {
			document.removeEventListener("click", onClick, true);
			document.removeEventListener("keydown", onKeyDown, true);
		};
	}, [phase, stopRecording]);

	// In this composer plain Enter sends and Shift+Enter keeps the line break; after the editor's own handlers (Enter
	// picking a suggestion item consumes the press first, its default prevented).
	useEffect(() => {
		const onEnter = (event: KeyboardEvent) => {
			if (event.key !== "Enter" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
			if (event.isComposing || event.defaultPrevented) return;
			if (phase !== "idle") return;
			if (!(event.target instanceof Element)) return;
			const area = rootRef.current?.closest("[data-composer]");
			if (area === null || area === undefined || !area.contains(event.target)) return;
			if (event.target.closest("[data-composer-field]") === null) return;
			event.preventDefault();
			if (actions.getValue().length > 0) actions.submit();
		};
		document.addEventListener("keydown", onEnter);
		return () => document.removeEventListener("keydown", onEnter);
	}, [actions, phase]);

	const isCurrent = (run: number) => aliveRef.current && runRef.current === run;

	/** Puts the final transcript into the field after the live one. */
	function settle(finalText: string) {
		const live = liveRef.current;
		liveRef.current = freshLive();
		settleWith(actions, live, finalText, focus);
	}

	/**
	 * Shows `text` as the live transcript in the composer field: the first time it inserts it, later it undoes its own
	 * last insert (a history step of the composer) and inserts the revision in its place. If the person touched the
	 * field meanwhile, it stops replacing (`degraded`) and returns false, so the caller shows the preview instead.
	 */
	const liveUpdate = useCallback(
		(text: string): boolean => {
			const desired = text.trim();
			const live = liveRef.current;
			if (live.degraded) return false;
			const snapshot = () => JSON.stringify(actions.getValue());
			const current = snapshot();
			if (!live.placed) {
				if (desired === "") return true;
				actions.insert(desired, { space: true });
				const after = snapshot();
				if (after === current) return true;
				liveRef.current = { placed: true, degraded: false, prefix: current, expected: after, text: desired };
				return true;
			}
			if (current !== live.expected) {
				liveRef.current = { ...live, degraded: true };
				return false;
			}
			if (desired === live.text) return true;
			actions.undo();
			if (snapshot() !== live.prefix) {
				actions.redo();
				liveRef.current = { ...live, degraded: true };
				return false;
			}
			if (desired === "") {
				liveRef.current = freshLive();
				return true;
			}
			actions.insert(desired, { space: true });
			const after = snapshot();
			if (after === live.prefix) {
				liveRef.current = freshLive();
				return true;
			}
			liveRef.current = { placed: true, degraded: false, prefix: live.prefix, expected: after, text: desired };
			return true;
		},
		[actions],
	);

	const sendPartial = useCallback(
		async (blob: Blob, run: number, seq: number, chosenLanguage: DictationLanguage, chosenPrompt: string) => {
			try {
				const response = await fetch(transcribeUrl(chosenLanguage, chosenPrompt, true), {
					method: "POST",
					headers: transcribeHeaders(blob.type),
					body: blob,
					signal: AbortSignal.timeout(PARTIAL_TIMEOUT_MS),
				});
				if (!response.ok) return;
				const data: unknown = await response.json().catch(() => undefined);
				if (!aliveRef.current || runRef.current !== run || !recordingRef.current) return;
				if (seq !== partialSeqRef.current) return;
				const text =
					typeof data === "object" && data !== null && typeof (data as { text?: unknown }).text === "string"
						? (data as { text: string }).text.trim()
						: undefined;
				if (text === undefined) return;
				if (!liveUpdate(text)) setPreview(text);
			} catch {
				// Partial transcriptions are previews: a failure keeps what is shown and never interrupts recording.
			} finally {
				if (runRef.current === run) partialInFlightRef.current = false;
			}
		},
		[liveUpdate],
	);

	// While recording, re-transcribe the whole recording every PARTIAL_STEP_MS and put the revision in the field.
	useEffect(() => {
		if (phase !== "recording") return;
		const run = runRef.current;
		const timer = setInterval(() => {
			if (!aliveRef.current || runRef.current !== run || !recordingRef.current) return;
			if (partialInFlightRef.current) return;
			const chunks = chunksRef.current;
			if (chunks.length <= partialSentRef.current) return;
			if (performance.now() - startedAtRef.current > PARTIAL_MAX_MS) return;
			partialInFlightRef.current = true;
			partialSentRef.current = chunks.length;
			const seq = ++partialSeqRef.current;
			void sendPartial(new Blob(chunks, { type: mimeRef.current }), run, seq, language, prompt);
		}, PARTIAL_STEP_MS);
		return () => clearInterval(timer);
	}, [phase, language, prompt, sendPartial]);

	async function send(blob: Blob, chosenLanguage: DictationLanguage, chosenPrompt: string, run: number) {
		if (!isCurrent(run)) return;
		if (blob.size === 0) {
			setPreview("");
			pendingSendRef.current = false;
			setPhase("idle");
			return;
		}
		const url = transcribeUrl(chosenLanguage, chosenPrompt, false);
		try {
			const response = await fetch(url, {
				method: "POST",
				headers: transcribeHeaders(blob.type),
				body: blob,
				signal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS),
			});
			if (!isCurrent(run)) return;
			if (!response.ok) {
				const body = await response.text().catch(() => "");
				setPreview("");
				pendingSendRef.current = false;
				setError({ kind: "transcribe", detail: failureDetail(response.status, body) });
				setPhase("idle");
				return;
			}
			const data: unknown = await response.json().catch(() => undefined);
			if (!isCurrent(run)) return;
			const text =
				typeof data === "object" && data !== null && typeof (data as { text?: unknown }).text === "string"
					? (data as { text: string }).text.trim()
					: undefined;
			if (text === undefined) {
				setPreview("");
				pendingSendRef.current = false;
				setError({ kind: "transcribe", detail: `HTTP ${response.status}: invalid response` });
				setPhase("idle");
				return;
			}
			setPreview("");
			setPhase("idle");
			settle(text);
			const sendNow = pendingSendRef.current;
			pendingSendRef.current = false;
			if (sendNow && actions.getValue().length > 0) actions.submit();
		} catch (error) {
			if (!isCurrent(run)) return;
			setPreview("");
			pendingSendRef.current = false;
			setError({ kind: "transcribe", detail: errorName(error) });
			setPhase("idle");
		}
	}

	async function begin() {
		if (phase !== "idle") return;
		setError(undefined);
		pendingSendRef.current = false;
		const run = ++runRef.current;
		setPhase("requesting");
		const media = navigator.mediaDevices;
		if (media === undefined || typeof media.getUserMedia !== "function") {
			setError({
				kind: "microphone",
				detail: typeof isSecureContext !== "undefined" && !isSecureContext ? "insecure context" : undefined,
			});
			setPhase("idle");
			return;
		}
		if (typeof MediaRecorder === "undefined") {
			setError({ kind: "recorder" });
			setPhase("idle");
			return;
		}
		const mimeType = RECORDER_MIMES.find(
			(type) => typeof MediaRecorder.isTypeSupported === "function" && MediaRecorder.isTypeSupported(type),
		);
		if (mimeType === undefined) {
			setError({ kind: "recorder" });
			setPhase("idle");
			return;
		}
		let stream: MediaStream;
		try {
			stream = await media.getUserMedia({ audio: true });
		} catch (error) {
			if (isCurrent(run)) {
				setError({ kind: "microphone", detail: errorName(error) });
				setPhase("idle");
			}
			return;
		}
		if (!isCurrent(run)) {
			for (const track of stream.getTracks()) track.stop();
			return;
		}
		streamRef.current = stream;
		let recorder: MediaRecorder;
		try {
			recorder = new MediaRecorder(stream, { mimeType });
		} catch {
			releaseStream();
			if (isCurrent(run)) {
				setError({ kind: "recorder" });
				setPhase("idle");
			}
			return;
		}
		chunksRef.current = [];
		mimeRef.current = mimeType;
		recordingRef.current = false;
		partialSeqRef.current = 0;
		partialInFlightRef.current = false;
		partialSentRef.current = 0;
		startedAtRef.current = performance.now();
		liveRef.current = freshLive();
		setPreview("");
		recorder.ondataavailable = (event) => {
			if (event.data.size > 0) chunksRef.current.push(event.data);
		};
		recorder.onstop = () => {
			if (recorderRef.current === recorder) recorderRef.current = null;
			if (!isCurrent(run)) return;
			const blob = new Blob(chunksRef.current, { type: recorder.mimeType || mimeType });
			chunksRef.current = [];
			void send(blob, language, prompt, run);
		};
		recorder.onerror = () => {
			if (!isCurrent(run)) return;
			if (recorderRef.current === recorder) recorderRef.current = null;
			recordingRef.current = false;
			releaseStream();
			setPreview("");
			setError({ kind: "transcribe" });
			setPhase("idle");
		};
		recorderRef.current = recorder;
		try {
			recorder.start(CHUNK_MS);
		} catch {
			recorderRef.current = null;
			releaseStream();
			if (isCurrent(run)) {
				setError({ kind: "recorder" });
				setPhase("idle");
			}
			return;
		}
		if (!isCurrent(run)) {
			clearRecorder();
			releaseStream();
			return;
		}
		recordingRef.current = true;
		// Put the caret in the field, at its end, so live text lands there and typing works.
		actions.focus({ at: "end" });
		setPhase("recording");
	}

	useCommand(ToggleDictation, () => {
		if (phase === "recording") stopRecording();
		else if (phase === "idle") void begin();
	});

	const label =
		phase === "recording" ? t("dictateStop") : phase === "transcribing" ? t("dictateTranscribing") : t("dictate");
	const busy = phase === "requesting" || phase === "transcribing";

	return (
		<span ref={rootRef} data-dictate-root="">
			<IconButton
				aria-label={label}
				data-dictate=""
				data-dictate-state={phase}
				disabled={busy}
				hierarchy="tertiary"
				onClick={() => {
					if (phase === "idle") void begin();
					else if (phase === "recording") stopRecording();
				}}
				type="button"
			>
				{phase === "recording" ? (
					<>
						<StopCircleIcon />
						<svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true" focusable="false" data-dictate-dot="">
							<circle cx="4" cy="4" r="4" fill="#d93025" />
						</svg>
					</>
				) : phase === "transcribing" ? (
					<svg
						width="20"
						height="20"
						viewBox="0 0 24 24"
						aria-hidden="true"
						focusable="false"
						data-dictate-spinner=""
					>
						<circle
							cx="12"
							cy="12"
							r="8"
							fill="none"
							stroke="currentColor"
							strokeOpacity="0.25"
							strokeWidth="2"
						/>
						<path
							d="M12 4a8 8 0 0 1 8 8"
							fill="none"
							stroke="currentColor"
							strokeLinecap="round"
							strokeWidth="2"
						/>
					</svg>
				) : (
					<MicIcon />
				)}
			</IconButton>
			{phase === "recording" && (
				<span data-dictate-elapsed="" aria-hidden="true">
					{t("elapsedSeconds", elapsed)}
				</span>
			)}
			{(phase === "recording" || phase === "transcribing") && preview !== "" && (
				<span data-dictate-preview="" aria-live="polite" title={preview}>
					{previewTail(preview)}
				</span>
			)}
			{error !== undefined && (
				<span data-dictate-error="" role="alert">
					<span>{t(ERROR_MESSAGES[error.kind])}</span>
					{error.detail === undefined ? null : <span data-dictate-detail=""> ({error.detail})</span>}
				</span>
			)}
		</span>
	);
}

/** The transcribe route's URL for a language, a prompt and whether it is a partial preview. */
function transcribeUrl(language: DictationLanguage, prompt: string, partial: boolean): string {
	const params = new URLSearchParams();
	if (language !== "auto") params.set("language", language);
	if (prompt !== "") params.set("prompt", prompt);
	if (partial) params.set("partial", "1");
	const query = params.toString();
	return `/x/voice-dictation/transcribe${query === "" ? "" : `?${query}`}`;
}

/** The transcribe route's headers: the audio type and the page's bearer token (kept in localStorage, no cookie). */
function transcribeHeaders(type: string): Record<string, string> {
	const headers: Record<string, string> = { "content-type": type === "" ? "audio/webm" : type };
	const token = localStorage.getItem(SIGN_IN_STORAGE);
	if (token !== null) headers.authorization = `Bearer ${token}`;
	return headers;
}

/**
 * Puts the final transcript into the field after the live one: replaces the live text (undoing its last insert) when
 * the person didn't touch it, else appends what the live text lacked.
 */
function settleWith(
	actions: ReturnType<typeof Composer.useActions>,
	live: Live,
	finalText: string,
	focus: () => void,
): void {
	const put = (text: string) => {
		if (text !== "") actions.insert(text, { space: true });
	};
	if (!live.degraded && live.placed) {
		const current = JSON.stringify(actions.getValue());
		if (current === live.expected) {
			if (finalText !== live.text) {
				actions.undo();
				if (JSON.stringify(actions.getValue()) === live.prefix) put(finalText);
				else actions.redo();
			}
			if (finalText !== "") focus();
			return;
		}
		const remainder = tokensOf(finalText).slice(tokensOf(live.text).length);
		if (remainder.length > 0) {
			put(remainder.join(" "));
			focus();
		}
		return;
	}
	if (finalText !== "") {
		put(finalText);
		focus();
	}
}

/** The words of a transcript, whitespace-split (punctuation stays on its word). */
export function tokensOf(text: string): string[] {
	return text
		.trim()
		.split(/\s+/)
		.filter((word) => word !== "");
}

/** The tail of a live preview, cut to the last whole words that fit beside the button. */
export function previewTail(text: string, max = 64): string {
	const trimmed = text.trim();
	if (trimmed.length <= max) return trimmed;
	const tail = trimmed.slice(trimmed.length - max).replace(/^\S*\s/, "");
	return `…${tail === "" ? trimmed.slice(trimmed.length - max) : tail}`;
}

/** The browser's short name for a failed request (e.g. `NotAllowedError`, `NotFoundError`). */
function errorName(error: unknown): string | undefined {
	if (error instanceof Error && error.name !== "" && error.name !== "Error") return error.name;
	return undefined;
}

/** A short reason for a failed transcribe call: the status and the server's `{ error }` text when there is one. */
function failureDetail(status: number, body: string): string {
	let reason: string | undefined;
	try {
		const parsed: unknown = JSON.parse(body);
		if (typeof parsed === "object" && parsed !== null && typeof (parsed as { error?: unknown }).error === "string") {
			reason = (parsed as { error: string }).error;
		}
	} catch {
		reason = undefined;
	}
	return reason === undefined || reason === "" ? `HTTP ${status}` : `HTTP ${status}: ${reason.slice(0, 120)}`;
}

/** A microphone icon in the kit's icon shape (no mic icon is exported from `/v1/web`). */
function MicIcon() {
	return (
		<svg
			xmlns="http://www.w3.org/2000/svg"
			width="20"
			height="20"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="2"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			focusable="false"
		>
			<rect x="9" y="3" width="6" height="11" rx="3" fill="currentColor" stroke="none" />
			<path d="M5 11a7 7 0 0 0 14 0" />
			<path d="M12 18v3" />
			<path d="M8 21h8" />
		</svg>
	);
}

function LanguagePicker(named: PreferenceControlProps) {
	const [language, set] = usePreference(LanguagePreference);
	const { t } = useMessages(messages);
	return (
		<PreferenceChoice
			{...named}
			data={{ "data-voice-dictation-language": "" }}
			value={language}
			options={[
				{ value: "auto", label: t("languageAuto") },
				{ value: "ru", label: t("languageRu") },
				{ value: "en", label: t("languageEn") },
			]}
			onPick={set}
		/>
	);
}

function PromptEditor(named: PreferenceControlProps) {
	const [prompt, setPrompt] = usePreference(PromptPreference);
	const { t } = useMessages(messages);
	const action = useAction();
	const [draft, setDraft] = useState(prompt);
	useEffect(() => {
		setDraft(prompt);
	}, [prompt]);
	const save = () => {
		if (draft === prompt) return;
		void action.overlap((ctx) => setPrompt(draft, ctx));
	};
	return (
		<>
			<ValueRow
				{...named}
				data={{ "data-voice-dictation-prompt": "" }}
				control={
					<input
						aria-label={named.label}
						maxLength={500}
						placeholder={t("promptPlaceholder")}
						size={30}
						value={draft}
						onBlur={save}
						onChange={(event) => setDraft(event.currentTarget.value)}
						onKeyDown={(event) => {
							if (event.key === "Enter") save();
						}}
					/>
				}
			/>
			{action.error === undefined ? null : (
				<li data-voice-dictation-prompt-error="">
					<ErrorLine text={action.error} />
				</li>
			)}
		</>
	);
}
