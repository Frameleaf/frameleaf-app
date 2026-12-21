import type { LoadImageFunction } from '$lib/actions/image-loader.svelte';
import { cancelImageUrl } from '$lib/utils/sw-messaging';

export type ImageQuality = 'thumbnail' | 'preview' | 'original';

export type ImageStatus = 'unloaded' | 'success' | 'error';

export type ImageLoaderStatus = {
  urls: Record<ImageQuality, string | undefined>;
  quality: Record<ImageQuality, ImageStatus>;
  started: boolean;
  hasError: boolean;
};

type ImageLoaderCallbacks = {
  onUrlChange?: (url: string) => void;
  onImageReady?: () => void;
  onError?: () => void;
};

export type QualityConfig = {
  url: string;
  quality: ImageQuality;
  onAfterLoad?: (loader: AdaptiveImageLoader) => void;
  onAfterError?: (loader: AdaptiveImageLoader) => void;
};

export type QualityList = [
  QualityConfig & { quality: 'thumbnail' },
  QualityConfig & { quality: 'preview' },
  QualityConfig & { quality: 'original' },
];

type PendingRequest = {
  cleanup?: () => void;
};

const QUALITY_RANK: Record<ImageQuality, number> = {
  thumbnail: 0,
  preview: 1,
  original: 2,
};

export class AdaptiveImageLoader {
  #inflight = new Map<ImageQuality, PendingRequest>();
  #configs: Record<ImageQuality, QualityConfig>;
  #preloading = false;
  #bestRank = -1;
  #disposed = false;

  status = $state<ImageLoaderStatus>({
    started: false,
    hasError: false,
    urls: { thumbnail: undefined, preview: undefined, original: undefined },
    quality: { thumbnail: 'unloaded', preview: 'unloaded', original: 'unloaded' },
  });

  constructor(
    readonly qualityList: QualityList,
    private readonly callbacks?: ImageLoaderCallbacks,
    private readonly imageLoader?: LoadImageFunction,
  ) {
    this.#configs = {
      thumbnail: qualityList[0],
      preview: qualityList[1],
      original: qualityList[2],
    };
    this.status.urls.thumbnail = qualityList[0].url;
  }

  start(): void {
    if (this.#disposed || this.#preloading) {
      return;
    }
    if (!this.imageLoader) {
      throw new Error('Start requires imageLoader to be specified');
    }

    this.#preloading = true;
    this.#beginLoad('thumbnail');
  }

  onStart(_: ImageQuality): void {
    if (this.#disposed) {
      return;
    }
    this.status.started = true;
  }

  onLoad(quality: ImageQuality): void {
    if (this.#disposed) {
      return;
    }

    const activeUrl = this.status.urls[quality];
    if (!activeUrl) {
      return;
    }

    const rank = QUALITY_RANK[quality];
    if (rank <= this.#bestRank) {
      return;
    }

    const config = this.#configs[quality];
    this.#bestRank = rank;
    this.status.quality[quality] = 'success';

    this.callbacks?.onUrlChange?.(config.url);
    if (this.#disposed) {
      return;
    }

    this.callbacks?.onImageReady?.();
    if (!this.#disposed) {
      config.onAfterLoad?.(this);
    }
  }

  onError(quality: ImageQuality): void {
    if (this.#disposed) {
      return;
    }

    const config = this.#configs[quality];
    this.status.hasError = true;
    this.status.quality[quality] = 'error';
    this.status.urls[quality] = undefined;

    this.callbacks?.onError?.();
    if (!this.#disposed) {
      config.onAfterError?.(this);
    }
  }

  trigger(quality: ImageQuality): boolean {
    if (this.#disposed) {
      return false;
    }

    const config = this.#configs[quality];
    if (!config.url) {
      config.onAfterError?.(this);
      return false;
    }

    const existingUrl = this.status.urls[quality];
    if (existingUrl) {
      return true;
    }

    this.status.hasError = false;
    this.status.quality[quality] = 'unloaded';
    this.status.urls[quality] = config.url;
    this.#beginLoad(quality);
    return false;
  }

  destroy(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;

    if (this.imageLoader) {
      const pending = [...this.#inflight.values()];
      this.#inflight.clear();
      for (const request of pending) {
        request.cleanup?.();
      }
      return;
    }

    for (const config of this.qualityList) {
      cancelImageUrl(config.url);
    }
  }

  #beginLoad(quality: ImageQuality): void {
    if (!this.imageLoader) {
      return;
    }

    const handle: PendingRequest = {};
    this.#inflight.set(quality, handle);

    const settle = (notify: () => void) => {
      if (this.#disposed || this.#inflight.get(quality) !== handle) {
        return;
      }
      this.#inflight.delete(quality);
      handle.cleanup?.();
      notify();
    };

    const cleanup = this.imageLoader(
      this.#configs[quality].url,
      () => settle(() => this.onLoad(quality)),
      () => settle(() => this.onError(quality)),
      () => {
        if (this.#inflight.get(quality) === handle) {
          this.onStart(quality);
        }
      },
    );

    // Handle loaders that settle or destroy synchronously before returning their cleanup hook.
    if (this.#inflight.get(quality) === handle) {
      handle.cleanup = cleanup;
    } else {
      cleanup();
    }
  }
}
