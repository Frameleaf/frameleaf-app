import { locale, type Translations } from 'svelte-i18n';
import { derived } from 'svelte/store';
import { t } from '$lib/frameleaf/american';

const SMALL = new Set('a an and as at by for from in into of on or the to with'.split(' '));

/** A capital on each word, except a small joining word in the middle and words that have capitals already. */
export const menuCase = (text: string) =>
  text
    .split(' ')
    .map((word, index, words) =>
      (index > 0 && index < words.length - 1 && SMALL.has(word)) || !/^[“‘(]?\p{Ll}[^\p{Lu}]*$/u.test(word)
        ? word
        : word.replace(/\p{Ll}/u, (letter) => letter.toUpperCase()),
    )
    .join(' ');

/**
 * `$t` for a choice in a 2.0 menu, which takes capitals in English; buttons do not (owner, 2026-12-27). Other languages
 * keep their own sentence case, and a name in the choice stays as its owner wrote it.
 */
export const menuName = derived(
  [t, locale],
  ([$t, $locale]) =>
    (key: Translations, options?: { values: Record<string, string | number> }): string => {
      if (!$locale?.startsWith('en') || !options) {
        return $locale?.startsWith('en') ? menuCase($t(key)) : $t(key, options);
      }
      const names = Object.values(options.values);
      const values = Object.fromEntries(
        Object.entries(options.values).map(([id, value], index) => [
          id,
          typeof value === 'string' ? `\u{E000}${index}\u{E001}` : value,
        ]),
      );
      return menuCase($t(key, { values })).replaceAll(/\u{E000}(\d+)\u{E001}/gu, (_, index) =>
        String(names[Number(index)]),
      );
    },
);
