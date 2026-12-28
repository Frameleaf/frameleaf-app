import type { AssistantPlanFilters } from 'src/dtos/assistant.dto.js';
import { AssetType } from 'src/enum.js';

/**
 * FL-2113: what the Ask Search rules read from a question without a model. Every rule takes the words it
 * understood out of the question, so what is left is what nothing explained: only that is searched by how
 * photos look, and a question that was understood completely is an exact search.
 */

export const foldText = (value: string) =>
  value
    .normalize('NFD')
    .replaceAll(/\p{Diacritic}/gu, '')
    .toLowerCase();

/** A word as it is compared: folded, without the punctuation around it or a possessive. */
const wordKey = (word: string) =>
  foldText(word)
    .replaceAll('’', "'")
    .replaceAll(/^[^\p{L}\p{N}★]+|[^\p{L}\p{N}★+]+$/gu, '')
    .replace(/'s$/, '');

/** Words that say nothing about a photo on their own. */
const FILLER = new Set(
  (
    'a an the and or everything anything of in on at by to from for with near around during between my our your me i we us his her their ' +
    'is are was were be been that this these those some any all every show find get give see look search looking ' +
    'please can could pull up open bring display list tell you want need what which who when where taken took have has had there here it its do did ' +
    'photo photos picture pictures pic pics image images shot shots item items stuff thing things library album albums'
  ).split(' '),
);

export class AskWords {
  private words: { text: string; key: string }[];
  /** The question says "album", so a one-word album name in it is meant as one. */
  readonly asksForAlbum: boolean;

  constructor(query: string) {
    this.words = query
      .split(/\s+/)
      .map((text) => ({ text, key: wordKey(text) }))
      .filter(({ key }) => key);
    this.asksForAlbum = this.words.some(({ key }) => key === 'album');
  }

  /** The first match of `pattern` in the folded words; the words it touches are taken out. */
  take(pattern: RegExp): RegExpMatchArray | undefined {
    const match = this.words
      .map(({ key }) => key)
      .join(' ')
      .match(pattern);
    if (!match?.[0]) {
      return;
    }
    const start = match.index!;
    const end = start + match[0].length;
    let offset = 0;
    this.words = this.words.filter(({ key }) => {
      const from = offset;
      offset += key.length + 1;
      return from + key.length <= start || from >= end;
    });
    return match;
  }

  /** Takes a name out when all of its words are here, side by side. `accept` may refuse where it stands. */
  takeName(name: string, accept: (found: { before?: string; text: string }) => boolean = () => true): boolean {
    const keys = name
      .split(/\s+/)
      .map((word) => wordKey(word))
      .filter(Boolean);
    if (keys.length === 0) {
      return false;
    }
    const at = this.words.findIndex((_, index) => keys.every((key, step) => this.words[index + step]?.key === key));
    if (at === -1 || !accept({ before: this.words[at - 1]?.key, text: this.words[at].text })) {
      return false;
    }
    this.words.splice(at, keys.length);
    return true;
  }

  /** The words that still say something. */
  get content(): string[] {
    return this.words.filter(({ key }) => !FILLER.has(key)).map(({ text }) => text);
  }

  /** What is left as a phrase, without the empty words around it: "Emma by the red barn" leaves "red barn". */
  get phrase(): string {
    const first = this.words.findIndex(({ key }) => !FILLER.has(key));
    const last = this.words.findLastIndex(({ key }) => !FILLER.has(key));
    return first === -1
      ? ''
      : this.words
          .slice(first, last + 1)
          .map(({ text }) => text)
          .join(' ')
          .replaceAll(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  }
}

export type AskDateRange = { after?: Date; before?: Date };

const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];
const MONTH = MONTHS.join('|');
const YEAR = String.raw`(?:19|20)\d{2}`;
// ponytail: northern seasons; ask the person's hemisphere if a southern library reports it
const SEASON_START: Record<string, number> = { spring: 2, summer: 5, autumn: 8, fall: 8, winter: 11 };

const day = (year: number, month: number, date: number) => new Date(Date.UTC(year, month, date));
const endOfDay = (value: Date) => new Date(value.getTime() + 24 * 60 * 60 * 1000 - 1);
const wholeMonths = (year: number, month: number, count = 1): AskDateRange => ({
  after: day(year, month, 1),
  before: endOfDay(day(year, month + count, 0)),
});

/** The dates a question names: a relative day, week, month, season or year, a named month or a year. */
export const takeAskDates = (words: AskWords, now = new Date()): AskDateRange | undefined => {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const today = day(year, month, now.getUTCDate());
  const daysAgo = (count: number) => day(year, month, now.getUTCDate() - count);

  const relative = words.take(
    /\b(?:(?:from|in|during) )?(?:the )?(today|yesterday|(this|last) (week|month|year|spring|summer|autumn|fall|winter))\b/,
  );
  if (relative) {
    const [, phrase, which, unit] = relative;
    const last = which === 'last';
    if (phrase === 'today') return { after: today, before: endOfDay(today) };
    if (phrase === 'yesterday') return { after: daysAgo(1), before: endOfDay(daysAgo(1)) };
    if (unit === 'week') {
      const start = daysAgo(today.getUTCDay() + (last ? 7 : 0));
      return { after: start, before: endOfDay(last ? daysAgo(today.getUTCDay() + 1) : today) };
    }
    if (unit === 'month') {
      return last ? wholeMonths(year, month - 1) : { after: day(year, month, 1), before: endOfDay(today) };
    }
    if (unit === 'year') {
      return last ? wholeMonths(year - 1, 0, 12) : { after: day(year, 0, 1), before: endOfDay(today) };
    }
    // "last" is the most recent season that has ended; "this" is the one going on, or the next one of this year
    let start = year;
    const range = () => wholeMonths(start, SEASON_START[unit], 3);
    if (last) {
      while (range().before! >= now) start--;
    } else if (unit === 'winter' && month < 2) {
      start--;
    }
    return range();
  }

  const open = words.take(new RegExp(String.raw`\b(before|after|since) (?:(${MONTH}) )?(${YEAR})\b`));
  if (open) {
    const at = day(Number(open[3]), open[2] ? MONTHS.indexOf(open[2]) : 0, 1);
    return open[1] === 'before' ? { before: at } : { after: at };
  }

  const season = words.take(
    new RegExp(String.raw`\b(?:(?:from|in|during) )?(?:the )?(spring|summer|autumn|fall|winter) (?:of )?(${YEAR})\b`),
  );
  if (season) {
    return wholeMonths(Number(season[2]), SEASON_START[season[1]], 3);
  }

  const dated = words.take(new RegExp(String.raw`\b(?:(?:from|in|during) )?(${MONTH}) (?:of )?(${YEAR})\b`));
  if (dated) {
    return wholeMonths(Number(dated[2]), MONTHS.indexOf(dated[1]));
  }

  // "may" and "march" are also ordinary words, so on their own they need "in", "from" or "during"
  const named = words.take(
    new RegExp(String.raw`\b(?:(?:from|in|during) (${MONTH})|(${MONTH.replace('march|', '').replace('may|', '')}))\b`),
  );
  if (named) {
    const index = MONTHS.indexOf(named[1] ?? named[2]);
    // a month still to come this year is last year's
    return wholeMonths(index > month ? year - 1 : year, index);
  }

  const alone = words.take(new RegExp(String.raw`\b(?:(?:from|in|during) )?(${YEAR})\b`));
  return alone ? wholeMonths(Number(alone[1]), 0, 12) : undefined;
};

const STAR_WORDS = ['one', 'two', 'three', 'four', 'five'];

/** "5 star", "five-star", "rated 4", "★★★". */
export const takeAskRating = (words: AskWords): number | undefined => {
  const drawn = words.take(/(?:^| )(★{1,5})(?= |$)/);
  if (drawn) {
    return drawn[1].length;
  }
  const match =
    words.take(new RegExp(String.raw`\b([1-5]|${STAR_WORDS.join('|')})[ -]?stars?\b`)) ??
    words.take(/\brat(?:ed|ing)(?: of)? ([1-5])(?: stars?)?\b/);
  return match ? Number(match[1]) || STAR_WORDS.indexOf(match[1]) + 1 : undefined;
};

export const takeAskFavorite = (words: AskWords): boolean => !!words.take(/\b(?:favou?rites?|favou?rited|starred)\b/);

/** Photos or videos; both words, or neither, is both. */
export const takeAskType = (words: AskWords): AssetType.Image | AssetType.Video | undefined => {
  const video = !!words.take(/\b(?:videos?|movies?|clips?)\b/);
  const image = !!words.take(/\b(?:photos?|photographs?|pictures?|pics?|images?)\b/);
  return video === image ? undefined : video ? AssetType.Video : AssetType.Image;
};

const dateFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });

export type DescribedSearch = AssistantPlanFilters & {
  state?: string;
  country?: string;
  rating?: number;
  fileName?: string;
};

/** One line naming what was searched, e.g. "Videos of Mara in Lisbon, since Jun 1, 2024". */
export const describeSearch = (filters: DescribedSearch): string => {
  const subject = filters.type === 'VIDEO' ? 'videos' : filters.type === 'IMAGE' ? 'photos' : 'items';
  const parts = [filters.favorite ? `Favorite ${subject}` : subject.charAt(0).toUpperCase() + subject.slice(1)];
  if (filters.rating) parts.push(`rated ${filters.rating} ${filters.rating === 1 ? 'star' : 'stars'}`);
  const names = [...(filters.people ?? []), ...(filters.pets ?? [])];
  if (names.length > 0) parts.push(`of ${names.join(' and ')}`);
  const place = filters.city ?? filters.state ?? filters.country;
  if (place) parts.push(`in ${place}`);
  const after = filters.takenAfter ? dateFormat.format(new Date(filters.takenAfter)) : undefined;
  const before = filters.takenBefore ? dateFormat.format(new Date(filters.takenBefore)) : undefined;
  if (after && before) {
    parts.push(`from ${after} to ${before}`);
  } else if (after) {
    parts.push(`since ${after}`);
  } else if (before) {
    parts.push(`before ${before}`);
  }
  if (filters.albums?.length) parts.push(`in the album ${filters.albums.join(' or ')}`);
  if (filters.tags?.length) parts.push(`tagged ${filters.tags.join(' and ')}`);
  if (filters.fileName) parts.push(`with “${filters.fileName}” in the file name`);
  if (filters.ocr) parts.push(`with the text “${filters.ocr}”`);
  if (filters.spoken) parts.push(`where someone says “${filters.spoken}”`);
  if (filters.description) parts.push(`described as “${filters.description}”`);
  if (filters.visual) parts.push(`that look like “${filters.visual}”`);
  return parts.join(' ');
};
