import { mount, unmount } from 'svelte';
import ToastPanel from '../components/Toast/ToastPanel.svelte';
import type { ToastCustom, ToastItem, ToastOptions, ToastPanelProps, ToastShow, ToastWithId } from '../types.js';
import { generateId } from '../utilities/internal.js';
import { t } from './translation.svelte.js';

export const isCustomToast = (item: ToastItem): item is ToastCustom => 'component' in item && !!item.component;

const expand = (item?: string | ToastShow): ToastShow =>
  typeof item === 'string' ? { description: item } : (item ?? {});

class ToastManager {
  #ref: Record<string, unknown> | undefined;
  #props = $state<ToastPanelProps>({ items: [] });

  show(item: ToastShow, options?: ToastOptions): void {
    this.open(item, options);
  }

  custom(item: ToastCustom, options?: ToastOptions): void {
    this.open(item, options);
  }

  setOptions(options: Omit<ToastPanelProps, 'items'>): void {
    Object.assign(this.#props, options);
  }

  open(item: ToastItem, options?: ToastOptions): void {
    const { timeout = 3000, closable = true, id = generateId() } = options || {};
    const toast = item as ToastWithId;
    toast.id = id;
    if (closable) {
      const onClose = () => this.#remove(toast);
      if (isCustomToast(item)) {
        item.props.onClose = onClose;
      } else {
        item.onClose = onClose;
      }
    }
    this.#props.items.push(toast);
    void this.mount();
    if (timeout) {
      setTimeout(() => this.#remove(toast), timeout);
    }
  }

  async mount(): Promise<void> {
    if (!this.#ref) {
      this.#ref = mount(ToastPanel, {
        target: document.body,
        props: this.#props,
      });
    }
  }

  async unmount(): Promise<void> {
    const ref = this.#ref;
    this.#ref = undefined;
    if (ref) {
      await unmount(ref);
    }
  }

  primary(item?: string | ToastShow, options?: ToastOptions): void {
    this.show({ title: t('toast_success_title'), color: 'primary', ...expand(item) }, options);
  }

  success(item?: string | ToastShow, options?: ToastOptions): void {
    this.show({ title: t('toast_success_title'), color: 'success', ...expand(item) }, options);
  }

  info(item?: string | ToastShow, options?: ToastOptions): void {
    this.show({ title: t('toast_info_title'), color: 'info', ...expand(item) }, options);
  }

  warning(item?: string | ToastShow, options?: ToastOptions): void {
    this.show({ title: t('toast_warning_title'), color: 'warning', ...expand(item) }, options);
  }

  danger(item?: string | ToastShow, options?: ToastOptions): void {
    this.show({ title: t('toast_danger_title'), color: 'danger', ...expand(item) }, options);
  }

  #remove(target: ToastWithId): void {
    this.#props.items = this.#props.items.filter((item) => item.id !== target.id);
  }
}

export const toastManager = new ToastManager();
