import type {
  BookDocument,
  BookSize,
  BookSpread,
  CalendarDocument,
  PrintCatalogue,
  SpreadLayout,
} from '$lib/frameleaf/prints/api';
import type { PrintPhoto } from '$lib/frameleaf/prints/photos';

/*
 * Pure edits for the book and calendar editors (FL-1068, mock `BookEditor` and `CalendarEditor`). Every figure
 * comes from the catalogue; the server re-checks prices and warnings on each save.
 */

/** A page's shape (width ÷ height): the server's page size when sent, else read from the label ("28 × 21 cm"). */
export function pageShape(size: Partial<BookSize> | undefined): number {
  const page = size?.page;
  if (page?.width && page.height) {
    return page.width / page.height;
  }
  const match = size?.label?.match(/(\d+(?:[.,]\d+)?)\s*[×x]\s*(\d+(?:[.,]\d+)?)/);
  const number = (value: string) => Number(value.replace(',', '.'));
  return match && number(match[2]) > 0 ? number(match[1]) / number(match[2]) : 1;
}

export const bookSize = (catalogue: PrintCatalogue, sizeId: string): BookSize | undefined =>
  catalogue.bookSizes.find((size) => size.id === sizeId) ?? catalogue.bookSizes[0];

/** A book's page shape. A size no longer in the catalogue is read from its id (`30x30`), never borrowed from another size. */
export const bookShape = (catalogue: PrintCatalogue, sizeId: string): number =>
  pageShape(catalogue.bookSizes.find((size) => size.id === sizeId) ?? { label: sizeId });

/** True while this size is made with this cover; a draft may be older than what is sold now. */
export const bookSold = (catalogue: PrintCatalogue, { sizeId, cover }: Pick<BookDocument, 'sizeId' | 'cover'>) =>
  catalogue.bookSizes.some((size) => size.id === sizeId && size.covers.includes(cover));

/** About what the book costs, from the catalogue: the cover, then each page after the included ones. A quote is exact. */
export function bookPrice(catalogue: PrintCatalogue, book: Pick<BookDocument, 'sizeId' | 'cover' | 'pages'>): number {
  const size = bookSize(catalogue, book.sizeId);
  if (!size) {
    return 0;
  }
  const included = catalogue.bookPages.included ?? catalogue.bookPages.min;
  return (
    (book.cover === 'soft' ? size.softPrice : size.hardPrice) + Math.max(0, book.pages - included) * size.extraPagePrice
  );
}

export const layoutFor = (layouts: SpreadLayout[], id: string): SpreadLayout | undefined =>
  layouts.find((layout) => layout.id === id) ?? layouts[0];

/** Pages 5–6 for the third spread. */
export const spreadPages = (index: number) => ({ from: index * 2 + 1, to: index * 2 + 2 });
export const pagesUsed = (book: Pick<BookDocument, 'spreads'>) => book.spreads.length * 2;

export function moveSpread(book: BookDocument, index: number, by: -1 | 1): BookDocument {
  const to = index + by;
  if (index < 0 || to < 0 || to >= book.spreads.length) {
    return book;
  }
  const spreads = [...book.spreads];
  const [moved] = spreads.splice(index, 1);
  spreads.splice(to, 0, moved);
  return { ...book, spreads };
}

export const patchSpread = (book: BookDocument, spreadId: string, change: Partial<BookSpread>): BookDocument => ({
  ...book,
  spreads: book.spreads.map((spread) => (spread.id === spreadId ? { ...spread, ...change } : spread)),
});

export function swapPhoto(book: BookDocument, spreadId: string, slot: number, photoId: string): BookDocument {
  const spread = book.spreads.find((entry) => entry.id === spreadId);
  if (!spread) {
    return book;
  }
  const photoIds = [...spread.photoIds];
  photoIds[Math.min(slot, photoIds.length)] = photoId;
  return patchSpread(book, spreadId, { photoIds });
}

/** "Add pages": an empty spread at the end, with room made for it. */
export function addSpread(book: BookDocument, layouts: SpreadLayout[], maxPages: number): BookDocument {
  if (pagesUsed(book) + 2 > maxPages) {
    return book;
  }
  const taken = new Set(book.spreads.map((spread) => spread.id));
  let next = book.spreads.length + 1;
  while (taken.has(`s${next}`)) {
    next += 1;
  }
  const layout = layouts.find((entry) => entry.id === 'one-one') ?? layouts[0];
  return {
    ...book,
    pages: Math.max(book.pages, pagesUsed(book) + 2),
    spreads: [...book.spreads, { id: `s${next}`, layout: layout?.id ?? 'one-one', photoIds: [], caption: '' }],
  };
}

/** True when a place fills a whole page or more (the server's `isFullPage`). */
export const isFullPage = (slot: number[]) => slot[2] >= 50 && slot[3] >= 100;

/** The first photo on a spread too small for the full page it fills (the server's `bookWarnings` rule). */
export function smallPhotoOn(
  spread: BookSpread,
  layout: SpreadLayout | undefined,
  size: BookSize | undefined,
  photos: Map<string, PrintPhoto>,
): PrintPhoto | undefined {
  if (!layout || !size) {
    return undefined;
  }
  for (const [slot, id] of spread.photoIds.entries()) {
    const box = layout.slots[slot];
    const photo = photos.get(id);
    if (box && photo && isFullPage(box)) {
      const need = size.fullPagePixels * (box[2] > 50 ? 2 : 1);
      if (Math.max(photo.width, photo.height) < need) {
        return photo;
      }
    }
  }
  return undefined;
}

/** Every photo id the book uses, the cover first. */
export const bookPhotoIds = (book: BookDocument) => [
  ...new Set([...(book.coverId ? [book.coverId] : []), ...book.spreads.flatMap((spread) => spread.photoIds)]),
];

/**
 * A calendar from another start month: twelve months from `start` (0 January), each keeping the photo it had
 * (matched by month), the year moving on after December.
 */
export function restartCalendar(calendar: CalendarDocument, start: number): CalendarDocument {
  const byMonth = new Map(calendar.months.map((entry) => [entry.month, entry]));
  return {
    ...calendar,
    start,
    months: Array.from({ length: 12 }, (_, offset) => {
      const month = (start + offset) % 12;
      const before = byMonth.get(month);
      return {
        month,
        year: calendar.year + Math.floor((start + offset) / 12),
        photoId: before?.photoId ?? null,
        borrowed: before?.borrowed ?? false,
      };
    }),
  };
}

export const swapMonthPhoto = (calendar: CalendarDocument, index: number, photoId: string): CalendarDocument => ({
  ...calendar,
  months: calendar.months.map((entry, at) => (at === index ? { ...entry, photoId, borrowed: false } : entry)),
});

/** A region the server knows, or "No holidays" (the list's first entry) for anything else. */
export function holidayRegion(regions: string[], typed: string): string {
  const words = typed.trim().toLowerCase();
  return regions.find((region) => region.toLowerCase() === words) ?? regions[0] ?? 'No holidays';
}
