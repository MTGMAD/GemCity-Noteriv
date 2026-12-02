import type { GemModule, PluginContext } from '../../core';

/**
 * GemAudio Player module (Phase 1 scaffold — full audio player arrives in Phase 2).
 * Registers the `gemplayer` fenced code-block processor and cleans up on unload.
 */
export class GemAudioPlayerModule implements GemModule {
  readonly id = 'gemAudioPlayer' as const;
  readonly name = 'GemAudio Player';
  readonly description =
    'Rich in-document audio player with waveform, speed presets, volume boost up to 300%, and synced transcripts.';

  private loaded = false;
  private ctx: PluginContext | null = null;

  isLoaded(): boolean {
    return this.loaded;
  }

  load(ctx: PluginContext): void {
    if (this.loaded) return;
    this.ctx = ctx;

    ctx.api.markdown?.registerCodeBlockProcessor('gemplayer', (source, el) => {
      el.replaceChildren();
      const box = document.createElement('div');
      box.className = 'gc-placeholder-card';

      const title = document.createElement('div');
      title.className = 'gc-placeholder-title';
      title.textContent = 'GemAudio Player';

      const detail = document.createElement('div');
      detail.className = 'gc-placeholder-desc';
      const trimmed = source.trim();
      detail.textContent = trimmed
        ? `Ready for Phase 2 audio playback (${trimmed}).`
        : 'GemAudio Player module is active. Full waveform & transcript player arrives in Phase 2.';

      box.append(title, detail);
      el.append(box);
    });

    this.loaded = true;
  }

  unload(): void {
    if (!this.loaded) return;
    this.ctx?.api.markdown?.unregisterCodeBlockProcessor('gemplayer');
    this.ctx = null;
    this.loaded = false;
  }
}
