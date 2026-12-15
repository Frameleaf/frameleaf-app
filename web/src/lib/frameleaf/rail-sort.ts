import { AlbumKind, type AlbumResponseDto } from '@frameleaf/sdk';
import { nameCollatorFor } from '$lib/frameleaf/album-directory';

/** FL-2142: the orders "Sort albums…" offers for everything under All albums. */
export const RAIL_SORTS = ['name', 'name-desc', 'newest', 'oldest', 'items'] as const;
export type RailSort = (typeof RAIL_SORTS)[number];
export type RailSortAlbum = Pick<AlbumResponseDto, 'id' | 'kind' | 'albumName' | 'assetCount'> & {
  parentId?: string | null;
  bookmarkCount?: number;
};
/** One group of siblings whose order a sort changes: the new order, and the one it replaces (for Undo). */
export type RailSortGroup = { parentId: string | null; albumIds: string[]; previousIds: string[] };

/**
 * The groups a sort reorders, at every level: the top of All albums and the inside of each collection.
 * Shared spaces keep their place, and pinned albums are a separate list this never touches. `records`
 * are in the order the sidebar shows them. Names compare in the app's language (`locale`), and an
 * album's items are its photos and its bookmarks. `createdAt` (album id to ISO date) is only read by
 * the two date orders; an album without one sorts as the oldest.
 */
export function planRailSort(
  records: RailSortAlbum[],
  sort: RailSort,
  { createdAt = new Map(), locale }: { createdAt?: ReadonlyMap<string, string>; locale?: string } = {},
): RailSortGroup[] {
  const collator = nameCollatorFor(locale);
  const name = (a: RailSortAlbum, b: RailSortAlbum) => collator.compare(a.albumName, b.albumName);
  const made = (album: RailSortAlbum) => createdAt.get(album.id) ?? '';
  const items = (album: RailSortAlbum) => album.assetCount + (album.bookmarkCount ?? 0);
  const compare: Record<RailSort, (a: RailSortAlbum, b: RailSortAlbum) => number> = {
    name,
    'name-desc': (a, b) => name(b, a),
    newest: (a, b) => made(b).localeCompare(made(a)) || name(a, b),
    oldest: (a, b) => made(a).localeCompare(made(b)) || name(a, b),
    items: (a, b) => items(b) - items(a) || name(a, b),
  };
  const groups = new Map<string | null, RailSortAlbum[]>();
  for (const album of records) {
    if (album.kind !== AlbumKind.Space) {
      const parentId = album.parentId ?? null;
      groups.set(parentId, [...(groups.get(parentId) ?? []), album]);
    }
  }
  return [...groups]
    .map(([parentId, group]) => ({
      parentId,
      previousIds: group.map(({ id }) => id),
      albumIds: [...group].sort(compare[sort]).map(({ id }) => id),
    }))
    .filter(({ albumIds, previousIds }) => albumIds.some((id, index) => id !== previousIds[index]));
}
