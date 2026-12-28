import { MediaQuery } from 'svelte/reactivity';
import {
  clampThumbnailSize,
  stepThumbnailSize,
  THUMBNAIL_SIZE_DEFAULT,
  THUMBNAIL_SIZE_MAX,
  THUMBNAIL_SIZE_MIN,
} from '$lib/frameleaf/library-grid';
import type { LibraryWorkspace } from '$lib/frameleaf/library-session';
import { look } from '$lib/frameleaf/look.svelte';

/**
 * Per-device library grid preferences (FL-33): the Thumbnail size, and whether Boards' Work grid
 * shows file names.
 *
 * Both are remembered on this device only. The shell's status bar mounts `ThumbnailSizeControl` and
 * Boards mounts `WorkFileNamesToggle`; both read and write this one store, and so do the grid's pinch,
 * Ctrl-scroll and +/− gestures and the View menu's Size presets. The photo library's own captions
 * (time and file name, per layout) are the View menu's, kept with the account (`library-view.svelte.ts`).
 */
export const THUMBNAIL_SIZE_STORAGE_KEY = 'frameleaf-thumbnail-size';
/** The template's key, kept so a preference set in the prototype review carries over. */
export const WORK_FILE_NAMES_STORAGE_KEY = 'frameleaf-work-filenames';
/** Browse and Work as rows of whole photos, each at its own shape, instead of a grid of cells. */
export const COMFORTABLE_STORAGE_KEY = 'frameleaf-comfortable-layout';

const storage = (): Storage | null => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
};

const read = (key: string): string | null => {
  try {
    return storage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
};

const write = (key: string, value: string) => {
  try {
    storage()?.setItem(key, value);
  } catch {
    // Private mode or a full quota: the preference lasts for this page only.
  }
};

/** Phones: Browse draws three columns and Work two (`apple-style.css` / `styles.css` `max-width: 700px`). */
const phone = new MediaQuery('max-width: 700px');

export class LibraryGridPreferences {
  #thumbnailSize = $state(THUMBNAIL_SIZE_DEFAULT);
  #showFileNames = $state(false);
  /** Null until the person chooses. */
  #comfortable = $state<boolean | null>(null);

  #sizeKey: string;
  #namesKey: string;
  #comfortableKey: string;
  #defaultNames: boolean;

  constructor(workspace: LibraryWorkspace = 'personal') {
    const suffix = workspace === 'design' ? ':design' : '';
    this.#sizeKey = THUMBNAIL_SIZE_STORAGE_KEY + suffix;
    this.#namesKey = WORK_FILE_NAMES_STORAGE_KEY + suffix;
    this.#comfortableKey = COMFORTABLE_STORAGE_KEY + suffix;
    // Boards' grid starts without names, as the prototype's View menu does ("Show file names" off).
    this.#defaultNames = false;
    this.reload();
  }

  /** Read the preferences from this device again. */
  reload() {
    const size = read(this.#sizeKey);
    this.#thumbnailSize = size === null ? THUMBNAIL_SIZE_DEFAULT : clampThumbnailSize(size);
    const names = read(this.#namesKey);
    this.#showFileNames = names === null ? this.#defaultNames : names === 'true';
    const comfortable = read(this.#comfortableKey);
    this.#comfortable = comfortable === null ? null : comfortable === 'true';
  }

  get thumbnailSize() {
    return this.#thumbnailSize;
  }

  set thumbnailSize(value: number) {
    const next = clampThumbnailSize(value);
    if (next === this.#thumbnailSize) {
      return;
    }
    this.#thumbnailSize = next;
    write(this.#sizeKey, String(next));
  }

  get canZoomIn() {
    return this.#thumbnailSize < THUMBNAIL_SIZE_MAX;
  }

  get canZoomOut() {
    return this.#thumbnailSize > THUMBNAIL_SIZE_MIN;
  }

  /** The size one step larger or smaller, or `null` at the limit. */
  nextSize(direction: 1 | -1): number | null {
    const next = stepThumbnailSize(this.#thumbnailSize, direction);
    return next === this.#thumbnailSize ? null : next;
  }

  get showFileNames() {
    return this.#showFileNames;
  }

  set showFileNames(value: boolean) {
    this.#showFileNames = value;
    write(this.#namesKey, String(value));
  }

  toggleFileNames() {
    this.showFileNames = !this.#showFileNames;
  }

  /** Browse and Work lay photos out in justified rows at their own aspect ratio (the Timeline's rows). */
  get comfortable() {
    return this.#comfortable ?? false;
  }

  /** The same, for a layout: until the person chooses, 2.0 opens Browse in Comfortable (FL-2482). */
  comfortableIn(layout: string) {
    return this.#comfortable ?? (look.isV2 && layout === 'browse');
  }

  set comfortable(value: boolean) {
    this.#comfortable = value;
    write(this.#comfortableKey, String(value));
  }

  /** "Reset view": as if it had never been chosen. */
  resetComfortable() {
    this.#comfortable = null;
    try {
      storage()?.removeItem(this.#comfortableKey);
    } catch {
      // Private mode: nothing was kept.
    }
  }

  /** A phone-sized viewport, where the grids use fixed column counts. */
  get phone() {
    return phone.current;
  }
}

export const libraryGridPreferences = new LibraryGridPreferences();
export const designLibraryGridPreferences = new LibraryGridPreferences('design');
