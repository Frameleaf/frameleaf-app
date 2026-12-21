import { getAssetInfo, getAssetOcr, getFaces } from '@frameleaf/sdk';
import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';

export const ASSET_CACHE_MAX_SIZE = 200;
export const OCR_CACHE_MAX_SIZE = 100;
export const FACE_CACHE_MAX_SIZE = 100;

const serializeCacheKey = <K>(params: K): string => JSON.stringify(params);

const createInvalidatedError = (): DOMException => new DOMException('Asset cache invalidated', 'AbortError');

class BoundedAsyncCache<K, V> {
  #entries = new Map<string, V>();
  #pending = new Map<string, { promise: Promise<V> }>();
  #activeCount = new Map<string, number>();
  #keyEpochs = new Map<string, number>();
  #revokeEpoch = 0;
  #clearEpoch = 0;
  #fetcher: (params: K) => Promise<V>;
  #capacity: number;

  constructor(fetcher: (params: K) => Promise<V>, capacity: number) {
    this.#fetcher = fetcher;
    this.#capacity = capacity;
  }

  async getOrFetch(params: K, updateCache: boolean): Promise<V> {
    const key = serializeCacheKey(params);
    const cached = this.#entries.get(key);
    if (cached !== undefined) {
      // Promote entry to most-recently-used position.
      this.#entries.delete(key);
      this.#entries.set(key, cached);
      return cached;
    }

    const revokeEpoch = this.#revokeEpoch;
    const clearEpoch = this.#clearEpoch;
    const keyEpoch = this.#keyEpochs.get(key) ?? 0;
    this.#activeCount.set(key, (this.#activeCount.get(key) ?? 0) + 1);

    let flight = this.#pending.get(key);
    try {
      if (!flight) {
        flight = { promise: this.#fetcher(params) };
        if (
          revokeEpoch === this.#revokeEpoch &&
          clearEpoch === this.#clearEpoch &&
          keyEpoch === (this.#keyEpochs.get(key) ?? 0)
        ) {
          this.#pending.set(key, flight);
        }
      }

      const result = await flight.promise;
      if (this.#isInvalidated(key, revokeEpoch, keyEpoch)) {
        throw createInvalidatedError();
      }

      if (result && updateCache && clearEpoch === this.#clearEpoch) {
        this.#writeEntry(key, result);
      }

      return result;
    } catch (error) {
      if (this.#isInvalidated(key, revokeEpoch, keyEpoch)) {
        throw createInvalidatedError();
      }
      throw error;
    } finally {
      if (flight && this.#pending.get(key) === flight) {
        this.#pending.delete(key);
      }

      const remaining = (this.#activeCount.get(key) ?? 1) - 1;
      if (remaining > 0) {
        this.#activeCount.set(key, remaining);
      } else {
        this.#activeCount.delete(key);
        this.#keyEpochs.delete(key);
      }
    }
  }

  clearKey(params: K): void {
    const key = serializeCacheKey(params);
    this.#entries.delete(key);
    this.#pending.delete(key);
    if ((this.#activeCount.get(key) ?? 0) > 0) {
      this.#keyEpochs.set(key, (this.#keyEpochs.get(key) ?? 0) + 1);
    }
  }

  /** When `revoke` is true, in-flight requests also reject because the access boundary changed. */
  clear(revoke = false): void {
    this.#clearEpoch += 1;
    if (revoke) {
      this.#revokeEpoch += 1;
      this.#keyEpochs.clear();
    }
    this.#pending.clear();
    this.#entries.clear();
  }

  #isInvalidated(key: string, revokeEpoch: number, keyEpoch: number): boolean {
    return revokeEpoch !== this.#revokeEpoch || keyEpoch !== (this.#keyEpochs.get(key) ?? 0);
  }

  #writeEntry(key: string, value: V): void {
    if (this.#entries.has(key)) {
      this.#entries.delete(key);
    }
    this.#entries.set(key, value);

    while (this.#entries.size > this.#capacity) {
      const oldestKey = this.#entries.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.#entries.delete(oldestKey);
    }
  }
}

class AssetCacheManager {
  #assetCache = new BoundedAsyncCache(getAssetInfo, ASSET_CACHE_MAX_SIZE);
  #ocrCache = new BoundedAsyncCache(getAssetOcr, OCR_CACHE_MAX_SIZE);
  #faceCache = new BoundedAsyncCache(getFaces, FACE_CACHE_MAX_SIZE);

  constructor() {
    onLibraryAccessChange(() => this.revoke());
    eventManager.on({
      AssetEditsApplied: (assetId) => this.invalidateAsset(assetId),
      AssetUpdate: (asset) => this.invalidateAsset(asset.id),
      AssetRemoteUpdate: (asset) => this.invalidateAsset(asset.id),
      AssetHdrReady: (assetId) => this.invalidateAsset(assetId),
    });
  }

  getAsset({ id, key, slug }: { id: string; key?: string; slug?: string }, updateCache = true) {
    return this.#assetCache.getOrFetch({ id, key, slug }, updateCache);
  }

  getAssetOcr(id: string) {
    return this.#ocrCache.getOrFetch({ id }, true);
  }

  getAssetFaces(id: string) {
    return this.#faceCache.getOrFetch({ id }, true);
  }

  invalidateAsset(id: string): void {
    const { key, slug } = authManager.params;
    this.#assetCache.clearKey({ id, key, slug });
    this.#ocrCache.clearKey({ id });
    this.#faceCache.clearKey({ id });
  }

  clearAssetCache(): void {
    this.#assetCache.clear();
  }

  clearOcrCache(): void {
    this.#ocrCache.clear();
  }

  clearFaceCache(): void {
    this.#faceCache.clear();
  }

  /** Clears cached entries while letting in-flight requests finish (data refresh). */
  invalidate(): void {
    this.clearAssetCache();
    this.clearOcrCache();
    this.clearFaceCache();
  }

  /** Clears cached entries and rejects in-flight requests on an access boundary change. */
  revoke(): void {
    this.#assetCache.clear(true);
    this.#ocrCache.clear(true);
    this.#faceCache.clear(true);
  }
}

export const assetCacheManager = new AssetCacheManager();
