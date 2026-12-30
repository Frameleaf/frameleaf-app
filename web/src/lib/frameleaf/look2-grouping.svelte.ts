import type { LibraryGrouping } from '$lib/frameleaf/library-session';
import { LIBRARY_GROUPINGS } from '$lib/frameleaf/library-session';
import { PersistedLocalStorage } from '$lib/utils/persisted';

/**
 * How 2.0's Everyday groups photos: one wall until days, months or years are asked for there (FL-2499). It is
 * kept apart from the session's grouping, which Advanced and the classic look turn to days by themselves.
 */
export const everydayGrouping = new PersistedLocalStorage<LibraryGrouping>('frameleaf-look2-everyday-grouping', 'all', {
  valid: (value): value is LibraryGrouping => LIBRARY_GROUPINGS.includes(value as LibraryGrouping),
});
