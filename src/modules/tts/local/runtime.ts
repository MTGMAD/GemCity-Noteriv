import { isRecord } from '../../../core';
import { downloadBytes, type LocalTtsStore } from './storage';
import { LocalTtsWorkerHost, type WorkerRuntimeAssets } from './worker-host';

const ORT_VERSION = '1.20.1';
const ORT_CDN = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist`;
const PIPER_WASM_CDN = 'https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build';

/** Yield a frame to Noteriv's UI event loop so main-thread fallback never freezes the window. */
export function yieldToUi(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
      window.setTimeout(resolve, 16);
    } else {
      setTimeout(resolve, 0);
    }
  });
}

export interface RuntimeAsset {
  key: string;
  url: string;
  label: string;
}

export const RUNTIME_ASSETS: ReadonlyArray<RuntimeAsset> = [
  {
    key: 'runtime/ort/ort.wasm.min.js',
    url: `${ORT_CDN}/ort.wasm.min.js`,
    label: 'ONNX Runtime JS',
  },
  {
    key: 'runtime/ort/ort-wasm-simd-threaded.mjs',
    url: `${ORT_CDN}/ort-wasm-simd-threaded.mjs`,
    label: 'ONNX Runtime WASM loader',
  },
  {
    key: 'runtime/ort/ort-wasm-simd-threaded.wasm',
    url: `${ORT_CDN}/ort-wasm-simd-threaded.wasm`,
    label: 'ONNX Runtime WebAssembly',
  },
  {
    key: 'runtime/phonemizer/piper_phonemize.js',
    url: `${PIPER_WASM_CDN}/piper_phonemize.js`,
    label: 'eSpeak-NG Phonemizer JS',
  },
  {
    key: 'runtime/phonemizer/piper_phonemize.wasm',
    url: `${PIPER_WASM_CDN}/piper_phonemize.wasm`,
    label: 'eSpeak-NG Phonemizer WASM',
  },
  {
    key: 'runtime/phonemizer/piper_phonemize.data',
    url: `${PIPER_WASM_CDN}/piper_phonemize.data`,
    label: 'eSpeak-NG Language Data',
  },
];

export interface OrtTensor {
  readonly data: Float32Array | BigInt64Array | Int32Array | Uint8Array;
  readonly dims: readonly number[];
  readonly type: string;
}

export interface OrtSession {
  run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>>;
  release?: () => Promise<void>;
}

export interface OrtNamespace {
  env: {
    wasm: {
      numThreads?: number;
      proxy?: boolean;
      wasmPaths?: string | { mjs?: string; wasm?: string };
      wasmBinary?: ArrayBuffer;
    };
  };
  Tensor: new (
    type: 'float32' | 'int64' | 'int32',
    data: Float32Array | BigInt64Array | Int32Array | number[],
    dims?: readonly number[]
  ) => OrtTensor;
  InferenceSession: {
    create(
      buffer: ArrayBuffer | Uint8Array,
      options?: { executionProviders?: string[]; graphOptimizationLevel?: string }
    ): Promise<OrtSession>;
  };
}

interface PiperPhonemizeInstance {
  callMain(args: string[]): void;
}

type PiperPhonemizeFactory = (options: {
  print: (line: string) => void;
  printErr: (line: string) => void;
  wasmBinary: Uint8Array;
  getPreloadedPackage: () => ArrayBuffer;
  locateFile: (path: string) => string;
}) => Promise<PiperPhonemizeInstance>;

export interface PhonemizeResult {
  phonemes: string[];
  phonemeIds: number[];
}

export interface RuntimeProgressCallback {
  (stageLabel: string, loaded: number, total: number): void;
}

interface WorkerPoolSlot {
  host: LocalTtsWorkerHost;
  busy: boolean;
}

/**
 * Manages the shared offline ONNX Runtime Web + eSpeak-NG WASM phonemizer.
 * Runs a parallel pool of dedicated Web Workers (up to 4 CPU cores) during multi-chunk exports
 * for a 3-4x speedup with zero UI lag, then trims extra workers back to 1 when finished.
 * Transparently falls back to main-thread execution with UI yields if Workers are unsupported.
 */
export class LocalWasmRuntime {
  private ortPromise: Promise<OrtNamespace> | null = null;
  private phonemizerFactory: PiperPhonemizeFactory | null = null;
  private phonemizerWasm: ArrayBuffer | null = null;
  private phonemizerData: ArrayBuffer | null = null;
  private mainPhonemizerInst: PiperPhonemizeInstance | null = null;
  private mainPhonPrint: ((line: string) => void) | null = null;
  private mainPhonErr: ((line: string) => void) | null = null;
  private readonly blobUrls: string[] = [];

  private workersDisabled = false;
  private cachedWorkerAssetsPromise: Promise<WorkerRuntimeAssets> | null = null;
  private readonly pool: WorkerPoolSlot[] = [];
  private readonly waiters: Array<(slot: WorkerPoolSlot | null) => void> = [];

  constructor(private readonly store: LocalTtsStore) {}

  isInstalled(): boolean {
    return RUNTIME_ASSETS.every((asset) => this.store.hasKey(asset.key));
  }

  /** Recommended parallel worker count for multi-chunk local WASM exports on this CPU. */
  getRecommendedExportConcurrency(): number {
    if (this.workersDisabled || !LocalTtsWorkerHost.isEnvironmentSupported()) {
      return 1;
    }
    const cores =
      typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number'
        ? navigator.hardwareConcurrency
        : 4;
    // If crossOriginIsolated, ORT itself threads inside 1 worker; otherwise pool up to 4 workers across cores.
    const isolated = typeof globalThis !== 'undefined' && Boolean((globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated);
    if (isolated && typeof SharedArrayBuffer !== 'undefined') {
      return 1;
    }
    return Math.max(2, Math.min(4, Math.floor(cores / 2)));
  }

  /** Download any missing shared runtime assets into IndexedDB. */
  async ensureInstalled(
    onProgress?: RuntimeProgressCallback,
    signal?: AbortSignal
  ): Promise<void> {
    for (const asset of RUNTIME_ASSETS) {
      if (this.store.hasKey(asset.key)) continue;
      const bytes = await downloadBytes(
        asset.url,
        (p) => onProgress?.(asset.label, p.loaded, p.total),
        signal
      );
      await this.store.putBytes(asset.key, bytes);
    }
  }

  /**
   * Run a task exclusively on an initialized Web Worker from the pool (spawning up to `maxWorkers`
   * parallel workers across CPU cores), or return `null` if Workers are unavailable.
   */
  async withWorker<T>(
    maxWorkers: number,
    fn: (worker: LocalTtsWorkerHost) => Promise<T>,
    signal?: AbortSignal
  ): Promise<{ ok: true; value: T } | { ok: false }> {
    if (this.workersDisabled || !LocalTtsWorkerHost.isEnvironmentSupported()) {
      return { ok: false };
    }
    const slot = await this.acquireSlot(Math.max(1, maxWorkers), signal);
    if (!slot) return { ok: false };

    try {
      const ready = await slot.host.ensureInitialized(() => this.loadAllAssetsForWorker());
      if (!ready) {
        this.disableAllWorkers('Worker initialization failed.');
        return { ok: false };
      }
      if (signal?.aborted) throw new Error('Cancelled');
      const value = await fn(slot.host);
      return { ok: true, value };
    } catch (err: unknown) {
      if (signal?.aborted) {
        // Terminate busy worker immediately on Cancel so CPU stops right away!
        this.dropSlot(slot);
        throw new Error('Cancelled');
      }
      this.disableAllWorkers(err instanceof Error ? err.message : String(err));
      return { ok: false };
    } finally {
      this.releaseSlot(slot);
    }
  }

  /** Terminate extra export pool workers after export finishes (keeps 1 warm worker for playback). */
  trimWorkerPool(keepCount = 1): void {
    const keep = Math.max(0, keepCount);
    for (let i = this.pool.length - 1; i >= keep; i--) {
      const slot = this.pool[i];
      if (!slot.busy) {
        slot.host.dispose();
        this.pool.splice(i, 1);
      }
    }
  }

  /** Terminate ALL workers immediately (e.g. when user clicks Cancel during a heavy CPU export). */
  abortAllWorkers(): void {
    for (const slot of this.pool) {
      slot.host.dispose();
    }
    this.pool.length = 0;
    while (this.waiters.length > 0) {
      this.waiters.shift()?.(null);
    }
  }

  async releaseWorkerSession(sessionId?: string): Promise<void> {
    await Promise.all(this.pool.map((slot) => slot.host.releaseSession(sessionId)));
  }

  private async acquireSlot(maxWorkers: number, signal?: AbortSignal): Promise<WorkerPoolSlot | null> {
    if (this.workersDisabled || signal?.aborted) return null;

    const idle = this.pool.find((s) => !s.busy && s.host.isAvailable());
    if (idle) {
      idle.busy = true;
      return idle;
    }

    if (this.pool.length < maxWorkers) {
      const slot: WorkerPoolSlot = { host: new LocalTtsWorkerHost(), busy: true };
      this.pool.push(slot);
      return slot;
    }

    return new Promise<WorkerPoolSlot | null>((resolve) => {
      const onAbort = () => {
        const idx = this.waiters.indexOf(cb);
        if (idx >= 0) this.waiters.splice(idx, 1);
        resolve(null);
      };
      const cb = (slot: WorkerPoolSlot | null) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(slot);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(cb);
    });
  }

  private releaseSlot(slot: WorkerPoolSlot): void {
    if (!this.pool.includes(slot)) return;
    if (this.workersDisabled || !slot.host.isAvailable()) {
      this.dropSlot(slot);
      return;
    }
    const next = this.waiters.shift();
    if (next) {
      next(slot);
    } else {
      slot.busy = false;
    }
  }

  private dropSlot(slot: WorkerPoolSlot): void {
    slot.host.dispose();
    const idx = this.pool.indexOf(slot);
    if (idx >= 0) this.pool.splice(idx, 1);
  }

  private disableAllWorkers(reason: string): void {
    this.workersDisabled = true;
    for (const slot of this.pool) {
      slot.host.markDisabled(reason);
    }
    this.pool.length = 0;
    while (this.waiters.length > 0) {
      this.waiters.shift()?.(null);
    }
  }

  private loadAllAssetsForWorker(): Promise<WorkerRuntimeAssets> {
    if (this.cachedWorkerAssetsPromise) return this.cachedWorkerAssetsPromise;
    this.cachedWorkerAssetsPromise = (async () => {
      const [ortJsBuf, ortMjsBuf, ortWasm, phonJsBuf, phonWasm, phonData] = await Promise.all([
        this.store.getBytes('runtime/ort/ort.wasm.min.js'),
        this.store.getBytes('runtime/ort/ort-wasm-simd-threaded.mjs'),
        this.store.getBytes('runtime/ort/ort-wasm-simd-threaded.wasm'),
        this.store.getBytes('runtime/phonemizer/piper_phonemize.js'),
        this.store.getBytes('runtime/phonemizer/piper_phonemize.wasm'),
        this.store.getBytes('runtime/phonemizer/piper_phonemize.data'),
      ]);

      if (!ortJsBuf || !ortMjsBuf || !ortWasm || !phonJsBuf || !phonWasm || !phonData) {
        throw new Error(
          'Local ONNX runtime is not installed yet. Open Settings → GemCity → Speech → Manage & install voices.'
        );
      }

      const decoder = new TextDecoder();
      return {
        ortJs: decoder.decode(ortJsBuf),
        ortMjs: decoder.decode(ortMjsBuf),
        ortWasm,
        phonemizerJs: decoder.decode(phonJsBuf),
        phonemizerWasm: phonWasm,
        phonemizerData: phonData,
      };
    })().catch((err: unknown) => {
      this.cachedWorkerAssetsPromise = null;
      throw err;
    });
    return this.cachedWorkerAssetsPromise;
  }

  /** Load ONNX Runtime Web on the main thread (fallback when Web Worker is unavailable). */
  async getOrt(): Promise<OrtNamespace> {
    if (this.ortPromise) return this.ortPromise;
    this.ortPromise = this.loadOrt().catch((err: unknown) => {
      this.ortPromise = null;
      throw err;
    });
    return this.ortPromise;
  }

  private async loadOrt(): Promise<OrtNamespace> {
    const [jsBuf, mjsBuf, wasmBuf] = await Promise.all([
      this.store.getBytes('runtime/ort/ort.wasm.min.js'),
      this.store.getBytes('runtime/ort/ort-wasm-simd-threaded.mjs'),
      this.store.getBytes('runtime/ort/ort-wasm-simd-threaded.wasm'),
    ]);

    if (!jsBuf || !mjsBuf || !wasmBuf) {
      throw new Error(
        'Local ONNX runtime is not installed yet. Open Settings → GemCity → Speech → Manage & install voices.'
      );
    }

    const decoder = new TextDecoder();
    const ortJs = decoder.decode(jsBuf);
    const wasmUrl = URL.createObjectURL(new Blob([wasmBuf], { type: 'application/wasm' }));
    const rawMjs = decoder.decode(mjsBuf);
    const patchedMjs = rawMjs.replace(
      /\(new URL\(["']ort-wasm-simd-threaded\.wasm["'],\s*import\.meta\.url\)\)\.href/g,
      JSON.stringify(wasmUrl)
    );
    const mjsUrl = URL.createObjectURL(new Blob([patchedMjs], { type: 'text/javascript' }));
    this.blobUrls.push(mjsUrl, wasmUrl);

    const loadFn = new Function(`${ortJs}\nreturn typeof ort !== 'undefined' ? ort : null;`) as () => unknown;
    const ortCandidate = loadFn();
    const infSession = isRecord(ortCandidate) ? ortCandidate.InferenceSession : null;
    const hasCreate =
      (typeof infSession === 'function' || isRecord(infSession)) &&
      typeof (infSession as { create?: unknown }).create === 'function';
    if (!isRecord(ortCandidate) || !isRecord(ortCandidate.env) || !hasCreate) {
      throw new Error('Could not initialize local ONNX Runtime Web.');
    }

    const ort = ortCandidate as unknown as OrtNamespace;
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
    ort.env.wasm.wasmPaths = { mjs: mjsUrl, wasm: wasmUrl };
    return ort;
  }

  /** Convert a single text string into eSpeak-NG IPA phonemes and Piper phoneme IDs offline. */
  async phonemize(text: string, espeakLang: string): Promise<PhonemizeResult> {
    const batch = await this.phonemizeBatch([text], espeakLang);
    return batch[0] ?? { phonemes: [], phonemeIds: [] };
  }

  /**
   * Convert an array of text segments in ONE single eSpeak-NG WASM invocation.
   * Reuses a persistent WASM instance on the main thread when used as fallback.
   */
  async phonemizeBatch(
    texts: string[],
    espeakLang: string,
    workerOverride?: LocalTtsWorkerHost
  ): Promise<PhonemizeResult[]> {
    if (texts.length === 0) return [];
    const candidates = buildEspeakLangFallbacks(espeakLang);

    if (workerOverride) {
      return workerOverride.phonemizeBatch(texts, candidates);
    }

    const fromWorker = await this.withWorker(1, (worker) => worker.phonemizeBatch(texts, candidates));
    if (fromWorker.ok) {
      return fromWorker.value;
    }

    return this.phonemizeBatchMainThread(texts, candidates);
  }

  async phonemizeBatchMainThread(texts: string[], langs: string[]): Promise<PhonemizeResult[]> {
    if (texts.length === 0) return [];
    await this.ensurePhonemizerLoaded();

    let lastErr: unknown = null;
    for (const lang of langs) {
      try {
        await yieldToUi();
        const results = await this.runPhonemizerBatchOnce(texts, lang);
        if (results.length === texts.length) {
          return results;
        }
        const perItem: PhonemizeResult[] = [];
        for (const item of texts) {
          if (!item.trim()) {
            perItem.push({ phonemes: [], phonemeIds: [] });
          } else {
            await yieldToUi();
            const single = await this.runPhonemizerBatchOnce([item], lang);
            perItem.push(single[0] ?? { phonemes: [], phonemeIds: [] });
          }
        }
        return perItem;
      } catch (error: unknown) {
        lastErr = error;
      }
    }

    throw lastErr instanceof Error
      ? lastErr
      : new Error(`Phonemization failed for language "${langs[0] ?? 'en-us'}".`);
  }

  private async ensurePhonemizerLoaded(): Promise<void> {
    if (this.phonemizerFactory && this.phonemizerWasm && this.phonemizerData) return;

    const [jsBuf, wasmBuf, dataBuf] = await Promise.all([
      this.store.getBytes('runtime/phonemizer/piper_phonemize.js'),
      this.store.getBytes('runtime/phonemizer/piper_phonemize.wasm'),
      this.store.getBytes('runtime/phonemizer/piper_phonemize.data'),
    ]);

    if (!jsBuf || !wasmBuf || !dataBuf) {
      throw new Error(
        'Local phonemizer runtime is not installed yet. Open Settings → GemCity → Speech → Manage & install voices.'
      );
    }

    const jsText = new TextDecoder().decode(jsBuf);
    const factoryLoader = new Function(
      `${jsText}\nreturn typeof createPiperPhonemize === 'function' ? createPiperPhonemize : null;`
    ) as () => unknown;
    const candidate = factoryLoader();
    if (typeof candidate !== 'function') {
      throw new Error('Could not initialize local eSpeak-NG phonemizer.');
    }

    this.phonemizerFactory = candidate as PiperPhonemizeFactory;
    this.phonemizerWasm = wasmBuf;
    this.phonemizerData = dataBuf;
  }

  private async getMainPhonemizerInstance(): Promise<PiperPhonemizeInstance> {
    if (this.mainPhonemizerInst) return this.mainPhonemizerInst;
    const factory = this.phonemizerFactory;
    const wasmBuf = this.phonemizerWasm;
    const dataBuf = this.phonemizerData;
    if (!factory || !wasmBuf || !dataBuf) {
      throw new Error('Local phonemizer WASM is not installed.');
    }
    this.mainPhonemizerInst = await factory({
      print: (line: string) => {
        this.mainPhonPrint?.(line);
      },
      printErr: (line: string) => {
        this.mainPhonErr?.(line);
      },
      wasmBinary: new Uint8Array(wasmBuf.slice(0)),
      getPreloadedPackage: () => dataBuf.slice(0),
      locateFile: (file: string) => file,
    });
    return this.mainPhonemizerInst;
  }

  private async runPhonemizerBatchOnce(texts: string[], lang: string): Promise<PhonemizeResult[]> {
    const input = JSON.stringify(texts.map((t) => ({ text: t.trim() })));
    const mod = await this.getMainPhonemizerInstance();
    const stdoutLines: string[] = [];
    let stderrText = '';

    this.mainPhonPrint = (line: string) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('{')) stdoutLines.push(trimmed);
    };
    this.mainPhonErr = (line: string) => {
      stderrText += `${line}\n`;
    };

    try {
      mod.callMain(['-l', lang, '--input', input, '--espeak_data', '/espeak-ng-data']);
    } catch (callErr: unknown) {
      this.mainPhonemizerInst = null;
      throw callErr instanceof Error
        ? callErr
        : new Error(stderrText.trim() || `Phonemizer error (${String(callErr)})`);
    } finally {
      this.mainPhonPrint = null;
      this.mainPhonErr = null;
    }

    if (stdoutLines.length === 0) {
      throw new Error(stderrText.trim() || 'Phonemizer produced no output.');
    }

    const results: PhonemizeResult[] = [];
    for (const line of stdoutLines) {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) {
        throw new Error('Invalid phonemizer JSON output.');
      }
      const phonemes = Array.isArray(parsed.phonemes)
        ? parsed.phonemes.filter((p): p is string => typeof p === 'string')
        : [];
      const phonemeIds = Array.isArray(parsed.phoneme_ids)
        ? parsed.phoneme_ids.filter((n): n is number => typeof n === 'number')
        : [];
      results.push({ phonemes, phonemeIds });
    }
    return results;
  }

  dispose(): void {
    this.abortAllWorkers();
    this.cachedWorkerAssetsPromise = null;
    this.ortPromise = null;
    this.phonemizerFactory = null;
    this.phonemizerWasm = null;
    this.phonemizerData = null;
    this.mainPhonemizerInst = null;
    for (const url of this.blobUrls) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revoke errors
      }
    }
    this.blobUrls.length = 0;
  }
}

export function buildEspeakLangFallbacks(lang: string): string[] {
  const clean = lang.trim().toLowerCase();
  const list: string[] = [];
  if (clean) list.push(clean);
  if (clean === 'en-gb') list.push('en-gb-x-rp', 'en');
  if (clean === 'fr-fr') list.push('fr');
  if (clean === 'es-es' || clean === 'es-mx') list.push('es');
  if (clean === 'zh' || clean === 'zh-cn') list.push('cmn');
  if (clean.includes('-')) list.push(clean.split('-')[0]);
  if (!list.includes('en-us')) list.push('en-us');
  return Array.from(new Set(list));
}
