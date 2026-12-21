import type { AssetResponseDto, SharedLinkResponseDto } from '@frameleaf/sdk';
import { loadImage } from '$lib/actions/image-loader.svelte';
import { getAssetUrls } from '$lib/utils';
import { AdaptiveImageLoader, type QualityList } from '$lib/utils/adaptive-image-loader.svelte';

export interface PreloadCursor {
  current: AssetResponseDto;
  nextAsset?: AssetResponseDto;
  previousAsset?: AssetResponseDto;
}

type NavigationDirection = 'previous' | 'next';

const createPreloadQualities = (
  asset: AssetResponseDto,
  sharedLink: SharedLinkResponseDto | undefined,
): QualityList => {
  const urls = getAssetUrls(asset, sharedLink);
  const advanceToPreview = (loader: AdaptiveImageLoader) => loader.trigger('preview');

  return [
    {
      quality: 'thumbnail',
      url: urls.thumbnail,
      onAfterLoad: advanceToPreview,
      onAfterError: advanceToPreview,
    },
    {
      quality: 'preview',
      url: urls.preview,
      onAfterError: (loader) => loader.trigger('original'),
    },
    {
      quality: 'original',
      url: urls.original,
    },
  ];
};

export class PreloadManager {
  private activeLoader: AdaptiveImageLoader | undefined;
  private forwardLoader: AdaptiveImageLoader | undefined;
  private backwardLoader: AdaptiveImageLoader | undefined;

  private launchLoader(
    asset: AssetResponseDto | undefined,
    sharedLink: SharedLinkResponseDto | undefined,
  ): AdaptiveImageLoader | undefined {
    if (!asset) {
      return undefined;
    }

    const loader = new AdaptiveImageLoader(createPreloadQualities(asset, sharedLink), undefined, loadImage);
    loader.start();
    return loader;
  }

  private releaseActive() {
    this.activeLoader?.destroy();
    this.activeLoader = undefined;
  }

  private releaseForward() {
    this.forwardLoader?.destroy();
    this.forwardLoader = undefined;
  }

  private releaseBackward() {
    this.backwardLoader?.destroy();
    this.backwardLoader = undefined;
  }

  cancelBeforeNavigation(direction: NavigationDirection) {
    if (direction === 'next') {
      this.releaseBackward();
    } else {
      this.releaseForward();
    }
  }

  updateAfterNavigation(
    previousCursor: PreloadCursor,
    nextCursor: PreloadCursor,
    sharedLink: SharedLinkResponseDto | undefined,
  ) {
    const steppedForward = nextCursor.current.id === previousCursor.nextAsset?.id;
    const steppedBackward = nextCursor.current.id === previousCursor.previousAsset?.id;

    this.releaseActive();

    if (steppedForward) {
      this.activeLoader = this.forwardLoader;
      this.forwardLoader = undefined;
      this.releaseBackward();
      this.forwardLoader = this.launchLoader(nextCursor.nextAsset, sharedLink);
      return;
    }

    if (steppedBackward) {
      this.activeLoader = this.backwardLoader;
      this.backwardLoader = undefined;
      this.releaseForward();
      this.backwardLoader = this.launchLoader(nextCursor.previousAsset, sharedLink);
      return;
    }

    this.releaseBackward();
    this.releaseForward();
    this.backwardLoader = this.launchLoader(nextCursor.previousAsset, sharedLink);
    this.forwardLoader = this.launchLoader(nextCursor.nextAsset, sharedLink);
  }

  initializePreloads(cursor: PreloadCursor, sharedLink: SharedLinkResponseDto | undefined) {
    this.destroy();
    if (cursor.nextAsset) {
      this.forwardLoader = this.launchLoader(cursor.nextAsset, sharedLink);
    }
    if (cursor.previousAsset) {
      this.backwardLoader = this.launchLoader(cursor.previousAsset, sharedLink);
    }
  }

  destroy() {
    this.releaseActive();
    this.releaseForward();
    this.releaseBackward();
  }
}

export const preloadManager = new PreloadManager();
