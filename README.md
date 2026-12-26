# Voice dictation

Dictate into the composer: records the microphone, transcribes with a local Speaches (faster-whisper) server, and puts the text into the composer field. A dictation button sits beside Send in every composer. While recording, the page re-transcribes the growing recording every ~1.2 s and shows each revision in the field (replacing its own last insert); stopping settles the final transcript in place, ready to edit.

## Configuration

Point the plugin at your Speaches server in `voice-dictation.json` in the Pi's data folder:

```json
{
  "speachesUrl": "http://127.0.0.1:8001",
  "model": "deepdml/faster-whisper-large-v3-turbo-ct2"
}
```

Both fields are optional; the defaults are shown above. The file is read again on each transcription request, so an edit applies without a restart.

## Preferences

In your own preferences:

- **Dictation language** — `en` (default), `ru`, or `auto` to let Speaches detect it. With a fixed language Whisper bends speech in another language into that one (e.g. Russian speech with `en` comes out translated to English).
- **Vocabulary hint** — up to 500 characters of names or terms sent as the transcription prompt.

## Sending and shortcuts

- While dictating, the caret is put at the end of the composer field; live text lands there.
- In the composer this plugin adds to, plain Enter sends and Shift+Enter inserts a line break (suggestion picks still take Enter first).
- While recording or transcribing, Enter, Ctrl/⌘+Enter or the Send button stop the recording and send once the final transcript is in.
- Shortcut: the command **Start or stop dictation** (also in ⌘K): Option+Space on Apple devices, Ctrl+Alt+Space elsewhere; rebindable in Settings → Keyboard shortcuts (the Space bar is bound by key code, since Option+Space types a non-breaking space on Apple platforms).

## Limitations

- **Microphone needs a secure context**: Pi must be opened over HTTPS (e.g. a tailnet `https://<node>.ts.net` name, or localhost).
- **Live updates use the whole recording**: every ~1.2 s the full audio so far is re-transcribed, so updates slow down on long dictations; past 60 s of recording they pause and only the final pass fills in the rest. Recordings stop by themselves at 120 s.
- **Live text is replaced, not edited in place**: the button rises on the composer's own `insert` and `undo` actions, so if you edit the field while recording, live updates stop touching the field and fall back to the preview line beside the button; the final pass then appends what the live text lacked.
- **Size cap**: up to 25 MiB of audio per request (the server answers 413 above that).
- **One request at a time**: partials skip when a transcription request is still running, and run only while the tab is recording.

## Develop

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test
npm run test:page
```
