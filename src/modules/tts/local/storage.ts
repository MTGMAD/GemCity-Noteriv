/**
 * Persistent offline storage for local TTS WASM runtimes, ONNX models, and voice packs.
 * Uses IndexedDB (universally supported in Tauri WebKitGTK, WKWebView, and WebView2)
 * with a clean in-memory fallback for headless test environments.
 */

const DB_NAME = 'GemCityLocalTTS';
const DB_VERSION = 1;
const STORE_FILES = 'files';
const STORE_META = 'meta';

export interface DownloadProgress {
  loaded: number;
  total: number;
}

export class LocalTtsStore {
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private readonly memoryFiles = new Map<string, ArrayBuffer>();
  private readonly sizes = new Map<string, number>();
  private initialized = false;
  private readonly listeners = new Set<() => void>();

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Ignore listener errors
      }
    }
  }

  private openDb(): Promise<IDBDatabase | null> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      if (typeof indexedDB === 'undefined') {
        resolve(null);
        return;
      }
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_FILES)) {
            db.createObjectStore(STORE_FILES);
          }
          if (!db.objectStoreNames.contains(STORE_META)) {
            db.createObjectStore(STORE_META);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return this.dbPromise;
  }

  /** Hydrate the synchronous key->size index from IndexedDB so UI queries are instant. */
  async init(): Promise<void> {
    if (this.initialized) return;
    const db = await this.openDb();
    if (!db) {
      this.initialized = true;
      return;
    }

    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_META, 'readonly');
        const store = tx.objectStore(STORE_META);
        const cursorReq = store.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (cursor) {
            if (typeof cursor.key === 'string' && typeof cursor.value === 'number') {
              this.sizes.set(cursor.key, cursor.value);
            }
            cursor.continue();
          } else {
            resolve();
          }
        };
        cursorReq.onerror = () => resolve();
      } catch {
        resolve();
      }
    });

    this.initialized = true;
    this.emit();
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  hasKey(key: string): boolean {
    return this.sizes.has(key);
  }

  getSize(key: string): number {
    return this.sizes.get(key) ?? 0;
  }

  listKeys(prefix?: string): string[] {
    const out: string[] = [];
    for (const key of this.sizes.keys()) {
      if (!prefix || key.startsWith(prefix)) out.push(key);
    }
    return out;
  }

  getTotalBytes(prefix?: string): number {
    let total = 0;
    for (const [key, size] of this.sizes) {
      if (!prefix || key.startsWith(prefix)) total += size;
    }
    return total;
  }

  async getBytes(key: string): Promise<ArrayBuffer | null> {
    const db = await this.openDb();
    if (!db) {
      const mem = this.memoryFiles.get(key);
      return mem ? mem.slice(0) : null;
    }
    return new Promise<ArrayBuffer | null>((resolve) => {
      try {
        const tx = db.transaction(STORE_FILES, 'readonly');
        const req = tx.objectStore(STORE_FILES).get(key);
        req.onsuccess = () => {
          const val: unknown = req.result;
          if (val instanceof ArrayBuffer) {
            resolve(val);
          } else if (ArrayBuffer.isView(val)) {
            const copy = new Uint8Array(val.byteLength);
            copy.set(new Uint8Array(val.buffer, val.byteOffset, val.byteLength));
            resolve(copy.buffer);
          } else {
            resolve(null);
          }
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async putBytes(key: string, data: ArrayBuffer): Promise<void> {
    const size = data.byteLength;
    const db = await this.openDb();
    if (!db) {
      this.memoryFiles.set(key, data.slice(0));
      this.sizes.set(key, size);
      this.emit();
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_FILES, STORE_META], 'readwrite');
      tx.objectStore(STORE_FILES).put(data, key);
      tx.objectStore(STORE_META).put(size, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error(`Could not write ${key} to IndexedDB.`));
    });
    this.sizes.set(key, size);
    this.emit();
  }

  async deleteKey(key: string): Promise<void> {
    const db = await this.openDb();
    if (!db) {
      this.memoryFiles.delete(key);
      this.sizes.delete(key);
      this.emit();
      return;
    }

    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction([STORE_FILES, STORE_META], 'readwrite');
        tx.objectStore(STORE_FILES).delete(key);
        tx.objectStore(STORE_META).delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
    this.sizes.delete(key);
    this.emit();
  }

  async deletePrefix(prefix: string): Promise<void> {
    const keys = this.listKeys(prefix);
    for (const key of keys) {
      await this.deleteKey(key);
    }
  }

  async clearAll(): Promise<void> {
    const db = await this.openDb();
    if (!db) {
      this.memoryFiles.clear();
      this.sizes.clear();
      this.emit();
      return;
    }

    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction([STORE_FILES, STORE_META], 'readwrite');
        tx.objectStore(STORE_FILES).clear();
        tx.objectStore(STORE_META).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
    this.sizes.clear();
    this.emit();
  }
}

/** Stream-download a remote asset with byte progress reporting and AbortSignal support. */
export async function downloadBytes(
  url: string,
  onProgress?: (progress: DownloadProgress) => void,
  signal?: AbortSignal
): Promise<ArrayBuffer> {
  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(`Download failed (HTTP ${response.status}) for ${url}`);
  }

  const totalHeader = Number(response.headers.get('content-length') ?? 0);
  const total = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : 0;

  if (!response.body || typeof response.body.getReader !== 'function') {
    const buf = await response.arrayBuffer();
    onProgress?.({ loaded: buf.byteLength, total: total || buf.byteLength });
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        loaded += value.byteLength;
        onProgress?.({ loaded, total: total || loaded });
      }
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${Math.round(bytes / 1_000)} KB`;
  return `${bytes} B`;
}
