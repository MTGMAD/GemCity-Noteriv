const STYLE_ELEMENT_ID = 'gemcity-noteriv-styles';

/**
 * Manages injecting and removing GemCity's bundled stylesheet in the Noteriv document.
 * Noteriv's community installer downloads only manifest.json and main.js, so all CSS is
 * embedded in main.js and managed dynamically via this class.
 */
export class StyleManager {
  private styleEl: HTMLStyleElement | null = null;

  inject(css: string): void {
    if (typeof document === 'undefined') return;
    const existing = document.getElementById(STYLE_ELEMENT_ID);
    if (existing instanceof HTMLStyleElement) {
      existing.textContent = css;
      this.styleEl = existing;
      return;
    }
    const el = document.createElement('style');
    el.id = STYLE_ELEMENT_ID;
    el.textContent = css;
    (document.head ?? document.documentElement).appendChild(el);
    this.styleEl = el;
  }

  remove(): void {
    if (this.styleEl) {
      this.styleEl.remove();
      this.styleEl = null;
      return;
    }
    if (typeof document !== 'undefined') {
      document.getElementById(STYLE_ELEMENT_ID)?.remove();
    }
  }
}
