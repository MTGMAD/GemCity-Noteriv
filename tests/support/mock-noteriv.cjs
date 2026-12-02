'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    url: 'http://localhost/',
  });
  global.window = dom.window;
  global.document = dom.window.document;
  global.HTMLElement = dom.window.HTMLElement;
  global.HTMLStyleElement = dom.window.HTMLStyleElement;
  global.HTMLAudioElement = dom.window.HTMLAudioElement;
  global.HTMLInputElement = dom.window.HTMLInputElement;
  global.HTMLSelectElement = dom.window.HTMLSelectElement;
  global.HTMLButtonElement = dom.window.HTMLButtonElement;
  global.MutationObserver = dom.window.MutationObserver;
  global.Audio = dom.window.Audio;
  global.Event = dom.window.Event;
  global.MouseEvent = dom.window.MouseEvent;
  global.KeyboardEvent = dom.window.KeyboardEvent;
  return dom;
}

function createMockNoterivApi(initialFiles = {}) {
  const files = new Map(Object.entries(initialFiles));
  const commands = new Map();
  const statusBarItems = new Map();
  const sidebarPanels = new Map();
  const settingsTabs = new Map();
  const codeBlockProcessors = new Map();
  const eventHandlers = new Map();
  const notices = [];

  let editorContent = '';
  let editorSelection = '';
  let cursor = { line: 0, ch: 0 };

  const api = {
    vault: {
      read: async (p) => (files.has(p) ? files.get(p) : null),
      write: async (p, content) => {
        files.set(p, content);
        return true;
      },
      list: async (dir = '') => {
        const prefix = dir ? `${dir.replace(/\/+$/, '')}/` : '';
        const out = [];
        for (const key of files.keys()) {
          if (key.startsWith(prefix)) {
            const rest = key.slice(prefix.length);
            if (!rest.includes('/')) {
              out.push({ path: key, name: rest, isDir: false });
            }
          }
        }
        return out;
      },
      exists: async (p) => files.has(p),
      delete: async (p) => files.delete(p),
    },
    ui: {
      addCommand: (cmd) => commands.set(cmd.id, cmd),
      removeCommand: (id) => commands.delete(id),
      addStatusBarItem: (item) => statusBarItems.set(item.id, item),
      removeStatusBarItem: (id) => statusBarItems.delete(id),
      addSidebarPanel: (panel) => sidebarPanels.set(panel.id, panel),
      removeSidebarPanel: (id) => sidebarPanels.delete(id),
      addSettingsTab: (tab) => settingsTabs.set(tab.id, tab),
      removeSettingsTab: (id) => settingsTabs.delete(id),
      showNotice: (message, duration) => notices.push({ message, duration }),
    },
    events: {
      on: (event, handler) => {
        if (!eventHandlers.has(event)) eventHandlers.set(event, new Set());
        eventHandlers.get(event).add(handler);
      },
      off: (event, handler) => {
        eventHandlers.get(event)?.delete(handler);
      },
      emit: (event, ...args) => {
        for (const h of eventHandlers.get(event) ?? []) h(...args);
      },
    },
    editor: {
      getContent: () => editorContent,
      setContent: (c) => {
        editorContent = c;
      },
      insertAtCursor: (text) => {
        editorContent += text;
      },
      getSelection: () => editorSelection,
      replaceSelection: (text) => {
        editorSelection = text;
      },
      getCursorPosition: () => cursor,
    },
    markdown: {
      registerCodeBlockProcessor: (lang, proc) => codeBlockProcessors.set(lang, proc),
      unregisterCodeBlockProcessor: (lang) => codeBlockProcessors.delete(lang),
    },
    app: {
      version: '1.3.0',
      vaultPath: '/mock-vault',
      currentFile: 'Welcome.md',
    },
  };

  return {
    api,
    state: {
      files,
      commands,
      statusBarItems,
      sidebarPanels,
      settingsTabs,
      codeBlockProcessors,
      notices,
      setSelection: (text) => {
        editorSelection = text;
      },
    },
  };
}

/**
 * Loads main.js through `new Function()` identically to Noteriv's PluginManager.loadPlugin().
 */
function loadBuiltPlugin() {
  const mainPath = path.join(process.cwd(), 'main.js');
  const mainCode = fs.readFileSync(mainPath, 'utf8');
  const wrappedCode = [
    '"use strict";',
    'var module = { exports: {} };',
    'var exports = module.exports;',
    mainCode,
    'return module.exports;',
  ].join('\n');
  const factory = new Function(wrappedCode);
  return factory();
}

module.exports = { setupDom, createMockNoterivApi, loadBuiltPlugin };
