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

interface GlobalLifecycleHost {
  generation: number;
  chain: Promise<void>;
  unloadActive: (() => Promise<void>) | null;
}

const GLOBAL_LIFECYCLE_KEY = '__gemcityNoterivLifecycle';

let runtime: ActiveRuntime | null = null;

function getGlobalLifecycleHost(): GlobalLifecycleHost {
  const scope = globalThis as Record<string, unknown>;
  const existing = scope[GLOBAL_LIFECYCLE_KEY];
  if (
    typeof existing === 'object' &&
    existing !== null &&
    'generation' in existing &&
    'chain' in existing &&
    'unloadActive' in existing
  ) {
    return existing as GlobalLifecycleHost;
  }
  const created: GlobalLifecycleHost = {
    generation: 0,
    chain: Promise.resolve(),
    unloadActive: null,
  };
  scope[GLOBAL_LIFECYCLE_KEY] = created;
  return created;
}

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

async function teardownRuntime(current: ActiveRuntime): Promise<void> {
  if (runtime === current) {
    runtime = null;
  }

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

export function onLoad(api: PluginAPI): Promise<void> {
  const host = getGlobalLifecycleHost();
  const myGen = ++host.generation;

  const task = host.chain.then(async () => {
    if (myGen !== host.generation) return;

    // Tear down any previous instance (including across Noteriv's Function() re-evals)
    if (host.unloadActive) {
      const prevUnload = host.unloadActive;
      host.unloadActive = null;
      try {
        await prevUnload();
      } catch (error: unknown) {
        console.error('GemCity: error unloading previous instance:', error);
      }
    } else if (runtime) {
      await teardownRuntime(runtime);
    }

    if (myGen !== host.generation) return;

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

    const active: ActiveRuntime = { ctx, styles, unsubscribers: [] };
    runtime = active;
    const unloadThis = async () => {
      if (host.unloadActive === unloadThis) {
        host.unloadActive = null;
      }
      await teardownRuntime(active);
    };
    host.unloadActive = unloadThis;

    // Playback controls in right-click menu whenever audio (GemPlayer or GemTTS) is playing
    contextMenu.registerProvider('playback', () => {
      const playing = ctx.activePlayback;
      if (!playing) return [];
      return [
        {
          id: 'playback-toggle',
          label: playing.isPlaying() ? '⏸ GemCity: Pause audio' : '▶ GemCity: Resume audio',
          onClick: () => {
            if (playing.isPlaying()) playing.pause();
            else playing.resume();
          },
        },
        {
          id: 'playback-stop',
          label: '■ GemCity: Stop audio',
          onClick: () => playing.stop(),
        },
      ];
    });

    try {
      await settings.load();
    } catch (error: unknown) {
      console.error('GemCity: failed to load settings, using defaults:', error);
      ctx.notify(`GemCity: Could not read saved settings (${getErrorMessage(error)})`, 5000);
    }

    if (myGen !== host.generation) {
      await unloadThis();
      return;
    }

    // Ensure default GemCity vault folder structure exists (Chats, Audio, Prompts)
    const s = settings.get();
    await vault.ensureFolders([s.chatSaveFolder, s.audioSaveFolder, s.promptSaveFolder]);

    if (myGen !== host.generation) {
      await unloadThis();
      return;
    }

    // Register Settings Tab
    api.ui.addSettingsTab({
      id: SETTINGS_TAB_ID,
      name: 'GemCity',
      render: (container) => renderSettingsTab(container, ctx),
    });

    // Load enabled modules
    await modules.loadEnabled();

    if (myGen !== host.generation) {
      await unloadThis();
      return;
    }

    // Status bar synced with module toggles & playback state
    updateStatusBar(ctx);
    active.unsubscribers.push(
      events.on('module-toggled', () => updateStatusBar(ctx)),
      events.on('playback-changed', () => updateStatusBar(ctx))
    );

    console.debug('GemCity for Noteriv loaded.');
  });

  host.chain = task.catch(() => undefined);
  return task;
}

export function onUnload(): Promise<void> {
  const host = getGlobalLifecycleHost();
  host.generation++;

  const task = host.chain.then(async () => {
    if (runtime) {
      const current = runtime;
      runtime = null;
      host.unloadActive = null;
      await teardownRuntime(current);
    } else if (host.unloadActive) {
      const prevUnload = host.unloadActive;
      host.unloadActive = null;
      await prevUnload();
    }
  });

  host.chain = task.catch(() => undefined);
  return task;
}
