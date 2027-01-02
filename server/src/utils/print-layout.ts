/**
 * FL-1067: the layout engine for photo books and calendars. Deterministic: the same photos (in any order) always
 * make the same book. The same rules as the approved mock (FL-857, `autoLayout`, `bookWarnings`, `calendarMonths`,
 * `monthGrid` and `holidaysFor` in `src/prints-data.mjs`), plus what the server knows and the mock did not:
 * near-identical photos (one stack, one file, or a burst) are de-duplicated, keeping the best.
 *
 * The caller passes only photos that may be picked: never Locked or hidden items (see `PrintRepository`).
 */
import {
  BOOK_MIN_PHOTO_PIXELS,
  BOOK_PAGES,
  type BookSize,
  CALENDAR_MIN_PHOTO_PIXELS,
  SAMPLE_HOLIDAYS,
} from 'src/utils/print-catalogue.js';
import {
  type DesignImage,
  type DesignSide,
  type DesignText,
  type PrintDesign,
  type StoreArea,
  textOutline,
} from 'src/utils/print-design.js';

export type LayoutPhoto = {
  id: string;
  /** Local capture time, ISO 8601; only its order and its month are used. */
  date: string;
  /** Best Photos score, 0 to 100. */
  score: number;
  width: number;
  height: number;
  isVideo: boolean;
  title?: string;
  /** Photos in one stack are versions of one picture. */
  stackId?: string | null;
  /** Hex checksum of the file: the same file twice is one photo. */
  checksum?: string | null;
};

// A spread is two facing pages. Slots are [x, y, width, height] in percent of the whole spread;
// the first slot of a layout is its largest, so the best photo of the group goes there.
export type SpreadLayout = { id: string; name: string; slots: [number, number, number, number][]; text?: boolean };
export const SPREAD_LAYOUTS: readonly SpreadLayout[] = [
  { id: 'hero', name: 'One photo across both pages', slots: [[0, 0, 100, 100]] },
  {
    id: 'one-one',
    name: 'One photo on each page',
    slots: [
      [3, 6, 44, 88],
      [53, 6, 44, 88],
    ],
  },
  {
    id: 'one-two',
    name: 'One large, two small',
    slots: [
      [0, 0, 50, 100],
      [54, 6, 42, 42],
      [54, 52, 42, 42],
    ],
  },
  {
    id: 'one-three',
    name: 'One large, three small',
    slots: [
      [0, 0, 50, 100],
      [54, 6, 42, 42],
      [54, 52, 19.5, 42],
      [76.5, 52, 19.5, 42],
    ],
  },
  {
    id: 'two-two',
    name: 'Four photos',
    slots: [
      [4, 6, 42, 42],
      [4, 52, 42, 42],
      [54, 6, 42, 42],
      [54, 52, 42, 42],
    ],
  },
  { id: 'text-one', name: 'Words on the left, photo on the right', slots: [[50, 0, 50, 100]], text: true },
];
export const SPREAD_LAYOUT_IDS = SPREAD_LAYOUTS.map((layout) => layout.id) as [string, ...string[]];
export const layoutById = (id: string) => SPREAD_LAYOUTS.find((layout) => layout.id === id) ?? SPREAD_LAYOUTS[0];
/** True when a slot fills a whole page or more, which needs a sharper photo. */
export const isFullPage = (slot: [number, number, number, number]) => slot[2] >= 50 && slot[3] >= 100;

export type Spread = { id: string; layout: string; photoIds: string[]; caption: string };
export type BookDocument = {
  sizeId: string;
  cover: 'soft' | 'hard';
  pages: number;
  coverId: string | null;
  title: string;
  spreads: Spread[];
};
export type CalendarMonth = { month: number; year: number; photoId: string | null; borrowed?: boolean };
export type CalendarDocument = {
  year: number;
  start: number;
  region: string;
  weekStart: 0 | 1;
  sizeId: string;
  months: CalendarMonth[];
};

const byDate = (a: LayoutPhoto, b: LayoutPhoto) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id);
const byScore = (a: LayoutPhoto, b: LayoutPhoto) => b.score - a.score || byDate(a, b);

/** Photos taken this close together, at the same size, are a burst: one is kept. */
const BURST_MS = 2000;
/**
 * De-duplicates near-identical photos, keeping the best of each: photos in one stack, the same file twice, and
 * bursts (the same size, taken within two seconds of each other). Returned in date order.
 */
export function distinctPhotos(list: LayoutPhoto[]): LayoutPhoto[] {
  const kept: LayoutPhoto[] = [];
  const seen = new Set<string>();
  // Times kept, by size and burst-long slot, so a photo is compared only with its neighbours.
  const times = new Map<string, number[]>();
  for (const photo of [...list].sort(byScore)) {
    const keys = [
      photo.stackId ? `stack:${photo.stackId}` : null,
      photo.checksum ? `file:${photo.checksum}` : null,
    ].filter((key): key is string => key !== null);
    if (keys.some((key) => seen.has(key))) continue;
    const time = Date.parse(photo.date);
    const slot = Math.floor(time / BURST_MS);
    const slotKey = (at: number) => `${photo.width}x${photo.height}:${at}`;
    const near = [slot - 1, slot, slot + 1].flatMap((at) => times.get(slotKey(at)) ?? []);
    if (near.some((other) => Math.abs(other - time) < BURST_MS)) continue;
    if (Number.isFinite(time)) times.set(slotKey(slot), [...(times.get(slotKey(slot)) ?? []), time]);
    for (const key of keys) seen.add(key);
    kept.push(photo);
  }
  return kept.sort(byDate);
}

export type AutoLayout = { coverId: string | null; spreads: Spread[]; left: number };
/**
 * Auto layout: photos stay in date order, the best ones get the largest places. A photo scoring 93 or more gets a
 * spread to itself; the rest share spreads two to four at a time, the best of each group in the largest place.
 * Videos and tiny photos are left out, and near-identical photos are placed once. `left` counts photos that did not
 * fit in `pages`.
 */
export function autoLayout(list: LayoutPhoto[], { pages = BOOK_PAGES.min as number } = {}): AutoLayout {
  const usable = distinctPhotos(
    list.filter((photo) => !photo.isVideo && Math.max(photo.width, photo.height) >= BOOK_MIN_PHOTO_PIXELS),
  );
  const ranked = [...usable].sort(byScore);
  const room = Math.floor(pages / 2);
  // Photos that get a spread to themselves: the very best, and more of the best when there are too few photos to
  // put at least two on every other spread.
  const heroCount = Math.max(
    0,
    Math.min(
      room,
      usable.length,
      Math.max(ranked.filter((photo) => photo.score >= 93).length, room * 2 - usable.length),
    ),
  );
  const heroes = new Set(ranked.slice(0, heroCount).map((photo) => photo.id));
  const groups = room - heroCount;
  const others = usable.filter((photo) => !heroes.has(photo.id));
  const placed = groups > 0 ? Math.min(others.length, groups * 4) : 0;
  // Group sizes between two and four, the larger groups spread evenly through the book.
  const sizes = Array.from(
    { length: groups },
    (_, index) => Math.floor(placed / groups) + ((index * (placed % groups)) % groups < placed % groups ? 1 : 0),
  );
  // Each spread sits where its earliest photo falls, so the book still reads in date order.
  const made: { at: number; layout: string; group: LayoutPhoto[] }[] = [];
  let group: LayoutPhoto[] = [];
  let groupAt = 0;
  let groupIndex = 0;
  let used = 0;
  for (const [at, photo] of usable.entries()) {
    if (heroes.has(photo.id)) {
      made.push({ at, layout: 'hero', group: [photo] });
      continue;
    }
    if (used >= placed) continue;
    if (group.length === 0) groupAt = at;
    group.push(photo);
    used += 1;
    if (group.length === sizes[groupIndex]) {
      const sorted = [...group].sort(byScore);
      const layout =
        sorted.length === 1
          ? 'hero'
          : sorted.length === 2
            ? 'one-one'
            : sorted.length === 3
              ? 'one-two'
              : sorted[0].score >= 88
                ? 'one-three'
                : 'two-two';
      made.push({ at: groupAt, layout, group: sorted });
      group = [];
      groupIndex += 1;
    }
  }
  const spreads = made
    .sort((x, y) => x.at - y.at)
    .map((entry, index) => ({
      id: `s${index + 1}`,
      layout: entry.layout,
      photoIds: entry.group.map((photo) => photo.id),
      caption: '',
    }));
  return { coverId: ranked[0]?.id ?? null, spreads, left: others.length - placed };
}
export const pagesUsed = (spreads: Spread[]) => spreads.length * 2;

export type BookWarning = { id: string; spreadId?: string; title: string; text: string };
/** Warnings for a book, in the order a person should deal with them. */
export function bookWarnings(
  book: Pick<BookDocument, 'pages' | 'spreads'>,
  size: BookSize,
  photos: Map<string, Pick<LayoutPhoto, 'width' | 'height' | 'title'>>,
): BookWarning[] {
  const warnings: BookWarning[] = [];
  const placed = book.spreads.flatMap((spread) => spread.photoIds).length;
  const empty = book.pages - pagesUsed(book.spreads);
  if (empty > 0) {
    warnings.push({
      id: 'few',
      title: `${placed} photos fill ${pagesUsed(book.spreads)} of ${book.pages} pages`,
      text: `A book has at least ${BOOK_PAGES.min} pages. Add more photos, or the last ${empty} pages stay blank.`,
    });
  }
  for (const spread of book.spreads) {
    const layout = layoutById(spread.layout);
    for (const [slot, id] of spread.photoIds.entries()) {
      const photo = photos.get(id);
      const box = layout.slots[slot];
      if (!photo || !box || !isFullPage(box)) continue;
      const need = size.fullPagePixels * (box[2] > 50 ? 2 : 1);
      if (Math.max(photo.width, photo.height) < need) {
        warnings.push({
          id: `low-${spread.id}`,
          spreadId: spread.id,
          title: `“${photo.title ?? 'This photo'}” is too small for a full page`,
          text: 'It will look soft when printed this large. Swap it, or pick a layout that shows it smaller.',
        });
      }
    }
  }
  return warnings;
}

/* ---------- Calendars ---------- */

export const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
/** The holidays a region shows (month-day to name): its country's, plus the region's own. */
export function holidaysFor(region: string | null | undefined): Record<string, string> {
  if (!region || region === 'No holidays') return {};
  const country = region.split(':', 1)[0];
  return { ...SAMPLE_HOLIDAYS[country], ...(region === country ? {} : SAMPLE_HOLIDAYS[region]) };
}
/** Weeks of a month as rows of seven day numbers (null outside the month). `month` is 0-11; weekStart 0 Sunday, 1 Monday. */
export function monthGrid(year: number, month: number, weekStart: 0 | 1 = 0): (number | null)[][] {
  const first = new Date(Date.UTC(year, month, 1)).getUTCDay();
  const days = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const cells: (number | null)[] = Array.from({ length: (first - weekStart + 7) % 7 }, () => null);
  for (let day = 1; day <= days; day += 1) cells.push(day);
  while (cells.length % 7) cells.push(null);
  return Array.from({ length: cells.length / 7 }, (_, week) => cells.slice(week * 7, week * 7 + 7));
}
/**
 * Twelve months from a start month (0-11). Each month gets the best photo taken in that month of the year; a month
 * with none borrows the best photo not used yet.
 */
export function calendarMonths(
  list: LayoutPhoto[],
  { year, start = 0 }: { year: number; start?: number },
): CalendarMonth[] {
  const usable = distinctPhotos(
    list.filter((photo) => !photo.isVideo && Math.max(photo.width, photo.height) >= CALENDAR_MIN_PHOTO_PIXELS),
  );
  const used = new Set<string>();
  const best = (pool: LayoutPhoto[]) => pool.filter((photo) => !used.has(photo.id)).sort(byScore)[0];
  const picks: CalendarMonth[] = Array.from({ length: 12 }, (_, offset) => {
    const month = (start + offset) % 12;
    const pick = best(usable.filter((photo) => Number(photo.date.slice(5, 7)) === month + 1));
    if (pick) used.add(pick.id);
    return { month, year: year + Math.floor((start + offset) / 12), photoId: pick?.id ?? null, borrowed: false };
  });
  for (const entry of picks) {
    if (entry.photoId) continue;
    const pick = best(usable);
    if (pick) used.add(pick.id);
    entry.photoId = pick?.id ?? null;
    entry.borrowed = true;
  }
  return picks;
}

/* ---------- As a design (FL-2552) ---------- */

const PAPER_INK = '#1d1d1b';
const designImage = (assetId: string | null, box: number[]): DesignImage => ({
  t: 'image',
  assetId,
  box,
  zoom: 1,
  panX: 0.5,
  panY: 0.5,
  turn: 0,
  shape: 'rect',
});
const designSide = (
  areaId: DesignSide['areaId'],
  page: number,
  elements: DesignSide['elements'],
  layout: string | null = null,
): DesignSide => ({ areaId, page, background: '#ffffff', layout, elements });

/** Words in the serif of the old books, broken into lines of at most `width` (a share of the side), from `top` down. */
function designWords(
  text: string,
  side: StoreArea,
  { x, top, width, size }: { x: number; top: number; width: number; size: number },
): DesignText[] {
  const wide = (line: string) =>
    textOutline({ text: line, font: 'serif' }, size * side.heightMm).width > width * side.widthMm;
  const lines = text
    .trim()
    .split('\n')
    .flatMap((line) => {
      const broken = [''];
      for (const word of line.split(' ')) {
        const longer = broken.at(-1) ? `${broken.at(-1)} ${word}` : word;
        if (broken.at(-1) && wide(longer)) broken.push(word);
        else broken[broken.length - 1] = longer;
      }
      return broken;
    });
  const words = lines.join('\n');
  if (!words.trim()) return [];
  const half = textOutline({ text: words, font: 'serif' }, size * side.heightMm).height / 2 / side.heightMm;
  const lowest = 1 - side.safeMm / side.heightMm - half;
  return [
    {
      t: 'text',
      text: words,
      x,
      y: Math.max(half, Math.min(top + half, lowest)),
      size,
      color: PAPER_INK,
      font: 'serif',
    },
  ];
}

type DesignTarget = { productId: string; areas: StoreArea[] };
const sideOf = ({ areas }: DesignTarget, id: string) => areas.find((area) => area.id === id)!;

/** A book as a design of `product`, whose areas are the ones to design: every photo and word where it was. */
export function bookDesign(book: BookDocument, product: DesignTarget, variantId: string): PrintDesign {
  const pages = Array.from({ length: Math.max(book.spreads.length, Math.ceil(book.pages / 2)) }, (_, page) => {
    const spread = book.spreads[page];
    if (!spread) return designSide('page', page, []);
    const { slots, text } = layoutById(spread.layout);
    const photos = spread.photoIds.slice(0, slots.length).map((id, slot) =>
      designImage(
        id,
        slots[slot].map((value) => value / 100),
      ),
    );
    const place = text
      ? { x: 0.25, top: 0.4, width: 0.38, size: 0.03 }
      : { x: 0.5, top: 0.95, width: 0.92, size: 0.03 };
    return designSide('page', page, [...photos, ...designWords(spread.caption, sideOf(product, 'page'), place)]);
  });
  return {
    version: 1,
    productId: product.productId,
    variantId,
    turned: false,
    sides: [
      designSide('cover', 0, [
        designImage(book.coverId, [0, 0, 1, 0.78]),
        ...designWords(book.title, sideOf(product, 'cover'), { x: 0.5, top: 0.83, width: 0.84, size: 0.05 }),
      ]),
      ...pages,
    ],
  };
}

/**
 * A calendar as a design of `product`. Its months' own days are drawn by the product, not the design, which has them
 * follow each other: null for a calendar where they don't.
 */
export function calendarDesign(
  calendar: CalendarDocument,
  title: string,
  product: DesignTarget,
  variantId: string,
): PrintDesign | null {
  const { year, start, region, weekStart, months } = calendar;
  if (months.some((entry, at) => entry.year * 12 + entry.month !== year * 12 + start + at)) return null;
  return {
    version: 1,
    productId: product.productId,
    variantId,
    turned: false,
    sides: [
      designSide('cover', 0, [
        designImage(months[0]?.photoId ?? null, [0, 0, 1, 0.75]),
        ...designWords(title || String(year), sideOf(product, 'cover'), { x: 0.5, top: 0.82, width: 0.9, size: 0.06 }),
      ]),
      ...months.map(({ photoId }, page) => designSide('month', page, [designImage(photoId, [0, 0, 1, 1])])),
    ],
    calendar: { year, start, region, weekStart },
  };
}

const CALENDAR_PRODUCTS: Record<string, [productId: string, size: string]> = {
  'wall-a4': ['wallcal', 'a4'],
  'wall-a3': ['wallcal', 'a3'],
  desk: ['deskcal', 'std'],
};
/** The store product and size that replace an old book's or calendar's. */
export const replacedBy = (kind: string, pages: BookDocument | CalendarDocument): [productId: string, size: string] =>
  kind === 'book'
    ? [(pages as BookDocument).cover === 'soft' ? 'softbook' : 'hardbook', pages.sizeId]
    : (CALENDAR_PRODUCTS[pages.sizeId] ?? ['wallcal', pages.sizeId]);
