/**
 * TypeScript definitions for the Noteriv desktop Plugin API (v1.3.0+).
 * Matches the runtime contract in thejacedev/Noteriv (desktop/src/lib/plugin-api.ts).
 */

export type PluginEvent =
  | 'file-open'
  | 'file-save'
  | 'file-create'
  | 'file-delete'
  | 'editor-change'
  | 'vault-change'
  | 'layout-change'
  | 'plugin-loaded'
  | 'plugin-unloaded';

export interface PluginCommand {
  id: string;
  name: string;
  icon?: string;
  hotkey?: string;
  callback: () => void | Promise<void>;
}

export interface StatusBarItem {
  id: string;
  text: string;
  title?: string;
  onClick?: () => void;
}

export interface SidebarPanel {
  id: string;
  title: string;
  icon: string;
  render: (container: HTMLElement) => void | (() => void);
}

export interface SettingsTab {
  id: string;
  name: string;
  render: (container: HTMLElement) => void | (() => void);
}

export interface CodeBlockContext {
  source: string;
  language: string;
  sourcePath: string | null;
}

export type CodeBlockProcessor = (
  source: string,
  el: HTMLElement,
  ctx: CodeBlockContext
) => void | (() => void);

export interface VaultListEntry {
  path: string;
  name: string;
  isDir: boolean;
}

export interface PluginAPI {
  vault: {
    read: (path: string) => Promise<string | null>;
    write: (path: string, content: string) => Promise<boolean>;
    list: (dir?: string) => Promise<VaultListEntry[]>;
    exists: (path: string) => Promise<boolean>;
    delete: (path: string) => Promise<boolean>;
  };
  ui: {
    addCommand: (cmd: PluginCommand) => void;
    removeCommand: (id: string) => void;
    addStatusBarItem: (item: StatusBarItem) => void;
    removeStatusBarItem: (id: string) => void;
    addSidebarPanel: (panel: SidebarPanel) => void;
    removeSidebarPanel: (id: string) => void;
    addSettingsTab: (tab: SettingsTab) => void;
    removeSettingsTab: (id: string) => void;
    showNotice: (message: string, duration?: number) => void;
  };
  events: {
    on: (event: PluginEvent, handler: (...args: unknown[]) => void) => void;
    off: (event: PluginEvent, handler: (...args: unknown[]) => void) => void;
    emit: (event: PluginEvent, ...args: unknown[]) => void;
  };
  editor: {
    getContent: () => string | null;
    setContent: (content: string) => void;
    insertAtCursor: (text: string) => void;
    getSelection: () => string;
    replaceSelection: (text: string) => void;
    getCursorPosition: () => { line: number; ch: number };
  };
  markdown?: {
    registerCodeBlockProcessor: (language: string, processor: CodeBlockProcessor) => void;
    unregisterCodeBlockProcessor: (language: string) => void;
  };
  app: {
    version: string;
    vaultPath: string | null;
    currentFile: string | null;
  };
}

/**
 * Optional host bridge methods exposed by Noteriv's Tauri desktop shell on window.electronAPI.
 * All calls are feature-detected and gracefully fall back when absent.
 */
export interface OpenDialogOptions {
  properties?: string[];
  title?: string;
  defaultPath?: string;
}

export interface OpenDialogResult {
  canceled: boolean;
  filePaths: string[];
}

export interface NoterivHostBridge {
  createDir?: (dirPath: string) => Promise<boolean>;
  readBinaryFile?: (filePath: string) => Promise<string | null>;
  writeBinaryFile?: (filePath: string, base64Data: string) => Promise<boolean>;
  copyFile?: (srcPath: string, destPath: string) => Promise<boolean>;
  rename?: (oldPath: string, newPath: string) => Promise<boolean>;
  renameUpdatingLinks?: (
    vaultPath: string,
    oldPath: string,
    newPath: string,
    openFiles?: string[]
  ) => Promise<boolean>;
  saveFileDialog?: (defaultPath?: string) => Promise<string | null>;
  showOpenDialog?: (options?: OpenDialogOptions) => Promise<OpenDialogResult>;
  trashSystem?: (filePath: string) => Promise<unknown>;
  listAllFiles?: (dirPath: string) => Promise<Array<{ filePath: string; relativePath: string }>>;
  listVaultFiles?: (dirPath: string) => Promise<string[]>;
  onVaultChanged?: (cb: (changedPath: string) => void) => (() => void) | Promise<() => void>;
}
