import { render as mountComponent } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AlbumCoverComponent from '$lib/components/album-page/AlbumCover.svelte';
import { getAssetMediaUrl as resolveAssetMediaUrl } from '$lib/utils';
import { albumFactory as buildAlbum } from '@test-data/factories/album-factory';

vi.mock('$lib/utils', () => ({ getAssetMediaUrl: vi.fn() }));

const BASE_COVER_CLASSES = 'size-full rounded-xl object-cover aspect-square';

const resetMediaUrlMock = () => {
  vi.mocked(resolveAssetMediaUrl).mockReset();
};

function renderCoverImage(album: ReturnType<typeof buildAlbum.build>, preload: boolean, className: string) {
  const view = mountComponent(AlbumCoverComponent, { album, preload, class: className });

  return view.getByTestId('album-image') as HTMLImageElement;
}

function verifyThumbnailCover() {
  vi.mocked(resolveAssetMediaUrl).mockReturnValue('/thumb/123');

  const album = buildAlbum.build({ albumName: 'Mountain Views', albumThumbnailAssetId: 'asset-123' });

  const coverImg = renderCoverImage(album, false, 'custom-cover');

  expect(coverImg.alt).toBe('Mountain Views');
  expect(coverImg.getAttribute('loading')).toBe('lazy');
  expect(coverImg.className).toBe(`${BASE_COVER_CLASSES} custom-cover`);
  expect(coverImg.getAttribute('src')).toBe('/thumb/123');

  expect(resolveAssetMediaUrl).toHaveBeenCalledWith({ id: 'asset-123' });
}

function verifyFallbackCover() {
  const album = buildAlbum.build({ albumName: '', albumThumbnailAssetId: null });

  const coverImg = renderCoverImage(album, true, 'fallback-cover');

  expect(coverImg.alt).toBe('unnamed_album');
  expect(coverImg.getAttribute('loading')).toBe('eager');
  expect(coverImg.className).toBe(`${BASE_COVER_CLASSES} fallback-cover`);

  expect(coverImg.getAttribute('src')).toStrictEqual(expect.any(String));
}

function albumCoverSuite() {
  beforeEach(resetMediaUrlMock);

  it('resolves the thumbnail media URL and lazy-loads when a thumbnail exists', verifyThumbnailCover);

  it('uses the unnamed album alt fallback and eager loading when preloaded without a thumbnail', verifyFallbackCover);
}

describe('AlbumCover', albumCoverSuite);
