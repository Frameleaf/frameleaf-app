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
export type BoardsLibraryChoices = { collections: BoardsChoices; creators: BoardsChoices; changedAt: string };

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

/**
 * FL-2493: the pictures of each collection's cover: one from each collection directly inside it (or from deeper, when
 * that one has none of its own), then its own newest. `albums` are the ones the viewer can see, in display order.
 */
export const boardsCovers = (
  albums: { id: string; parentId: string | null }[],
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
    albums.map(({ id }) => {
      const inside = (children.get(id) ?? []).map((child) => firstOf(child)).filter((first) => first !== undefined);
      return [id, [...new Set([...inside, ...(pictures.get(id) ?? [])])].slice(0, limit)];
    }),
  );
};
