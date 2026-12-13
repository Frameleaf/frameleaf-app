import { getAssetInfo, getAssetOcr, getFaces } from '@frameleaf/sdk';
import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';

const defaultSerializer = <K>(params: K) => JSON.stringify(params);

export const ASSET_CACHE_MAX_SIZE = 200;
export const OCR_CACHE_MAX_SIZE = 100;
export const FACE_CACHE_MAX_SIZE = 100;

class AsyncCache<K, V> {
  #cache = new Map<string, V>();
  #pending = new Map<string, { promise: Promise<V> }>();
  #inFlight = new Map<string, number>();
  #generation = 0;
  #cacheGeneration = 0;
  #keyGenerations = new Map<string, number>();

  constructor(
    private fetcher: (params: K) => Promise<V>,
    private maxSize: number,
  ) {}

  #setCached(cacheKey: string, value: V) {
    if (this.#cache.has(cacheKey)) {
      this.#cache.delete(cacheKey);
    }
    this.#cache.set(cacheKey, value);
    while (this.#cache.size > this.maxSize) {
      const oldest = this.#cache.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.#cache.delete(oldest);
    }
  }

  async getOrFetch(params: K, updateCache: boolean): Promise<V> {
    const cacheKey = defaultSerializer(params);

    const cached = this.#cache.get(cacheKey);
    if (cached !== undefined) {
      // Refresh LRU recency on hit.
      this.#cache.delete(cacheKey);
      this.#cache.set(cacheKey, cached);
      return cached;
    }

    const generation = this.#generation;
    const cacheGeneration = this.#cacheGeneration;
    const keyGeneration = this.#keyGenerations.get(cacheKey) ?? 0;
    this.#inFlight.set(cacheKey, (this.#inFlight.get(cacheKey) ?? 0) + 1);
    let pending = this.#pending.get(cacheKey);
    try {
      if (!pending) {
        pending = { promise: this.fetcher(params) };
        if (
          generation === this.#generation &&
          cacheGeneration === this.#cacheGeneration &&
          keyGeneration === (this.#keyGenerations.get(cacheKey) ?? 0)
        ) {
          this.#pending.set(cacheKey, pending);
        }
      }
      const value = await pending.promise;
      if (generation !== this.#generation || keyGeneration !== (this.#keyGenerations.get(cacheKey) ?? 0)) {
        throw new DOMException('Asset cache invalidated', 'AbortError');
      }
      if (value && updateCache && cacheGeneration === this.#cacheGeneration) {
        this.#setCached(cacheKey, value);
      }

      return value;
    } catch (error) {
      if (generation !== this.#generation || keyGeneration !== (this.#keyGenerations.get(cacheKey) ?? 0)) {
        throw new DOMException('Asset cache invalidated', 'AbortError');
      }
      throw error;
    } finally {
      if (pending && this.#pending.get(cacheKey) === pending) {
        this.#pending.delete(cacheKey);
      }
      const remaining = (this.#inFlight.get(cacheKey) ?? 1) - 1;
      if (remaining > 0) {
        this.#inFlight.set(cacheKey, remaining);
      } else {
        this.#inFlight.delete(cacheKey);
        this.#keyGenerations.delete(cacheKey);
      }
    }
  }

  clearKey(params: K) {
    const cacheKey = defaultSerializer(params);
    this.#cache.delete(cacheKey);
    this.#pending.delete(cacheKey);
    if ((this.#inFlight.get(cacheKey) ?? 0) > 0) {
      this.#keyGenerations.set(cacheKey, (this.#keyGenerations.get(cacheKey) ?? 0) + 1);
    }
  }

  /** `revoke` also rejects fetches still in flight: their answers belong to the old access boundary. */
  clear(revoke = false) {
    this.#cacheGeneration++;
    if (revoke) {
      this.#generation++;
      this.#keyGenerations.clear();
    }
    this.#pending.clear();
    this.#cache.clear();
  }
}

class AssetCacheManager {
  #assetCache = new AsyncCache(getAssetInfo, ASSET_CACHE_MAX_SIZE);
  #ocrCache = new AsyncCache(getAssetOcr, OCR_CACHE_MAX_SIZE);
  #faceCache = new AsyncCache(getFaces, FACE_CACHE_MAX_SIZE);

  constructor() {
    onLibraryAccessChange(() => this.revoke());
    eventManager.on({
      AssetEditsApplied: (assetId) => {
        this.invalidateAsset(assetId);
      },
      AssetUpdate: (asset) => {
        this.invalidateAsset(asset.id);
      },
      AssetRemoteUpdate: (asset) => {
        this.invalidateAsset(asset.id);
      },
      AssetHdrReady: (assetId) => {
        this.invalidateAsset(assetId);
      },
    });
  }

  async getAsset({ id, key, slug }: { id: string; key?: string; slug?: string }, updateCache = true) {
    return this.#assetCache.getOrFetch({ id, key, slug }, updateCache);
  }

  async getAssetOcr(id: string) {
    return this.#ocrCache.getOrFetch({ id }, true);
  }

  async getAssetFaces(id: string) {
    return this.#faceCache.getOrFetch({ id }, true);
  }

  invalidateAsset(id: string) {
    const { key, slug } = authManager.params;
    this.#assetCache.clearKey({ id, key, slug });
    this.#ocrCache.clearKey({ id });
    this.#faceCache.clearKey({ id });
  }

  clearAssetCache() {
    this.#assetCache.clear();
  }

  clearOcrCache() {
    this.#ocrCache.clear();
  }

  clearFaceCache() {
    this.#faceCache.clear();
  }

  /** Drops cached answers; fetches in flight still resolve (a data refresh, not an access change). */
  invalidate() {
    this.clearAssetCache();
    this.clearOcrCache();
    this.clearFaceCache();
  }

  /** An access boundary (lock, account switch): drops cached answers and rejects fetches in flight. */
  revoke() {
    this.#assetCache.clear(true);
    this.#ocrCache.clear(true);
    this.#faceCache.clear(true);
  }
}

export const assetCacheManager = new AssetCacheManager();
