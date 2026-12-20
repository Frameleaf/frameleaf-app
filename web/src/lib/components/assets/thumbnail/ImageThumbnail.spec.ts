import * as testingLibrary from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import ImageThumbnailTile from '$lib/components/assets/thumbnail/ImageThumbnail.svelte';

const { fireEvent, render } = testingLibrary;
const ImageThumbnail = ImageThumbnailTile;
vi.mock('$lib/utils/sw-messaging', () => ({ cancelImageUrl: vi.fn() }));
const mountThumbnail = (overrides: Record<string, unknown> = {}) =>
  render(ImageThumbnail, { url: '/sample-thumb.jpg', altText: 'Sample image', widthStyle: '200px', ...overrides });
// Core ImageThumbnail rendering and lifecycle suite
function imageThumbnailSuite() {
  beforeEach(() => vi.clearAllMocks());
  function coreThumbnailBehavior() {
    function verifyInitialRender() {
      const { baseElement } = mountThumbnail();
      const imageEl = baseElement.querySelector('img');
      expect(imageEl).not.toBeNull();
      expect(imageEl?.getAttribute('src')).toBe('/sample-thumb.jpg');
      expect(imageEl?.getAttribute('alt')).toBe('');
    }
    async function verifyBrokenFallback() {
      const { baseElement } = mountThumbnail();
      await fireEvent.error(baseElement.querySelector('img')!);
      expect(baseElement.querySelector('img')).toBeNull();
      expect(baseElement.querySelector('span')?.textContent).toBe('error_loading_image');
    }
    async function verifyCompletionCallback({
      eventName,
      expectedErrored,
    }: {
      eventName: 'load' | 'error';
      expectedErrored: boolean;
    }) {
      const handleComplete = vi.fn();
      const { baseElement } = mountThumbnail({ onComplete: handleComplete });
      await fireEvent[eventName](baseElement.querySelector('img')!);
      expect(handleComplete).toHaveBeenCalledWith(expectedErrored);
    }
    function verifyHiddenStyling() {
      const { baseElement } = mountThumbnail({ hidden: true });
      const classes = baseElement.querySelector('img')!.getAttribute('class') ?? '';
      expect(classes).toContain('grayscale');
      expect(classes).toContain('opacity');
    }
    async function verifyDeferredAltText() {
      const { baseElement } = mountThumbnail();
      const imageEl = baseElement.querySelector('img')!;
      expect(imageEl.getAttribute('alt')).toBe('');
      await fireEvent.load(imageEl);
      expect(imageEl.getAttribute('alt')).toBe('Sample image');
    }
    it('renders the image with the given src and empty initial alt text', verifyInitialRender);
    it('replaces the image with the broken-asset fallback when loading fails', verifyBrokenFallback);
    it.each([
      { eventName: 'load' as const, expectedErrored: false },
      { eventName: 'error' as const, expectedErrored: true },
    ])('reports $expectedErrored to onComplete on $eventName', verifyCompletionCallback);
    it('adds dimmed grayscale styling when hidden is enabled', verifyHiddenStyling);
    it('populates the alt attribute only after the image finishes loading', verifyDeferredAltText);
  }
  describe('initial render, error fallback, and completion callbacks', coreThumbnailBehavior);
  // FL-1409 (M5): a photo still waiting for its thumbnail is a calm placeholder, never the broken tile.
  it('shows the calm placeholder, not the broken tile, for a photo that is getting ready', async () => {
    const { baseElement } = render(ImageThumbnail, {
      url: '/test-thumbnail.jpg',
      altText: 'Test image',
      widthStyle: '200px',
      heightStyle: '150px',
      pending: true,
    });
    // It is calm from the start: the picture being asked for already has the placeholder's fill.
    expect(baseElement.querySelector('img')).toHaveClass('fl-thumb-pending');
    await fireEvent.error(baseElement.querySelector('img')!);

    const placeholder = baseElement.querySelector<HTMLElement>('[data-thumbnail-pending]')!;
    expect(placeholder).toHaveAccessibleName('frameleaf_thumbnail_pending');
    expect(placeholder).toHaveClass('fl-thumb-pending');
    // The size of the tile.
    expect(placeholder.style.width).toBe('200px');
    expect(placeholder.style.height).toBe('150px');
    expect(baseElement.querySelector('[data-broken-asset]')).toBeNull();
  });

  it('asks for a photo that is getting ready again by itself', async () => {
    vi.useFakeTimers();
    try {
      const { baseElement } = render(ImageThumbnail, {
        url: '/api/assets/a/thumbnail?size=thumbnail',
        altText: 'Test image',
        widthStyle: '200px',
        pending: true,
      });
      await fireEvent.error(baseElement.querySelector('img')!);
      expect(baseElement.querySelector('img')).toBeNull();

      await vi.advanceTimersByTimeAsync(30_000);
      expect(baseElement.querySelector('img')).toHaveAttribute('src', '/api/assets/a/thumbnail?size=thumbnail&retry=1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a clear tile, in the words it is given, for a photo that can’t be shown', async () => {
    const { baseElement } = render(ImageThumbnail, {
      url: '/test-thumbnail.jpg',
      altText: 'Test image',
      widthStyle: '200px',
      brokenLabel: 'Can’t show this photo',
    });
    await fireEvent.error(baseElement.querySelector('img')!);

    expect(baseElement.querySelector('[data-thumbnail-pending]')).toBeNull();
    expect(baseElement.querySelector('[data-broken-asset]')).toHaveAccessibleName('Can’t show this photo');
  });

  it('loads a new URL after an earlier thumbnail failed', async () => {
    const onComplete = vi.fn();
    const { baseElement, rerender } = render(ImageThumbnail, {
      url: '/first.jpg',
      altText: 'Test image',
      widthStyle: '200px',
      onComplete,
    });
    await fireEvent.error(baseElement.querySelector('img')!);
    expect(baseElement.querySelector('[data-broken-asset]')).not.toBeNull();
    await rerender({ url: '/second.jpg' });
    expect(baseElement.querySelector('[data-broken-asset]')).toBeNull();
    const image = baseElement.querySelector('img')!;
    expect(image.getAttribute('src')).toBe('/second.jpg');
    expect(image.getAttribute('alt')).toBe('');
    await fireEvent.load(image);
    expect(image.getAttribute('alt')).toBe('Test image');
    expect(onComplete.mock.calls).toEqual([[true], [false]]);
  });

  it('clears loaded accessibility state when the thumbnail URL changes', async () => {
    const { baseElement, rerender } = render(ImageThumbnail, {
      url: '/first.jpg',
      altText: 'Test image',
      widthStyle: '200px',
    });
    const first = baseElement.querySelector('img')!;
    await fireEvent.load(first);
    await rerender({ url: '/second.jpg' });
    const second = baseElement.querySelector('img')!;
    expect(second.getAttribute('src')).toBe('/second.jpg');
    expect(second.getAttribute('alt')).toBe('');
    await fireEvent.load(second);
    expect(second.getAttribute('alt')).toBe('Test image');
  });

  it('does not report an old image error against the replacement thumbnail', async () => {
    const onComplete = vi.fn();
    const { baseElement, rerender } = render(ImageThumbnail, {
      url: '/first.jpg',
      altText: 'Test image',
      widthStyle: '200px',
      onComplete,
    });
    const first = baseElement.querySelector('img')!;
    await rerender({ url: '/second.jpg' });
    await fireEvent.error(first);
    expect(baseElement.querySelector('[data-broken-asset]')).toBeNull();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('retries when it revisits a failed URL after displaying a different URL', async () => {
    const { baseElement, rerender } = render(ImageThumbnail, {
      url: '/failed.jpg',
      altText: 'Test image',
      widthStyle: '200px',
    });
    await fireEvent.error(baseElement.querySelector('img')!);
    await rerender({ url: '/intermediate.jpg' });
    await rerender({ url: '/failed.jpg' });
    const image = baseElement.querySelector('img');
    expect(image).not.toBeNull();
    expect(image!.getAttribute('src')).toBe('/failed.jpg');
    expect(baseElement.querySelector('[data-broken-asset]')).toBeNull();
  });
}

describe('ImageThumbnail', imageThumbnailSuite);

// FL-980: a library that makes previews when first viewed answers with a 3×7 placeholder while it makes one.
describe('a thumbnail made when first viewed (FL-980)', () => {
  const url = '/api/assets/a/thumbnail?size=thumbnail';
  /** The placeholder's width; it is 7 high. */
  const PLACEHOLDER = 3;
  let probes: HTMLImageElement[];

  const sized = (element: HTMLImageElement, size: number) => {
    Object.defineProperties(element, {
      naturalWidth: { value: size, configurable: true },
      naturalHeight: { value: size === PLACEHOLDER ? 7 : size, configurable: true },
    });
  };
  const answer = async (element: HTMLImageElement, size: number) => {
    sized(element, size);
    await fireEvent.load(element);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    probes = [];
    vi.stubGlobal('Image', function FakeImage() {
      const element = document.createElement('img');
      probes.push(element);
      return element;
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('shows a plain bordered square, not the stretched placeholder, and does not call it loaded', async () => {
    const onComplete = vi.fn();
    const { baseElement } = render(ImageThumbnail, { url, altText: 'Test image', widthStyle: '200px', onComplete });
    await answer(baseElement.querySelector('img')!, PLACEHOLDER);

    expect(baseElement.querySelector('img')).toBeNull();
    const square = baseElement.querySelector<HTMLElement>('[data-thumbnail-waiting]')!;
    expect(square).toHaveClass('fl-thumb-waiting');
    expect(square).toHaveAccessibleName('frameleaf_thumbnail_pending');
    expect(square.style.width).toBe('200px');
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('asks again behind the square, waiting longer each time, and shows the thumbnail once it is made', async () => {
    const onComplete = vi.fn();
    const { baseElement } = render(ImageThumbnail, { url, altText: 'Test image', widthStyle: '200px', onComplete });
    await answer(baseElement.querySelector('img')!, PLACEHOLDER);

    await vi.advanceTimersByTimeAsync(999);
    expect(probes).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(probes[0]).toHaveAttribute('src', `${url}&retry=1`);
    await answer(probes[0], PLACEHOLDER);

    await vi.advanceTimersByTimeAsync(1999);
    expect(probes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(probes[1]).toHaveAttribute('src', `${url}&retry=2`);
    await answer(probes[1], 250);

    expect(baseElement.querySelector('[data-thumbnail-waiting]')).toBeNull();
    const image = baseElement.querySelector('img')!;
    expect(image).toHaveAttribute('src', `${url}&retry=2`);
    await answer(image, 250);
    expect(image).toHaveAttribute('alt', 'Test image');
    expect(onComplete).toHaveBeenCalledWith(false);
  });

  it('stops asking after about 15 minutes', async () => {
    const { baseElement } = render(ImageThumbnail, { url, altText: 'Test image', widthStyle: '200px' });
    await answer(baseElement.querySelector('img')!, PLACEHOLDER);
    for (let index = 0; index < 35; index++) {
      await vi.advanceTimersByTimeAsync(30_000);
      await answer(probes[index], PLACEHOLDER);
    }

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(probes).toHaveLength(35);
    expect(baseElement.querySelector('[data-thumbnail-waiting]')).not.toBeNull();
  });

  it('stops asking when the tile leaves the screen', async () => {
    const { baseElement, unmount } = render(ImageThumbnail, { url, altText: 'Test image', widthStyle: '200px' });
    await answer(baseElement.querySelector('img')!, PLACEHOLDER);
    unmount();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(probes).toHaveLength(0);
  });

  it('does nothing more for an ordinary thumbnail', async () => {
    const { baseElement } = render(ImageThumbnail, { url, altText: 'Test image', widthStyle: '200px' });
    await answer(baseElement.querySelector('img')!, 250);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(probes).toHaveLength(0);
    expect(baseElement.querySelector('[data-thumbnail-waiting]')).toBeNull();
    expect(baseElement.querySelector('img')).toHaveAttribute('alt', 'Test image');
  });
});

// FL-1457 (FL-1409 leftover): the pending placeholder's band of light does not move under reduced motion. Component
// styles are not applied under jsdom, so this reads the stylesheet: the band animates, and the reduced-motion block
// stops it.
describe('pending placeholder under prefers-reduced-motion (FL-1457)', () => {
  const style = readFileSync('src/lib/components/assets/thumbnail/ImageThumbnail.svelte', 'utf8').split(
    '<style>',
    2,
  )[1];

  it('animates the band normally', () => {
    expect(style).toMatch(/:global\(\.fl-thumb-pending\) \{[^}]*animation: fl-thumb-pending [^;]*infinite;/);
  });

  it('stops it when reduced motion is asked for', () => {
    const reduced = style.slice(style.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reduced).toMatch(
      /^@media \(prefers-reduced-motion: reduce\) \{\s*:global\(\.fl-thumb-pending\) \{\s*animation: none;/,
    );
  });
});
