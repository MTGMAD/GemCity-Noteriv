import { isRecord } from '../../../core';
import { downloadBytes, type LocalTtsStore } from './storage';

const ORT_VERSION = '1.20.1';
const ORT_CDN = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist`;
const PIPER_WASM_CDN = 'https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build';

/** Brief event-loop yield so Noteriv paints progress and handles clicks smoothly between chunks. */
export function yieldToUi(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
      window.setTimeout(resolve, 0);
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

/**
 * Manages the shared offline ONNX Runtime Web + persistent eSpeak-NG WASM phonemizer.
 * Boots ONNX Runtime and eSpeak-NG once and reuses them across chunks (~2ms per phonemize batch)
 * with zero worker-copy overhead so both q8 and fp32 models stay fast, stable, and predictable.
 */
export class LocalWasmRuntime {
  private ortPromise: Promise<OrtNamespace> | null = null;
  private phonemizerFactory: PiperPhonemizeFactory | null = null;
  private phonemizerWasm: ArrayBuffer | null = null;
  private phonemizerData: ArrayBuffer | null = null;
  private phonemizerInst: PiperPhonemizeInstance | null = null;
  private phonPrint: ((line: string) => void) | null = null;
  private phonErr: ((line: string) => void) | null = null;
  private readonly blobUrls: string[] = [];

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

  /** Load ONNX Runtime Web configured for offline WASM (WebKitGTK-safe). */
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
    const canThread =
      typeof crossOriginIsolated === 'boolean' &&
      crossOriginIsolated &&
      typeof SharedArrayBuffer !== 'undefined';
    const hw = typeof navigator !== 'undefined' && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 1;
    ort.env.wasm.numThreads = canThread ? Math.max(1, Math.min(4, hw)) : 1;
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
   * Convert an array of text segments in ONE single call against a persistent reused
   * eSpeak-NG WASM instance (~2ms per chunk, zero 18 MB buffer copies).
   */
  async phonemizeBatch(texts: string[], espeakLang: string): Promise<PhonemizeResult[]> {
    if (texts.length === 0) return [];
    await this.ensurePhonemizerLoaded();

    const candidates = buildEspeakLangFallbacks(espeakLang);
    let lastErr: unknown = null;

    for (const lang of candidates) {
      try {
        const results = await this.runPhonemizerBatchOnce(texts, lang);
        if (results.length === texts.length) {
          return results;
        }
        // Fallback per item on the working language if output line count differed
        const perItem: PhonemizeResult[] = [];
        for (const item of texts) {
          if (!item.trim()) {
            perItem.push({ phonemes: [], phonemeIds: [] });
          } else {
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

  private async getPhonemizerInstance(): Promise<PiperPhonemizeInstance> {
    if (this.phonemizerInst) return this.phonemizerInst;
    const factory = this.phonemizerFactory;
    const wasmBuf = this.phonemizerWasm;
    const dataBuf = this.phonemizerData;
    if (!factory || !wasmBuf || !dataBuf) {
      throw new Error('Local phonemizer WASM is not installed.');
    }
    this.phonemizerInst = await factory({
      print: (line: string) => {
        this.phonPrint?.(line);
      },
      printErr: (line: string) => {
        this.phonErr?.(line);
      },
      wasmBinary: new Uint8Array(wasmBuf.slice(0)),
      getPreloadedPackage: () => dataBuf.slice(0),
      locateFile: (file: string) => file,
    });
    return this.phonemizerInst;
  }

  private async runPhonemizerBatchOnce(texts: string[], lang: string): Promise<PhonemizeResult[]> {
    const input = JSON.stringify(texts.map((t) => ({ text: t.trim() })));
    const mod = await this.getPhonemizerInstance();
    const stdoutLines: string[] = [];
    let stderrText = '';

    this.phonPrint = (line: string) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('{')) stdoutLines.push(trimmed);
    };
    this.phonErr = (line: string) => {
      stderrText += `${line}\n`;
    };

    try {
      mod.callMain(['-l', lang, '--input', input, '--espeak_data', '/espeak-ng-data']);
    } catch (callErr: unknown) {
      this.phonemizerInst = null;
      throw callErr instanceof Error
        ? callErr
        : new Error(stderrText.trim() || `Phonemizer error (${String(callErr)})`);
    } finally {
      this.phonPrint = null;
      this.phonErr = null;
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
    this.ortPromise = null;
    this.phonemizerFactory = null;
    this.phonemizerWasm = null;
    this.phonemizerData = null;
    this.phonemizerInst = null;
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
