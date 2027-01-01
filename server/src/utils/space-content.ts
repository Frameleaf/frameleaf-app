import type { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';

export type SpaceLinkedContent = {
  /** The albums linked into the space. */
  albumCount: number;
  /** The items members see in those albums, counted as the space's Albums panel counts them. */
  assetCount: number;
  /** The newest item of the first linked album that has one; null when none has. */
  coverAssetId: string | null;
};

/**
 * FL-2257/FL-2301/FL-2302: what the albums linked into a shared space add to it. A linked album is referenced
 * (`shared_space_album`), not added, so the space's own count, cover and preview leave it out. Every place that
 * describes a space (its tile, its page, the invitation to it) reads the linked albums through here, with the same
 * content rules (`SPACE_CONTENT_OPTIONS`), so they agree.
 */
export const readSpaceLinkedContent = async (
  albumUserRepository: Pick<AlbumUserRepository, 'getLinkedAlbums' | 'getLinkedAlbumCounts'>,
  spaceId: string,
  options: HiddenContentQueryOptions,
): Promise<SpaceLinkedContent> => {
  const links = await albumUserRepository.getLinkedAlbums(spaceId);
  const counts = await albumUserRepository.getLinkedAlbumCounts(
    spaceId,
    links.map(({ linkedAlbumId }) => linkedAlbumId),
    options,
  );
  const countById = new Map(counts.map((count) => [count.albumId, count]));
  const coverAssetId =
    links.map(({ linkedAlbumId }) => countById.get(linkedAlbumId)?.thumbnailAssetId).find(Boolean) ?? null;
  return {
    albumCount: links.length,
    assetCount: counts.reduce((sum, { assetCount }) => sum + assetCount, 0),
    coverAssetId,
  };
};

export const readSpacesLinkedContent = async (
  albumUserRepository: Pick<AlbumUserRepository, 'getLinkedAlbums' | 'getLinkedAlbumCounts'> &
    Partial<Pick<AlbumUserRepository, 'getLinkedAlbumsForSpaces' | 'getLinkedAlbumCountsForSpaces'>>,
  spaceIds: string[],
  options: HiddenContentQueryOptions,
): Promise<Map<string, SpaceLinkedContent>> => {
  if (spaceIds.length === 0) {
    return new Map();
  }
  if (
    spaceIds.length === 1 ||
    !albumUserRepository.getLinkedAlbumsForSpaces ||
    !albumUserRepository.getLinkedAlbumCountsForSpaces
  ) {
    const entries = await Promise.all(
      spaceIds.map(
        async (spaceId) => [spaceId, await readSpaceLinkedContent(albumUserRepository, spaceId, options)] as const,
      ),
    );
    return new Map(entries);
  }

  const allLinks = await albumUserRepository.getLinkedAlbumsForSpaces(spaceIds);
  const uniqueLinkedAlbumIds = [...new Set(allLinks.map(({ linkedAlbumId }) => linkedAlbumId))];
  const allCounts =
    uniqueLinkedAlbumIds.length > 0
      ? await albumUserRepository.getLinkedAlbumCountsForSpaces(spaceIds, uniqueLinkedAlbumIds, options)
      : [];

  const linksBySpace = new Map<string, typeof allLinks>();
  for (const link of allLinks) {
    const list = linksBySpace.get(link.albumId);
    if (list) {
      list.push(link);
    } else {
      linksBySpace.set(link.albumId, [link]);
    }
  }

  const countsBySpace = new Map<string, Map<string, (typeof allCounts)[number]>>();
  for (const count of allCounts) {
    let map = countsBySpace.get(count.spaceId);
    if (!map) {
      map = new Map();
      countsBySpace.set(count.spaceId, map);
    }
    map.set(count.albumId, count);
  }

  const result = new Map<string, SpaceLinkedContent>();
  for (const spaceId of spaceIds) {
    const links = linksBySpace.get(spaceId) ?? [];
    const countById = countsBySpace.get(spaceId);
    let assetCount = 0;
    let coverAssetId: string | null = null;
    for (const { linkedAlbumId } of links) {
      const entry = countById?.get(linkedAlbumId);
      if (entry) {
        assetCount += entry.assetCount;
        if (!coverAssetId && entry.thumbnailAssetId) {
          coverAssetId = entry.thumbnailAssetId;
        }
      }
    }
    result.set(spaceId, { albumCount: links.length, assetCount, coverAssetId });
  }
  return result;
};
