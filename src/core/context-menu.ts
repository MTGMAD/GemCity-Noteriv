import { asyncHandler } from './errors';
import type { PluginAPI } from '../types';

export interface EditorMenuContext {
  selection: string;
}

export interface EditorMenuItem {
  id: string;
  label: string;
  onClick: () => void | Promise<void>;
}

export type EditorMenuProvider = (menuCtx: EditorMenuContext) => EditorMenuItem[];

/**
 * Integrates GemCity actions seamlessly into Noteriv's native editor right-click menu
 * (`.ctx-menu`), using Noteriv's own `.ctx-sep` and `.ctx-item` classes.
 */
export class EditorContextMenuManager {
  private readonly providers = new Map<string, EditorMenuProvider>();
  private lastEditorRightClick: { selection: string; at: number } | null = null;
  private contextMenuListener: ((e: MouseEvent) => void) | null = null;
  private observer: MutationObserver | null = null;

  constructor(private readonly api: PluginAPI) {}

  registerProvider(id: string, provider: EditorMenuProvider): void {
    this.providers.set(id, provider);
  }

  unregisterProvider(id: string): void {
    this.providers.delete(id);
  }

  start(): void {
    if (typeof document === 'undefined' || this.contextMenuListener) return;

    this.contextMenuListener = (e: MouseEvent) => {
      const target = e.target;
      if (!(target instanceof HTMLElement)) {
        this.lastEditorRightClick = null;
        return;
      }

      // Only trigger for right-clicks inside the note editor / reading pane (never file sidebar or modals)
      const inSidebarOrModal = Boolean(
        target.closest('.sidebar, .file-tree, .gc-modal, .gc-audio-toolbar, .ctx-menu')
      );
      const inEditor = Boolean(
        target.closest('.cm-editor, .cm-content, .markdown-preview, .editor-container, .view-content')
      );

      if (inSidebarOrModal || !inEditor) {
        this.lastEditorRightClick = null;
        return;
      }

      const editorSel = this.api.editor.getSelection() || '';
      const domSel = typeof window.getSelection === 'function' ? window.getSelection()?.toString() || '' : '';
      const selection = (editorSel || domSel).trim();

      this.lastEditorRightClick = { selection, at: Date.now() };
      window.setTimeout(() => this.tryEnhanceOpenMenu(), 0);
    };

    document.addEventListener('contextmenu', this.contextMenuListener, true);

    if (typeof MutationObserver !== 'undefined') {
      this.observer = new MutationObserver((mutations) => {
        if (!this.lastEditorRightClick || Date.now() - this.lastEditorRightClick.at > 800) return;
        for (const m of mutations) {
          for (const node of Array.from(m.addedNodes)) {
            if (node instanceof HTMLElement && (node.classList.contains('ctx-menu') || node.querySelector('.ctx-menu'))) {
              this.tryEnhanceOpenMenu();
              return;
            }
          }
        }
      });
      this.observer.observe(document.body, { childList: true, subtree: true });
    }
  }

  stop(): void {
    if (this.contextMenuListener && typeof document !== 'undefined') {
      document.removeEventListener('contextmenu', this.contextMenuListener, true);
      this.contextMenuListener = null;
    }
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    if (typeof document !== 'undefined') {
      document.querySelectorAll('.gc-ctx-group').forEach((el) => el.remove());
    }
    this.providers.clear();
    this.lastEditorRightClick = null;
  }

  private tryEnhanceOpenMenu(): void {
    if (!this.lastEditorRightClick || Date.now() - this.lastEditorRightClick.at > 800) return;
    const menu = document.querySelector<HTMLElement>('.ctx-menu');
    if (!menu || menu.querySelector('.gc-ctx-group')) return;

    const menuCtx: EditorMenuContext = { selection: this.lastEditorRightClick.selection };
    const items: EditorMenuItem[] = [];
    for (const provider of this.providers.values()) {
      try {
        items.push(...provider(menuCtx));
      } catch (error: unknown) {
        console.error('GemCity context menu provider error:', error);
      }
    }
    if (items.length === 0) return;

    const group = document.createElement('div');
    group.className = 'gc-ctx-group';

    const sep = document.createElement('div');
    sep.className = 'ctx-sep';
    group.append(sep);

    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ctx-item gc-ctx-item';
      btn.dataset.gcMenuItem = item.id;

      const labelSpan = document.createElement('span');
      labelSpan.textContent = item.label;
      btn.append(labelSpan);

      btn.addEventListener(
        'click',
        asyncHandler(async (evt: MouseEvent) => {
          evt.preventDefault();
          evt.stopPropagation();
          group.remove();
          // Ask Noteriv's ContextMenu React component to close cleanly via its Escape listener
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await item.onClick();
        })
      );
      group.append(btn);
    }

    menu.append(group);

    // Keep enhanced menu inside the viewport if our extra items pushed it past the bottom
    const rect = menu.getBoundingClientRect();
    if (rect.bottom > window.innerHeight - 8) {
      const nextTop = Math.max(8, window.innerHeight - rect.height - 8);
      menu.style.top = `${Math.round(nextTop)}px`;
    }
  }
}
