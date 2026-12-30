import {
  getAlbumInfo,
  getAlbumTextCards,
  getTimelineOrdered,
  setAlbumAssetOrder,
  TimelineOrderedSort,
  updateAlbumInfo,
  type AlbumResponseDto,
} from '@frameleaf/sdk';
import { mergeOrder, type OrderedEntry, type Placement } from '$lib/frameleaf/album-custom-order';
import { eventManager } from '$lib/managers/event-manager.svelte';

type Entry = OrderedEntry<{ id: string }>;

const PAGE = 1000;

/** The album's custom order, cards included. */
const readOrder = async (id: string): Promise<Entry[]> => {
  const photos: { asset: { id: string }; position: number | null }[] = [];
  let after: string | undefined;
  do {
    const page = await getTimelineOrdered({ albumId: id, sort: TimelineOrderedSort.Custom, take: PAGE, after });
    photos.push(
      ...page.id.map((assetId, index) => ({ asset: { id: assetId }, position: page.position?.[index] ?? null })),
    );
    after = page.id.length === PAGE ? (page.endCursor ?? undefined) : undefined;
  } while (after);
  return mergeOrder(photos, await getAlbumTextCards({ id }));
};

/** The removed photos in runs that stood together, each with what it stood after, first to last. */
export const placementRuns = (order: Entry[], removed: Set<string>) => {
  const runs: { placement: Placement; assetIds: string[] }[] = [];
  let before: Entry | undefined;
  for (const entry of order) {
    if (entry.kind === 'asset' && removed.has(entry.id)) {
      if (before?.kind === 'asset' && removed.has(before.id)) {
        runs.at(-1)!.assetIds.push(entry.id);
      } else {
        const placement =
          before?.kind === 'card' ? { afterTextCardId: before.id } : { afterAssetId: before?.id ?? null };
        runs.push({ placement, assetIds: [entry.id] });
      }
    }
    before = entry;
  }
  return runs;
};

/**
 * What an album forgets when photos are taken out of it: that one was its cover, and where they stood in a custom
 * order. Read before they go, so Undo can put that back too (FL-2512). Best effort: whatever can not be read or put
 * back never keeps the photos from leaving or returning; `restore` answers whether they stand where they stood.
 */
export const rememberPlaces = async (album: AlbumResponseDto, keys: string[]) => {
  const { id, albumThumbnailAssetId: cover } = album;
  const coverTaken = !!cover && !album.coverFollowsNewest && keys.includes(cover);
  const order = album.isCustomOrder ? await readOrder(id).catch(() => undefined) : undefined;
  const readCover = () => (coverTaken ? getAlbumInfo({ id }).catch(() => undefined) : Promise.resolve(undefined));
  let replaced: ReturnType<typeof readCover> = Promise.resolve(undefined);

  return {
    /** Right after they went: which cover the server chose instead. */
    removed: () => void (replaced = readCover()),
    /** Before they are put back; answers with what restores the rest afterwards. */
    beforeAdding: async () => {
      const [then, now] = await Promise.all([replaced, readCover()]);
      // A cover somebody chose since stays.
      const mayRestore =
        !!then && !!now && !now.coverFollowsNewest && then.albumThumbnailAssetId === now.albumThumbnailAssetId;
      return async (returned: string[]) => {
        const back = new Set(returned);
        // Only photos have a place, so an order that could not be read matters to them alone.
        let placed = !album.isCustomOrder || !!order || returned.every((key) => key.startsWith('bookmark:'));
        for (const { placement, assetIds } of placementRuns(order ?? [], back)) {
          // What it stood after may be gone by now: then it stays at the end.
          await setAlbumAssetOrder({ id, albumAssetOrderDto: { assetIds, ...placement } }).catch(
            () => (placed = false),
          );
        }
        if (mayRestore && back.has(cover!)) {
          const updated = await updateAlbumInfo({ id, updateAlbumDto: { albumThumbnailAssetId: cover! } }).catch(
            () => undefined,
          );
          if (updated) {
            eventManager.emit('AlbumUpdate', updated);
          }
        }
        return placed;
      };
    },
  };
};

export type PlacesTaken = Awaited<ReturnType<typeof rememberPlaces>>;
