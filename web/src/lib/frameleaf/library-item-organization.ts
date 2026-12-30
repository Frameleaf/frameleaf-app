import {
  type BulkIdResponseDto,
  addAssetsToAlbum,
  deleteAssets,
  trashBookmark,
  updateAssets,
  updateBookmark,
  type LibraryScope,
  addBookmarksToAlbum,
  removeAssetFromAlbum,
  removeBookmarksFromAlbum,
  restoreAssets,
  restoreBookmark,
  bulkTagAssets,
  BulkIdErrorReason,
  addBookmarkTags,
  LibraryAssetItemKind,
  upsertTags,
  type LibraryItemDto,
} from '@frameleaf/sdk';
import { chunk, type BulkPayload } from '$lib/frameleaf/bulk-operations';
import { invalidateTags } from '$lib/frameleaf/tag-store';
import { eventManager } from '$lib/managers/event-manager.svelte';

/**
 * Mixed organization changes memberships and tags, never original files or media identity.
 *
 * Adding stops at the first failure: adding again finishes the job. Taking out goes on, and the rows say what came out
 * and what did not, so Undo can cover exactly what did; it throws only when nothing came out.
 */
export const organizeLibraryItems = async (
  items: LibraryItemDto[],
  keys: string[],
  ownerId: string,
  payload: BulkPayload,
  current: () => boolean,
  operation: 'add' | 'remove' = 'add',
): Promise<BulkIdResponseDto[]> => {
  const rows: BulkIdResponseDto[] = [];
  let failure: unknown;
  const assertCurrent = () => {
    if (!current()) {
      throw new DOMException('Library access changed', 'AbortError');
    }
  };
  assertCurrent();
  const selected = new Set(keys);
  const assets: string[] = [];
  const bookmarks: string[] = [];
  for (const item of items) {
    if (item.kind === LibraryAssetItemKind.Asset) {
      if (selected.has(item.asset.id)) {
        assets.push(item.asset.id);
      }
    } else if (selected.has(`bookmark:${item.bookmark.id}`)) {
      if (operation !== 'remove' && item.bookmark.ownerId !== ownerId) {
        throw new Error('Only owned bookmarks can be organized');
      }
      bookmarks.push(item.bookmark.id);
    }
  }
  if (assets.length + bookmarks.length !== selected.size) {
    throw new Error('The selection is no longer available');
  }
  if (payload.albumId) {
    const albumIds = [payload.albumId];
    // The sidebar, the collections' cards and open albums count again, also when only part of it went through.
    const announce = (assetIds: string[]) =>
      assetIds === assets
        ? eventManager.emit(operation === 'remove' ? 'AlbumRemoveAssets' : 'AlbumAddAssets', { assetIds, albumIds })
        : eventManager.emit('BookmarksChange');
    for (const [ids, add] of [
      [
        assets,
        (ids: string[]) =>
          operation === 'remove'
            ? removeAssetFromAlbum({ id: payload.albumId!, bulkIdsDto: { ids } })
            : addAssetsToAlbum({ id: payload.albumId!, bulkIdsDto: { ids } }),
      ],
      [
        bookmarks,
        (ids: string[]) =>
          operation === 'remove'
            ? removeBookmarksFromAlbum({ id: payload.albumId!, bookmarkIdsDto: { ids } })
            : addBookmarksToAlbum({ id: payload.albumId!, bookmarkIdsDto: { ids } }),
      ],
    ] as const) {
      let changed = false;
      try {
        for (const batch of chunk(ids)) {
          assertCurrent();
          let result: BulkIdResponseDto[];
          try {
            result = await add(batch);
          } catch (error) {
            if (operation !== 'remove') {
              throw error;
            }
            failure = error;
            rows.push(...batch.map((id) => ({ id, success: false })));
            continue;
          }
          changed ||= result.some(({ success }) => success);
          assertCurrent();
          if (result.some((row) => !row.success && row.error !== BulkIdErrorReason.Duplicate)) {
            failure = new Error('Some album memberships failed');
            if (operation !== 'remove') {
              throw failure;
            }
          }
          rows.push(...result);
        }
      } finally {
        if (changed && current()) {
          announce(ids);
        }
      }
    }
    assertCurrent();
    if (failure && rows.every(({ success }) => !success)) {
      throw failure;
    }
    return rows;
  }
  if (operation === 'remove') {
    throw new Error('Album is required');
  }
  let tagIds = [...new Set(payload.tagIds)];
  const names = payload.newTagNames?.map((name) => name.trim()).filter(Boolean) ?? [];
  if (names.length > 0) {
    const tags = await upsertTags({ tagUpsertDto: { tags: names } });
    invalidateTags();
    assertCurrent();
    tagIds = [...new Set([...tagIds, ...tags.map((tag) => tag.id)])];
  }
  if (tagIds.length === 0) {
    return rows;
  }
  for (const batch of chunk(assets)) {
    assertCurrent();
    await bulkTagAssets({ tagBulkAssetsDto: { assetIds: batch, tagIds } });
    assertCurrent();
  }
  for (const id of bookmarks) {
    assertCurrent();
    await addBookmarkTags({ id, bookmarkTagsDto: { ids: tagIds } });
    assertCurrent();
  }
  return rows;
};

/**
 * Adds the selection to each album in turn. One album refusing doesn't stop the others, but a
 * changed account or page does. An album with a partial failure counts as failed: adding to it again
 * finishes the job, because items already there are accepted.
 */
export const organizeIntoAlbums = async (
  items: LibraryItemDto[],
  keys: string[],
  ownerId: string,
  albumIds: string[],
  current: () => boolean,
) => {
  const added: string[] = [];
  const failed: string[] = [];
  for (const albumId of albumIds) {
    try {
      await organizeLibraryItems(items, keys, ownerId, { albumId }, current);
      added.push(albumId);
    } catch (error) {
      if (!current()) {
        throw error;
      }
      failed.push(albumId);
    }
  }
  return { added, failed };
};

type Current = () => boolean;

const guard = (current: Current) => () => {
  if (!current()) {
    throw new DOMException('Library access changed', 'AbortError');
  }
};

/**
 * The selected files and saved links, in page order. Every key must still be on the page, and with
 * `ownerId` every item must belong to that account: rating, "Show in Photos too" and trash change the
 * item itself, which only its owner may do.
 */
export const splitLibrarySelection = (items: LibraryItemDto[], keys: string[], ownerId?: string) => {
  const selected = new Set(keys);
  const assets: string[] = [];
  const bookmarks: string[] = [];
  for (const item of items) {
    if (item.kind === LibraryAssetItemKind.Asset) {
      if (selected.has(item.asset.id)) {
        if (ownerId && (!('ownerId' in item.asset) || item.asset.ownerId !== ownerId)) {
          throw new Error('Only owned items can be changed');
        }
        assets.push(item.asset.id);
      }
    } else if (selected.has(`bookmark:${item.bookmark.id}`)) {
      if (ownerId && item.bookmark.ownerId !== ownerId) {
        throw new Error('Only owned items can be changed');
      }
      bookmarks.push(item.bookmark.id);
    }
  }
  if (assets.length + bookmarks.length !== selected.size) {
    throw new Error('The selection is no longer available');
  }
  return { assets, bookmarks };
};

/** True when every selected item on the page belongs to `ownerId`. */
export const ownsLibrarySelection = (items: LibraryItemDto[], keys: string[], ownerId: string) => {
  try {
    splitLibrarySelection(items, keys, ownerId);
    return keys.length > 0;
  } catch {
    return false;
  }
};

/** Rate files and links together: 1–5 stars, -1 rejected (kept, but left out of picks), or null. */
export const rateLibraryItems = async (
  items: LibraryItemDto[],
  keys: string[],
  ownerId: string,
  rating: number | null,
  current: Current,
) => {
  const assertCurrent = guard(current);
  assertCurrent();
  const { assets, bookmarks } = splitLibrarySelection(items, keys, ownerId);
  for (const ids of chunk(assets)) {
    assertCurrent();
    await updateAssets({ assetBulkUpdateDto: { ids, rating } });
  }
  for (const id of bookmarks) {
    assertCurrent();
    await updateBookmark({ id, bookmarkUpdateDto: { rating } });
  }
  assertCurrent();
};

/**
 * "Show in Photos too" (`both`) or "Boards only" (`design`) for the selected files. Saved links never
 * appear in Photos, so they are left as they are.
 */
export const setLibraryItemsScope = async (
  items: LibraryItemDto[],
  keys: string[],
  ownerId: string,
  libraryScope: LibraryScope,
  current: Current,
) => {
  const assertCurrent = guard(current);
  assertCurrent();
  const { assets } = splitLibrarySelection(items, keys, ownerId);
  for (const ids of chunk(assets)) {
    assertCurrent();
    await updateAssets({ assetBulkUpdateDto: { ids, libraryScope } });
  }
  assertCurrent();
};

export type TrashedLibraryItems = { assets: string[]; bookmarks: string[]; failed: boolean };
/**
 * Move the selected files and links to the trash, and say what moved; both can be restored from there.
 * One that cannot move does not hold back the rest, so Undo covers exactly what did. Throws when nothing moved.
 */
export const trashLibraryItems = async (
  items: LibraryItemDto[],
  keys: string[],
  ownerId: string,
  current: Current,
): Promise<TrashedLibraryItems> => {
  const assertCurrent = guard(current);
  assertCurrent();
  const { assets, bookmarks } = splitLibrarySelection(items, keys, ownerId);
  const moved: TrashedLibraryItems = { assets: [], bookmarks: [], failed: false };
  let failure: unknown;
  for (const ids of chunk(assets)) {
    assertCurrent();
    try {
      await deleteAssets({ assetBulkDeleteDto: { ids } });
      moved.assets.push(...ids);
    } catch (error) {
      moved.failed = true;
      failure = error;
    }
  }
  for (const id of bookmarks) {
    assertCurrent();
    try {
      await trashBookmark({ id });
      moved.bookmarks.push(id);
    } catch (error) {
      moved.failed = true;
      failure = error;
    }
  }
  if (moved.bookmarks.length > 0) {
    eventManager.emit('BookmarksChange');
  }
  assertCurrent();
  if (moved.failed && moved.assets.length + moved.bookmarks.length === 0) {
    throw failure;
  }
  return moved;
};

/**
 * FL-2026: take that move back. Nothing about the items changed in the trash, so this is all there is to
 * it. Every item is tried; throws at the end when any is still in the trash.
 */
export const restoreLibraryItems = async (moved: Pick<TrashedLibraryItems, 'assets' | 'bookmarks'>) => {
  const restores = [
    ...chunk(moved.assets).map((ids) => () => restoreAssets({ bulkIdsDto: { ids } })),
    ...moved.bookmarks.map((id) => () => restoreBookmark({ id })),
  ];
  let failure: unknown;
  for (const restore of restores) {
    try {
      await restore();
    } catch (error) {
      failure = error ?? new Error('restore failed');
    }
  }
  if (moved.bookmarks.length > 0) {
    eventManager.emit('BookmarksChange');
  }
  if (failure) {
    throw failure;
  }
};

/** What an item is called: a file's name (when the server gives it), or a link's title or address. */
export const libraryItemName = (item: LibraryItemDto): string | undefined =>
  item.kind === LibraryAssetItemKind.Asset
    ? 'originalFileName' in item.asset
      ? item.asset.originalFileName
      : undefined
    : item.bookmark.title.trim() || item.bookmark.url;
