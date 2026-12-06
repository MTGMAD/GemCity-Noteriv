import {
  Modal,
  asyncHandler,
  confirmAction,
  getErrorMessage,
  markAudioActive,
  needsAudioWake,
  normalizeVaultPath,
  wakeAudioOutput,
  type PluginContext,
} from '../../core';
import type { ActivePlayback, GemsTimingChunk, GemsTimingData } from '../../types';
import {
  expandTimingChunks,
  removeAudioEmbedFromMarkdown,
  rewriteAudioEmbedInMarkdown,
} from './note-embed';

const SPEED_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: '0.50', label: '0.50x' },
  { value: '0.75', label: '0.75x' },
  { value: '1.0', label: '1.0x' },
  { value: '1.25', label: '1.25x' },
  { value: '1.50', label: '1.50x' },
  { value: '1.75', label: '1.75x' },
  { value: '2.0', label: '2.0x' },
];

export interface GemPlayerOptions {
  container: HTMLElement;
  ctx: PluginContext;
  audioSrc: string;
  filePath: string;
  timings: GemsTimingData | null;
  details: string[];
  blobUrlToRevoke?: string | null;
  onBeforeRename?: (oldPath: string) => void;
  onAfterRename?: (oldPath: string) => void;
  onRenamed?: (oldPath: string, newPath: string) => void;
  onDeleted?: (path: string) => void;
}

/** Position a fixed portal popup cleanly above (or below) an anchor button, never clipped by editor overflow. */
function positionPortal(popup: HTMLElement, anchor: HTMLElement, alignRight = false): void {
  const rect = anchor.getBoundingClientRect();
  popup.style.position = 'fixed';
  popup.style.zIndex = '99999';
  popup.style.visibility = 'hidden';
  document.body.append(popup);

  const popRect = popup.getBoundingClientRect();
  const margin = 6;

  let top = rect.top - popRect.height - margin;
  if (top < margin) {
    top = rect.bottom + margin;
  }
  top = Math.max(margin, Math.min(window.innerHeight - popRect.height - margin, top));

  let left = alignRight ? rect.right - popRect.width : rect.left;
  left = Math.max(margin, Math.min(window.innerWidth - popRect.width - margin, left));

  popup.style.top = `${Math.round(top)}px`;
  popup.style.left = `${Math.round(left)}px`;
  popup.style.visibility = 'visible';
}

/**
 * Rich in-document audio player for Noteriv.
 *
 * - Plays directly on HTMLAudioElement for instant WebKitGTK/GStreamer start.
 * - Cleanly resets GStreamer's playback segment on live speed changes.
 * - Portals speed & volume popovers onto document.body so they always stay on top.
 * - Subdivides long .gems.json chunks into sentence/clause segments for true follow-along.
 * - Uses Noteriv's `md-img-wrapper` class + event guards so Live Preview never collapses on click.
 */
export class GemPlayer {
  private readonly container: HTMLElement;
  private readonly ctx: PluginContext;
  private readonly audioEl: HTMLAudioElement;
  private readonly segments: GemsTimingChunk[];
  private readonly details: string[];
  private readonly blobUrlToRevoke: string | null;
  private readonly onBeforeRenameCb?: (oldPath: string) => void;
  private readonly onAfterRenameCb?: (oldPath: string) => void;
  private readonly onRenamedCb?: (oldPath: string, newPath: string) => void;
  private readonly onDeletedCb?: (path: string) => void;

  private filePath: string;
  private audioCtx: AudioContext | null = null;
  private sourceNode: MediaElementAudioSourceNode | null = null;
  private gainNode: GainNode | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private animFrameId: number | null = null;

  private filenameEl!: HTMLSpanElement;
  private timeDisplay!: HTMLSpanElement;
  private canvas!: HTMLCanvasElement;
  private progressBar!: HTMLInputElement;
  private playBtn!: HTMLButtonElement;
  private readAlongBtn!: HTMLButtonElement;
  private speedBtn!: HTMLButtonElement;
  private gainBtn!: HTMLButtonElement;
  private transcriptEl: HTMLDivElement | null = null;

  private currentSpeed = 1.0;
  private currentGain = 1.0;
  private transcriptVisible = false;
  private lastActiveSegment = -1;

  private activePortal: { el: HTMLElement; cleanup: () => void } | null = null;
  private activeBridge: ActivePlayback | null = null;
  private playToken = 0;
  private isStarting = false;
  private destroyed = false;
  private waveformSeeds: number[] = [];

  constructor(options: GemPlayerOptions) {
    this.container = options.container;
    this.ctx = options.ctx;
    this.filePath = normalizeVaultPath(options.filePath);
    this.segments = options.timings?.chunks ? expandTimingChunks(options.timings.chunks) : [];
    this.details = options.details;
    this.blobUrlToRevoke = options.blobUrlToRevoke ?? null;
    this.onBeforeRenameCb = options.onBeforeRename;
    this.onAfterRenameCb = options.onAfterRename;
    this.onRenamedCb = options.onRenamed;
    this.onDeletedCb = options.onDeleted;
    this.waveformSeeds = this.buildWaveformSeeds(this.filePath);
    this.currentGain = Math.max(0.5, Math.min(3.0, this.ctx.settings.get().gemPlayerDefaultGain));

    this.audioEl = new Audio();
    if (/^https?:\/\//i.test(options.audioSrc)) {
      this.audioEl.crossOrigin = 'anonymous';
    }
    if ('preservesPitch' in this.audioEl) {
      (this.audioEl as HTMLAudioElement & { preservesPitch?: boolean }).preservesPitch = true;
    }
    this.audioEl.preload = 'metadata';
    this.audioEl.style.display = 'none';
    this.audioEl.src = options.audioSrc;

    this.buildUI();
    // Attach audio element to a hidden body sink so CodeMirror widget DOM swaps
    // (which re-parent the visual player card) NEVER detach or hiccup active playback.
    let sink = document.getElementById('gemcity-audio-sink');
    if (!sink) {
      sink = document.createElement('div');
      sink.id = 'gemcity-audio-sink';
      sink.style.display = 'none';
      document.body.append(sink);
    }
    sink.append(this.audioEl);
    this.wireAudioEvents();
  }

  getFilePath(): string {
    return this.filePath;
  }

  /** Returns the underlying HTMLAudioElement (useful for tests & diagnostics). */
  getAudioElement(): HTMLAudioElement {
    return this.audioEl;
  }

  mount(): void {
    this.syncCanvasSize();
    this.drawWaveform(false);
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        this.syncCanvasSize();
        this.drawWaveform(!this.audioEl.paused);
      });
      this.resizeObserver.observe(this.container);
    }
  }

  showDeleted(): void {
    this.destroy();
    this.container.replaceChildren();
    this.container.classList.remove('gc-player');
    const msg = document.createElement('div');
    msg.className = 'gc-player-deleted';
    const name = this.filePath.split('/').pop() || 'This audio';
    msg.textContent = `${name} was deleted.`;
    this.container.append(msg);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;

    this.closePortal();
    this.pause();
    this.stopVisualizer();
    this.unregisterActivePlayback();
    this.audioEl.remove();

    const sink = document.getElementById('gemcity-audio-sink');
    if (sink && sink.childElementCount === 0) {
      sink.remove();
    }

    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => undefined);
      this.audioCtx = null;
      this.sourceNode = null;
      this.gainNode = null;
    }
    if (this.blobUrlToRevoke) {
      try {
        URL.revokeObjectURL(this.blobUrlToRevoke);
      } catch {
        // Ignore revoke errors
      }
    }
  }

  // ── UI ───────────────────────────────────────────────────────────────────

  private buildUI(): void {
    this.container.replaceChildren();
    // `md-img-wrapper` tells Noteriv's CodeMirror RenderedMarkdownWidget.ignoreEvent() to
    // ignore all mousedown events inside the player so clicking anywhere never collapses Live Preview.
    this.container.classList.add('gc-player', 'md-img-wrapper');
    this.container.setAttribute('contenteditable', 'false');

    const isInteractiveControl = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      return Boolean(target.closest('button, input, select, textarea, a, .gc-player-chunk'));
    };

    this.container.addEventListener('mousedown', (e) => {
      e.stopPropagation();
      // Prevent placing a text caret / focus inside CodeMirror when clicking non-control areas
      if (!isInteractiveControl(e.target)) {
        e.preventDefault();
      }
    });

    for (const evtName of [
      'mouseup',
      'pointerdown',
      'pointerup',
      'click',
      'dblclick',
      'touchstart',
      'focusin',
      'keydown',
    ] as const) {
      this.container.addEventListener(evtName, (e) => e.stopPropagation());
    }

    // Title row
    const titleRow = document.createElement('div');
    titleRow.className = 'gc-player-title-row';

    const icon = document.createElement('span');
    icon.className = 'gc-player-icon';
    icon.textContent = '🎵';

    this.filenameEl = document.createElement('span');
    this.filenameEl.className = 'gc-player-filename';
    this.filenameEl.textContent = this.filePath.split('/').pop() || 'Audio';
    this.filenameEl.title = this.filePath;

    const renameBtn = this.makeIconBtn('✎', 'Rename or move', 'gc-player-action-btn');
    renameBtn.addEventListener(
      'click',
      asyncHandler(async () => {
        await this.openRenameModal();
      })
    );

    const downloadBtn = this.makeIconBtn('⬇', 'Save copy as…', 'gc-player-action-btn');
    downloadBtn.addEventListener(
      'click',
      asyncHandler(async () => {
        await this.downloadCopy();
      })
    );

    const deleteBtn = this.makeIconBtn('🗑', 'Delete audio', 'gc-player-action-btn gc-player-delete-btn');
    deleteBtn.addEventListener(
      'click',
      asyncHandler(async () => {
        await this.confirmAndDelete();
      })
    );

    this.timeDisplay = document.createElement('span');
    this.timeDisplay.className = 'gc-player-time';
    this.timeDisplay.textContent = '0:00 / 0:00';

    titleRow.append(icon, this.filenameEl, renameBtn, downloadBtn, deleteBtn, this.timeDisplay);
    this.container.append(titleRow);

    // Metadata details
    if (this.details.length > 0) {
      const detailsEl = document.createElement('div');
      detailsEl.className = 'gc-player-details';
      for (const line of this.details) {
        const div = document.createElement('div');
        div.textContent = line;
        detailsEl.append(div);
      }
      this.container.append(detailsEl);
    }

    // Waveform canvas (click to seek)
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'gc-player-canvas';
    this.canvas.width = 600;
    this.canvas.height = 32;
    this.canvas.addEventListener('click', (e) => {
      const dur = this.audioEl.duration || 0;
      if (!dur || !Number.isFinite(dur)) return;
      const rect = this.canvas.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      this.seekTo(ratio * dur);
    });
    this.container.append(this.canvas);

    // Seek progress bar
    this.progressBar = document.createElement('input');
    this.progressBar.type = 'range';
    this.progressBar.min = '0';
    this.progressBar.max = '1000';
    this.progressBar.value = '0';
    this.progressBar.className = 'gc-player-progress';
    this.progressBar.setAttribute('aria-label', 'Playback position');
    this.progressBar.addEventListener('mousemove', (e) => this.updateHoverSeekTitle(e.clientX));
    this.progressBar.addEventListener('input', () => {
      const dur = this.audioEl.duration || 0;
      if (!dur || !Number.isFinite(dur)) return;
      const ratio = Number.parseFloat(this.progressBar.value) / 1000;
      this.seekTo(ratio * dur);
    });
    this.container.append(this.progressBar);

    // Controls row
    const controls = document.createElement('div');
    controls.className = 'gc-player-controls';

    const rewindBtn = this.makeIconBtn('↺ 10s', 'Rewind 10 seconds', 'gc-player-btn');
    rewindBtn.addEventListener('click', () => this.skipBackward(10));

    this.playBtn = this.makeIconBtn('▶', 'Play', 'gc-player-btn gc-player-play-btn');
    this.playBtn.addEventListener('click', () => this.togglePlayPause());

    const stopBtn = this.makeIconBtn('■', 'Stop', 'gc-player-btn');
    stopBtn.addEventListener('click', () => this.stop());

    const skipBtn = this.makeIconBtn('10s ↻', 'Skip forward 10 seconds', 'gc-player-btn');
    skipBtn.addEventListener('click', () => this.skipForward(10));

    // Portaled speed popover button
    this.speedBtn = this.makeIconBtn('1.0x ▾', 'Playback speed', 'gc-player-btn gc-player-speed-btn');
    this.speedBtn.dataset.currentSpeed = '1';
    this.speedBtn.addEventListener('click', (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      this.toggleSpeedPortal();
    });

    // Read-along toggle button
    this.readAlongBtn = this.makeIconBtn('📝', 'Toggle transcript', 'gc-player-btn gc-player-transcript-btn');
    this.readAlongBtn.addEventListener('click', () => {
      if (!this.transcriptEl) return;
      this.transcriptVisible = !this.transcriptVisible;
      this.updateTranscriptVisibility();
      this.updateReadAlongBtnState();
      if (this.transcriptVisible) {
        this.highlightTranscriptChunk(true);
      }
    });

    const spacer = document.createElement('div');
    spacer.className = 'gc-player-spacer';

    // Portaled volume / gain boost button
    this.gainBtn = this.makeIconBtn('🔊', 'Volume boost', 'gc-player-btn gc-player-gain-btn');
    this.gainBtn.addEventListener('click', (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      this.toggleGainPortal();
    });
    this.applyGain(this.currentGain, false);

    controls.append(
      rewindBtn,
      this.playBtn,
      stopBtn,
      skipBtn,
      this.speedBtn,
      this.readAlongBtn,
      spacer,
      this.gainBtn
    );
    this.container.append(controls);

    // Synced follow-along transcript strip
    if (this.segments.length > 0) {
      this.transcriptEl = document.createElement('div');
      this.transcriptEl.className = 'gc-player-transcript is-hidden';
      for (let i = 0; i < this.segments.length; i++) {
        const seg = this.segments[i];
        const span = document.createElement('span');
        span.className = 'gc-player-chunk';
        span.dataset.chunkIndex = String(i);
        span.textContent = seg.text + (i < this.segments.length - 1 ? ' ' : '');
        span.addEventListener('click', (e) => {
          e.stopPropagation();
          this.seekTo(seg.startTime);
          if (this.audioEl.paused) this.start();
        });
        this.transcriptEl.append(span);
      }
      this.container.append(this.transcriptEl);
    }

    this.updateTranscriptVisibility();
    this.updateReadAlongBtnState();
  }

  private makeIconBtn(label: string, ariaLabel: string, className: string): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = className;
    btn.textContent = label;
    btn.title = ariaLabel;
    btn.setAttribute('aria-label', ariaLabel);
    return btn;
  }

  // ── Portaled Popovers (Always on top, outside CodeMirror DOM) ────────────

  private closePortal(): void {
    if (!this.activePortal) return;
    this.activePortal.cleanup();
    this.activePortal.el.remove();
    this.activePortal = null;
  }

  private openPortal(portalEl: HTMLElement, anchor: HTMLElement, alignRight = false): void {
    this.closePortal();
    positionPortal(portalEl, anchor, alignRight);

    const onOutside = (evt: MouseEvent) => {
      const target = evt.target as Node | null;
      if (target && (portalEl.contains(target) || anchor.contains(target))) return;
      this.closePortal();
    };
    const onKey = (evt: KeyboardEvent) => {
      if (evt.key === 'Escape') this.closePortal();
    };
    const onScrollOrResize = () => {
      if (!anchor.isConnected) {
        this.closePortal();
        return;
      }
      positionPortal(portalEl, anchor, alignRight);
    };

    document.addEventListener('mousedown', onOutside, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onScrollOrResize, true);
    window.addEventListener('resize', onScrollOrResize);

    this.activePortal = {
      el: portalEl,
      cleanup: () => {
        document.removeEventListener('mousedown', onOutside, true);
        document.removeEventListener('keydown', onKey, true);
        window.removeEventListener('scroll', onScrollOrResize, true);
        window.removeEventListener('resize', onScrollOrResize);
      },
    };
  }

  private toggleSpeedPortal(): void {
    if (this.activePortal?.el.classList.contains('gc-portal-speed')) {
      this.closePortal();
      return;
    }

    const menu = document.createElement('div');
    menu.className = 'gc-portal-popover gc-portal-speed';
    menu.setAttribute('role', 'menu');

    for (const opt of SPEED_OPTIONS) {
      const rate = Number.parseFloat(opt.value);
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'gc-player-speed-option';
      item.dataset.speed = opt.value;
      item.textContent = opt.label;
      if (Math.abs(rate - this.currentSpeed) < 0.001) {
        item.classList.add('is-selected');
      }
      item.addEventListener('mousedown', (e) => e.stopPropagation());
      item.addEventListener('click', (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
        this.applySpeed(rate, opt.label);
        this.closePortal();
      });
      menu.append(item);
    }

    this.openPortal(menu, this.speedBtn, false);
  }

  private toggleGainPortal(): void {
    if (this.activePortal?.el.classList.contains('gc-portal-gain')) {
      this.closePortal();
      return;
    }

    const popover = document.createElement('div');
    popover.className = 'gc-portal-popover gc-portal-gain';

    const slider = document.createElement('input');
    slider.type = 'range';
    slider.min = '50';
    slider.max = '300';
    slider.value = String(Math.round(this.currentGain * 100));
    slider.className = 'gc-player-gain-slider';
    slider.setAttribute('aria-label', 'Volume boost percentage');

    const readout = document.createElement('span');
    readout.className = 'gc-player-gain-value';
    readout.textContent = `${Math.round(this.currentGain * 100)}%`;

    slider.addEventListener('input', () => {
      const pct = Number.parseInt(slider.value, 10);
      readout.textContent = `${pct}%`;
      this.applyGain(pct / 100);
    });

    popover.append(slider, readout);
    this.openPortal(popover, this.gainBtn, true);
  }

  // ── Playback, Speed & Gain ───────────────────────────────────────────────

  private wireAudioEvents(): void {
    this.audioEl.addEventListener('loadedmetadata', () => {
      this.updateTimeDisplay();
      this.updateProgressBar();
      this.drawWaveform(!this.audioEl.paused);
    });
    this.audioEl.addEventListener('timeupdate', () => {
      this.updateTimeDisplay();
      this.updateProgressBar();
      this.highlightTranscriptChunk(false);
      if (this.audioEl.paused) this.drawWaveform(false);
    });
    this.audioEl.addEventListener('play', () => {
      this.playBtn.textContent = '⏸';
      this.playBtn.setAttribute('aria-label', 'Pause');
      markAudioActive();
      this.registerActivePlayback();
      this.startVisualizer();
    });
    this.audioEl.addEventListener('playing', () => {
      markAudioActive();
      if (Math.abs(this.audioEl.playbackRate - this.currentSpeed) > 0.01) {
        this.audioEl.defaultPlaybackRate = this.currentSpeed;
        this.audioEl.playbackRate = this.currentSpeed;
      }
    });
    this.audioEl.addEventListener('pause', () => {
      markAudioActive();
      this.playBtn.textContent = '▶';
      this.playBtn.setAttribute('aria-label', 'Play');
      this.stopVisualizer();
      this.drawWaveform(false);
      this.ctx.events.emit('playback-changed', this.ctx.activePlayback);
    });
    this.audioEl.addEventListener('ended', () => {
      markAudioActive();
      this.handleEnded();
    });
  }

  private ensureGainGraph(): void {
    if (this.audioCtx || typeof AudioContext === 'undefined') return;
    try {
      this.audioCtx = new AudioContext();
      this.sourceNode = this.audioCtx.createMediaElementSource(this.audioEl);
      this.gainNode = this.audioCtx.createGain();
      this.gainNode.gain.value = this.currentGain;
      this.sourceNode.connect(this.gainNode);
      this.gainNode.connect(this.audioCtx.destination);
    } catch {
      this.audioCtx = null;
      this.sourceNode = null;
      this.gainNode = null;
    }
  }

  private applyGain(multiplier: number, allowGraphCreation = true): void {
    this.currentGain = Math.max(0.5, Math.min(3.0, multiplier));
    if (this.currentGain <= 1.0 && !this.gainNode) {
      this.audioEl.volume = this.currentGain;
      return;
    }
    this.audioEl.volume = 1.0;
    if (allowGraphCreation && !this.gainNode) {
      this.ensureGainGraph();
    }
    if (this.gainNode && this.audioCtx) {
      if (this.audioCtx.state === 'suspended') {
        void this.audioCtx.resume().catch(() => undefined);
      }
      this.gainNode.gain.setValueAtTime(this.currentGain, this.audioCtx.currentTime);
    }
  }

  /**
   * Applies playback speed directly without pausing or issuing a conflicting currentTime seek
   * (which cancels GStreamer's async rate seek on WebKitGTK). If GStreamer stalls or rejects
   * the rate under preservesPitch, automatically retries with preservesPitch=false.
   */
  private applySpeed(rate: number, label: string): void {
    if (!Number.isFinite(rate) || rate <= 0) return;
    this.currentSpeed = rate;
    this.speedBtn.textContent = `${label} ▾`;
    this.speedBtn.dataset.currentSpeed = String(rate);

    const wasPlaying = !this.audioEl.paused;
    this.audioEl.defaultPlaybackRate = rate;
    this.audioEl.playbackRate = rate;

    if (!wasPlaying) return;

    // Guard: if Linux WebKitGTK/GStreamer stalled or snapped playbackRate back because
    // scaletempo (preservesPitch) failed on this stream, retry once without pitch-shift filter.
    window.setTimeout(() => {
      if (this.destroyed || this.currentSpeed !== rate) return;
      const rateReverted = Math.abs(this.audioEl.playbackRate - rate) > 0.05;
      if (this.audioEl.paused || rateReverted) {
        if ('preservesPitch' in this.audioEl) {
          (this.audioEl as HTMLAudioElement & { preservesPitch?: boolean }).preservesPitch = false;
        }
        this.audioEl.defaultPlaybackRate = rate;
        this.audioEl.playbackRate = rate;
        if (this.audioEl.paused) {
          void this.audioEl.play().catch(() => undefined);
        }
      }
    }, 150);
  }

  private beginAudioPlay(): void {
    if (this.destroyed) return;
    if (this.currentGain > 1.0 && !this.gainNode) {
      this.ensureGainGraph();
    }
    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      void this.audioCtx.resume().catch(() => undefined);
    }
    this.audioEl.defaultPlaybackRate = this.currentSpeed;
    this.audioEl.playbackRate = this.currentSpeed;
    markAudioActive();
    const promise = this.audioEl.play();
    if (promise && typeof promise.catch === 'function') {
      promise.catch((error: unknown) => {
        if ((error as { name?: string } | null)?.name === 'AbortError') return;
        this.playBtn.textContent = '▶';
        this.playBtn.setAttribute('aria-label', 'Play');
        const name = this.filePath.split('/').pop() || 'audio';
        this.ctx.notify(`Could not play ${name}: ${getErrorMessage(error)}`, 5000);
      });
    }
  }

  start(): void {
    if (this.destroyed) return;
    const token = ++this.playToken;

    if (needsAudioWake()) {
      this.isStarting = true;
      this.playBtn.textContent = '⏸';
      this.playBtn.setAttribute('aria-label', 'Pause');
      this.registerActivePlayback();
      void wakeAudioOutput().then(() => {
        if (this.destroyed || token !== this.playToken) return;
        this.isStarting = false;
        this.beginAudioPlay();
      });
      return;
    }

    this.isStarting = false;
    this.beginAudioPlay();
  }

  pause(): void {
    this.playToken++;
    if (this.isStarting) {
      this.isStarting = false;
      this.playBtn.textContent = '▶';
      this.playBtn.setAttribute('aria-label', 'Play');
      this.ctx.events.emit('playback-changed', this.ctx.activePlayback);
    }
    this.audioEl.pause();
  }

  stop(): void {
    this.playToken++;
    this.isStarting = false;
    this.pause();
    this.audioEl.currentTime = 0;
    this.handleEnded();
  }

  togglePlayPause(): void {
    if (this.audioEl.paused && !this.isStarting) {
      this.start();
    } else {
      this.pause();
    }
  }

  seekTo(seconds: number): void {
    const dur = this.audioEl.duration || 0;
    const clamped =
      dur > 0 && Number.isFinite(dur) ? Math.max(0, Math.min(dur, seconds)) : Math.max(0, seconds);
    this.audioEl.currentTime = clamped;
    this.updateTimeDisplay();
    this.updateProgressBar();
    this.highlightTranscriptChunk(true);
    this.drawWaveform(!this.audioEl.paused);
  }

  skipForward(seconds: number): void {
    this.seekTo(this.audioEl.currentTime + seconds);
  }

  skipBackward(seconds: number): void {
    this.seekTo(this.audioEl.currentTime - seconds);
  }

  private handleEnded(): void {
    this.playBtn.textContent = '▶';
    this.playBtn.setAttribute('aria-label', 'Play');
    this.stopVisualizer();
    this.unregisterActivePlayback();
    this.progressBar.value = '0';
    this.updateProgressVisual(0);
    this.updateTimeDisplay();
    this.clearTranscriptHighlight();
    this.drawWaveform(false);
  }

  private registerActivePlayback(): void {
    if (!this.activeBridge) {
      const getLabel = () => this.filePath.split('/').pop() || 'Audio';
      this.activeBridge = {
        type: 'gemplayer',
        get label() {
          return getLabel();
        },
        pause: () => this.pause(),
        resume: () => this.start(),
        stop: () => this.stop(),
        skipForward: (s) => this.skipForward(s),
        skipBackward: (s) => this.skipBackward(s),
        isPlaying: () => this.isStarting || !this.audioEl.paused,
        isPaused: () => !this.isStarting && this.audioEl.paused && this.audioEl.currentTime > 0,
      };
    }
    this.ctx.setActivePlayback(this.activeBridge);
  }

  private unregisterActivePlayback(): void {
    if (this.activeBridge) {
      this.ctx.clearActivePlayback(this.activeBridge);
    }
  }

  // ── Rename / Move Modal (with Vault Folder Picker & Browse…) ─────────────

  private async openRenameModal(): Promise<void> {
    const slashIdx = this.filePath.lastIndexOf('/');
    const currentFolder = slashIdx >= 0 ? this.filePath.slice(0, slashIdx) : '';
    const fullName = slashIdx >= 0 ? this.filePath.slice(slashIdx + 1) : this.filePath;
    const dotIdx = fullName.lastIndexOf('.');
    const baseName = dotIdx > 0 ? fullName.slice(0, dotIdx) : fullName;
    const ext = dotIdx > 0 ? fullName.slice(dotIdx) : '';

    const defaultAudioFolder = this.ctx.settings.get().audioSaveFolder || 'GemCity/Audio';
    const vaultFolders = await this.ctx.vault.listVaultFolders([defaultAudioFolder, currentFolder]);

    const modal = new Modal({ title: 'Rename or move audio', width: 500 });

    // File name row
    const nameLabel = document.createElement('label');
    nameLabel.className = 'gc-setting-label';
    nameLabel.textContent = 'File name';

    const nameRow = document.createElement('div');
    nameRow.className = 'gc-rename-row';

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'gc-input gc-rename-input';
    nameInput.value = baseName;
    nameInput.setAttribute('aria-label', 'Audio file name');

    const extBadge = document.createElement('span');
    extBadge.className = 'gc-rename-ext';
    extBadge.textContent = ext;

    nameRow.append(nameInput, extBadge);

    // Folder row (dropdown + custom path + Browse… button defaulting to GemCity/Audio)
    const folderLabel = document.createElement('label');
    folderLabel.className = 'gc-setting-label';
    folderLabel.textContent = 'Folder inside vault';

    const folderRow = document.createElement('div');
    folderRow.className = 'gc-rename-row';

    const folderInput = document.createElement('input');
    folderInput.type = 'text';
    folderInput.className = 'gc-input gc-rename-input';
    folderInput.value = currentFolder || defaultAudioFolder;
    folderInput.placeholder = defaultAudioFolder;
    folderInput.setAttribute('aria-label', 'Vault folder');

    const browseBtn = document.createElement('button');
    browseBtn.type = 'button';
    browseBtn.className = 'gc-btn';
    browseBtn.textContent = 'Browse…';
    browseBtn.addEventListener(
      'click',
      asyncHandler(async () => {
        const startDir = normalizeVaultPath(folderInput.value.trim()) || defaultAudioFolder;
        const picked = await this.ctx.vault.pickVaultFolder(startDir);
        if (picked.status === 'picked') {
          folderInput.value = picked.folder || '/';
          folderSelect.value = picked.folder;
        } else if (picked.status === 'outside-vault') {
          this.ctx.notify(
            'Pick a folder inside your vault (use the Download button to save a copy outside the vault).',
            5000
          );
        } else if (picked.status === 'unsupported') {
          this.ctx.notify('Folder browser is not available here — pick from the folder list below.', 3500);
        }
      })
    );

    folderRow.append(folderInput, browseBtn);

    const folderSelect = document.createElement('select');
    folderSelect.className = 'gc-select';
    folderSelect.style.width = '100%';
    folderSelect.setAttribute('aria-label', 'Existing vault folders');
    for (const folder of vaultFolders) {
      const opt = document.createElement('option');
      opt.value = folder;
      opt.textContent = folder || '/ (Vault root)';
      if (folder === currentFolder) opt.selected = true;
      folderSelect.append(opt);
    }
    folderSelect.addEventListener('change', () => {
      folderInput.value = folderSelect.value || '/';
    });

    const hint = document.createElement('div');
    hint.className = 'gc-setting-desc';
    hint.textContent =
      'Its .gems.json transcript moves with it and links in your notes are updated automatically.';

    modal.bodyEl.append(nameLabel, nameRow, folderLabel, folderRow, folderSelect, hint);

    let saving = false;
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'gc-btn';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', () => modal.close());

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'gc-btn gc-btn-primary';
    saveBtn.textContent = 'Save';

    const performSave = asyncHandler(async () => {
      if (saving) return;
      const cleanName = nameInput.value
        .trim()
        .replace(ext ? new RegExp(`${ext.replace('.', '\\.')}$`, 'i') : /^$/, '')
        .trim();
      if (!cleanName) {
        this.ctx.notify('Enter a file name.', 3000);
        return;
      }
      if (/[\\/:*?"<>|#^[\]]/.test(cleanName)) {
        this.ctx.notify('File name contains invalid characters.', 4000);
        return;
      }

      const rawFolder = folderInput.value.trim();
      const targetFolder = rawFolder === '/' ? '' : normalizeVaultPath(rawFolder);
      const nextFileName = `${cleanName}${ext}`;
      const nextPath = targetFolder ? `${targetFolder}/${nextFileName}` : nextFileName;

      if (nextPath === this.filePath) {
        modal.close();
        return;
      }

      saving = true;
      saveBtn.disabled = true;
      saveBtn.textContent = 'Moving…';

      const oldPath = this.filePath;
      this.onBeforeRenameCb?.(oldPath);
      try {
        if (await this.ctx.vault.exists(nextPath)) {
          this.ctx.notify(`A file named "${nextFileName}" already exists in that folder.`, 4500);
          return;
        }

        const ok = await this.ctx.vault.rename(oldPath, nextPath);
        if (!ok) {
          this.ctx.notify(`Could not move/rename ${oldPath}.`, 4500);
          return;
        }

        const oldGems = oldPath.replace(/\.[^.]+$/, '.gems.json');
        const newGems = nextPath.replace(/\.[^.]+$/, '.gems.json');
        if (await this.ctx.vault.exists(oldGems)) {
          await this.ctx.vault.rename(oldGems, newGems);
        }

        // Update player identity & module caches BEFORE editing CodeMirror so widget swaps recycle cleanly.
        this.filePath = nextPath;
        this.filenameEl.textContent = nextFileName;
        this.filenameEl.title = nextPath;
        this.onRenamedCb?.(oldPath, nextPath);

        // 1. Update the currently open note directly in CodeMirror immediately so it saves the new path.
        let updatedActiveEditor = false;
        const editorContent = this.ctx.api.editor.getContent();
        if (editorContent !== null) {
          const rewritten = rewriteAudioEmbedInMarkdown(editorContent, oldPath, nextPath);
          if (rewritten !== editorContent) {
            this.ctx.api.editor.setContent(rewritten);
            updatedActiveEditor = true;
          }
        }

        // Close modal immediately — never block UI waiting on a vault-wide scan!
        this.ctx.notify(`Moved to ${nextPath}`, 3500);
        modal.close();

        // 2. Update any other closed Markdown notes in the vault asynchronously in the background.
        const currentFile = this.ctx.api.app.currentFile;
        const activeRel = currentFile
          ? this.ctx.vault.toRelativePath(currentFile) ?? normalizeVaultPath(currentFile)
          : null;
        void (async () => {
          try {
            const mdFiles = await this.ctx.vault.listMarkdownFiles();
            for (const mdPath of mdFiles) {
              if (updatedActiveEditor && activeRel && mdPath === activeRel) continue;
              const raw = await this.ctx.vault.readText(mdPath);
              if (!raw) continue;
              const rewritten = rewriteAudioEmbedInMarkdown(raw, oldPath, nextPath);
              if (rewritten !== raw) {
                await this.ctx.vault.writeText(mdPath, rewritten);
              }
            }
          } catch {
            // Best-effort background cross-note update
          }
        })();
      } finally {
        saving = false;
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save';
        this.onAfterRenameCb?.(oldPath);
      }
    });

    nameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') performSave();
    });
    saveBtn.addEventListener('click', performSave);

    modal.footerEl.append(cancelBtn, saveBtn);
    modal.open();
    window.setTimeout(() => nameInput.select(), 0);
  }

  private async downloadCopy(): Promise<void> {
    const fileName = this.filePath.split('/').pop() || 'audio.mp3';
    try {
      const res = await this.ctx.vault.saveCopyWithDialog(this.filePath);
      if (res.status === 'saved') {
        this.ctx.notify(`Saved a copy as ${res.fileName}.`, 3500);
        return;
      }
      if (res.status === 'canceled') {
        return;
      }
    } catch (error: unknown) {
      this.ctx.notify(`Could not save copy: ${getErrorMessage(error)}`, 6000);
      return;
    }

    const link = document.createElement('a');
    link.href = this.audioEl.src;
    link.download = fileName;
    link.style.display = 'none';
    document.body.append(link);
    link.click();
    link.remove();
    this.ctx.notify(`Downloading copy of ${fileName}…`, 2500);
  }

  private async confirmAndDelete(): Promise<void> {
    const fileName = this.filePath.split('/').pop() || this.filePath;
    const gemsPath = this.filePath.replace(/\.[^.]+$/, '.gems.json');
    const hasTranscript = await this.ctx.vault.exists(gemsPath);

    const confirmed = await confirmAction({
      title: `Delete "${fileName}"?`,
      paragraphs: [
        hasTranscript
          ? `Moves "${fileName}" and its transcript to your system Trash.`
          : `Moves "${fileName}" to your system Trash.`,
        'The player line will also be removed from this note (press Ctrl+Z to undo the note edit).',
      ],
      confirmLabel: 'Move to Trash',
      destructive: true,
    });
    if (!confirmed) return;

    const targetPath = this.filePath;
    const res = await this.ctx.vault.trashFile(targetPath);
    if (!res.ok) {
      this.ctx.notify(`Could not move ${fileName} to Trash.`, 4500);
      return;
    }

    if (hasTranscript) {
      await this.ctx.vault.trashFile(gemsPath);
    }

    // Remove the embed line from the active note via editor.setContent() (supports Ctrl+Z)
    let removedLine = false;
    const editorContent = this.ctx.api.editor.getContent();
    if (editorContent !== null) {
      const updated = removeAudioEmbedFromMarkdown(editorContent, targetPath);
      if (updated !== editorContent) {
        this.ctx.api.editor.setContent(updated);
        removedLine = true;
      }
    }

    if (!removedLine) {
      this.showDeleted();
    } else {
      this.destroy();
    }

    this.onDeletedCb?.(targetPath);
    this.ctx.notify(
      res.usedSystemTrash
        ? `Moved ${fileName} to Trash${removedLine ? ' and removed from note' : ''}.`
        : `Deleted ${fileName}${removedLine ? ' and removed from note' : ''}.`,
      3500
    );
  }

  // ── Time, Progress, Waveform & Follow-Along Transcript ───────────────────

  private formatTime(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${String(secs).padStart(2, '0')}`;
  }

  private updateTimeDisplay(): void {
    const cur = this.audioEl.currentTime || 0;
    const dur = this.audioEl.duration || 0;
    this.timeDisplay.textContent = `${this.formatTime(cur)} / ${this.formatTime(dur)}`;
  }

  private updateProgressBar(): void {
    const dur = this.audioEl.duration || 0;
    if (!dur || !Number.isFinite(dur)) {
      this.progressBar.value = '0';
      this.updateProgressVisual(0);
      return;
    }
    const ratio = Math.max(0, Math.min(1, this.audioEl.currentTime / dur));
    this.progressBar.value = String(Math.round(ratio * 1000));
    this.updateProgressVisual(ratio);
  }

  private updateProgressVisual(ratio: number): void {
    const pct = Math.round(Math.max(0, Math.min(1, ratio)) * 100);
    this.progressBar.style.background = `linear-gradient(to right, var(--accent, #89b4fa) 0%, var(--accent, #89b4fa) ${pct}%, var(--border, #45475a) ${pct}%, var(--border, #45475a) 100%)`;
  }

  private updateHoverSeekTitle(clientX: number): void {
    const dur = this.audioEl.duration || 0;
    if (!dur || !Number.isFinite(dur)) return;
    const rect = this.progressBar.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    this.progressBar.title = `Seek to ${this.formatTime(ratio * dur)} / ${this.formatTime(dur)}`;
  }

  private buildWaveformSeeds(key: string): number[] {
    let hash = 2166136261;
    for (let i = 0; i < key.length; i++) {
      hash ^= key.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    const seeds: number[] = [];
    for (let i = 0; i < 96; i++) {
      hash = Math.imul(hash ^ (i + 1), 16777619);
      const norm = ((hash >>> 0) % 1000) / 1000;
      seeds.push(0.22 + norm * 0.68);
    }
    return seeds;
  }

  private syncCanvasSize(): void {
    const cssWidth = Math.max(1, this.canvas.clientWidth || 300);
    const cssHeight = Math.max(1, this.canvas.clientHeight || 32);
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const pxW = Math.floor(cssWidth * dpr);
    const pxH = Math.floor(cssHeight * dpr);
    if (this.canvas.width !== pxW || this.canvas.height !== pxH) {
      this.canvas.width = pxW;
      this.canvas.height = pxH;
    }
  }

  private drawWaveform(isPlaying: boolean): void {
    let g: CanvasRenderingContext2D | null = null;
    try {
      g = this.canvas.getContext('2d');
    } catch {
      return;
    }
    if (!g) return;

    const w = this.canvas.width;
    const h = this.canvas.height;
    g.clearRect(0, 0, w, h);

    const style = getComputedStyle(this.container);
    const accent = style.getPropertyValue('--accent').trim() || '#89b4fa';
    const muted = style.getPropertyValue('--border').trim() || '#45475a';

    const barCount = Math.max(16, Math.min(84, Math.floor((this.canvas.clientWidth || 300) / 9)));
    const step = w / barCount;
    const barW = Math.max(2, Math.floor(step * 0.65));
    const dur = this.audioEl.duration || 0;
    const progress = dur > 0 && Number.isFinite(dur) ? this.audioEl.currentTime / dur : 0;
    const phase = isPlaying ? this.audioEl.currentTime * 6 : 0;

    for (let i = 0; i < barCount; i++) {
      const seed = this.waveformSeeds[i % this.waveformSeeds.length];
      const pulse = isPlaying ? 0.14 * Math.sin(phase + i * 0.7) : 0;
      const amp = Math.max(0.15, Math.min(0.95, seed + pulse));
      const barH = Math.max(3, Math.floor(amp * h));
      const x = Math.floor(i * step + (step - barW) * 0.5);
      const y = Math.floor((h - barH) * 0.5);
      g.fillStyle = i / barCount <= progress ? accent : muted;
      g.fillRect(x, y, barW, barH);
    }
  }

  private startVisualizer(): void {
    if (this.animFrameId !== null || typeof window.requestAnimationFrame !== 'function') return;
    const tick = () => {
      this.animFrameId = window.requestAnimationFrame(tick);
      this.syncCanvasSize();
      this.drawWaveform(true);
    };
    tick();
  }

  private stopVisualizer(): void {
    if (this.animFrameId !== null) {
      window.cancelAnimationFrame(this.animFrameId);
      this.animFrameId = null;
    }
  }

  private updateTranscriptVisibility(): void {
    if (!this.transcriptEl) return;
    this.transcriptEl.classList.toggle('is-hidden', !this.transcriptVisible);
    if (!this.transcriptVisible) this.clearTranscriptHighlight();
  }

  private updateReadAlongBtnState(): void {
    if (!this.transcriptEl) {
      this.readAlongBtn.disabled = true;
      this.readAlongBtn.title = 'No transcript (.gems.json) available';
      this.readAlongBtn.classList.remove('is-active');
      return;
    }
    this.readAlongBtn.disabled = false;
    this.readAlongBtn.title = this.transcriptVisible ? 'Hide transcript' : 'Show transcript';
    this.readAlongBtn.classList.toggle('is-active', this.transcriptVisible);
  }

  private highlightTranscriptChunk(forceScroll: boolean): void {
    if (!this.transcriptEl || !this.transcriptVisible || this.segments.length === 0) return;
    const t = this.audioEl.currentTime || 0;
    let activeIdx = -1;
    for (let i = 0; i < this.segments.length; i++) {
      const seg = this.segments[i];
      if (t >= seg.startTime && t < seg.startTime + seg.duration) {
        activeIdx = i;
        break;
      }
    }
    if (activeIdx === this.lastActiveSegment && !forceScroll) return;
    this.lastActiveSegment = activeIdx;

    const nodes = this.transcriptEl.querySelectorAll<HTMLElement>('[data-chunk-index]');
    for (let i = 0; i < nodes.length; i++) {
      const isActive = i === activeIdx;
      nodes[i].classList.toggle('is-active', isActive);
      if (isActive && typeof nodes[i].scrollIntoView === 'function') {
        nodes[i].scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
      }
    }
  }

  private clearTranscriptHighlight(): void {
    this.lastActiveSegment = -1;
    if (!this.transcriptEl) return;
    this.transcriptEl
      .querySelectorAll('.is-active')
      .forEach((el) => el.classList.remove('is-active'));
  }
}
