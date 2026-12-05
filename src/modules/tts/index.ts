import { type GemModule, type PluginContext } from '../../core';
import type { SpeechUse } from '../../types';
import { AudioToolbar } from './audio-toolbar';
import { exportSelectionToAudio, type ExportAudioOptions } from './export-audio';
import { LocalSpeech } from './providers/local';
import { OpenAiSpeech } from './providers/openai';
import { OpenRouterSpeech } from './providers/openrouter';
import { getSpeaker, setSpeakerVoice, type Speaker } from './speakers';
import { SpeechPlayer } from './speech-player';
import { prepareMarkdownForSpeech } from './text-chunker';
import type { SpeechProvider } from './types';

const CMD_READ_SELECTION = 'tts-read-selection';
const CMD_READ_NOTE = 'tts-read-note';
const CMD_EXPORT_AUDIO = 'tts-export-audio';
const CMD_TOGGLE_PAUSE = 'tts-toggle-pause';
const CMD_STOP_SPEECH = 'tts-stop';

/**
 * GemTTS module:
 * - Multi-provider text-to-speech (OpenRouter, OpenAI, Local offline / Local HTTP Server).
 * - Separate per-use voices (Notes, AI Answers, Audio Exports).
 * - Floating audio controls + live read-along strip.
 * - Parallel audiobook MP3 export with ID3v2.3 tags + companion `.gems.json`.
 */
export class GemTtsModule implements GemModule {
  readonly id = 'gemTts' as const;
  readonly name = 'GemTTS';
  readonly description =
    'Multi-provider text-to-speech (OpenRouter, OpenAI, Local), read-along highlighting, audio cache, and audiobook MP3 export.';

  private loaded = false;
  private ctx: PluginContext | null = null;
  private providers: SpeechProvider[] = [];
  private player: SpeechPlayer | null = null;
  private toolbar: AudioToolbar | null = null;

  isLoaded(): boolean {
    return this.loaded;
  }

  load(ctx: PluginContext): void {
    if (this.loaded) return;
    this.ctx = ctx;

    this.providers = [
      new OpenRouterSpeech(ctx),
      new OpenAiSpeech(ctx),
      new LocalSpeech(ctx),
    ];

    this.player = new SpeechPlayer(ctx, (use) => this.getSpeaker(use));
    this.toolbar = new AudioToolbar(
      ctx,
      this.player,
      (use) => this.getSpeaker(use),
      (use, voice) => this.setSpeakerVoice(use, voice)
    );
    this.toolbar.mount();

    ctx.api.ui.addCommand({
      id: CMD_READ_SELECTION,
      name: 'GemCity: Read selected text',
      callback: async () => {
        const selection = ctx.api.editor.getSelection().trim();
        if (!selection) {
          ctx.notify('GemTTS: Select some text in a note first.', 3500);
          return;
        }
        await this.readText(selection, 'notes', 'Selected text');
      },
    });

    ctx.api.ui.addCommand({
      id: CMD_READ_NOTE,
      name: 'GemCity: Read current note',
      callback: async () => {
        const content = ctx.api.editor.getContent();
        if (!content || !content.trim()) {
          ctx.notify('GemTTS: Open a note with text first.', 3500);
          return;
        }
        const label =
          ctx.api.app.currentFile?.split('/').pop()?.replace(/\.(md|markdown)$/i, '') || 'Current note';
        await this.readText(content, 'notes', label);
      },
    });

    ctx.api.ui.addCommand({
      id: CMD_EXPORT_AUDIO,
      name: 'GemCity: Export selection to audio (MP3)',
      callback: async () => {
        const selection = ctx.api.editor.getSelection().trim();
        const text = selection || ctx.api.editor.getContent() || '';
        if (!text.trim()) {
          ctx.notify('GemTTS: Select text or open a note to export.', 3500);
          return;
        }
        await this.exportText(text, { insertIntoActiveNote: true });
      },
    });

    ctx.api.ui.addCommand({
      id: CMD_TOGGLE_PAUSE,
      name: 'GemCity: Pause / resume speech',
      callback: () => {
        const active = ctx.activePlayback;
        if (!active) {
          ctx.notify('GemTTS: Nothing is currently playing.', 2500);
          return;
        }
        if (active.isPlaying()) active.pause();
        else active.resume();
      },
    });

    ctx.api.ui.addCommand({
      id: CMD_STOP_SPEECH,
      name: 'GemCity: Stop speech',
      callback: () => {
        this.player?.stop();
        ctx.activePlayback?.stop();
      },
    });

    // Right-click editor context menu items
    ctx.contextMenu.registerProvider('tts', ({ selection }) => {
      const items = [];
      if (selection) {
        items.push(
          {
            id: 'tts-read-selected',
            label: '🔊 GemCity: Read selected',
            onClick: () => this.readText(selection, 'notes', 'Selected text'),
          },
          {
            id: 'tts-export-selected',
            label: '⬇ GemCity: Export to audio',
            onClick: async () => {
              await this.exportText(selection, { insertIntoActiveNote: true });
            },
          }
        );
      }
      items.push({
        id: 'tts-read-note',
        label: '📖 GemCity: Read note',
        onClick: async () => {
          const content = ctx.api.editor.getContent();
          if (!content || !content.trim()) {
            ctx.notify('GemTTS: Open a note with text first.', 3500);
            return;
          }
          const label =
            ctx.api.app.currentFile?.split('/').pop()?.replace(/\.(md|markdown)$/i, '') ||
            'Current note';
          await this.readText(content, 'notes', label);
        },
      });
      return items;
    });

    this.loaded = true;
  }

  unload(): void {
    if (!this.loaded) return;

    this.player?.stop();
    this.toolbar?.destroy();
    for (const provider of this.providers) {
      provider.unload?.();
    }

    this.ctx?.contextMenu.unregisterProvider('tts');
    this.ctx?.api.ui.removeCommand(CMD_READ_SELECTION);
    this.ctx?.api.ui.removeCommand(CMD_READ_NOTE);
    this.ctx?.api.ui.removeCommand(CMD_EXPORT_AUDIO);
    this.ctx?.api.ui.removeCommand(CMD_TOGGLE_PAUSE);
    this.ctx?.api.ui.removeCommand(CMD_STOP_SPEECH);

    this.toolbar = null;
    this.player = null;
    this.providers = [];
    this.ctx = null;
    this.loaded = false;
  }

  // ── Public Module API (used by Settings UI and Phase 4 AI Chat) ──────────

  getProviders(): SpeechProvider[] {
    return this.providers;
  }

  getLocalProvider(): LocalSpeech | null {
    const found = this.providers.find((p): p is LocalSpeech => p instanceof LocalSpeech);
    return found ?? null;
  }

  getSpeaker(use: SpeechUse): Speaker {
    if (!this.ctx || this.providers.length === 0) {
      throw new Error('GemTTS module is not loaded.');
    }
    return getSpeaker(use, this.ctx.settings.get(), this.providers);
  }

  async setSpeakerVoice(use: SpeechUse, voice: string): Promise<void> {
    if (!this.ctx) return;
    await setSpeakerVoice(use, voice, this.ctx.settings.get(), this.providers, () =>
      this.ctx!.settings.save()
    );
  }

  async readText(rawText: string, use: SpeechUse = 'notes', label?: string): Promise<void> {
    if (!this.player) return;
    const clean = prepareMarkdownForSpeech(rawText);
    await this.player.play(clean, { use, label });
  }

  async exportText(rawText: string, options?: ExportAudioOptions): Promise<string | null> {
    if (!this.ctx || !this.player) return null;
    return exportSelectionToAudio(this.ctx, this.player, rawText, options);
  }

  stop(): void {
    this.player?.stop();
  }

  getCacheStats(): { entries: number; bytes: number; hits: number; misses: number } {
    return this.player?.getCacheStats() ?? { entries: 0, bytes: 0, hits: 0, misses: 0 };
  }

  clearCache(): void {
    this.player?.clearCache();
  }
}
