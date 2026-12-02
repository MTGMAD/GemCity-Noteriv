import type { ModuleId } from '../types';
import type { PluginContext } from './plugin-context';
import { getErrorMessage } from './errors';

export interface GemModule {
  readonly id: ModuleId;
  readonly name: string;
  readonly description: string;
  isLoaded(): boolean;
  load(ctx: PluginContext): Promise<void> | void;
  unload(): Promise<void> | void;
}

export interface ModuleStatus {
  id: ModuleId;
  name: string;
  description: string;
  enabled: boolean;
  loaded: boolean;
  error?: string;
}

/**
 * Coordinates lifecycle of GemCity's optional modules (GemAudio Player, GemTTS, AI).
 * Modules can be enabled or disabled at runtime from Settings without restarting Noteriv.
 */
export class ModuleManager {
  private readonly modules = new Map<ModuleId, GemModule>();
  private readonly errors = new Map<ModuleId, string>();
  private ctx: PluginContext | null = null;

  register(module: GemModule): void {
    this.modules.set(module.id, module);
  }

  attachContext(ctx: PluginContext): void {
    this.ctx = ctx;
  }

  get(id: ModuleId): GemModule | undefined {
    return this.modules.get(id);
  }

  getStatuses(): ModuleStatus[] {
    const settings = this.ctx?.settings.get();
    return Array.from(this.modules.values()).map((mod) => ({
      id: mod.id,
      name: mod.name,
      description: mod.description,
      enabled: settings ? settings.modules[mod.id] : false,
      loaded: mod.isLoaded(),
      error: this.errors.get(mod.id),
    }));
  }

  async loadEnabled(): Promise<void> {
    if (!this.ctx) return;
    const toggles = this.ctx.settings.get().modules;
    for (const [id, mod] of this.modules) {
      if (toggles[id] && !mod.isLoaded()) {
        await this.loadOne(mod);
      }
    }
  }

  async setEnabled(id: ModuleId, enabled: boolean): Promise<void> {
    if (!this.ctx) return;
    const mod = this.modules.get(id);
    if (!mod) return;

    await this.ctx.settings.update((s) => {
      s.modules[id] = enabled;
    });

    if (enabled && !mod.isLoaded()) {
      await this.loadOne(mod);
    } else if (!enabled && mod.isLoaded()) {
      await this.unloadOne(mod);
    }

    this.ctx.events.emit('module-toggled', { id, enabled });
  }

  async unloadAll(): Promise<void> {
    for (const mod of this.modules.values()) {
      if (mod.isLoaded()) {
        await this.unloadOne(mod);
      }
    }
  }

  private async loadOne(mod: GemModule): Promise<void> {
    if (!this.ctx) return;
    this.errors.delete(mod.id);
    try {
      await mod.load(this.ctx);
    } catch (error: unknown) {
      const msg = getErrorMessage(error);
      this.errors.set(mod.id, msg);
      console.error(`GemCity failed to load module "${mod.id}":`, error);
      this.ctx.api.ui.showNotice(`GemCity: ${mod.name} failed to start (${msg})`, 6000);
    }
  }

  private async unloadOne(mod: GemModule): Promise<void> {
    try {
      await mod.unload();
    } catch (error: unknown) {
      console.error(`GemCity failed to unload module "${mod.id}":`, error);
    }
  }
}
