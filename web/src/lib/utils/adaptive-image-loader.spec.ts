import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadImage, type LoadImageFunction } from '$lib/actions/image-loader.svelte';
import {
  AdaptiveImageLoader as ImageQualityLoader,
  type QualityList as ImageQualityList,
} from '$lib/utils/adaptive-image-loader.svelte';
import { cancelImageUrl as cancelSwUrl } from '$lib/utils/sw-messaging';

const AdaptiveImageLoader = ImageQualityLoader;
const cancelImageUrl = cancelSwUrl;
vi.mock('$lib/utils/sw-messaging', () => ({ cancelImageUrl: vi.fn() }));
type StageCallbacks = Partial<Record<'thumbnail' | 'preview' | 'original', (loader: ImageQualityLoader) => void>>;
const createQualityList = (hooks?: {
  onAfterLoad?: StageCallbacks;
  onAfterError?: StageCallbacks;
  urls?: Partial<Record<'thumbnail' | 'preview' | 'original', string>>;
}): ImageQualityList => [
  {
    quality: 'thumbnail',
    url: hooks?.urls?.thumbnail ?? '/thumbnail.jpg',
    onAfterLoad: hooks?.onAfterLoad?.thumbnail,
    onAfterError: hooks?.onAfterError?.thumbnail,
  },
  {
    quality: 'preview',
    url: hooks?.urls?.preview ?? '/preview.jpg',
    onAfterLoad: hooks?.onAfterLoad?.preview,
    onAfterError: hooks?.onAfterError?.preview,
  },
  {
    quality: 'original',
    url: hooks?.urls?.original ?? '/original.jpg',
    onAfterLoad: hooks?.onAfterLoad?.original,
    onAfterError: hooks?.onAfterError?.original,
  },
];
function controlledImageLoader() {
  const requests: {
    url: string;
    onLoad: () => void;
    onError: () => void;
    onStart?: () => void;
    destroy: ReturnType<typeof vi.fn>;
  }[] = [];
  const imageLoader: LoadImageFunction = (url, onLoad, onError, onStart) => {
    const destroy = vi.fn();
    requests.push({ url, onLoad, onError, onStart, destroy });
    onStart?.();
    return destroy;
  };
  return { imageLoader, requests };
}
function coreStateSuite() {
  beforeEach(() => void vi.clearAllMocks());
  function initialStateSuite() {
    function checksInitialUrls() {
      const instance = new ImageQualityLoader(createQualityList());
      expect(instance.status.urls).toEqual({ thumbnail: '/thumbnail.jpg', preview: undefined, original: undefined });
    }
    function checksInitialQualities() {
      const instance = new ImageQualityLoader(createQualityList());
      expect(instance.status.quality).toEqual({ thumbnail: 'unloaded', preview: 'unloaded', original: 'unloaded' });
    }
    it('populates only the thumbnail URL on construction', checksInitialUrls);
    it('marks every quality tier as unloaded before loading begins', checksInitialQualities);
  }
  function onStartSuite() {
    function marksStartedOnTierStart() {
      const instance = new ImageQualityLoader(createQualityList());
      expect(instance.status.started).toBe(false);
      instance.onStart('thumbnail');
      expect(instance.status.started).toBe(true);
    }
    function ignoresStartAfterDestroy() {
      const instance = new ImageQualityLoader(createQualityList());
      instance.destroy();
      instance.onStart('thumbnail');
      expect(instance.status.started).toBe(false);
    }
    it('flips started to true when a tier starts loading', marksStartedOnTierStart);
    it('does nothing once the loader has been destroyed', ignoresStartAfterDestroy);
  }
  function onLoadSuite() {
    function marksSuccessAndNotifies() {
      const handleUrlChange = vi.fn();
      const handleReady = vi.fn();
      const callbacks = { onUrlChange: handleUrlChange, onImageReady: handleReady };
      const instance = new ImageQualityLoader(createQualityList(), callbacks);
      instance.onLoad('thumbnail');
      expect(instance.status.quality.thumbnail).toBe('success');
      expect(handleUrlChange).toHaveBeenCalledWith('/thumbnail.jpg');
      expect(handleReady).toHaveBeenCalledOnce();
    }
    function runsAfterLoadHook() {
      const afterLoadSpy = vi.fn();
      const instance = new ImageQualityLoader(createQualityList({ onAfterLoad: { thumbnail: afterLoadSpy } }));
      instance.onLoad('thumbnail');
      expect(afterLoadSpy).toHaveBeenCalledWith(instance);
    }
    function ignoresUnactivatedTier() {
      const handleReady = vi.fn();
      const instance = new ImageQualityLoader(createQualityList(), { onImageReady: handleReady });
      instance.onLoad('preview');
      expect(instance.status.quality.preview).toBe('unloaded');
      expect(handleReady).not.toHaveBeenCalled();
    }
    function preventsDowngradeAfterHigherTier() {
      const handleUrlChange = vi.fn();
      const instance = new ImageQualityLoader(createQualityList(), { onUrlChange: handleUrlChange });
      instance.onLoad('thumbnail');
      instance.trigger('preview');
      instance.onLoad('preview');
      handleUrlChange.mockClear();
      instance.onLoad('thumbnail');
      expect(handleUrlChange).not.toHaveBeenCalled();
    }
    function ignoresLoadAfterDestroy() {
      const handleReady = vi.fn();
      const instance = new ImageQualityLoader(createQualityList(), { onImageReady: handleReady });
      instance.destroy();
      instance.onLoad('thumbnail');
      expect(handleReady).not.toHaveBeenCalled();
    }
    it('marks the tier as succeeded and notifies url and readiness callbacks', marksSuccessAndNotifies);
    it('invokes the tier onAfterLoad hook with the loader instance', runsAfterLoadHook);
    it('skips handling load events for tiers whose URL has not been activated', ignoresUnactivatedTier);
    it(
      'does not downgrade the active URL when a lower tier finishes after a higher tier',
      preventsDowngradeAfterHigherTier,
    );
    it('does nothing when called after destroy', ignoresLoadAfterDestroy);
  }
  function onErrorSuite() {
    function marksErrorAndClearsUrl() {
      const handleError = vi.fn();
      const instance = new ImageQualityLoader(createQualityList(), { onError: handleError });
      instance.onError('thumbnail');
      expect(instance.status.quality.thumbnail).toBe('error');
      expect(instance.status.urls.thumbnail).toBeUndefined();
      expect(instance.status.hasError).toBe(true);
      expect(handleError).toHaveBeenCalledOnce();
    }
    function runsAfterErrorHook() {
      const afterErrorSpy = vi.fn();
      const instance = new ImageQualityLoader(createQualityList({ onAfterError: { thumbnail: afterErrorSpy } }));
      instance.onError('thumbnail');
      expect(afterErrorSpy).toHaveBeenCalledWith(instance);
    }
    function ignoresErrorAfterDestroy() {
      const handleError = vi.fn();
      const instance = new ImageQualityLoader(createQualityList(), { onError: handleError });
      instance.destroy();
      instance.onError('thumbnail');
      expect(handleError).not.toHaveBeenCalled();
    }
    it('records the tier error, clears its URL, sets hasError, and fires onError', marksErrorAndClearsUrl);
    it('invokes the tier onAfterError hook with the loader instance', runsAfterErrorHook);
    it('does nothing after destroy', ignoresErrorAfterDestroy);
  }
  function triggerSuite() {
    const anyCallback = expect.any(Function);
    function activatesNewTier() {
      const instance = new ImageQualityLoader(createQualityList());
      const alreadyActive = instance.trigger('preview');
      expect(alreadyActive).toBe(false);
      expect(instance.status.urls.preview).toBe('/preview.jpg');
    }
    function returnsTrueForActiveTier() {
      const instance = new ImageQualityLoader(createQualityList());
      expect(instance.trigger('thumbnail')).toBe(true);
    }
    function clearsErrorOnNextTrigger() {
      const instance = new ImageQualityLoader(createQualityList());
      instance.onError('thumbnail');
      expect(instance.status.hasError).toBe(true);
      instance.trigger('preview');
      expect(instance.status.hasError).toBe(false);
    }
    function invokesCustomLoader() {
      const customLoader = vi.fn(() => vi.fn());
      const instance = new ImageQualityLoader(createQualityList(), undefined, customLoader);
      instance.trigger('preview');
      expect(customLoader).toHaveBeenCalledWith('/preview.jpg', anyCallback, anyCallback, anyCallback);
    }
    function returnsFalseAfterDestroy() {
      const instance = new ImageQualityLoader(createQualityList());
      instance.destroy();
      expect(instance.trigger('preview')).toBe(false);
    }
    function callsAfterErrorForEmptyUrl() {
      const afterErrorSpy = vi.fn();
      const list = createQualityList({ urls: { preview: '' }, onAfterError: { preview: afterErrorSpy } });
      const instance = new ImageQualityLoader(list);
      expect(instance.trigger('preview')).toBe(false);
      expect(afterErrorSpy).toHaveBeenCalledWith(instance);
    }
    it('activates the requested tier URL and returns false for a newly triggered tier', activatesNewTier);
    it('returns true when the tier URL is already populated', returnsTrueForActiveTier);
    it('resets hasError when triggering a subsequent tier', clearsErrorOnNextTrigger);
    it('dispatches the custom imageLoader with the tier URL and callbacks', invokesCustomLoader);
    it('returns false without mutating state after destroy', returnsFalseAfterDestroy);
    it('invokes onAfterError immediately and returns false when the tier URL is empty', callsAfterErrorForEmptyUrl);
  }
  function startSuite() {
    const anyCallback = expect.any(Function);
    function throwsWithoutLoader() {
      const instance = new ImageQualityLoader(createQualityList());
      expect(() => instance.start()).toThrow('Start requires imageLoader to be specified');
    }
    function startsThumbnailWithLoader() {
      const customLoader = vi.fn(() => vi.fn());
      const instance = new ImageQualityLoader(createQualityList(), undefined, customLoader);
      instance.start();
      expect(customLoader).toHaveBeenCalledWith('/thumbnail.jpg', anyCallback, anyCallback, anyCallback);
    }
    it('throws when invoked without an imageLoader configured', throwsWithoutLoader);
    it('begins loading the thumbnail tier through the provided imageLoader', startsThumbnailWithLoader);
  }
  function destroySuite() {
    function cancelsAllUrlsWithoutLoader() {
      const instance = new ImageQualityLoader(createQualityList());
      instance.destroy();
      expect(vi.mocked(cancelSwUrl).mock.calls).toEqual([['/thumbnail.jpg'], ['/preview.jpg'], ['/original.jpg']]);
    }
    function runsLoaderTeardown() {
      const teardown = vi.fn();
      const customLoader = vi.fn(() => teardown);
      const instance = new ImageQualityLoader(createQualityList(), undefined, customLoader);
      instance.start();
      instance.destroy();
      expect(teardown).toHaveBeenCalledOnce();
      expect(cancelSwUrl).not.toHaveBeenCalled();
    }
    it(
      'sends cancellation messages for all configured URLs when no imageLoader is supplied',
      cancelsAllUrlsWithoutLoader,
    );
    it('invokes active imageLoader teardown callbacks instead of service worker cancellation', runsLoaderTeardown);
  }
  function progressiveChainingSuite() {
    function chainsFromAfterLoad() {
      const chainedSpy = vi.fn();
      function onThumbnailLoaded(current: ImageQualityLoader) {
        chainedSpy();
        current.trigger('preview');
      }
      const instance = new ImageQualityLoader(createQualityList({ onAfterLoad: { thumbnail: onThumbnailLoaded } }));
      instance.onLoad('thumbnail');
      expect(chainedSpy).toHaveBeenCalledOnce();
      expect(instance.status.urls.preview).toBe('/preview.jpg');
    }
    function chainsFromAfterError() {
      const onAfterError: StageCallbacks = { thumbnail: (current) => current.trigger('preview') };
      const instance = new ImageQualityLoader(createQualityList({ onAfterError }));
      instance.onError('thumbnail');
      expect(instance.status.urls.preview).toBe('/preview.jpg');
    }
    it('advances to preview from the thumbnail onAfterLoad hook', chainsFromAfterLoad);
    it('falls back to preview from the thumbnail onAfterError hook', chainsFromAfterError);
  }
  describe('initial state', initialStateSuite);
  describe('onStart behavior', onStartSuite);
  describe('onLoad behavior', onLoadSuite);
  describe('onError behavior', onErrorSuite);
  describe('trigger behavior', triggerSuite);
  describe('start behavior', startSuite);
  describe('destroy cleanup', destroySuite);
  describe('progressive tier chaining', progressiveChainingSuite);
  describe('request lifecycle', () => {
    afterEach(() => vi.restoreAllMocks());
    it('starts the thumbnail only once, including after it completes', () => {
      const { imageLoader, requests } = controlledImageLoader();
      const loader = new AdaptiveImageLoader(createQualityList(), undefined, imageLoader);
      loader.start();
      loader.start();
      requests[0].onLoad();
      loader.start();
      expect(requests.map(({ url }) => url)).toEqual(['/thumbnail.jpg']);
    });

    it('does not start requests after destroy', () => {
      const { imageLoader, requests } = controlledImageLoader();
      const loader = new AdaptiveImageLoader(createQualityList(), undefined, imageLoader);
      loader.destroy();
      loader.start();
      expect(requests).toHaveLength(0);
      expect(loader.status.started).toBe(false);
    });

    it('cleans up each pending request only once', () => {
      const { imageLoader, requests } = controlledImageLoader();
      const loader = new AdaptiveImageLoader(createQualityList(), undefined, imageLoader);
      loader.start();
      loader.trigger('preview');
      loader.destroy();
      loader.destroy();
      expect(requests[0].destroy).toHaveBeenCalledOnce();
      expect(requests[1].destroy).toHaveBeenCalledOnce();
    });

    it('sends service worker cancellation only once for each configured URL', () => {
      const loader = new AdaptiveImageLoader(createQualityList());
      loader.destroy();
      loader.destroy();
      expect(vi.mocked(cancelImageUrl).mock.calls).toEqual([['/thumbnail.jpg'], ['/preview.jpg'], ['/original.jpg']]);
    });

    it('releases settled requests before retrying and ignores their late callbacks', () => {
      const { imageLoader, requests } = controlledImageLoader();
      const onError = vi.fn();
      const onImageReady = vi.fn();
      const loader = new AdaptiveImageLoader(createQualityList(), { onError, onImageReady }, imageLoader);
      loader.trigger('preview');
      requests[0].onError();
      expect(requests[0].destroy).toHaveBeenCalledOnce();
      expect(loader.trigger('preview')).toBe(false);
      expect(loader.status.quality.preview).toBe('unloaded');
      expect(loader.status.hasError).toBe(false);
      requests[0].onStart?.();
      requests[0].onLoad();
      requests[0].onError();
      expect(loader.status.urls.preview).toBe('/preview.jpg');
      expect(loader.status.quality.preview).toBe('unloaded');
      expect(loader.status.hasError).toBe(false);
      expect(onError).toHaveBeenCalledOnce();
      expect(onImageReady).not.toHaveBeenCalled();
      requests[1].onLoad();
      expect(loader.status.quality.preview).toBe('success');
      expect(onImageReady).toHaveBeenCalledOnce();
      loader.destroy();
      expect(requests[0].destroy).toHaveBeenCalledOnce();
      expect(requests[1].destroy).toHaveBeenCalledOnce();
    });

    it('keeps progressive fallback and quality ordering while releasing completed requests', () => {
      const { imageLoader, requests } = controlledImageLoader();
      const onUrlChange = vi.fn();
      const qualityList = createQualityList({
        onAfterError: {
          thumbnail: (loader) => loader.trigger('preview'),
          preview: (loader) => loader.trigger('original'),
        },
      });
      const loader = new AdaptiveImageLoader(qualityList, { onUrlChange }, imageLoader);
      loader.start();
      requests[0].onError();
      requests[1].onError();
      requests[2].onLoad();
      requests[0].onLoad();
      requests[1].onError();
      expect(requests.map(({ url }) => url)).toEqual(['/thumbnail.jpg', '/preview.jpg', '/original.jpg']);
      expect(onUrlChange).toHaveBeenCalledExactlyOnceWith('/original.jpg');
      expect(loader.status.quality).toEqual({ thumbnail: 'error', preview: 'error', original: 'success' });
      expect(loader.status.hasError).toBe(false);
      expect(requests.every(({ destroy }) => destroy.mock.calls.length === 1)).toBe(true);
      loader.destroy();
      expect(requests.every(({ destroy }) => destroy.mock.calls.length === 1)).toBe(true);
    });

    it('cleans up requests that synchronously finish or destroy the loader', () => {
      const destroy = vi.fn();
      const imageLoader: LoadImageFunction = (_url, onLoad, _onError, onStart) => {
        onStart?.();
        onLoad();
        return destroy;
      };
      const loader = new AdaptiveImageLoader(
        createQualityList(),
        { onImageReady: () => loader.destroy() },
        imageLoader,
      );
      loader.start();
      expect(loader.status.quality.thumbnail).toBe('success');
      expect(destroy).toHaveBeenCalledOnce();
      loader.destroy();
      expect(destroy).toHaveBeenCalledOnce();
    });

    it('stops lifecycle callbacks if an earlier callback destroys the loader', () => {
      const onImageReady = vi.fn();
      const onAfterLoad = vi.fn();
      const qualityList = createQualityList({ onAfterLoad: { thumbnail: onAfterLoad } });
      const loader = new AdaptiveImageLoader(qualityList, {
        onUrlChange: () => loader.destroy(),
        onImageReady,
      });
      loader.onLoad('thumbnail');
      expect(onImageReady).not.toHaveBeenCalled();
      expect(onAfterLoad).not.toHaveBeenCalled();
    });

    it('releases the real preload image listeners after completion', () => {
      const image = document.createElement('img');
      vi.spyOn(document, 'createElement').mockReturnValueOnce(image);
      const onImageReady = vi.fn();
      const loader = new AdaptiveImageLoader(createQualityList(), { onImageReady }, loadImage);
      loader.start();
      image.dispatchEvent(new Event('load'));
      expect(loader.status.quality.thumbnail).toBe('success');
      expect(onImageReady).toHaveBeenCalledOnce();
      expect(cancelImageUrl).toHaveBeenCalledExactlyOnceWith('/thumbnail.jpg');
      image.dispatchEvent(new Event('error'));
      expect(loader.status.hasError).toBe(false);
      loader.destroy();
      expect(cancelImageUrl).toHaveBeenCalledOnce();
    });
  });
}
describe('AdaptiveImageLoader suite', coreStateSuite);
