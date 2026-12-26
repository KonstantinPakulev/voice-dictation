// The person's voice dictation preferences, shared by the server (registered) and the page (read and edited).

import { oneOf, str } from "@earendil-works/pi-roam/v1";
import { voiceDictationPlugin } from "./plugin.ts";

/** The language sent to Speaches; `auto` detects it. */
export type DictationLanguage = "auto" | "ru" | "en";

export const LanguagePreference = voiceDictationPlugin.preference<DictationLanguage>("language", {
	version: 1,
	schema: oneOf("auto", "ru", "en"),
	default: "ru",
});

export const PromptPreference = voiceDictationPlugin.preference<string>("prompt", {
	version: 1,
	schema: str({ max: 500 }),
	default: "",
});
