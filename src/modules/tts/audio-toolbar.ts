import { asyncHandler, type PluginContext } from '../../core';
import type { SpeechUse } from '../../types';
import type { Speaker } from './speakers';
import type { SpeechPlayer, SpeechStateSnapshot } from './speech-player';

const TOOLBAR_ID = 'gemcity-audio-toolbar';
const SPEED_CHOICES = ['0.5', '0.75', '1', '1.25', '1.5', '1.75', '2'] as const;

/**
 * Floating docked audio controls bar (outside CodeMirror DOM) for GemTTS and GemPlayer.
 * Respects `audioControlsVisibility` (`while-playing` | `always` | `never`) and shows
 * live read-along text while GemTTS is speaking.
 */
export class AudioToolbar {
  private rootEl: HTMLDivElement | null = null;
  private labelEl!: HTMLSpanElement;
  private playPauseBtn!: HTMLButtonElement;
  private speedSelect!: HTMLSelectElement;
  private voiceSelect!: HTMLSelectElement;
  private readAlongEl!: HTMLDivElement;

  private readonly unsubscribers: Array<() => void> = [];

  constructor(
    private readonly ctx: PluginContext,
    private readonly speech: SpeechPlayer,
    private readonly getSpeaker: (use: SpeechUse) => Speaker,
    private readonly setSpeakerVoice: (use: SpeechUse, voice: string) => Promise<void>
  ) {}

  mount(): void {
    if (typeof document === 'undefined' || this.rootEl) return;

    const existing = document.getElementById(TOOLBAR_ID);
    existing?.remove();

    const root = document.createElement('div');
    root.id = TOOLBAR_ID;
    root.className = 'gc-audio-toolbar is-hidden';

    const bar = document.createElement('div');
    bar.className = 'gc-audio-toolbar-row';

    this.labelEl = document.createElement('span');
    this.labelEl.className = 'gc-audio-toolbar-label';
    this.labelEl.textContent = 'GemTTS ready';

    const backBtn = this.makeBtn('↺ 10s', 'Rewind 10s');
    backBtn.addEventListener('click', () => this.ctx.activePlayback?.skipBackward(10));

    this.playPauseBtn = this.makeBtn('⏸', 'Pause / Resume', 'gc-btn gc-btn-primary');
    this.playPauseBtn.addEventListener('click', () => {
      const active = this.ctx.activePlayback;
      if (!active) return;
      if (active.isPlaying()) active.pause();
      else active.resume();
    });

    const stopBtn = this.makeBtn('■', 'Stop');
    stopBtn.addEventListener('click', () => this.ctx.activePlayback?.stop());

    const fwdBtn = this.makeBtn('10s ↻', 'Skip forward 10s');
    fwdBtn.addEventListener('click', () => this.ctx.activePlayback?.skipForward(10));

    this.speedSelect = document.createElement('select');
    this.speedSelect.className = 'gc-audio-toolbar-select';
    this.speedSelect.setAttribute('aria-label', 'Speech speed');
    for (const s of SPEED_CHOICES) {
      const opt = document.createElement('option');
      opt.value = s;
      opt.textContent = `${Number(s).toFixed(s.includes('.') ? 2 : 1)}x`;
      this.speedSelect.append(opt);
    }
    this.speedSelect.addEventListener(
      'change',
      asyncHandler(async () => {
        const rate = Number.parseFloat(this.speedSelect.value);
        if (!Number.isFinite(rate)) return;
        this.speech.setRate(rate);
        await this.ctx.settings.update((st) => {
          st.ttsSpeed = rate;
        });
      })
    );

    this.voiceSelect = document.createElement('select');
    this.voiceSelect.className = 'gc-audio-toolbar-select gc-audio-toolbar-voice';
    this.voiceSelect.setAttribute('aria-label', 'Speech voice');
    this.voiceSelect.addEventListener(
      'change',
      asyncHandler(async () => {
        const use = this.speech.getState().use;
        await this.setSpeakerVoice(use, this.voiceSelect.value);
      })
    );

    bar.append(
      this.labelEl,
      backBtn,
      this.playPauseBtn,
      stopBtn,
      fwdBtn,
      this.speedSelect,
      this.voiceSelect
    );

    this.readAlongEl = document.createElement('div');
    this.readAlongEl.className = 'gc-audio-toolbar-readalong is-hidden';

    root.append(bar, this.readAlongEl);
    document.body.append(root);
    this.rootEl = root;

    this.unsubscribers.push(
      this.speech.onStateChange((snap) => this.sync(snap)),
      this.ctx.events.on('playback-changed', () => this.sync(this.speech.getState())),
      this.ctx.events.on('settings-changed', () => this.sync(this.speech.getState()))
    );

    this.sync(this.speech.getState());
  }

  destroy(): void {
    for (const off of this.unsubscribers) off();
    this.unsubscribers.length = 0;
    this.rootEl?.remove();
    this.rootEl = null;
  }

  private makeBtn(text: string, title: string, className = 'gc-btn'): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = className;
    btn.textContent = text;
    btn.title = title;
    btn.setAttribute('aria-label', title);
    return btn;
  }

  private sync(snap: SpeechStateSnapshot): void {
    if (!this.rootEl) return;
    const settings = this.ctx.settings.get();
    const activePlayback = this.ctx.activePlayback;
    const isVisible =
      settings.audioControlsVisibility === 'always' ||
      (settings.audioControlsVisibility === 'while-playing' &&
        (snap.active || activePlayback !== null));

    this.rootEl.classList.toggle('is-hidden', !isVisible);
    if (!isVisible) return;

    const isPlaying = activePlayback ? activePlayback.isPlaying() : snap.active && !snap.paused;
    this.playPauseBtn.textContent = isPlaying ? '⏸' : '▶';
    this.playPauseBtn.setAttribute('aria-label', isPlaying ? 'Pause' : 'Play');

    if (snap.active) {
      if (snap.loading) {
        this.labelEl.textContent = `⏳ Preparing ${snap.label}…`;
      } else {
        const progress = snap.chunkCount > 1 ? ` (${snap.chunkIndex + 1}/${snap.chunkCount})` : '';
        this.labelEl.textContent = `🔊 ${snap.label}${progress}`;
      }
    } else if (activePlayback) {
      this.labelEl.textContent = `🎵 ${activePlayback.label}`;
    } else {
      this.labelEl.textContent = '🔊 GemTTS ready';
    }

    // Sync speed selector
    const targetSpeed = String(settings.ttsSpeed);
    if (Array.from(this.speedSelect.options).some((o) => o.value === targetSpeed)) {
      this.speedSelect.value = targetSpeed;
    }

    // Sync voice dropdown for current speaker
    const speaker = this.getSpeaker(snap.use);
    const voices = speaker.provider.getVoices();
    this.voiceSelect.replaceChildren();
    for (const v of voices) {
      const opt = document.createElement('option');
      opt.value = v.id;
      opt.textContent = v.label;
      if (v.id === speaker.voice) opt.selected = true;
      this.voiceSelect.append(opt);
    }
    this.voiceSelect.style.display = voices.length > 0 ? '' : 'none';

    // Live read-along strip when speaking and readAlongEnabled is ON
    const showReadAlong = settings.readAlongEnabled && snap.active && snap.currentText.trim().length > 0;
    this.readAlongEl.classList.toggle('is-hidden', !showReadAlong);
    if (showReadAlong) {
      this.readAlongEl.textContent = snap.currentText;
    }
  }
}
