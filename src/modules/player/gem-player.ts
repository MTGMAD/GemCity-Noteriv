import {
  Modal,
  asyncHandler,
  confirmAction,
  getErrorMessage,
  normalizeVaultPath,
  type PluginContext,
} from '../../core';
import type { ActivePlayback, GemsTimingData } from '../../types';

const WARM_UP_SECONDS = 0.3;
const MIXER_WAIT_MS = 600;
const FADE_IN_SECONDS = 0.02;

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
  onRenamed?: (oldPath: string, newPath: string) => void;
  onDeleted?: (path: string) => void;
}

/**
 * Rich in-document audio player for Noteriv with waveform visualizer, 0.3s Bluetooth warm-up,
 * speed presets, Web Audio gain boost (50%–300%), ID3/speech metadata, .gems.json synced
 * transcript, rename/move, download copy, and delete with confirmation.
 */
export class GemPlayer {
  private readonly container: HTMLElement;
  private readonly ctx: PluginContext;
  private readonly audioEl: HTMLAudioElement;
  private readonly timings: GemsTimingData | null;
  private readonly details: string[];
  private readonly blobUrlToRevoke: string | null;
  private readonly onRenamedCb?: (oldPath: string, newPath: string) => void;
  private readonly onDeletedCb?: (path: string) => void;

  private filePath: string;
  private audioCtx: AudioContext | null = null;
  private sourceNode: MediaElementAudioSourceNode | null = null;
  private gainNode: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private animFrameId: number | null = null;

  private filenameEl!: HTMLSpanElement;
  private timeDisplay!: HTMLSpanElement;
  private canvas!: HTMLCanvasElement;
  private progressBar!: HTMLInputElement;
  private playBtn!: HTMLButtonElement;
  private readAlongBtn!: HTMLButtonElement;
  private gainSlider!: HTMLInputElement;
  private gainReadout!: HTMLSpanElement;
  private speedBtn!: HTMLButtonElement;
  private speedMenu!: HTMLDivElement;
  private currentSpeed = 1.0;
  private transcriptEl: HTMLDivElement | null = null;

  private transcriptVisible = false;
  private gainOutsideHandler: ((e: MouseEvent) => void) | null = null;
  private speedOutsideHandler: ((e: MouseEvent) => void) | null = null;
  private startId = 0;
  private starting = false;
  private activeBridge: ActivePlayback | null = null;
  private destroyed = false;

  constructor(options: GemPlayerOptions) {
    this.container = options.container;
    this.ctx = options.ctx;
    this.filePath = normalizeVaultPath(options.filePath);
    this.timings = options.timings;
    this.details = options.details;
    this.blobUrlToRevoke = options.blobUrlToRevoke ?? null;
    this.onRenamedCb = options.onRenamed;
    this.onDeletedCb = options.onDeleted;

    this.audioEl = new Audio();
    if (/^https?:\/\//i.test(options.audioSrc)) {
      this.audioEl.crossOrigin = 'anonymous';
    }
    this.audioEl.preload = 'metadata';
    this.audioEl.style.display = 'none';
    this.audioEl.src = options.audioSrc;

    this.buildUI();
    this.container.append(this.audioEl);
    this.wireAudioEvents();
  }

  getFilePath(): string {
    return this.filePath;
  }

  mount(): void {
    this.syncCanvasSize();
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.syncCanvasSize());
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

    this.pause();
    this.stopVisualizer();
    this.unregisterActivePlayback();
    this.stopGainOutsideClick();
    this.stopSpeedOutsideClick();

    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => undefined);
      this.audioCtx = null;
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
    this.container.classList.add('gc-player');
    this.container.setAttribute('contenteditable', 'false');

    // Prevent clicks/drags/focus inside GemPlayer from bubbling into CodeMirror Live Preview,
    // which would otherwise move the cursor onto the ![[...]] line and collapse the widget.
    for (const evtName of [
      'mousedown',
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
    renameBtn.addEventListener('click', () => this.openRenameModal());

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

    // Waveform canvas
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'gc-player-canvas';
    this.canvas.width = 600;
    this.canvas.height = 32;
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
      this.audioEl.currentTime = Math.max(0, Math.min(dur, ratio * dur));
      this.updateTimeDisplay();
      this.updateProgressVisual(ratio);
      this.highlightTranscriptChunk();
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

    // Custom speed popover (avoids OS-native <select> stealing CodeMirror focus in Live mode)
    const speedWrap = document.createElement('div');
    speedWrap.className = 'gc-player-speed-wrap';

    this.speedBtn = this.makeIconBtn('1.0x ▾', 'Playback speed', 'gc-player-btn gc-player-speed-btn');
    this.speedMenu = document.createElement('div');
    this.speedMenu.className = 'gc-player-speed-menu';
    this.speedMenu.setAttribute('role', 'menu');

    const setSpeedOpen = (open: boolean) => {
      speedWrap.classList.toggle('is-open', open);
      this.stopSpeedOutsideClick();
      if (!open) return;
      const handler = (evt: MouseEvent) => {
        if (!speedWrap.contains(evt.target as Node)) setSpeedOpen(false);
      };
      this.container.addEventListener('mousedown', handler);
      document.addEventListener('mousedown', handler);
      this.speedOutsideHandler = handler;
    };

    for (const opt of SPEED_OPTIONS) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'gc-player-speed-option';
      item.dataset.speed = opt.value;
      item.textContent = opt.label;
      if (opt.value === '1.0') item.classList.add('is-selected');
      item.addEventListener('click', (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
        const rate = Number.parseFloat(opt.value);
        this.applySpeed(rate, opt.label);
        setSpeedOpen(false);
      });
      this.speedMenu.append(item);
    }

    this.speedBtn.addEventListener('click', (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      setSpeedOpen(!speedWrap.classList.contains('is-open'));
    });

    speedWrap.append(this.speedBtn, this.speedMenu);
    this.applySpeed(1.0, '1.0x');

    // Read-along toggle button
    this.readAlongBtn = this.makeIconBtn('📝', 'Toggle transcript', 'gc-player-btn gc-player-transcript-btn');
    this.readAlongBtn.addEventListener('click', () => {
      if (!this.transcriptEl) return;
      this.transcriptVisible = !this.transcriptVisible;
      this.updateTranscriptVisibility();
      this.updateReadAlongBtnState();
    });

    const spacer = document.createElement('div');
    spacer.className = 'gc-player-spacer';

    // Volume / gain boost popover (50%–300%)
    const gainWrap = document.createElement('div');
    gainWrap.className = 'gc-player-gain-wrap';

    const gainBtn = this.makeIconBtn('🔊', 'Volume boost', 'gc-player-btn');
    const defaultPct = Math.round(
      Math.max(0.5, Math.min(3.0, this.ctx.settings.get().gemPlayerDefaultGain)) * 100
    );

    const gainPopover = document.createElement('div');
    gainPopover.className = 'gc-player-gain-popover';

    this.gainSlider = document.createElement('input');
    this.gainSlider.type = 'range';
    this.gainSlider.min = '50';
    this.gainSlider.max = '300';
    this.gainSlider.value = String(defaultPct);
    this.gainSlider.className = 'gc-player-gain-slider';
    this.gainSlider.setAttribute('aria-label', 'Volume boost percentage');

    this.gainReadout = document.createElement('span');
    this.gainReadout.className = 'gc-player-gain-value';
    this.gainReadout.textContent = `${defaultPct}%`;

    gainPopover.append(this.gainSlider, this.gainReadout);
    gainWrap.append(gainBtn, gainPopover);

    const setGainOpen = (open: boolean) => {
      gainWrap.classList.toggle('is-open', open);
      this.stopGainOutsideClick();
      if (!open) return;
      const handler = (evt: MouseEvent) => {
        if (!gainWrap.contains(evt.target as Node)) setGainOpen(false);
      };
      this.container.addEventListener('mousedown', handler);
      document.addEventListener('mousedown', handler);
      this.gainOutsideHandler = handler;
    };

    gainBtn.addEventListener('click', (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      setGainOpen(!gainWrap.classList.contains('is-open'));
    });

    this.gainSlider.addEventListener('input', () => {
      const pct = Number.parseInt(this.gainSlider.value, 10);
      this.gainReadout.textContent = `${pct}%`;
      const multiplier = pct / 100;
      if (this.gainNode && this.audioCtx) {
        this.gainNode.gain.cancelScheduledValues(this.audioCtx.currentTime);
        this.gainNode.gain.setValueAtTime(multiplier, this.audioCtx.currentTime);
      }
    });

    controls.append(
      rewindBtn,
      this.playBtn,
      stopBtn,
      skipBtn,
      speedWrap,
      this.readAlongBtn,
      spacer,
      gainWrap
    );
    this.container.append(controls);

    // Synced transcript strip (if companion .gems.json exists)
    if (this.timings && this.timings.chunks.length > 0) {
      this.transcriptEl = document.createElement('div');
      this.transcriptEl.className = 'gc-player-transcript is-hidden';
      for (let i = 0; i < this.timings.chunks.length; i++) {
        const chunk = this.timings.chunks[i];
        const span = document.createElement('span');
        span.className = 'gc-player-chunk';
        span.dataset.chunkIndex = String(i);
        span.textContent = chunk.text + (i < this.timings.chunks.length - 1 ? ' ' : '');
        span.addEventListener('click', () => {
          this.audioEl.currentTime = chunk.startTime;
          this.updateTimeDisplay();
          this.updateProgressBar();
          this.highlightTranscriptChunk();
          if (this.audioEl.paused) void this.start();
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

  // ── Audio Graph & Playback ───────────────────────────────────────────────

  private wireAudioEvents(): void {
    this.audioEl.addEventListener('loadedmetadata', () => {
      this.updateTimeDisplay();
      this.updateProgressBar();
    });
    this.audioEl.addEventListener('timeupdate', () => {
      this.updateTimeDisplay();
      this.updateProgressBar();
      this.highlightTranscriptChunk();
    });
    this.audioEl.addEventListener('play', () => {
      this.playBtn.textContent = '⏸';
      this.playBtn.setAttribute('aria-label', 'Pause');
      this.registerActivePlayback();
      this.startVisualizer();
    });
    this.audioEl.addEventListener('pause', () => {
      this.playBtn.textContent = '▶';
      this.playBtn.setAttribute('aria-label', 'Play');
      this.stopVisualizer();
      this.ctx.events.emit('playback-changed', this.ctx.activePlayback);
    });
    this.audioEl.addEventListener('ended', () => {
      this.handleEnded();
    });
  }

  private ensureAudioGraph(): void {
    if (this.audioCtx || typeof AudioContext === 'undefined') return;
    try {
      this.audioCtx = new AudioContext();
      this.sourceNode = this.audioCtx.createMediaElementSource(this.audioEl);
      this.gainNode = this.audioCtx.createGain();
      this.gainNode.gain.value = Number.parseInt(this.gainSlider.value, 10) / 100;
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 512;
      this.sourceNode.connect(this.gainNode);
      this.gainNode.connect(this.analyser);
      this.analyser.connect(this.audioCtx.destination);
    } catch {
      // Fallback gracefully in environments without Web Audio API
      this.audioCtx = null;
    }
  }

  async start(): Promise<void> {
    const id = ++this.startId;
    this.starting = true;
    this.playBtn.textContent = '⏸';
    this.playBtn.setAttribute('aria-label', 'Pause');

    this.ensureAudioGraph();
    const ctx = this.audioCtx;
    if (ctx) {
      const giveUp = Date.now() + MIXER_WAIT_MS;
      if (ctx.state !== 'running') void ctx.resume().catch(() => undefined);
      const from = ctx.currentTime;
      while (ctx.currentTime - from < WARM_UP_SECONDS && Date.now() < giveUp && id === this.startId) {
        await new Promise<void>((resolve) => window.setTimeout(resolve, 10));
      }
    }

    if (id !== this.startId || this.destroyed) return;
    this.starting = false;
    this.fadeIn();

    try {
      await this.audioEl.play();
    } catch (error: unknown) {
      if ((error as { name?: string } | null)?.name === 'AbortError') return;
      this.playBtn.textContent = '▶';
      this.playBtn.setAttribute('aria-label', 'Play');
      const name = this.filePath.split('/').pop() || 'audio';
      this.ctx.notify(`Could not play ${name}: ${getErrorMessage(error)}`, 5000);
    }
  }

  pause(): void {
    this.startId++;
    if (this.starting) {
      this.starting = false;
      this.playBtn.textContent = '▶';
      this.playBtn.setAttribute('aria-label', 'Play');
    }
    this.audioEl.pause();
  }

  stop(): void {
    this.pause();
    this.audioEl.currentTime = 0;
    this.handleEnded();
  }

  togglePlayPause(): void {
    if (this.audioEl.paused && !this.starting) {
      void this.start();
    } else {
      this.pause();
    }
  }

  skipForward(seconds: number): void {
    const dur = this.audioEl.duration || 0;
    this.audioEl.currentTime = dur > 0 ? Math.min(dur, this.audioEl.currentTime + seconds) : this.audioEl.currentTime + seconds;
    this.updateTimeDisplay();
    this.updateProgressBar();
  }

  skipBackward(seconds: number): void {
    this.audioEl.currentTime = Math.max(0, this.audioEl.currentTime - seconds);
    this.updateTimeDisplay();
    this.updateProgressBar();
  }

  private fadeIn(): void {
    if (!this.audioCtx || !this.gainNode) return;
    const now = this.audioCtx.currentTime;
    const target = Number.parseInt(this.gainSlider.value, 10) / 100;
    this.gainNode.gain.cancelScheduledValues(now);
    this.gainNode.gain.setValueAtTime(0, now);
    this.gainNode.gain.linearRampToValueAtTime(target, now + FADE_IN_SECONDS);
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
  }

  private registerActivePlayback(): void {
    const label = this.filePath.split('/').pop() || 'Audio';
    const bridge: ActivePlayback = {
      type: 'gemplayer',
      label,
      pause: () => this.pause(),
      resume: () => void this.start(),
      stop: () => this.stop(),
      skipForward: (s) => this.skipForward(s),
      skipBackward: (s) => this.skipBackward(s),
      isPlaying: () => !this.audioEl.paused,
      isPaused: () => this.audioEl.paused && this.audioEl.currentTime > 0,
    };
    this.activeBridge = bridge;
    this.ctx.setActivePlayback(bridge);
  }

  private unregisterActivePlayback(): void {
    if (this.activeBridge) {
      this.ctx.clearActivePlayback(this.activeBridge);
      this.activeBridge = null;
    }
  }

  // ── File Actions ─────────────────────────────────────────────────────────

  private openRenameModal(): void {
    const modal = new Modal({ title: 'Rename or move audio', width: 460 });

    const label = document.createElement('label');
    label.className = 'gc-setting-label';
    label.textContent = 'New vault path';

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'gc-input';
    input.style.width = '100%';
    input.value = this.filePath;

    const hint = document.createElement('div');
    hint.className = 'gc-setting-desc';
    hint.textContent = 'Companion .gems.json transcript (if present) moves with the audio file.';

    modal.bodyEl.append(label, input, hint);

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'gc-btn';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', () => modal.close());

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'gc-btn gc-btn-primary';
    saveBtn.textContent = 'Rename';
    saveBtn.addEventListener(
      'click',
      asyncHandler(async () => {
        const nextPath = normalizeVaultPath(input.value.trim());
        if (!nextPath || nextPath === this.filePath) {
          modal.close();
          return;
        }
        const oldPath = this.filePath;
        const ok = await this.ctx.vault.rename(oldPath, nextPath);
        if (!ok) {
          this.ctx.notify(`Could not rename ${oldPath}.`, 4500);
          return;
        }
        const oldGems = oldPath.replace(/\.[^.]+$/, '.gems.json');
        const newGems = nextPath.replace(/\.[^.]+$/, '.gems.json');
        if (await this.ctx.vault.exists(oldGems)) {
          await this.ctx.vault.rename(oldGems, newGems);
        }
        this.filePath = nextPath;
        this.filenameEl.textContent = nextPath.split('/').pop() || 'Audio';
        this.filenameEl.title = nextPath;
        this.onRenamedCb?.(oldPath, nextPath);
        this.ctx.notify(`Renamed to ${nextPath}`, 3000);
        modal.close();
      })
    );

    modal.footerEl.append(cancelBtn, saveBtn);
    modal.open();
  }

  private applySpeed(rate: number, label: string): void {
    if (!Number.isFinite(rate) || rate <= 0) return;
    this.currentSpeed = rate;
    this.audioEl.defaultPlaybackRate = rate;
    if ('preservesPitch' in this.audioEl) {
      (this.audioEl as HTMLAudioElement & { preservesPitch?: boolean }).preservesPitch = true;
    }

    // On WebKitGTK/GStreamer, changing playbackRate while playing can occasionally stall
    // the audio graph; pausing/re-applying or resuming the AudioContext keeps it rock-solid.
    const wasPlaying = !this.audioEl.paused;
    this.audioEl.playbackRate = rate;
    if (wasPlaying) {
      if (this.audioCtx && this.audioCtx.state === 'suspended') {
        void this.audioCtx.resume().catch(() => undefined);
      }
      if (this.audioEl.paused) {
        void this.audioEl.play().catch(() => undefined);
      }
    }

    this.speedBtn.textContent = `${label} ▾`;
    this.speedBtn.dataset.currentSpeed = String(this.currentSpeed);
    this.speedMenu.querySelectorAll<HTMLButtonElement>('.gc-player-speed-option').forEach((btn) => {
      const btnRate = Number.parseFloat(btn.dataset.speed ?? '');
      btn.classList.toggle('is-selected', Math.abs(btnRate - rate) < 0.001);
    });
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

    // Fallback when running outside Noteriv desktop bridge (e.g. tests)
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
    const confirmed = await confirmAction({
      title: `Delete "${fileName}"?`,
      paragraphs: [
        'This deletes the audio file and its companion .gems.json transcript (if present).',
      ],
      confirmLabel: 'Delete audio',
      destructive: true,
    });
    if (!confirmed) return;

    const targetPath = this.filePath;
    const deleted = await this.ctx.vault.deleteFile(targetPath);
    if (!deleted) {
      this.ctx.notify(`Could not delete ${fileName}.`, 4000);
      return;
    }

    const gemsPath = targetPath.replace(/\.[^.]+$/, '.gems.json');
    if (await this.ctx.vault.exists(gemsPath)) {
      await this.ctx.vault.deleteFile(gemsPath);
    }

    this.showDeleted();
    this.onDeletedCb?.(targetPath);
    this.ctx.notify(`Deleted ${fileName}.`, 3000);
  }

  // ── Time, Progress, Waveform & Transcript ────────────────────────────────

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

  private startVisualizer(): void {
    if (this.animFrameId !== null || typeof window.requestAnimationFrame !== 'function') return;
    const draw = () => {
      this.animFrameId = window.requestAnimationFrame(draw);
      if (!this.analyser) return;
      this.syncCanvasSize();
      const data = new Uint8Array(this.analyser.frequencyBinCount);
      this.analyser.getByteFrequencyData(data);

      const g = this.canvas.getContext('2d');
      if (!g) return;
      const w = this.canvas.width;
      const h = this.canvas.height;
      g.clearRect(0, 0, w, h);

      const accent =
        getComputedStyle(this.container).getPropertyValue('--accent').trim() || '#89b4fa';
      const barCount = Math.max(12, Math.min(96, Math.floor((this.canvas.clientWidth || 300) / 10)));
      const step = w / barCount;
      const barW = Math.max(1, Math.floor(step * 0.8));
      const activeBins = Math.max(barCount, Math.floor(data.length * 0.35));
      const sampleStep = Math.max(1, Math.floor(activeBins / barCount));
      const minBarH = Math.max(1, Math.floor(h * 0.08));

      g.fillStyle = accent;
      for (let i = 0; i < barCount; i++) {
        let sum = 0;
        const start = i * sampleStep;
        const end = Math.min(activeBins, start + sampleStep);
        for (let j = start; j < end; j++) sum += data[j];
        const avg = end > start ? sum / (end - start) : 0;
        const barH = Math.max(minBarH, (avg / 255) * h);
        const x = Math.floor(i * step + (step - barW) * 0.5);
        g.fillRect(x, h - barH, barW, barH);
      }
    };
    draw();
  }

  private stopVisualizer(): void {
    if (this.animFrameId !== null) {
      window.cancelAnimationFrame(this.animFrameId);
      this.animFrameId = null;
    }
    const g = this.canvas.getContext('2d');
    if (g) g.clearRect(0, 0, this.canvas.width, this.canvas.height);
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

  private highlightTranscriptChunk(): void {
    if (!this.timings || !this.transcriptEl || !this.transcriptVisible) return;
    const t = this.audioEl.currentTime;
    const nodes = this.transcriptEl.querySelectorAll<HTMLElement>('[data-chunk-index]');
    for (let i = 0; i < this.timings.chunks.length; i++) {
      const c = this.timings.chunks[i];
      const el = nodes[i];
      if (!el) continue;
      const active = t >= c.startTime && t < c.startTime + c.duration;
      el.classList.toggle('is-active', active);
      if (active && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
      }
    }
  }

  private clearTranscriptHighlight(): void {
    if (!this.transcriptEl) return;
    this.transcriptEl
      .querySelectorAll('.is-active')
      .forEach((el) => el.classList.remove('is-active'));
  }

  private stopGainOutsideClick(): void {
    if (!this.gainOutsideHandler) return;
    this.container.removeEventListener('mousedown', this.gainOutsideHandler);
    document.removeEventListener('mousedown', this.gainOutsideHandler);
    this.gainOutsideHandler = null;
  }

  private stopSpeedOutsideClick(): void {
    if (!this.speedOutsideHandler) return;
    this.container.removeEventListener('mousedown', this.speedOutsideHandler);
    document.removeEventListener('mousedown', this.speedOutsideHandler);
    this.speedOutsideHandler = null;
  }
}
