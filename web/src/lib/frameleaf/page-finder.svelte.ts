import type { PersonResponseDto } from '@frameleaf/sdk';

/** Something on the page that the words in the search box find. */
export interface PageFound {
  id: string;
  label: string;
  note?: string;
  icon?: string;
  person?: PersonResponseDto;
  run: () => void;
}

/**
 * What a page of albums, people or places lends the 2.0 top bar's search box (FL-2499): its own filter, which is what
 * is typed there, and what that leaves on the page. Such a page has no second box.
 */
export interface PageFinder {
  kind: 'albums' | 'people' | 'places';
  /** The page's own filter; a map has none, and only looks things up. */
  text: string;
  readonly narrows: boolean;
  readonly found: PageFound[];
}

let current = $state.raw<PageFinder>();

export const pageFinder = {
  get current() {
    return current;
  },
  /** For an `$effect`, whose clean-up it returns: the page left behind takes only its own finder away. */
  offer(finder: PageFinder) {
    current = finder;
    return () => {
      if (current === finder) {
        current = undefined;
      }
    };
  },
};
