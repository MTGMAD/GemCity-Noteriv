import { isRecord } from '../../../core';
import { pcmToWav } from '../audio-format';
import type { SpeechAudio, SpeechVoice } from '../types';
import {
  DEFAULT_PIPER_VOICES,
  fetchFullPiperCatalog,
  formatPiperVoiceLabel,
  parsePiperVoicesJson,
  type PiperVoiceInfo,
} from './catalog';
import {
  yieldToUi,
  type LocalWasmRuntime,
  type OrtSession,
  type OrtTensor,
  type RuntimeProgressCallback,
} from './runtime';
import { downloadBytes, type LocalTtsStore } from './storage';

const PIPER_CATALOG_CACHE_KEY = 'piper/catalog.json';

interface PiperModelConfig {
  audio: { sample_rate: number };
  espeak: { voice: string };
  inference: {
    noise_scale: number;
    length_scale: number;
    noise_w: number;
  };
  phoneme_id_map?: Record<string, number[]>;
  speaker_id_map?: Record<string, number>;
  num_speakers?: number;
}

function parsePiperConfig(raw: unknown): PiperModelConfig {
  const obj = isRecord(raw) ? raw : {};
  const audioObj = isRecord(obj.audio) ? obj.audio : {};
  const espeakObj = isRecord(obj.espeak) ? obj.espeak : {};
  const infObj = isRecord(obj.inference) ? obj.inference : {};

  let phonemeIdMap: Record<string, number[]> | undefined;
  if (isRecord(obj.phoneme_id_map)) {
    phonemeIdMap = {};
    for (const [k, v] of Object.entries(obj.phoneme_id_map)) {
      if (Array.isArray(v)) {
        const nums = v.filter((n): n is number => typeof n === 'number');
        if (nums.length > 0) phonemeIdMap[k] = nums;
      }
    }
  }

  let speakerIdMap: Record<string, number> | undefined;
  if (isRecord(obj.speaker_id_map)) {
    speakerIdMap = {};
    for (const [k, v] of Object.entries(obj.speaker_id_map)) {
      if (typeof v === 'number') speakerIdMap[k] = v;
    }
  }

  return {
    audio: {
      sample_rate: typeof audioObj.sample_rate === 'number' && audioObj.sample_rate > 0 ? audioObj.sample_rate : 22_050,
    },
    espeak: {
      voice: typeof espeakObj.voice === 'string' && espeakObj.voice ? espeakObj.voice : 'en-us',
    },
    inference: {
      noise_scale: typeof infObj.noise_scale === 'number' ? infObj.noise_scale : 0.667,
      length_scale: typeof infObj.length_scale === 'number' ? infObj.length_scale : 1.0,
      noise_w: typeof infObj.noise_w === 'number' ? infObj.noise_w : 0.8,
    },
    phoneme_id_map: phonemeIdMap,
    speaker_id_map: speakerIdMap,
    num_speakers: typeof obj.num_speakers === 'number' ? obj.num_speakers : 1,
  };
}

function mapPhonemesToPiperIds(
  phonemes: string[],
  fallbackIds: number[],
  idMap?: Record<string, number[]>
): number[] {
  if (!idMap || Object.keys(idMap).length === 0) {
    return fallbackIds;
  }
  const bos = idMap['^'] ?? [1];
  const eos = idMap['$'] ?? [2];
  const pad = idMap['_'] ?? [0];

  const ids: number[] = [...bos];
  for (const ph of phonemes) {
    const mapped = idMap[ph];
    if (!mapped) continue;
    ids.push(...mapped, ...pad);
  }
  ids.push(...eos);
  return ids;
}

function float32ToInt16Pcm(samples: Float32Array): ArrayBuffer {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  return out.buffer;
}

export function splitPiperVoiceSpec(voiceSpec: string): { key: string; speaker?: string } {
  const idx = voiceSpec.indexOf('::');
  if (idx < 0) return { key: voiceSpec.trim() };
  return {
    key: voiceSpec.slice(0, idx).trim(),
    speaker: voiceSpec.slice(idx + 2).trim() || undefined,
  };
}

/**
 * In-app Piper VITS neural TTS engine running 100% locally via ONNX Runtime Web WASM.
 * Supports all 124+ voices from `rhasspy/piper-voices` across 35+ languages, including multi-speaker models.
 */
export class PiperLocalEngine {
  private catalog: PiperVoiceInfo[] = [...DEFAULT_PIPER_VOICES];
  private session: OrtSession | null = null;
  private sessionVoiceKey: string | null = null;
  private readonly configCache = new Map<string, PiperModelConfig>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly store: LocalTtsStore,
    private readonly runtime: LocalWasmRuntime
  ) {}

  static onnxKey(voiceKey: string): string {
    return `piper/voices/${voiceKey}.onnx`;
  }

  static configKey(voiceKey: string): string {
    return `piper/voices/${voiceKey}.onnx.json`;
  }

  /** Load cached live HuggingFace catalog and installed voice configs (for speaker lists). */
  async hydrate(): Promise<void> {
    const cachedCatalog = await this.store.getBytes(PIPER_CATALOG_CACHE_KEY);
    if (cachedCatalog) {
      try {
        const parsed: unknown = JSON.parse(new TextDecoder().decode(cachedCatalog));
        const list = parsePiperVoicesJson(parsed);
        if (list.length > 0) this.catalog = list;
      } catch {
        // Keep built-in fallback catalog
      }
    }

    // Hydrate configs of already-installed voices so multi-speaker lists are immediately available
    const installedKeys = this.getInstalledVoiceKeys();
    for (const key of installedKeys) {
      await this.loadConfig(key).catch(() => undefined);
    }
  }

  getCatalog(): ReadonlyArray<PiperVoiceInfo> {
    return this.catalog;
  }

  async refreshCatalog(signal?: AbortSignal): Promise<PiperVoiceInfo[]> {
    const res = await fetch(
      'https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/voices.json',
      { signal }
    );
    if (!res.ok) {
      // Fall back cleanly via catalog helper error formatting
      return fetchFullPiperCatalog(signal);
    }
    const text = await res.text();
    const parsed: unknown = JSON.parse(text);
    const list = parsePiperVoicesJson(parsed);
    if (list.length === 0) {
      throw new Error('Piper voice catalog response was empty.');
    }
    this.catalog = list;
    await this.store.putBytes(PIPER_CATALOG_CACHE_KEY, new TextEncoder().encode(text).buffer);
    return list;
  }

  isVoiceInstalled(voiceKey: string): boolean {
    return (
      this.runtime.isInstalled() &&
      this.store.hasKey(PiperLocalEngine.onnxKey(voiceKey)) &&
      this.store.hasKey(PiperLocalEngine.configKey(voiceKey))
    );
  }

  getInstalledVoiceKeys(): string[] {
    const keys: string[] = [];
    const prefix = 'piper/voices/';
    for (const k of this.store.listKeys(prefix)) {
      if (k.endsWith('.onnx')) {
        const voiceKey = k.slice(prefix.length, -'.onnx'.length);
        if (this.store.hasKey(PiperLocalEngine.configKey(voiceKey))) {
          keys.push(voiceKey);
        }
      }
    }
    return keys.sort();
  }

  /** Return all installed voices (expanding multi-speaker models so every speaker is selectable). */
  getInstalledSpeechVoices(): SpeechVoice[] {
    const installedKeys = this.getInstalledVoiceKeys();
    const out: SpeechVoice[] = [];
    for (const key of installedKeys) {
      const info = this.catalog.find((v) => v.key === key);
      const cfg = this.configCache.get(key);
      const speakers = cfg?.speaker_id_map ? Object.keys(cfg.speaker_id_map) : info?.speakerNames ?? [];

      if (speakers.length > 1) {
        for (const spk of speakers) {
          out.push({
            id: `${key}::${spk}`,
            label: info ? formatPiperVoiceLabel(info, spk) : `${key} · ${spk}`,
          });
        }
      } else {
        out.push({
          id: key,
          label: info ? formatPiperVoiceLabel(info) : key,
        });
      }
    }
    return out;
  }

  getInstalledBytes(): number {
    return this.store.getTotalBytes('piper/');
  }

  async installVoice(
    voice: PiperVoiceInfo,
    onProgress?: RuntimeProgressCallback,
    signal?: AbortSignal
  ): Promise<void> {
    await this.runtime.ensureInstalled(onProgress, signal);

    const cfgKey = PiperLocalEngine.configKey(voice.key);
    if (!this.store.hasKey(cfgKey)) {
      const cfgBytes = await downloadBytes(
        voice.configUrl,
        (p) => onProgress?.(`${voice.name} config`, p.loaded, p.total),
        signal
      );
      await this.store.putBytes(cfgKey, cfgBytes);
    }

    const modelKey = PiperLocalEngine.onnxKey(voice.key);
    if (!this.store.hasKey(modelKey)) {
      const modelBytes = await downloadBytes(
        voice.onnxUrl,
        (p) => onProgress?.(`Piper: ${voice.name} (${voice.quality})`, p.loaded, p.total || voice.sizeBytes),
        signal
      );
      await this.store.putBytes(modelKey, modelBytes);
    }

    await this.loadConfig(voice.key).catch(() => undefined);
  }

  async removeVoice(voiceKey: string): Promise<void> {
    if (this.sessionVoiceKey === voiceKey) {
      await this.releaseSession();
    }
    this.configCache.delete(voiceKey);
    await this.store.deleteKey(PiperLocalEngine.onnxKey(voiceKey));
    await this.store.deleteKey(PiperLocalEngine.configKey(voiceKey));
  }

  async synthesize(
    text: string,
    voiceSpec: string,
    speed: number,
    signal?: AbortSignal
  ): Promise<SpeechAudio> {
    if (signal?.aborted) throw new Error('Cancelled');

    const parsed = splitPiperVoiceSpec(voiceSpec);
    const voiceKey = this.isVoiceInstalled(parsed.key)
      ? parsed.key
      : this.getInstalledVoiceKeys()[0];
    if (!voiceKey) {
      throw new Error(
        'No Piper voice is installed yet. Open Settings → GemCity → Speech → Manage & install voices.'
      );
    }

    const config = await this.loadConfig(voiceKey);
    if (signal?.aborted) throw new Error('Cancelled');

    const clampedSpeed = Math.max(0.25, Math.min(4.0, speed));
    const effectiveLengthScale = config.inference.length_scale / clampedSpeed;

    const hasSpeakers =
      (config.num_speakers ?? 1) > 1 ||
      (config.speaker_id_map && Object.keys(config.speaker_id_map).length > 0);
    const speakerId = hasSpeakers
      ? parsed.speaker && config.speaker_id_map && parsed.speaker in config.speaker_id_map
        ? config.speaker_id_map[parsed.speaker]
        : 0
      : null;

    const sessionId = `piper:${voiceKey}`;
    const maxWorkers = this.runtime.getRecommendedExportConcurrency();

    // 1. Preferred path: run phonemization + ONNX inference in parallel across the Web Worker pool
    const workerRes = await this.runtime.withWorker<SpeechAudio>(
      maxWorkers,
      async (worker) => {
        const batch = await this.runtime.phonemizeBatch([text], config.espeak.voice, worker);
        if (signal?.aborted) throw new Error('Cancelled');
        const phonemized = batch[0] ?? { phonemes: [], phonemeIds: [] };

        const ids = mapPhonemesToPiperIds(
          phonemized.phonemes,
          phonemized.phonemeIds,
          config.phoneme_id_map
        );
        if (ids.length <= 2) {
          return {
            data: pcmToWav(new ArrayBuffer(9600), config.audio.sample_rate),
            mimeType: 'audio/wav',
          };
        }

        await worker.ensureSession(sessionId, async () => {
          const modelBuf = await this.store.getBytes(PiperLocalEngine.onnxKey(voiceKey));
          if (!modelBuf) throw new Error(`Piper voice "${voiceKey}" model not found in local storage.`);
          return modelBuf;
        });
        if (signal?.aborted) throw new Error('Cancelled');

        const waveform = await worker.runPiper(
          sessionId,
          ids,
          config.inference.noise_scale,
          effectiveLengthScale,
          config.inference.noise_w,
          speakerId
        );
        const pcm = float32ToInt16Pcm(waveform);
        return {
          data: pcmToWav(pcm, config.audio.sample_rate),
          mimeType: 'audio/wav',
        };
      },
      signal
    );

    if (workerRes.ok) {
      return workerRes.value;
    }

    // 2. Main-thread fallback (serialized via queue + explicit UI yields)
    const job = this.queue.then(() => {
      if (signal?.aborted) throw new Error('Cancelled');
      return this.runSynthesizeMainThread(
        text,
        voiceKey,
        config,
        effectiveLengthScale,
        speakerId,
        signal
      );
    });
    this.queue = job.catch(() => undefined);
    return job;
  }

  private async runSynthesizeMainThread(
    text: string,
    voiceKey: string,
    config: PiperModelConfig,
    effectiveLengthScale: number,
    speakerId: number | null,
    signal?: AbortSignal
  ): Promise<SpeechAudio> {
    const phonemized = await this.runtime.phonemize(text, config.espeak.voice);
    if (signal?.aborted) throw new Error('Cancelled');

    const ids = mapPhonemesToPiperIds(
      phonemized.phonemes,
      phonemized.phonemeIds,
      config.phoneme_id_map
    );
    if (ids.length <= 2) {
      return {
        data: pcmToWav(new ArrayBuffer(9600), config.audio.sample_rate),
        mimeType: 'audio/wav',
      };
    }

    await yieldToUi();
    const [ort, session] = await Promise.all([this.runtime.getOrt(), this.getSession(voiceKey)]);
    if (signal?.aborted) throw new Error('Cancelled');

    const feeds: Record<string, OrtTensor> = {
      input: new ort.Tensor('int64', BigInt64Array.from(ids, (n) => BigInt(n)), [1, ids.length]),
      input_lengths: new ort.Tensor('int64', BigInt64Array.from([BigInt(ids.length)]), [1]),
      scales: new ort.Tensor(
        'float32',
        new Float32Array([config.inference.noise_scale, effectiveLengthScale, config.inference.noise_w]),
        [3]
      ),
    };
    if (speakerId !== null) {
      feeds.sid = new ort.Tensor('int64', BigInt64Array.from([BigInt(speakerId)]), [1]);
    }

    await yieldToUi();
    const outputs = await session.run(feeds);
    const audioTensor = outputs.output ?? outputs.audio ?? Object.values(outputs)[0];
    if (!audioTensor || !(audioTensor.data instanceof Float32Array)) {
      throw new Error('Piper TTS returned unexpected audio output.');
    }

    const pcm = float32ToInt16Pcm(audioTensor.data);
    await yieldToUi();
    return {
      data: pcmToWav(pcm, config.audio.sample_rate),
      mimeType: 'audio/wav',
    };
  }

  private async loadConfig(voiceKey: string): Promise<PiperModelConfig> {
    const cached = this.configCache.get(voiceKey);
    if (cached) return cached;
    const raw = await this.store.getBytes(PiperLocalEngine.configKey(voiceKey));
    if (!raw) throw new Error(`Piper config for "${voiceKey}" not found in local storage.`);
    const parsed: unknown = JSON.parse(new TextDecoder().decode(raw));
    const cfg = parsePiperConfig(parsed);
    this.configCache.set(voiceKey, cfg);
    return cfg;
  }

  private async getSession(voiceKey: string): Promise<OrtSession> {
    if (this.session && this.sessionVoiceKey === voiceKey) return this.session;
    await this.releaseSession();

    const modelBuf = await this.store.getBytes(PiperLocalEngine.onnxKey(voiceKey));
    if (!modelBuf) throw new Error(`Piper voice "${voiceKey}" model not found in local storage.`);

    const ort = await this.runtime.getOrt();
    this.session = await ort.InferenceSession.create(new Uint8Array(modelBuf), {
      executionProviders: ['wasm'],
    });
    this.sessionVoiceKey = voiceKey;
    return this.session;
  }

  private async releaseSession(): Promise<void> {
    if (this.sessionVoiceKey) {
      await this.runtime.releaseWorkerSession(`piper:${this.sessionVoiceKey}`);
    }
    if (this.session?.release) {
      await this.session.release().catch(() => undefined);
    }
    this.session = null;
    this.sessionVoiceKey = null;
  }

  async dispose(): Promise<void> {
    await this.releaseSession();
    this.configCache.clear();
  }
}
