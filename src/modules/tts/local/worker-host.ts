import { isRecord } from '../../../core';
import type { PhonemizeResult } from './runtime';

export interface WorkerRuntimeAssets {
  ortJs: string;
  ortMjs: string;
  ortWasm: ArrayBuffer;
  phonemizerJs: string;
  phonemizerWasm: ArrayBuffer;
  phonemizerData: ArrayBuffer;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

/**
 * Self-contained classic Web Worker script that executes eSpeak-NG WASM phonemization and
 * ONNX Runtime Web WASM inference completely off Noteriv's main UI thread so long audiobook
 * exports never freeze or hang the app.
 */
const WORKER_SCRIPT = `'use strict';
let ort = null;
let phonemizerFactory = null;
let phonemizerWasm = null;
let phonemizerData = null;
let activeSessionId = null;
let activeSession = null;
const blobUrls = [];

function getErrMsg(err) {
  if (err && typeof err === 'object' && 'message' in err && typeof err.message === 'string') {
    return err.message;
  }
  return String(err);
}

async function releaseActiveSession() {
  if (activeSession && typeof activeSession.release === 'function') {
    try { await activeSession.release(); } catch (_) {}
  }
  activeSession = null;
  activeSessionId = null;
}

function runPhonemizerBatchOnce(texts, lang) {
  const input = JSON.stringify(texts.map((t) => ({ text: String(t).trim() })));
  return new Promise((resolve, reject) => {
    const lines = [];
    let stderrText = '';
    phonemizerFactory({
      print: (line) => {
        const trimmed = String(line).trim();
        if (trimmed.startsWith('{')) lines.push(trimmed);
      },
      printErr: (line) => {
        stderrText += String(line) + '\\n';
      },
      wasmBinary: new Uint8Array(phonemizerWasm.slice(0)),
      getPreloadedPackage: () => phonemizerData.slice(0),
      locateFile: (file) => file,
    })
      .then((mod) => {
        try {
          mod.callMain(['-l', lang, '--input', input, '--espeak_data', '/espeak-ng-data']);
        } catch (err) {
          reject(new Error(stderrText.trim() || getErrMsg(err)));
          return;
        }
        if (lines.length === 0) {
          reject(new Error(stderrText.trim() || 'Phonemizer produced no output.'));
          return;
        }
        const results = [];
        for (const line of lines) {
          const parsed = JSON.parse(line);
          results.push({
            phonemes: Array.isArray(parsed.phonemes)
              ? parsed.phonemes.filter((p) => typeof p === 'string')
              : [],
            phonemeIds: Array.isArray(parsed.phoneme_ids)
              ? parsed.phoneme_ids.filter((n) => typeof n === 'number')
              : [],
          });
        }
        resolve(results);
      })
      .catch((err) => reject(new Error(getErrMsg(err))));
  });
}

async function handleInit(payload) {
  if (ort && phonemizerFactory) return { ok: true };

  const wasmUrl = URL.createObjectURL(new Blob([payload.ortWasm], { type: 'application/wasm' }));
  const patchedMjs = payload.ortMjs.replace(
    /\\(new URL\\(["']ort-wasm-simd-threaded\\.wasm["'],\\s*import\\.meta\\.url\\)\\)\\.href/g,
    JSON.stringify(wasmUrl)
  );
  const mjsUrl = URL.createObjectURL(new Blob([patchedMjs], { type: 'text/javascript' }));
  blobUrls.push(wasmUrl, mjsUrl);

  const loadOrt = new Function(payload.ortJs + "\\nreturn typeof ort !== 'undefined' ? ort : null;");
  const ortCandidate = loadOrt();
  const infSession = ortCandidate && typeof ortCandidate === 'object' ? ortCandidate.InferenceSession : null;
  const hasCreate =
    (typeof infSession === 'function' || (infSession && typeof infSession === 'object')) &&
    typeof infSession.create === 'function';
  if (!ortCandidate || !ortCandidate.env || !hasCreate) {
    throw new Error('Could not initialize ONNX Runtime Web in worker.');
  }

  ortCandidate.env.wasm.numThreads = 1;
  ortCandidate.env.wasm.proxy = false;
  ortCandidate.env.wasm.wasmPaths = { mjs: mjsUrl, wasm: wasmUrl };
  ort = ortCandidate;

  const loadPhonemizer = new Function(
    payload.phonemizerJs + "\\nreturn typeof createPiperPhonemize === 'function' ? createPiperPhonemize : null;"
  );
  const factory = loadPhonemizer();
  if (typeof factory !== 'function') {
    throw new Error('Could not initialize eSpeak-NG phonemizer in worker.');
  }
  phonemizerFactory = factory;
  phonemizerWasm = payload.phonemizerWasm;
  phonemizerData = payload.phonemizerData;
  return { ok: true };
}

async function handlePhonemizeBatch(payload) {
  const texts = payload.texts;
  const langs = payload.langs;
  if (!Array.isArray(texts) || texts.length === 0) return [];

  let lastErr = null;
  for (const lang of langs) {
    try {
      const batch = await runPhonemizerBatchOnce(texts, lang);
      if (batch.length === texts.length) {
        return batch;
      }
      // If a batch returned a different count (e.g. an empty segment), fall back per item on the working lang
      const perItem = [];
      for (const item of texts) {
        if (!String(item).trim()) {
          perItem.push({ phonemes: [], phonemeIds: [] });
        } else {
          const single = await runPhonemizerBatchOnce([item], lang);
          perItem.push(single[0] || { phonemes: [], phonemeIds: [] });
        }
      }
      return perItem;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Phonemization failed in worker.');
}

async function handleLoadSession(payload) {
  if (activeSession && activeSessionId === payload.sessionId) {
    return { ok: true };
  }
  await releaseActiveSession();
  activeSession = await ort.InferenceSession.create(new Uint8Array(payload.modelBuf), {
    executionProviders: ['wasm'],
  });
  activeSessionId = payload.sessionId;
  return { ok: true };
}

async function handleRunKokoro(payload) {
  if (!activeSession || activeSessionId !== payload.sessionId) {
    throw new Error('Kokoro worker session is not loaded.');
  }
  const bigIds = BigInt64Array.from(payload.tokenIds, (n) => BigInt(n));
  const feeds = {
    input_ids: new ort.Tensor('int64', bigIds, [1, bigIds.length]),
    style: new ort.Tensor('float32', new Float32Array(payload.styleSlice), [1, payload.styleSlice.length]),
    speed: new ort.Tensor('float32', new Float32Array([payload.speed]), [1]),
  };
  const outputs = await activeSession.run(feeds);
  const tensor = outputs.waveform || outputs.audio || Object.values(outputs)[0];
  if (!tensor || !(tensor.data instanceof Float32Array)) {
    throw new Error('Kokoro-82M returned unexpected audio output.');
  }
  const copy = new Float32Array(tensor.data.length);
  copy.set(tensor.data);
  return { __transfer: [copy.buffer], data: copy };
}

async function handleRunPiper(payload) {
  if (!activeSession || activeSessionId !== payload.sessionId) {
    throw new Error('Piper worker session is not loaded.');
  }
  const ids = payload.ids;
  const feeds = {
    input: new ort.Tensor('int64', BigInt64Array.from(ids, (n) => BigInt(n)), [1, ids.length]),
    input_lengths: new ort.Tensor('int64', BigInt64Array.from([BigInt(ids.length)]), [1]),
    scales: new ort.Tensor(
      'float32',
      new Float32Array([payload.noiseScale, payload.lengthScale, payload.noiseW]),
      [3]
    ),
  };
  if (payload.speakerId !== null && payload.speakerId !== undefined) {
    feeds.sid = new ort.Tensor('int64', BigInt64Array.from([BigInt(payload.speakerId)]), [1]);
  }
  const outputs = await activeSession.run(feeds);
  const tensor = outputs.output || outputs.audio || Object.values(outputs)[0];
  if (!tensor || !(tensor.data instanceof Float32Array)) {
    throw new Error('Piper TTS returned unexpected audio output.');
  }
  const copy = new Float32Array(tensor.data.length);
  copy.set(tensor.data);
  return { __transfer: [copy.buffer], data: copy };
}

self.onmessage = async (event) => {
  const msg = event.data;
  if (!msg || typeof msg.id !== 'number') return;
  try {
    let result;
    if (msg.type === 'init') {
      result = await handleInit(msg.payload);
    } else if (msg.type === 'phonemizeBatch') {
      result = await handlePhonemizeBatch(msg.payload);
    } else if (msg.type === 'loadSession') {
      result = await handleLoadSession(msg.payload);
    } else if (msg.type === 'runKokoro') {
      result = await handleRunKokoro(msg.payload);
    } else if (msg.type === 'runPiper') {
      result = await handleRunPiper(msg.payload);
    } else if (msg.type === 'releaseSession') {
      await releaseActiveSession();
      result = { ok: true };
    } else {
      throw new Error('Unknown worker message type: ' + msg.type);
    }

    if (result && typeof result === 'object' && Array.isArray(result.__transfer)) {
      const transfer = result.__transfer;
      self.postMessage({ id: msg.id, ok: true, result: result.data }, transfer);
    } else {
      self.postMessage({ id: msg.id, ok: true, result });
    }
  } catch (err) {
    self.postMessage({ id: msg.id, ok: false, error: getErrMsg(err) });
  }
};
`;

/**
 * Manages a dedicated Web Worker for local WASM TTS inference.
 * Automatically disables itself and lets callers fall back to main-thread execution if
 * Workers or blob dynamic imports are unsupported in the current WebView.
 */
export class LocalTtsWorkerHost {
  private worker: Worker | null = null;
  private workerUrl: string | null = null;
  private initPromise: Promise<void> | null = null;
  private loadedSessionId: string | null = null;
  private disabled = false;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();

  isAvailable(): boolean {
    return (
      !this.disabled &&
      typeof Worker !== 'undefined' &&
      typeof Blob !== 'undefined' &&
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function'
    );
  }

  async ensureInitialized(loadAssets: () => Promise<WorkerRuntimeAssets>): Promise<boolean> {
    if (!this.isAvailable()) return false;
    if (this.initPromise) {
      try {
        await this.initPromise;
        return !this.disabled;
      } catch {
        return false;
      }
    }

    this.initPromise = this.startAndInit(loadAssets).catch((error: unknown) => {
      this.failAndDisable(error instanceof Error ? error.message : String(error));
      throw error;
    });

    try {
      await this.initPromise;
      return !this.disabled;
    } catch {
      return false;
    }
  }

  private async startAndInit(loadAssets: () => Promise<WorkerRuntimeAssets>): Promise<void> {
    const assets = await loadAssets();
    const blob = new Blob([WORKER_SCRIPT], { type: 'text/javascript' });
    this.workerUrl = URL.createObjectURL(blob);
    const worker = new Worker(this.workerUrl);
    this.worker = worker;

    worker.onmessage = (event: MessageEvent<unknown>) => {
      const data = event.data;
      if (!isRecord(data) || typeof data.id !== 'number') return;
      const req = this.pending.get(data.id);
      if (!req) return;
      this.pending.delete(data.id);
      if (data.ok === true) {
        req.resolve(data.result);
      } else {
        const msg = typeof data.error === 'string' ? data.error : 'Local TTS worker error.';
        req.reject(new Error(msg));
      }
    };

    worker.onerror = (event: ErrorEvent) => {
      this.failAndDisable(event.message || 'Local TTS worker crashed.');
    };

    // Pass copies so main-thread fallback remains intact if the worker fails later.
    const ortWasmCopy = assets.ortWasm.slice(0);
    const phonWasmCopy = assets.phonemizerWasm.slice(0);
    const phonDataCopy = assets.phonemizerData.slice(0);
    await this.call(
      'init',
      {
        ortJs: assets.ortJs,
        ortMjs: assets.ortMjs,
        ortWasm: ortWasmCopy,
        phonemizerJs: assets.phonemizerJs,
        phonemizerWasm: phonWasmCopy,
        phonemizerData: phonDataCopy,
      },
      [ortWasmCopy, phonWasmCopy, phonDataCopy]
    );
  }

  async phonemizeBatch(texts: string[], langs: string[]): Promise<PhonemizeResult[]> {
    const res = await this.call('phonemizeBatch', { texts, langs });
    if (!Array.isArray(res)) {
      throw new Error('Unexpected phonemizer worker response.');
    }
    return res as PhonemizeResult[];
  }

  async ensureSession(sessionId: string, loadModel: () => Promise<ArrayBuffer>): Promise<void> {
    if (this.loadedSessionId === sessionId) return;
    const raw = await loadModel();
    const copy = raw.slice(0);
    await this.call('loadSession', { sessionId, modelBuf: copy }, [copy]);
    this.loadedSessionId = sessionId;
  }

  async runKokoro(
    sessionId: string,
    tokenIds: number[],
    styleSlice: Float32Array,
    speed: number
  ): Promise<Float32Array> {
    const styleCopy = new Float32Array(styleSlice);
    const res = await this.call(
      'runKokoro',
      { sessionId, tokenIds, styleSlice: styleCopy, speed },
      [styleCopy.buffer]
    );
    if (!(res instanceof Float32Array)) {
      throw new Error('Kokoro worker returned unexpected audio output.');
    }
    return res;
  }

  async runPiper(
    sessionId: string,
    ids: number[],
    noiseScale: number,
    lengthScale: number,
    noiseW: number,
    speakerId: number | null
  ): Promise<Float32Array> {
    const res = await this.call('runPiper', {
      sessionId,
      ids,
      noiseScale,
      lengthScale,
      noiseW,
      speakerId,
    });
    if (!(res instanceof Float32Array)) {
      throw new Error('Piper worker returned unexpected audio output.');
    }
    return res;
  }

  async releaseSession(sessionId?: string): Promise<void> {
    if (sessionId && this.loadedSessionId !== sessionId) return;
    this.loadedSessionId = null;
    if (!this.worker) return;
    await this.call('releaseSession', {}).catch(() => undefined);
  }

  markDisabled(reason: string): void {
    this.failAndDisable(reason);
  }

  dispose(): void {
    this.terminateWorker('Local TTS worker disposed.');
    this.initPromise = null;
    this.loadedSessionId = null;
  }

  private failAndDisable(reason: string): void {
    this.disabled = true;
    this.terminateWorker(reason);
    this.initPromise = null;
    this.loadedSessionId = null;
  }

  private terminateWorker(reason: string): void {
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // Ignore terminate errors
      }
      this.worker = null;
    }
    if (this.workerUrl) {
      try {
        URL.revokeObjectURL(this.workerUrl);
      } catch {
        // Ignore revoke errors
      }
      this.workerUrl = null;
    }
    for (const req of this.pending.values()) {
      req.reject(new Error(reason));
    }
    this.pending.clear();
  }

  private call(type: string, payload: unknown, transfer?: Transferable[]): Promise<unknown> {
    const worker = this.worker;
    if (!worker) {
      return Promise.reject(new Error('Local TTS worker is not running.'));
    }
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        if (transfer && transfer.length > 0) {
          worker.postMessage({ id, type, payload }, transfer);
        } else {
          worker.postMessage({ id, type, payload });
        }
      } catch (err: unknown) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
}
