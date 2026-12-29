import { AssetTypeEnum, SearchMatchKind, type SearchFilter } from '@frameleaf/sdk';
import type { MessageFormatter } from 'svelte-i18n';
import {
  activeFilterFields,
  ENRICHMENT_FIELD,
  withoutDiscoveryFilter,
  type DiscoveryFoundIn,
  type DiscoveryQuery,
} from '$lib/components/discovery/query';
import { formatDate } from '$lib/frameleaf/date-format';
import { describeFilterField, MEDIA_TYPE_LABEL_KEYS } from '$lib/frameleaf/library-filters';
import { discoveryContextChips, withoutDiscoveryContext } from '$lib/frameleaf/search-chips';
import { modernEnrichment } from '$lib/frameleaf/search-enrichment';
import { chipValueLabel, describeFilterChips } from '$lib/frameleaf/search-filter-chips';
import {
  compilePaletteQuery,
  excludedWordToken,
  fold,
  parseSearchInput,
  readExcludedWords,
  readPaletteState,
  withExcludedWords,
  type PaletteCatalog,
  type PaletteMode,
} from '$lib/frameleaf/search-palette';

/**
 * Frameleaf 2.0 search (FL-2484), after the prototype's `look2/search2.mjs`: a search is text plus a
 * list of picks, each looked for or left out, shown as one label each. Every pick is an ordinary
 * `SearchFilter` condition, so links, saved searches and smart albums need nothing new.
 */

export type Picks = { all: string[]; any: string[]; none: string[] };
type Group = keyof Picks;
const GROUPS: readonly Group[] = ['all', 'any', 'none'];

/** Conditions written as any / all / none lists. */
const LIST_FIELDS: ReadonlySet<string> = new Set([
  'personIds',
  'petIds',
  'personCategoryIds',
  'tagIds',
  'albumIds',
  'albumSubtreeIds',
  'landmarkIds',
  'namedPlaceIds',
  'mediaKinds',
  'descriptionStatus',
  'sensitivity',
]);
/** Conditions on one value each photo has. */
const VALUE_FIELDS: ReadonlySet<string> = new Set([
  'city',
  'state',
  'country',
  'community',
  'make',
  'model',
  'lensModel',
  'type',
  'visibility',
]);
/** Picking two of these asks for a photo of both; two of anything else asks for either one. */
const TOGETHER: ReadonlySet<string> = new Set(['personIds', 'petIds', 'tagIds']);
const AS_GROUP: Readonly<Record<string, Group>> = { eq: 'any', in: 'any', ne: 'none', notIn: 'none' };

type Condition = Record<string, unknown>;
const conditionOf = (filter: SearchFilter, field: string) =>
  (filter as Record<string, unknown>)[field] as Condition | undefined;

/** Whether a condition is only picks. Any other (a "contains", a value that is not set) keeps its own label. */
export const canPick = (field: string, condition: unknown): boolean => {
  if (!condition || typeof condition !== 'object') {
    return false;
  }
  const isList = LIST_FIELDS.has(field);
  return (
    (isList || VALUE_FIELDS.has(field)) &&
    Object.entries(condition).every(
      ([key, value]) =>
        (isList ? GROUPS.includes(key as Group) : Object.hasOwn(AS_GROUP, key)) &&
        [value].flat().every((item) => typeof item === 'string'),
    )
  );
};

export const picksOf = (filter: SearchFilter, field: string): Picks => {
  const picks: Picks = { all: [], any: [], none: [] };
  const condition = conditionOf(filter, field);
  if (canPick(field, condition)) {
    for (const [key, value] of Object.entries(condition!)) {
      picks[LIST_FIELDS.has(field) ? (key as Group) : AS_GROUP[key]].push(...([value].flat() as string[]));
    }
  }
  return picks;
};

export const withCondition = (filter: SearchFilter, field: string, condition: unknown): SearchFilter => {
  const next: Record<string, unknown> = { ...filter };
  if (condition && Object.keys(condition).length > 0) {
    next[field] = condition;
  } else {
    delete next[field];
  }
  return next as SearchFilter;
};

const withPicks = (filter: SearchFilter, field: string, picks: Picks): SearchFilter => {
  const used = GROUPS.map((group) => [group, picks[group]] as const).filter(([, values]) => values.length > 0);
  if (LIST_FIELDS.has(field)) {
    return withCondition(filter, field, Object.fromEntries(used));
  }
  return withCondition(
    filter,
    field,
    Object.fromEntries(
      used.map(([group, values]) =>
        group === 'none'
          ? values.length > 1
            ? ['notIn', values]
            : ['ne', values[0]]
          : values.length > 1
            ? ['in', values]
            : ['eq', values[0]],
      ),
    ),
  );
};

/** Looks for one value, leaves it out, or (null) forgets it. "with" joins however the others were picked. */
export const pick = (
  filter: SearchFilter,
  field: string,
  value: string,
  how: 'with' | 'any' | 'all' | 'none' | null,
): SearchFilter => {
  const picks = picksOf(filter, field);
  for (const group of GROUPS) {
    picks[group] = picks[group].filter((item) => item !== value);
  }
  if (how) {
    const joins = picks.any.length > 0 ? 'any' : picks.all.length > 0 || TOGETHER.has(field) ? 'all' : 'any';
    picks[how === 'with' ? joins : how].push(value);
  }
  return withPicks(filter, field, picks);
};

/** Everyone together, or any of them. */
export const pickTogether = (filter: SearchFilter, field: string, together: boolean): SearchFilter => {
  const { all, any, none } = picksOf(filter, field);
  const everyone = [...all, ...any];
  return withPicks(filter, field, { all: together ? everyone : [], any: together ? [] : everyone, none });
};

/**
 * Adds one filter to another: people, places, tags and so on join up. Of anything else, such as dates, a new
 * bound joins those it does not repeat.
 */
export const mergeFilters = (before: SearchFilter, after: SearchFilter): SearchFilter => {
  let next = { ...before };
  for (const [field, condition] of Object.entries(after)) {
    const earlier = conditionOf(before, field);
    if (!canPick(field, earlier) || !canPick(field, condition)) {
      next = { ...next, [field]: Array.isArray(condition) ? condition : { ...earlier, ...(condition as object) } };
      continue;
    }
    const picks = picksOf(after, field);
    for (const group of GROUPS) {
      for (const value of picks[group]) {
        next = pick(next, field, value, group === 'none' ? 'none' : group === 'any' ? 'any' : 'with');
      }
    }
  }
  return next;
};

/* -------------------------------------------------------------------------- */
/* Where the words are looked for                                               */
/* -------------------------------------------------------------------------- */

const FALLBACK_MODES: Readonly<Record<DiscoveryFoundIn, PaletteMode>> = {
  all: 'smart',
  [SearchMatchKind.Shows]: 'smart',
  [SearchMatchKind.Names]: 'smart',
  [SearchMatchKind.Places]: 'smart',
  [SearchMatchKind.Camera]: 'smart',
  [SearchMatchKind.Text]: 'ocr',
  [SearchMatchKind.Spoken]: 'speech',
  [SearchMatchKind.FileName]: 'originalFileName',
  [SearchMatchKind.Description]: 'description',
};

/** Where a query looks, in 2.0's words. A link that names no place says it with its mode. */
export const foundInOf = (query: DiscoveryQuery): DiscoveryFoundIn => {
  if (query.foundIn) {
    return query.foundIn;
  }
  if (!searchWords(query).text) {
    // Only filters, or nothing: whatever words are added next are looked for everywhere.
    return 'all';
  }
  const { mode } = readPaletteState(query);
  switch (mode) {
    case 'speech': {
      return SearchMatchKind.Spoken;
    }
    case 'ocr': {
      return SearchMatchKind.Text;
    }
    case 'description': {
      return SearchMatchKind.Description;
    }
    case 'originalFileName':
    case 'originalPath': {
      return SearchMatchKind.FileName;
    }
    default: {
      return 'all';
    }
  }
};

/** The words of a query and the words it leaves out, whichever way they were stored. */
export const searchWords = (query: DiscoveryQuery): { text: string; excluded: string[]; base: DiscoveryQuery } => {
  const { filter, words } = readExcludedWords(query.filter);
  const { input, mode, base } = readPaletteState({ ...query, filter });
  const excluded = uniqueWords(words);
  if (mode === 'originalPath' && input.includes('/') && !query.foundIn) {
    // An older link's full path: no file or folder name has a slash in it, so it stays a condition of its own.
    const originalPath = { ...conditionOf(base.filter, 'originalPath'), like: input };
    return { text: '', excluded, base: { ...base, mode: 'text', filter: { ...base.filter, originalPath } } };
  }
  return { text: input, excluded, base };
};

const uniqueWords = (words: readonly string[]) => [...new Map(words.map((word) => [fold(word), word])).values()];

/** The words of a search it has no room to leave out: a filter holds two (`withExcludedWords`). */
export const beyondExcluded = (base: DiscoveryQuery, excluded: readonly string[]): string[] =>
  withExcludedWords(base.filter, uniqueWords(excluded)).left;

/** The same search with other words, a filter, or another place to look. */
export const buildSearch = (
  base: DiscoveryQuery,
  words: { text: string; excluded?: string[] },
  foundIn: DiscoveryFoundIn,
): DiscoveryQuery => {
  const mode = FALLBACK_MODES[foundIn];
  const asked = uniqueWords(words.excluded ?? []);
  // One too many is refused where it is typed; here it must not become a word to look for.
  const refused = beyondExcluded(base, asked);
  const parsed = {
    text: words.text,
    filter: {},
    excludedWords: asked.filter((word) => !refused.includes(word)),
  };
  // Only "All text" can be refused, and no place here is that.
  const query = compilePaletteQuery(base, parsed, mode)!;
  if (query.text) {
    query.foundIn = foundIn;
  } else {
    // Only filters: nothing to look for, so an ordinary filtered library.
    delete query.foundIn;
    delete query.textField;
    query.mode = 'text';
  }
  return query;
};

export const lookIn = (query: DiscoveryQuery, foundIn: DiscoveryFoundIn): DiscoveryQuery => {
  const { text, excluded, base } = searchWords(query);
  return buildSearch(base, { text, excluded }, foundIn);
};

/* -------------------------------------------------------------------------- */
/* What was typed                                                               */
/* -------------------------------------------------------------------------- */

const span = (year: number, month: number, months: number) => ({
  gte: new Date(Date.UTC(year, month, 1)).toISOString(),
  lt: new Date(Date.UTC(year, month + months, 1)).toISOString(),
});

export type Season = 'spring' | 'summer' | 'fall' | 'winter';
const SEASON_STARTS: Readonly<Record<Season, number>> = { spring: 2, summer: 5, fall: 8, winter: 11 };
const SEASONS = Object.keys(SEASON_STARTS) as Season[];

/** The words the box understands, in the person's own language. */
export type SearchWords = {
  /** "Summer". */
  season: (season: Season) => string;
  /** "last summer". */
  lastSeason: (season: Season) => string;
  /** "Videos". */
  videos: string;
  locale?: string;
};

const EDGE = String.raw`[^\p{L}\p{N}]`;
const escaped = (words: string) => words.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

/** Takes one phrase out of folded text and its original, or null when it is not there as whole words. */
const takeOut = (text: string, phrase: string): string | null => {
  const wanted = fold(phrase).trim();
  // Folding can change how long a text is; only then is the original out of step, and the phrase stays typed.
  const folded = fold(text);
  if (!wanted || folded.length !== text.length) {
    return null;
  }
  const match = new RegExp(`(^|${EDGE})(${escaped(wanted)})(?=$|${EDGE})`, 'u').exec(folded);
  if (!match) {
    return null;
  }
  const start = match.index + match[1].length;
  return `${text.slice(0, start)} ${text.slice(start + match[2].length)}`;
};

const monthNames = (locale?: string) =>
  Array.from({ length: 12 }, (_, month) =>
    formatDate(Date.UTC(2024, month, 1), { month: 'long', timeZone: 'UTC' }, locale),
  );

const readDate = (
  text: string,
  words: SearchWords,
  now: Date,
): { text: string; condition: { gte: string; lt: string } } | null => {
  for (const season of SEASONS) {
    const rest = takeOut(text, words.lastSeason(season));
    if (rest !== null) {
      let year = now.getUTCFullYear();
      // The latest one that is over.
      while (Date.UTC(year, SEASON_STARTS[season] + 3, 1) > now.getTime()) {
        year -= 1;
      }
      return { text: rest, condition: span(year, SEASON_STARTS[season], 3) };
    }
  }
  const year = /(?:^|\s)((?:1[89]|20)\d{2})(?=$|[\s,.])/.exec(text)?.[1];
  if (!year) {
    return null;
  }
  const named = [
    ...SEASONS.map((season) => ({ name: words.season(season), start: SEASON_STARTS[season], months: 3 })),
    ...monthNames(words.locale).map((name, start) => ({ name, start, months: 1 })),
  ];
  for (const { name, start, months } of named) {
    const rest = takeOut(text, `${name} ${year}`);
    if (rest !== null) {
      return { text: rest, condition: span(Number(year), start, months) };
    }
  }
  return { text: takeOut(text, year) ?? text, condition: span(Number(year), 0, 12) };
};

/** Every name that can be searched for, longest first so "Lake Louise" is found before "Louise". */
const namesIn = (catalog: PaletteCatalog) => {
  const names = new Map<string, { field: string; name: string; values: string[] }>();
  const add = (field: string, name: string, value: string) => {
    const folded = fold(name).trim();
    if (folded.length < 2) {
      return;
    }
    const known = names.get(folded);
    if (!known) {
      names.set(folded, { field, name, values: [value] });
    } else if (known.field === field && !known.values.includes(value)) {
      // Two people of one name: either of them.
      known.values.push(value);
    }
  };
  for (const { id, name } of catalog.people) {
    add('personIds', name ?? '', id);
  }
  for (const { id, name } of catalog.namedPlaces ?? []) {
    add('namedPlaceIds', name, id);
  }
  for (const { value } of catalog.places) {
    add('city', value, value);
  }
  return [...names.values()].sort((a, b) => b.name.length - a.name.length);
};

/**
 * Turns what was typed into words and a filter. Looking everywhere, names, places and dates are
 * understood; looking in one place, only typed shortcuts such as `person:Jamie` are.
 * A name typed alone stays words: everywhere finds that person, and also what else is called that.
 * ponytail: "photos of" and the joining words are dropped in English only; elsewhere they are searched for.
 */
export const understand = (
  input: string,
  catalog: PaletteCatalog,
  words: SearchWords,
  foundIn: DiscoveryFoundIn = 'all',
  now = new Date(),
): { text: string; filter: SearchFilter; excluded: string[] } => {
  const parsed = parseSearchInput(input, catalog);
  const excluded = parsed.excludedWords ?? [];
  // Words in quotes are to be found as they are.
  if (foundIn !== 'all' || parsed.text.includes('"')) {
    return { text: parsed.text.trim(), filter: parsed.filter, excluded };
  }
  let filter: SearchFilter = {};
  let text = parsed.text.replace(/^\s*(?:photos?|pictures?|pics?)\s+of\s+/i, '').trim();
  const date = readDate(text, words, now);
  if (date) {
    text = date.text;
    filter = { localDateTime: date.condition };
  }
  const names = namesIn(catalog);
  const alone = fold(text).trim();
  if (date || names.every(({ name }) => fold(name).trim() !== alone)) {
    for (const { field, name, values } of names) {
      const rest = takeOut(text, name);
      if (rest !== null) {
        text = rest;
        for (const value of values) {
          filter = pick(filter, field, value, values.length > 1 ? 'any' : 'with');
        }
      }
    }
  }
  const videos = Object.keys(filter).length > 0 || text.trim().includes(' ') ? takeOut(text, words.videos) : null;
  if (videos !== null) {
    text = videos;
    filter = { ...filter, type: { eq: AssetTypeEnum.Video } };
  }
  text = text.replaceAll(/\s+/g, ' ').trim();
  if (Object.keys(filter).length > 0) {
    text = text
      .replace(/^(?:(?:of|at|in|on|by|and|with|from|the|a|an)(?:\s+|$))+/i, '')
      .replace(/(?:(?:^|\s+)(?:of|at|in|on|by|and|with|from|the))+$/i, '')
      .trim();
  }
  return { text, filter: mergeFilters(filter, parsed.filter), excluded };
};

/** A question goes to Ask, when Ask is there; everything else is a search. */
export const isQuestion = (text: string) =>
  /[?？؟]\s*$/.test(text) || /^\s*(?:who|what|when|where|which|why|how)\b/i.test(text);

/* -------------------------------------------------------------------------- */
/* Labels                                                                       */
/* -------------------------------------------------------------------------- */

export type SearchLabel = {
  key: string;
  field?: string;
  value?: string;
  label: string;
  exclude: boolean;
  /** The search without it. */
  remove: DiscoveryQuery;
  /** The search leaving it out instead, or looking for it again. Absent where that makes no sense. */
  flip?: DiscoveryQuery;
};

export type LabelOptions = {
  nameFor?: (field: string, id: string) => string | undefined;
  locale?: string;
  words: SearchWords;
};

/** A date range as people say it: 2026, August 2026, Summer 2026. Null when it is none of these. */
export const dateName = (condition: unknown, { words, locale }: Pick<LabelOptions, 'words' | 'locale'>) => {
  const { gte, lt, ...rest } = (condition ?? {}) as { gte?: string; lt?: string };
  if (!gte || !lt || Object.keys(rest).length > 0) {
    return null;
  }
  const [from, to] = [new Date(gte), new Date(lt)];
  const starts = (date: Date) => date.getTime() === Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  if (!starts(from) || !starts(to)) {
    return null;
  }
  const months = (to.getUTCFullYear() - from.getUTCFullYear()) * 12 + to.getUTCMonth() - from.getUTCMonth();
  const say = (options: Intl.DateTimeFormatOptions) => formatDate(from, { timeZone: 'UTC', ...options }, locale);
  if (months === 12 && from.getUTCMonth() === 0) {
    return say({ year: 'numeric' });
  }
  if (months === 1) {
    return say({ month: 'long', year: 'numeric' });
  }
  const season = SEASONS.find((name) => SEASON_STARTS[name] === from.getUTCMonth());
  return months === 3 && season ? `${words.season(season)} ${say({ year: 'numeric' })}` : null;
};

/** One value as its label says it. */
export const pickLabel = ($t: MessageFormatter, field: string, value: string, options: LabelOptions): string =>
  field === 'type' && Object.hasOwn(MEDIA_TYPE_LABEL_KEYS, value)
    ? $t(MEDIA_TYPE_LABEL_KEYS[value])
    : chipValueLabel($t, field, value, options);

const fieldLabel = ($t: MessageFormatter, query: DiscoveryQuery, field: string, options: LabelOptions): string => {
  const condition = conditionOf(query.filter, field);
  if (field === 'localDateTime' || field === 'takenAt') {
    const name = dateName(condition, options);
    if (name) {
      return name;
    }
  }
  const said = describeFilterField(query, field);
  if (said?.detailText && !said.negated && said.detailText.key !== 'no') {
    return $t(said.detailText.key, { values: said.detailText.values });
  }
  return describeFilterChips($t, query, options, [field])[0]?.label ?? field;
};

/** What a search asks for, one label each: its filters in the order they were added, then its words. */
export const searchLabels = ($t: MessageFormatter, input: DiscoveryQuery, options: LabelOptions): SearchLabel[] => {
  const query = modernEnrichment(input);
  const { text, excluded, base } = searchWords(query);
  const foundIn = foundInOf(query);
  const active = new Set(activeFilterFields(base));
  /** Leaves this word out instead, where there is room for one more. */
  const leavingOut = (word: string) => {
    const next = [...excluded, word];
    return beyondExcluded(base, next).length === 0 ? withWords('', next) : undefined;
  };
  const withFilter = (filter: SearchFilter) => buildSearch({ ...base, filter }, { text, excluded }, foundIn);
  const withWords = (next: string, left: string[]) => buildSearch(base, { text: next, excluded: left }, foundIn);
  // Photos like another one, or one shared space.
  const labels: SearchLabel[] = discoveryContextChips({ ...base, text: '' }).map(({ key, labelKey }) => ({
    key,
    label: $t(labelKey),
    exclude: false,
    remove: buildSearch(withoutDiscoveryContext(base, key), { text, excluded }, foundIn),
  }));
  for (const field of [...Object.keys(base.filter), ENRICHMENT_FIELD]) {
    if (!active.has(field)) {
      continue;
    }
    const condition = conditionOf(base.filter, field);
    if (canPick(field, condition)) {
      const picks = picksOf(base.filter, field);
      for (const group of GROUPS) {
        for (const value of picks[group]) {
          labels.push({
            key: `${field}:${value}`,
            field,
            value,
            label: pickLabel($t, field, value, options),
            exclude: group === 'none',
            remove: withFilter(pick(base.filter, field, value, null)),
            flip: withFilter(pick(base.filter, field, value, group === 'none' ? 'with' : 'none')),
          });
        }
      }
      continue;
    }
    const yesNo = typeof condition?.eq === 'boolean';
    labels.push({
      key: field,
      field,
      label: fieldLabel($t, base, field, options),
      exclude: false,
      remove: buildSearch(withoutDiscoveryFilter(base, field), { text, excluded }, foundIn),
      ...(yesNo && { flip: withFilter(withCondition(base.filter, field, { eq: !condition?.eq })) }),
    });
  }
  if (text) {
    const single = !/\s/.test(text.replaceAll(/^"[^"]*"$/g, 'x'));
    labels.push({
      key: 'text',
      label: `“${text.replaceAll('"', '')}”`,
      exclude: false,
      remove: withWords('', excluded),
      flip: single ? leavingOut(text.replaceAll('"', '')) : undefined,
    });
  }
  for (const word of excluded) {
    const left = excluded.filter((item) => item !== word);
    labels.push({
      key: `not:${word}`,
      label: `“${word}”`,
      exclude: true,
      remove: withWords(text, left),
      flip: withWords([text, excludedWordToken(word).slice(1)].join(' ').trim(), left),
    });
  }
  return labels;
};
