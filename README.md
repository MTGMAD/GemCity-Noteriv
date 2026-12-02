# GemCity for Noteriv

An all-in-one modular companion plugin for [Noteriv](https://noteriv.com) with independent per-module toggles:

- **GemAudio Player** — Rich in-document audio player with waveform, speed presets, volume boost up to 300%, ID3 metadata, and `.gems.json` synced transcripts.
- **GemTTS** — Multi-provider text-to-speech (OpenRouter, OpenAI, and Local offline/server voices), read-along highlighting, and audiobook MP3 export.
- **GemCity AI** — Side-by-side multi-model AI chat (OpenRouter, OpenAI, Ollama, LM Studio), `@` context attachments, vault-backed Prompt Library, and Markdown chat history.

## Installing in Noteriv

### Manual install
1. Build or download the release folder containing `manifest.json` and `main.js`.
2. Copy the `gemcity/` folder into your vault at `.noteriv/plugins/gemcity/`:
   ```text
   your-vault/
     .noteriv/
       plugins/
         gemcity/
           manifest.json
           main.js
   ```
3. In Noteriv, open **Settings → Ecosystem → Plugins** and toggle **GemCity** on.

### Packaging for `thejacedev/NoterivPlugins`
```bash
npm install
npm run package
```
This outputs a ready-to-publish plugin directory at `dist/gemcity/` containing `manifest.json` and `main.js`.

## License

Copyright (C) 2026 MTGMAD. Licensed under the GNU Affero General Public License v3.0 (`AGPL-3.0-only`). See [LICENSE](LICENSE).
