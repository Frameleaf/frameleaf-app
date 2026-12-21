import { eventManager } from '$lib/managers/event-manager.svelte';
import { lang } from '$lib/stores/preferences.store';
import { convertBCP47, langs, languageCodeFor } from '$lib/utils/i18n';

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
    // A language with no message file shows English, so it must not change the page's language or direction.
    const entry = langs.find((candidate) => convertBCP47(candidate.code) === resolvedCode);
    if (!entry) {
      return;
    }

    const isRtl = Boolean(entry.rtl);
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
