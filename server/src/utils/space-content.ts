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
