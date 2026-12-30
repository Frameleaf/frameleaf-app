import type { Snippet } from 'svelte';

/** What the library hands a page whose own head takes over 2.0's row above the photos (FL-2499, an album's). */
export type LibraryHead = {
  /** Everyday's Select, View and what else its row holds, to stand among the page's own buttons. */
  tools?: Snippet;
  /** The library's "More library actions", for the page's own "…". */
  more?: Snippet;
  /** The start of Advanced's bar, once it is there: the page puts its name and buttons in it. */
  bar?: HTMLElement;
};
