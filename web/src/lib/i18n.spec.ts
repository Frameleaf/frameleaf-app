import { readFileSync, readdirSync } from 'node:fs';
import { getClosestAvailableLocale, languageChoices, languageCodeFor, langs, SHIPPED_LANGUAGES } from '$lib/utils/i18n';

describe('i18n', () => {
  describe('language choices (FL-708 B4)', () => {
    it('lists only the shipped languages, each in its own name', () => {
      expect(languageChoices().map((entry) => entry.name)).toEqual([
        'English',
        'Français',
        'Español',
        'Deutsch',
        'Italiano',
        'Português',
        'Nederlands',
        'Polski',
        'Svenska',
        'Dansk',
        'Norsk bokmål',
      ]);
      expect(languageChoices().some((entry) => entry.code === 'dev')).toBe(false);
    });

    it('has a file for every shipped language', () => {
      for (const { code } of SHIPPED_LANGUAGES) {
        expect(
          langs.some((entry) => entry.code === code),
          code,
        ).toBe(true);
      }
    });

    it('has an Assistant product name for every shipped language', () => {
      for (const { code } of SHIPPED_LANGUAGES) {
        const messages = JSON.parse(readFileSync(`../i18n/${code}.json`, 'utf8'));
        expect(messages.frameleaf_assistant_name, code).toEqual(expect.stringContaining('Frameleaf'));
      }
    });

    it('never duplicates shipped languages or adds unshipped or development codes', () => {
      expect(languageChoices('fr')).toHaveLength(SHIPPED_LANGUAGES.length);
      expect(languageChoices('dev')).toHaveLength(SHIPPED_LANGUAGES.length);
      expect(languageChoices('ja')).toHaveLength(SHIPPED_LANGUAGES.length);
      expect(languageChoices('fr-CA', 'fr', 'nb_NO')).toHaveLength(SHIPPED_LANGUAGES.length);
    });

    it('matches regional and underscore tags to shipped language files', () => {
      expect(languageCodeFor('fr')).toBe('fr');
      expect(languageCodeFor('fr-CA')).toBe('fr');
      expect(languageCodeFor('pt_BR')).toBe('pt');
      expect(languageCodeFor('de-AT')).toBe('de');
      expect(languageCodeFor('nb-NO')).toBe('nb-NO');
      expect(languageCodeFor('nb_NO')).toBe('nb-NO');
      expect(languageCodeFor('ja-JP')).toBeUndefined();
      expect(languageCodeFor('xx-YY')).toBeUndefined();
    });
  });

  describe('language files', () => {
    // What each language's bundles hold is checked in frameleaf/message-areas.spec.ts (FL-1797).
    it('offers strictly the 11 shipped language files', () => {
      const codes = readdirSync('../i18n')
        .filter((filename) => /^\w+\.json$/.test(filename))
        .map((filename) => filename.replace('.json', ''))
        .sort();
      expect(codes).toEqual(SHIPPED_LANGUAGES.map(({ code }) => code).sort());
      for (const code of codes) {
        expect(
          langs.some((entry) => entry.code === code),
          `${code}.json is not offered`,
        ).toBe(true);
      }
    });
  });

  describe('getClosestAvailableLocale', () => {
    const allLocales = ['da', 'de', 'en', 'en-US', 'fr', 'nb-NO', 'pt'];

    it('returns undefined on mismatch', () => {
      expect(getClosestAvailableLocale([], allLocales)).toBeUndefined();
      expect(getClosestAvailableLocale(['invalid'], allLocales)).toBeUndefined();
    });

    it('returns the first matching locale', () => {
      expect(getClosestAvailableLocale(['invalid', 'fr', 'de'], allLocales)).toBe('fr');
      expect(getClosestAvailableLocale(['de'], allLocales)).toBe('de');
      expect(getClosestAvailableLocale(['de', 'invalid', 'fr'], allLocales)).toBe('de');
    });

    it('returns the locale for a less specific match', () => {
      expect(getClosestAvailableLocale(['fr-CA'], allLocales)).toBe('fr-CA');
      expect(getClosestAvailableLocale(['fr-CA', 'en'], allLocales)).toBe('fr-CA');
      expect(getClosestAvailableLocale(['pt-BR', 'pt'], allLocales)).toBe('pt-BR');
    });

    it('ignores the locale for a more specific match', () => {
      expect(getClosestAvailableLocale(['nb'], allLocales)).toBeUndefined();
      expect(getClosestAvailableLocale(['nb', 'en-US'], allLocales)).toBe('en-US');
    });

    it('matches underscore-based stored locale codes against normalized locale lists', () => {
      const available = ['de-CH', 'nb-NO', 'pt-BR'];
      expect(getClosestAvailableLocale(['de_CH'], available)).toBe('de_CH');
      expect(getClosestAvailableLocale(['nb_NO'], available)).toBe('nb_NO');
      expect(getClosestAvailableLocale(['pt_BR'], available)).toBe('pt_BR');
    });

    it('preserves the requested region and extensions while falling back through subtags', () => {
      expect(getClosestAvailableLocale(['de_AT_1996'], ['de'])).toBe('de_AT_1996');
      expect(getClosestAvailableLocale(['en-US-u-ca-gregory'], ['en'])).toBe('en-US-u-ca-gregory');
      expect(getClosestAvailableLocale(['fr-CA'], ['fr', 'en'])).toBe('fr-CA');
      expect(getClosestAvailableLocale(['nb'], ['nb-NO'])).toBeUndefined();
    });

    it('keeps caller arrays unchanged and accepts underscore-based availability codes', () => {
      const requested = Object.freeze(['invalid', 'nb-NO']);
      const available = Object.freeze(['nb_NO', 'en']);
      expect(getClosestAvailableLocale(requested, available)).toBe('nb-NO');
      expect(requested).toEqual(['invalid', 'nb-NO']);
      expect(available).toEqual(['nb_NO', 'en']);
    });

    it('retains case sensitivity and empty-segment behavior', () => {
      expect(getClosestAvailableLocale(['EN-us'], ['en'])).toBeUndefined();
      expect(getClosestAvailableLocale(['en--US'], ['en-'])).toBe('en--US');
      expect(getClosestAvailableLocale([''], [''])).toBe('');
    });
  });
});
