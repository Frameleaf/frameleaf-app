import { MediaQuery } from 'svelte/reactivity';
import { PersistedBase } from '../state/persisted.js';
import { Theme, ThemePreference } from '../types.js';

const isBrowser = () => typeof window !== 'undefined' && typeof document !== 'undefined';

const THEME_KEY = 'frameleaf-ui-theme';
const DARK_QUERY = '(prefers-color-scheme: dark)';
const LOCK_SELECTOR = 'head > meta[name="darkreader-lock"]';

function parsePreference(saved: string): ThemePreference {
  try {
    let value: unknown = JSON.parse(saved);
    if (value && typeof value === 'object') {
      const record = value as { system?: boolean; value?: unknown };
      value = record.system ? ThemePreference.System : record.value;
    }
    return value === ThemePreference.Light || value === ThemePreference.Dark ? value : ThemePreference.System;
  } catch {
    return ThemePreference.System;
  }
}

function writePreference(_key: string, value: ThemePreference): void {
  if (!isBrowser()) {
    return;
  }
  try {
    localStorage.setItem(THEME_KEY, JSON.stringify(value));
  } catch {
    // Keep the in-memory choice when storage is blocked.
  }
}

function readPreference(): ThemePreference | undefined {
  if (!isBrowser()) {
    return undefined;
  }
  try {
    const current = localStorage.getItem(THEME_KEY);
    if (current !== null) {
      return parsePreference(current);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

class ThemeManager {
  #darkModeUser = new MediaQuery(DARK_QUERY);
  #theme = new PersistedBase<ThemePreference>(THEME_KEY, ThemePreference.System, {
    read: readPreference,
    write: writePreference,
  });

  get prefersDark(): boolean {
    return this.#darkModeUser.current;
  }

  get preference(): ThemePreference {
    return this.#theme.current;
  }

  get value(): Theme {
    const preference = this.preference;
    if (preference === ThemePreference.System) {
      return this.prefersDark ? Theme.Dark : Theme.Light;
    }
    return preference === ThemePreference.Light ? Theme.Light : Theme.Dark;
  }

  constructor() {
    if (!isBrowser()) {
      return;
    }
    matchMedia(DARK_QUERY).addEventListener(
      'change',
      () => {
        if (this.preference === ThemePreference.System) {
          this.#syncToDom();
        }
      },
      { passive: true },
    );
    this.#syncToDom();
  }

  toggle(): void {
    this.setPreference(this.value === Theme.Dark ? ThemePreference.Light : ThemePreference.Dark);
  }

  setPreference(preference: ThemePreference): void {
    this.#theme.current =
      preference === ThemePreference.Light || preference === ThemePreference.Dark
        ? preference
        : ThemePreference.System;
    this.#syncToDom();
  }

  #syncToDom(): void {
    if (!isBrowser()) {
      return;
    }
    const element = document.querySelector('html');
    if (!element) {
      return;
    }
    const dark = this.value === Theme.Dark;
    element.classList.toggle('dark', dark);
    element.classList.toggle('light', !dark);
    const locks = document.querySelectorAll(LOCK_SELECTOR);
    if (dark && locks.length === 0) {
      const lock = document.createElement('meta');
      lock.name = 'darkreader-lock';
      document.head.append(lock);
    }
    for (let index = dark ? 1 : 0; index < locks.length; index++) {
      locks[index].remove();
    }
  }
}

export const themeManager = new ThemeManager();
