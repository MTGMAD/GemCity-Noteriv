import {
  isRecord,
  normalizeVaultPath,
  parseJsonSafe,
  type GemModule,
  type PluginContext,
} from '../../core';
import type { GemsTimingData } from '../../types';
import { base64ToBlobUrl, base64ToBytes, describeAudio, guessAudioMime } from './audio-details';
import { GemPlayer } from './gem-player';
import { getTagSize, readTags, type AudioTags } from './id3';

const CMD_TOGGLE_PLAY = 'player-toggle-play';
const CMD_STOP = 'player-stop';
const MAX_ID3_READ_BYTES = 256 * 1024;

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

interface CachedAudioAsset {
  src: string;
  revoke: string | null;
  tags: AudioTags | null;
}

/**
 * GemAudio Player module:
 * - Enhances native Noteriv `<audio class="md-embed-audio-player">` embeds without mutating
 *   CodeMirror's widget node, using `md-img-wrapper` so clicking anywhere never collapses Live Preview.
 * - Renders ` ```gemplayer ` fenced code blocks via api.markdown.registerCodeBlockProcessor.
 * - Watches BOTH `file-delete` and Noteriv's native filesystem watcher (`onVaultChanged`) so
 *   deleting an MP3 from the left sidebar immediately marks its player as deleted and cleans up its transcript.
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
  private scanTimer: number | null = null;
  private vaultCheckTimer: number | null = null;
  private domPlayers = new Map<HTMLAudioElement, { player: GemPlayer; host: HTMLElement }>();
  private assetCache = new Map<string, CachedAudioAsset>();
  private deleteHandler: ((...args: unknown[]) => void) | null = null;
  private unsubVaultWatcher: (() => void) | null = null;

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
        msg.textContent =
          'GemAudio Player: provide a vault audio path (e.g. GemCity/Audio/clip.mp3).';
        el.append(msg);
        return;
      }

      el.classList.add('md-img-wrapper');
      el.setAttribute('contenteditable', 'false');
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

    // 3. React immediately to deleted audio files (both plugin events and Tauri filesystem watcher)
    this.deleteHandler = (deletedPathArg: unknown) => {
      if (typeof deletedPathArg !== 'string') return;
      void this.handleAudioDeleted(ctx, deletedPathArg);
    };
    ctx.api.events.on('file-delete', this.deleteHandler);

    this.unsubVaultWatcher = ctx.vault.onVaultChanged((changedPath) => {
      this.scheduleMissingAudioCheck(ctx, changedPath);
    });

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

    if (this.unsubVaultWatcher) {
      this.unsubVaultWatcher();
      this.unsubVaultWatcher = null;
    }

    if (this.scanTimer !== null) {
      window.clearTimeout(this.scanTimer);
      this.scanTimer = null;
    }
    if (this.vaultCheckTimer !== null) {
      window.clearTimeout(this.vaultCheckTimer);
      this.vaultCheckTimer = null;
    }

    if (this.domObserver) {
      this.domObserver.disconnect();
      this.domObserver = null;
    }

    for (const [audio, entry] of this.domPlayers) {
      entry.player.destroy();
      this.players.delete(entry.player);
      entry.host.remove();
      audio.classList.remove('gc-hidden-native-audio');
      delete audio.dataset.gcEnhanced;
    }
    this.domPlayers.clear();

    for (const player of [...this.players]) {
      player.destroy();
    }
    this.players.clear();

    for (const asset of this.assetCache.values()) {
      if (asset.revoke) {
        try {
          URL.revokeObjectURL(asset.revoke);
        } catch {
          // Ignore revoke errors
        }
      }
    }
    this.assetCache.clear();

    this.ctx = null;
    this.loaded = false;
  }

  // ── External Deletion Watcher (Left File Picker / OS) ────────────────────

  private async handleAudioDeleted(ctx: PluginContext, rawPath: string): Promise<void> {
    const deleted = this.toVaultRelativePath(ctx, rawPath);
    if (!deleted) return;
    this.evictAsset(deleted);

    for (const player of [...this.players]) {
      const p = player.getFilePath();
      if (p === deleted || p.startsWith(`${deleted}/`)) {
        player.showDeleted();
        this.players.delete(player);
      }
    }

    // If an MP3 was deleted externally, move its orphaned .gems.json transcript to Trash too
    if (isAudioPath(deleted)) {
      const gemsPath = deleted.replace(/\.[^.]+$/, '.gems.json');
      if (await ctx.vault.exists(gemsPath)) {
        await ctx.vault.trashFile(gemsPath);
      }
    }
  }

  private scheduleMissingAudioCheck(ctx: PluginContext, changedPath: string): void {
    const relChanged = this.toVaultRelativePath(ctx, changedPath);
    if (relChanged && isAudioPath(relChanged)) {
      void (async () => {
        if (!(await ctx.vault.exists(relChanged))) {
          await this.handleAudioDeleted(ctx, relChanged);
        }
      })();
    }

    if (this.vaultCheckTimer !== null) return;
    this.vaultCheckTimer = window.setTimeout(() => {
      this.vaultCheckTimer = null;
      if (!this.loaded || this.players.size === 0) return;
      void (async () => {
        for (const player of [...this.players]) {
          const path = player.getFilePath();
          if (!(await ctx.vault.exists(path))) {
            await this.handleAudioDeleted(ctx, path);
          }
        }
      })();
    }, 150);
  }

  // ── Native Audio Embed Enhancement (CodeMirror-safe) ─────────────────────

  private startDomObserver(ctx: PluginContext): void {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;

    const cleanupDetached = () => {
      for (const [audio, entry] of [...this.domPlayers]) {
        if (!audio.isConnected) {
          entry.player.destroy();
          this.players.delete(entry.player);
          entry.host.remove();
          this.domPlayers.delete(audio);
        }
      }
    };

    const tryEnhanceAudio = (audio: HTMLAudioElement) => {
      if (!this.loaded || !audio.isConnected) return;
      if (audio.dataset.gcEnhanced === 'true' || this.domPlayers.has(audio)) return;
      if (audio.closest('.gc-player, .gc-player-embed-host')) return;
      if (
        !audio.classList.contains('md-embed-audio-player') &&
        !audio.hasAttribute('data-local-media')
      ) {
        return;
      }

      const rawPath = audio.getAttribute('data-local-media') || audio.getAttribute('title') || '';
      const relPath = this.toVaultRelativePath(ctx, rawPath);
      if (!relPath || !isAudioPath(relPath)) return;

      audio.dataset.gcEnhanced = 'true';
      audio.classList.add('gc-hidden-native-audio');

      const existingNext = audio.nextElementSibling;
      if (existingNext?.classList.contains('gc-player-embed-host')) {
        existingNext.remove();
      }

      // `md-img-wrapper` tells Noteriv's CodeMirror widget to ignore mousedown inside the host
      const host = document.createElement('div');
      host.className = 'gc-player-embed-host md-img-wrapper';
      host.setAttribute('contenteditable', 'false');
      audio.insertAdjacentElement('afterend', host);

      const existingSrc = audio.currentSrc || audio.src || undefined;
      void this.mountIntoContainer(ctx, host, relPath, existingSrc).then((player) => {
        if (!player || !this.loaded || !audio.isConnected) {
          player?.destroy();
          host.remove();
          audio.classList.remove('gc-hidden-native-audio');
          delete audio.dataset.gcEnhanced;
          return;
        }
        this.domPlayers.set(audio, { player, host });
      });
    };

    /** Also annotate Noteriv's broken/missing wikilink pills that point to deleted audio files. */
    const annotateMissingAudioEmbeds = () => {
      document
        .querySelectorAll<HTMLElement>('.md-embed-wrapper:not([data-gc-missing-checked])')
        .forEach((wrapper) => {
          if (wrapper.querySelector('audio, .gc-player, .gc-player-embed-host')) return;
          const text = (wrapper.textContent || '').trim();
          if (!text || !isAudioPath(text)) return;
          wrapper.dataset.gcMissingChecked = 'true';
          wrapper.classList.add('gc-missing-audio-badge');
          wrapper.title = `${text} — audio file is missing or was deleted`;
          const note = document.createElement('span');
          note.className = 'gc-missing-audio-tag';
          note.textContent = ' (missing audio file)';
          wrapper.append(note);
        });
    };

    const runScan = () => {
      this.scanTimer = null;
      if (!this.loaded) return;
      cleanupDetached();
      document
        .querySelectorAll<HTMLAudioElement>(
          'audio.md-embed-audio-player:not([data-gc-enhanced]), audio[data-local-media]:not([data-gc-enhanced])'
        )
        .forEach((audio) => tryEnhanceAudio(audio));
      annotateMissingAudioEmbeds();
    };

    const scheduleScan = () => {
      if (this.scanTimer !== null) return;
      this.scanTimer = window.setTimeout(runScan, 60);
    };

    this.domObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.target instanceof HTMLElement && m.target.closest('.gc-player, .gc-player-embed-host')) {
          continue;
        }
        if (m.addedNodes.length > 0 || m.removedNodes.length > 0) {
          scheduleScan();
          break;
        }
      }
    });

    this.domObserver.observe(document.body, { childList: true, subtree: true });
    scheduleScan();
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

  private evictAsset(filePath: string): void {
    const cached = this.assetCache.get(filePath);
    if (!cached) return;
    if (cached.revoke) {
      try {
        URL.revokeObjectURL(cached.revoke);
      } catch {
        // Ignore revoke errors
      }
    }
    this.assetCache.delete(filePath);
  }

  private async loadAudioAsset(
    ctx: PluginContext,
    filePath: string,
    existingSrc?: string
  ): Promise<CachedAudioAsset | null> {
    const cached = this.assetCache.get(filePath);
    if (cached) return cached;

    const rawBinary = await ctx.vault.readBinaryBase64(filePath);
    if (!rawBinary) {
      return existingSrc ? { src: existingSrc, revoke: null, tags: null } : null;
    }

    let tags: AudioTags | null = null;
    if (filePath.toLowerCase().endsWith('.mp3')) {
      try {
        const head = base64ToBytes(rawBinary, 16);
        const tagSize = getTagSize(head);
        if (tagSize !== null) {
          const id3Bytes = base64ToBytes(rawBinary, Math.min(tagSize, MAX_ID3_READ_BYTES));
          tags = readTags(id3Bytes);
        }
      } catch {
        tags = null;
      }
    }

    const media = existingSrc
      ? { src: existingSrc, revoke: null }
      : await base64ToBlobUrl(rawBinary, guessAudioMime(filePath));

    const asset: CachedAudioAsset = {
      src: media.src,
      revoke: media.revoke,
      tags,
    };
    this.assetCache.set(filePath, asset);
    return asset;
  }

  private async mountIntoContainer(
    ctx: PluginContext,
    container: HTMLElement,
    filePath: string,
    existingSrc?: string
  ): Promise<GemPlayer | null> {
    let timings: GemsTimingData | null = null;
    const gemsPath = filePath.replace(/\.[^.]+$/, '.gems.json');
    const gemsRaw = await ctx.vault.readText(gemsPath);
    if (gemsRaw) {
      timings = parseTimings(gemsRaw);
    }

    const asset = await this.loadAudioAsset(ctx, filePath, existingSrc);
    if (!asset?.src) {
      container.replaceChildren();
      const missing = document.createElement('div');
      missing.className = 'gc-player-deleted';
      missing.textContent = `${filePath.split('/').pop() || filePath} is missing or was deleted.`;
      container.append(missing);
      return null;
    }

    const details = describeAudio(timings, asset.tags);
    const player = new GemPlayer({
      container,
      ctx,
      audioSrc: asset.src,
      filePath,
      timings,
      details,
      blobUrlToRevoke: null,
      onRenamed: (oldPath) => {
        this.evictAsset(oldPath);
      },
      onDeleted: (deletedPath) => {
        this.evictAsset(deletedPath);
        this.players.delete(player);
      },
    });
    player.mount();
    this.players.add(player);
    return player;
  }
}
