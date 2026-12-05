import {
  createFaceFolderExclusion,
  deleteFaceFolderExclusion,
  getFaceFolderExclusions,
  previewFaceFolderExclusion,
  type FaceFolderExclusionCreateResponseDto,
  type FaceFolderExclusionPreviewResponseDto,
  type FaceFolderExclusionResponseDto,
} from '@frameleaf/sdk';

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
  private pending: Promise<FaceFolderExclusionResponseDto[]> | null = null;

  /** The list, read once; `refresh` reads it again. */
  async load({ refresh = false }: { refresh?: boolean } = {}): Promise<FaceFolderExclusionResponseDto[]> {
    if (this.loaded && !refresh) {
      return this.list;
    }
    if (!this.pending) {
      // the list belongs to whoever is signed in now; an old one is never shown while it is read again
      this.list = [];
      this.loaded = false;
      this.pending = (async () => {
        try {
          // a test double that answers nothing reads as no folders left out
          const list = (await getFaceFolderExclusions()) ?? [];
          this.list = list;
          this.loaded = true;
          return list;
        } finally {
          this.pending = null;
        }
      })();
    }
    return this.pending;
  }

  /** What leaving this folder out would remove and keep. Nothing changes. */
  preview(path: string): Promise<FaceFolderExclusionPreviewResponseDto> {
    return previewFaceFolderExclusion({ pathPrefix: asFolderPrefix(path) });
  }

  async exclude(path: string): Promise<FaceFolderExclusionCreateResponseDto> {
    const created = await createFaceFolderExclusion({
      faceFolderExclusionCreateDto: { pathPrefix: asFolderPrefix(path) },
    });
    const exclusion: FaceFolderExclusionResponseDto = {
      id: created.id,
      pathPrefix: created.pathPrefix,
      createdAt: created.createdAt,
    };
    const list = [...this.list.filter(({ id }) => id !== exclusion.id), exclusion];
    list.sort((a, b) => a.pathPrefix.localeCompare(b.pathPrefix));
    this.list = list;
    return created;
  }

  async remove(id: string): Promise<void> {
    await deleteFaceFolderExclusion({ id });
    this.list = this.list.filter((exclusion) => exclusion.id !== id);
  }

  /** Forget everything, e.g. when someone else signs in. */
  reset() {
    this.list = [];
    this.loaded = false;
    this.pending = null;
  }
}

export const faceFolderExclusions = new FaceFolderExclusionsStore();
