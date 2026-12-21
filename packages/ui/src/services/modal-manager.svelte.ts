import { mount, unmount, type Component, type ComponentProps } from 'svelte';
import ConfirmModal from '../components/ConfirmModal/ConfirmModal.svelte';

type OnCloseData<T> = T extends { onClose: (data: infer R) => void }
  ? unknown extends R
    ? void
    : R
  : T extends { onClose: (data?: infer R) => void }
    ? R | undefined
    : never;

type ExtendsEmptyObject<T> = keyof T extends never ? never : T;
type StripParamIfOptional<T> = T extends void ? [] : [T];
type OptionalParamIfEmpty<T> = ExtendsEmptyObject<T> extends never ? [] | [Record<string, never> | undefined] : [T];

class ModalManager {
  show<T extends object>(
    component: Component<T>,
    ...props: OptionalParamIfEmpty<Omit<T, 'onClose'>>
  ): Promise<OnCloseData<T>> {
    return this.open(component, ...props).onClose;
  }

  open<T extends object, K = OnCloseData<T>>(
    component: Component<T>,
    ...props: OptionalParamIfEmpty<Omit<T, 'onClose'>>
  ): {
    onClose: Promise<K>;
    close: (...args: StripParamIfOptional<K>) => Promise<void>;
  } {
    let modal: Record<string, unknown> = {};
    let onClose!: (...args: unknown[]) => Promise<void>;
    let closing: Promise<void> | undefined;

    const deferred = new Promise<K>((resolve) => {
      onClose = (...args: unknown[]) => {
        closing ??= Promise.resolve()
          .then(() => unmount(modal))
          .then(
            () => resolve(args[0] as K),
            (error) => {
              closing = undefined;
              throw error;
            },
          );
        return closing;
      };

      modal = mount(component, {
        target: document.body,
        props: {
          ...(props?.[0] ?? {}),
          onClose,
        } as T,
      });
    });

    return {
      onClose: deferred,
      close: (...args: StripParamIfOptional<K>) => onClose(...args),
    };
  }

  showDialog(options: Omit<ComponentProps<typeof ConfirmModal>, 'onClose'>): Promise<boolean> {
    return this.show(ConfirmModal, options);
  }
}

export const modalManager = new ModalManager();
