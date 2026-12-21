import { getAssetsByOriginalPath, getFolderSummary, type AssetResponseDto } from '@frameleaf/sdk';
import { persisted } from 'svelte-persisted-store';
import { MediaQuery, SvelteSet } from 'svelte/reactivity';
import { get } from 'svelte/store';
import {
  buildFolderTree,
  defaultFoldersView,
  normalizeFoldersView,
  type FoldersView,
  type FolderTree,
} from '$lib/frameleaf/folder-tree';
import { onLibraryAccessChange } from '$lib/frameleaf/library-access';

/** Persisted per-device Folders browser layout preference (grid vs. columns and filename captions). */
export const foldersView = persisted<FoldersView>('frameleaf-folders-view', { ...defaultFoldersView });

const columnsViewport = new MediaQuery('min-width: 900px');

export const foldersColumnsFit = (): boolean => columnsViewport.current;

export const foldersShowColumns = (): boolean =>
  normalizeFoldersView(get(foldersView)).view === 'columns' && columnsViewport.current;

/** Maximum number of folders whose asset lists remain cached in memory (LRU eviction). */
export const FOLDER_FILES_KEPT = 5;

/** Page size for incremental name-ordered folder asset reads. */
export const FOLDER_FILES_PAGE = 500;

/** Number of preceding items to probe when a pagination cursor disappears before falling back to the folder start. */
const CURSOR_FALLBACK_DEPTH = 3;

type FolderAssetBucket = Record<string, AssetResponseDto[]>;

const toBucketKey = (path: string): string => `:${path}`;

/**
 * Reactive store for the Folders browser: maintains the folder summary tree and an LRU-bounded,
 * cursor-paginated cache of per-folder assets, retired cleanly on library access changes.
 */
class FoldersStore {
  folders = $state.raw<FolderTree | null>(null);
  #assetBuckets = $state<FolderAssetBucket>({});
  #completedKeys = new SvelteSet<string>();
  #firstPageLoads = new Map<string, Promise<AssetResponseDto[]>>();
  #nextPageLoads = new Map<string, Promise<void>>();
  #lruKeys: string[] = [];
  #treeRequest: Promise<FolderTree> | null = null;
  #accessEpoch = 0;

  constructor() {
    onLibraryAccessChange(() => {
      this.clearCache();
    });
  }

  /** Returns the cached folder tree or loads a fresh summary when empty or explicitly refreshed. */
  async fetchTree({ refresh = false }: { refresh?: boolean } = {}): Promise<FolderTree> {
    if (this.folders && !refresh) {
      return this.folders;
    }

    if (!this.#treeRequest) {
      const requestEpoch = this.#accessEpoch;
      const pending: { request?: Promise<FolderTree> } = {};
      const run = async (): Promise<FolderTree> => {
        await Promise.resolve();
        try {
          if (requestEpoch !== this.#accessEpoch) {
            throw new DOMException('Folder tree read retired', 'AbortError');
          }
          const summaryRows = await getFolderSummary();
          const tree = buildFolderTree(summaryRows);
          if (requestEpoch === this.#accessEpoch) {
            this.folders = tree;
          }
          return tree;
        } finally {
          if (this.#treeRequest === pending.request) {
            this.#treeRequest = null;
          }
        }
      };
      const request = run();
      pending.request = request;
      this.#treeRequest = request;
    }

    return this.#treeRequest;
  }

  /** Drops all cached per-folder asset pages and cancels pending page ownership. */
  bustAssetCache(): void {
    this.#lruKeys = [];
    this.#assetBuckets = {};
    this.#firstPageLoads.clear();
    this.#nextPageLoads.clear();
    this.#completedKeys.clear();
  }

  /** Reads the first page of assets for a folder path afresh and updates its cache entry. */
  refreshAssetsByPath(path: string): Promise<AssetResponseDto[]> {
    const bucketRef = this.#assetBuckets;
    const key = toBucketKey(path);

    const pending: { request?: Promise<AssetResponseDto[]> } = {};
    const run = async (): Promise<AssetResponseDto[]> => {
      await Promise.resolve();
      try {
        if (bucketRef !== this.#assetBuckets) {
          throw new DOMException('Folder file read retired', 'AbortError');
        }
        const items = await getAssetsByOriginalPath({ path, take: FOLDER_FILES_PAGE });
        if (bucketRef === this.#assetBuckets && this.#firstPageLoads.get(path) === pending.request) {
          bucketRef[key] = items;
          this.#nextPageLoads.delete(path);
          if (items.length < FOLDER_FILES_PAGE) {
            this.#completedKeys.add(key);
          } else {
            this.#completedKeys.delete(key);
          }
          this.#touchLru(bucketRef, key);
        }
        return items;
      } finally {
        if (this.#firstPageLoads.get(path) === pending.request) {
          this.#firstPageLoads.delete(path);
        }
      }
    };
    const request = run();
    pending.request = request;

    this.#firstPageLoads.set(path, request);
    return request;
  }

  /** Reactive accessor for the currently cached files of a folder path. */
  cachedFiles(path: string): AssetResponseDto[] | undefined {
    const key = toBucketKey(path);
    return Object.hasOwn(this.#assetBuckets, key) ? this.#assetBuckets[key] : undefined;
  }

  /** Reactive flag indicating whether all files in the folder have been loaded (or none are cached). */
  isComplete(path: string): boolean {
    const key = toBucketKey(path);
    return this.#completedKeys.has(key) || !Object.hasOwn(this.#assetBuckets, key);
  }

  /** Appends the next page of assets for a cached folder, recovering if the tail cursor was deleted. */
  loadMoreByPath(path: string): Promise<void> {
    const key = toBucketKey(path);
    const bucketRef = this.#assetBuckets;
    const loaded = Object.hasOwn(bucketRef, key) ? bucketRef[key] : undefined;

    const inflightFirst = this.#firstPageLoads.get(path);
    if (!loaded || this.#completedKeys.has(key) || inflightFirst) {
      return inflightFirst ? inflightFirst.then(() => undefined) : Promise.resolve();
    }

    const inflightNext = this.#nextPageLoads.get(path);
    if (inflightNext) {
      return inflightNext;
    }

    const cursorId = loaded.at(-1)?.id;
    const request = this.#fetchNextPageWithRecovery(path, loaded, cursorId)
      .then(({ items, dropCount }) => {
        if (
          bucketRef !== this.#assetBuckets ||
          this.#nextPageLoads.get(path) !== request ||
          bucketRef[key]?.at(-1)?.id !== cursorId
        ) {
          return;
        }

        const retained = bucketRef[key].slice(0, bucketRef[key].length - dropCount);
        const seenIds = new Set(retained.map((asset) => asset.id));
        const appended = items.filter((asset) => !seenIds.has(asset.id));
        bucketRef[key] = [...retained, ...appended];

        if (items.length < FOLDER_FILES_PAGE) {
          this.#completedKeys.add(key);
        }
      })
      .finally(() => {
        if (this.#nextPageLoads.get(path) === request) {
          this.#nextPageLoads.delete(path);
        }
      });

    this.#nextPageLoads.set(path, request);
    return request;
  }

  /** Exhaustively pages through a cached folder; returns false if the folder was evicted or reset mid-read. */
  async loadAllByPath(path: string): Promise<boolean> {
    while (!this.isComplete(path)) {
      const snapshot = this.cachedFiles(path);
      const prevLength = snapshot?.length;
      const prevTailId = snapshot?.at(-1)?.id;

      await this.loadMoreByPath(path);

      const updated = this.cachedFiles(path);
      if (updated?.length === prevLength && updated?.at(-1)?.id === prevTailId && !this.isComplete(path)) {
        return false;
      }
    }

    return this.cachedFiles(path) !== undefined;
  }

  /** Returns cached files for a folder or initiates/joins its first-page load. */
  fetchAssetsByPath(path: string): Promise<AssetResponseDto[]> {
    const key = toBucketKey(path);
    if (Object.hasOwn(this.#assetBuckets, key)) {
      this.#touchLru(this.#assetBuckets, key);
      return Promise.resolve(this.#assetBuckets[key]);
    }
    return this.#firstPageLoads.get(path) ?? this.refreshAssetsByPath(path);
  }

  /** Clears the folder tree, asset cache, and retires all in-flight requests. */
  clearCache(): void {
    this.#accessEpoch += 1;
    this.bustAssetCache();
    this.folders = null;
    this.#treeRequest = null;
  }

  async #fetchNextPageWithRecovery(
    path: string,
    loaded: AssetResponseDto[],
    cursorId: string | undefined,
  ): Promise<{ items: AssetResponseDto[]; dropCount: number }> {
    let items = await getAssetsByOriginalPath({ path, take: FOLDER_FILES_PAGE, after: cursorId });
    let dropCount = 0;

    if (items.length === 0 && cursorId !== undefined) {
      for (let step = 1; step <= loaded.length; step++) {
        const probeCursor = step > CURSOR_FALLBACK_DEPTH ? undefined : loaded.at(-1 - step)?.id;
        const retryItems = await getAssetsByOriginalPath({ path, take: FOLDER_FILES_PAGE, after: probeCursor });
        if (retryItems.length > 0 || probeCursor === undefined) {
          if (retryItems[0]?.id !== cursorId) {
            items = retryItems;
            dropCount = probeCursor === undefined ? loaded.length : step;
          }
          break;
        }
      }
    }

    return { items, dropCount };
  }

  #touchLru(bucketRef: FolderAssetBucket, key: string): void {
    this.#lruKeys = [...this.#lruKeys.filter((entry) => entry !== key), key];
    while (this.#lruKeys.length > FOLDER_FILES_KEPT) {
      const oldest = this.#lruKeys.shift();
      if (oldest !== undefined) {
        delete bucketRef[oldest];
        this.#completedKeys.delete(oldest);
      }
    }
  }
}

export const foldersStore = new FoldersStore();
