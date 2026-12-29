/**
 * Settings search (FL-2110): a page is found by its title, its description, the settings on it and
 * the other words people use for them, best match first. `settings-search-words.ts` holds the words;
 * every setting in `setting-words.ts` is found by its label on the page it lives on.
 */
import type { MessageFormatter, Translations } from 'svelte-i18n';
import { PREFERENCE_WORDS, SERVER_WORDS, settingPage } from '$lib/frameleaf/setting-words';
import { backupPageFor, isPlaceArea, type SettingsAreaId } from '$lib/frameleaf/settings-areas';
import { SETTINGS_SEARCH_WORDS, type SearchWords } from '$lib/frameleaf/settings-search-words';

/** Asked only while Cloud Backup is set up, in its own dialog: its page draws no such setting to open at. */
const IN_A_DIALOG = new Set(['frameleafCloud.cloudBackup.target', 'frameleafCloud.cloudBackup.keyMode']);

/** The labelled settings of each page, by `<area>/<section>` (`<area>/` for an area's landing page). */
const LABELLED: ReadonlyMap<string, readonly SearchWords[]> = (() => {
  const pages = new Map<string, SearchWords[]>();
  for (const [kind, table] of [
    ['server', SERVER_WORDS],
    ['preference', PREFERENCE_WORDS],
  ] as const) {
    for (const [path, words] of Object.entries(table)) {
      const page = settingPage(kind, path);
      if (page && !IN_A_DIALOG.has(path)) {
        const key = `${page.area}/${page.section ?? ''}`;
        pages.set(key, [...(pages.get(key) ?? []), { name: words.label, server: kind === 'server' }]);
      }
    }
  }
  return pages;
})();

/**
 * The settings search finds a page by. A server setting on a page every account has is drawn for
 * administrators alone, so nobody else is sent to it.
 */
export const searchWordsFor = (area: SettingsAreaId, section: string | undefined, isAdmin: boolean): SearchWords[] => {
  // A backup page is listed by its old address and drawn at its place under Backup.
  const backupPage = area === 'backups' ? undefined : backupPageFor(area, section);
  return [
    ...(SETTINGS_SEARCH_WORDS[`${area}/${section ?? ''}`] ?? SETTINGS_SEARCH_WORDS[section ?? ''] ?? []),
    ...(LABELLED.get(backupPage ? `backups/${backupPage}` : `${area}/${section ?? ''}`) ?? []),
  ].filter(({ server }) => isAdmin || !server);
};

const isWordCharacter = (character: string | undefined) => character !== undefined && /[\p{L}\p{N}]/u.test(character);

/** Both apostrophes are the same key to whoever types one. */
const plain = (text: string) => text.trim().toLowerCase().replaceAll('’', "'");

/** How well a phrase answers the query: 0 is the phrase itself, then a whole word, the start of one, part of one. */
const closeness = (phrase: string, needle: string): number | undefined => {
  const text = plain(phrase);
  if (text === needle) {
    return 0;
  }
  let best: number | undefined;
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    const starts = !isWordCharacter(text[at - 1]);
    const ends = !isWordCharacter(text[at + needle.length]);
    best = Math.min(best ?? 3, starts ? (ends ? 1 : 2) : 3);
  }
  return best;
};

/** Rank by closeness for a page's title, a setting on it, and its description. Lower is better. */
const TITLE = [0, 2, 3, 7];
const SETTING = [1, 4, 5, 8];
const DESCRIPTION = [6, 6, 6, 9];

export type SearchablePage = { area: SettingsAreaId; section?: string; title: string; subtitle: string; was?: string };
/** `setting` is the label of the setting that matched, as its page draws it. */
export type FoundPage<T> = T & { setting?: string };

/** The pages that answer a query, best first; pages that answer it equally well keep their order. */
export const searchSettings = <T extends SearchablePage>(
  $t: MessageFormatter,
  pages: readonly T[],
  query: string,
  isAdmin: boolean,
): FoundPage<T>[] => {
  const needle = plain(query);
  if (!needle) {
    return [];
  }
  return pages
    .flatMap((page) => {
      let rank = Infinity;
      let setting: string | undefined;
      const consider = (phrase: string, ranks: readonly number[], name?: string) => {
        const close = closeness(phrase, needle);
        if (close !== undefined && ranks[close] < rank) {
          rank = ranks[close];
          setting = name;
        }
      };
      consider(page.title, TITLE);
      if (page.was) {
        consider(page.was, TITLE);
      }
      for (const { name, words } of searchWordsFor(page.area, page.section, isAdmin)) {
        const label = name && $t(name);
        for (const phrase of [label ?? '', ...(words ? $t(words).split(',') : [])]) {
          consider(phrase, SETTING, label);
        }
      }
      consider(page.subtitle, DESCRIPTION);
      // "trash" is asked in Settings to change how long things are kept, so a place comes after the settings for it.
      return Number.isFinite(rank)
        ? [{ page: { ...page, setting }, rank: rank + (isPlaceArea(page.area) ? 2 : 0) }]
        : [];
    })
    .sort((a, b) => a.rank - b.rank)
    .map(({ page }) => page);
};

/** The words "No settings found" may suggest, in the order it tries them (FL-2244). */
export const SEARCH_HINT_WORDS = [
  'face',
  'backup',
  'oauth',
  'transcoding',
  'originals',
  'password',
  'language',
  'api_key',
] as const;

/**
 * FL-2244: the words "No settings found" suggests are only those that find a page for this account,
 * so a member is never sent to "OAuth" or "transcoding", which only an administrator can find.
 */
export const searchHintWords = <T extends SearchablePage>(
  $t: MessageFormatter,
  pages: readonly T[],
  isAdmin: boolean,
  limit = 5,
): string[] =>
  SEARCH_HINT_WORDS.map((word) => $t(`frameleaf_cc_search_word_${word}` as Translations))
    .filter((word) => searchSettings($t, pages, word, isAdmin).length > 0)
    .slice(0, limit);
