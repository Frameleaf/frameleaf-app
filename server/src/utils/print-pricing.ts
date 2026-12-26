/**
 * Prints (FL-1065) and the Clients print store (FL-1069): prices, totals, delivery dates, print quality and the
 * price list sums. The same rules and numbers as the approved mock (FL-857, `src/prints-data.mjs`), so the web
 * matches it. The figures come from `print-catalogue.ts` (all SAMPLE).
 */
import {
  BOOK_PAGES,
  BOOK_SIZES,
  type BookSize,
  CALENDAR_SIZES,
  type CalendarSize,
  PRINT_DAYS,
  PRINT_FRAMELEAF_FEE,
  PRINT_GOOD_PPI,
  PRINT_PRODUCTS,
  PRINT_TAX_RATE,
  type PriceRounding,
  type PrintOption,
  type PrintProduct,
  type PrintSize,
  SHIPPING_SPEEDS,
  type ShippingSpeed,
} from 'src/utils/print-catalogue.js';

/* ---------- Catalogue lookups ---------- */

export const productById = (id: string): PrintProduct | undefined =>
  PRINT_PRODUCTS.find((product) => product.id === id);
export const sizeById = (product: PrintProduct, id: string | undefined): PrintSize | undefined =>
  id === undefined ? product.sizes[0] : product.sizes.find((size) => size.id === id);
export const optionById = (product: PrintProduct, id: string | undefined): PrintOption | undefined =>
  id === undefined ? product.options[0] : product.options.find((option) => option.id === id);
export const speedById = (id: string | undefined): ShippingSpeed =>
  SHIPPING_SPEEDS.find((speed) => speed.id === id) ?? SHIPPING_SPEEDS[0];
export const bookSizeById = (id: string | undefined): BookSize | undefined =>
  id === undefined ? BOOK_SIZES[0] : BOOK_SIZES.find((size) => size.id === id);
export const calendarSizeById = (id: string | undefined): CalendarSize | undefined =>
  id === undefined ? CALENDAR_SIZES[0] : CALENDAR_SIZES.find((size) => size.id === id);
/** "10 × 15 cm" */
export const sizeLabel = (size: Pick<PrintSize, 'short' | 'long'>) => `${size.short} × ${size.long} cm`;
/** "Print, 10 × 15 cm" */
export const lineTitle = (product: PrintProduct, size: PrintSize) =>
  `${product.name === 'Prints' ? 'Print' : product.name}, ${sizeLabel(size)}`;

/* ---------- Print quality ---------- */

export type PrintCrop = {
  /** `fill` covers the paper (cropping the photo), `fit` shows the whole photo (with a margin). */
  fit: 'fill' | 'fit';
  /** 90 turns the paper against the photo's own orientation. */
  turn: 0 | 90;
  /** Where the crop sits, in percent of the room left beside it: 0 is the start, 50 centred, 100 the end. */
  x: number;
  y: number;
};
export const DEFAULT_CROP: PrintCrop = { fit: 'fill', turn: 0, x: 50, y: 50 };
export type PhotoFacts = { width: number; height: number; isVideo: boolean };

/** The paper in inches, oriented as it is printed: the photo's own orientation unless the crop turns it. */
const paperInches = (photo: PhotoFacts, size: Pick<PrintSize, 'long' | 'short'>, turn: 0 | 90) => {
  const landscape = photo.width >= photo.height;
  const across = (landscape ? turn === 0 : turn === 90) ? size.long : size.short;
  const down = across === size.long ? size.short : size.long;
  return { width: across / 2.54, height: down / 2.54 };
};

/**
 * Pixels per inch of the photo on paper. With the default crop (fill, not turned) this is the mock's `printPpi`:
 * the photo cropped to the size's shape, over its long edge.
 */
export function printPpi(photo: PhotoFacts, size: Pick<PrintSize, 'long' | 'short'>, crop: PrintCrop = DEFAULT_CROP) {
  const paper = paperInches(photo, size, crop.turn);
  const across = photo.width / paper.width;
  const down = photo.height / paper.height;
  return Math.floor(crop.fit === 'fill' ? Math.min(across, down) : Math.max(across, down));
}
export type PrintQuality = 'good' | 'low' | 'unprintable';
/** `good`, `low` (it prints, but soft) or `unprintable` (videos). */
export function printQuality(photo: PhotoFacts, size: PrintSize, crop: PrintCrop = DEFAULT_CROP): PrintQuality {
  if (photo.isVideo) return 'unprintable';
  return printPpi(photo, size, crop) >= PRINT_GOOD_PPI ? 'good' : 'low';
}
/** The largest size of a product that will still look good, or undefined. */
export function largestGoodSize(photo: PhotoFacts, product: PrintProduct, crop: PrintCrop = DEFAULT_CROP) {
  if (photo.isVideo) return;
  return product.sizes.findLast((size) => printPpi(photo, size, crop) >= PRINT_GOOD_PPI);
}
export const UNPRINTABLE_VIDEO = 'Videos can’t be printed. Save a still from the video first.';
export const UNPRINTABLE_SMALL = 'This photo is too small to print well at any size.';
/** The photo shown whole, either way up: what a small photo prints best as. */
const WHOLE_CROPS: readonly PrintCrop[] = [
  { ...DEFAULT_CROP, fit: 'fit' },
  { ...DEFAULT_CROP, fit: 'fit', turn: 90 },
];
/** Why a photo can't be printed at all, in words; null when it can (owner decision 13: low resolution only warns). */
export function unprintableReason(
  photo: PhotoFacts,
  products: readonly PrintProduct[] = PRINT_PRODUCTS,
): string | null {
  if (photo.isVideo) return UNPRINTABLE_VIDEO;
  // Nothing sold here says nothing about the photo.
  if (products.length === 0) return null;
  const good = products.some((product) => WHOLE_CROPS.some((crop) => largestGoodSize(photo, product, crop)));
  if (!good) return UNPRINTABLE_SMALL;
  return null;
}

/* ---------- Basket and checkout ---------- */

/** One unit of a product at a size with an option: the size's price plus the option's. */
export const unitPrice = (size: PrintSize, option: PrintOption) => size.price + option.add;
/** A book's price: the cover price covers the first 24 pages, then each extra page adds a little. */
export function bookPrice(size: BookSize, cover: 'soft' | 'hard', pages: number) {
  return ((cover === 'soft' ? size.soft : null) ?? size.hard) + Math.max(0, pages - BOOK_PAGES.min) * size.extraPage;
}
export type PrintTotals = { subtotal: number; shipping: number; tax: number; total: number };
/** Subtotal, delivery (none for an empty basket), the estimated tax on both, and the total. */
export function printTotals(subtotal: number, speedId?: string): PrintTotals {
  const shipping = subtotal ? speedById(speedId).price : 0;
  const tax = Math.round((subtotal + shipping) * PRINT_TAX_RATE);
  return { subtotal, shipping, tax, total: subtotal + shipping + tax };
}

export const addPrintWorkingDays = (from: Date, days: number) => {
  const date = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate(), 12));
  for (let left = days; left > 0;) {
    date.setUTCDate(date.getUTCDate() + 1);
    if (![0, 6].includes(date.getUTCDay())) left -= 1;
  }
  return date;
};
const isoDate = (date: Date) => date.toISOString().slice(0, 10);
/** Earliest and latest arrival (YYYY-MM-DD): printing time plus the speed's range, in working days. */
export function deliveryWindow(speedId: string | undefined, from: Date) {
  const speed = speedById(speedId);
  return {
    from: isoDate(addPrintWorkingDays(from, PRINT_DAYS + speed.days[0])),
    to: isoDate(addPrintWorkingDays(from, PRINT_DAYS + speed.days[1])),
  };
}

/* ---------- Clients price lists ---------- */

export type Markup = { type: 'percent' | 'fixed'; value: number };
/** Rounds a price up, never down, so rounding never eats the markup. */
export function roundPrice(cents: number, rounding: PriceRounding = 'none') {
  if (rounding === '99') return Math.ceil((cents + 1) / 100) * 100 - 1;
  if (rounding === 'whole') return Math.ceil(cents / 100) * 100;
  if (rounding === 'five') return Math.ceil(cents / 500) * 500;
  return Math.round(cents);
}
/** The client's price: lab cost plus the markup (fixed cents, or percent of the lab cost), rounded up. */
export function yourPrice(cost: number, markup: Markup, rounding: PriceRounding = 'none') {
  const raw = markup.type === 'fixed' ? cost + markup.value : Math.round((cost * (100 + markup.value)) / 100);
  return roundPrice(raw, rounding);
}
export type SaleSplit = { cost: number; fee: number; profit: number };
/** What one sale is made of: the lab cost, Frameleaf's fee on the markup, and what the studio keeps. */
export function saleSplit(cost: number, price: number): SaleSplit {
  const markup = Math.max(0, price - cost);
  const fee = Math.round(markup * PRINT_FRAMELEAF_FEE);
  return { cost, fee, profit: markup - fee };
}
export type StoreItem = { key: string; productId: string; sizeId: string; product: string; size: string; cost: number };
/** Every product and size a studio can sell, as price list rows (key `product:size`). */
export const STORE_ITEMS: readonly StoreItem[] = PRINT_PRODUCTS.flatMap((product) =>
  product.sizes.map((size) => ({
    key: `${product.id}:${size.id}`,
    productId: product.id,
    sizeId: size.id,
    product: product.name,
    size: sizeLabel(size),
    cost: size.price,
  })),
);
export type PriceListRules = {
  defaultMarkup: Markup;
  rounding: PriceRounding;
  off: string[];
  markups: Record<string, Markup>;
};
export type PriceRow = StoreItem & SaleSplit & { on: boolean; custom: boolean; markup: Markup; price: number };
/** A price list row worked out: on or off, the markup in force, the client's price and the split. */
export function priceRow(list: PriceListRules, entry: StoreItem): PriceRow {
  const own = list.markups[entry.key];
  const markup = own ?? list.defaultMarkup;
  const price = yourPrice(entry.cost, markup, list.rounding);
  return { ...entry, on: !list.off.includes(entry.key), custom: !!own, markup, price, ...saleSplit(entry.cost, price) };
}
export const priceRows = (list: PriceListRules) => STORE_ITEMS.map((entry) => priceRow(list, entry));
/**
 * A store line's client price for one unit with an option: the option's extra is passed on at cost, plus the same
 * markup, so lab cost + fee + you keep = client pays still holds.
 */
export function storeUnit(list: PriceListRules, entry: StoreItem, option: PrintOption) {
  const row = priceRow(list, { ...entry, cost: entry.cost + option.add });
  return { cost: row.cost, price: row.price, fee: row.fee, profit: row.profit };
}
/** Sales, lab cost, Frameleaf fee and what the studio keeps, across store orders. */
export type StoreSummary = { orders: number; sales: number; cost: number; fee: number; earnings: number };

/* ---------- Orders ---------- */

/** Order statuses, as the mock shows them. `problem` and `reprint` come after delivery. */
export const PRINT_ORDER_STATUSES = ['ordered', 'printing', 'shipped', 'delivered', 'problem', 'reprint'] as const;
export type PrintOrderStatus = (typeof PRINT_ORDER_STATUSES)[number];
export const ORDER_STEPS = ['ordered', 'printing', 'shipped', 'delivered'] as const;
export type TimelineStep = {
  id: (typeof ORDER_STEPS)[number];
  at: string | null;
  state: 'done' | 'current' | 'waiting';
};
/** The four steps of an order with what has happened: done, current or waiting. */
export function orderTimeline(status: string, events: Record<string, string | undefined>): TimelineStep[] {
  const reached = status === 'problem' || status === 'reprint' ? 3 : (ORDER_STEPS as readonly string[]).indexOf(status);
  return ORDER_STEPS.map((id, index) => ({
    id,
    at: events[id] ?? null,
    state: index < reached || (index === reached && reached === 3) ? 'done' : index === reached ? 'current' : 'waiting',
  }));
}
