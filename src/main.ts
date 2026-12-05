import {
  EditorContextMenuManager,
  EventBus,
  ModuleManager,
  PluginContext,
  SettingsStore,
  StyleManager,
  VaultAdapter,
  clearToasts,
  disposeAudioWake,
  getErrorMessage,
} from './core';
import { GemAiModule } from './modules/ai';
import { GemAudioPlayerModule } from './modules/player';
import { GemTtsModule } from './modules/tts';
import stylesCss from './styles/main.css';
import type { PluginAPI } from './types';
import { renderSettingsTab } from './ui/settings-tab';

const SETTINGS_TAB_ID = 'settings';
const STATUS_BAR_ID = 'status';

interface ActiveRuntime {
  ctx: PluginContext;
  styles: StyleManager;
  unsubscribers: Array<() => void>;
}

let runtime: ActiveRuntime | null = null;

function updateStatusBar(ctx: PluginContext): void {
  const statuses = ctx.modules.getStatuses();
  const activeCount = statuses.filter((m) => m.enabled && m.loaded).length;
  const playback = ctx.activePlayback;
  const text = playback
    ? `💎 ${playback.isPlaying() ? '▶' : '⏸'} ${playback.label}`
    : `💎 GemCity (${activeCount}/${statuses.length})`;

  ctx.api.ui.addStatusBarItem({
    id: STATUS_BAR_ID,
    text,
    title: 'GemCity — active modules and playback status',
    onClick: () => {
      const summary = statuses
        .map((m) => `${m.name}: ${m.enabled && m.loaded ? 'Active' : 'Disabled'}`)
        .join(' | ');
      ctx.notify(`GemCity — ${summary}`, 4500);
    },
  });
}

export async function onLoad(api: PluginAPI): Promise<void> {
  if (runtime) {
    await onUnload();
  }

  const styles = new StyleManager();
  styles.inject(stylesCss);

  const events = new EventBus();
  const vault = new VaultAdapter(api);
  const settings = new SettingsStore(vault, events);
  const modules = new ModuleManager();
  const contextMenu = new EditorContextMenuManager(api);

  modules.register(new GemAudioPlayerModule());
  modules.register(new GemTtsModule());
  modules.register(new GemAiModule());

  const ctx = new PluginContext(api, vault, settings, events, modules, contextMenu);
  modules.attachContext(ctx);
  contextMenu.start();

  // Playback controls in right-click menu whenever audio (GemPlayer or GemTTS) is playing
  contextMenu.registerProvider('playback', () => {
    const active = ctx.activePlayback;
    if (!active) return [];
    return [
      {
        id: 'playback-toggle',
        label: active.isPlaying() ? '⏸ GemCity: Pause audio' : '▶ GemCity: Resume audio',
        onClick: () => {
          if (active.isPlaying()) active.pause();
          else active.resume();
        },
      },
      {
        id: 'playback-stop',
        label: '■ GemCity: Stop audio',
        onClick: () => active.stop(),
      },
    ];
  });

  try {
    await settings.load();
  } catch (error: unknown) {
    console.error('GemCity: failed to load settings, using defaults:', error);
    ctx.notify(`GemCity: Could not read saved settings (${getErrorMessage(error)})`, 5000);
  }

  // Ensure default GemCity vault folder structure exists (Chats, Audio, Prompts)
  const s = settings.get();
  await vault.ensureFolders([s.chatSaveFolder, s.audioSaveFolder, s.promptSaveFolder]);

  // Register Settings Tab
  api.ui.addSettingsTab({
    id: SETTINGS_TAB_ID,
    name: 'GemCity',
    render: (container) => renderSettingsTab(container, ctx),
  });

  // Load enabled modules
  await modules.loadEnabled();

  // Status bar synced with module toggles & playback state
  updateStatusBar(ctx);
  const unsubscribers = [
    events.on('module-toggled', () => updateStatusBar(ctx)),
    events.on('playback-changed', () => updateStatusBar(ctx)),
  ];

  runtime = { ctx, styles, unsubscribers };
  console.debug('GemCity for Noteriv loaded.');
}

export async function onUnload(): Promise<void> {
  if (!runtime) return;
  const current = runtime;
  runtime = null;

  for (const off of current.unsubscribers) {
    try {
      off();
    } catch {
      // Ignore listener cleanup errors
    }
  }

  current.ctx.activePlayback?.stop();
  await current.ctx.modules.unloadAll();
  current.ctx.contextMenu.stop();
  current.ctx.api.ui.removeSettingsTab(SETTINGS_TAB_ID);
  current.ctx.api.ui.removeStatusBarItem(STATUS_BAR_ID);
  current.ctx.events.clear();
  clearToasts();
  disposeAudioWake();
  current.styles.remove();

  console.debug('GemCity for Noteriv unloaded.');
}
