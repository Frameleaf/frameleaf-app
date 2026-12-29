import type { MessageFormatter, Translations } from 'svelte-i18n';
import { getFormatter } from '$lib/utils/i18n';

/** What a message says in 2.0's Boards instead, where an album is a collection; undefined for the usual words. */
type WordOf = (key: string) => Translations | undefined;

let boardsWordOf: WordOf | undefined;
/** Boards brings its words when it opens (`boards2.load()`), so a page that never shows it does not carry them. */
export const setBoardsWords = (wordOf: WordOf) => (boardsWordOf = wordOf);

export const inWords = ($t: MessageFormatter, wordOf = boardsWordOf) =>
  ((id, options) => {
    const words = wordOf?.(typeof id === 'object' ? id.id : id);
    if (!words) {
      return $t(id, options);
    }
    return typeof id === 'object' ? $t({ ...id, id: words }) : $t(words, options);
  }) as MessageFormatter;

/** `t` of `boards-words.ts` outside a component, once the messages are there. */
export const getWords = async () => inWords(await getFormatter());
