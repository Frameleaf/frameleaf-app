import {
  LibraryViewScope,
  SearchMatchKind,
  SearchMatchStatus,
  type EverywhereSearchDto,
  type SearchMatchKindResultDto,
  type SearchMatchDto,
} from '@frameleaf/sdk';
import type { MessageFormatter, Translations } from 'svelte-i18n';
import {
  structuredSearchRequest,
  toSearchDto,
  type DiscoveryFoundIn,
  type DiscoveryQuery,
} from '$lib/components/discovery/query';
import { formatMomentTime } from '$lib/frameleaf/enrichment';
import { MAX_PALETTE_TEXT, withArchivePreference } from '$lib/frameleaf/search-palette';
import { foundInOf, lookIn, searchWords } from '$lib/frameleaf/search-picks';

/** One request to look everywhere, without its page. */
export type EverywhereTerms = Omit<EverywhereSearchDto, 'cursor' | 'language' | 'size'>;

/**
 * The request for a search with words (FL-2484), or null for one that looks somewhere else: only filters,
 * photos like another one, or Boards, which holds more than photos.
 */
export const everywhereTerms = (query: DiscoveryQuery, includeArchived = false): EverywhereTerms | null => {
  const words = searchWords(query).text.slice(0, MAX_PALETTE_TEXT).trim();
  if (!words || query.queryAssetId || query.filter.libraryScope === LibraryViewScope.Design) {
    return null;
  }
  const foundIn = foundInOf(query);
  const { textField: _, ...rest } = lookIn(query, foundIn);
  const { filter, imageEnrichment } = structuredSearchRequest(
    withArchivePreference(toSearchDto({ ...rest, text: '' }), includeArchived),
  );
  return {
    query: words,
    filter,
    withExif: true,
    ...(imageEnrichment && { imageEnrichment }),
    ...(foundIn !== 'all' && { foundIn: [foundIn] }),
  };
};

export const FOUND_IN_LABEL_KEYS: Readonly<Record<DiscoveryFoundIn, Translations>> = {
  all: 'frameleaf_search2_in_everything',
  [SearchMatchKind.Shows]: 'frameleaf_search2_in_shows',
  [SearchMatchKind.Names]: 'frameleaf_look_name_people_pets',
  [SearchMatchKind.Places]: 'places',
  [SearchMatchKind.Text]: 'frameleaf_search2_in_text',
  [SearchMatchKind.Spoken]: 'frameleaf_search2_in_spoken',
  [SearchMatchKind.FileName]: 'frameleaf_search2_in_file_names',
  [SearchMatchKind.Description]: 'frameleaf_search2_descriptions',
  [SearchMatchKind.Camera]: 'frameleaf_search2_in_camera',
};

/** Places to look that are worth choosing before searching; a name or a place is understood by itself. */
export const ONLY_IN: readonly SearchMatchKind[] = [
  SearchMatchKind.Shows,
  SearchMatchKind.Text,
  SearchMatchKind.Spoken,
  SearchMatchKind.FileName,
  SearchMatchKind.Description,
];

/** Where to narrow to: every kind that found something, and the one chosen now. */
export const foundInChoices = (kinds: readonly SearchMatchKindResultDto[], chosen: DiscoveryFoundIn) =>
  kinds.filter(({ kind, count }) => count > 0 || kind === chosen);

/** Whether finding photos by what they show is off, not answering, or as it should be. */
export const showsTrouble = (kinds: readonly SearchMatchKindResultDto[]): 'off' | 'unavailable' | undefined => {
  const status = kinds.find(({ kind }) => kind === SearchMatchKind.Shows)?.status;
  return status === SearchMatchStatus.Off
    ? 'off'
    : status && status !== SearchMatchStatus.Ready
      ? 'unavailable'
      : undefined;
};

const REASONS: readonly SearchMatchKind[] = [
  SearchMatchKind.Spoken,
  SearchMatchKind.Text,
  SearchMatchKind.Places,
  SearchMatchKind.FileName,
  SearchMatchKind.Description,
  SearchMatchKind.Camera,
];

/** Why a photo matched, where looking at it would not say so. Nothing for what it shows or who is in it. */
export const matchReason = (
  $t: MessageFormatter,
  matches: readonly SearchMatchDto[],
  foundIn: DiscoveryFoundIn,
): string => {
  const plain = matches.some(({ kind }) => kind === SearchMatchKind.Shows || kind === SearchMatchKind.Names);
  if (foundIn === 'all' && plain) {
    return '';
  }
  for (const kind of REASONS) {
    const match = (foundIn === 'all' || foundIn === kind) && matches.find((item) => item.kind === kind);
    if (!match) {
      continue;
    }
    if (match.folder) {
      return $t('frameleaf_search2_why_folder', { values: { name: match.folder } });
    }
    if (!match.text) {
      return $t(FOUND_IN_LABEL_KEYS[kind]);
    }
    switch (kind) {
      case SearchMatchKind.Spoken: {
        const at = match.startMs === undefined || match.startMs === null ? '' : `${formatMomentTime(match.startMs)} `;
        return `${at}“${match.text}”`;
      }
      case SearchMatchKind.Text: {
        return $t('frameleaf_search2_why_text', { values: { text: match.text } });
      }
      case SearchMatchKind.Description: {
        return `“${match.text}”`;
      }
      default: {
        return match.text;
      }
    }
  }
  return '';
};
