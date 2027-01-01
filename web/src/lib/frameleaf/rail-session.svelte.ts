import {
  getAlbumHierarchy,
  getAlbumInfo,
  getAlbumRail,
  getAlbumStats,
  type AlbumHierarchyNode,
  type AlbumRailItemDto,
  type AlbumResponseDto,
  type LibraryViewScope,
} from '@frameleaf/sdk';
import { SvelteMap } from 'svelte/reactivity';
import { buildRailAlbumTree, type FrameleafAlbumTree } from '$lib/frameleaf/album-tree';
import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
import { authManager } from '$lib/managers/auth-manager.svelte';

export type RailAlbums = {
  tree: FrameleafAlbumTree;
  /** The slim albums as the server sent them, in rail order: names, kinds, parents, the viewer's role. */
  records: AlbumRailItemDto[];
};

const flatten = (nodes: AlbumHierarchyNode[]): AlbumResponseDto[] =>
  nodes.flatMap((node) => [node.album, ...flatten(node.children)]);

/**
 * FL-1796: what the library rail shows, kept for the session instead of in the rail itself, so a
 * rail that mounts again (a page change, coming back from the viewer) draws at once from the last
 * answer while it is read again. Album trees are kept per workspace. Everything is dropped when
 * library access changes (a lock, another account), as the rail always did.
 *
 * The tree is read from the slim `GET /albums/rail`. The full albums (members, links, origin), which only
 * the right-click menu's dialogs need, are read from `GET /albums/hierarchy` when one opens, and kept
 * until the tree is read again.
 *
 * The album pickers (Add to album, Upload) and the search palette draw from the same kept list, so they
 * open at once however many albums there are. It lives in memory only, never in browser storage: it names
 * Locked albums, which must be gone the moment the library locks or the account changes.
 */
class RailSession {
  albums = $state.raw<Record<string, RailAlbums>>({});
  /** FL-2069: "Show all" was pressed under Your albums; kept while the rail mounts again from page to page. */
  allAlbumsShown = $state(false);

  /** The covers pickers have shown, by album; null for none. Asked for a page of rows at a time (`loadCovers`). */
  readonly covers = new SvelteMap<string, string | null>();
  #wantedCovers = new Set<string>();

  #albumVersion = new Map<string, number>();
  /** The newest read of each workspace, for a caller whose own read a newer one replaced. */
  #newestRead = new Map<string, Promise<void>>();
  /** Active in-flight reads only (cleared on settle), so a failed read is never reused. */
  #activeRead = new Map<string, Promise<void>>();
  #fullAlbums = new Map<string, Promise<AlbumResponseDto[]>>();
  #railJson = new Map<string, string>();
  /** Counts read from the albums themselves, for the ones the rail's list has not caught up with (`recount`). */
  #counted = new Map<string, { count: number; listed?: number; at: number }>();
  #generation = 0;

  constructor() {
    onLibraryAccessChange(() => this.reset());
  }

  reset() {
    this.#generation++;
    this.albums = {};
    this.allAlbumsShown = false;
    this.covers.clear();
    this.#wantedCovers.clear();
    this.#newestRead.clear();
    this.#activeRead.clear();
    this.#fullAlbums.clear();
    this.#railJson.clear();
    this.#counted.clear();
  }

  /** Forget one workspace's tree, for a change that may have taken albums away (a delete, a share). */
  dropAlbums(scope?: LibraryViewScope) {
    const rest = { ...this.albums };
    delete rest[scope ?? ''];
    this.albums = rest;
    this.#fullAlbums.delete(scope ?? '');
    this.#railJson.delete(scope ?? '');
  }

  /**
   * Read a workspace's album tree again; of several reads the newest asked is the one kept, so a
   * read asked after a change never loses to one asked before it. Rejects when the read fails,
   * leaving the last tree in place.
   */
  refreshAlbums(scope?: LibraryViewScope): Promise<void> {
    const key = scope ?? '';
    const existing = this.#activeRead.get(key);
    if (existing) {
      return existing;
    }
    const read = this.#readAlbums(scope);
    this.#newestRead.set(key, read);
    this.#activeRead.set(key, read);
    void read
      .catch(() => {})
      .finally(() => {
        if (this.#activeRead.get(key) === read) {
          this.#activeRead.delete(key);
        }
      });
    return read;
  }

  async #readAlbums(scope?: LibraryViewScope): Promise<void> {
    const key = scope ?? '';
    const generation = this.#generation;
    const version = (this.#albumVersion.get(key) ?? 0) + 1;
    this.#albumVersion.set(key, version);
    const current = authManager.captureSession();
    const isLatest = () => generation === this.#generation && version === this.#albumVersion.get(key) && current();
    let response: Awaited<ReturnType<typeof getAlbumRail>>;
    try {
      response = await getAlbumRail(scope ? { libraryScope: scope } : {});
    } catch (error) {
      if (isLatest()) {
        throw error;
      }
      return;
    }
    if (isLatest()) {
      const albums = response.albums.map((album) => this.#withCount(album));
      const json = JSON.stringify(albums);
      // An unchanged answer keeps the tree (nothing redraws) and the full albums already read for it.
      if (this.#railJson.get(key) === json && Object.hasOwn(this.albums, key)) {
        return;
      }
      this.#railJson.set(key, json);
      this.#fullAlbums.delete(key);
      this.albums = { ...this.albums, [key]: { tree: buildRailAlbumTree(albums), records: albums } };
    }
  }

  /**
   * Count these albums themselves, before their list is read again. The list answers from stored numbers that the
   * server brings up to date some time after it was asked, so right after a change it still says the old ones.
   * ponytail: the last 20 albums; a change to more of them at once waits for the list.
   */
  async recount(albumIds: string[]): Promise<void> {
    const generation = this.#generation;
    const current = authManager.captureSession();
    await Promise.allSettled(
      albumIds.slice(-5).map(async (id) => {
        const { assetCount } = await getAlbumInfo({ id });
        if (generation === this.#generation && current()) {
          this.#counted.set(id, { count: assetCount, at: Date.now() });
        }
      }),
    );
  }

  /** The album with its own count, until the list's number has moved on from the one it had. */
  #withCount(album: AlbumRailItemDto): AlbumRailItemDto {
    const counted = this.#counted.get(album.id);
    if (!counted) {
      return album;
    }
    counted.listed ??= album.assetCount;
    if (
      album.assetCount === counted.count ||
      album.assetCount !== counted.listed ||
      Date.now() - counted.at > 300_000
    ) {
      this.#counted.delete(album.id);
      return album;
    }
    return { ...album, assetCount: counted.count };
  }

  /**
   * The workspace's albums, at once when they are kept, otherwise once read. `refresh` also reads kept
   * ones again behind the answer, for something just opened: a page without the rail doesn't keep them current.
   * Rejects when nothing is kept and the read fails.
   */
  async loadAlbums(scope?: LibraryViewScope, { refresh = false } = {}): Promise<AlbumRailItemDto[]> {
    const key = scope ?? '';
    if (Object.hasOwn(this.albums, key)) {
      if (refresh) {
        // the kept list stays when the read fails
        this.refreshAlbums(scope).catch(() => {});
      }
    } else {
      const inFlight = refresh ? undefined : this.#activeRead.get(key);
      await (inFlight ?? this.refreshAlbums(scope));
      // A newer read (the rail's, after a change) replaced this one: its answer is the one kept.
      await this.#newestRead.get(key);
    }
    return this.albums[key]?.records ?? [];
  }

  /** Read every kept workspace again, after a change made here. A failed read leaves its last list in place. */
  async refreshKept(): Promise<void> {
    await Promise.allSettled(
      Object.keys(this.albums).map((key) => this.refreshAlbums((key || undefined) as LibraryViewScope | undefined)),
    );
  }

  /** The kept albums as `GET /albums` lists them: without the smart albums the person hid. Empty until read. */
  listed(scope?: LibraryViewScope): AlbumRailItemDto[] {
    return (this.albums[scope ?? '']?.records ?? []).filter(({ isHidden }) => !isHidden);
  }

  /** `listed`, once there is a list to answer with; kept albums are read again behind the answer. */
  async loadListed(scope?: LibraryViewScope): Promise<AlbumRailItemDto[]> {
    await this.loadAlbums(scope, { refresh: true });
    return this.listed(scope);
  }

  /** Ask for the cover of an album being drawn. Asks made together go out as one request. */
  wantCover(albumId: string): void {
    if (this.#wantedCovers.size === 0) {
      setTimeout(() => {
        const ids = [...this.#wantedCovers];
        this.#wantedCovers.clear();
        void this.loadCovers(ids);
      }, 50);
    }
    this.#wantedCovers.add(albumId);
  }

  /** Read the covers of the albums a picker has on screen. Best effort: without one, an album shows its icon. */
  async loadCovers(albumIds: string[]): Promise<void> {
    if (albumIds.length === 0) {
      return;
    }
    const generation = this.#generation;
    const current = authManager.captureSession();
    try {
      const { albums } = await getAlbumStats({ albumStatsDto: { albumIds } });
      if (generation !== this.#generation || !current()) {
        return;
      }
      for (const { id, albumThumbnailAssetId } of albums) {
        this.covers.set(id, albumThumbnailAssetId ?? null);
      }
    } catch {
      // the icons stay
    }
  }

  /**
   * The workspace's albums with everything the album dialogs read (members, links, origin), in rail
   * order. Read once and shared until the tree is read again; a failed read is not kept.
   */
  fullAlbums(scope?: LibraryViewScope): Promise<AlbumResponseDto[]> {
    const key = scope ?? '';
    const kept = this.#fullAlbums.get(key);
    if (kept) {
      return kept;
    }
    const generation = this.#generation;
    // Every caller, not only the first, gets the check: an answer for the account or access state
    // before a change is never handed out.
    const read = getAlbumHierarchy(scope ? { libraryScope: scope } : {}).then((response) =>
      generation === this.#generation ? flatten(response.roots) : [],
    );
    this.#fullAlbums.set(key, read);
    read.catch(() => {
      if (this.#fullAlbums.get(key) === read) {
        this.#fullAlbums.delete(key);
      }
    });
    return read;
  }
}

export const railSession = new RailSession();
