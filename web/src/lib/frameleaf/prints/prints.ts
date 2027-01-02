import type { Translations } from 'svelte-i18n';
import { formatDate, formatDateRange } from '$lib/frameleaf/date-format';
import type { PrintAddress, PrintCrop } from '$lib/frameleaf/prints/api';

/*
 * Pure helpers for Prints & books and the Clients print store (approved mock FL-857, 2026-12-10).
 * No prices or products live here: every figure comes from the server.
 */

export const DEFAULT_CROP: PrintCrop = { fit: 'fill', turn: 0, x: 50, y: 50 };

type Dimensions = { width: number; height: number };
type Paper = { long: number; short: number };

/** The paper's shape (width ÷ height) as it lies under the photo: landscape for a landscape photo, unless turned. */
export function paperRatio(photo: Dimensions, paper: Paper, turn: number): number {
  const landscape = photo.width >= photo.height !== Boolean(turn);
  return landscape ? paper.long / paper.short : paper.short / paper.long;
}

/**
 * Where the crop frame sits on the photo, in percent of the photo: full on one side, shorter on the
 * other, moved by the crop's centre (`x`, `y` in percent of the free room).
 */
export function cropFrame(photo: Dimensions, paper: Paper, crop: Pick<PrintCrop, 'turn' | 'x' | 'y'>) {
  const photoRatio = photo.width / Math.max(1, photo.height);
  const ratio = paperRatio(photo, paper, crop.turn);
  const frame =
    ratio > photoRatio
      ? { width: 100, height: (photoRatio / ratio) * 100 }
      : { width: (ratio / photoRatio) * 100, height: 100 };
  return {
    ratio,
    photoRatio,
    width: frame.width,
    height: frame.height,
    left: ((100 - frame.width) * crop.x) / 100,
    top: ((100 - frame.height) * crop.y) / 100,
  };
}

const clamp = (value: number, min = 0, max = 100) => Math.max(min, Math.min(max, value));

/** The crop centre after dragging the frame by `dx`, `dy` percent of the photo. A full side stays centred. */
export function dragCrop(
  frame: { width: number; height: number },
  start: { x: number; y: number },
  dx: number,
  dy: number,
): { x: number; y: number } {
  return {
    x: frame.width < 100 ? clamp(start.x + (dx / (100 - frame.width)) * 100) : 50,
    y: frame.height < 100 ? clamp(start.y + (dy / (100 - frame.height)) * 100) : 50,
  };
}

/** Arrow keys move the crop by 5 percent; any other key is not the crop's. */
export function nudgeCrop(key: string, crop: { x: number; y: number }): { x: number; y: number } | null {
  const step = (
    { ArrowLeft: [-5, 0], ArrowRight: [5, 0], ArrowUp: [0, -5], ArrowDown: [0, 5] } as Record<string, number[]>
  )[key];
  return step ? { x: clamp(crop.x + step[0]), y: clamp(crop.y + step[1]) } : null;
}

/** A thumbnail box the paper's shape, `size` on its long side. */
export function thumbBox(ratio: number, size: number) {
  return ratio >= 1 ? { width: size, height: size / ratio } : { width: size * ratio, height: size };
}

/** A book's page count after a step, kept inside the server's range and in twos. */
export function stepPages(pages: number, by: number, range: { min: number; max: number; step: number }): number {
  const next = pages + by * range.step;
  const snapped = Math.round(next / range.step) * range.step;
  return Math.max(range.min, Math.min(range.max, snapped));
}

/**
 * The sandbox payment token the card form makes. Card details never leave the page: until Frameleaf
 * Cloud's real card form exists (FL-841), the sandbox's two test numbers stand for a declined card and
 * an unreachable Frameleaf Cloud, and anything else pays.
 */
export const SANDBOX_DECLINED_CARD = '4000000000000002';
export const SANDBOX_UNREACHABLE_CARD = '4000000000000119';
export function sandboxPaymentToken(cardNumber: string): string {
  const digits = cardNumber.replaceAll(/\D/g, '');
  if (digits === SANDBOX_DECLINED_CARD) {
    return 'sandbox-declined';
  }
  if (digits === SANDBOX_UNREACHABLE_CARD) {
    return 'sandbox-unreachable';
  }
  return 'sandbox-paid';
}

export type CardDetails = { name: string; number: string; expiry: string; code: string };
export const blankCard = (): CardDetails => ({ name: '', number: '', expiry: '', code: '' });
/** Enough of a card to send: a name, 12 to 19 digits, an expiry and a 3 or 4 digit code. */
export function cardComplete(card: CardDetails): boolean {
  const digits = card.number.replaceAll(/\D/g, '').length;
  return (
    card.name.trim().length > 0 &&
    digits >= 12 &&
    digits <= 19 &&
    /^\s*\d{1,2}\s*\/\s*\d{2,4}\s*$/.test(card.expiry) &&
    /^\d{3,4}$/.test(card.code.trim())
  );
}

export const blankAddress = (country = ''): PrintAddress => ({
  name: '',
  line1: '',
  line2: '',
  city: '',
  region: '',
  postcode: '',
  country,
  phone: '',
});
export const addressComplete = (address: PrintAddress) =>
  [address.name, address.line1, address.city, address.country].every((value) => (value ?? '').trim().length > 0);
/** Where the print partner can't deliver without a state or province. */
const REGION_COUNTRIES = new Set(['US', 'CA', 'AU']);
/** True when a parcel can be sent there: a complete address with its postcode, and a state or province where needed. */
export const deliverable = (address: PrintAddress, countryCode?: string) =>
  addressComplete(address) &&
  !!address.postcode?.trim() &&
  (!REGION_COUNTRIES.has(countryCode ?? '') || !!address.region?.trim());
/** An address as the lines on an envelope. */
export function addressLines(address: PrintAddress): string[] {
  return [
    address.name,
    address.line1,
    address.line2,
    [address.city, address.region, address.postcode].filter(Boolean).join(', '),
    address.country,
  ].filter((line): line is string => !!line?.trim());
}

/** "Dec 21 – Dec 24" for an arrival window given as YYYY-MM-DD. */
export function formatWindow(from: string | null, to: string | null, locale?: string | null): string {
  if (!from || !to) {
    return '';
  }
  const options: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', timeZone: 'UTC' };
  const day = (value: string) => new Date(`${value}T00:00:00Z`);
  return from === to
    ? formatDate(day(from), options, locale ?? undefined)
    : formatDateRange(day(from), day(to), options, locale ?? undefined);
}

export const formatDay = (value: string, locale?: string | null) =>
  formatDate(value, { month: 'short', day: 'numeric', year: 'numeric' }, locale ?? undefined);

/** Order statuses as the server sends them; a value it adds later shows as its nearest known step. */
export const ORDER_STATUSES = ['ordered', 'printing', 'shipped', 'delivered', 'problem', 'reprint'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];
export const knownStatus = (status: string): OrderStatus =>
  (ORDER_STATUSES as readonly string[]).includes(status) ? (status as OrderStatus) : 'ordered';

/** Real month pages: weeks of seven, empty cells before the first and after the last day. */
export function monthGrid(year: number, month: number, weekStart: 0 | 1 = 0): (number | null)[][] {
  const first = new Date(Date.UTC(year, month, 1)).getUTCDay();
  const days = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const offset = (first - weekStart + 7) % 7;
  const cells: (number | null)[] = [
    ...Array.from({ length: offset }, () => null),
    ...Array.from({ length: days }, (_, index) => index + 1),
  ];
  while (cells.length % 7) {
    cells.push(null);
  }
  return Array.from({ length: cells.length / 7 }, (_, week) => cells.slice(week * 7, week * 7 + 7));
}

/** Twelve month names, then seven weekday names starting on Sunday, in the reader's language. */
export function monthNames(locale?: string | null, style: 'long' | 'short' = 'long'): string[] {
  return Array.from({ length: 12 }, (_, month) =>
    formatDate(Date.UTC(2027, month, 1), { month: style, timeZone: 'UTC' }, locale ?? undefined),
  );
}
export function weekdayNames(locale?: string | null, style: 'long' | 'short' | 'narrow' = 'short'): string[] {
  // 2027-01-03 is a Sunday.
  return Array.from({ length: 7 }, (_, day) =>
    formatDate(Date.UTC(2027, 0, 3 + day), { weekday: style, timeZone: 'UTC' }, locale ?? undefined),
  );
}

/** "MM-DD" for a day, the key the server's holiday lists use. */
export const holidayKey = (month: number, day: number) =>
  `${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

/**
 * Pixels per inch of a photo on paper, as the server works it out (`printPpi` in print-pricing.ts), so a
 * picker can tell before asking which photos are too small to print at all. The server stays the judge.
 */
export function printPpi(photo: Dimensions, size: Paper, crop: Pick<PrintCrop, 'fit' | 'turn'> = DEFAULT_CROP): number {
  const landscape = photo.width >= photo.height;
  const across = (landscape ? !crop.turn : !!crop.turn) ? size.long : size.short;
  const down = across === size.long ? size.short : size.long;
  const x = photo.width / (across / 2.54);
  const y = photo.height / (down / 2.54);
  return Math.floor(crop.fit === 'fill' ? Math.min(x, y) : Math.max(x, y));
}

/** True when no size of any product would look good: the photo is left out of an order. */
export const tooSmallToPrint = (photo: Dimensions, products: { sizes: Paper[] }[], goodPpi: number) =>
  products.length > 0 && products.every((product) => product.sizes.every((size) => printPpi(photo, size) < goodPpi));

/** Only allow credential-free https URLs before redirecting the browser to an external checkout page. */
export function isSafeCheckoutUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** Friendly display name for an order or quote speed id even if the active country catalogue omits it. */
export function resolveSpeedName(
  speedId: string | undefined,
  shippingSpeeds: ReadonlyArray<{ id: string; name: string }>,
  pickupFallback: string,
): string {
  if (!speedId) {
    return '';
  }
  const matched = shippingSpeeds.find((speed) => speed.id === speedId)?.name;
  if (matched) {
    return matched;
  }
  if (speedId === 'pickup_1hr') {
    return pickupFallback;
  }
  return speedId;
}

/**
 * What to say about an order that was stopped. The server names the reasons it knows (`refunded`, `cancelled`,
 * `failed`); anything else is the print lab's own explanation, shown as it is.
 */
export const stoppedNotice = (
  failure: string | null,
): { title: Translations; text?: Translations; detail?: string } => {
  if (failure === 'refunded') {
    return { title: 'frameleaf_prints_order_refunded' };
  }
  if (failure === 'cancelled') {
    return { title: 'frameleaf_prints_order_cancelled' };
  }
  const title = 'frameleaf_prints_fulfilment_failed_title';
  return failure && failure !== 'failed'
    ? { title, detail: failure }
    : { title, text: 'frameleaf_prints_fulfilment_failed_text' };
};

/** The year the server's lists of holidays are for. */
export const HOLIDAY_YEAR = 2027;
