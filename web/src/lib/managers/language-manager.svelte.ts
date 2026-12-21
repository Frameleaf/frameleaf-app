import { eventManager } from '$lib/managers/event-manager.svelte';
import { lang } from '$lib/stores/preferences.store';
import { convertBCP47, langs, languageCodeFor } from '$lib/utils/i18n';

const RTL_LANGUAGE_CODES = new Set(['ar', 'fa', 'he', 'ur']);

const isRtlLocale = (code: string): boolean => {
  const base = convertBCP47(code).split('-', 1)[0].toLowerCase();
  return RTL_LANGUAGE_CODES.has(base);
};

class LanguageManager {
  initialized = $state(false);
  rtl = $state(false);

  constructor() {
    eventManager.on({
      AppInit: () => this.init(),
    });
  }

  init(): void {
    if (this.initialized) {
      return;
    }

    this.initialized = true;
    lang.subscribe((selectedCode) => this.setLanguage(selectedCode));
  }

  setLanguage(code: string): void {
    const resolvedCode = code === 'dev' ? code : languageCodeFor(code);
    const matched = langs.find((candidate) => convertBCP47(candidate.code) === resolvedCode);
    const normalized = convertBCP47(code);
    const entry = matched ?? (isRtlLocale(normalized) ? { name: normalized, code: normalized, rtl: true } : undefined);
    if (!entry) {
      return;
    }

    const isRtl = Boolean(entry.rtl) || isRtlLocale(entry.code);
    const direction = isRtl ? 'rtl' : 'ltr';
    this.rtl = isRtl;

    document.body.setAttribute('dir', direction);
    // FL-139: update document language and text direction for assistive technology (WCAG 3.1.1).
    document.documentElement.lang = entry.code === 'dev' ? 'en' : convertBCP47(entry.code);
    document.documentElement.dir = direction;

    eventManager.emit('LanguageChange', entry);
  }
}

export const languageManager = new LanguageManager();
