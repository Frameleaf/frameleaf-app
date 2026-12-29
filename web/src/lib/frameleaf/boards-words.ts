import type { AlbumResponseDto } from '@frameleaf/sdk';
import { derived, get } from 'svelte/store';
import { page } from '$app/state';
import { t as american } from '$lib/frameleaf/american';
import { boards2 } from '$lib/frameleaf/boards2.svelte';
import { libraryUploadScope } from '$lib/frameleaf/search-context';
import { getFormatter } from '$lib/utils/i18n';

const wordsOf = (key: string) =>
  boards2.parts &&
  page.url &&
  libraryUploadScope(new URL(page.url.href), (page.data as { album?: AlbumResponseDto } | undefined)?.album) ===
    'design'
    ? boards2.parts.COLLECTION_WORDS[key]
    : undefined;

/**
 * `t` for what the Library and Boards share: in 2.0's Boards an album is a collection, so its messages say so
 * (FL-2493). Everywhere else, and in the classic look, the words are the usual ones.
 */
export const t = derived(
  american,
  ($t) =>
    ((id, options) => {
      const words = wordsOf(typeof id === 'object' ? id.id : id);
      if (!words) {
        return $t(id, options);
      }
      return typeof id === 'object' ? $t({ ...id, id: words }) : $t(words, options);
    }) as typeof $t,
);

/** The same outside a component, once the messages are there. */
export const getWords = async () => {
  await getFormatter();
  return get(t);
};
