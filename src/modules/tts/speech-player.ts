import {
  getErrorMessage,
  markAudioActive,
  needsAudioWake,
  wakeAudioOutput,
  type PluginContext,
} from '../../core';
import type { ActivePlayback, GemsTimingData, SpeechUse } from '../../types';
import { getDuration, joinAudio } from './audio-format';
import { toMp3 } from './mp3';
import type { Speaker } from './speakers';
import { TextChunker } from './text-chunker';
import type { SpeechAudio, SpeechProvider } from './types';

const FIRST_CHUNK_SIZE = 200;
const CHUNKS_AHEAD = 2;
const EXPORT_CONCURRENCY = 3;
const BROWSER_SPEECH_START_TIMEOUT_MS = 2500;

interface CacheEntry {
  audio: SpeechAudio;
  savedAt: number;
}

export interface SpeechStateSnapshot {
  active: boolean;
  loading: boolean;
  paused: boolean;
  use: SpeechUse;
  label: string;
  chunkIndex: number;
  chunkCount: number;
  currentText: string;
  rate: number;
}

export interface PlayOptions {
  use?: SpeechUse;
  label?: string;
  onChunkStart?: (chunkIndex: number, chunkText: string) => void;
  onComplete?: () => void;
}

/**
 * Multi-provider SpeechPlayer with lookahead chunk prefetching, offline Web Speech support,
 * LRU/TTL audio cache, persistent ActivePlayback bridge, and parallel MP3 audiobook export.
 */
export class SpeechPlayer {
  private session = 0;
  private abort: AbortController | null = null;
  private audio: HTMLAudioElement | null = null;
  private activeUtterance: SpeechSynthesisUtterance | null = null;
  private endCurrent: (() => void) | null = null;
  private active = false;
  private loading = false;
  private paused = false;
  private usingBrowserSpeech = false;

  private currentUse: SpeechUse = 'notes';
  private currentLabel = 'Reading aloud';
  private currentChunkIndex = 0;
  private currentChunkCount = 0;
  private currentChunkText = '';
  private rate = 1.0;

  private readonly cache = new Map<string, CacheEntry>();
  private cacheHits = 0;
  private cacheMisses = 0;

  private readonly stateListeners = new Set<(state: SpeechStateSnapshot) => void>();
  private readonly bridge: ActivePlayback;

  constructor(
    private readonly ctx: PluginContext,
    private readonly getSpeaker: (use: SpeechUse) => Speaker
  ) {
    // Persistent ActivePlayback bridge (never re-allocated on resume!)
    const getLabel = () => this.currentLabel;
    this.bridge = {
      type: 'tts',
      get label() {
        return getLabel();
      },
      pause: () => this.pause(),
      resume: () => this.resume(),
      stop: () => this.stop(),
      skipForward: (s) => this.skip(s),
      skipBackward: (s) => this.skip(-s),
      isPlaying: () => this.active && !this.paused,
      isPaused: () => this.active && this.paused,
    };
  }

  onStateChange(listener: (state: SpeechStateSnapshot) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  getState(): SpeechStateSnapshot {
    return {
      active: this.active,
      loading: this.loading,
      paused: this.paused,
      use: this.currentUse,
      label: this.currentLabel,
      chunkIndex: this.currentChunkIndex,
      chunkCount: this.currentChunkCount,
      currentText: this.currentChunkText,
      rate: this.rate,
    };
  }

  private emitState(): void {
    const snap = this.getState();
    for (const listener of [...this.stateListeners]) {
      try {
        listener(snap);
      } catch {
        // Ignore listener errors
      }
    }
    if (this.active) {
      this.ctx.events.emit('playback-changed', this.ctx.activePlayback);
    }
  }

  // ── Chunks ───────────────────────────────────────────────────────────────

  private getChunkSize(provider: SpeechProvider): number {
    return Math.min(this.ctx.settings.get().ttsMaxChunkSize, provider.maxChars);
  }

  getChunks(text: string, use: SpeechUse = 'notes'): string[] {
    const settings = this.ctx.settings.get();
    const strategy = settings.ttsChunkStrategy;
    const size = this.getChunkSize(this.getSpeaker(use).provider);
    const chunks = TextChunker.chunkText(text, strategy, size);
    if (strategy === 'none' || !chunks[0] || chunks[0].length <= FIRST_CHUNK_SIZE) {
      return chunks;
    }
    const opening = TextChunker.chunkText(chunks[0], 'sentence', FIRST_CHUNK_SIZE);
    return [...opening, ...chunks.slice(1)];
  }

  // ── Playback ─────────────────────────────────────────────────────────────

  async play(text: string, options: PlayOptions = {}): Promise<void> {
    this.stop();
    const session = ++this.session;
    const isCurrent = () => session === this.session;

    const finish = () => {
      if (!isCurrent()) return;
      this.active = false;
      this.loading = false;
      this.paused = false;
      this.usingBrowserSpeech = false;
      this.currentChunkText = '';
      this.ctx.clearActivePlayback(this.bridge);
      this.emitState();
      options.onComplete?.();
    };

    const use = options.use ?? 'notes';
    const speaker = this.getSpeaker(use);
    const problem = text.trim() ? speaker.provider.getProblem() : 'No text to read aloud.';
    if (problem) {
      this.ctx.notify(problem, 4500);
      finish();
      return;
    }

    const chunks = this.getChunks(text, use);
    if (chunks.length === 0) {
      this.ctx.notify('No speakable text found.', 3000);
      finish();
      return;
    }

    const abort = new AbortController();
    this.abort = abort;
    this.active = true;
    this.loading = !speaker.provider.isBrowserNative;
    this.paused = false;
    this.usingBrowserSpeech = Boolean(speaker.provider.isBrowserNative);
    this.currentUse = use;
    this.currentLabel = options.label || (use === 'answers' ? 'AI answer' : 'Reading note');
    this.currentChunkIndex = 0;
    this.currentChunkCount = chunks.length;
    this.currentChunkText = chunks[0];
    this.rate = this.ctx.settings.get().ttsSpeed;

    this.ctx.setActivePlayback(this.bridge);
    this.emitState();

    const getCurrentSpeaker = () => {
      const current = this.getSpeaker(use);
      return current.provider === speaker.provider ? current : speaker;
    };

    try {
      if (this.usingBrowserSpeech) {
        for (let i = 0; i < chunks.length; i++) {
          if (!isCurrent()) return;
          this.currentChunkIndex = i;
          this.currentChunkText = chunks[i];
          options.onChunkStart?.(i, chunks[i]);
          this.emitState();
          await this.speakWithBrowser(chunks[i], getCurrentSpeaker().voice);
          if (!isCurrent()) return;
        }
      } else {
        const loading = new Map<number, Promise<SpeechAudio>>();
        const load = (i: number): Promise<SpeechAudio> => {
          let promise = loading.get(i);
          if (!promise) {
            promise = this.getAudio(getCurrentSpeaker(), chunks[i], abort.signal, 1);
            promise.catch(() => undefined);
            loading.set(i, promise);
          }
          return promise;
        };

        for (let i = 0; i < chunks.length; i++) {
          for (let j = i; j <= i + CHUNKS_AHEAD && j < chunks.length; j++) void load(j);
          if (!this.loading) {
            this.loading = true;
            this.emitState();
          }
          const audio = await load(i);
          if (!isCurrent()) return;
          loading.delete(i);
          this.loading = false;
          this.currentChunkIndex = i;
          this.currentChunkText = chunks[i];
          options.onChunkStart?.(i, chunks[i]);
          this.emitState();
          await this.playAudioBuffer(audio);
          if (!isCurrent()) return;
        }
      }
    } catch (error: unknown) {
      if (!isCurrent()) return;
      abort.abort();
      console.error('GemTTS playback error:', error);
      this.ctx.notify(`GemTTS error: ${getErrorMessage(error)}`, 5500);
    }

    finish();
  }

  private async playAudioBuffer(source: SpeechAudio): Promise<void> {
    const startSession = this.session;
    if (needsAudioWake()) {
      await wakeAudioOutput();
      if (this.session !== startSession || !this.active) return;
    }

    return new Promise((resolve, reject) => {
      const copy = new Uint8Array(source.data.byteLength);
      copy.set(new Uint8Array(source.data));
      const url = URL.createObjectURL(new Blob([copy], { type: source.mimeType }));
      const audio = new Audio();
      if ('preservesPitch' in audio) {
        (audio as HTMLAudioElement & { preservesPitch?: boolean }).preservesPitch = true;
      }
      audio.src = url;
      audio.defaultPlaybackRate = this.rate;
      audio.playbackRate = this.rate;

      const end = (error?: Error) => {
        markAudioActive();
        audio.onended = null;
        audio.onerror = null;
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Ignore revoke errors
        }
        if (this.audio === audio) {
          this.audio = null;
          this.endCurrent = null;
        }
        if (error) reject(error);
        else resolve();
      };

      audio.onended = () => end();
      audio.onerror = () => end(new Error('Could not play synthesized audio.'));
      this.audio = audio;
      this.endCurrent = end;

      if (!this.paused) {
        markAudioActive();
        const p = audio.play();
        if (p && typeof p.catch === 'function') {
          p.catch((err: unknown) => {
            if (this.audio === audio && !this.paused) {
              end(err instanceof Error ? err : new Error(String(err)));
            }
          });
        }
      }
    });
  }

  private speakWithBrowser(text: string, voiceId: string): Promise<void> {
    return new Promise((resolve, reject) => {
      if (
        typeof window === 'undefined' ||
        !('speechSynthesis' in window) ||
        typeof SpeechSynthesisUtterance === 'undefined'
      ) {
        reject(
          new Error(
            'System speech synthesis is unavailable in this WebView. Switch Local TTS to Server mode or use OpenRouter/OpenAI.'
          )
        );
        return;
      }

      const synth = window.speechSynthesis;
      try {
        // Clear any wedged utterance queue left over from an earlier call
        synth.cancel();
      } catch {
        // Ignore cancel errors on stubbed implementations
      }

      const utterance = new SpeechSynthesisUtterance(text);
      utterance.rate = Math.max(0.25, Math.min(4.0, this.rate));

      const voices = typeof synth.getVoices === 'function' ? synth.getVoices() : [];
      if (voiceId && voices.length > 0) {
        const match = voices.find((v) => v.voiceURI === voiceId || v.name === voiceId);
        if (match) utterance.voice = match;
      }

      let settled = false;
      let started = false;
      let startTimer: number | null = null;

      const clearStartTimer = () => {
        if (startTimer !== null) {
          window.clearTimeout(startTimer);
          startTimer = null;
        }
      };

      const done = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearStartTimer();
        utterance.onstart = null;
        utterance.onend = null;
        utterance.onerror = null;
        if (this.activeUtterance === utterance) {
          this.activeUtterance = null;
        }
        if (this.endCurrent === cancelCurrent) {
          this.endCurrent = null;
        }
        if (error) reject(error);
        else resolve();
      };
      const cancelCurrent = () => done();

      utterance.onstart = () => {
        started = true;
        clearStartTimer();
      };
      utterance.onend = () => done();
      utterance.onerror = (evt) => {
        if (evt.error === 'canceled' || evt.error === 'interrupted') {
          done();
        } else {
          done(new Error(`System speech error: ${evt.error}`));
        }
      };

      this.activeUtterance = utterance;
      this.endCurrent = cancelCurrent;

      // On Linux WebKitGTK (Tauri), speechSynthesis.speak() often silently hangs when
      // speech-dispatcher / espeak-ng voices are unavailable. Detect that quickly.
      startTimer = window.setTimeout(() => {
        if (settled || started || this.paused) return;
        if (synth.speaking) {
          started = true;
          return;
        }
        try {
          synth.cancel();
        } catch {
          // Ignore cancel errors
        }
        const noVoicesHint =
          voices.length === 0
            ? 'No system voices were detected in this WebView (common on Linux).'
            : 'System speech did not start playing.';
        done(
          new Error(
            `${noVoicesHint} Switch Local TTS engine to Kokoro-82M or Piper TTS in Settings → GemCity → GemTTS to install offline neural voices.`
          )
        );
      }, BROWSER_SPEECH_START_TIMEOUT_MS);

      synth.speak(utterance);
      if (this.paused) synth.pause();
    });
  }

  stop(): void {
    this.session++;
    const wasActive = this.active;
    this.active = false;
    this.loading = false;
    this.paused = false;
    this.abort?.abort();
    this.abort = null;

    if (this.usingBrowserSpeech && typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore synth cancel errors
      }
    }
    this.usingBrowserSpeech = false;

    this.audio?.pause();
    this.endCurrent?.();
    this.audio = null;
    this.activeUtterance = null;
    this.endCurrent = null;
    this.currentChunkText = '';

    this.ctx.clearActivePlayback(this.bridge);
    if (wasActive) this.emitState();
  }

  pause(): void {
    if (!this.active || this.paused) return;
    this.paused = true;
    if (this.usingBrowserSpeech && typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.pause();
    } else {
      this.audio?.pause();
    }
    this.emitState();
  }

  resume(): void {
    if (!this.active || !this.paused) return;
    this.paused = false;
    if (this.usingBrowserSpeech && typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.resume();
    } else if (this.audio) {
      this.audio.defaultPlaybackRate = this.rate;
      this.audio.playbackRate = this.rate;
      void this.audio.play().catch(() => undefined);
    }
    this.emitState();
  }

  skip(seconds: number): void {
    if (!this.audio || this.usingBrowserSpeech) return;
    const end = Number.isFinite(this.audio.duration) ? this.audio.duration : Infinity;
    this.audio.currentTime = Math.max(0, Math.min(end, this.audio.currentTime + seconds));
  }

  setRate(rate: number): void {
    if (!Number.isFinite(rate) || rate <= 0) return;
    this.rate = Math.max(0.25, Math.min(4.0, rate));
    if (this.audio && !this.usingBrowserSpeech) {
      this.audio.defaultPlaybackRate = this.rate;
      this.audio.playbackRate = this.rate;
    }
    this.emitState();
  }

  isActive(): boolean {
    return this.active;
  }

  isPaused(): boolean {
    return this.paused;
  }

  // ── Parallel Audiobook MP3 Export ────────────────────────────────────────

  async export(
    text: string,
    onProgress: (completed: number, total: number, stage?: string) => void,
    options?: {
      signal?: AbortSignal;
      onStart?: (info: {
        providerLabel: string;
        modelLabel: string;
        totalChunks: number;
        concurrency: number;
        isLocalCpu: boolean;
      }) => void;
    }
  ): Promise<{ audio: SpeechAudio; timings: GemsTimingData }> {
    const speaker = this.getSpeaker('files');
    const { provider } = speaker;
    const problem = text.trim() ? provider.getProblem() : 'No text to convert to audio.';
    if (problem) throw new Error(problem);
    if (provider.isBrowserNative) {
      throw new Error(
        'System Speech cannot export MP3 files. Select OpenRouter, OpenAI, or Local TTS Server under Settings → GemCity → Speech → Audio exports.'
      );
    }

    const settings = this.ctx.settings.get();
    const speed = settings.ttsSpeed;
    const isLocalInApp =
      provider.id === 'local' &&
      (settings.speechLocal.mode === 'kokoro' || settings.speechLocal.mode === 'piper');
    const maxChunkSize = isLocalInApp
      ? Math.min(500, this.getChunkSize(provider))
      : this.getChunkSize(provider);
    const chunks = TextChunker.chunkText(text, settings.ttsChunkStrategy, maxChunkSize);
    if (chunks.length === 0) throw new Error('No speakable text to export.');

    const parts = new Array<SpeechAudio>(chunks.length);
    const abort = new AbortController();
    const externalSignal = options?.signal;
    const onExternalAbort = () => {
      abort.abort();
      provider.abortWorkers?.();
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        throw new Error('Export cancelled.');
      }
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    let next = 0;
    let completed = 0;
    const desiredConcurrency = provider.getRecommendedExportConcurrency?.() ?? EXPORT_CONCURRENCY;
    const concurrency = Math.max(1, Math.min(desiredConcurrency, chunks.length));

    options?.onStart?.({
      providerLabel: provider.label,
      modelLabel: provider.getModelLabel(),
      totalChunks: chunks.length,
      concurrency,
      isLocalCpu: isLocalInApp,
    });

    const worker = async () => {
      while (next < chunks.length) {
        if (abort.signal.aborted) throw new Error('Export cancelled.');
        const i = next++;
        parts[i] = await this.getAudio(speaker, chunks[i], abort.signal, speed);
        if (abort.signal.aborted) throw new Error('Export cancelled.');
        onProgress(++completed, chunks.length);
        // Yield briefly after each chunk so Noteriv paints progress and handles input smoothly
        await new Promise<void>((resolve) => {
          const timerFn = typeof window !== 'undefined' ? window.setTimeout : setTimeout;
          timerFn(resolve, 0);
        });
      }
    };

    try {
      await Promise.all(Array.from({ length: concurrency }, worker));
    } catch (error: unknown) {
      abort.abort();
      if (externalSignal?.aborted) {
        throw new Error('Export cancelled.');
      }
      throw error;
    } finally {
      externalSignal?.removeEventListener('abort', onExternalAbort);
      provider.finishExport?.();
    }

    if (externalSignal?.aborted) {
      throw new Error('Export cancelled.');
    }

    onProgress(chunks.length, chunks.length, 'Encoding MP3…');

    let audioCtx: AudioContext | null = null;
    const getCtx = () => {
      if (audioCtx) return audioCtx;
      if (typeof AudioContext === 'undefined') return null;
      audioCtx = new AudioContext();
      return audioCtx;
    };

    const timingChunks: GemsTimingData['chunks'] = [];
    let startTime = 0;
    for (let i = 0; i < chunks.length; i++) {
      const duration = await getDuration(parts[i], chunks[i], getCtx);
      timingChunks.push({ text: chunks[i], startTime, duration });
      startTime += duration;
    }
    if (audioCtx) {
      void (audioCtx as AudioContext).close().catch(() => undefined);
    }

    const merged = await toMp3(joinAudio(parts));
    const voiceLabel = provider.getVoices().find((v) => v.id === speaker.voice)?.label;

    return {
      audio: merged,
      timings: {
        version: 1,
        voice: speaker.voice,
        model: provider.getModelName(),
        modelLabel: provider.getModelLabel(),
        service: provider.label,
        voiceName: voiceLabel || speaker.voice,
        speed,
        chunks: timingChunks,
        totalDuration: startTime,
      },
    };
  }

  // ── Cache ────────────────────────────────────────────────────────────────

  async getAudio(
    { provider, voice }: Speaker,
    text: string,
    signal?: AbortSignal,
    speed = 1
  ): Promise<SpeechAudio> {
    const settings = this.ctx.settings.get();
    const key = JSON.stringify([provider.id, provider.getModelName(), voice, speed, text]);
    const maxAge = settings.ttsCacheTTL > 0 ? settings.ttsCacheTTL * 3_600_000 : Infinity;

    const entry = settings.ttsCacheEnabled ? this.cache.get(key) : undefined;
    if (entry && Date.now() - entry.savedAt < maxAge) {
      this.cacheHits++;
      return entry.audio;
    }

    this.cacheMisses++;
    const audio = await provider.synthesize({ text, voice, speed, signal });
    if (audio.data.byteLength === 0) {
      throw new Error('The voice service returned empty audio.');
    }

    if (settings.ttsCacheEnabled) {
      this.cache.set(key, { audio, savedAt: Date.now() });
      this.trimCache(settings.ttsCacheMaxSize * 1024 * 1024, maxAge);
    }
    return audio;
  }

  getCacheStats(): { entries: number; bytes: number; hits: number; misses: number } {
    return {
      entries: this.cache.size,
      bytes: this.getCacheBytes(),
      hits: this.cacheHits,
      misses: this.cacheMisses,
    };
  }

  clearCache(): void {
    this.cache.clear();
    this.cacheHits = 0;
    this.cacheMisses = 0;
  }

  private getCacheBytes(): number {
    let total = 0;
    for (const entry of this.cache.values()) total += entry.audio.data.byteLength;
    return total;
  }

  private trimCache(maxBytes: number, maxAge: number): void {
    const now = Date.now();
    for (const [key, entry] of this.cache) {
      if (now - entry.savedAt >= maxAge) {
        this.cache.delete(key);
      }
    }
    let size = this.getCacheBytes();
    for (const [key, entry] of this.cache) {
      if (size <= maxBytes) break;
      size -= entry.audio.data.byteLength;
      this.cache.delete(key);
    }
  }
}
