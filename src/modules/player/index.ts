import {
  isRecord,
  normalizeVaultPath,
  parseJsonSafe,
  type GemModule,
  type PluginContext,
} from '../../core';
import type { GemsTimingData } from '../../types';
import { base64ToBytes, describeAudio, guessAudioMime } from './audio-details';
import { GemPlayer } from './gem-player';
import { readTags, type AudioTags } from './id3';

const CMD_TOGGLE_PLAY = 'player-toggle-play';
const CMD_STOP = 'player-stop';

const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'ogg', 'webm', 'flac', 'm4a']);

function isAudioPath(filePath: string): boolean {
  const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
  return AUDIO_EXTENSIONS.has(ext);
}

/** Parse either a bare path or `path: ...` YAML-like syntax inside a ```gemplayer block. */
export function parseGemPlayerBlockSource(source: string): string {
  const trimmed = source.trim();
  if (!trimmed) return '';
  for (const line of trimmed.split('\n')) {
    const clean = line.trim();
    if (!clean || clean.startsWith('#')) continue;
    const match = /^path\s*:\s*(.+)$/i.exec(clean);
    if (match) return normalizeVaultPath(match[1].replace(/^["']|["']$/g, '').trim());
    return normalizeVaultPath(clean.replace(/^!\[\[/, '').replace(/\]\]$/, '').trim());
  }
  return '';
}

function parseTimings(raw: string): GemsTimingData | null {
  const parsed = parseJsonSafe(raw);
  if (!isRecord(parsed) || !Array.isArray(parsed.chunks)) return null;
  return parsed as unknown as GemsTimingData;
}

/**
 * GemAudio Player module:
 * - Enhances native Noteriv `<audio class="md-embed-audio-player">` embeds automatically.
 * - Renders ` ```gemplayer ` fenced code blocks via api.markdown.registerCodeBlockProcessor.
 * - Cleans up all players, observers, listeners, and commands when disabled or unloaded.
 */
export class GemAudioPlayerModule implements GemModule {
  readonly id = 'gemAudioPlayer' as const;
  readonly name = 'GemAudio Player';
  readonly description =
    'Rich in-document audio player with waveform, speed presets, volume boost up to 300%, ID3 metadata, and synced transcripts.';

  private loaded = false;
  private ctx: PluginContext | null = null;
  private players = new Set<GemPlayer>();
  private domObserver: MutationObserver | null = null;
  private domPlayers = new Map<HTMLElement, { player: GemPlayer; originalAudio: HTMLAudioElement }>();
  private deleteHandler: ((...args: unknown[]) => void) | null = null;

  isLoaded(): boolean {
    return this.loaded;
  }

  load(ctx: PluginContext): void {
    if (this.loaded) return;
    this.ctx = ctx;

    // 1. Fenced code block processor: ```gemplayer
    ctx.api.markdown?.registerCodeBlockProcessor('gemplayer', (source, el) => {
      const filePath = parseGemPlayerBlockSource(source);
      if (!filePath) {
        el.replaceChildren();
        const msg = document.createElement('div');
        msg.className = 'gc-placeholder-card';
        msg.textContent = 'GemAudio Player: provide a vault audio path (e.g. GemCity/Audio/clip.mp3).';
        el.append(msg);
        return;
      }

      let mountedPlayer: GemPlayer | null = null;
      let cancelled = false;

      void this.mountIntoContainer(ctx, el, filePath).then((player) => {
        if (cancelled) {
          player?.destroy();
          return;
        }
        mountedPlayer = player;
      });

      return () => {
        cancelled = true;
        if (mountedPlayer) {
          this.players.delete(mountedPlayer);
          mountedPlayer.destroy();
          mountedPlayer = null;
        }
      };
    });

    // 2. Native Noteriv audio embed enhancer (<audio class="md-embed-audio-player">)
    this.startDomObserver(ctx);

    // 3. React immediately to deleted audio files
    this.deleteHandler = (deletedPathArg: unknown) => {
      if (typeof deletedPathArg !== 'string') return;
      const deleted = normalizeVaultPath(deletedPathArg);
      for (const player of [...this.players]) {
        const p = player.getFilePath();
        if (p === deleted || p.startsWith(`${deleted}/`)) {
          player.showDeleted();
          this.players.delete(player);
        }
      }
    };
    ctx.api.events.on('file-delete', this.deleteHandler);

    // 4. Playback commands
    ctx.api.ui.addCommand({
      id: CMD_TOGGLE_PLAY,
      name: 'GemCity: Play / pause audio',
      callback: () => {
        const active = ctx.activePlayback;
        if (!active) {
          ctx.notify('No active audio playback.', 2500);
          return;
        }
        if (active.isPlaying()) active.pause();
        else active.resume();
      },
    });

    ctx.api.ui.addCommand({
      id: CMD_STOP,
      name: 'GemCity: Stop audio',
      callback: () => {
        ctx.activePlayback?.stop();
      },
    });

    this.loaded = true;
  }

  unload(): void {
    if (!this.loaded) return;

    this.ctx?.api.markdown?.unregisterCodeBlockProcessor('gemplayer');
    this.ctx?.api.ui.removeCommand(CMD_TOGGLE_PLAY);
    this.ctx?.api.ui.removeCommand(CMD_STOP);

    if (this.deleteHandler && this.ctx) {
      this.ctx.api.events.off('file-delete', this.deleteHandler);
      this.deleteHandler = null;
    }

    if (this.domObserver) {
      this.domObserver.disconnect();
      this.domObserver = null;
    }

    // Restore replaced native <audio> elements cleanly
    for (const [host, entry] of this.domPlayers) {
      entry.player.destroy();
      this.players.delete(entry.player);
      host.replaceWith(entry.originalAudio);
    }
    this.domPlayers.clear();

    for (const player of [...this.players]) {
      player.destroy();
    }
    this.players.clear();

    this.ctx = null;
    this.loaded = false;
  }

  // ── Native Audio Embed Enhancement ───────────────────────────────────────

  private startDomObserver(ctx: PluginContext): void {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;

    const tryEnhanceAudio = (audio: HTMLAudioElement) => {
      if (!this.loaded) return;
      if (audio.dataset.gcEnhanced === 'true') return;
      if (!audio.classList.contains('md-embed-audio-player') && !audio.hasAttribute('data-local-media')) {
        return;
      }

      const rawPath = audio.getAttribute('data-local-media') || audio.getAttribute('title') || '';
      const relPath = this.toVaultRelativePath(ctx, rawPath);
      if (!relPath || !isAudioPath(relPath)) return;

      audio.dataset.gcEnhanced = 'true';

      const host = document.createElement('div');
      host.className = 'gc-player-embed-host';
      audio.replaceWith(host);

      const existingSrc = audio.currentSrc || audio.src || undefined;
      void this.mountIntoContainer(ctx, host, relPath, existingSrc).then((player) => {
        if (!player || !this.loaded) {
          host.replaceWith(audio);
          delete audio.dataset.gcEnhanced;
          return;
        }
        this.domPlayers.set(host, { player, originalAudio: audio });
      });
    };

    const scan = (root: ParentNode) => {
      root
        .querySelectorAll<HTMLAudioElement>('audio.md-embed-audio-player, audio[data-local-media]')
        .forEach((audio) => tryEnhanceAudio(audio));
    };

    this.domObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of Array.from(m.addedNodes)) {
          if (node instanceof HTMLAudioElement) {
            tryEnhanceAudio(node);
          } else if (node instanceof HTMLElement) {
            scan(node);
          }
        }
      }
    });

    this.domObserver.observe(document.body, { childList: true, subtree: true });
    scan(document);
  }

  private toVaultRelativePath(ctx: PluginContext, rawPath: string): string {
    const clean = rawPath.replace(/\\/g, '/').trim();
    if (!clean) return '';
    const vaultBase = ctx.vault.vaultPath?.replace(/\\/g, '/').replace(/\/+$/, '');
    if (vaultBase && clean.startsWith(`${vaultBase}/`)) {
      return normalizeVaultPath(clean.slice(vaultBase.length + 1));
    }
    return normalizeVaultPath(clean);
  }

  private async mountIntoContainer(
    ctx: PluginContext,
    container: HTMLElement,
    filePath: string,
    existingSrc?: string
  ): Promise<GemPlayer | null> {
    let audioSrc = existingSrc ?? '';
    let blobUrl: string | null = null;
    let tags: AudioTags | null = null;

    // Load companion .gems.json timings if present
    let timings: GemsTimingData | null = null;
    const gemsPath = filePath.replace(/\.[^.]+$/, '.gems.json');
    const gemsRaw = await ctx.vault.readText(gemsPath);
    if (gemsRaw) {
      timings = parseTimings(gemsRaw);
    }

    // Read binary audio for ID3 tags and (if needed) Blob playback URL
    const rawBinary = await ctx.vault.readBinaryBase64(filePath);
    if (rawBinary) {
      try {
        const bytes = base64ToBytes(rawBinary);
        if (filePath.toLowerCase().endsWith('.mp3')) {
          tags = readTags(bytes);
        }
        if (!audioSrc) {
          if (rawBinary.startsWith('data:')) {
            audioSrc = rawBinary;
          } else if (typeof Blob !== 'undefined' && typeof URL.createObjectURL === 'function') {
            const copy = new Uint8Array(bytes.byteLength);
            copy.set(bytes);
            blobUrl = URL.createObjectURL(new Blob([copy], { type: guessAudioMime(filePath) }));
            audioSrc = blobUrl;
          } else {
            audioSrc = `data:${guessAudioMime(filePath)};base64,${rawBinary}`;
          }
        }
      } catch {
        // Continue with existingSrc if decoding fails
      }
    }

    if (!audioSrc) {
      container.replaceChildren();
      const missing = document.createElement('div');
      missing.className = 'gc-player-deleted';
      missing.textContent = `Audio file not found: ${filePath}`;
      container.append(missing);
      return null;
    }

    const details = describeAudio(timings, tags);
    const player = new GemPlayer({
      container,
      ctx,
      audioSrc,
      filePath,
      timings,
      details,
      blobUrlToRevoke: blobUrl,
      onDeleted: () => {
        this.players.delete(player);
      },
    });
    player.mount();
    this.players.add(player);
    return player;
  }
}
