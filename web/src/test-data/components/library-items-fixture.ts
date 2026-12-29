/** What the album page handed the mixed-album view (FL-1452), for `LibraryItemsFixture.svelte`. */
export const libraryItemsFixture: {
  onApplied?: (action: string, ids: string[]) => void;
  clearSelection?: () => boolean;
  changeDates?: (ids: string[]) => void;
} = {};
