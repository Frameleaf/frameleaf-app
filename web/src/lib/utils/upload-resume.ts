import type { LibraryScope } from '@frameleaf/sdk';
import { writable } from 'svelte/store';

/**
 * FL-835: what this browser remembers about a large upload that has not finished, so the same file picked again
 * carries on from the bytes the server already has. Kept in IndexedDB (`frameleaf-upload-resume`), dropped when
 * the upload finishes or is cancelled, and 24 hours after its last bytes. A browser that blocks storage (a
 * private window) still uploads; it only has nothing to carry on from after a reload. Uploads into Locked are
 * never remembered here.
 */
export type UnfinishedUpload = {
  key: string;
  ownerId: string;
  sha256: string;
  size: number;
  name: string;
  type: string;
  lastModified: number;
  /** The upload's address on the server. */
  resourceUrl: string;
  /** Bytes the server had when this was last written. */
  offset: number;
  albumId?: string;
  libraryScope?: LibraryScope;
  updatedAt: number;
};

const DATABASE = 'frameleaf-upload-resume';
const STORE = 'uploads';
const MAX_AGE = 24 * 60 * 60 * 1000;

/** Unfinished uploads from before this page loaded, waiting for their file to be picked again. */
export const unfinishedUploads = writable<UnfinishedUpload[]>([]);

export const resumeKey = (ownerId: string, sha256: string, size: number) => `${ownerId}:${sha256}:${size}`;

const lockName = (key: string) => `frameleaf-upload:${key}`;

/**
 * Runs an upload while holding its key, so no tab offers it as unfinished (or forgets it) while it is being
 * sent. `work` is told false when another tab already holds it: that upload is theirs to carry on.
 */
export const whileSending = <T>(key: string, work: (mine: boolean) => Promise<T>): Promise<T> =>
  globalThis.navigator?.locks
    ? navigator.locks.request(lockName(key), { ifAvailable: true }, (lock) => work(lock !== null))
    : work(true);

const beingSent = async () => {
  try {
    const state = await globalThis.navigator?.locks?.query();
    return new Set((state?.held ?? []).map((lock) => lock.name));
  } catch {
    return new Set<string>();
  }
};

/** At sign-out: nothing of the account's uploads stays in this browser (FL-80). */
export const clearAllUnfinished = () => {
  unfinishedUploads.set([]);
  try {
    indexedDB.deleteDatabase(DATABASE);
  } catch {
    // Storage is blocked: there was nothing kept.
  }
};

const open = () =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.addEventListener('upgradeneeded', () => request.result.createObjectStore(STORE, { keyPath: 'key' }));
    request.addEventListener('success', () => resolve(request.result));
    request.addEventListener('error', () => reject(request.error));
  });

/** One request against the store; undefined when storage is blocked or missing. */
const run = async <T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>) => {
  try {
    const database = await open();
    try {
      return await new Promise<T>((resolve, reject) => {
        const request = action(database.transaction(STORE, mode).objectStore(STORE));
        request.addEventListener('success', () => resolve(request.result));
        request.addEventListener('error', () => reject(request.error));
      });
    } finally {
      database.close();
    }
  } catch {
    return;
  }
};

const fresh = (entry: UnfinishedUpload) => Date.now() - entry.updatedAt < MAX_AGE;

export const saveUnfinished = async (entry: Omit<UnfinishedUpload, 'updatedAt'>) => {
  await run('readwrite', (store) => store.put({ ...entry, updatedAt: Date.now() }));
};

export const forgetUnfinished = async (key: string) => {
  unfinishedUploads.update((list) => list.filter((entry) => entry.key !== key));
  await run('readwrite', (store) => store.delete(key));
};

/** The upload this browser started for this file, if it is still worth carrying on. It leaves the waiting list. */
export const claimUnfinished = async (key: string) => {
  const entry = await run<UnfinishedUpload | undefined>('readonly', (store) => store.get(key));
  unfinishedUploads.update((list) => list.filter((item) => item.key !== key));
  if (entry && !fresh(entry)) {
    await run('readwrite', (store) => store.delete(key));
    return;
  }
  return entry;
};

/**
 * Reads this account's unfinished uploads into `unfinishedUploads`. Anything older than 24 hours, or left by
 * another account in this browser, is dropped rather than shown.
 */
export const loadUnfinished = async (ownerId: string) => {
  const entries = (await run<UnfinishedUpload[]>('readonly', (store) => store.getAll())) ?? [];
  const sending = await beingSent();
  const kept: UnfinishedUpload[] = [];
  for (const entry of entries) {
    if (sending.has(lockName(entry.key))) {
      continue;
    }
    if (entry.ownerId === ownerId && fresh(entry)) {
      kept.push(entry);
    } else {
      if (entry.ownerId === ownerId) {
        // Ours and too old to offer: free its place on the server too.
        void fetch(entry.resourceUrl, { method: 'DELETE' }).catch(() => {});
      }
      await run('readwrite', (store) => store.delete(entry.key));
    }
  }
  unfinishedUploads.set(kept);
};

/** "Forget unfinished": frees each upload's place on the server and drops what this browser remembered. */
export const forgetAllUnfinished = async (entries: UnfinishedUpload[]) => {
  for (const entry of entries) {
    void fetch(entry.resourceUrl, { method: 'DELETE' }).catch(() => {});
    await forgetUnfinished(entry.key);
  }
};
