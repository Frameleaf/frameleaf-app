import { locale, t as translate } from 'svelte-i18n';
import { derived } from 'svelte/store';
import { look } from '$lib/frameleaf/look.svelte';

const WORDS: readonly [RegExp, string][] = [
  [/(c)olour/gi, 'olor'],
  [/(f)avourit/gi, 'avorit'],
  [/(c)ancelled/gi, 'anceled'],
  [/\b(c)entre\b/gi, 'enter'],
];
const american = (text: string) => {
  for (const [british, word] of WORDS) {
    text = text.replace(british, (_, first: string) => first + word);
  }
  return text;
};

/**
 * `t`, spelled the American way in Frameleaf 2.0 (owner, 2026-12-27), for the pages whose words came from the classic
 * look, which keeps them as they are. A text that holds somebody's own word ("Favourites 2024") is left alone.
 */
// ponytail: goes away with the classic look, when en.json itself can be respelled.
export const t = derived(
  [translate, locale],
  ([$t, $locale]) =>
    ((id, options) => {
      const text = $t(id, options);
      if (!look.isV2 || !$locale?.startsWith('en') || typeof text !== 'string') {
        return text;
      }
      const values = typeof id === 'object' ? id.values : options?.values;
      return Object.values(values ?? {}).some((value) => typeof value === 'string' && american(value) !== value)
        ? text
        : american(text);
    }) as typeof $t,
);
