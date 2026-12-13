import { getAssetInfo, getMemory, searchAssets } from '@frameleaf/sdk';
import { printPhoto, type PrintPhoto } from '$lib/frameleaf/prints/photos';

/*
 * The photos a book or calendar editor shows (FL-1068): a book's album or memory, and any photo the draft uses
 * that is not in it. Server facts only (size, date, place); nothing priced.
 */

const PAGE_SIZE = 500;
const MAX_PAGES = 10;

/** A book's own photos: its album's or memory's (a trip is a memory). Other sources have none: search the library. */
export async function loadSourcePhotos(source: { kind: string; id: string | null }): Promise<PrintPhoto[] | undefined> {
  if (!source.id) {
    return undefined;
  }
  if (source.kind === 'album') {
    const photos: PrintPhoto[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { assets } = await searchAssets({
        metadataSearchDto: { albumIds: [source.id], size: PAGE_SIZE, page, withExif: true },
      });
      photos.push(...assets.items.map((asset) => printPhoto(asset)));
      if (!assets.nextPage) {
        break;
      }
    }
    return photos;
  }
  if (source.kind === 'memory' || source.kind === 'trip') {
    const memory = await getMemory({ id: source.id });
    return memory.assets.map((asset) => printPhoto(asset));
  }
  return undefined;
}

/** The photos with these ids that `have` lacks, a few requests at a time. A photo that fails is left out. */
export async function loadPhotosById(ids: string[], have: Map<string, PrintPhoto>, batch = 6): Promise<PrintPhoto[]> {
  const missing = ids.filter((id) => !have.has(id));
  const found: PrintPhoto[] = [];
  for (let at = 0; at < missing.length; at += batch) {
    const results = await Promise.allSettled(
      missing.slice(at, at + batch).map(async (id) => printPhoto(await getAssetInfo({ id }))),
    );
    for (const result of results) {
      if (result.status === 'fulfilled') {
        found.push(result.value);
      }
    }
  }
  return found;
}
