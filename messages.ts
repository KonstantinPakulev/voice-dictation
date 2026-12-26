// The plugin's texts people read: the composer button, its errors and its preference rows.

import { voiceDictationPlugin } from "./plugin.ts";

export const messages = voiceDictationPlugin.messages({
	en: {
		dictate: "Dictate",
		dictateStop: "Stop dictating",
		dictateTranscribing: "Transcribing…",
		errorMicrophone: "Couldn't use the microphone.",
		errorRecorder: "Recording isn't supported here.",
		errorTranscribe: "Transcription failed.",
		elapsedSeconds: (seconds: number) => `${seconds}s`,
		group: "Voice dictation",
		languageTitle: "Dictation language",
		languageDescription: "Language of the speech sent for transcription",
		languageAuto: "Detect automatically",
		languageRu: "Russian",
		languageEn: "English",
		promptTitle: "Vocabulary hint",
		promptDescription: "Words or names the transcriber should expect",
		promptPlaceholder: "Names, terms, …",
	},
	de: {
		dictate: "Diktieren",
		dictateStop: "Diktieren beenden",
		dictateTranscribing: "Transkribiere…",
		errorMicrophone: "Mikrofon nicht verfügbar.",
		errorRecorder: "Aufnahme wird hier nicht unterstützt.",
		errorTranscribe: "Transkription fehlgeschlagen.",
		elapsedSeconds: (seconds: number) => `${seconds}s`,
		group: "Sprachdiktat",
		languageTitle: "Diktiersprache",
		languageDescription: "Sprache der Spracheingabe",
		languageAuto: "Automatisch erkennen",
		languageRu: "Russisch",
		languageEn: "Englisch",
		promptTitle: "Wortschatz-Hinweis",
		promptDescription: "Wörter oder Namen, die der Transkribierer erwarten soll",
		promptPlaceholder: "Namen, Begriffe, …",
	},
});
