import { getContext, setContext } from 'svelte';

type DropFileReceiver = (files: File[]) => void;

export interface DropUploadChannel {
  register: (receive: DropFileReceiver) => () => void;
  capture: () => (files: File[]) => void;
}

interface ActiveRegistration {
  readonly token: symbol;
  readonly deliver: DropFileReceiver;
}

const DROP_UPLOAD_SYMBOL = Symbol('frameleaf.drop-upload');

/**
 * Scoped drop-to-upload channel pairing a single active receiver with captured drop callbacks.
 * Each registration gets a distinct token so stale cleanups and in-flight drops never target a newer receiver.
 */
export function createDropUploadChannel(): DropUploadChannel {
  let active: ActiveRegistration | null = null;

  return {
    register(receive: DropFileReceiver) {
      const registration: ActiveRegistration = {
        token: Symbol('drop-receiver'),
        deliver: receive,
      };
      active = registration;

      return () => {
        if (active?.token === registration.token) {
          active = null;
        }
      };
    },

    capture() {
      const snapshot = active;
      return (files: File[]) => {
        if (snapshot !== null && active?.token === snapshot.token && files.length > 0) {
          snapshot.deliver(files);
        }
      };
    },
  };
}

export function createDropUploadContext(): DropUploadChannel {
  return setContext(DROP_UPLOAD_SYMBOL, createDropUploadChannel());
}

export function getDropUploadContext(): DropUploadChannel | undefined {
  return getContext<DropUploadChannel | undefined>(DROP_UPLOAD_SYMBOL);
}
