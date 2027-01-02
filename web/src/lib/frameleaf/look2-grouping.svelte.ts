import type { LibraryGrouping } from '$lib/frameleaf/library-session';
import { LIBRARY_GROUPINGS } from '$lib/frameleaf/library-session';
import { PersistedLocalStorage } from '$lib/utils/persisted';

/**
 * How 2.0's Everyday groups photos, once someone has chosen; until then the Library is in days and every other page is
 * one wall (FL-2558). It is kept apart from the session's grouping, which Advanced and the classic look turn to days by
 * themselves.
 */
export const everydayGrouping = new PersistedLocalStorage<LibraryGrouping | null>(
  'frameleaf-look2-everyday-grouping',
  null,
  {
    valid: (value): value is LibraryGrouping | null =>
      value === null || LIBRARY_GROUPINGS.includes(value as LibraryGrouping),
  },
);
