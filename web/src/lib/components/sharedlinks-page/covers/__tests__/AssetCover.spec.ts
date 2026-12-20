import { fireEvent, render } from '@testing-library/svelte';
import { describe, expect, it } from 'vitest';
import SharedAssetCover from '$lib/components/sharedlinks-page/covers/AssetCover.svelte';

const AssetCover = SharedAssetCover;

const COVER_BASE_CLASSES = 'size-full rounded-xl object-cover aspect-square';

function buildCoverProps() {
  return {
    alt: 'Cover caption',
    preload: true,
    src: '/cover/asset.jpg',
    class: 'extra-cover',
  };
}

function queryCoverImage(view: { getByTestId: (id: string) => HTMLElement }) {
  return view.getByTestId('album-image') as HTMLImageElement;
}

function verifyInitialCoverAttributes() {
  const view = render(AssetCover, buildCoverProps());

  const imageEl = queryCoverImage(view);

  expect(imageEl.alt).toBe('Cover caption');

  expect(imageEl.getAttribute('src')).toBe('/cover/asset.jpg');

  expect(imageEl.getAttribute('loading')).toBe('eager');

  expect(imageEl.className).toBe(`${COVER_BASE_CLASSES} extra-cover`);
}

function assetCoverSuite() {
  it('applies alt, src, eager loading, and merged CSS classes when preloaded', verifyInitialCoverAttributes);
}

describe('AssetCover', assetCoverSuite);

it('tries a changed cover URL after the previous image failed', async () => {
  const component = render(AssetCover, { src: '/first', alt: 'Album' });
  await fireEvent.error(component.getByTestId('album-image'));
  expect(component.queryByTestId('album-image')).toBeNull();
  await component.rerender({ src: '/second', alt: 'New album' });
  expect(component.getByTestId('album-image')).toHaveAttribute('src', '/second');
  expect(component.getByTestId('album-image')).toHaveAttribute('alt', 'New album');
  await fireEvent.error(component.getByTestId('album-image'));
  expect(component.queryByTestId('album-image')).toBeNull();
  await component.rerender({ src: '/first', alt: 'Album' });
  expect(component.getByTestId('album-image')).toHaveAttribute('src', '/first');
});
