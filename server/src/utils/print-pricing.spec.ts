import { describe, expect, it } from 'vitest';
import { BOOK_SIZES, PRINT_PRODUCTS } from 'src/utils/print-catalogue.js';
import {
  STORE_ITEMS,
  bookPrice,
  deliveryWindow,
  largestGoodSize,
  priceRow,
  printPpi,
  printTotals,
  roundPrice,
  saleSplit,
  storeUnit,
  unprintableReason,
  yourPrice,
} from 'src/utils/print-pricing.js';

const prints = PRINT_PRODUCTS.find((product) => product.id === 'prints')!;
const size = (id: string) => prints.sizes.find((entry) => entry.id === id)!;

describe('print quality', () => {
  it('works out pixels per inch after the crop', () => {
    const photo = { width: 4000, height: 3000, isVideo: false };
    // 15 × 10 cm: 4000 / (15 / 2.54) = 677, 3000 / (10 / 2.54) = 762 → the crop keeps 677
    expect(printPpi(photo, size('10x15'))).toBe(677);
    expect(printPpi(photo, size('10x15'), { fit: 'fit', turn: 0, x: 50, y: 50 })).toBe(762);
  });

  it('names the largest good size, and why a photo can’t be printed', () => {
    expect(largestGoodSize({ width: 1200, height: 900, isVideo: false }, prints)?.id).toBe('13x18');
    expect(unprintableReason({ width: 4000, height: 3000, isVideo: true })).toMatch(/Videos/);
    expect(unprintableReason({ width: 300, height: 200, isVideo: false })).toMatch(/too small/);
    expect(unprintableReason({ width: 4000, height: 3000, isVideo: false })).toBeNull();
    // Too soft at 20 × 25 when it fills the paper, good when it is shown whole.
    const wide = { width: 2000, height: 600, isVideo: false };
    const large = [{ ...prints, sizes: [size('20x25')] }];
    expect(largestGoodSize(wide, large[0])).toBeUndefined();
    expect(unprintableReason(wide, large)).toBeNull();
  });
});

describe('totals', () => {
  it('adds delivery and the estimated 5% tax, none of either for an empty basket', () => {
    expect(printTotals(0)).toEqual({ subtotal: 0, shipping: 0, tax: 0, total: 0 });
    expect(printTotals(1000, 'standard')).toEqual({ subtotal: 1000, shipping: 699, tax: 85, total: 1784 });
  });

  it('prices a book from its cover and pages', () => {
    const square = BOOK_SIZES[0];
    expect(bookPrice(square, 'hard', 24)).toBe(square.hard);
    expect(bookPrice(square, 'soft', 30)).toBe(square.soft! + 6 * square.extraPage);
  });

  it('counts delivery in working days', () => {
    // Thursday 2026-12-10: 2 days printing + 5 to 8 standard → Mon 21 to Thu 24 December
    expect(deliveryWindow('standard', new Date('2026-12-10T15:00:00Z'))).toEqual({
      from: '2026-12-21',
      to: '2026-12-24',
    });
  });
});

describe('price lists', () => {
  it('rounds up, never down', () => {
    expect(roundPrice(1234, '99')).toBe(1299);
    expect(roundPrice(1299, '99')).toBe(1299);
    expect(roundPrice(1201, 'whole')).toBe(1300);
    expect(roundPrice(1201, 'five')).toBe(1500);
    expect(roundPrice(1234.4, 'none')).toBe(1234);
  });

  it('marks up by percent or by a fixed amount', () => {
    expect(yourPrice(1000, { type: 'percent', value: 50 })).toBe(1500);
    expect(yourPrice(1000, { type: 'fixed', value: 250 })).toBe(1250);
    // 1000 × 1.1 is 1100.0000000000002 in floating point, which must not round up a whole dollar
    expect(yourPrice(1000, { type: 'percent', value: 10 }, 'whole')).toBe(1100);
  });

  it('splits a sale into lab cost + fee + you keep = client pays', () => {
    const split = saleSplit(1000, 2000);
    expect(split).toEqual({ cost: 1000, fee: 100, profit: 900 });
    expect(split.cost + split.fee + split.profit).toBe(2000);
    for (const entry of STORE_ITEMS) {
      const row = priceRow(
        { defaultMarkup: { type: 'percent', value: 73 }, rounding: '99', off: [], markups: {} },
        entry,
      );
      expect(row.cost + row.fee + row.profit).toBe(row.price);
    }
  });

  it('uses an item’s own markup, and marks items off', () => {
    const entry = STORE_ITEMS[0];
    const list = {
      defaultMarkup: { type: 'percent', value: 100 } as const,
      rounding: 'none' as const,
      off: [STORE_ITEMS[1].key],
      markups: { [entry.key]: { type: 'fixed', value: 500 } as const },
    };
    expect(priceRow(list, entry)).toMatchObject({ custom: true, price: entry.cost + 500, on: true });
    expect(priceRow(list, STORE_ITEMS[1])).toMatchObject({ custom: false, on: false, price: STORE_ITEMS[1].cost * 2 });
  });

  it('passes an option’s extra on at cost plus markup', () => {
    const entry = STORE_ITEMS.find((item) => item.key === 'prints:10x15')!;
    const unit = storeUnit(
      { defaultMarkup: { type: 'percent', value: 100 }, rounding: 'none', off: [], markups: {} },
      entry,
      { id: 'matte', label: 'Matte', add: 20 },
    );
    expect(unit).toEqual({
      cost: entry.cost + 20,
      price: (entry.cost + 20) * 2,
      fee: Math.round((entry.cost + 20) * 0.1),
      profit: entry.cost + 20 - Math.round((entry.cost + 20) * 0.1),
    });
  });
});
