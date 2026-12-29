import { isDeepStrictEqual } from 'node:util';

/** FL-2493: a choice to show a collection or a creator in the Library, or to keep it out. */
export type BoardsChoice = {
  shown: boolean;
  /** When it was made: a photo taken out of the Library by itself after this stays out. */
  at: string;
  /** The choices inside it that this one replaced. Taking it back brings them back. */
  before?: BoardsChoices;
};
export type BoardsChoices = Record<string, BoardsChoice>;

/** What an account chose, as stored. Every creator is the one choice `ALL_CREATORS`, above each creator's own. */
export type BoardsLibraryChoices = {
  collections: BoardsChoices;
  creators: BoardsChoices;
  changedAt: string;
  undo?: { collections?: BoardsUndo; creators?: BoardsUndo };
};

/** The last choices, by collection or creator: when each was made, and the choices it changed as they were before. */
export type BoardsUndo = Record<string, { at: string; was: Record<string, BoardsChoice | null> }>;

/** Undo is a button on a message that stays for seconds, so only the last few are kept. */
const UNDO_KEPT = 10;

export const ALL_CREATORS = 'all';

const without = (choices: BoardsChoices, ids: Set<string>): BoardsChoices =>
  Object.fromEntries(
    Object.entries(choices)
      .filter(([id]) => !ids.has(id))
      .map(([id, { before, ...choice }]) => {
        const kept = before && without(before, ids);
        return [id, kept && Object.keys(kept).length > 0 ? { ...choice, before: kept } : choice];
      }),
  );

/**
 * Chooses for one collection or creator. It covers everything inside it, so the choices in there are set aside, and
 * choosing the opposite later puts them back. Showing is stored also when what is above is shown: its later time brings
 * back an item taken out by itself since.
 *
 * `inside` is every id below it, at any depth; `above` every id over it, the nearest first.
 */
export const chooseBoards = (
  choices: BoardsChoices,
  id: string,
  shown: boolean,
  at: string,
  { inside, above }: { inside: string[]; above: string[] },
): BoardsChoices => {
  const covered = new Set([id, ...inside]);
  const own = choices[id];
  const takenBack = own !== undefined && own.shown !== shown;
  const next = { ...without(choices, covered), ...(takenBack && own.before) };

  const inherited = above.find((parentId) => next[parentId] !== undefined);
  if (shown || (inherited !== undefined && next[inherited].shown)) {
    const replaced = Object.fromEntries(Object.entries(choices).filter(([key]) => key !== id && covered.has(key)));
    const before = own ? (takenBack ? {} : own.before) : replaced;
    next[id] = { shown, at, ...(before && Object.keys(before).length > 0 && { before }) };
  }
  return next;
};

/** Notes what the choice for `id` changed, and forgets the earlier ones it overrides: they can not be undone any more. */
export const noteUndo = (
  undo: BoardsUndo,
  id: string,
  at: string,
  [was, now]: [BoardsChoices, BoardsChoices],
  { inside, above }: { inside: string[]; above: string[] },
): BoardsUndo => {
  const changed = Object.fromEntries(
    Object.keys({ ...was, ...now })
      .filter((key) => !isDeepStrictEqual(was[key], now[key]))
      .map((key) => [key, was[key] ?? null]),
  );
  const near = new Set([id, ...inside, ...above]);
  const kept = Object.entries(undo)
    .filter(([key, entry]) => !near.has(key) && Object.keys(entry.was).every((changedKey) => !(changedKey in changed)))
    .toSorted(([, a], [, b]) => (a.at < b.at ? 1 : -1))
    .slice(0, UNDO_KEPT - 1);
  return Object.fromEntries([[id, { at, was: changed }], ...kept]);
};

/**
 * The choices as they were before the one made for `id` at `at`, each with its own time, so an item taken out by itself
 * since then stays out. Undefined when that choice is not the last one there.
 */
export const undoBoards = (
  choices: BoardsChoices,
  undo: BoardsUndo,
  id: string,
  at: string,
): BoardsChoices | undefined => {
  const entry = undo[id];
  if (entry?.at !== at) return;
  return Object.fromEntries(
    Object.entries({ ...choices, ...entry.was }).filter(
      (choice): choice is [string, BoardsChoice] => choice[1] !== null,
    ),
  );
};

/**
 * FL-2493: the pictures of each collection's cover: the cover it has, one from each collection directly inside it (or
 * from deeper, when that one has none of its own), then its own newest. `albums` are the ones the viewer can see, in display order.
 */
export const boardsCovers = (
  albums: { id: string; parentId: string | null; albumThumbnailAssetId?: string | null }[],
  pictures: Map<string, string[]>,
  limit: number,
): Map<string, string[]> => {
  const children = new Map<string, string[]>();
  for (const { id, parentId } of albums) {
    if (parentId) {
      const siblings = children.get(parentId);
      if (siblings) {
        siblings.push(id);
      } else {
        children.set(parentId, [id]);
      }
    }
  }
  const firsts = new Map<string, string | undefined>();
  const firstOf = (id: string): string | undefined => {
    if (!firsts.has(id)) {
      firsts.set(id, undefined);
      let first = pictures.get(id)?.[0];
      for (const child of children.get(id) ?? []) {
        first ??= firstOf(child);
      }
      firsts.set(id, first);
    }
    return firsts.get(id);
  };
  return new Map(
    albums.map(({ id, albumThumbnailAssetId: cover }) => {
      const own = pictures.get(id) ?? [];
      const inside = (children.get(id) ?? []).map((child) => firstOf(child)).filter((first) => first !== undefined);
      return [id, [...new Set([...own.filter((picture) => picture === cover), ...inside, ...own])].slice(0, limit)];
    }),
  );
};
