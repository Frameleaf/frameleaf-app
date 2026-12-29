import { browser } from '$app/env';

/**
 * Boards' layout (prototype ProWorkspace.jsx `ViewMenu`): Board keeps each item's shape in
 * columns, Grid crops to even squares. Remembered per device; the thumbnail size and "Show file
 * names" are Boards' own grid preferences (`designLibraryGridPreferences`).
 */
export type BoardsLayout = 'board' | 'grid';

export const BOARDS_LAYOUT_STORAGE_KEY = 'frameleaf-boards-layout';

/** 2.0's Advanced view: "Show Stars" on the tiles, off until somebody asks for them (FL-2493). */
export const BOARDS_STARS_STORAGE_KEY = 'frameleaf-boards-stars';

const readStars = () => {
  try {
    return browser && localStorage.getItem(BOARDS_STARS_STORAGE_KEY) === 'on';
  } catch {
    return false;
  }
};

const read = (): BoardsLayout => {
  if (!browser) {
    return 'board';
  }
  try {
    return localStorage.getItem(BOARDS_LAYOUT_STORAGE_KEY) === 'grid' ? 'grid' : 'board';
  } catch {
    return 'board';
  }
};

class BoardsView {
  #layout = $state<BoardsLayout>(read());
  #stars = $state(readStars());

  get stars() {
    return this.#stars;
  }

  set stars(value: boolean) {
    this.#stars = value;
    try {
      localStorage.setItem(BOARDS_STARS_STORAGE_KEY, value ? 'on' : 'off');
    } catch {
      // As for the layout: the choice still holds for this visit.
    }
  }

  get layout() {
    return this.#layout;
  }

  set layout(value: BoardsLayout) {
    this.#layout = value;
    if (browser) {
      try {
        localStorage.setItem(BOARDS_LAYOUT_STORAGE_KEY, value);
      } catch {
        // Private windows may refuse storage; the choice still holds for this visit.
      }
    }
  }
}

export const boardsView = new BoardsView();
