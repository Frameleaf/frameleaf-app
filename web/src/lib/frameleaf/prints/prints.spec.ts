import { payErrorCode, printErrorCode, toPrintError } from '$lib/frameleaf/prints/api';
import { PrintBasket, BASKET_KEY } from '$lib/frameleaf/prints/basket.svelte';
import { CheckoutAttempt, readSavedAddress, writeSavedAddress } from '$lib/frameleaf/prints/checkout';
import {
  addressComplete,
  blankAddress,
  cropFrame,
  nudgeCrop,
  sandboxPaymentToken,
  SANDBOX_DECLINED_CARD,
  SANDBOX_UNREACHABLE_CARD,
  stepPages,
} from '$lib/frameleaf/prints/prints';
import { printsSearch, readPrintsRoute } from '$lib/frameleaf/prints/route';

vi.mock('@frameleaf/sdk', async (original) => ({
  ...(await original<typeof import('@frameleaf/sdk')>()),
  isHttpError: (error: unknown) => (error as { name?: string })?.name === 'HttpError',
}));

const memoryStorage = () => {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  } as Storage;
};

describe('prints helpers (FL-1066)', () => {
  it('crops a landscape photo to a squarer paper from the sides, centred', () => {
    const frame = cropFrame({ width: 3000, height: 2000 }, { long: 18, short: 13 }, { turn: 0, x: 50, y: 50 });
    expect(frame.height).toBe(100);
    expect(frame.width).toBeCloseTo((18 / 13 / 1.5) * 100);
    expect(frame.left).toBeCloseTo((100 - frame.width) / 2);
  });

  it('moves the crop with the arrow keys within 0 to 100', () => {
    expect(nudgeCrop('ArrowLeft', { x: 2, y: 50 })).toEqual({ x: 0, y: 50 });
    expect(nudgeCrop('Enter', { x: 50, y: 50 })).toBeNull();
  });

  it('keeps book pages in steps inside the range', () => {
    const range = { min: 24, max: 120, step: 2 };
    expect(stepPages(24, -1, range)).toBe(24);
    expect(stepPages(118, 4, range)).toBe(120);
    expect(stepPages(40, 1, range)).toBe(42);
  });

  it('sends only a sandbox token, never the card', () => {
    expect(sandboxPaymentToken(SANDBOX_DECLINED_CARD)).toBe('sandbox-declined');
    expect(sandboxPaymentToken(SANDBOX_UNREACHABLE_CARD.replaceAll(/(\d{4})/g, '$1 '))).toBe('sandbox-unreachable');
    expect(sandboxPaymentToken('4242 4242 4242 4242')).toBe('sandbox-paid');
  });

  it('round-trips the route through the address bar', () => {
    const route = { view: 'order' as const, step: 'crop', photos: 'a,b' };
    expect(readPrintsRoute(new URLSearchParams(printsSearch(route)))).toEqual(route);
    expect(printsSearch({ view: 'home' })).toBe('');
  });
});

describe('the basket and saved address (FL-1066)', () => {
  it('keeps lines in storage and never adds a project twice', () => {
    const storage = memoryStorage();
    const basket = new PrintBasket(storage);
    basket.add([{ projectId: 'p1', productId: 'book', quantity: 1 }]);
    basket.add([
      { projectId: 'p1', productId: 'book', quantity: 1 },
      { assetId: 'a1', productId: 'paper', sizeId: 's', quantity: 2 },
      { assetId: 'a1', productId: 'paper', sizeId: 's', quantity: 1 },
    ]);
    expect(basket.lines).toHaveLength(3);
    expect(new Set(basket.lines.map((line) => line.id)).size).toBe(3);
    expect(basket.count).toBe(4);

    const again = new PrintBasket(storage);
    expect(again.lines).toEqual(basket.lines);
    again.clear();
    expect(JSON.parse(storage.getItem(BASKET_KEY)!)).toEqual([]);
  });

  it('keeps only a complete address for next time', () => {
    const storage = memoryStorage();
    writeSavedAddress({ ...blankAddress('GB'), name: 'A' }, storage);
    expect(readSavedAddress(storage)).toBeUndefined();
    const address = { ...blankAddress('GB'), name: 'A', line1: '1 Road', city: 'Leeds', postcode: 'LS1 1AA' };
    expect(addressComplete(address)).toBe(true);
    writeSavedAddress(address, storage);
    expect(readSavedAddress(storage)).toEqual(address);
  });
});

describe('print errors (FL-1066)', () => {
  it('keeps the server code, and reads 402 without one', () => {
    const http = (status: number, data: unknown) => ({ name: 'HttpError', status, data });
    expect(toPrintError(http(409, { code: 'undeliverable', message: 'No' }))).toMatchObject({
      code: 'undeliverable',
      status: 409,
      detail: 'No',
    });
    expect(printErrorCode(toPrintError(http(402, {})))).toBe('declined');
    expect(printErrorCode(toPrintError(new Error('offline')))).toBe('request_failed');
  });

  it('never says nothing was charged when the payment’s outcome is unknown', () => {
    const http = (status: number, data: unknown) => ({ name: 'HttpError', status, data });
    expect(payErrorCode(toPrintError(new Error('offline')))).toBe('unconfirmed');
    expect(payErrorCode(toPrintError(http(500, {})))).toBe('unconfirmed');
    expect(payErrorCode(toPrintError(http(503, {})))).toBe('unconfirmed');
    expect(payErrorCode(toPrintError(http(503, { code: 'unreachable' })))).toBe('unreachable');
    expect(payErrorCode(toPrintError(http(400, {})))).toBe('request_failed');
  });
});

describe('checkout attempts (FL-1066)', () => {
  it('keeps one key across retries and makes a new one on any change or after a refusal', () => {
    const attempt = new CheckoutAttempt();
    const first = attempt.key([['a'], 'standard']);
    expect(attempt.key([['a'], 'standard'])).toBe(first);
    const changed = attempt.key([['a'], 'express']);
    expect(changed).not.toBe(first);
    attempt.renew();
    expect(attempt.key([['a'], 'express'])).not.toBe(changed);
  });
});
