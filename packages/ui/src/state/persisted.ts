import { createSubscriber } from 'svelte/reactivity';

const isBrowser = () => typeof window !== 'undefined' && typeof document !== 'undefined';

export type PersistedAdapter<T> = {
  read: (key: string) => T | undefined;
  write: (key: string, value: T) => void;
};

export type Serializer<T> = {
  parse: (value: string) => T;
  stringify: (value: T) => string;
};

export type PersistedLocalStorageOptions<T> = {
  serializer?: Serializer<T>;
  valid?: (value: unknown) => value is T;
  upgrade?: 'merge' | ((value: T) => T);
};

export class PersistedBase<T> {
  #value: T;
  #subscribe: () => void;
  #update = () => {};
  #write: (value: T) => void;

  constructor(key: string, defaultValue: T, options: PersistedAdapter<T>) {
    const saved = options.read(key);
    this.#value = saved === undefined ? defaultValue : saved;
    this.#write = (value) => options.write(key, value);
    this.#subscribe = createSubscriber((update) => {
      this.#update = update;
      return () => {
        this.#update = () => {};
      };
    });
  }

  get current(): T {
    this.#subscribe();
    return this.#value;
  }

  set current(value: T) {
    this.#write(value);
    if (
      Object.is(value, this.#value) &&
      (value === null || (typeof value !== 'object' && typeof value !== 'function'))
    ) {
      return;
    }
    this.#value = value;
    this.#update();
  }
}

export class PersistedLocalStorage<T> extends PersistedBase<T> {
  constructor(key: string, defaultValue: T, options: PersistedLocalStorageOptions<T> = {}) {
    const serializer: Serializer<T> = options.serializer || JSON;
    const valid = options.valid;
    const upgrade = options.upgrade;

    super(key, defaultValue, {
      read: (storageKey) => {
        if (!isBrowser()) {
          return undefined;
        }
        let saved: string | null;
        try {
          saved = localStorage.getItem(storageKey);
        } catch {
          return undefined;
        }
        if (saved === null) {
          return undefined;
        }
        let parsed: T;
        if (serializer === JSON) {
          try {
            parsed = serializer.parse(saved);
          } catch {
            return undefined;
          }
        } else {
          parsed = serializer.parse(saved);
        }
        if (valid && !valid(parsed)) {
          return undefined;
        }
        if (upgrade === 'merge') {
          if (parsed === null) {
            return defaultValue;
          }
          return typeof parsed === 'object'
            ? ({ ...(defaultValue as Record<string, unknown>), ...(parsed as Record<string, unknown>) } as T)
            : parsed;
        }
        return upgrade ? upgrade(parsed) : parsed;
      },
      write: (storageKey, value) => {
        if (!isBrowser()) {
          return;
        }
        const saved = serializer.stringify(value);
        try {
          localStorage.setItem(storageKey, saved);
        } catch {
          // Keep in-memory state when browser storage is blocked.
        }
      },
    });
  }
}
