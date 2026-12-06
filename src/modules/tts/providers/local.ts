import { getErrorMessage, isRecord, type PluginContext } from '../../../core';
import type { LocalKokoroQuality } from '../../../types';
import { normalizeWav, sniffAudioMimeType } from '../audio-format';
import {
  formatKokoroVoiceLabel,
  KOKORO_VOICES,
  POCKET_TTS_VOICES,
  type PiperVoiceInfo,
} from '../local/catalog';
import { KokoroLocalEngine } from '../local/kokoro-engine';
import { PiperLocalEngine } from '../local/piper-engine';
import { LocalWasmRuntime } from '../local/runtime';
import { LocalTtsStore } from '../local/storage';
import {
  getSpeechError,
  type SpeechAudio,
  type SpeechProvider,
  type SpeechRequest,
  type SpeechVoice,
} from '../types';

export interface LocalConnectionTestResult {
  ok: boolean;
  message: string;
  voices: SpeechVoice[];
}

export interface LocalInstallJob {
  label: string;
  loaded: number;
  total: number;
}

interface ResolvedLocalEndpoint {
  protocol: 'pocket' | 'openai';
  speechUrl: string;
  baseOriginUrl: string;
}

/** Resolve the exact HTTP synthesis URL and protocol from user-configured local server settings. */
export function resolveLocalServerEndpoint(
  serverUrl: string,
  serverModel: string
): ResolvedLocalEndpoint {
  const trimmed = serverUrl.trim().replace(/\/+$/, '');
  const lower = trimmed.toLowerCase();
  const modelLower = serverModel.trim().toLowerCase();

  const isPocket =
    lower.endsWith('/tts') ||
    (modelLower.includes('pocket') && !lower.endsWith('/audio/speech') && !lower.endsWith('/v1'));

  if (isPocket) {
    const speechUrl = lower.endsWith('/tts') ? trimmed : `${trimmed}/tts`;
    const baseOriginUrl = lower.endsWith('/tts') ? trimmed.slice(0, -4) : trimmed;
    return { protocol: 'pocket', speechUrl, baseOriginUrl };
  }

  if (lower.endsWith('/audio/speech')) {
    const baseOriginUrl = trimmed.slice(0, -'/audio/speech'.length);
    return { protocol: 'openai', speechUrl: trimmed, baseOriginUrl };
  }
  if (lower.endsWith('/v1')) {
    return { protocol: 'openai', speechUrl: `${trimmed}/audio/speech`, baseOriginUrl: trimmed };
  }
  return {
    protocol: 'openai',
    speechUrl: `${trimmed}/v1/audio/speech`,
    baseOriginUrl: `${trimmed}/v1`,
  };
}

function parseDiscoveredVoices(payload: unknown): SpeechVoice[] {
  const list: SpeechVoice[] = [];
  const seen = new Set<string>();
  const pushVoice = (id: string, label?: string) => {
    const clean = id.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    list.push({ id: clean, label: label?.trim() || clean });
  };

  if (Array.isArray(payload)) {
    for (const item of payload) {
      if (typeof item === 'string') {
        pushVoice(item);
      } else if (isRecord(item)) {
        const id =
          typeof item.id === 'string'
            ? item.id
            : typeof item.name === 'string'
              ? item.name
              : typeof item.voice_id === 'string'
                ? item.voice_id
                : '';
        const name = typeof item.name === 'string' ? item.name : undefined;
        pushVoice(id, name && name !== id ? `${name} (${id})` : id);
      }
    }
    return list;
  }

  if (isRecord(payload)) {
    if (Array.isArray(payload.voices)) return parseDiscoveredVoices(payload.voices);
    if (Array.isArray(payload.data)) return parseDiscoveredVoices(payload.data);
  }
  return list;
}

/**
 * Unified Local TTS provider supporting 4 engines:
 * 1. `kokoro`: In-app Kokoro-82M neural TTS via ONNX Runtime Web WASM (all 54 voices, offline).
 * 2. `piper`:  In-app Piper VITS neural TTS via ONNX Runtime Web WASM (all 124+ voices / 35+ langs, offline).
 * 3. `server`: Local HTTP TTS server (Pocket TTS all 27 voices, Kokoro-FastAPI all 54 voices, OpenedAI/Speaches).
 * 4. `browser`: System / Web Speech API (OS native).
 */
export class LocalSpeech implements SpeechProvider {
  readonly id = 'local' as const;
  readonly label = 'Local';
  readonly maxChars = 600;

  readonly store: LocalTtsStore;
  readonly runtime: LocalWasmRuntime;
  readonly kokoro: KokoroLocalEngine;
  readonly piper: PiperLocalEngine;

  private discoveredVoices: SpeechVoice[] = [];
  private discoveredForUrl = '';
  private voicesChangedListener: (() => void) | null = null;
  private installAbort: AbortController | null = null;
  private installJob: LocalInstallJob | null = null;
  private readonly changeListeners = new Set<() => void>();
  private readonly previewCache = new Map<string, SpeechAudio>();
  private unsubStore: (() => void) | null = null;

  constructor(private readonly ctx: PluginContext) {
    this.store = new LocalTtsStore();
    this.runtime = new LocalWasmRuntime(this.store);
    this.kokoro = new KokoroLocalEngine(this.store, this.runtime);
    this.piper = new PiperLocalEngine(this.store, this.runtime);

    this.unsubStore = this.store.onChange(() => this.emitChange());
    void this.store.init().then(() => this.piper.hydrate()).then(() => this.emitChange());
    this.warmBrowserVoices();
  }

  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private emitChange(): void {
    for (const listener of [...this.changeListeners]) {
      try {
        listener();
      } catch {
        // Ignore listener errors
      }
    }
  }

  private warmBrowserVoices(): void {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    try {
      window.speechSynthesis.getVoices();
      const onVoicesChanged = () => {
        try {
          window.speechSynthesis.getVoices();
          this.emitChange();
        } catch {
          // Ignore voice probe errors
        }
      };
      if (typeof window.speechSynthesis.addEventListener === 'function') {
        window.speechSynthesis.addEventListener('voiceschanged', onVoicesChanged);
        this.voicesChangedListener = onVoicesChanged;
      }
    } catch {
      // Ignore environments without working speechSynthesis
    }
  }

  unload(): void {
    this.cancelInstall();
    this.unsubStore?.();
    this.unsubStore = null;
    if (
      this.voicesChangedListener &&
      typeof window !== 'undefined' &&
      'speechSynthesis' in window &&
      typeof window.speechSynthesis.removeEventListener === 'function'
    ) {
      window.speechSynthesis.removeEventListener('voiceschanged', this.voicesChangedListener);
      this.voicesChangedListener = null;
    }
    this.previewCache.clear();
    void this.kokoro.dispose();
    void this.piper.dispose();
    this.runtime.dispose();
    this.changeListeners.clear();
  }

  // ── Install / Manage Jobs ────────────────────────────────────────────────

  getInstallJob(): LocalInstallJob | null {
    return this.installJob;
  }

  cancelInstall(): void {
    this.installAbort?.abort();
    this.installAbort = null;
    if (this.installJob) {
      this.installJob = null;
      this.emitChange();
    }
  }

  private async runInstallJob<T>(fn: (signal: AbortSignal, progress: (label: string, loaded: number, total: number) => void) => Promise<T>): Promise<T> {
    if (this.installAbort) {
      throw new Error('Another local voice download is already in progress.');
    }
    const abort = new AbortController();
    this.installAbort = abort;
    const progress = (label: string, loaded: number, total: number) => {
      this.installJob = { label, loaded, total };
      this.emitChange();
    };
    try {
      return await fn(abort.signal, progress);
    } finally {
      if (this.installAbort === abort) {
        this.installAbort = null;
      }
      this.installJob = null;
      this.emitChange();
    }
  }

  async installKokoroModel(quality: LocalKokoroQuality): Promise<void> {
    await this.runInstallJob((signal, progress) =>
      this.kokoro.installModel(quality, progress, signal)
    );
  }

  async installKokoroVoices(voiceIds: string[], quality?: LocalKokoroQuality): Promise<void> {
    const q = quality ?? this.ctx.settings.get().speechLocal.kokoroQuality;
    await this.runInstallJob((signal, progress) =>
      this.kokoro.installVoices(voiceIds, q, progress, signal)
    );
    // Auto-select first installed voice if current selection isn't installed
    const current = this.ctx.settings.get().speechLocal.voice;
    if (!this.kokoro.isVoiceInstalled(current) && voiceIds[0]) {
      await this.setVoice(voiceIds[0]);
    }
  }

  async installPiperVoice(voice: PiperVoiceInfo): Promise<void> {
    await this.runInstallJob((signal, progress) =>
      this.piper.installVoice(voice, progress, signal)
    );
    const current = this.ctx.settings.get().speechLocal.voice;
    const installed = this.piper.getInstalledSpeechVoices();
    if (!installed.some((v) => v.id === current) && installed[0]) {
      await this.setVoice(installed[0].id);
    }
  }

  async clearAllLocalStorage(): Promise<void> {
    this.cancelInstall();
    this.previewCache.clear();
    await this.kokoro.dispose();
    await this.piper.dispose();
    this.runtime.dispose();
    await this.store.clearAll();
    this.emitChange();
  }

  // ── SpeechProvider Interface ─────────────────────────────────────────────

  get isBrowserNative(): boolean {
    return this.ctx.settings.get().speechLocal.mode === 'browser';
  }

  /**
   * Cleanly switch local engine mode (kokoro / piper / server / browser), release the old engine's
   * ONNX session to free memory, select a valid voice for the new engine, and clear stale local
   * per-use voice overrides so Notes, AI Answers, and Audio Exports actually use the new engine.
   */
  async switchMode(nextMode: 'kokoro' | 'piper' | 'server' | 'browser'): Promise<void> {
    const prevMode = this.ctx.settings.get().speechLocal.mode;
    if (prevMode === 'kokoro' && nextMode !== 'kokoro') {
      await this.kokoro.releaseSession();
    } else if (prevMode === 'piper' && nextMode !== 'piper') {
      await this.piper.releaseSession();
    }

    await this.ctx.settings.update((s) => {
      s.speechLocal.mode = nextMode;
    });

    const voices = this.getVoices();
    const firstVoice = nextMode === 'browser' ? '' : (voices[0]?.id ?? '');
    await this.ctx.settings.update((s) => {
      const cur = s.speechLocal.voice.trim();
      if (nextMode === 'browser') {
        s.speechLocal.voice = '';
      } else if (!voices.some((v) => v.id === cur)) {
        s.speechLocal.voice = firstVoice;
      }
      // Clear stale local voice overrides (e.g. Kokoro voice left over when switching to Piper)
      for (const useKey of ['answers', 'files'] as const) {
        if (s.speechUses[useKey].provider === 'local') {
          const overrideVoice = s.speechUses[useKey].voice.trim();
          if (!voices.some((v) => v.id === overrideVoice)) {
            s.speechUses[useKey].voice = firstVoice;
          }
        }
      }
    });
    this.emitChange();
  }

  /**
   * Preview a specific Kokoro or Piper voice directly WITHOUT mutating the user's active
   * Speech provider, Local engine mode, or selected voice settings.
   * Caches recent preview clips in memory so repeated previews play instantaneously.
   */
  async previewVoice(
    mode: 'kokoro' | 'piper',
    voiceId: string,
    sampleText: string,
    signal?: AbortSignal
  ): Promise<SpeechAudio> {
    const settings = this.ctx.settings.get();
    const speed = settings.ttsSpeed;
    const quality =
      mode === 'kokoro'
        ? (this.kokoro.getReadyQuality(settings.speechLocal.kokoroQuality) ?? settings.speechLocal.kokoroQuality)
        : 'piper';
    const cacheKey = JSON.stringify([mode, quality, voiceId, speed, sampleText]);
    const cached = this.previewCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const audio =
      mode === 'kokoro'
        ? await this.kokoro.synthesize(sampleText, voiceId, settings.speechLocal.kokoroQuality, speed, signal)
        : await this.piper.synthesize(sampleText, voiceId, speed, signal);

    if (!signal?.aborted) {
      this.previewCache.set(cacheKey, audio);
      if (this.previewCache.size > 24) {
        const oldest = this.previewCache.keys().next().value;
        if (typeof oldest === 'string') {
          this.previewCache.delete(oldest);
        }
      }
    }
    return audio;
  }

  getRecommendedExportConcurrency(): number {
    const mode = this.ctx.settings.get().speechLocal.mode;
    return mode === 'kokoro' || mode === 'piper' ? 1 : 3;
  }

  getSystemVoiceCount(): number {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return 0;
    try {
      return window.speechSynthesis.getVoices().length;
    } catch {
      return 0;
    }
  }

  getProblem(): string | null {
    const local = this.ctx.settings.get().speechLocal;
    if (local.mode === 'kokoro') {
      if (!this.kokoro.getReadyQuality(local.kokoroQuality) || this.kokoro.getInstalledVoices().length === 0) {
        return 'Install Kokoro-82M and at least one voice in Settings → GemCity → GemTTS → Manage & Install Voices.';
      }
      return null;
    }
    if (local.mode === 'piper') {
      if (this.piper.getInstalledVoiceKeys().length === 0) {
        return 'Install at least one Piper voice in Settings → GemCity → GemTTS → Manage & Install Voices.';
      }
      return null;
    }
    if (local.mode === 'browser') {
      if (
        typeof window === 'undefined' ||
        !('speechSynthesis' in window) ||
        typeof SpeechSynthesisUtterance === 'undefined'
      ) {
        return 'System Web Speech (speechSynthesis) is not available in this WebView. Switch Local TTS engine to Kokoro-82M or Piper TTS.';
      }
      return null;
    }
    if (!local.serverUrl.trim()) {
      return 'Set your Local TTS server URL in Settings → GemCity → GemTTS.';
    }
    return null;
  }

  getModelName(): string {
    const local = this.ctx.settings.get().speechLocal;
    if (local.mode === 'kokoro') {
      const q = this.kokoro.getReadyQuality(local.kokoroQuality) ?? local.kokoroQuality;
      return `kokoro-82m-${q}`;
    }
    if (local.mode === 'piper') return `piper-${this.getVoice() || 'vits'}`;
    if (local.mode === 'browser') return 'system-speech';
    return local.serverModel || 'kokoro';
  }

  getModelLabel(): string {
    const local = this.ctx.settings.get().speechLocal;
    if (local.mode === 'kokoro') {
      const q = this.kokoro.getReadyQuality(local.kokoroQuality) ?? local.kokoroQuality;
      return `Kokoro-82M (${q}, offline)`;
    }
    if (local.mode === 'piper') return 'Piper VITS (offline)';
    if (local.mode === 'browser') return 'System Speech (OS native)';
    const resolved = resolveLocalServerEndpoint(local.serverUrl, local.serverModel);
    return resolved.protocol === 'pocket'
      ? 'Local Pocket TTS Server'
      : `Local Server (${local.serverModel || 'kokoro'})`;
  }

  getVoices(): SpeechVoice[] {
    const local = this.ctx.settings.get().speechLocal;

    if (local.mode === 'kokoro') {
      return this.kokoro.getInstalledVoices().map((v) => ({
        id: v.id,
        label: formatKokoroVoiceLabel(v),
      }));
    }

    if (local.mode === 'piper') {
      return this.piper.getInstalledSpeechVoices();
    }

    if (local.mode === 'browser') {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        try {
          const voices = window.speechSynthesis.getVoices();
          if (voices.length > 0) {
            return voices.map((v) => ({
              id: v.voiceURI || v.name,
              label: v.lang ? `${v.name} (${v.lang})` : v.name,
            }));
          }
        } catch {
          // Fallback below
        }
      }
      return [{ id: '', label: 'System default voice (none detected)' }];
    }

    // Server mode: discovered voices -> all 27 Pocket TTS voices OR all 54 Kokoro voices
    const resolved = resolveLocalServerEndpoint(local.serverUrl, local.serverModel);
    const baseList: SpeechVoice[] =
      this.discoveredForUrl === local.serverUrl.trim() && this.discoveredVoices.length > 0
        ? [...this.discoveredVoices]
        : resolved.protocol === 'pocket'
          ? [...POCKET_TTS_VOICES]
          : KOKORO_VOICES.map((v) => ({ id: v.id, label: formatKokoroVoiceLabel(v) }));

    const configured = local.voice.trim();
    if (configured && !baseList.some((v) => v.id === configured)) {
      baseList.unshift({ id: configured, label: `${configured} (custom)` });
    }
    return baseList;
  }

  getVoice(): string {
    const local = this.ctx.settings.get().speechLocal;
    if (local.mode === 'browser') {
      return local.voice;
    }
    const voices = this.getVoices();
    if (local.voice.trim() && (voices.length === 0 || voices.some((v) => v.id === local.voice.trim()))) {
      return local.voice.trim();
    }
    return voices[0]?.id ?? '';
  }

  async setVoice(id: string): Promise<void> {
    await this.ctx.settings.update((s) => {
      s.speechLocal.voice = id;
    });
  }

  /** Probe the configured Local TTS HTTP server for connectivity and available voices. */
  async testConnection(): Promise<LocalConnectionTestResult> {
    const local = this.ctx.settings.get().speechLocal;
    if (!local.serverUrl.trim()) {
      return { ok: false, message: 'Enter a Local TTS server URL first.', voices: [] };
    }

    const resolved = resolveLocalServerEndpoint(local.serverUrl, local.serverModel);
    const headers: Record<string, string> = {};
    if (local.serverApiKey.trim()) {
      headers.Authorization = `Bearer ${local.serverApiKey.trim()}`;
    }

    const probeUrls =
      resolved.protocol === 'pocket'
        ? [`${resolved.baseOriginUrl}/health`, `${resolved.baseOriginUrl}/`]
        : [
            `${resolved.baseOriginUrl}/audio/voices`,
            `${resolved.baseOriginUrl.replace(/\/v1$/i, '')}/v1/audio/voices`,
            `${resolved.baseOriginUrl.replace(/\/v1$/i, '')}/voices`,
            `${resolved.baseOriginUrl}/models`,
            `${resolved.baseOriginUrl.replace(/\/v1$/i, '')}/health`,
          ];

    let reachable = false;
    let lastError = '';
    const uniqueProbes = Array.from(new Set(probeUrls));

    for (const url of uniqueProbes) {
      try {
        const res = await fetch(url, { method: 'GET', headers });
        if (res.ok || res.status === 405 || res.status === 404) {
          reachable = true;
          if (res.ok) {
            const ct = res.headers.get('content-type') ?? '';
            if (ct.includes('json')) {
              const data: unknown = await res.json();
              const parsed = parseDiscoveredVoices(data);
              if (parsed.length > 0 && !url.endsWith('/models')) {
                this.discoveredVoices = parsed;
                this.discoveredForUrl = local.serverUrl.trim();
                this.emitChange();
                return {
                  ok: true,
                  message: `Connected to local TTS server (${parsed.length} voice${parsed.length === 1 ? '' : 's'} loaded).`,
                  voices: parsed,
                };
              }
            }
          }
        } else if (res.status === 401 || res.status === 403) {
          return {
            ok: false,
            message: `Local TTS server rejected credentials (HTTP ${res.status}). Check your Local TTS API key.`,
            voices: [],
          };
        }
      } catch (error: unknown) {
        lastError = getErrorMessage(error);
      }
    }

    if (reachable) {
      const voices = resolved.protocol === 'pocket' ? [...POCKET_TTS_VOICES] : this.getVoices();
      if (resolved.protocol === 'pocket') {
        this.discoveredVoices = voices;
        this.discoveredForUrl = local.serverUrl.trim();
        this.emitChange();
      }
      return {
        ok: true,
        message:
          resolved.protocol === 'pocket'
            ? `Connected to Pocket TTS server (all ${voices.length} Kyutai voices ready).`
            : `Connected to local TTS server (${voices.length} voices ready).`,
        voices,
      };
    }

    return {
      ok: false,
      message: `Could not reach ${local.serverUrl.trim()} (${lastError || 'connection refused'}). Make sure your local TTS server is running.`,
      voices: [],
    };
  }

  async synthesize({ text, voice = this.getVoice(), speed = 1, signal }: SpeechRequest): Promise<SpeechAudio> {
    const local = this.ctx.settings.get().speechLocal;

    if (local.mode === 'kokoro') {
      return this.kokoro.synthesize(text, voice || this.getVoice(), local.kokoroQuality, speed, signal);
    }

    if (local.mode === 'piper') {
      return this.piper.synthesize(text, voice || this.getVoice(), speed, signal);
    }

    if (local.mode === 'browser') {
      throw new Error(
        'System Speech cannot export MP3 files directly. Switch Local TTS engine to Kokoro-82M, Piper TTS, or Local TTS HTTP server.'
      );
    }

    // Local HTTP Server mode
    const resolved = resolveLocalServerEndpoint(local.serverUrl, local.serverModel);
    const authHeaders: Record<string, string> = {};
    if (local.serverApiKey.trim()) {
      authHeaders.Authorization = `Bearer ${local.serverApiKey.trim()}`;
    }

    if (resolved.protocol === 'pocket') {
      const form = new FormData();
      form.append('text', text);
      if (voice.trim()) {
        form.append('voice_url', voice.trim());
      }
      const response = await fetch(resolved.speechUrl, {
        method: 'POST',
        headers: authHeaders,
        body: form,
        signal,
      });
      if (!response.ok) {
        throw new Error(getSpeechError(response.status, await response.text()));
      }
      return this.decodeAudioResponse(response);
    }

    const postOpenAi = (format: 'mp3' | 'wav') =>
      fetch(resolved.speechUrl, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: local.serverModel || 'kokoro',
          input: text,
          voice: voice || 'af_heart',
          speed: Math.max(0.25, Math.min(4.0, speed)),
          response_format: format,
        }),
        signal,
      });

    let response = await postOpenAi('mp3');
    if (!response.ok && (response.status === 400 || response.status === 422)) {
      const retry = await postOpenAi('wav');
      if (retry.ok) response = retry;
    }

    if (!response.ok) {
      throw new Error(getSpeechError(response.status, await response.text()));
    }

    return this.decodeAudioResponse(response);
  }

  private async decodeAudioResponse(response: Response): Promise<SpeechAudio> {
    const raw = await response.arrayBuffer();
    const contentType = response.headers.get('content-type') ?? '';
    const mimeType = sniffAudioMimeType(raw, contentType);
    if (mimeType === 'audio/wav') {
      return { data: normalizeWav(raw), mimeType: 'audio/wav' };
    }
    return { data: raw, mimeType: 'audio/mpeg' };
  }
}
