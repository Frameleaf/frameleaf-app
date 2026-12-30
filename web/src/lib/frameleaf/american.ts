import { locale, t as translate } from 'svelte-i18n';
import { derived } from 'svelte/store';
import { look } from '$lib/frameleaf/look.svelte';
import { american } from '$lib/frameleaf/studio/american-words';

/** What somebody agrees to or confirms is recorded, so it stays word for word as it was written. */
export const AGREED = /(^|[._])(consent|terms|legal|confirm)/;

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
      const key = typeof id === 'object' ? id.id : id;
      if (AGREED.test(key) || !look.isV2 || !$locale?.startsWith('en') || typeof text !== 'string') {
        return text;
      }
      const values = typeof id === 'object' ? id.values : options?.values;
      // One that only chooses between the message's own words ("grey" for "Grey") does not show in the text.
      return Object.values(values ?? {}).some(
        (value) => typeof value === 'string' && text.includes(value) && american(value) !== value,
      )
        ? text
        : american(text);
    }) as typeof $t,
);

/** The same for a word of the app's own that no message holds: the server names a style "Watercolour". */
export const appWord = derived(
  locale,
  ($locale) => (word: string) => (look.isV2 && $locale?.startsWith('en') ? american(word) : word),
);
