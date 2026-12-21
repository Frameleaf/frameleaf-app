import { render as mountView } from '@testing-library/svelte';
import { describe, expect, it } from 'vitest';
import EmptyCover from '$lib/components/sharedlinks-page/covers/NoCover.svelte';

const COVER_BASE_CLASSES = 'size-full rounded-xl object-cover aspect-square';

function buildPlaceholderProps() {
  return {
    alt: 'Placeholder album cover',
    preload: true,
    class: 'custom-placeholder',
  };
}

function renderPlaceholderImage() {
  const view = mountView(EmptyCover, buildPlaceholderProps());

  return view.getByTestId('album-image') as HTMLImageElement;
}

function verifyPlaceholderArtwork() {
  const imageEl = renderPlaceholderImage();

  expect(imageEl.alt).toBe('Placeholder album cover');

  expect(imageEl.className).toBe(`${COVER_BASE_CLASSES} custom-placeholder`);

  expect(imageEl.getAttribute('loading')).toBe('eager');

  expect(imageEl.src).toStrictEqual(expect.any(String));
}

function noCoverSuite() {
  it('renders the placeholder artwork with eager loading and merged cover classes', verifyPlaceholderArtwork);
}

describe('NoCover', noCoverSuite);
