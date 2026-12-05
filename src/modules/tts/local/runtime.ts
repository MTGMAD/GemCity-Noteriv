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
      options?: { executionProviders?: string[] }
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

/**
 * Manages the shared offline ONNX Runtime Web + eSpeak-NG WASM phonemizer.
 * Prefers running all WASM work inside a dedicated Web Worker so Noteriv's UI never hangs,
 * and transparently falls back to main-thread execution with UI yields if Workers fail.
 */
export class LocalWasmRuntime {
  private ortPromise: Promise<OrtNamespace> | null = null;
  private phonemizerFactory: PiperPhonemizeFactory | null = null;
  private phonemizerWasm: ArrayBuffer | null = null;
  private phonemizerData: ArrayBuffer | null = null;
  private readonly blobUrls: string[] = [];
  private readonly workerHost = new LocalTtsWorkerHost();

  constructor(private readonly store: LocalTtsStore) {}

  isInstalled(): boolean {
    return RUNTIME_ASSETS.every((asset) => this.store.hasKey(asset.key));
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

  /** Returns an initialized off-main-thread Worker host, or null if unavailable (falls back to main thread). */
  async getReadyWorker(): Promise<LocalTtsWorkerHost | null> {
    if (!this.workerHost.isAvailable()) return null;
    const ready = await this.workerHost.ensureInitialized(() => this.loadAllAssetsForWorker());
    return ready ? this.workerHost : null;
  }

  disableWorker(reason: string): void {
    this.workerHost.markDisabled(reason);
  }

  async releaseWorkerSession(sessionId?: string): Promise<void> {
    await this.workerHost.releaseSession(sessionId);
  }

  private async loadAllAssetsForWorker(): Promise<WorkerRuntimeAssets> {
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
    // Patch Emscripten's fallback `new URL("ort-wasm-simd-threaded.wasm", import.meta.url)`
    // because WHATWG URL forbids resolving relative paths against a `blob:` base URL.
    const rawMjs = decoder.decode(mjsBuf);
    const patchedMjs = rawMjs.replace(
      /\(new URL\(["']ort-wasm-simd-threaded\.wasm["'],\s*import\.meta\.url\)\)\.href/g,
      JSON.stringify(wasmUrl)
    );
    const mjsUrl = URL.createObjectURL(new Blob([patchedMjs], { type: 'text/javascript' }));
    this.blobUrls.push(mjsUrl, wasmUrl);

    // Evaluate the UMD bundle in an isolated function scope so it does not pollute globals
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
    // Do NOT set wasmBinary here: in ORT 1.20.1, setting wasmBinary skips config.locateFile!
    ort.env.wasm.wasmPaths = { mjs: mjsUrl, wasm: wasmUrl };
    return ort;
  }

  /** Convert a single text string into eSpeak-NG IPA phonemes and Piper phoneme IDs offline. */
  async phonemize(text: string, espeakLang: string): Promise<PhonemizeResult> {
    const batch = await this.phonemizeBatch([text], espeakLang);
    return batch[0] ?? { phonemes: [], phonemeIds: [] };
  }

  /**
   * Convert an array of text segments in ONE single eSpeak-NG WASM invocation (20-30x faster
   * than booting WASM per phrase). Uses the dedicated Web Worker when available.
   */
  async phonemizeBatch(texts: string[], espeakLang: string): Promise<PhonemizeResult[]> {
    if (texts.length === 0) return [];
    const candidates = buildEspeakLangFallbacks(espeakLang);

    const worker = await this.getReadyWorker();
    if (worker) {
      try {
        return await worker.phonemizeBatch(texts, candidates);
      } catch (err: unknown) {
        this.disableWorker(err instanceof Error ? err.message : String(err));
      }
    }

    // Main-thread fallback (still batched into 1 WASM call + UI yield!)
    await this.ensurePhonemizerLoaded();
    const factory = this.phonemizerFactory;
    const wasmBuf = this.phonemizerWasm;
    const dataBuf = this.phonemizerData;
    if (!factory || !wasmBuf || !dataBuf) {
      throw new Error('Local phonemizer WASM is not installed.');
    }

    let lastErr: unknown = null;
    for (const lang of candidates) {
      try {
        await yieldToUi();
        const results = await this.runPhonemizerBatchOnce(factory, wasmBuf, dataBuf, texts, lang);
        if (results.length === texts.length) {
          return results;
        }
        // Fallback per item on the working language if output line count differed
        const perItem: PhonemizeResult[] = [];
        for (const item of texts) {
          if (!item.trim()) {
            perItem.push({ phonemes: [], phonemeIds: [] });
          } else {
            await yieldToUi();
            const single = await this.runPhonemizerBatchOnce(factory, wasmBuf, dataBuf, [item], lang);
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
      : new Error(`Phonemization failed for language "${espeakLang}".`);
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

  private runPhonemizerBatchOnce(
    factory: PiperPhonemizeFactory,
    wasmBuf: ArrayBuffer,
    dataBuf: ArrayBuffer,
    texts: string[],
    lang: string
  ): Promise<PhonemizeResult[]> {
    const input = JSON.stringify(texts.map((t) => ({ text: t.trim() })));
    return new Promise<PhonemizeResult[]>((resolve, reject) => {
      const stdoutLines: string[] = [];
      let stderrText = '';

      factory({
        print: (line: string) => {
          const trimmed = line.trim();
          if (trimmed.startsWith('{')) stdoutLines.push(trimmed);
        },
        printErr: (line: string) => {
          stderrText += `${line}\n`;
        },
        wasmBinary: new Uint8Array(wasmBuf.slice(0)),
        getPreloadedPackage: () => dataBuf.slice(0),
        locateFile: (file: string) => file,
      })
        .then((mod) => {
          try {
            mod.callMain([
              '-l',
              lang,
              '--input',
              input,
              '--espeak_data',
              '/espeak-ng-data',
            ]);
          } catch (callErr: unknown) {
            reject(
              callErr instanceof Error
                ? callErr
                : new Error(stderrText.trim() || `Phonemizer error (${String(callErr)})`)
            );
            return;
          }

          if (stdoutLines.length === 0) {
            reject(new Error(stderrText.trim() || 'Phonemizer produced no output.'));
            return;
          }

          try {
            const results: PhonemizeResult[] = [];
            for (const line of stdoutLines) {
              const parsed: unknown = JSON.parse(line);
              if (!isRecord(parsed)) {
                reject(new Error('Invalid phonemizer JSON output.'));
                return;
              }
              const phonemes = Array.isArray(parsed.phonemes)
                ? parsed.phonemes.filter((p): p is string => typeof p === 'string')
                : [];
              const phonemeIds = Array.isArray(parsed.phoneme_ids)
                ? parsed.phoneme_ids.filter((n): n is number => typeof n === 'number')
                : [];
              results.push({ phonemes, phonemeIds });
            }
            resolve(results);
          } catch (parseErr: unknown) {
            reject(parseErr instanceof Error ? parseErr : new Error(String(parseErr)));
          }
        })
        .catch((err: unknown) => {
          reject(err instanceof Error ? err : new Error(String(err)));
        });
    });
  }

  dispose(): void {
    this.workerHost.dispose();
    this.ortPromise = null;
    this.phonemizerFactory = null;
    this.phonemizerWasm = null;
    this.phonemizerData = null;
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
