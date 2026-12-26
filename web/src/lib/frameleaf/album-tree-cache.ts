import { getAlbumTree, type AlbumTreeResponseDto, type LibraryViewScope } from '@frameleaf/sdk';
import { invalidate } from '$app/navigation';
import { directoryFromRail } from '$lib/frameleaf/album-directory';
import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
import { railSession } from '$lib/frameleaf/rail-session.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';

type Entry = {
  tree: AlbumTreeResponseDto;
  json: string;
  /** The loader re-run this entry's own refresh asked for: answer it without reading again. */
  fresh?: boolean;
  revalidating?: boolean;
};

const entries = new Map<string, Entry>();
/** Reads under way, so a page that asks again waits for the same one. */
const reading = new Map<string, Promise<AlbumTreeResponseDto>>();
/** The workspaces whose directory was opened: after that a page waits for the full tree, never goes back to names. */
const opened = new Set<string>();
const access = { generation: 0, watching: false };

/**
 * FL-2252: forget every cached tree, and any read already in flight, without re-running loaders.
 * After a leave or a delete the next page (usually /albums) must read the tree again: answering
 * with the stale tree showed the gone album, and its background revalidation re-ran the album
 * page's loader for an album the viewer can no longer read (400).
 */
const forgetAlbumTrees = () => {
  access.generation++;
  entries.clear();
  reading.clear();
};

/** Installed on first use, before anything is cached. */
const watchAccess = () => {
  if (access.watching) {
    return;
  }
  access.watching = true;
  onLibraryAccessChange(() => {
    forgetAlbumTrees();
    opened.clear();
  });
  // FL-2252: every delete and leave announces itself here, whichever menu or page it came from.
  eventManager.on({ AlbumDelete: forgetAlbumTrees, AlbumUserDelete: forgetAlbumTrees });
};

const read = (key: string, libraryScope?: LibraryViewScope) => {
  const running = reading.get(key);
  if (running) {
    return running;
  }
  const generation = access.generation;
  const started = (async () => {
    try {
      const tree = await getAlbumTree({ libraryScope });
      if (generation === access.generation) {
        entries.set(key, { tree, json: JSON.stringify(tree) });
      }
      return tree;
    } finally {
      if (generation === access.generation) {
        reading.delete(key);
      }
    }
  })();
  reading.set(key, started);
  return started;
};

const revalidate = async (key: string, libraryScope: LibraryViewScope | undefined, entry: Entry) => {
  entry.revalidating = true;
  const generation = access.generation;
  try {
    const tree = await getAlbumTree({ libraryScope });
    const json = JSON.stringify(tree);
    if (generation !== access.generation || entries.get(key) !== entry || json === entry.json) {
      return;
    }
    entries.set(key, { tree, json, fresh: true });
    await invalidate('album:data');
  } catch {
    // keep showing the last tree; the next visit reads again
  } finally {
    entry.revalidating = false;
  }
};

/**
 * FL-1596: GET /albums/tree, stale-while-revalidate. A tree read before answers at once while a
 * background read checks it; only a changed answer re-runs the album loaders (`album:data`).
 */
export const loadAlbumTree = async (libraryScope?: LibraryViewScope): Promise<AlbumTreeResponseDto> => {
  watchAccess();
  const key = libraryScope ?? '';
  const entry = entries.get(key);
  if (!entry) {
    return read(key, libraryScope);
  }
  if (entry.fresh) {
    entry.fresh = false;
  } else if (!entry.revalidating) {
    void revalidate(key, libraryScope, entry);
  }
  return entry.tree;
};

/**
 * The album directory for a page that can open on names alone: the first time in a workspace it answers from the
 * slim list the sidebar keeps (`partial`), and `complete` re-runs the loaders (`album:data`) with the full tree.
 * The page calls `complete` once it is on screen: SvelteKit drops an `invalidate` made while its loader still runs,
 * and a full tree that arrived that early left the page on names, without menus.
 * With a full tree already read, or the slim list unreadable, it answers the full tree.
 */
export const openAlbumDirectory = async (
  libraryScope?: LibraryViewScope,
): Promise<{ tree: AlbumTreeResponseDto; partial: boolean; complete?: () => Promise<void> }> => {
  watchAccess();
  const key = libraryScope ?? '';
  if (opened.has(key) || entries.has(key)) {
    return { tree: await loadAlbumTree(libraryScope), partial: false };
  }
  opened.add(key);
  const generation = access.generation;
  const full = read(key, libraryScope).then((tree) => ({ tree, partial: false }));
  const slim = railSession
    .loadAlbums(libraryScope)
    .then((records) => ({ tree: directoryFromRail(records), partial: true }))
    .catch(() => full);
  // a failed read is answered by `complete`, which may come later
  full.catch(() => {});
  const first = await Promise.race([full, slim]);
  if (generation !== access.generation) {
    // the library locked or an album went away meanwhile: neither answer may be shown
    return { tree: await loadAlbumTree(libraryScope), partial: false };
  }
  if (!first.partial) {
    return first;
  }
  return {
    ...first,
    complete: async () => {
      await full.catch(() => {});
      if (generation !== access.generation) {
        return;
      }
      const entry = entries.get(key);
      if (entry) {
        entry.fresh = true;
      }
      // after a failed read the loader asks once more, and says so if that fails too
      await invalidate('album:data');
    },
  };
};

/**
 * After an edit made here: drop every cached tree so the re-run loaders wait for the new one, and read the
 * slim lists the album page and the pickers draw from again.
 */
export const refreshAlbumTrees = async () => {
  // a read from before the edit may still be under way: its answer is not kept
  forgetAlbumTrees();
  await Promise.all([railSession.refreshKept(), invalidate('album:data')]);
};
