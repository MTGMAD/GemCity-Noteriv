import type { GemModule, PluginContext } from '../../core';

const CMD_READ_SELECTION = 'tts-read-selection';
const CMD_STOP_SPEECH = 'tts-stop';

/**
 * GemTTS module (Phase 1 scaffold — full multi-provider TTS & MP3 export arrives in Phase 3).
 * Registers TTS commands and removes them cleanly when toggled off.
 */
export class GemTtsModule implements GemModule {
  readonly id = 'gemTts' as const;
  readonly name = 'GemTTS';
  readonly description =
    'Multi-provider text-to-speech (OpenRouter, OpenAI, Local), read-along highlighting, and audiobook MP3 export.';

  private loaded = false;
  private ctx: PluginContext | null = null;

  isLoaded(): boolean {
    return this.loaded;
  }

  load(ctx: PluginContext): void {
    if (this.loaded) return;
    this.ctx = ctx;

    ctx.api.ui.addCommand({
      id: CMD_READ_SELECTION,
      name: 'GemCity: Read selected text',
      callback: () => {
        const selection = ctx.api.editor.getSelection().trim();
        if (!selection) {
          ctx.api.ui.showNotice('GemTTS: Select some text in a note first.', 3500);
          return;
        }
        ctx.api.ui.showNotice(
          `GemTTS is enabled (${selection.length} chars selected). Full speech playback arrives in Phase 3.`,
          4000
        );
      },
    });

    ctx.api.ui.addCommand({
      id: CMD_STOP_SPEECH,
      name: 'GemCity: Stop speech',
      callback: () => {
        ctx.activePlayback?.stop();
        ctx.api.ui.showNotice('GemTTS: Playback stopped.', 2500);
      },
    });

    this.loaded = true;
  }

  unload(): void {
    if (!this.loaded) return;
    this.ctx?.api.ui.removeCommand(CMD_READ_SELECTION);
    this.ctx?.api.ui.removeCommand(CMD_STOP_SPEECH);
    this.ctx = null;
    this.loaded = false;
  }
}
