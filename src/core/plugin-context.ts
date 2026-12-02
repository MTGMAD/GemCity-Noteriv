import type { ActivePlayback, PluginAPI } from '../types';
import type { EditorContextMenuManager } from './context-menu';
import type { EventBus } from './event-bus';
import type { ModuleManager } from './module-manager';
import { showToast } from './notice';
import type { SettingsStore } from './settings-store';
import type { VaultAdapter } from './vault-adapter';

/** Shared runtime context passed to every GemCity module and UI view. */
export class PluginContext {
  private currentPlayback: ActivePlayback | null = null;

  constructor(
    readonly api: PluginAPI,
    readonly vault: VaultAdapter,
    readonly settings: SettingsStore,
    readonly events: EventBus,
    readonly modules: ModuleManager,
    readonly contextMenu: EditorContextMenuManager
  ) {}

  notify(message: string, durationMs = 3500): void {
    showToast(this.api, message, durationMs);
  }

  get activePlayback(): ActivePlayback | null {
    return this.currentPlayback;
  }

  setActivePlayback(playback: ActivePlayback | null): void {
    if (this.currentPlayback && this.currentPlayback !== playback) {
      try {
        this.currentPlayback.stop();
      } catch {
        // Ignore cleanup errors from previous audio source
      }
    }
    this.currentPlayback = playback;
    this.events.emit('playback-changed', playback);
  }

  clearActivePlayback(playback: ActivePlayback): void {
    if (this.currentPlayback === playback) {
      this.currentPlayback = null;
      this.events.emit('playback-changed', null);
    }
  }
}
