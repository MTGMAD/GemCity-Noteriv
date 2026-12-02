/** Reusable lightweight modal dialog and confirmation helper styled for Noteriv. */

export interface ModalOptions {
  title: string;
  width?: number;
  onClose?: () => void;
}

export class Modal {
  private backdrop: HTMLDivElement | null = null;
  private keyListener: ((e: KeyboardEvent) => void) | null = null;
  readonly bodyEl: HTMLDivElement;
  readonly footerEl: HTMLDivElement;

  constructor(private readonly options: ModalOptions) {
    this.bodyEl = document.createElement('div');
    this.bodyEl.className = 'gc-modal-body';
    this.footerEl = document.createElement('div');
    this.footerEl.className = 'gc-modal-footer';
  }

  open(): void {
    if (this.backdrop || typeof document === 'undefined') return;

    const backdrop = document.createElement('div');
    backdrop.className = 'gc-modal-backdrop';
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) this.close();
    });

    const dialog = document.createElement('div');
    dialog.className = 'gc-modal';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    if (this.options.width) {
      dialog.style.maxWidth = `${this.options.width}px`;
    }

    const header = document.createElement('div');
    header.className = 'gc-modal-header';

    const title = document.createElement('h3');
    title.className = 'gc-modal-title';
    title.textContent = this.options.title;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'gc-modal-close';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => this.close());

    header.append(title, closeBtn);
    dialog.append(header, this.bodyEl, this.footerEl);
    backdrop.append(dialog);
    document.body.append(backdrop);

    this.backdrop = backdrop;
    this.keyListener = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        this.close();
      }
    };
    document.addEventListener('keydown', this.keyListener);
  }

  close(): void {
    if (this.keyListener) {
      document.removeEventListener('keydown', this.keyListener);
      this.keyListener = null;
    }
    if (this.backdrop) {
      this.backdrop.remove();
      this.backdrop = null;
      this.options.onClose?.();
    }
  }
}

export interface ConfirmOptions {
  title: string;
  paragraphs: string[];
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
}

/** Shows a themed confirmation modal and resolves true if confirmed, false otherwise. */
export function confirmAction(options: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: boolean) => {
      if (settled) return;
      settled = true;
      modal.close();
      resolve(result);
    };

    const modal = new Modal({
      title: options.title,
      width: 440,
      onClose: () => finish(false),
    });

    for (const text of options.paragraphs) {
      const p = document.createElement('p');
      p.className = 'gc-modal-text';
      p.textContent = text;
      modal.bodyEl.append(p);
    }

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'gc-btn';
    cancelBtn.textContent = options.cancelLabel ?? 'Cancel';
    cancelBtn.addEventListener('click', () => finish(false));

    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = options.destructive ? 'gc-btn gc-btn-danger' : 'gc-btn gc-btn-primary';
    confirmBtn.textContent = options.confirmLabel ?? 'Confirm';
    confirmBtn.addEventListener('click', () => finish(true));

    modal.footerEl.append(cancelBtn, confirmBtn);
    modal.open();
  });
}
