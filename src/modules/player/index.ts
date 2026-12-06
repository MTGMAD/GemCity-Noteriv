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
const BODY_ENABLED_CLASS = 'gc-player-enabled';
/** Grace period before destroying a detached player so CodeMirror widget rebuilds recycle it synchronously. */
const RECYCLE_GRACE_MS = 400;

const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'ogg', 'webm', 'flac', 'm4a']);
const STANDALONE_AUDIO_EMBED_RE =
  /^\s*!\[\[([^\]|]+?\.(?:mp3|wav|ogg|webm|flac|m4a))(?:\|[^\]]*)?\]\]\s*$/i;

function isAudioPath(filePath: string): boolean {
  const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
  return AUDIO_EXTENSIONS.has(ext);
}

export function extractAudioEmbedPath(lineText: string): string | null {
  const match = STANDALONE_AUDIO_EMBED_RE.exec(lineText);
  return match ? normalizeVaultPath(match[1]) : null;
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

interface MountedDomEntry {
  relPath: string;
  player: GemPlayer;
  host: HTMLElement;
}

interface ParkedDomEntry {
  relPath: string;
  player: GemPlayer;
  host: HTMLElement;
  retireTimer: number;
}

interface ActiveOverlayEntry {
  relPath: string;
  embedPath: string;
  player: GemPlayer | null;
  host: HTMLElement;
  slot: HTMLDivElement;
  lineEl: HTMLElement;
  resizeObserver: ResizeObserver | null;
}

/**
 * GemAudio Player module:
 * - Instantly hides native Noteriv `<audio>` embeds via `body.gc-player-enabled` so default
 *   audio bars NEVER flash while typing or clicking.
 * - Synchronously recycles & re-attaches live `GemPlayer` DOM cards whenever Noteriv's
 *   CodeMirror `RenderedMarkdownWidget` recreates embed spans on keystrokes/clicks — zero
 *   flashing, zero rebuilds, zero playback interruption.
 * - Keeps the live `GemPlayer` pinned right above the cursor line when the cursor enters an
 *   `![[...mp3]]` line (Obsidian-style), so the player never disappears and only interacts
 *   when the cursor sits at its very bottom edge.
 * - Renders ` ```gemplayer ` fenced code blocks via `api.markdown.registerCodeBlockProcessor`.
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
  private resizeHandler: (() => void) | null = null;
  private vaultCheckTimer: number | null = null;
  private domPlayers = new Map<HTMLAudioElement, MountedDomEntry>();
  private activeOverlays = new Map<HTMLElement, ActiveOverlayEntry>();
  private detachedPool = new Map<string, ParkedDomEntry[]>();
  private assetCache = new Map<string, CachedAudioAsset>();
  private timingsCache = new Map<string, GemsTimingData | null>();
  private renamingPaths = new Set<string>();
  private deleteHandler: ((...args: unknown[]) => void) | null = null;
  private unsubVaultWatcher: (() => void) | null = null;

  isLoaded(): boolean {
    return this.loaded;
  }

  load(ctx: PluginContext): void {
    if (this.loaded) return;
    this.ctx = ctx;

    if (typeof document !== 'undefined') {
      document.body.classList.add(BODY_ENABLED_CLASS);
    }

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

    // 2. Native Noteriv audio embed enhancer (synchronous zero-flash recycling!)
    this.startDomObserver(ctx);

    // 3. React immediately to deleted audio files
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

    if (typeof document !== 'undefined') {
      document.body.classList.remove(BODY_ENABLED_CLASS);
    }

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

    if (this.vaultCheckTimer !== null) {
      window.clearTimeout(this.vaultCheckTimer);
      this.vaultCheckTimer = null;
    }

    if (this.domObserver) {
      this.domObserver.disconnect();
      this.domObserver = null;
    }

    if (this.resizeHandler && typeof window !== 'undefined') {
      window.removeEventListener('resize', this.resizeHandler);
      this.resizeHandler = null;
    }

    // Destroy all active cursor-line overlays
    for (const entry of this.activeOverlays.values()) {
      entry.resizeObserver?.disconnect();
      entry.lineEl.classList.remove('gc-active-audio-line');
      entry.lineEl.style.removeProperty('--gc-player-overlay-h');
      entry.player?.destroy();
      if (entry.player) this.players.delete(entry.player);
      entry.slot.remove();
    }
    this.activeOverlays.clear();
    if (typeof document !== 'undefined') {
      document.querySelectorAll('.gc-player-overlay-layer').forEach((el) => el.remove());
    }

    // Destroy all parked players
    for (const list of this.detachedPool.values()) {
      for (const parked of list) {
        window.clearTimeout(parked.retireTimer);
        parked.player.destroy();
        this.players.delete(parked.player);
        parked.host.remove();
      }
    }
    this.detachedPool.clear();

    // Restore native <audio> elements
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
    this.timingsCache.clear();
    this.renamingPaths.clear();

    this.ctx = null;
    this.loaded = false;
  }

  // ── External Deletion Watcher ────────────────────────────────────────────

  private async handleAudioDeleted(ctx: PluginContext, rawPath: string): Promise<void> {
    const deleted = this.toVaultRelativePath(ctx, rawPath);
    if (!deleted || this.renamingPaths.has(deleted)) return;
    this.evictAsset(deleted);

    for (const player of [...this.players]) {
      const p = player.getFilePath();
      if (p === deleted || p.startsWith(`${deleted}/`)) {
        player.showDeleted();
        this.players.delete(player);
      }
    }

    // Remove any parked players for the deleted path too
    const parkedList = this.detachedPool.get(deleted);
    if (parkedList) {
      for (const parked of parkedList) {
        window.clearTimeout(parked.retireTimer);
        parked.player.destroy();
        parked.host.remove();
      }
      this.detachedPool.delete(deleted);
    }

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

  // ── Zero-Flash Synchronous DOM Recycling ─────────────────────────────────

  private parkEntry(entry: MountedDomEntry): void {
    const { relPath, player, host } = entry;
    const retireTimer = window.setTimeout(() => {
      const list = this.detachedPool.get(relPath);
      if (list) {
        const idx = list.findIndex((p) => p.player === player);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) this.detachedPool.delete(relPath);
      }
      if (!host.isConnected) {
        player.destroy();
        this.players.delete(player);
        host.remove();
      }
    }, RECYCLE_GRACE_MS);

    let list = this.detachedPool.get(relPath);
    if (!list) {
      list = [];
      this.detachedPool.set(relPath, list);
    }
    list.push({ relPath, player, host, retireTimer });
  }

  private claimParkedEntry(relPath: string): MountedDomEntry | null {
    const exact = this.detachedPool.get(relPath);
    if (exact && exact.length > 0) {
      const parked = exact.shift()!;
      if (exact.length === 0) this.detachedPool.delete(relPath);
      window.clearTimeout(parked.retireTimer);
      return { relPath: parked.relPath, player: parked.player, host: parked.host };
    }

    // Shorthand wikilink fallback (e.g. `![[clip.mp3]]` matching `GemCity/Audio/clip.mp3`)
    const wantedBase = relPath.split('/').pop()?.toLowerCase();
    if (!wantedBase) return null;
    for (const [key, list] of this.detachedPool) {
      if (list.length === 0) continue;
      if (key.split('/').pop()?.toLowerCase() === wantedBase) {
        const parked = list.shift()!;
        if (list.length === 0) this.detachedPool.delete(key);
        window.clearTimeout(parked.retireTimer);
        return { relPath: parked.relPath, player: parked.player, host: parked.host };
      }
    }
    return null;
  }

  private getOrCreateOverlayLayer(lineEl: HTMLElement): HTMLElement | null {
    const scroller = lineEl.closest<HTMLElement>('.cm-scroller') ?? lineEl.closest<HTMLElement>('.cm-editor');
    if (!scroller) return null;
    let layer = scroller.querySelector<HTMLElement>(':scope > .gc-player-overlay-layer');
    if (!layer) {
      layer = document.createElement('div');
      layer.className = 'gc-player-overlay-layer';
      layer.setAttribute('contenteditable', 'false');
      scroller.append(layer);
    }
    return layer;
  }

  private positionOverlayEntry(entry: ActiveOverlayEntry): void {
    const { lineEl, host, slot } = entry;
    if (!lineEl.isConnected || !slot.isConnected) return;
    const scroller = slot.closest<HTMLElement>('.cm-scroller') ?? slot.closest<HTMLElement>('.cm-editor');
    if (!scroller) return;

    const measuredH = Math.ceil(host.getBoundingClientRect().height || host.offsetHeight || 132);
    const heightStr = `${Math.max(80, measuredH)}px`;
    if (!lineEl.classList.contains('gc-active-audio-line')) {
      lineEl.classList.add('gc-active-audio-line');
    }
    if (lineEl.style.getPropertyValue('--gc-player-overlay-h') !== heightStr) {
      lineEl.style.setProperty('--gc-player-overlay-h', heightStr);
    }

    const scrollerRect = scroller.getBoundingClientRect();
    const lineRect = lineEl.getBoundingClientRect();
    const top = Math.max(0, lineRect.top - scrollerRect.top + scroller.scrollTop);
    const left = Math.max(0, lineRect.left - scrollerRect.left + scroller.scrollLeft);
    slot.style.top = `${top}px`;
    slot.style.left = `${left}px`;
    slot.style.width = lineRect.width > 0 ? `${lineRect.width}px` : '100%';
  }

  private releaseOverlayEntry(entry: ActiveOverlayEntry, shouldPark: boolean): void {
    this.activeOverlays.delete(entry.lineEl);
    entry.resizeObserver?.disconnect();
    entry.lineEl.classList.remove('gc-active-audio-line');
    entry.lineEl.style.removeProperty('--gc-player-overlay-h');
    entry.slot.remove();

    if (shouldPark && entry.player) {
      this.parkEntry({ relPath: entry.relPath, player: entry.player, host: entry.host });
    } else if (entry.player) {
      entry.player.destroy();
      this.players.delete(entry.player);
      entry.host.remove();
    } else {
      entry.host.remove();
    }
  }

  private startDomObserver(ctx: PluginContext): void {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;

    const parkDetachedEntries = () => {
      for (const [audio, entry] of [...this.domPlayers]) {
        if (!audio.isConnected) {
          this.domPlayers.delete(audio);
          this.parkEntry(entry);
        }
      }

      for (const [lineEl, overlay] of [...this.activeOverlays]) {
        const hasRenderedWidget = Boolean(lineEl.querySelector('audio, .md-embed-audio, .gc-player-embed-host'));
        const embedPath = hasRenderedWidget ? null : extractAudioEmbedPath(lineEl.textContent || '');
        if (!lineEl.isConnected || hasRenderedWidget || embedPath !== overlay.embedPath) {
          this.releaseOverlayEntry(overlay, true);
        }
      }
    };

    const enhanceAudioSync = (audio: HTMLAudioElement) => {
      if (!this.loaded || !audio.isConnected) return;
      if (audio.dataset.gcEnhanced === 'true' || this.domPlayers.has(audio)) return;
      if (audio.closest('.gc-player, .gc-player-embed-host, .gc-player-overlay-layer, #gemcity-audio-sink')) {
        return;
      }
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

      // 1. FAST PATH (0ms, synchronous before paint!):
      //    If CodeMirror just recreated this embed span on a keystroke/click or cursor leave,
      //    re-attach the EXACT existing live GemPlayer card right here!
      const recycled = this.claimParkedEntry(relPath);
      if (recycled) {
        audio.insertAdjacentElement('afterend', recycled.host);
        this.domPlayers.set(audio, recycled);
        return;
      }

      // 2. First-time mount for this audio embed
      const host = document.createElement('div');
      host.className = 'gc-player-embed-host md-img-wrapper';
      host.setAttribute('contenteditable', 'false');
      audio.insertAdjacentElement('afterend', host);

      const existingSrc = audio.currentSrc || audio.src || undefined;
      void this.mountIntoContainer(ctx, host, relPath, existingSrc).then((player) => {
        if (!player || !this.loaded) {
          player?.destroy();
          host.remove();
          return;
        }
        const entry: MountedDomEntry = { relPath, player, host };
        if (audio.isConnected) {
          this.domPlayers.set(audio, entry);
        } else {
          // If CodeMirror already swapped the node during the initial async load, park it
          // so the replacement node or active-line overlay can claim it immediately!
          this.parkEntry(entry);
        }
      });
    };

    const syncActiveAudioLines = () => {
      if (!this.loaded) return;
      const lines = document.querySelectorAll<HTMLElement>('.cm-editor .cm-content .cm-line');
      for (const lineEl of Array.from(lines)) {
        if (lineEl.querySelector('audio, .md-embed-audio, .gc-player-embed-host')) continue;
        const embedPath = extractAudioEmbedPath(lineEl.textContent || '');
        if (!embedPath) continue;

        const existing = this.activeOverlays.get(lineEl);
        if (existing) {
          this.positionOverlayEntry(existing);
          continue;
        }

        const layer = this.getOrCreateOverlayLayer(lineEl);
        if (!layer) continue;

        const slot = document.createElement('div');
        slot.className = 'gc-player-overlay-slot md-img-wrapper';
        slot.setAttribute('contenteditable', 'false');
        layer.append(slot);

        const recycled = this.claimParkedEntry(embedPath);
        if (recycled) {
          slot.append(recycled.host);
          const entry: ActiveOverlayEntry = {
            relPath: recycled.relPath,
            embedPath,
            player: recycled.player,
            host: recycled.host,
            slot,
            lineEl,
            resizeObserver: null,
          };
          if (typeof ResizeObserver !== 'undefined') {
            const ro = new ResizeObserver(() => this.positionOverlayEntry(entry));
            ro.observe(recycled.host);
            entry.resizeObserver = ro;
          }
          this.activeOverlays.set(lineEl, entry);
          this.positionOverlayEntry(entry);
          continue;
        }

        const host = document.createElement('div');
        host.className = 'gc-player-embed-host md-img-wrapper';
        host.setAttribute('contenteditable', 'false');
        slot.append(host);

        const entry: ActiveOverlayEntry = {
          relPath: embedPath,
          embedPath,
          player: null,
          host,
          slot,
          lineEl,
          resizeObserver: null,
        };
        if (typeof ResizeObserver !== 'undefined') {
          const ro = new ResizeObserver(() => this.positionOverlayEntry(entry));
          ro.observe(host);
          entry.resizeObserver = ro;
        }
        this.activeOverlays.set(lineEl, entry);
        this.positionOverlayEntry(entry);

        void this.mountIntoContainer(ctx, host, embedPath).then((player) => {
          if (!player || !this.loaded) {
            player?.destroy();
            return;
          }
          if (this.activeOverlays.get(lineEl) === entry && lineEl.isConnected) {
            entry.player = player;
            this.positionOverlayEntry(entry);
          } else {
            this.parkEntry({ relPath: embedPath, player, host });
          }
        });
      }
    };

    // Also handle `.md-embed-wrapper` audio chips that Noteriv temporarily marks `.md-embed-missing`
    // because Noteriv's internal `attachments` cache has a 30-second TTL after Export or Move!
    const enhancePendingOrMissingAudioEmbeds = (root: ParentNode) => {
      const wrappers: HTMLElement[] = [];
      if (root instanceof HTMLElement && root.classList.contains('md-embed-wrapper')) {
        wrappers.push(root);
      }
      root
        .querySelectorAll<HTMLElement>('.md-embed-wrapper:not([data-gc-missing-checked])')
        .forEach((w) => wrappers.push(w));

      for (const wrapper of wrappers) {
        if (wrapper.dataset.gcMissingChecked === 'true') continue;
        if (wrapper.querySelector('audio, .gc-player, .gc-player-embed-host')) continue;
        const chipEl = wrapper.querySelector<HTMLElement>('.md-embed') ?? wrapper;
        const rawText = (chipEl.textContent || '')
          .replace(/^[\u2190-\u21ff\u2300-\u27bf\ud83c-\udbff\udc00-\udfff\s]+/, '')
          .trim();
        const targetPart = rawText.split('|')[0].split('#')[0].trim();
        if (!targetPart || !isAudioPath(targetPart)) continue;

        const relPath = this.toVaultRelativePath(ctx, targetPart);
        if (!relPath) continue;
        wrapper.dataset.gcMissingChecked = 'true';

        // Fast path: if we already have a parked live GemPlayer (e.g. just renamed/moved!), attach synchronously!
        const recycled = this.claimParkedEntry(relPath);
        if (recycled) {
          Array.from(wrapper.children).forEach((child) => {
            if (child instanceof HTMLElement && !child.classList.contains('gc-player-embed-host')) {
              child.classList.add('gc-hidden-native-audio');
            }
          });
          wrapper.append(recycled.host);
          this.domPlayers.set(wrapper as unknown as HTMLAudioElement, recycled);
          continue;
        }

        // Otherwise check on disk right away: if the file exists (just exported or moved before
        // Noteriv's 30s attachment cache refreshed), mount GemPlayer immediately!
        void (async () => {
          const existsOnDisk = await ctx.vault.exists(relPath);
          if (!this.loaded || !wrapper.isConnected) return;
          if (wrapper.querySelector('audio, .gc-player, .gc-player-embed-host')) return;

          if (existsOnDisk) {
            Array.from(wrapper.children).forEach((child) => {
              if (child instanceof HTMLElement) {
                child.classList.add('gc-hidden-native-audio');
              }
            });
            const host = document.createElement('div');
            host.className = 'gc-player-embed-host md-img-wrapper';
            host.setAttribute('contenteditable', 'false');
            wrapper.append(host);
            const player = await this.mountIntoContainer(ctx, host, relPath);
            if (!player || !this.loaded) {
              player?.destroy();
              host.remove();
              return;
            }
            const entry: MountedDomEntry = { relPath, player, host };
            if (wrapper.isConnected) {
              this.domPlayers.set(wrapper as unknown as HTMLAudioElement, entry);
            } else {
              this.parkEntry(entry);
            }
            return;
          }

          // Truly missing on disk -> annotate clearly
          wrapper.classList.add('gc-missing-audio-badge');
          wrapper.title = `${relPath} — audio file is missing or was deleted`;
          if (!wrapper.querySelector('.gc-missing-audio-tag')) {
            const note = document.createElement('span');
            note.className = 'gc-missing-audio-tag';
            note.textContent = ' (missing audio file)';
            wrapper.append(note);
          }
        })();
      }
    };

    const scanAddedNode = (node: Node) => {
      if (node instanceof HTMLAudioElement) {
        enhanceAudioSync(node);
      } else if (node instanceof HTMLElement) {
        if (node.closest('.gc-player, .gc-player-embed-host, .gc-player-overlay-layer, #gemcity-audio-sink')) {
          return;
        }
        node
          .querySelectorAll<HTMLAudioElement>(
            'audio.md-embed-audio-player:not([data-gc-enhanced]), audio[data-local-media]:not([data-gc-enhanced])'
          )
          .forEach((audio) => enhanceAudioSync(audio));
        enhancePendingOrMissingAudioEmbeds(node);
      }
    };

    // Run synchronously in MutationObserver microtask — BEFORE the browser paints the frame!
    this.domObserver = new MutationObserver((mutations) => {
      if (!this.loaded) return;

      let sawEditorChange = false;
      const addedNodes: Node[] = [];

      for (const m of mutations) {
        const targetEl =
          m.target instanceof HTMLElement ? m.target : m.target.parentElement;
        if (
          targetEl &&
          targetEl.closest(
            '.gc-player, .gc-player-embed-host, .gc-player-overlay-layer, #gemcity-audio-sink, .gc-notice-host, .gc-export-progress'
          )
        ) {
          continue;
        }
        sawEditorChange = true;
        for (const node of Array.from(m.addedNodes)) {
          addedNodes.push(node);
        }
      }

      if (!sawEditorChange) return;

      // Park disconnected widgets & stale overlays FIRST so replacements recycle synchronously!
      parkDetachedEntries();
      for (const node of addedNodes) {
        scanAddedNode(node);
      }
      // Keep live player visible right above any active cursor line containing `![[...mp3]]`
      syncActiveAudioLines();
    });

    this.domObserver.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    this.resizeHandler = () => {
      for (const overlay of this.activeOverlays.values()) {
        this.positionOverlayEntry(overlay);
      }
    };
    window.addEventListener('resize', this.resizeHandler);

    // Initial scan for already-mounted embeds and active audio lines
    document
      .querySelectorAll<HTMLAudioElement>(
        'audio.md-embed-audio-player:not([data-gc-enhanced]), audio[data-local-media]:not([data-gc-enhanced])'
      )
      .forEach((audio) => enhanceAudioSync(audio));
    enhancePendingOrMissingAudioEmbeds(document);
    syncActiveAudioLines();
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
    this.timingsCache.delete(filePath);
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

  private async loadTimings(ctx: PluginContext, filePath: string): Promise<GemsTimingData | null> {
    if (this.timingsCache.has(filePath)) {
      return this.timingsCache.get(filePath) ?? null;
    }
    const gemsPath = filePath.replace(/\.[^.]+$/, '.gems.json');
    const gemsRaw = await ctx.vault.readText(gemsPath);
    const parsed = gemsRaw ? parseTimings(gemsRaw) : null;
    this.timingsCache.set(filePath, parsed);
    return parsed;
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

  private handleAudioRenamed(oldPath: string, newPath: string): void {
    const oldClean = normalizeVaultPath(oldPath);
    const newClean = normalizeVaultPath(newPath);
    if (!oldClean || !newClean || oldClean === newClean) return;

    const cachedAsset = this.assetCache.get(oldClean);
    if (cachedAsset) {
      this.assetCache.delete(oldClean);
      this.assetCache.set(newClean, cachedAsset);
    }

    if (this.timingsCache.has(oldClean)) {
      const cachedTimings = this.timingsCache.get(oldClean) ?? null;
      this.timingsCache.delete(oldClean);
      this.timingsCache.set(newClean, cachedTimings);
    }

    for (const entry of this.domPlayers.values()) {
      if (entry.relPath === oldClean) {
        entry.relPath = newClean;
      }
    }

    for (const overlay of this.activeOverlays.values()) {
      if (overlay.relPath === oldClean) overlay.relPath = newClean;
      if (overlay.embedPath === oldClean) overlay.embedPath = newClean;
    }

    const parked = this.detachedPool.get(oldClean);
    if (parked && parked.length > 0) {
      this.detachedPool.delete(oldClean);
      const target = this.detachedPool.get(newClean) ?? [];
      for (const item of parked) {
        item.relPath = newClean;
        target.push(item);
      }
      this.detachedPool.set(newClean, target);
    }
  }

  private async mountIntoContainer(
    ctx: PluginContext,
    container: HTMLElement,
    filePath: string,
    existingSrc?: string
  ): Promise<GemPlayer | null> {
    const [timings, asset] = await Promise.all([
      this.loadTimings(ctx, filePath),
      this.loadAudioAsset(ctx, filePath, existingSrc),
    ]);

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
      onBeforeRename: (oldPath) => {
        this.renamingPaths.add(normalizeVaultPath(oldPath));
      },
      onAfterRename: (oldPath) => {
        const clean = normalizeVaultPath(oldPath);
        window.setTimeout(() => {
          this.renamingPaths.delete(clean);
        }, 800);
      },
      onRenamed: (oldPath, newPath) => {
        this.handleAudioRenamed(oldPath, newPath);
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
