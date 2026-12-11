import type {
  GalleryPrintProduct,
  GalleryPrintProducts,
  PrintCrop,
  PrintMarkup,
  PrintPriceList,
  PrintPriceListSave,
  PrintPriceRow,
} from '$lib/frameleaf/prints/api';

/*
 * Helpers for the Clients print store (FL-1070, approved mock FL-857 `PrintStore.jsx`). Every price,
 * cost and fee is the server's; these only turn what the studio types into what the server takes,
 * and pick figures out of the server's rows.
 */

/** The figure shown in a markup field: percent as is, a fixed markup in whole currency (the wire has cents). */
export const markupInput = (markup: PrintMarkup): number =>
  markup.type === 'fixed' ? markup.value / 100 : markup.value;

/** What the server takes for a typed markup: never below zero, a fixed markup in whole cents. */
export function markupValue(type: PrintMarkup['type'], typed: number | string): number {
  const value = Math.max(0, Number(typed) || 0);
  return type === 'fixed' ? Math.round(value * 100) : value;
}

/**
 * A markup after its type changes. The starting figures are the mock's (150% or 5.00 fixed); a row
 * switched back to percent starts from the list's own percent.
 */
export function markupOfType(type: PrintMarkup['type'], listMarkup?: PrintMarkup): PrintMarkup {
  if (type === 'fixed') {
    return { type, value: 500 };
  }
  return { type, value: listMarkup?.type === 'percent' ? listMarkup.value : 150 };
}

/** The part of a price list the server saves. */
export const listSave = (list: PrintPriceListSave): PrintPriceListSave => ({
  name: list.name,
  isDefault: list.isDefault,
  defaultMarkup: { ...list.defaultMarkup },
  rounding: list.rounding,
  off: [...list.off],
  markups: Object.fromEntries(Object.entries(list.markups).map(([key, markup]) => [key, { ...markup }])),
});

/** Items switched on or off, without duplicates. */
export const switchItems = (off: string[], keys: string[], on: boolean): string[] =>
  on ? off.filter((key) => !keys.includes(key)) : [...new Set([...off, ...keys])];

/** The sample on a list's row: a 13 × 18 cm print when the server lists one, else its first item for sale. */
export const sampleRow = (rows: PrintPriceRow[]): PrintPriceRow | undefined =>
  rows.find((row) => row.key === 'prints:13x18') ?? rows.find((row) => row.on);

export const rowsOn = (rows: PrintPriceRow[]) => rows.filter((row) => row.on).length;

/** The list a new one is made from (mock `newList`): the studio's starting choices, not prices. */
export const newListSave = (name: string, first: boolean): PrintPriceListSave => ({
  name,
  isDefault: first,
  defaultMarkup: { type: 'percent', value: 150 },
  rounding: '99',
  off: [],
  markups: {},
});

/** Lists after one was saved: only one list is used for new shoots. */
export function replaceList(lists: PrintPriceList[], saved: PrintPriceList): PrintPriceList[] {
  return lists.map((entry) =>
    entry.id === saved.id ? saved : saved.isDefault ? { ...entry, isDefault: false } : entry,
  );
}

/** The symbol of a currency in the reader's language ("$", "€"). */
export function currencySymbol(currency: string, locale?: string | null): string {
  try {
    const parts = new Intl.NumberFormat(locale ?? undefined, { style: 'currency', currency }).formatToParts(0);
    return parts.find((part) => part.type === 'currency')?.value ?? currency;
  } catch {
    return currency;
  }
}

/* ---------- Client side: Buy prints ---------- */

/** A gallery photograph that can be bought, with an image of it. */
export type BuyPhoto = { id: string; number: number; src: string };
/** Where the Buy prints dialog opens: a product for one photograph, or the basket. */
export type BuyStart = { step: 'product' | 'basket'; photoId?: string };

/** One thing in a client's basket: a photograph, a product, size, finish, crop and copies. */
export type ClientLine = {
  id: string;
  captureId: string;
  productId: string;
  sizeId: string;
  optionId: string;
  quantity: number;
  crop: PrintCrop;
};

/** The client's price of one copy, from the server's size and finish; null when it is no longer sold. */
export function clientUnit(products: GalleryPrintProduct[], line: Omit<ClientLine, 'id' | 'captureId'>): number | null {
  const size = products
    .find((product) => product.id === line.productId)
    ?.sizes.find((entry) => entry.id === line.sizeId);
  return size?.options.find((option) => option.id === line.optionId)?.price ?? null;
}

/** Lines the gallery still sells: a product, size or photo the studio took away drops out. */
export const sellable = (store: GalleryPrintProducts, lines: ClientLine[]) =>
  lines.filter(
    (line) =>
      clientUnit(store.products, line) !== null && store.photos.some((photo) => photo.captureId === line.captureId),
  );

/** The basket's sums as the server works them out: estimated tax on the photos and delivery. */
export function clientTotals(store: GalleryPrintProducts, lines: ClientLine[], speedId: string) {
  const subtotal = lines.reduce((sum, line) => sum + (clientUnit(store.products, line) ?? 0) * line.quantity, 0);
  const shipping = store.shippingSpeeds.find((speed) => speed.id === speedId)?.price ?? 0;
  const tax = Math.round((subtotal + shipping) * store.taxRate);
  return { subtotal, shipping, tax, total: subtotal + shipping + tax };
}

/** A first line for a photograph: the product's first size and finish, one copy, filling the paper. */
export function firstLine(products: GalleryPrintProduct[], captureId: string, productId?: string): ClientLine | null {
  const product = products.find((entry) => entry.id === productId) ?? products[0];
  const size = product?.sizes[0];
  const option = size?.options[0];
  if (!product || !size || !option) {
    return null;
  }
  return {
    id: `${captureId}:${product.id}:${size.id}:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    captureId,
    productId: product.id,
    sizeId: size.id,
    optionId: option.id,
    quantity: 1,
    crop: { fit: 'fill', turn: 0, x: 50, y: 50 },
  };
}

/** A gallery's palette decides the dialog's look: charcoal, or a studio background that is dark. */
export function galleryTheme(palette: string, background?: string | null): 'light' | 'dark' {
  if (palette === 'charcoal') {
    return 'dark';
  }
  if (palette !== 'studio' || !background) {
    return 'light';
  }
  const hex = background.trim().replace(/^#/, '');
  const full = hex.length === 3 ? [...hex].map((digit) => digit + digit).join('') : hex;
  if (!/^[\da-f]{6}$/i.test(full)) {
    return 'light';
  }
  const [r, g, b] = [0, 2, 4].map((at) => {
    const channel = Number.parseInt(full.slice(at, at + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.18 ? 'dark' : 'light';
}
