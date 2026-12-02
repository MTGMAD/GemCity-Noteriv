import type { PluginAPI } from '../types';

const CONTAINER_ID = 'gemcity-toast-container';

/**
 * Displays a themed toast notification in Noteriv and also forwards to api.ui.showNotice.
 * Noteriv's built-in notice handler may not be wired in all builds, so this guarantees
 * visible feedback while remaining lightweight and auto-dismissing.
 */
export function showToast(api: PluginAPI, message: string, durationMs = 3500): void {
  try {
    api.ui.showNotice(message, durationMs);
  } catch {
    // Ignore host notice errors
  }

  if (typeof document === 'undefined') return;

  let container = document.getElementById(CONTAINER_ID);
  if (!container) {
    container = document.createElement('div');
    container.id = CONTAINER_ID;
    container.className = 'gc-toast-container';
    document.body.append(container);
  }

  const toast = document.createElement('div');
  toast.className = 'gc-toast';
  toast.setAttribute('role', 'status');
  toast.textContent = message;
  toast.addEventListener('click', () => toast.remove());
  container.append(toast);

  const ttl = Math.max(1200, durationMs);
  window.setTimeout(() => {
    toast.classList.add('is-fading');
    window.setTimeout(() => {
      toast.remove();
      if (container && container.childElementCount === 0) {
        container.remove();
      }
    }, 220);
  }, ttl);
}

export function clearToasts(): void {
  if (typeof document === 'undefined') return;
  document.getElementById(CONTAINER_ID)?.remove();
}
