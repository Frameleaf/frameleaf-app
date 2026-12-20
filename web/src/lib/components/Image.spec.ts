import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ImageComponent from '$lib/components/Image.svelte';
import { cancelImageUrl as cancelSwImageUrl } from '$lib/utils/sw-messaging';

const cancelImageUrl = cancelSwImageUrl;
vi.mock('$lib/utils/sw-messaging', () => ({ cancelImageUrl: vi.fn() }));
const queryImage = (root: HTMLElement) => root.querySelector('img');
const resetTimersAndMocks = () => {
  vi.useRealTimers();
  vi.mocked(cancelImageUrl).mockClear();
};

function imageSuite() {
  beforeEach(resetTimersAndMocks);
  afterEach(async () => {
    cleanup();
    if (vi.isFakeTimers()) {
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  function renderingAndAttributesSuite() {
    it('renders an img element matching the provided src', () => {
      const { baseElement } = render(ImageComponent, { src: '/sample.jpg', alt: 'sample' });
      const imageEl = queryImage(baseElement);
      expect(imageEl).not.toBeNull();
      expect(imageEl?.getAttribute('src')).toBe('/sample.jpg');
    });
    it('omits the img element when src is undefined', () => {
      const { baseElement } = render(ImageComponent, { src: undefined });
      expect(queryImage(baseElement)).toBeNull();
    });
    it('forwards standard HTML attributes to the underlying img element', () => {
      const { baseElement } = render(ImageComponent, {
        src: '/sample.jpg',
        alt: 'forwarded alt',
        class: 'custom-image',
        draggable: false,
      });
      const imageEl = queryImage(baseElement)!;
      expect(imageEl.getAttribute('alt')).toBe('forwarded alt');
      expect(imageEl.getAttribute('draggable')).toBe('false');
    });
  }
  describe('rendering and attributes', renderingAndAttributesSuite);
  function lifecycleCallbacksSuite() {
    it('invokes onStart once when mounted with a src', () => {
      const handleStart = vi.fn();
      render(ImageComponent, { src: '/sample.jpg', onStart: handleStart });
      expect(handleStart).toHaveBeenCalledTimes(1);
    });
    it('invokes onLoad when the img element dispatches a load event', async () => {
      const handleLoad = vi.fn();
      const { baseElement } = render(ImageComponent, { src: '/sample.jpg', onLoad: handleLoad });
      await fireEvent.load(queryImage(baseElement)!);
      expect(handleLoad).toHaveBeenCalledTimes(1);
    });
    it('invokes onError with an Error detailing the failed URL on load failure', async () => {
      const handleError = vi.fn();
      const { baseElement } = render(ImageComponent, { src: '/broken.jpg', onError: handleError });
      await fireEvent.error(queryImage(baseElement)!);
      expect(handleError).toHaveBeenCalledTimes(1);
      const [receivedError] = handleError.mock.calls[0];
      expect(receivedError).toBeInstanceOf(Error);
      expect(receivedError.message).toBe('Failed to load image: /broken.jpg');
    });
    it('suppresses late load events fired after unmount', async () => {
      const handleLoad = vi.fn();
      const { baseElement, unmount } = render(ImageComponent, { src: '/sample.jpg', onLoad: handleLoad });
      const imageEl = queryImage(baseElement)!;
      unmount();
      await fireEvent.load(imageEl);
      expect(handleLoad).not.toHaveBeenCalled();
    });
    it('suppresses late error events fired after unmount', async () => {
      const handleError = vi.fn();
      const { baseElement, unmount } = render(ImageComponent, { src: '/sample.jpg', onError: handleError });
      const imageEl = queryImage(baseElement)!;
      unmount();
      await fireEvent.error(imageEl);
      expect(handleError).not.toHaveBeenCalled();
    });
  }
  describe('load, error, and start callbacks', lifecycleCallbacksSuite);
  // Placeholder pending response behavior (FL-980)
  it('takes a picture the server is still making as an error, unless the caller waits for it (FL-980)', async () => {
    const placeholder = async (props: { onPending?: () => void }) => {
      const onLoad = vi.fn();
      const onError = vi.fn();
      const { baseElement, unmount } = render(ImageComponent, { src: '/test.jpg', onLoad, onError, ...props });
      const img = baseElement.querySelector('img')!;
      Object.defineProperties(img, { naturalWidth: { value: 3 }, naturalHeight: { value: 7 } });
      await fireEvent.load(img);
      unmount();
      expect(onLoad).not.toHaveBeenCalled();
      return onError;
    };
    expect(await placeholder({})).toHaveBeenCalledOnce();

    const onPending = vi.fn();
    expect(await placeholder({ onPending })).not.toHaveBeenCalled();
    expect(onPending).toHaveBeenCalledOnce();
  });

  function unmountCancellationSuite() {
    it('defers cancelImageUrl until unmount and flushes on timer run', () => {
      vi.useFakeTimers();
      const view = render(ImageComponent, { src: '/cancel-me.jpg' });
      expect(vi.mocked(cancelImageUrl)).toHaveBeenCalledTimes(0);
      view.unmount();
      vi.runAllTimers();
      expect(cancelImageUrl).toHaveBeenCalledExactlyOnceWith('/cancel-me.jpg');
    });
  }
  describe('unmount cancellation', unmountCancellationSuite);

  it('leaves a shared image loading until the last element using it unmounts', () => {
    vi.useFakeTimers();
    const first = render(ImageComponent, { src: '/shared.jpg' });
    const second = render(ImageComponent, { src: '/shared.jpg' });
    first.unmount();
    vi.runAllTimers();
    expect(cancelImageUrl).not.toHaveBeenCalled();
    second.unmount();
    vi.runAllTimers();
    expect(cancelImageUrl).toHaveBeenCalledExactlyOnceWith('/shared.jpg');
  });

  function verifySameUpdateReplacementKeepsLoading() {
    vi.useFakeTimers();
    const first = render(ImageComponent, { src: '/replaced.jpg' });
    first.unmount();
    const second = render(ImageComponent, { src: '/replaced.jpg' });
    vi.runAllTimers();
    expect(cancelImageUrl).not.toHaveBeenCalled();
    second.unmount();
    vi.runAllTimers();
    expect(cancelImageUrl).toHaveBeenCalledExactlyOnceWith('/replaced.jpg');
  }
  it(
    'leaves the image loading for an element that replaces it in the same update',
    verifySameUpdateReplacementKeepsLoading,
  );
  // Source transitions and shared-ownership lifecycle
  it('replaces the image and restarts when the source changes', async () => {
    const onStart = vi.fn();
    const { baseElement, rerender } = render(ImageComponent, { src: '/first.jpg', onStart });
    const first = baseElement.querySelector('img')!;
    await rerender({ src: '/second.jpg' });
    const second = baseElement.querySelector('img')!;
    expect(second.getAttribute('src')).toBe('/second.jpg');
    expect(second).not.toBe(first);
    expect(onStart).toHaveBeenCalledTimes(2);
  });

  it('removes an undefined source and can load again', async () => {
    const { baseElement, rerender } = render(ImageComponent, { src: '/first.jpg' });
    await rerender({ src: undefined });
    expect(baseElement.querySelector('img')).toBeNull();
    await rerender({ src: '/second.jpg' });
    expect(baseElement.querySelector('img')!.getAttribute('src')).toBe('/second.jpg');
  });

  it('ignores late events from the replaced image', async () => {
    const onLoad = vi.fn();
    const onError = vi.fn();
    const { baseElement, rerender } = render(ImageComponent, { src: '/first.jpg', onLoad, onError });
    const first = baseElement.querySelector('img')!;
    await rerender({ src: '/second.jpg' });
    await fireEvent.load(first);
    await fireEvent.error(first);
    expect(onLoad).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    await fireEvent.load(baseElement.querySelector('img')!);
    expect(onLoad).toHaveBeenCalledOnce();
  });

  it('keeps shared ownership when one component changes its source', async () => {
    vi.useFakeTimers();
    const first = render(ImageComponent, { src: '/shared.jpg' });
    const second = render(ImageComponent, { src: '/shared.jpg' });
    await first.rerender({ src: '/replacement.jpg' });
    vi.runAllTimers();
    expect(cancelImageUrl).not.toHaveBeenCalled();
    second.unmount();
    vi.runAllTimers();
    expect(cancelImageUrl).toHaveBeenCalledExactlyOnceWith('/shared.jpg');
    first.unmount();
    vi.runAllTimers();
    expect(vi.mocked(cancelImageUrl).mock.calls).toEqual([['/shared.jpg'], ['/replacement.jpg']]);
  });

  it('does not cancel a URL that is reacquired before its deferred cancellation', async () => {
    vi.useFakeTimers();
    const { rerender, unmount } = render(ImageComponent, { src: '/reused.jpg' });
    await rerender({ src: undefined });
    await rerender({ src: '/reused.jpg' });
    vi.runAllTimers();
    expect(cancelImageUrl).not.toHaveBeenCalled();
    unmount();
    vi.runAllTimers();
    expect(cancelImageUrl).toHaveBeenCalledExactlyOnceWith('/reused.jpg');
  });

  it('sends one cancellation per URL after rapid source reuse and unmount', async () => {
    vi.useFakeTimers();
    const { rerender, unmount } = render(ImageComponent, { src: '/cycled.jpg' });
    await rerender({ src: '/intermediate.jpg' });
    await rerender({ src: '/cycled.jpg' });
    unmount();
    vi.runAllTimers();
    expect(vi.mocked(cancelImageUrl).mock.calls).toEqual([['/cycled.jpg'], ['/intermediate.jpg']]);
  });
}

describe('Image', imageSuite);
