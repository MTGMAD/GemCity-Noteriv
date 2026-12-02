# Developing GemCity for Noteriv

## Requirements

- Node.js 20+ with npm
- Noteriv 1.3.0 or newer (desktop)

## Commands

```bash
npm install       # install dependencies
npm run dev       # watch mode (inline sourcemaps)
npm run build     # strict TypeScript check + production main.js bundle
npm run lint      # ESLint (0 warnings allowed)
npm test          # offline test suite (mocks Noteriv PluginAPI + jsdom)
npm run package   # build + package dist/gemcity/ for NoterivPlugins
```

## Architecture

- `src/types/` — Noteriv `PluginAPI` contract and GemCity settings/domain types.
- `src/core/` — VaultAdapter, SettingsStore (`.noteriv/plugins/gemcity/data.json`), StyleManager (bundled CSS injection), EventBus, Modal, ModuleManager, PluginContext.
- `src/modules/player/` — GemAudio Player module (`modules.gemAudioPlayer`).
- `src/modules/tts/` — GemTTS module (`modules.gemTts`).
- `src/modules/ai/` — GemCity AI module (`modules.ai`).
- `src/ui/` — Settings tab and shared UI components.
- `src/main.ts` — Noteriv entrypoint exporting `onLoad(api)` and `onUnload()`.
