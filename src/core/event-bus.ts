import type { ActivePlayback, GemCitySettings, ModuleId } from '../types';

export interface GemCityEventMap {
  'settings-changed': GemCitySettings;
  'module-toggled': { id: ModuleId; enabled: boolean };
  'playback-changed': ActivePlayback | null;
}

type Handler<T> = (payload: T) => void;

/** Lightweight typed pub/sub event bus for internal GemCity modules and UI. */
export class EventBus {
  private listeners = new Map<keyof GemCityEventMap, Set<Handler<unknown>>>();

  on<K extends keyof GemCityEventMap>(event: K, handler: Handler<GemCityEventMap[K]>): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const wrapped = handler as Handler<unknown>;
    set.add(wrapped);
    return () => {
      this.off(event, handler);
    };
  }

  off<K extends keyof GemCityEventMap>(event: K, handler: Handler<GemCityEventMap[K]>): void {
    this.listeners.get(event)?.delete(handler as Handler<unknown>);
  }

  emit<K extends keyof GemCityEventMap>(event: K, payload: GemCityEventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const handler of [...set]) {
      try {
        handler(payload);
      } catch (error: unknown) {
        console.error(`GemCity EventBus error on "${String(event)}":`, error);
      }
    }
  }

  clear(): void {
    this.listeners.clear();
  }
}
