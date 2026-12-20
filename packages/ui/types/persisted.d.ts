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

export declare class PersistedBase<T> {
  constructor(key: string, defaultValue: T, options: PersistedAdapter<T>);
  get current(): T;
  set current(value: T);
}

export declare class PersistedLocalStorage<T> extends PersistedBase<T> {
  constructor(key: string, defaultValue: T, options?: PersistedLocalStorageOptions<T>);
}
