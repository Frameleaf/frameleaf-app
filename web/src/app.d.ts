/// <reference types="@sveltejs/kit" />
import 'svelte-i18n';
import type en from '$i18n/en.json';

type DottedPaths<T, Key = keyof T> = Key extends keyof T & string
  ? `${Key}` | (T[Key] extends object ? `${Key}.${DottedPaths<T[Key]>}` : never)
  : never;

declare namespace App {
  interface Error {
    message: string;
    stack?: string;
    code?: string | number;
    reason?: string;
  }

  interface PageData {
    meta: {
      title: string;
      description?: string;
      imageUrl?: string;
    };
  }
}

interface Element {
  // Safari on iOS does not expose requestFullscreen on Element.prototype.
  requestFullscreen?(options?: FullscreenOptions): Promise<void>;
}

declare module 'svelte-i18n' {
  import type { InterpolationValues } from '$lib/elements/format-message';
  import type { Readable } from 'svelte/store';

  type Translations = DottedPaths<typeof en>;

  interface MessageObject {
    id: Translations;
    locale?: string;
    format?: string;
    default?: string;
    values?: InterpolationValues;
  }

  type MessageFormatter = (id: Translations | MessageObject, options?: Omit<MessageObject, 'id'>) => string;

  const _: Readable<MessageFormatter>;
  const format: Readable<MessageFormatter>;
  const t: Readable<MessageFormatter>;
}
