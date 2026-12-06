import {
  createFaceFolderExclusion,
  deleteFaceFolderExclusion,
  getFaceFolderExclusions,
  previewFaceFolderExclusion,
  type FaceFolderExclusionCreateResponseDto,
  type FaceFolderExclusionPreviewResponseDto,
  type FaceFolderExclusionResponseDto,
} from '@frameleaf/sdk';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';

/**
 * FL-934: the folders whose photos the signed-in person leaves out of face recognition ("Don't look for
 * faces here", approved mock FL-886 `FoldersV2.jsx`). The server stores each folder as an absolute path
 * ending in `/` and matches it against the start of the folder the Folders page shows a photo in, so a
 * folder inside one that is left out is left out too.
 */

/** A folder path as the server stores an exclusion: ending in exactly one `/`. */
export const asFolderPrefix = (path: string) => `${path.replace(/\/+$/, '')}/`;

/** The exclusion that names this folder itself, if any. */
export const exclusionOf = (exclusions: readonly FaceFolderExclusionResponseDto[], path: string) => {
  const prefix = asFolderPrefix(path);
  return exclusions.find((exclusion) => exclusion.pathPrefix === prefix);
};

/** Whether faces are left out of this folder, by an exclusion of its own or of a folder it is in. */
export const isFaceFolderExcluded = (exclusions: readonly FaceFolderExclusionResponseDto[], path: string) => {
  const prefix = asFolderPrefix(path);
  return exclusions.some((exclusion) => prefix.startsWith(exclusion.pathPrefix));
};

/** The name of a folder from its stored path: its last part. */
export const folderNameOf = (pathPrefix: string) => pathPrefix.replace(/\/+$/, '').split('/').at(-1) ?? pathPrefix;

class FaceFolderExclusionsStore {
  list = $state.raw<FaceFolderExclusionResponseDto[]>([]);
  loaded = $state(false);
  #pending: Promise<FaceFolderExclusionResponseDto[]> | null = null;
  /** True while the session this state was read in is still the signed-in one. */
  #isCurrent: (() => boolean) | undefined;
  /** Counts this session's saved changes, so a read that started before one is read again. */
  #writes = 0;

  constructor() {
    eventManager.on({ AuthLogout: () => this.reset() });
  }

  /** The list belongs to whoever is signed in now: another session's list and reads in flight are dropped. */
  #session() {
    if (!this.#isCurrent?.()) {
      this.reset();
      this.#isCurrent = authManager.captureSession();
    }
    return this.#isCurrent;
  }

  /** The list, read once; `refresh` reads it again. */
  async load({ refresh = false }: { refresh?: boolean } = {}): Promise<FaceFolderExclusionResponseDto[]> {
    const isCurrent = this.#session();
    if (this.loaded && !refresh) {
      return this.list;
    }
    if (!this.#pending) {
      // an old list is never shown while it is read again
      this.list = [];
      this.loaded = false;
      // the request is compared with #pending from inside itself, so it is held on an object
      const own: { request?: Promise<FaceFolderExclusionResponseDto[]> } = {};
      const request = (async (): Promise<FaceFolderExclusionResponseDto[]> => {
        try {
          for (;;) {
            const writes = this.#writes;
            // a test double that answers nothing reads as no folders left out
            const list = (await getFaceFolderExclusions()) ?? [];
            if (!isCurrent() || this.#pending !== own.request) {
              return [];
            }
            // a change saved while this was read is not undone by it: read again
            if (writes === this.#writes) {
              this.list = list;
              this.loaded = true;
              return list;
            }
          }
        } finally {
          if (this.#pending === own.request) {
            this.#pending = null;
          }
        }
      })();
      own.request = request;
      this.#pending = request;
    }
    return this.#pending;
  }

  /** What leaving this folder out would remove and keep. Nothing changes. */
  preview(path: string): Promise<FaceFolderExclusionPreviewResponseDto> {
    return previewFaceFolderExclusion({ pathPrefix: asFolderPrefix(path) });
  }

  async exclude(path: string): Promise<FaceFolderExclusionCreateResponseDto> {
    const isCurrent = this.#session();
    const created = await createFaceFolderExclusion({
      faceFolderExclusionCreateDto: { pathPrefix: asFolderPrefix(path) },
    });
    if (isCurrent()) {
      this.#writes++;
      const exclusion: FaceFolderExclusionResponseDto = {
        id: created.id,
        pathPrefix: created.pathPrefix,
        createdAt: created.createdAt,
      };
      const list = [...this.list.filter(({ id }) => id !== exclusion.id), exclusion];
      list.sort((a, b) => a.pathPrefix.localeCompare(b.pathPrefix));
      this.list = list;
    }
    return created;
  }

  async remove(id: string): Promise<void> {
    const isCurrent = this.#session();
    await deleteFaceFolderExclusion({ id });
    if (isCurrent()) {
      this.#writes++;
      this.list = this.list.filter((exclusion) => exclusion.id !== id);
    }
  }

  /** Forget everything, e.g. when someone else signs in; a read in flight no longer lands here. */
  reset() {
    this.list = [];
    this.loaded = false;
    this.#pending = null;
    this.#isCurrent = undefined;
  }
}

export const faceFolderExclusions = new FaceFolderExclusionsStore();
