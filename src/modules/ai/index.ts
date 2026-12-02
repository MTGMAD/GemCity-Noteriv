import type { GemModule, PluginContext } from '../../core';

const PANEL_ID = 'ai-chat';
const CMD_SEND_SELECTION = 'ai-send-selection';

/**
 * GemCity AI module (Phase 1 scaffold — full multi-model chat, context & prompts arrive in Phases 4–5).
 * Registers the GemCity Chat sidebar panel and cleans up completely when toggled off.
 */
export class GemAiModule implements GemModule {
  readonly id = 'ai' as const;
  readonly name = 'GemCity AI';
  readonly description =
    'Multi-model side-by-side AI chat (OpenRouter, OpenAI, Ollama, LM Studio), @ context attachments, prompt library, and Markdown chat history.';

  private loaded = false;
  private ctx: PluginContext | null = null;

  isLoaded(): boolean {
    return this.loaded;
  }

  load(ctx: PluginContext): void {
    if (this.loaded) return;
    this.ctx = ctx;

    ctx.api.ui.addSidebarPanel({
      id: PANEL_ID,
      title: 'GemCity Chat',
      icon: '💎',
      render: (container) => this.renderPlaceholderPanel(container, ctx),
    });

    ctx.api.ui.addCommand({
      id: CMD_SEND_SELECTION,
      name: 'GemCity: Send selection to chat',
      callback: () => {
        const selection = ctx.api.editor.getSelection().trim();
        if (!selection) {
          ctx.notify('GemCity AI: Select some text in a note first.', 3500);
          return;
        }
        ctx.notify(
          `GemCity AI received ${selection.length} chars. Full chat panel arrives in Phase 4.`,
          4000
        );
      },
    });

    ctx.contextMenu.registerProvider('ai', ({ selection }) => {
      if (!selection) return [];
      return [
        {
          id: 'ai-send-selection',
          label: '💎 Send to GemCity',
          onClick: () => {
            ctx.notify(
              `GemCity AI received ${selection.length} chars. Full chat panel arrives in Phase 4.`,
              4000
            );
          },
        },
      ];
    });

    this.loaded = true;
  }

  unload(): void {
    if (!this.loaded) return;
    this.ctx?.contextMenu.unregisterProvider('ai');
    this.ctx?.api.ui.removeSidebarPanel(PANEL_ID);
    this.ctx?.api.ui.removeCommand(CMD_SEND_SELECTION);
    this.ctx = null;
    this.loaded = false;
  }

  private renderPlaceholderPanel(container: HTMLElement, ctx: PluginContext): () => void {
    const wrap = document.createElement('div');
    wrap.className = 'gc-sidebar-placeholder';

    const title = document.createElement('h4');
    title.className = 'gc-sidebar-title';
    title.textContent = 'GemCity AI';

    const desc = document.createElement('p');
    desc.className = 'gc-sidebar-desc';
    desc.textContent =
      'AI module is active. Side-by-side multi-model chat, @ context, prompt library, and Markdown chat history will be added in Phases 4–5.';

    const meta = document.createElement('div');
    meta.className = 'gc-sidebar-meta';
    const settings = ctx.settings.get();
    meta.textContent = `Configured models: ${settings.models.length} · Chat folder: ${settings.chatSaveFolder}`;

    wrap.append(title, desc, meta);
    container.replaceChildren(wrap);

    const off = ctx.events.on('settings-changed', (updated) => {
      meta.textContent = `Configured models: ${updated.models.length} · Chat folder: ${updated.chatSaveFolder}`;
    });

    return () => {
      off();
    };
  }
}
