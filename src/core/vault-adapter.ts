import type { NoterivHostBridge, PluginAPI, VaultListEntry } from '../types';
import { isRecord } from './json';

const LAST_SAVE_FOLDER_KEY = 'gemcity-audio-copy-folder';

/** Normalize vault-relative paths (forward slashes, no leading/trailing slashes). */
export function normalizeVaultPath(rawPath: string): string {
  return rawPath
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\/{2,}/g, '/');
}

function getHostBridge(): NoterivHostBridge | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown;
  if (!isRecord(win) || !isRecord(win.electronAPI)) return null;
  const api = win.electronAPI;
  const bridge: NoterivHostBridge = {};

  if (typeof api.createDir === 'function') {
    bridge.createDir = api.createDir.bind(api) as NoterivHostBridge['createDir'];
  }
  if (typeof api.readBinaryFile === 'function') {
    bridge.readBinaryFile = api.readBinaryFile.bind(api) as NoterivHostBridge['readBinaryFile'];
  }
  if (typeof api.writeBinaryFile === 'function') {
    bridge.writeBinaryFile = api.writeBinaryFile.bind(api) as NoterivHostBridge['writeBinaryFile'];
  }
  if (typeof api.copyFile === 'function') {
    bridge.copyFile = api.copyFile.bind(api) as NoterivHostBridge['copyFile'];
  }
  if (typeof api.rename === 'function') {
    bridge.rename = api.rename.bind(api) as NoterivHostBridge['rename'];
  }
  if (typeof api.renameUpdatingLinks === 'function') {
    bridge.renameUpdatingLinks = api.renameUpdatingLinks.bind(
      api
    ) as NoterivHostBridge['renameUpdatingLinks'];
  }
  if (typeof api.saveFileDialog === 'function') {
    bridge.saveFileDialog = api.saveFileDialog.bind(api) as NoterivHostBridge['saveFileDialog'];
  }
  if (typeof api.showOpenDialog === 'function') {
    bridge.showOpenDialog = api.showOpenDialog.bind(api) as NoterivHostBridge['showOpenDialog'];
  }
  if (typeof api.trashSystem === 'function') {
    bridge.trashSystem = api.trashSystem.bind(api) as NoterivHostBridge['trashSystem'];
  }
  if (typeof api.listAllFiles === 'function') {
    bridge.listAllFiles = api.listAllFiles.bind(api) as NoterivHostBridge['listAllFiles'];
  }
  if (typeof api.listVaultFiles === 'function') {
    bridge.listVaultFiles = api.listVaultFiles.bind(api) as NoterivHostBridge['listVaultFiles'];
  }
  if (typeof api.onVaultChanged === 'function') {
    bridge.onVaultChanged = api.onVaultChanged.bind(api) as NoterivHostBridge['onVaultChanged'];
  }
  return bridge;
}

function loadLastSaveFolder(): string | null {
  try {
    const val = window.localStorage?.getItem(LAST_SAVE_FOLDER_KEY);
    return val && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

function rememberLastSaveFolder(filePath: string): void {
  try {
    const normalized = filePath.replace(/\\/g, '/');
    const idx = normalized.lastIndexOf('/');
    if (idx > 0) {
      window.localStorage?.setItem(LAST_SAVE_FOLDER_KEY, normalized.slice(0, idx));
    }
  } catch {
    // Ignore storage errors
  }
}

/**
 * VaultAdapter wraps Noteriv's official api.vault and safely feature-detects Noteriv's
 * desktop Tauri bridge methods (trashSystem, showOpenDialog, saveFileDialog, copyFile,
 * renameUpdatingLinks, createDir, readBinaryFile, writeBinaryFile, onVaultChanged).
 */
export class VaultAdapter {
  constructor(private readonly api: PluginAPI) {}

  get vaultPath(): string | null {
    return this.api.app.vaultPath;
  }

  toAbsolutePath(relativePath: string): string | null {
    const base = this.api.app.vaultPath;
    if (!base) return null;
    const clean = normalizeVaultPath(relativePath);
    return clean ? `${base.replace(/\/+$/, '')}/${clean}` : base;
  }

  toRelativePath(rawPath: string): string | null {
    const clean = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
    const base = this.api.app.vaultPath?.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!base) return normalizeVaultPath(clean);
    if (clean === base) return '';
    if (clean.startsWith(`${base}/`)) {
      return normalizeVaultPath(clean.slice(base.length + 1));
    }
    return null;
  }

  async readText(relativePath: string): Promise<string | null> {
    return this.api.vault.read(normalizeVaultPath(relativePath));
  }

  async writeText(relativePath: string, content: string): Promise<boolean> {
    const clean = normalizeVaultPath(relativePath);
    const parent = clean.includes('/') ? clean.slice(0, clean.lastIndexOf('/')) : '';
    if (parent) {
      await this.ensureFolder(parent);
    }
    return this.api.vault.write(clean, content);
  }

  async exists(relativePath: string): Promise<boolean> {
    const clean = normalizeVaultPath(relativePath);
    // Check text first; for binary files (e.g. MP3) readFile returns null on invalid UTF-8,
    // so check readBinaryFile when available.
    if (await this.api.vault.exists(clean)) return true;
    const bridge = getHostBridge();
    const abs = this.toAbsolutePath(clean);
    if (bridge?.readBinaryFile && abs) {
      try {
        const b64 = await bridge.readBinaryFile(abs);
        return typeof b64 === 'string' && b64.length > 0;
      } catch {
        return false;
      }
    }
    return false;
  }

  /**
   * Moves a vault file to the OS Trash via Noteriv's `trashSystem(absPath)`.
   * Falls back to `api.vault.delete` only when `trashSystem` is unavailable.
   */
  async trashFile(relativePath: string): Promise<{ ok: boolean; usedSystemTrash: boolean }> {
    const clean = normalizeVaultPath(relativePath);
    const bridge = getHostBridge();
    const abs = this.toAbsolutePath(clean);
    if (bridge?.trashSystem && abs) {
      try {
        await bridge.trashSystem(abs);
        return { ok: true, usedSystemTrash: true };
      } catch (error: unknown) {
        console.error('GemCity: trashSystem failed:', error);
        return { ok: false, usedSystemTrash: true };
      }
    }
    const deleted = await this.api.vault.delete(clean);
    return { ok: deleted, usedSystemTrash: false };
  }

  async deleteFile(relativePath: string): Promise<boolean> {
    const res = await this.trashFile(relativePath);
    return res.ok;
  }

  async list(dir?: string): Promise<VaultListEntry[]> {
    const clean = dir ? normalizeVaultPath(dir) : undefined;
    return this.api.vault.list(clean);
  }

  /** Lists unique vault folder paths (sorted) for folder pickers. */
  async listVaultFolders(defaultFolders: string[] = []): Promise<string[]> {
    const folders = new Set<string>(['']);
    for (const f of defaultFolders) {
      const clean = normalizeVaultPath(f);
      if (clean) folders.add(clean);
    }

    const bridge = getHostBridge();
    const base = this.api.app.vaultPath;
    if (bridge?.listVaultFiles && base) {
      try {
        const all = await bridge.listVaultFiles(base);
        for (const item of all) {
          const rel = this.toRelativePath(item) ?? normalizeVaultPath(item);
          if (!rel) continue;
          const parts = rel.split('/');
          for (let i = 1; i < parts.length; i++) {
            const dir = parts.slice(0, i).join('/');
            if (dir && !dir.startsWith('.')) folders.add(dir);
          }
        }
      } catch {
        // Fall through
      }
    } else if (bridge?.listAllFiles && base) {
      try {
        const all = await bridge.listAllFiles(base);
        for (const item of all) {
          const rel = normalizeVaultPath(item.relativePath);
          const parts = rel.split('/');
          for (let i = 1; i < parts.length; i++) {
            const dir = parts.slice(0, i).join('/');
            if (dir && !dir.startsWith('.')) folders.add(dir);
          }
        }
      } catch {
        // Fall through
      }
    }

    return Array.from(folders).sort((a, b) => a.localeCompare(b));
  }

  /** Lists all vault-relative `.md` file paths (excluding hidden dot-folders like `.noteriv`). */
  async listMarkdownFiles(): Promise<string[]> {
    const files = new Set<string>();
    const addIfMarkdown = (raw: string) => {
      const rel = this.toRelativePath(raw) ?? normalizeVaultPath(raw);
      if (!rel || !rel.toLowerCase().endsWith('.md')) return;
      if (rel.split('/').some((seg) => seg.startsWith('.'))) return;
      files.add(rel);
    };

    const bridge = getHostBridge();
    const base = this.api.app.vaultPath;
    if (bridge?.listVaultFiles && base) {
      try {
        const all = await bridge.listVaultFiles(base);
        for (const item of all) addIfMarkdown(item);
        return Array.from(files).sort((a, b) => a.localeCompare(b));
      } catch {
        // Fall through
      }
    }
    if (bridge?.listAllFiles && base) {
      try {
        const all = await bridge.listAllFiles(base);
        for (const item of all) addIfMarkdown(item.relativePath);
        return Array.from(files).sort((a, b) => a.localeCompare(b));
      } catch {
        // Fall through
      }
    }

    // Fallback: recursive walk via api.vault.list
    const walk = async (dir?: string): Promise<void> => {
      try {
        const entries = await this.api.vault.list(dir);
        for (const entry of entries) {
          const rel = normalizeVaultPath(entry.path || (dir ? `${dir}/${entry.name}` : entry.name));
          if (!rel || entry.name.startsWith('.')) continue;
          if (entry.isDir) {
            await walk(rel);
          } else if (rel.toLowerCase().endsWith('.md')) {
            files.add(rel);
          }
        }
      } catch {
        // Ignore unreadable folder
      }
    };
    await walk();

    return Array.from(files).sort((a, b) => a.localeCompare(b));
  }

  /**
   * Opens the OS native folder picker starting inside `defaultRelativeFolder` (e.g. GemCity/Audio).
   * Returns `{ status: 'picked', folder } | { status: 'outside-vault' } | { status: 'canceled' } | { status: 'unsupported' }`.
   */
  async pickVaultFolder(
    defaultRelativeFolder: string
  ): Promise<
    | { status: 'picked'; folder: string }
    | { status: 'outside-vault'; absPath: string }
    | { status: 'canceled' }
    | { status: 'unsupported' }
  > {
    const bridge = getHostBridge();
    if (!bridge?.showOpenDialog) return { status: 'unsupported' };

    const defaultAbs =
      this.toAbsolutePath(defaultRelativeFolder) ?? this.api.app.vaultPath ?? undefined;

    const result = await bridge.showOpenDialog({
      properties: ['openDirectory'],
      title: 'Choose vault folder',
      defaultPath: defaultAbs,
    });

    if (!result || result.canceled || !result.filePaths?.length) {
      return { status: 'canceled' };
    }

    const pickedAbs = result.filePaths[0];
    const rel = this.toRelativePath(pickedAbs);
    if (rel === null) {
      return { status: 'outside-vault', absPath: pickedAbs };
    }
    return { status: 'picked', folder: rel };
  }

  /** Subscribes to Noteriv's native filesystem watcher (`vault:changed`). */
  onVaultChanged(handler: (changedPath: string) => void): () => void {
    const bridge = getHostBridge();
    if (!bridge?.onVaultChanged) return () => {};
    let disposed = false;
    let unsub: (() => void) | null = null;
    try {
      const res = bridge.onVaultChanged((p) => {
        if (!disposed && typeof p === 'string') handler(p);
      });
      if (typeof res === 'function') {
        unsub = res;
      } else if (res && typeof (res as Promise<() => void>).then === 'function') {
        void (res as Promise<() => void>).then((fn) => {
          if (disposed) {
            try {
              fn();
            } catch {
              // Ignore cleanup error
            }
          } else {
            unsub = fn;
          }
        });
      }
    } catch {
      return () => {};
    }
    return () => {
      disposed = true;
      try {
        unsub?.();
      } catch {
        // Ignore cleanup error
      }
    };
  }

  async ensureFolder(relativeFolder: string): Promise<boolean> {
    const clean = normalizeVaultPath(relativeFolder);
    if (!clean) return true;
    const bridge = getHostBridge();
    const absBase = this.api.app.vaultPath;
    if (!bridge?.createDir || !absBase) return true;

    const parts = clean.split('/');
    let current = absBase.replace(/\/+$/, '');
    for (const part of parts) {
      current = `${current}/${part}`;
      try {
        await bridge.createDir(current);
      } catch {
        // Directory may already exist
      }
    }
    return true;
  }

  async ensureFolders(relativeFolders: string[]): Promise<void> {
    for (const folder of relativeFolders) {
      if (folder.trim()) {
        await this.ensureFolder(folder);
      }
    }
  }

  async readBinaryBase64(relativePath: string): Promise<string | null> {
    const clean = normalizeVaultPath(relativePath);
    const bridge = getHostBridge();
    const abs = this.toAbsolutePath(clean);
    if (bridge?.readBinaryFile && abs) {
      return bridge.readBinaryFile(abs);
    }
    return this.api.vault.read(clean);
  }

  async writeBinaryBase64(relativePath: string, base64Data: string): Promise<boolean> {
    const clean = normalizeVaultPath(relativePath);
    const parent = clean.includes('/') ? clean.slice(0, clean.lastIndexOf('/')) : '';
    if (parent) {
      await this.ensureFolder(parent);
    }
    const bridge = getHostBridge();
    const abs = this.toAbsolutePath(clean);
    if (bridge?.writeBinaryFile && abs) {
      return bridge.writeBinaryFile(abs, base64Data);
    }
    return this.api.vault.write(clean, base64Data);
  }

  async rename(oldRelativePath: string, newRelativePath: string): Promise<boolean> {
    const oldClean = normalizeVaultPath(oldRelativePath);
    const newClean = normalizeVaultPath(newRelativePath);
    const bridge = getHostBridge();
    const oldAbs = this.toAbsolutePath(oldClean);
    const newAbs = this.toAbsolutePath(newClean);

    if (oldAbs && newAbs) {
      const parent = newClean.includes('/') ? newClean.slice(0, newClean.lastIndexOf('/')) : '';
      if (parent) await this.ensureFolder(parent);

      if (bridge?.renameUpdatingLinks && this.api.app.vaultPath) {
        try {
          const res: unknown = await bridge.renameUpdatingLinks(
            this.api.app.vaultPath,
            oldAbs,
            newAbs,
            []
          );
          const succeeded =
            typeof res === 'boolean' ? res : isRecord(res) ? res.ok === true : false;
          if (succeeded) return true;
        } catch {
          // Fall through to plain rename
        }
      }
      if (bridge?.rename) {
        const plainOk = await bridge.rename(oldAbs, newAbs);
        if (plainOk) return true;
      }
    }

    const content = await this.readText(oldClean);
    if (content === null) return false;
    const wrote = await this.writeText(newClean, content);
    if (!wrote) return false;
    return this.api.vault.delete(oldClean);
  }

  async saveCopyWithDialog(
    relativePath: string
  ): Promise<{ status: 'saved'; fileName: string } | { status: 'canceled' } | { status: 'unsupported' }> {
    const clean = normalizeVaultPath(relativePath);
    const srcAbs = this.toAbsolutePath(clean);
    const bridge = getHostBridge();

    if (!srcAbs || !bridge?.saveFileDialog || (!bridge?.copyFile && !bridge?.writeBinaryFile)) {
      return { status: 'unsupported' };
    }

    const fileName = clean.split('/').pop() || 'audio.mp3';
    const lastFolder = loadLastSaveFolder();
    const defaultPath = lastFolder ? `${lastFolder}/${fileName}` : fileName;

    const destPath = await bridge.saveFileDialog(defaultPath);
    if (!destPath) return { status: 'canceled' };

    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(destPath)) {
      throw new Error(
        'Remote URI destinations (such as davs://) are not directly writable by Noteriv. Save to a local or mounted folder instead.'
      );
    }

    let ok = false;
    if (bridge.copyFile) {
      try {
        ok = await bridge.copyFile(srcAbs, destPath);
      } catch {
        ok = false;
      }
    }

    if (!ok && bridge.writeBinaryFile) {
      const b64 = await this.readBinaryBase64(clean);
      if (b64) {
        const comma = b64.indexOf(',');
        const rawB64 = b64.startsWith('data:') && comma >= 0 ? b64.slice(comma + 1) : b64;
        ok = await bridge.writeBinaryFile(destPath, rawB64);
      }
    }

    if (!ok) {
      throw new Error(`Could not write copy to "${destPath}".`);
    }

    rememberLastSaveFolder(destPath);
    const savedName = destPath.replace(/\\/g, '/').split('/').pop() || fileName;
    return { status: 'saved', fileName: savedName };
  }
}
