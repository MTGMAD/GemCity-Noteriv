import { isRecord } from '../../../core';
import type { LocalKokoroQuality } from '../../../types';
import { pcmToWav } from '../audio-format';
import type { SpeechAudio } from '../types';
import {
  KOKORO_MODELS,
  KOKORO_TOKENIZER_URL,
  KOKORO_VOICES,
  type KokoroVoiceInfo,
} from './catalog';
import {
  yieldToUi,
  type LocalWasmRuntime,
  type OrtSession,
  type RuntimeProgressCallback,
} from './runtime';
import { downloadBytes, type LocalTtsStore } from './storage';

const KOKORO_SAMPLE_RATE = 24_000;
const KOKORO_STYLE_DIM = 256;
const KOKORO_MAX_TOKENS = 510;

const PUNCT_PATTERN = /(\s*[;:,.!?¡¿—…"«»“”(){}[\]]+\s*)+/g;

function normalizeKokoroText(text: string): string {
  return text
    .replace(/[‘’]/g, "'")
    .replace(/«/g, '“')
    .replace(/»/g, '”')
    .replace(/[“”]/g, '"')
    .replace(/\(/g, '«')
    .replace(/\)/g, '»')
    .replace(/、/g, ', ')
    .replace(/。/g, '. ')
    .replace(/！/g, '! ')
    .replace(/，/g, ', ')
    .replace(/：/g, ': ')
    .replace(/；/g, '; ')
    .replace(/？/g, '? ')
    .replace(/[^\S \n]/g, ' ')
    .replace(/ {2,}/g, ' ')
    .replace(/\bD[Rr]\.(?= [A-Z])/g, 'Doctor')
    .replace(/\b(?:Mr\.|MR\.(?= [A-Z]))/g, 'Mister')
    .replace(/\b(?:Ms\.|MS\.(?= [A-Z]))/g, 'Miss')
    .replace(/\b(?:Mrs\.|MRS\.(?= [A-Z]))/g, 'Mrs')
    .replace(/\betc\.(?! [A-Z])/gi, 'etc')
    .replace(/(?<=\d),(?=\d)/g, '')
    .replace(/(?<=\d)-(?=\d)/g, ' to ')
    .trim();
}

function postProcessKokoroIpa(ipa: string, langPrefix: string): string {
  let out = ipa
    .replace(/kəkˈoːɹoʊ/g, 'kˈoʊkəɹoʊ')
    .replace(/kəkˈɔːɹəʊ/g, 'kˈəʊkəɹəʊ')
    .replace(/ʲ/g, 'j')
    .replace(/r/g, 'ɹ')
    .replace(/x/g, 'k')
    .replace(/ɬ/g, 'l')
    .replace(/(?<=[a-zɹː])(?=hˈʌndɹɪd)/g, ' ')
    .replace(/ z(?=[;:,.!?¡¿—…"«»“” ]|$)/g, 'z');
  if (langPrefix === 'a') {
    out = out.replace(/(?<=nˈaɪn)ti(?!ː)/g, 'di');
  }
  return out.trim();
}

function float32ToInt16Pcm(samples: Float32Array): ArrayBuffer {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  return out.buffer;
}

/**
 * In-app Kokoro-82M neural TTS engine running 100% locally via ONNX Runtime Web WASM.
 * Supports all 54 official Kokoro voices across 8 languages, both q8 (~92 MB) and fp32 (~326 MB).
 */
export class KokoroLocalEngine {
  private session: OrtSession | null = null;
  private sessionQuality: LocalKokoroQuality | null = null;
  private vocab: Map<string, number> | null = null;
  private readonly voiceCache = new Map<string, Float32Array>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly store: LocalTtsStore,
    private readonly runtime: LocalWasmRuntime
  ) {}

  static modelKey(quality: LocalKokoroQuality): string {
    return `kokoro/model-${quality}.onnx`;
  }

  static tokenizerKey(): string {
    return 'kokoro/tokenizer.json';
  }

  static voiceKey(voiceId: string): string {
    return `kokoro/voices/${voiceId}.bin`;
  }

  isModelInstalled(quality: LocalKokoroQuality): boolean {
    return (
      this.runtime.isInstalled() &&
      this.store.hasKey(KokoroLocalEngine.modelKey(quality)) &&
      this.store.hasKey(KokoroLocalEngine.tokenizerKey())
    );
  }

  getReadyQuality(preferred: LocalKokoroQuality): LocalKokoroQuality | null {
    if (this.isModelInstalled(preferred)) return preferred;
    const alt: LocalKokoroQuality = preferred === 'q8' ? 'fp32' : 'q8';
    return this.isModelInstalled(alt) ? alt : null;
  }

  isVoiceInstalled(voiceId: string): boolean {
    return this.store.hasKey(KokoroLocalEngine.voiceKey(voiceId));
  }

  getInstalledVoices(): KokoroVoiceInfo[] {
    return KOKORO_VOICES.filter((v) => this.isVoiceInstalled(v.id));
  }

  getInstalledBytes(): number {
    return this.store.getTotalBytes('kokoro/');
  }

  async installModel(
    quality: LocalKokoroQuality,
    onProgress?: RuntimeProgressCallback,
    signal?: AbortSignal
  ): Promise<void> {
    await this.runtime.ensureInstalled(onProgress, signal);

    if (!this.store.hasKey(KokoroLocalEngine.tokenizerKey())) {
      const tokBytes = await downloadBytes(
        KOKORO_TOKENIZER_URL,
        (p) => onProgress?.('Kokoro tokenizer', p.loaded, p.total),
        signal
      );
      await this.store.putBytes(KokoroLocalEngine.tokenizerKey(), tokBytes);
    }

    const variant = KOKORO_MODELS[quality];
    const modelKey = KokoroLocalEngine.modelKey(quality);
    if (!this.store.hasKey(modelKey)) {
      const modelBytes = await downloadBytes(
        variant.onnxUrl,
        (p) => onProgress?.(`Kokoro-82M ${variant.label}`, p.loaded, p.total || variant.sizeBytes),
        signal
      );
      await this.store.putBytes(modelKey, modelBytes);
    }
  }

  async installVoice(
    voiceId: string,
    onProgress?: RuntimeProgressCallback,
    signal?: AbortSignal
  ): Promise<void> {
    const info = KOKORO_VOICES.find((v) => v.id === voiceId);
    if (!info) throw new Error(`Unknown Kokoro voice "${voiceId}".`);
    const key = KokoroLocalEngine.voiceKey(voiceId);
    if (this.store.hasKey(key)) return;
    const bytes = await downloadBytes(
      info.url,
      (p) => onProgress?.(`Voice: ${info.name}`, p.loaded, p.total || info.sizeBytes),
      signal
    );
    await this.store.putBytes(key, bytes);
  }

  async installVoices(
    voiceIds: string[],
    quality: LocalKokoroQuality,
    onProgress?: RuntimeProgressCallback,
    signal?: AbortSignal
  ): Promise<void> {
    await this.installModel(quality, onProgress, signal);
    const missing = voiceIds.filter((id) => !this.isVoiceInstalled(id));
    for (let i = 0; i < missing.length; i++) {
      if (signal?.aborted) throw new Error('Installation cancelled.');
      const id = missing[i];
      const info = KOKORO_VOICES.find((v) => v.id === id);
      if (!info) continue;
      onProgress?.(`Installing voice ${i + 1}/${missing.length}: ${info.name}`, i, missing.length);
      await this.installVoice(id, undefined, signal);
      onProgress?.(`Installing voice ${i + 1}/${missing.length}: ${info.name}`, i + 1, missing.length);
    }
  }

  async removeModel(quality: LocalKokoroQuality): Promise<void> {
    if (this.sessionQuality === quality) {
      await this.releaseSession();
    }
    await this.store.deleteKey(KokoroLocalEngine.modelKey(quality));
  }

  async removeVoice(voiceId: string): Promise<void> {
    this.voiceCache.delete(voiceId);
    await this.store.deleteKey(KokoroLocalEngine.voiceKey(voiceId));
  }

  async removeAllVoices(): Promise<void> {
    this.voiceCache.clear();
    await this.store.deletePrefix('kokoro/voices/');
  }

  async synthesize(
    text: string,
    voiceId: string,
    preferredQuality: LocalKokoroQuality,
    speed: number,
    signal?: AbortSignal
  ): Promise<SpeechAudio> {
    if (signal?.aborted) throw new Error('Cancelled');

    const quality = this.getReadyQuality(preferredQuality);
    if (!quality) {
      throw new Error(
        'Kokoro-82M engine is not installed yet. Open Settings → GemCity → Speech → Manage & install voices.'
      );
    }

    const voiceInfo = KOKORO_VOICES.find((v) => v.id === voiceId) ?? this.getInstalledVoices()[0];
    if (!voiceInfo || !this.isVoiceInstalled(voiceInfo.id)) {
      throw new Error(
        `Kokoro voice "${voiceId}" is not installed. Install it in Settings → GemCity → Speech → Manage & install voices.`
      );
    }

    const [vocab, voiceStyleData] = await Promise.all([
      this.getVocab(),
      this.getVoiceEmbedding(voiceInfo.id),
    ]);
    if (signal?.aborted) throw new Error('Cancelled');

    const clampedSpeed = Math.max(0.25, Math.min(4.0, speed));
    const sessionId = `kokoro:${quality}`;
    const maxWorkers = this.runtime.getRecommendedExportConcurrency();

    // 1. Preferred path: run phonemization + ONNX inference in parallel across the Web Worker pool
    const workerRes = await this.runtime.withWorker<SpeechAudio>(
      maxWorkers,
      async (worker) => {
        const phonemes = await this.textToKokoroPhonemes(text, voiceInfo, (batch, lang) =>
          this.runtime.phonemizeBatch(batch, lang, worker)
        );
        if (signal?.aborted) throw new Error('Cancelled');

        const tokenIds = this.tokenizePhonemes(phonemes, vocab);
        if (tokenIds.length <= 2) {
          return { data: pcmToWav(new ArrayBuffer(9600), KOKORO_SAMPLE_RATE), mimeType: 'audio/wav' };
        }

        const styleIndex = Math.min(Math.max(tokenIds.length - 2, 0), 509);
        const styleOffset = styleIndex * KOKORO_STYLE_DIM;
        const styleSlice =
          styleOffset + KOKORO_STYLE_DIM <= voiceStyleData.length
            ? voiceStyleData.slice(styleOffset, styleOffset + KOKORO_STYLE_DIM)
            : voiceStyleData.slice(0, KOKORO_STYLE_DIM);

        await worker.ensureSession(sessionId, async () => {
          const modelBuf = await this.store.getBytes(KokoroLocalEngine.modelKey(quality));
          if (!modelBuf) {
            throw new Error(`Kokoro-82M (${quality}) model weights not found in local storage.`);
          }
          return modelBuf;
        });
        if (signal?.aborted) throw new Error('Cancelled');

        const waveform = await worker.runKokoro(sessionId, tokenIds, styleSlice, clampedSpeed);
        const pcm = float32ToInt16Pcm(waveform);
        return {
          data: pcmToWav(pcm, KOKORO_SAMPLE_RATE),
          mimeType: 'audio/wav',
        };
      },
      signal
    );

    if (workerRes.ok) {
      return workerRes.value;
    }

    // 2. Main-thread fallback (serialized via queue + explicit UI yields so Noteriv stays responsive)
    const job = this.queue.then(() => {
      if (signal?.aborted) throw new Error('Cancelled');
      return this.runSynthesizeMainThread(text, voiceInfo, quality, vocab, voiceStyleData, clampedSpeed, signal);
    });
    this.queue = job.catch(() => undefined);
    return job;
  }

  private async runSynthesizeMainThread(
    text: string,
    voiceInfo: KokoroVoiceInfo,
    quality: LocalKokoroQuality,
    vocab: Map<string, number>,
    voiceStyleData: Float32Array,
    clampedSpeed: number,
    signal?: AbortSignal
  ): Promise<SpeechAudio> {
    const phonemes = await this.textToKokoroPhonemes(text, voiceInfo, (batch, lang) =>
      this.runtime.phonemizeBatch(batch, lang)
    );
    if (signal?.aborted) throw new Error('Cancelled');

    const tokenIds = this.tokenizePhonemes(phonemes, vocab);
    if (tokenIds.length <= 2) {
      return { data: pcmToWav(new ArrayBuffer(9600), KOKORO_SAMPLE_RATE), mimeType: 'audio/wav' };
    }

    const styleIndex = Math.min(Math.max(tokenIds.length - 2, 0), 509);
    const styleOffset = styleIndex * KOKORO_STYLE_DIM;
    const styleSlice =
      styleOffset + KOKORO_STYLE_DIM <= voiceStyleData.length
        ? voiceStyleData.slice(styleOffset, styleOffset + KOKORO_STYLE_DIM)
        : voiceStyleData.slice(0, KOKORO_STYLE_DIM);

    await yieldToUi();
    const [ort, session] = await Promise.all([this.runtime.getOrt(), this.getSession(quality)]);
    if (signal?.aborted) throw new Error('Cancelled');

    const bigIds = BigInt64Array.from(tokenIds, (n) => BigInt(n));
    const feeds = {
      input_ids: new ort.Tensor('int64', bigIds, [1, bigIds.length]),
      style: new ort.Tensor('float32', styleSlice, [1, KOKORO_STYLE_DIM]),
      speed: new ort.Tensor('float32', new Float32Array([clampedSpeed]), [1]),
    };

    await yieldToUi();
    const outputs = await session.run(feeds);
    const waveformTensor = outputs.waveform ?? outputs.audio ?? Object.values(outputs)[0];
    if (!waveformTensor || !(waveformTensor.data instanceof Float32Array)) {
      throw new Error('Kokoro-82M returned unexpected audio output.');
    }

    const pcm = float32ToInt16Pcm(waveformTensor.data);
    await yieldToUi();
    return {
      data: pcmToWav(pcm, KOKORO_SAMPLE_RATE),
      mimeType: 'audio/wav',
    };
  }

  private async textToKokoroPhonemes(
    text: string,
    voice: KokoroVoiceInfo,
    runBatch: (texts: string[], lang: string) => Promise<Array<{ phonemes: string[] }>>
  ): Promise<string> {
    const normalized = normalizeKokoroText(text);
    if (!normalized) return '';

    const segments: Array<{ isPunct: boolean; text: string }> = [];
    let lastIndex = 0;
    for (const match of normalized.matchAll(PUNCT_PATTERN)) {
      const idx = match.index ?? 0;
      if (idx > lastIndex) {
        segments.push({ isPunct: false, text: normalized.slice(lastIndex, idx) });
      }
      if (match[0].length > 0) {
        segments.push({ isPunct: true, text: match[0] });
      }
      lastIndex = idx + match[0].length;
    }
    if (lastIndex < normalized.length) {
      segments.push({ isPunct: false, text: normalized.slice(lastIndex) });
    }

    // Batch ALL non-punctuation text segments into ONE single phonemizeBatch call
    const textIndices: number[] = [];
    const textBatch: string[] = [];
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (!seg.isPunct && seg.text.trim()) {
        textIndices.push(i);
        textBatch.push(seg.text);
      }
    }

    const batchResults = textBatch.length > 0 ? await runBatch(textBatch, voice.espeakLang) : [];

    const phonemizedBySeg = new Map<number, string>();
    for (let i = 0; i < textIndices.length; i++) {
      phonemizedBySeg.set(textIndices[i], batchResults[i]?.phonemes.join('') ?? '');
    }

    const parts: string[] = [];
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (seg.isPunct) {
        parts.push(seg.text);
      } else {
        const ph = phonemizedBySeg.get(i);
        if (ph) parts.push(ph);
      }
    }
    return postProcessKokoroIpa(parts.join(''), voice.langPrefix);
  }

  private tokenizePhonemes(phonemes: string, vocab: Map<string, number>): number[] {
    const ids: number[] = [0];
    for (const ch of phonemes) {
      const id = vocab.get(ch);
      if (id !== undefined) {
        ids.push(id);
        if (ids.length >= KOKORO_MAX_TOKENS - 1) break;
      }
    }
    ids.push(0);
    return ids;
  }

  private async getSession(quality: LocalKokoroQuality): Promise<OrtSession> {
    if (this.session && this.sessionQuality === quality) return this.session;
    await this.releaseSession();

    const modelBuf = await this.store.getBytes(KokoroLocalEngine.modelKey(quality));
    if (!modelBuf) {
      throw new Error(`Kokoro-82M (${quality}) model weights not found in local storage.`);
    }

    const ort = await this.runtime.getOrt();
    this.session = await ort.InferenceSession.create(new Uint8Array(modelBuf), {
      executionProviders: ['wasm'],
    });
    this.sessionQuality = quality;
    return this.session;
  }

  private async getVocab(): Promise<Map<string, number>> {
    if (this.vocab) return this.vocab;
    const raw = await this.store.getBytes(KokoroLocalEngine.tokenizerKey());
    if (!raw) throw new Error('Kokoro tokenizer.json not found in local storage.');
    const parsed: unknown = JSON.parse(new TextDecoder().decode(raw));
    const map = new Map<string, number>();
    if (isRecord(parsed) && isRecord(parsed.model) && isRecord(parsed.model.vocab)) {
      for (const [token, id] of Object.entries(parsed.model.vocab)) {
        if (typeof id === 'number') map.set(token, id);
      }
    }
    if (map.size === 0) {
      throw new Error('Kokoro tokenizer vocabulary is empty.');
    }
    this.vocab = map;
    return map;
  }

  private async getVoiceEmbedding(voiceId: string): Promise<Float32Array> {
    const cached = this.voiceCache.get(voiceId);
    if (cached) return cached;
    const raw = await this.store.getBytes(KokoroLocalEngine.voiceKey(voiceId));
    if (!raw) throw new Error(`Kokoro voice "${voiceId}" embedding not found in local storage.`);
    const floats = new Float32Array(raw);
    this.voiceCache.set(voiceId, floats);
    return floats;
  }

  private async releaseSession(): Promise<void> {
    if (this.sessionQuality) {
      await this.runtime.releaseWorkerSession(`kokoro:${this.sessionQuality}`);
    }
    if (this.session?.release) {
      await this.session.release().catch(() => undefined);
    }
    this.session = null;
    this.sessionQuality = null;
  }

  async dispose(): Promise<void> {
    await this.releaseSession();
    this.vocab = null;
    this.voiceCache.clear();
  }
}
