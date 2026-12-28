import { BadRequestException, ConflictException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import z from 'zod';
import { SearchMatchKind, SearchMatchStatus } from 'src/dtos/search.dto.js';
import { foldText } from 'src/utils/ask-search.js';

/** The kinds a photo matched in are kept as bits, so merging repeats is one `bit_or`. */
export const MATCH_KIND_BIT: Record<SearchMatchKind, number> = {
  [SearchMatchKind.Shows]: 1,
  [SearchMatchKind.Names]: 2,
  [SearchMatchKind.Places]: 4,
  [SearchMatchKind.Text]: 8,
  [SearchMatchKind.Spoken]: 16,
  [SearchMatchKind.FileName]: 32,
  [SearchMatchKind.Description]: 64,
  [SearchMatchKind.Camera]: 128,
};

export const matchKindBits = (kinds: readonly SearchMatchKind[]) =>
  kinds.reduce((bits, kind) => bits | MATCH_KIND_BIT[kind], 0);

/** The place names kept for a photo, nearest first. The community has a table of its own; the others are in `asset_exif`. */
export const PLACE_NAME_COLUMNS = ['community', 'city', 'state', 'country'] as const;
export type PlaceNames = Record<(typeof PLACE_NAME_COLUMNS)[number], string | null>;

/** The camera and the credits kept on a photo, in the order one is given as the reason: the model says more than the make. */
export const CAMERA_NAME_COLUMNS = ['model', 'make', 'lensModel', 'artist', 'copyright', 'title'] as const;
export type CameraNames = Record<(typeof CAMERA_NAME_COLUMNS)[number], string | null>;

// Written without spaces between words, so a word can start anywhere.
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;

export const searchWords = (text: string) => foldText(text).match(/[\p{L}\p{N}]+/gu) ?? [];

/** Quotes ask for the words together, as they are; the marks themselves are in no name. */
export const withoutQuotes = (text: string) => text.replaceAll(/"([^"]*)"/g, '$1').trim();

const hasWord = (words: readonly string[], term: string) =>
  words.some((word) => word.startsWith(term) || (UNSPACED.test(term) && word.includes(term)));

/** Whether every word searched for begins a word of one of these names: "calg" and "lake lou" do, "art" in Stuttgart does not. */
export const namesMatch = (terms: readonly string[], ...names: (string | null | undefined)[]) => {
  const words = names.flatMap((name) => searchWords(name ?? ''));
  return terms.length > 0 && terms.every((term) => hasWord(words, term));
};

/** The nearest of these names that has one of the words. */
export const matchedName = (terms: readonly string[], names: readonly (string | null | undefined)[]) =>
  names.find((name) => name && terms.some((term) => hasWord(searchWords(name), term))) ?? undefined;

const trigrams = (word: string) => {
  const padded = `  ${word} `;
  return new Set(Array.from({ length: padded.length - 2 }, (_, index) => padded.slice(index, index + 3)));
};

const likeness = (a: string, b: string) => {
  const [left, right] = [trigrams(a), trigrams(b)];
  const shared = [...left].filter((part) => right.has(part)).length;
  return shared / (left.size + right.size - shared);
};

const EXCERPT_WORDS_BEFORE = 4;
const EXCERPT_WORDS = 14;
const EXCERPT_CHARACTERS = 160;

/** The words around the one most like what was searched for. The text match forgives a misread letter, so this does too. */
export const textExcerpt = (text: string, terms: readonly string[]) => {
  const words = text.split(/\s+/).filter(Boolean);
  let best = 0;
  let bestScore = 0;
  for (const [index, word] of words.entries()) {
    const parts = searchWords(word);
    const score = Math.max(
      0,
      ...terms.flatMap((term) => parts.map((part) => (part.includes(term) ? 1 : likeness(part, term)))),
    );
    if (score > bestScore) {
      best = index;
      bestScore = score;
    }
    if (bestScore === 1) {
      break;
    }
  }
  const from = Math.max(0, best - EXCERPT_WORDS_BEFORE);
  const to = Math.min(words.length, from + EXCERPT_WORDS);
  let excerpt = words.slice(from, to).join(' ');
  if (excerpt.length > EXCERPT_CHARACTERS) {
    // such as text written without spaces, where the match is inside one long word
    const folded = foldText(excerpt);
    const found = Math.max(0, ...terms.map((term) => folded.indexOf(term)));
    const at = Math.max(0, found - EXCERPT_CHARACTERS / 4);
    excerpt = [...excerpt.slice(at)].slice(0, EXCERPT_CHARACTERS).join('').trim();
  }
  return `${from > 0 ? '…' : ''}${excerpt}${to < words.length ? '…' : ''}`;
};

/** Where a page ended. Results are ordered by all three, so what is added or removed meanwhile never repeats a photo. */
export type EverywherePosition = { tier: number; position: number; id: string };

const cursorSchema = z.object({
  identity: z.string(),
  tier: z.int(),
  position: z.number(),
  id: z.guid(),
  /** What the first page could search. Later pages search the same kinds, or the order would change under them. */
  status: z.record(z.enum(SearchMatchKind), z.enum(SearchMatchStatus)),
  /** The kinds the first page left out. */
  skipped: z.int(),
  /** The first page's line between close and looser matches; null when it drew none. */
  closeUpTo: z.number().nullable(),
});
export type EverywhereCursor = z.infer<typeof cursorSchema>;

export const everywhereIdentity = (parts: unknown[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('base64url').slice(0, 22);

export const encodeEverywhereCursor = (cursor: EverywhereCursor) =>
  Buffer.from(JSON.stringify(cursor)).toString('base64url');

export const staleCursor = () =>
  new ConflictException({
    statusCode: 409,
    code: 'search_cursor_stale',
    message: 'Search changed; start again from the first page',
  });

export const decodeEverywhereCursor = (raw: string, identity: string): EverywhereCursor => {
  let cursor: EverywhereCursor;
  try {
    cursor = cursorSchema.parse(JSON.parse(Buffer.from(raw, 'base64url').toString()));
  } catch {
    throw new BadRequestException('Invalid cursor');
  }
  if (cursor.identity !== identity) {
    throw staleCursor();
  }
  return cursor;
};
