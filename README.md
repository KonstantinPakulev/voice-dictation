# Voice dictation

Dictate into the composer: records the microphone, transcribes with a local Speaches (faster-whisper) server, and inserts the text at the caret. A dictation button sits beside Send in every composer.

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

- **Dictation language** — `ru` (default), `en`, or `auto` to let Speaches detect it.
- **Vocabulary hint** — up to 500 characters of names or terms sent as the transcription prompt.

## Develop

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test
npm run test:page
```
