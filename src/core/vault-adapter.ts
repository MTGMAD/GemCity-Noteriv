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
  if (typeof api.trashFile === 'function') {
    bridge.trashFile = api.trashFile.bind(api) as NoterivHostBridge['trashFile'];
  }
  if (typeof api.listAllFiles === 'function') {
    bridge.listAllFiles = api.listAllFiles.bind(api) as NoterivHostBridge['listAllFiles'];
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
 * VaultAdapter wraps Noteriv's official api.vault for all standard operations and
 * safely feature-detects Noteriv desktop host helpers (createDir, binary read/write,
 * native Save As dialog, copyFile, renameUpdatingLinks, trashFile) with fallbacks.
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
    return this.api.vault.exists(normalizeVaultPath(relativePath));
  }

  async deleteFile(relativePath: string): Promise<boolean> {
    const clean = normalizeVaultPath(relativePath);
    const bridge = getHostBridge();
    const abs = this.toAbsolutePath(clean);
    if (bridge?.trashFile && abs) {
      try {
        const trashed = await bridge.trashFile(abs);
        if (trashed) return true;
      } catch {
        // Fall through to api.vault.delete
      }
    }
    return this.api.vault.delete(clean);
  }

  async list(dir?: string): Promise<VaultListEntry[]> {
    const clean = dir ? normalizeVaultPath(dir) : undefined;
    return this.api.vault.list(clean);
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
          const ok = await bridge.renameUpdatingLinks(this.api.app.vaultPath, oldAbs, newAbs, []);
          if (ok) return true;
        } catch {
          // Fall through to plain rename
        }
      }
      if (bridge?.rename) {
        return bridge.rename(oldAbs, newAbs);
      }
    }

    // Text fallback when running outside desktop bridge
    const content = await this.readText(oldClean);
    if (content === null) return false;
    const wrote = await this.writeText(newClean, content);
    if (!wrote) return false;
    return this.api.vault.delete(oldClean);
  }

  /**
   * Opens the OS native "Save as" window (via Noteriv's saveFileDialog) so the user can
   * choose any folder and filename. Preserves the exact granted path (required by Noteriv's
   * Tauri scope check) and falls back from copyFile to writeBinaryFile for WebDAV/GVFS mounts
   * where std::fs::copy can fail on metadata/permission copy.
   */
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

    // Must use the exact path returned by saveFileDialog so Noteriv's Tauri scope grant matches.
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

    // Fallback: plain fs::write via writeBinaryFile (works on WebDAV/GVFS mounts where fs::copy fails)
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
