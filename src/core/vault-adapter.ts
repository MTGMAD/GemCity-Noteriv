import type { NoterivHostBridge, PluginAPI, VaultListEntry } from '../types';
import { isRecord } from './json';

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
  if (typeof api.renameFile === 'function') {
    bridge.renameFile = api.renameFile.bind(api) as NoterivHostBridge['renameFile'];
  }
  if (typeof api.trashFile === 'function') {
    bridge.trashFile = api.trashFile.bind(api) as NoterivHostBridge['trashFile'];
  }
  if (typeof api.listAllFiles === 'function') {
    bridge.listAllFiles = api.listAllFiles.bind(api) as NoterivHostBridge['listAllFiles'];
  }
  return bridge;
}

/**
 * VaultAdapter wraps Noteriv's official api.vault for all standard operations and
 * safely feature-detects optional Noteriv desktop host helpers (e.g., createDir,
 * binary read/write, rename, trash) with graceful fallbacks.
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

  async readBinaryBase64(relativePath: string): Promise<string | null> {
    const clean = normalizeVaultPath(relativePath);
    const bridge = getHostBridge();
    const abs = this.toAbsolutePath(clean);
    if (bridge?.readBinaryFile && abs) {
      return bridge.readBinaryFile(abs);
    }
    // Fallback for text-stored data-URLs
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
    if (bridge?.renameFile && oldAbs && newAbs) {
      const parent = newClean.includes('/') ? newClean.slice(0, newClean.lastIndexOf('/')) : '';
      if (parent) await this.ensureFolder(parent);
      return bridge.renameFile(oldAbs, newAbs);
    }
    // Fallback: copy text and delete original
    const content = await this.readText(oldClean);
    if (content === null) return false;
    const wrote = await this.writeText(newClean, content);
    if (!wrote) return false;
    return this.api.vault.delete(oldClean);
  }
}
