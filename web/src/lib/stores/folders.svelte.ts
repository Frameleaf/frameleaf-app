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

/**
 * The Folders browser's view (grid or columns) and whether file names show under the tiles. A
 * per-device convenience like the Albums page's `albumDirectoryView`, never authority; readers
 * repair a stale or edited value with `normalizeFoldersView`.
 */
export const foldersView = persisted<FoldersView>('frameleaf-folders-view', { ...defaultFoldersView });

/** Columns need the room: the mock offers them from 900px (`FoldersV2.jsx` `wide`), never on phones. */
const columnsFit = new MediaQuery('min-width: 900px');
export const foldersColumnsFit = () => columnsFit.current;
/** Whether the browser is showing columns right now: the viewer chose them and they fit. */
export const foldersShowColumns = () => normalizeFoldersView(get(foldersView)).view === 'columns' && columnsFit.current;

type AssetCache = {
  [path: string]: AssetResponseDto[];
};

/** FL-1795: how many folders' files are kept; opening one more lets go of the one opened longest ago. */
export const FOLDER_FILES_KEPT = 5;

/** FL-1907: files read at a time, in name order; the grid asks for the next page as its end scrolls into view. */
export const FOLDER_FILES_PAGE = 500;
/** FL-1907: earlier files tried as the next page's start when the last one read is gone, before the folder's start. */
const FOLDER_CURSOR_WALK_BACK = 3;

/**
 * The Folders browser's data (FL-46): the folder tree with every folder's direct and total file
 * counts, sizes, cover and dates (`GET /view/folder/summary`), and a per-folder cache of its own
 * files (`GET /view/folder`), both limited server-side to the Timeline items the session may see.
 */
class FoldersStore {
  folders = $state.raw<FolderTree | null>(null);
  private assets = $state<AssetCache>({});
  private assetLoads = new Map<string, Promise<AssetResponseDto[]>>();
  private moreLoads = new Map<string, Promise<void>>();
  /** Cache keys whose last page has been read. */
  private complete = new SvelteSet<string>();
  /** Cache keys, least recently opened first. */
  private recent: string[] = [];
  private pending: Promise<FolderTree> | null = null;
  // Library access changes retire every response from the preceding access state.
  private generation = 0;

  constructor() {
    onLibraryAccessChange(() => this.clearCache());
  }

  /** The cached tree, or a fresh one when there is none yet or `refresh` asks for it. */
  async fetchTree({ refresh = false }: { refresh?: boolean } = {}): Promise<FolderTree> {
    if (this.folders && !refresh) {
      return this.folders;
    }
    // Concurrent loads share one request, so every caller gets the same tree.
    if (!this.pending) {
      const generation = this.generation;
      const pending: Promise<FolderTree> = Promise.resolve(generation)
        .then((owner) => {
          if (owner !== this.generation) {
            throw new DOMException('Folder tree read retired', 'AbortError');
          }
          return getFolderSummary();
        })
        .then((rows) => {
          const tree = buildFolderTree(rows);
          if (generation === this.generation) {
            this.folders = tree;
          }
          return tree;
        })
        .finally(() => {
          if (this.pending === pending) {
            this.pending = null;
          }
        });
      this.pending = pending;
    }
    return this.pending;
  }

  bustAssetCache() {
    this.recent = [];
    this.assets = {};
    this.assetLoads.clear();
    this.moreLoads.clear();
    this.complete.clear();
  }

  /** The first page of a folder's files, read afresh. */
  refreshAssetsByPath(path: string): Promise<AssetResponseDto[]> {
    const cache = this.assets;
    const key = `:${path}`;
    const pending = Promise.resolve({ path, take: FOLDER_FILES_PAGE })
      .then((request) => {
        if (cache !== this.assets) {
          throw new DOMException('Folder file read retired', 'AbortError');
        }
        return getAssetsByOriginalPath(request);
      })
      .then((assets) => {
        if (cache === this.assets && this.assetLoads.get(path) === pending) {
          // Prefix keys so reserved object names stay data, using ordinary assignment for deep Svelte reactivity.
          cache[key] = assets;
          this.moreLoads.delete(path);
          if (assets.length < FOLDER_FILES_PAGE) {
            this.complete.add(key);
          } else {
            this.complete.delete(key);
          }
          this.keepRecent(cache, key);
        }
        return assets;
      })
      .finally(() => {
        if (this.assetLoads.get(path) === pending) {
          this.assetLoads.delete(path);
        }
      });
    this.assetLoads.set(path, pending);
    return pending;
  }

  /** The files of a folder read so far, or undefined when it has none cached. Reactive. */
  cachedFiles(path: string): AssetResponseDto[] | undefined {
    const key = `:${path}`;
    return Object.hasOwn(this.assets, key) ? this.assets[key] : undefined;
  }

  /** Whether every file of the folder has been read (or none is cached to read more of). Reactive. */
  isComplete(path: string): boolean {
    const key = `:${path}`;
    return this.complete.has(key) || !Object.hasOwn(this.assets, key);
  }

  /** FL-1907: read the folder's next page onto its cached files. Concurrent calls share one read. */
  loadMoreByPath(path: string): Promise<void> {
    const key = `:${path}`;
    const cache = this.assets;
    const loaded = Object.hasOwn(cache, key) ? cache[key] : undefined;
    if (!loaded || this.complete.has(key) || this.assetLoads.has(path)) {
      return this.assetLoads.get(path)?.then(() => {}) ?? Promise.resolve();
    }
    const existing = this.moreLoads.get(path);
    if (existing) {
      return existing;
    }
    const after = loaded.at(-1)?.id;
    const pending = getAssetsByOriginalPath({ path, take: FOLDER_FILES_PAGE, after })
      .then(async (page) => {
        // how many of the last files read to drop, as read again below
        let gone = 0;
        if (page.length === 0 && after) {
          // nothing after the last file: the folder ended, or that file was deleted since and the server no
          // longer knows where it sorted. Reading again from a file before it tells which: the first earlier
          // file with anything after it is still there, and what follows it is the folder's rest. A file
          // before it may be gone too, so this walks back, and past a few reads from the folder's start.
          for (let back = 1; back <= loaded.length; back++) {
            const from = back > FOLDER_CURSOR_WALK_BACK ? undefined : loaded.at(-1 - back)?.id;
            const again = await getAssetsByOriginalPath({ path, take: FOLDER_FILES_PAGE, after: from });
            if (again.length > 0 || from === undefined) {
              if (again[0]?.id !== after) {
                page = again;
                gone = from === undefined ? loaded.length : back;
              }
              break;
            }
          }
        }
        // a page answered after the folder was read afresh, or let go, is not this folder's next one
        if (cache !== this.assets || this.moreLoads.get(path) !== pending || cache[key]?.at(-1)?.id !== after) {
          return;
        }
        const kept = cache[key].slice(0, cache[key].length - gone);
        const known = new Set(kept.map(({ id }) => id));
        cache[key] = [...kept, ...page.filter(({ id }) => !known.has(id))];
        if (page.length < FOLDER_FILES_PAGE) {
          this.complete.add(key);
        }
      })
      .finally(() => {
        if (this.moreLoads.get(path) === pending) {
          this.moreLoads.delete(path);
        }
      });
    this.moreLoads.set(path, pending);
    return pending;
  }

  /**
   * FL-1907: read the rest of the folder, for Select all and the orders the server does not page in.
   * Whether the folder's files are now all cached: not when it was read afresh or let go meanwhile.
   */
  async loadAllByPath(path: string): Promise<boolean> {
    while (!this.isComplete(path)) {
      // progress is a new last file, not only more files: a read from the folder's start after the last files
      // read were deleted replaces a full page with another one
      const before = this.cachedFiles(path);
      const [length, last] = [before?.length, before?.at(-1)?.id];
      await this.loadMoreByPath(path);
      const after = this.cachedFiles(path);
      if (after?.length === length && after?.at(-1)?.id === last && !this.isComplete(path)) {
        // the folder was read afresh or let go meanwhile; whoever shows it asks again
        return false;
      }
    }
    return this.cachedFiles(path) !== undefined;
  }

  /** Lets go of the folders opened longest ago. The page showing a folder holds its own files, so none it shows is lost. */
  private keepRecent(cache: AssetCache, key: string) {
    this.recent = [...this.recent.filter((entry) => entry !== key), key];
    while (this.recent.length > FOLDER_FILES_KEPT) {
      const evicted = this.recent.shift()!;
      delete cache[evicted];
      this.complete.delete(evicted);
    }
  }

  fetchAssetsByPath(path: string): Promise<AssetResponseDto[]> {
    const key = `:${path}`;
    if (Object.hasOwn(this.assets, key)) {
      this.keepRecent(this.assets, key);
      return Promise.resolve(this.assets[key]);
    }
    return this.assetLoads.get(path) ?? this.refreshAssetsByPath(path);
  }

  clearCache() {
    this.generation++;
    this.bustAssetCache();
    this.folders = null;
    this.pending = null;
  }
}

export const foldersStore = new FoldersStore();
