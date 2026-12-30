import {
  payErrorCode,
  printErrorCode,
  printsApi,
  toPrintError,
  type PrintOrder,
  type PrintQuote,
} from '$lib/frameleaf/prints/api';
import { PrintBasket, BASKET_KEY } from '$lib/frameleaf/prints/basket.svelte';
import { CheckoutAttempt, readSavedAddress, writeSavedAddress } from '$lib/frameleaf/prints/checkout';
import { printPhoto } from '$lib/frameleaf/prints/photos';
import {
  addressComplete,
  deliverable,
  blankAddress,
  cropFrame,
  isSafeCheckoutUrl,
  nudgeCrop,
  resolveSpeedName,
  sandboxPaymentToken,
  SANDBOX_DECLINED_CARD,
  SANDBOX_UNREACHABLE_CARD,
  stepPages,
} from '$lib/frameleaf/prints/prints';
import { QuoteRequest } from '$lib/frameleaf/prints/quote.svelte';
import { receiptHtml } from '$lib/frameleaf/prints/receipt';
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

  it('places the crop in percent of the room beside it, as the server prints it', () => {
    // the same example as the server's `fillRegion` test
    const crop = (x: number) =>
      cropFrame({ width: 3000, height: 2000 }, { long: 10, short: 10 }, { turn: 0, x, y: 50 });
    expect(crop(20).left).toBeCloseTo((200 / 3000) * 100);
    expect(crop(100).left).toBeCloseTo((1000 / 3000) * 100);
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

  it('keeps no name of a book in the browser, nor one kept before (FL-2513)', () => {
    const storage = memoryStorage();
    const book = { projectId: 'p1', productId: 'book', quantity: 1, name: 'Our secret trip' };
    new PrintBasket(storage).add([book, { assetId: 'a1', productId: 'prints', quantity: 1, name: 'Lake' }]);
    expect(storage.getItem(BASKET_KEY)).not.toContain('secret');
    expect(storage.getItem(BASKET_KEY)).toContain('Lake');
    storage.setItem(BASKET_KEY, JSON.stringify([{ ...book, id: 'project-p1' }]));
    expect(new PrintBasket(storage).lines[0].name).toBeUndefined();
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

  it('needs a postcode, and a state or province where parcels can’t go without one', () => {
    const address = { ...blankAddress('Canada'), name: 'Me', line1: '1 Main St', city: 'Calgary', postcode: 'T2P 1A1' };
    expect(deliverable(address, 'DE')).toBe(true);
    expect(deliverable({ ...address, postcode: '' }, 'DE')).toBe(false);
    expect(deliverable(address, 'CA')).toBe(false);
    expect(deliverable({ ...address, region: 'AB' }, 'CA')).toBe(true);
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
  it('keeps one key, over a reload too, until the outcome is certain', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    } as unknown as Storage;
    const attempt = new CheckoutAttempt(storage);
    const first = attempt.key();
    // it may have been charged: not even a changed order gets another key
    for (const code of ['unconfirmed', 'request_failed', 'rate_limited']) {
      attempt.failed(code);
      expect(attempt.key()).toBe(first);
    }
    const reloaded = new CheckoutAttempt(storage);
    expect(reloaded.key()).toBe(first);
    reloaded.failed('declined');
    const second = reloaded.key();
    expect(second).not.toBe(first);
    reloaded.renew();
    expect(new CheckoutAttempt(storage).key()).not.toBe(second);
  });
});

describe('quotes (FL-1066)', () => {
  const item = (assetId: string, quantity = 1) => ({ assetId, productId: 'paper', sizeId: 's', quantity });
  const answer = (total: number) => ({ lines: [], totals: { total } }) as unknown as PrintQuote;

  it('is current only for the question asked last, and never shows prices beside other lines', async () => {
    const quote = vi.spyOn(printsApi, 'quote');
    const request = new QuoteRequest(0);
    quote.mockResolvedValueOnce(answer(1));
    request.ask({ items: [item('a')] });
    expect(request.current).toBe(false);
    await vi.waitFor(() => expect(request.current).toBe(true));

    quote.mockRejectedValueOnce(new Error('offline'));
    request.ask({ items: [item('a', 2)] });
    expect(request.current).toBe(false);
    expect(request.value).toEqual(answer(1));
    await vi.waitFor(() => expect(request.failed).toBe(true));
    expect(request.current).toBe(false);

    quote.mockResolvedValueOnce(answer(2));
    request.retry();
    await vi.waitFor(() => expect(request.current).toBe(true));
    expect(request.value).toEqual(answer(2));

    request.ask({ items: [item('b')] });
    expect(request.value).toBeUndefined();
  });
});

describe('checkout URL safety, speed labels, and pickup receipts', () => {
  it('allows only credential-free https URLs for external checkout redirects', () => {
    const insecureUrl = new URL('https://account.frameleaf.app/store');
    insecureUrl.protocol = 'http:';
    expect(isSafeCheckoutUrl('https://account.frameleaf.app/store?printCheckout=123')).toBe(true);
    expect(isSafeCheckoutUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeCheckoutUrl(insecureUrl.toString())).toBe(false);
    expect(isSafeCheckoutUrl('https://user:pass@account.frameleaf.app/store')).toBe(false);
    expect(isSafeCheckoutUrl('not-a-url')).toBe(false);
  });

  it('resolves pickup_1hr to a friendly label even when the active country catalogue omits it', () => {
    const speeds = [
      { id: 'standard', name: 'Standard' },
      { id: 'express', name: 'Express' },
    ];
    expect(resolveSpeedName('pickup_1hr', speeds, '1-hour pickup')).toBe('1-hour pickup');
    expect(resolveSpeedName('express', speeds, '1-hour pickup')).toBe('Express');
    expect(resolveSpeedName(undefined, speeds, '1-hour pickup')).toBe('');
  });

  it('renders Walgreens pay-in-store receipts with pickup store, pickup code, Free, and due-at-pickup wording', () => {
    const pickupOrder = {
      id: 'order-1',
      number: 'ABCD1234',
      status: 'ordered',
      fulfilment: 'submitted',
      failure: null,
      createdAt: '2026-12-21T15:00:00.000Z',
      currency: 'USD',
      speedId: 'pickup_1hr',
      providerId: 'walgreens',
      fulfillmentMode: 'pickup',
      checkoutMode: 'pay_in_store',
      pickupCode: 'WG998877',
      pickupStore: {
        storeNumber: '1012',
        providerId: 'walgreens',
        name: 'Walgreens #1012',
        address: '151 N State St',
        city: 'Chicago',
        state: 'IL',
        postcode: '60601',
        phone: '(312) 555-0142',
        distanceMiles: 0.6,
        hours: '7:00 AM – 10:00 PM',
        readyEstimate: 'Ready in about 1 hour',
      },
      items: [
        {
          assetId: 'a1',
          projectId: null,
          productId: 'prints',
          sizeId: '10x15',
          optionId: 'lustre',
          crop: null,
          quantity: 2,
          title: 'Print, 10 × 15 cm',
          detail: 'Finish: Lustre',
          unitPrice: 35,
        },
      ],
      totals: { subtotal: 70, shipping: 0, tax: 5, total: 75 },
      address: {
        name: 'Me',
        line1: '151 N State St',
        line2: '',
        city: 'Chicago',
        region: 'IL',
        postcode: '60601',
        country: 'United States',
        phone: '3125550199',
      },
      timeline: [],
      tracking: null,
      problem: null,
      reprint: null,
      arrivesFrom: null,
      arrivesTo: null,
    } as unknown as PrintOrder;

    const html = receiptHtml(pickupOrder, {
      title: 'Frameleaf receipt, order ABCD1234',
      placed: 'Placed Dec 21, 2026',
      deliverTo: 'Pickup store',
      subtotal: 'Subtotal',
      delivery: 'Delivery (1-hour pickup)',
      deliveryValue: 'Free',
      tax: 'Tax',
      paid: 'Estimated due at pickup',
      pickupCodeLabel: 'Pickup code',
      money: (cents) => `$${(cents / 100).toFixed(2)}`,
    });

    expect(html).toContain('Pickup store');
    expect(html).toContain('Walgreens #1012');
    expect(html).toContain('151 N State St');
    expect(html).toContain('Pickup code');
    expect(html).toContain('WG998877');
    expect(html).toContain('Free');
    expect(html).toContain('Estimated due at pickup');
    expect(html).not.toContain('<td>Paid</td>');
    expect(html).not.toContain('Deliver to');
  });

  it('marks partnerLocked from the server field even without origin (FL-2517)', () => {
    const base = {
      id: 'p1',
      originalFileName: 'lake.jpg',
      type: 'IMAGE',
      width: 4000,
      height: 3000,
      visibility: 'locked',
      localDateTime: '2026-07-04T12:00:00.000Z',
    } as never;
    expect(printPhoto({ ...(base as object), partnerLocked: true } as never).partnerLocked).toBe(true);
    expect(printPhoto(base).partnerLocked).toBeUndefined();
  });
});
