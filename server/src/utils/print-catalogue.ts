/**
 * Prints, photo books and calendars (FL-754): every SAMPLE figure the server uses lives in this one file.
 *
 * The print partner, commission, who takes payment, the countries served and the delivery policy are an open owner
 * decision (FL-841). Until it is made, the products, sizes, prices, delivery speeds and dates, the 5% estimated tax,
 * the countries and the Frameleaf fee below are SAMPLE values, matching the approved mock (FL-857,
 * `src/prints-data.mjs` in the prototype). Nothing here names a lab or a payment provider. Amounts are whole cents
 * in the sample currency.
 */

/** SAMPLE: the household's local currency. */
export const PRINT_CURRENCY = 'CAD';
/** SAMPLE: sales tax, shown as an estimate until the address is confirmed. */
export const PRINT_TAX_RATE = 0.05;
/** SAMPLE: the share Frameleaf keeps of a studio's markup in the Clients print store (of the markup, not the sale). */
export const PRINT_FRAMELEAF_FEE = 0.1;
/** Below this many pixels per inch, after the crop, a print starts to look soft (owner decision 15). */
export const PRINT_GOOD_PPI = 150;
/** SAMPLE: the pixels per inch the lab's files are made at. */
export const PRINT_LAB_PPI = 300;
/** SAMPLE: working days of printing before a parcel leaves. */
export const PRINT_DAYS = 2;
/** Photos narrower than this are never placed in a book automatically. */
export const BOOK_MIN_PHOTO_PIXELS = 800;
/** Photos narrower than this are never picked for a calendar month automatically. */
export const CALENDAR_MIN_PHOTO_PIXELS = 1600;
/** A trashed book or calendar draft is kept this long (owner decision 11). */
export const PRINT_PROJECT_TRASH_DAYS = 30;

export type PrintOption = { id: string; label: string; add: number };
export type PrintSize = { id: string; long: number; short: number; price: number };
export type PrintProduct = {
  id: string;
  name: string;
  blurb: string;
  optionLabel: string;
  options: PrintOption[];
  sizes: PrintSize[];
};

/**
 * SAMPLE catalogue. Sizes are centimetres, long edge first, cheapest first. `price` is what a household pays and the
 * "lab cost" a studio's price list starts from.
 */
export const PRINT_PRODUCTS: readonly PrintProduct[] = [
  {
    id: 'prints',
    name: 'Prints',
    blurb: 'Photo paper, in an envelope or a flat box.',
    optionLabel: 'Finish',
    options: [
      { id: 'lustre', label: 'Lustre', add: 0 },
      { id: 'glossy', label: 'Glossy', add: 0 },
      { id: 'matte', label: 'Matte', add: 20 },
    ],
    sizes: [
      { id: '10x15', long: 15, short: 10, price: 49 },
      { id: '13x18', long: 18, short: 13, price: 129 },
      { id: '20x25', long: 25, short: 20, price: 499 },
      { id: '20x30', long: 30, short: 20, price: 599 },
      { id: '30x45', long: 45, short: 30, price: 1499 },
    ],
  },
  {
    id: 'canvas',
    name: 'Canvas',
    blurb: 'Stretched over a wooden frame, ready to hang.',
    optionLabel: 'Edge',
    options: [
      { id: 'wrap', label: 'Photo wraps the edge', add: 0 },
      { id: 'white', label: 'White edge', add: 0 },
      { id: 'black', label: 'Black edge', add: 0 },
    ],
    sizes: [
      { id: '30x30', long: 30, short: 30, price: 4900 },
      { id: '40x60', long: 60, short: 40, price: 7900 },
      { id: '60x90', long: 90, short: 60, price: 12_900 },
    ],
  },
  {
    id: 'metal',
    name: 'Metal',
    blurb: 'Printed on aluminium for deep colour. Wall mount included.',
    optionLabel: 'Surface',
    options: [
      { id: 'gloss', label: 'Gloss', add: 0 },
      { id: 'satin', label: 'Satin', add: 0 },
    ],
    sizes: [
      { id: '20x30', long: 30, short: 20, price: 5900 },
      { id: '30x45', long: 45, short: 30, price: 9900 },
      { id: '40x60', long: 60, short: 40, price: 14_900 },
    ],
  },
  {
    id: 'framed',
    name: 'Framed',
    blurb: 'A print behind glass with a white mat, in a wooden frame.',
    optionLabel: 'Frame',
    options: [
      { id: 'black', label: 'Black', add: 0 },
      { id: 'white', label: 'White', add: 0 },
      { id: 'oak', label: 'Oak', add: 1000 },
    ],
    sizes: [
      { id: '20x25', long: 25, short: 20, price: 6900 },
      { id: '30x40', long: 40, short: 30, price: 9900 },
      { id: '50x70', long: 70, short: 50, price: 15_900 },
    ],
  },
];

export type ShippingSpeedId = 'standard' | 'express';
export type ShippingSpeed = { id: ShippingSpeedId; name: string; price: number; days: [number, number]; note: string };
/** SAMPLE delivery speeds: a separate line, no free-delivery threshold (owner decision 5). */
export const SHIPPING_SPEEDS: readonly ShippingSpeed[] = [
  { id: 'standard', name: 'Standard', price: 699, days: [5, 8], note: 'Tracked' },
  { id: 'express', name: 'Express', price: 1499, days: [2, 3], note: 'Tracked, signature on delivery' },
];

/** SAMPLE delivery countries, until the partner's list is known. */
export const PRINT_COUNTRIES: readonly string[] = [
  'Canada',
  'United States',
  'United Kingdom',
  'Ireland',
  'Australia',
  'New Zealand',
  'Germany',
  'France',
  'Netherlands',
];

export type BookSize = {
  id: string;
  label: string;
  shape: number;
  soft: number;
  hard: number;
  extraPage: number;
  /** The long edge, in pixels, a photo needs to fill one page without looking soft. */
  fullPagePixels: number;
  /** One page, in centimetres. */
  page: { width: number; height: number };
};
/** SAMPLE book sizes and prices: the cover price covers the first 24 pages, then each extra page adds `extraPage`. */
export const BOOK_SIZES: readonly BookSize[] = [
  {
    id: '20x20',
    label: '20 × 20 cm',
    shape: 1,
    soft: 2999,
    hard: 3999,
    extraPage: 60,
    fullPagePixels: 1200,
    page: { width: 20, height: 20 },
  },
  {
    id: '28x21',
    label: '28 × 21 cm',
    shape: 28 / 21,
    soft: 3499,
    hard: 4699,
    extraPage: 75,
    fullPagePixels: 1650,
    page: { width: 28, height: 21 },
  },
  {
    id: '30x30',
    label: '30 × 30 cm',
    shape: 1,
    soft: 4999,
    hard: 5999,
    extraPage: 99,
    fullPagePixels: 1800,
    page: { width: 30, height: 30 },
  },
];
export const BOOK_PAGES = { min: 24, max: 120, step: 2 } as const;

export type CalendarSize = { id: string; label: string; price: number; page: { width: number; height: number } };
/** SAMPLE calendar sizes and prices. */
export const CALENDAR_SIZES: readonly CalendarSize[] = [
  { id: 'wall-a4', label: 'Wall, 21 × 30 cm', price: 2499, page: { width: 21, height: 30 } },
  { id: 'wall-a3', label: 'Wall, 30 × 42 cm', price: 3499, page: { width: 30, height: 42 } },
  { id: 'desk', label: 'Desk, 21 × 10 cm', price: 1999, page: { width: 21, height: 10 } },
];

/** The regions a calendar can show holidays for ("No holidays" shows none). */
export const HOLIDAY_REGIONS: readonly string[] = [
  'No holidays',
  'Canada',
  'Canada: Alberta',
  'Canada: British Columbia',
  'Canada: Ontario',
  'Canada: Quebec',
  'United States',
  'United Kingdom: England and Wales',
  'United Kingdom: Scotland',
  'Ireland',
  'Australia',
  'New Zealand',
  'Germany',
  'France',
  'Netherlands',
];
/**
 * SAMPLE holidays for 2027 (month-day), enough to show how they sit on a calendar's grid. ponytail: a real holiday
 * source (and years other than 2027) waits on the print-partner decision; regions without entries show none.
 */
export const SAMPLE_HOLIDAYS: Readonly<Record<string, Record<string, string>>> = {
  Canada: {
    '01-01': 'New Year’s Day',
    '04-02': 'Good Friday',
    '05-24': 'Victoria Day',
    '07-01': 'Canada Day',
    '09-06': 'Labour Day',
    '10-11': 'Thanksgiving',
    '11-11': 'Remembrance Day',
    '12-25': 'Christmas Day',
    '12-26': 'Boxing Day',
  },
  'Canada: Alberta': { '02-15': 'Family Day', '08-02': 'Heritage Day' },
  'United States': {
    '01-01': 'New Year’s Day',
    '01-18': 'Martin Luther King Jr. Day',
    '05-31': 'Memorial Day',
    '07-04': 'Independence Day',
    '09-06': 'Labor Day',
    '11-25': 'Thanksgiving',
    '12-25': 'Christmas Day',
  },
};

/** Store price list roundings (FL-1069). */
export const PRICE_ROUNDINGS = ['none', '99', 'whole', 'five'] as const;
export type PriceRounding = (typeof PRICE_ROUNDINGS)[number];
