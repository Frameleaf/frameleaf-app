import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { access, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthSession } from 'src/database.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { PrintStock } from 'src/dtos/print.dto.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { JobName, JobStatus, MlAdmissionRefusal } from 'src/enum.js';
import { type PrintAssetFacts, type PrintOrderRow, PrintRepository } from 'src/repositories/print.repository.js';
import { type CloudPrintQuoteRequest, PrintUploadHttpError } from 'src/services/print-cloud.service.js';
import { PrintService, mapPrintOrder } from 'src/services/print.service.js';
import { FrameleafEnvironment } from 'src/utils/environment-values.js';
import { FrameleafCloudError } from 'src/utils/frameleaf-cloud.js';
import { isLockedPath, makeWorkDir } from 'src/utils/locked-read.js';
import { envData, mockEnvData } from 'test/repositories/config.repository.mock.js';
import { AutoMocked, ServiceMocks, automock, newTestService } from 'test/utils.js';

vi.mock('src/utils/locked-read.js', async (original) => {
  const actual = await original<typeof import('src/utils/locked-read.js')>();
  return { ...actual, isLockedPath: vi.fn(actual.isLockedPath), makeWorkDir: vi.fn(actual.makeWorkDir) };
});

const ME = '5b1c0d2e-0000-4000-8000-000000000001';
const PARTNER = '5b1c0d2e-0000-4000-8000-000000000002';
const PHOTO = '5b1c0d2e-0000-4000-8000-0000000000a1';
const ORDER = '5b1c0d2e-0000-4000-8000-0000000000b1';
const KEY = '5b1c0d2e-0000-4000-8000-0000000000c1';

const auth: AuthDto = {
  user: { id: ME, name: 'Me', email: 'me@example.com', isAdmin: false, quotaSizeInBytes: null, quotaUsageInBytes: 0 },
  session: { id: 'session', hasElevatedPermission: false } as AuthSession,
};
const facts = (overrides: Partial<PrintAssetFacts> = {}): PrintAssetFacts => ({
  id: PHOTO,
  ownerId: ME,
  isVideo: false,
  width: 4000,
  height: 3000,
  locked: false,
  partnerCopy: false,
  trashed: false,
  revisionId: null,
  editPending: false,
  title: 'IMG_1.jpg',
  ...overrides,
});
const address = {
  name: 'Me',
  line1: '1 Main St',
  line2: '',
  city: 'Calgary',
  region: 'AB',
  postcode: 'T2P 1A1',
  country: 'Canada',
  phone: '',
};
const orderRow = (overrides: Partial<PrintOrderRow> = {}): PrintOrderRow => ({
  id: ORDER,
  ownerId: ME,
  cloudOrderId: null,
  status: 'ordered',
  fulfilment: 'preparing',
  failure: null,
  items: [],
  totals: { subtotal: 0, shipping: 0, tax: 0, total: 0 },
  currency: 'CAD',
  speedId: 'standard',
  address,
  paymentId: 'sandbox-1',
  payment: 'paid',
  idempotencyKey: KEY,
  events: {},
  tracking: null,
  problem: null,
  reprint: null,
  submittedAt: null,
  shootId: null,
  client: null,
  createdAt: new Date('2026-12-10T15:00:00Z'),
  updatedAt: new Date('2026-12-10T15:00:00Z'),
  ...overrides,
});
const line = { assetId: PHOTO, productId: 'prints', sizeId: '13x18', optionId: 'lustre', quantity: 2 };

/** Cloud's catalogue: no 13 × 18 lustre extras, a size and a product this server has never heard of. */
const stock: PrintStock = {
  countryName: 'Canada',
  unitSystem: 'metric',
  currency: 'CAD',
  taxRate: 0.05,
  providers: [
    { id: 'delivery', name: 'Home delivery', kind: 'delivery', payInStore: false, description: '', logoUrl: null },
  ] as never,
  countries: [{ code: 'CA', name: 'Canada', currency: 'CAD', unitSystem: 'metric', pickupAvailable: false }] as never,
  products: [
    {
      id: 'prints',
      name: 'Photo prints',
      blurb: '',
      optionLabel: 'Paper',
      options: [{ id: 'lustre', label: 'Matte', add: 0 }],
      sizes: [
        { id: '13x18', long: 18, short: 13, price: 325 },
        { id: '99x99', long: 99, short: 99, price: 1 },
      ],
    },
    { id: 'mug', name: 'Mug', blurb: '', optionLabel: '', options: [], sizes: [] },
  ] as never,
  shippingSpeeds: [{ id: 'standard', name: 'Standard', minDays: 5, maxDays: 8, price: 899 }] as never,
  bookSizes: [
    { id: '28x21', label: '28 × 21 cm', softPrice: null, hardPrice: 6100, extraPagePrice: 80 },
    { id: '20x20', label: '20 × 20 cm', softPrice: 3100, hardPrice: 4100, extraPagePrice: 60 },
  ].map((size) => ({ ...size, fullPagePixels: 1650, page: { width: 28, height: 21 } })),
  bookPages: { min: 24, max: 120, step: 2, included: 26 },
  addressSearch: true,
  calendarSizes: [{ id: 'wall-a4', label: 'Wall', price: 2600, page: { width: 21, height: 30 } }] as never,
};
/** A linked Cloud that prices every line at 325 and adds 899 delivery and 5% tax, plus what a test gives it. */
const linkedCloud = <T extends object>(overrides: T) => ({
  link: vi.fn().mockResolvedValue({ cloudUrl: 'https://account.frameleaf.app', instanceId: 'inst-1' }),
  catalogue: vi.fn().mockResolvedValue(stock),
  quote: vi.fn(({ items, fulfillmentMode }: CloudPrintQuoteRequest) => {
    const subtotal = items.reduce((sum, { quantity }) => sum + 325 * quantity, 0);
    const shipping = fulfillmentMode === 'pickup' ? 0 : 899;
    const tax = Math.round((subtotal + shipping) * 0.05);
    return Promise.resolve({
      currency: 'CAD',
      arrivesFrom: '2027-01-08',
      arrivesTo: '2027-01-13',
      lines: items.map(() => ({ unitPrice: 325, available: true })),
      totals: { subtotal, shipping, tax, total: subtotal + shipping + tax },
    });
  }),
  ...overrides,
});
/** Two prints at 325, delivered. */
const CLOUD_TOTALS = { subtotal: 650, shipping: 899, tax: 77, total: 1626 };
/** One book at 325, delivered. */
const BOOK_TOTALS = { subtotal: 325, shipping: 899, tax: 61, total: 1285 };

describe(PrintService.name, () => {
  let sut: PrintService;
  let mocks: ServiceMocks;
  let prints: AutoMocked<PrintRepository>;
  let workflow: { printableCapturesFor: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    ({ sut, mocks } = newTestService(PrintService));
    prints = automock(PrintRepository, { args: [{} as never] });
    workflow = { printableCapturesFor: vi.fn().mockResolvedValue([]) };
    Object.assign(sut, { printRepository: prints, workflow });
    vi.spyOn(sut, 'requireAccess').mockResolvedValue();
    vi.spyOn(sut, 'checkAccess').mockImplementation(({ ids }) => Promise.resolve(new Set(ids)));
    prints.getHiddenFromOthers.mockResolvedValue(new Set());
    prints.getOrderByKey.mockResolvedValue(undefined);
    prints.getPendingOrders.mockResolvedValue([]);
    prints.getUnreportedFailedOrders.mockResolvedValue([]);
    prints.getHiddenFromSession.mockResolvedValue(new Set());
    prints.getAssetFacts.mockResolvedValue([facts()]);
    let stored = orderRow();
    prints.createOrder.mockImplementation((order) => {
      stored = orderRow({ ...order, payment: 'pending', paymentId: null });
      return Promise.resolve({ order: stored, created: true });
    });
    prints.updateOrder.mockImplementation((_id, patch) => Promise.resolve({ ...stored, ...patch }));
    prints.setPayment.mockImplementation((_id, payment, paymentId) =>
      Promise.resolve({ ...stored, payment, paymentId: paymentId ?? null }),
    );
    mocks.config.getEnv.mockReturnValue(
      mockEnvData({
        environment: FrameleafEnvironment.Testing,
        frameleafCloud: { ...envData.frameleafCloud, url: 'https://account.frameleaf.app' },
      }),
    );
    mocks.systemMetadata.get.mockResolvedValue({
      status: 'linked',
      instanceId: 'inst-1',
      cloudUrl: 'https://account.frameleaf.app',
    } as never);
  });

  it('lists holidays by region for the calendar editor', async () => {
    const catalogue = await sut.getCatalogue(auth);
    expect(catalogue.holidays['Canada']['07-01']).toBe('Canada Day');
    expect(catalogue.holidays['No holidays']).toEqual({});
  });

  describe('quote', () => {
    it('prices a line with its print quality', async () => {
      const quote = await sut.quote(auth, { items: [line] });
      expect(quote.lines[0]).toMatchObject({
        unitPrice: 129,
        lineTotal: 258,
        quality: 'good',
        unprintableReason: null,
      });
      expect(quote.totals).toEqual({ subtotal: 258, shipping: 699, tax: 48, total: 1005 });
    });

    it('warns when a photo is too small for the size, and names the largest good size', async () => {
      prints.getAssetFacts.mockResolvedValue([facts({ width: 1200, height: 900 })]);
      const quote = await sut.quote(auth, { items: [{ ...line, sizeId: '20x30' }] });
      expect(quote.lines[0]).toMatchObject({ quality: 'low', largestGoodSizeId: '13x18' });
      expect(quote.lines[0].warning).toMatch(/Too small for 20 × 30 cm/);
    });

    it('leaves a video out of the totals with its reason', async () => {
      prints.getAssetFacts.mockResolvedValue([facts({ isVideo: true })]);
      const quote = await sut.quote(auth, { items: [line] });
      expect(quote.lines[0].quality).toBe('unprintable');
      expect(quote.totals.total).toBe(0);
    });

    it('never prints someone else’s Locked item, or a partner’s locked copy', async () => {
      prints.getAssetFacts.mockResolvedValue([facts({ locked: true, ownerId: PARTNER })]);
      await expect(sut.quote(auth, { items: [line] })).rejects.toBeInstanceOf(ForbiddenException);
      prints.getAssetFacts.mockResolvedValue([facts({ locked: true, partnerCopy: true })]);
      await expect(sut.quote(auth, { items: [line] })).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('prints my own Locked item', async () => {
      prints.getAssetFacts.mockResolvedValue([facts({ locked: true })]);
      await expect(sut.quote(auth, { items: [line] })).resolves.toBeDefined();
    });

    it('refuses photos hidden from this session', async () => {
      prints.getHiddenFromSession.mockResolvedValue(new Set([PHOTO]));
      await expect(sut.quote(auth, { items: [line] })).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('linked to Frameleaf Cloud', () => {
    const order = {
      items: [line],
      speedId: 'standard' as const,
      address,
      consentAccepted: true,
      paymentToken: null,
      expectedTotal: CLOUD_TOTALS.total,
      idempotencyKey: KEY,
    };
    const created = {
      cloudOrderId: '11111111-1111-4111-8111-111111111111',
      checkoutUrl: 'https://account.frameleaf.app/store?printCheckout=1',
      checkoutMode: 'cloud_store',
      totals: CLOUD_TOTALS,
      uploadSlots: [],
    };
    const refusal = (status: number, message: string, reason?: string) =>
      new FrameleafCloudError(MlAdmissionRefusal.CloudUnavailable, status, message, {
        code: 'invalid_request',
        message,
        retryable: false,
        refusal: null,
        detail: null,
        data: reason ? { reason } : null,
        requestId: null,
      });

    it('offers only what Cloud sells and this server can make', async () => {
      Object.assign(sut, { printCloud: linkedCloud({}) });
      const catalogue = await sut.getCatalogue(auth, 'CA');
      expect(catalogue.sample).toBe(false);
      expect(catalogue.products.map(({ id, sizes }) => [id, sizes.map((size) => size.id)])).toEqual([
        ['prints', ['13x18']],
      ]);
      expect(catalogue.bookSizes.map(({ id, covers, softPrice }) => [id, covers, softPrice])).toEqual([
        ['28x21', ['hard'], 6100],
        ['20x20', ['soft', 'hard'], 3100],
      ]);
      expect(catalogue.calendarSizes.map(({ id }) => id)).toEqual(['wall-a4']);
      expect(catalogue.shippingSpeeds.map(({ id }) => id)).toEqual(['standard']);
      expect(catalogue.countries).toEqual(['Canada']);
      expect(catalogue.addressSearch).toBe(true);
    });

    it('takes the smallest size when none is named, in whatever order Cloud lists them', async () => {
      const [prints] = stock.products;
      const sizes = [
        { id: '20x25', long: 25, short: 20, price: 900 },
        { id: '10x15', long: 15, short: 10, price: 100 },
      ];
      const catalogue = vi.fn().mockResolvedValue({ ...stock, products: [{ ...prints, sizes }] });
      Object.assign(sut, { printCloud: linkedCloud({ catalogue }) });
      const quote = await sut.quote(auth, { items: [{ ...line, sizeId: undefined }], country: 'CA' });
      expect(quote.lines[0]).toMatchObject({ sizeId: '10x15', largestGoodSizeId: '20x25' });
    });

    it('says a photo can’t be had, not that it is too small, where Cloud sells no photo sizes', async () => {
      const deliver = linkedCloud({}).quote;
      const printCloud = linkedCloud({
        catalogue: vi.fn().mockResolvedValue({ ...stock, products: [] }),
        quote: vi.fn(async (body: CloudPrintQuoteRequest) => {
          const quote = await deliver(body);
          return { ...quote, lines: quote.lines.map((priced) => ({ ...priced, available: false })) };
        }),
      });
      Object.assign(sut, { printCloud });
      const quote = await sut.quote(auth, { items: [line], country: 'CA' });
      expect(quote.lines[0]).toMatchObject({ available: false, unprintableReason: null });
    });

    it('looks up addresses through Cloud only', async () => {
      const search = { input: '151 N State', countryCode: 'US', sessionToken: '0123456789abcdef' };
      await expect(sut.searchAddresses(auth, search)).rejects.toMatchObject({ response: { code: 'unreachable' } });
      const found = { suggestions: [{ id: 'a1', title: '151 N State St', detail: 'Chicago, IL' }] };
      Object.assign(sut, { printCloud: linkedCloud({ searchAddresses: vi.fn().mockResolvedValue(found) }) });
      await expect(sut.searchAddresses(auth, search)).resolves.toEqual(found);
    });

    it('never falls back to sample products or prices when Cloud does not answer', async () => {
      Object.assign(sut, { printCloud: linkedCloud({ catalogue: vi.fn().mockRejectedValue(new Error('down')) }) });
      await expect(sut.getCatalogue(auth, 'CA')).rejects.toMatchObject({ response: { code: 'unreachable' } });
      await expect(sut.quote(auth, { items: [line] })).rejects.toMatchObject({ response: { code: 'unreachable' } });
    });

    it('charges at checkout what it quoted', async () => {
      const printCloud = linkedCloud({ createOrder: vi.fn().mockResolvedValue(created) });
      Object.assign(sut, { printCloud });
      const quote = await sut.quote(auth, { items: [line], country: 'CA', speedId: 'standard' });
      expect(quote.totals).toEqual(CLOUD_TOTALS);
      expect(quote.lines[0]).toMatchObject({ unitPrice: 325, lineTotal: 650, available: true });
      const placed = await sut.createOrder(auth, { ...order, expectedTotal: quote.totals.total });
      expect(placed.totals).toEqual(quote.totals);
      expect([placed.arrivesFrom, placed.arrivesTo]).toEqual(['2027-01-08', '2027-01-13']);
    });

    it('tells Cloud how many pages a book has, in the quote and in the order', async () => {
      prints.getProject.mockResolvedValue({
        id: 'book-1',
        ownerId: ME,
        kind: 'book',
        title: 'Summer',
        source: { kind: 'photos', id: null, name: 'Summer' },
        productId: '20x20',
        pages: { sizeId: '20x20', cover: 'hard', pages: 40, coverId: PHOTO, title: 'Summer', spreads: [] },
        trashedAt: null,
      } as never);
      const printCloud = linkedCloud({ createOrder: vi.fn().mockResolvedValue({ ...created, totals: BOOK_TOTALS }) });
      Object.assign(sut, { printCloud });
      const items = [{ projectId: 'book-1', productId: 'book', quantity: 1 }] as never;
      await sut.quote(auth, { items });
      await sut.createOrder(auth, { ...order, items, expectedTotal: BOOK_TOTALS.total });
      const book = { productId: 'book', sizeId: '20x20', optionId: 'hard', quantity: 1, pages: 40 };
      expect(printCloud.quote.mock.calls[0][0].items).toEqual([book]);
      expect(printCloud.createOrder.mock.calls[0][1].items).toEqual([expect.objectContaining(book)]);
    });

    it('prices for pickup what can only be picked up', async () => {
      const deliver = linkedCloud({}).quote;
      const printCloud = linkedCloud({
        quote: vi.fn(async (body: CloudPrintQuoteRequest) => {
          const quote = await deliver(body);
          const available = body.fulfillmentMode === 'pickup';
          return { ...quote, lines: quote.lines.map((priced) => ({ ...priced, available })) };
        }),
      });
      Object.assign(sut, { printCloud });
      await expect(sut.quote(auth, { items: [line], country: 'US' })).resolves.toMatchObject({
        fulfillmentMode: 'pickup',
        totals: { shipping: 0 },
      });
      // Asked for delivery, or where there is no pickup, it says the line can't be had.
      for (const asked of [
        { country: 'US', fulfillmentMode: 'delivery' as const },
        { country: 'US', speedId: 'express' as const },
        { country: 'CA' },
      ]) {
        const quote = await sut.quote(auth, { items: [line], ...asked });
        expect(quote).toMatchObject({ fulfillmentMode: 'delivery', lines: [{ available: false }] });
      }
      // Nor does a pickup price that can't be had take the delivery answer away.
      const answer = printCloud.quote.getMockImplementation()!;
      printCloud.quote.mockImplementation((body) =>
        body.fulfillmentMode === 'pickup' ? Promise.reject(new Error('down')) : answer(body),
      );
      await expect(sut.quote(auth, { items: [line], country: 'US' })).resolves.toMatchObject({
        fulfillmentMode: 'delivery',
        lines: [{ available: false }],
      });
    });

    it.each([
      [refusal(422, 'Add a state or province.'), 'undeliverable', 'Add a state or province.'],
      [refusal(409, 'No delivery there.', 'undeliverable'), 'undeliverable', 'No delivery there.'],
      [refusal(409, 'Not sold there.', 'unavailable'), 'unavailable', 'Not sold there.'],
    ])('passes on why Cloud refused: %s', async (error, code, message) => {
      Object.assign(sut, { printCloud: linkedCloud({ createOrder: vi.fn().mockRejectedValue(error) }) });
      await expect(sut.createOrder(auth, order)).rejects.toMatchObject({ status: 409, response: { code, message } });
      expect(prints.setPayment).toHaveBeenCalledWith(ORDER, 'failed');
    });

    it('asks again when Cloud’s checkout costs more than the quote', async () => {
      const createOrder = vi.fn().mockResolvedValue({ ...created, totals: { ...CLOUD_TOTALS, total: 9999 } });
      Object.assign(sut, { printCloud: linkedCloud({ createOrder }) });
      await expect(sut.createOrder(auth, order)).rejects.toMatchObject({ response: { code: 'price_changed' } });
      expect(prints.setPayment).toHaveBeenCalledWith(ORDER, 'failed');
    });
  });

  describe('createOrder', () => {
    const dto = {
      items: [line],
      speedId: 'standard' as const,
      address,
      consentAccepted: true,
      paymentToken: 'sandbox-paid',
      expectedTotal: 1005,
      idempotencyKey: KEY,
    };

    it('needs Frameleaf Cloud', async () => {
      mocks.systemMetadata.get.mockResolvedValue(null);
      await expect(sut.createOrder(auth, dto)).rejects.toBeInstanceOf(ConflictException);
      expect(prints.createOrder).not.toHaveBeenCalled();
    });

    it('pays, records the order and queues its files', async () => {
      const order = await sut.createOrder(auth, dto);
      expect(order).toMatchObject({ status: 'ordered', fulfilment: 'preparing', totals: { total: 1005 } });
      expect(prints.createOrder.mock.calls[0][0]).toMatchObject({ idempotencyKey: KEY });
      expect(prints.setPayment).toHaveBeenCalledWith(ORDER, 'paid', expect.stringMatching(/^sandbox-/));
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.PrintOrderRender, data: { id: ORDER } });
    });

    it('charges nothing for a PO box', async () => {
      await expect(
        sut.createOrder(auth, { ...dto, address: { ...address, line1: 'PO Box 12' } }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(prints.createOrder).not.toHaveBeenCalled();
    });

    it('waits for an edit that is still being made instead of printing the version before it', async () => {
      const pending = { status: 409, response: { code: 'edit_pending' } };
      prints.getAssetFacts.mockResolvedValue([facts({ revisionId: 'before', editPending: true })]);
      await expect(sut.createOrder(auth, dto)).rejects.toMatchObject(pending);
      // finished between pricing the photo and placing the order
      prints.getAssetFacts.mockResolvedValue([facts({ revisionId: 'after' })]);
      prints.getAssetFacts.mockResolvedValueOnce([facts({ revisionId: 'before' })]);
      await expect(sut.createOrder(auth, dto)).rejects.toMatchObject(pending);
      expect(prints.createOrder).not.toHaveBeenCalled();
    });

    it('leaves the order unpaid and unmade for a declined card, no card, or no connection', async () => {
      await expect(sut.createOrder(auth, { ...dto, paymentToken: 'sandbox-declined' })).rejects.toMatchObject({
        status: 402,
      });
      await expect(sut.createOrder(auth, { ...dto, paymentToken: null })).rejects.toMatchObject({ status: 402 });
      expect(prints.setPayment).toHaveBeenCalledWith(ORDER, 'declined');
      await expect(sut.createOrder(auth, { ...dto, paymentToken: 'sandbox-unreachable' })).rejects.toBeInstanceOf(
        HttpException,
      );
      expect(prints.setPayment).toHaveBeenLastCalledWith(ORDER, 'failed');
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('queues the files once when concurrent repeats both pay', async () => {
      prints.setPayment.mockResolvedValueOnce(undefined); // another request recorded the charge first
      prints.getOrder.mockResolvedValue(orderRow());
      const order = await sut.createOrder(auth, dto);
      expect(order.id).toBe(ORDER);
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('settles an order left pending by a crash mid-charge', async () => {
      prints.getPendingOrders.mockResolvedValue([orderRow({ payment: 'pending', paymentId: null })]);
      vi.spyOn(sut.cloudCheckout, 'lookup').mockResolvedValueOnce({ outcome: 'paid', paymentId: 'sandbox-x' });
      await sut.settlePendingOrders();
      expect(prints.setPayment).toHaveBeenCalledWith(ORDER, 'paid', 'sandbox-x');
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.PrintOrderRender, data: { id: ORDER } });
      vi.spyOn(sut.cloudCheckout, 'lookup').mockResolvedValueOnce({ outcome: 'none' });
      await sut.settlePendingOrders();
      expect(prints.setPayment).toHaveBeenLastCalledWith(ORDER, 'failed');
    });

    it('returns the same order for a repeated idempotency key, without charging again', async () => {
      prints.createOrder.mockResolvedValue({ order: orderRow(), created: false });
      const charge = vi.spyOn(sut.cloudCheckout, 'charge');
      const order = await sut.createOrder(auth, dto);
      expect(order.id).toBe(ORDER);
      expect(charge).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('leaves a charge nobody answered pending, so it is settled later and never called unpaid', async () => {
      vi.spyOn(sut.cloudCheckout, 'charge').mockRejectedValueOnce(new Error('timeout'));
      await expect(sut.createOrder(auth, dto)).rejects.toMatchObject({
        status: 503,
        response: { code: 'unconfirmed' },
      });
      expect(prints.setPayment).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('never charges a repeated key whose order differs from the one recorded', async () => {
      prints.createOrder.mockImplementation((order) =>
        Promise.resolve({
          order: orderRow({ ...order, totals: { ...order.totals, total: 1 }, payment: 'declined', paymentId: null }),
          created: false,
        }),
      );
      const charge = vi.spyOn(sut.cloudCheckout, 'charge');
      await expect(sut.createOrder(auth, dto)).rejects.toMatchObject({
        status: 409,
        response: { code: 'idempotency' },
      });

      // still being charged by another request: the buyer keeps the key and asks again
      prints.createOrder.mockImplementation((order) =>
        Promise.resolve({ order: orderRow({ ...order, speedId: 'x', payment: 'pending' }), created: false }),
      );
      await expect(sut.createOrder(auth, dto)).rejects.toMatchObject({ response: { code: 'unconfirmed' } });
      expect(charge).not.toHaveBeenCalled();
    });

    it('retries the same charge for a repeat of an unpaid attempt', async () => {
      prints.createOrder.mockImplementation((order) =>
        Promise.resolve({ order: orderRow({ ...order, payment: 'declined', paymentId: null }), created: false }),
      );
      const charge = vi.spyOn(sut.cloudCheckout, 'charge');
      await sut.createOrder(auth, dto);
      expect(prints.setPayment).toHaveBeenNthCalledWith(1, ORDER, 'pending');
      expect(charge).toHaveBeenCalledWith(expect.objectContaining({ reference: ORDER }));
      expect(mocks.job.queue).toHaveBeenCalledOnce();
    });

    it('charges nothing when the order costs something else than the buyer was shown', async () => {
      await expect(sut.createOrder(auth, { ...dto, expectedTotal: 1004 })).rejects.toMatchObject({
        status: 409,
        response: { code: 'price_changed' },
      });
      expect(prints.createOrder).not.toHaveBeenCalled();
    });

    it('answers a retry of an unanswered charge that went through with its order, whatever changed since', async () => {
      prints.getOrderByKey.mockResolvedValue(orderRow({ payment: 'pending', paymentId: null }));
      prints.getAssetFacts.mockResolvedValue([facts({ trashed: true })]);
      const charge = vi.spyOn(sut.cloudCheckout, 'charge');
      const lookup = vi.spyOn(sut.cloudCheckout, 'lookup');

      lookup.mockResolvedValueOnce({ outcome: 'paid', paymentId: 'sandbox-x' });
      await expect(sut.createOrder(auth, { ...dto, expectedTotal: 1 })).resolves.toMatchObject({ id: ORDER });
      expect(prints.setPayment).toHaveBeenCalledWith(ORDER, 'paid', 'sandbox-x');

      // checkout can't say yet: nobody is sent to pay again
      lookup.mockRejectedValueOnce(new Error('timeout'));
      await expect(sut.createOrder(auth, dto)).rejects.toMatchObject({ response: { code: 'unconfirmed' } });
      expect(charge).not.toHaveBeenCalled();
    });

    it('never answers another buyer’s key with its order', async () => {
      prints.getOrderByKey.mockResolvedValue(
        orderRow({ shootId: PHOTO, client: { name: 'C', email: 'c@example.com', recipientId: 'r' } }),
      );
      await expect(sut.createOrder(auth, dto)).rejects.toMatchObject({ response: { code: 'idempotency' } });
    });

    it('refuses a product the lab can’t make for the address', async () => {
      await expect(
        sut.createOrder(auth, {
          ...dto,
          items: [{ ...line, productId: 'metal', sizeId: '20x30', optionId: 'gloss' }],
          address: { ...address, country: 'New Zealand' },
        }),
      ).rejects.toMatchObject({ response: { code: 'unavailable' } });
    });
  });

  describe('syncOrder', () => {
    it('moves a submitted order on and tells its owner', async () => {
      const submitted = orderRow({
        fulfilment: 'submitted',
        cloudOrderId: 'sandbox-abc',
        submittedAt: new Date('2026-12-10T15:00:00Z'),
      });
      prints.updateOrder.mockImplementation((_id, patch) => Promise.resolve({ ...submitted, ...patch }));
      mocks.user.get.mockResolvedValue({ id: ME, metadata: [] } as never);
      mocks.notification.create.mockResolvedValue({ id: 'n' } as never);
      const updated = await sut.syncOrder(submitted, new Date('2026-12-14T15:00:00Z'));
      expect(updated.status).toBe('shipped');
      expect(updated.tracking?.number).toMatch(/^FL /);
      expect(mocks.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Your order is on its way' }),
      );
    });

    it('tells the owner once when two requests see the same change', async () => {
      const submitted = orderRow({
        fulfilment: 'submitted',
        cloudOrderId: 'sandbox-abc',
        submittedAt: new Date('2026-12-10T15:00:00Z'),
      });
      prints.updateOrder.mockResolvedValue(undefined);
      prints.getOrder.mockResolvedValue({ ...submitted, status: 'shipped' });
      const updated = await sut.syncOrder(submitted, new Date('2026-12-14T15:00:00Z'));
      expect(updated.status).toBe('shipped');
      expect(prints.updateOrder).toHaveBeenCalledWith(ORDER, expect.anything(), 'ordered');
      expect(mocks.notification.create).not.toHaveBeenCalled();
    });

    it('leaves orders still being prepared alone', async () => {
      const preparing = orderRow();
      expect(await sut.syncOrder(preparing)).toBe(preparing);
      expect(prints.updateOrder).not.toHaveBeenCalled();
    });
  });

  describe('handleOrderRender', () => {
    it('skips an order that is no longer being prepared', async () => {
      prints.getOrder.mockResolvedValue(orderRow({ fulfilment: 'submitted' }));
      await expect(sut.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Skipped);
      prints.getOrder.mockResolvedValue(orderRow({ payment: 'pending' }));
      await expect(sut.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Skipped);
    });

    it('fails an order whose photo became a partner’s Locked copy or was trashed after ordering', async () => {
      const items = [
        { ...line, revisionId: null, projectId: null, crop: null, title: 'Print', detail: '', unitPrice: 129 },
      ];
      prints.getOrder.mockResolvedValue(orderRow({ items }));
      prints.updateOrder.mockResolvedValue(undefined);
      mocks.user.get.mockResolvedValue({ id: ME, metadata: [] } as never);
      mocks.notification.create.mockResolvedValue({ id: 'n' } as never);
      for (const changed of [facts({ locked: true, partnerCopy: true }), facts({ trashed: true })]) {
        prints.getAssetFacts.mockResolvedValue([changed]);
        await expect(sut.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Failed);
        expect(prints.updateOrder).toHaveBeenLastCalledWith(
          ORDER,
          expect.objectContaining({
            fulfilment: 'failed',
            failure: expect.stringMatching(/locked, hidden, unshared or moved to the trash/),
          }),
          undefined,
          true,
        );
      }
      expect(prints.getPrintSource).not.toHaveBeenCalled();
    });

    it('fails an order whose photo was unshared, hidden by its owner’s rules, or unpublished from the gallery', async () => {
      const items = [
        { ...line, revisionId: null, projectId: null, crop: null, title: 'Print', detail: '', unitPrice: 129 },
      ];
      prints.updateOrder.mockResolvedValue(undefined);
      mocks.user.get.mockResolvedValue({ id: ME, metadata: [] } as never);
      mocks.notification.create.mockResolvedValue({ id: 'n' } as never);
      const failed = () =>
        expect(prints.updateOrder).toHaveBeenLastCalledWith(
          ORDER,
          expect.objectContaining({ fulfilment: 'failed' }),
          undefined,
          true,
        );

      prints.getOrder.mockResolvedValue(orderRow({ items }));
      vi.mocked(sut.checkAccess).mockResolvedValueOnce(new Set());
      await expect(sut.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Failed);
      failed();

      prints.getHiddenFromOthers.mockResolvedValueOnce(new Set([PHOTO]));
      await expect(sut.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Failed);
      failed();

      const CAPTURE = '5b1c0d2e-0000-4000-8000-0000000000d1';
      prints.getOrder.mockResolvedValue(
        orderRow({
          shootId: '5b1c0d2e-0000-4000-8000-0000000000e1',
          client: { name: 'C', email: 'c@example.com', recipientId: 'r' },
          items: [{ ...items[0], captureId: CAPTURE }],
        }),
      );
      workflow.printableCapturesFor.mockResolvedValueOnce([]);
      await expect(sut.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Failed);
      failed();
      expect(workflow.printableCapturesFor).toHaveBeenCalledWith('5b1c0d2e-0000-4000-8000-0000000000e1', 'r');
      expect(prints.getPrintSource).not.toHaveBeenCalled();
    });

    it('marks the order failed and tells its owner when a file can’t be made', async () => {
      prints.getOrder.mockResolvedValue(
        orderRow({
          items: [
            { ...line, revisionId: null, projectId: null, crop: null, title: 'Print', detail: '', unitPrice: 129 },
          ],
        }),
      );
      prints.getPrintSource.mockResolvedValue(undefined);
      prints.updateOrder.mockResolvedValue(undefined);
      mocks.user.get.mockResolvedValue({ id: ME, metadata: [] } as never);
      mocks.notification.create.mockResolvedValue({ id: 'n' } as never);
      await expect(sut.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Failed);
      expect(prints.updateOrder).toHaveBeenLastCalledWith(
        ORDER,
        expect.objectContaining({ fulfilment: 'failed' }),
        undefined,
        true,
      );

      // nor is it printed from the small picture a camera keeps inside a RAW file
      prints.getPrintSource.mockResolvedValue({ path: '/library/does-not-exist.dng', revisionId: null });
      mocks.media.renderRaw.mockResolvedValue({ rung: 'preview', buffer: Buffer.alloc(0) });
      await expect(sut.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Failed);
      expect(prints.updateOrder).toHaveBeenLastCalledWith(
        ORDER,
        expect.objectContaining({ fulfilment: 'failed', failure: expect.stringContaining('RAW') }),
        undefined,
        true,
      );
    });

    it('cleans up files without re-reporting or re-notifying when a failed order was already stopped', async () => {
      prints.getOrder.mockResolvedValue(
        orderRow({
          cloudOrderId: 'cl-order-1',
          items: [
            { ...line, revisionId: null, projectId: null, crop: null, title: 'Print', detail: '', unitPrice: 129 },
          ],
        }),
      );
      prints.getPrintSource.mockResolvedValue(undefined);
      prints.updateOrder.mockResolvedValue(undefined);
      const removeFiles = vi.spyOn(
        sut as unknown as { removeOrderFiles: (order: unknown) => Promise<void> },
        'removeOrderFiles',
      );
      const reportSpy = vi.spyOn(
        sut as unknown as { reportCannotSupply: (order: unknown) => Promise<boolean> },
        'reportCannotSupply',
      );

      await expect(sut.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Failed);

      expect(prints.updateOrder).toHaveBeenLastCalledWith(
        ORDER,
        expect.objectContaining({ fulfilment: 'failed' }),
        undefined,
        true,
      );
      expect(removeFiles).toHaveBeenCalledTimes(1);
      expect(reportSpy).not.toHaveBeenCalled();
      expect(mocks.notification.create).not.toHaveBeenCalled();
    });
  });

  it('makes a print from the ordered edit, at exact inches for store pickup', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'print-order-'));
    try {
      const edit = join(folder, 'edit.jpg');
      const input = { width: 3000, height: 2000, channels: 3 as const, background: { r: 200, g: 60, b: 50 } };
      await sharp({ create: input })
        .withExif({ IFD3: { GPSLatitudeRef: 'N' } })
        .jpeg()
        .toFile(edit);
      vi.spyOn(sut as never as { orderFolder: () => string }, 'orderFolder').mockReturnValue(folder);
      const submit = vi.spyOn(sut.lab, 'submit').mockResolvedValue({ labOrderId: 'lab' } as never);
      prints.getPrintSource.mockResolvedValue({ path: edit, revisionId: 'edit' });
      const item = { ...line, revisionId: 'edit', projectId: null, crop: null, title: '', detail: '', unitPrice: 1 };
      const made = async (speedId: string, sizeId: string) => {
        prints.getOrder.mockResolvedValue(orderRow({ speedId, items: [{ ...item, sizeId }] }));
        await sut.handleOrderRender({ id: ORDER });
        const { path } = submit.mock.lastCall![0].files[0];
        const { width, height, exif } = await sharp(await readFile(path)).metadata();
        await rm(path);
        return { width, height, exif };
      };
      expect(await made('pickup_1hr', '10x15')).toEqual({ width: 1800, height: 1200, exif: undefined });
      expect(await made('pickup_1hr', '13x18')).toEqual({ width: 2100, height: 1500, exif: undefined });
      expect(await made('pickup_1hr', '20x25')).toEqual({ width: 3000, height: 2400, exif: undefined });
      expect(await made('standard', '13x18')).toEqual({ width: 2126, height: 1535, exif: undefined });
      expect(prints.getPrintSource).toHaveBeenCalledWith(PHOTO, 'edit', false);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('tries an order again when something other than the order itself went wrong, for a few days', async () => {
    prints.getOrder.mockResolvedValue(orderRow({ createdAt: new Date() }));
    vi.spyOn(sut.lab, 'submit').mockRejectedValue(new Error('The lab did not answer'));
    mocks.user.get.mockResolvedValue(undefined);
    await expect(sut.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Failed);
    expect(prints.updateOrder).not.toHaveBeenCalled();

    prints.getOrder.mockResolvedValue(orderRow({ createdAt: new Date(Date.now() - 4 * 86_400_000) }));
    await expect(sut.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Failed);
    expect(prints.updateOrder).toHaveBeenCalledWith(
      ORDER,
      expect.objectContaining({ fulfilment: 'failed' }),
      undefined,
      true,
    );
  });

  it('re-queues orders interrupted while being prepared', async () => {
    prints.getPreparingOrderIds.mockResolvedValue([ORDER]);
    await sut.onBootstrap();
    expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.PrintOrderRender, data: { id: ORDER } }]);
  });

  describe('projects', () => {
    it('designs a book from chosen photos and refuses a stale save', async () => {
      vi.spyOn(sut, 'checkAccess').mockResolvedValue(new Set([PHOTO]));
      prints.getLayoutCandidates.mockResolvedValue([
        {
          id: PHOTO,
          date: '2026-06-01T12:00:00.000Z',
          score: null,
          width: 4000,
          height: 3000,
          isVideo: false,
          stackId: null,
          checksum: 'a',
          title: 'A',
        },
      ]);
      prints.createProject.mockImplementation((project) =>
        Promise.resolve({
          ...project,
          id: ORDER,
          revision: 1,
          trashedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      );
      const project = await sut.createProject(auth, { kind: 'book', assetIds: [PHOTO], sizeId: '20x20' });
      expect(project.book).toMatchObject({ coverId: PHOTO, pages: 24 });
      expect(project.price).toBeGreaterThan(0);

      prints.getProject.mockResolvedValue({
        ...prints.createProject.mock.calls[0][0],
        id: ORDER,
        revision: 2,
        trashedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as never);
      prints.updateProject.mockResolvedValue(undefined);
      await expect(
        sut.updateProject(auth, ORDER, { revision: 1, title: 'Summer', book: project.book! }),
      ).rejects.toMatchObject({ response: { code: 'revision' } });
    });
  });

  describe('a draft with Locked photos (FL-2513)', () => {
    const LOCKED = '5b1c0d2e-0000-4000-8000-0000000000a2';
    const unlocked = { ...auth, session: { id: 'session', hasElevatedPermission: true } as AuthSession };
    const spread = (id: string, photoIds: string[], caption: string) => ({ id, layout: 'one-one', photoIds, caption });
    const book = {
      sizeId: '28x21',
      cover: 'hard',
      pages: 24,
      coverId: LOCKED,
      title: 'Our secret trip',
      spreads: [spread('s1', [PHOTO, LOCKED], 'By the lake'), spread('s2', [PHOTO], 'At home')],
    };
    const stored = (overrides: object = {}) =>
      ({
        id: ORDER,
        ownerId: ME,
        kind: 'book',
        productId: '28x21',
        title: 'Our secret trip',
        source: { kind: 'album', id: KEY, name: 'Our secret trip', left: 7 },
        pages: book,
        revision: 3,
        trashedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...overrides,
      }) as never;
    const save = { revision: 3, title: 'Our secret trip', book: { ...book, coverId: null, spreads: [] } } as never;

    beforeEach(() => {
      prints.getProject.mockResolvedValue(stored());
      prints.getProjects.mockResolvedValue([stored()]);
      prints.isAlbumLocked.mockResolvedValue(false);
      prints.updateProject.mockResolvedValue(stored({ revision: 4 }));
      prints.getAssetFacts.mockImplementation((ids) =>
        Promise.resolve(
          [facts(), facts({ id: LOCKED, locked: true, width: 300, height: 200, title: 'IMG_secret' })].filter(
            ({ id }) => ids.includes(id),
          ),
        ),
      );
      prints.getHiddenFromSession.mockImplementation((ids, options) =>
        Promise.resolve(new Set(ids.filter((id) => id === LOCKED && options.revealLockedOwnerId !== ME))),
      );
    });

    it('is shown without them until the PIN is entered, and says nothing of them', async () => {
      const [listed] = (await sut.getProjects(auth, {} as never)).projects;
      for (const shown of [listed, await sut.getProject(auth, ORDER)]) {
        expect(JSON.stringify(shown)).not.toMatch(new RegExp(`${LOCKED}|IMG_secret|By the lake`));
        expect(shown).toMatchObject({ title: 'Our secret trip', left: 0, warnings: [{ id: 'few' }], revision: 0 });
        expect(shown.book).toMatchObject({ coverId: null, spreads: [{ photoIds: [PHOTO] }, { caption: 'At home' }] });
      }
      await expect(sut.getProject(unlocked, ORDER)).resolves.toMatchObject({ book, revision: 3, left: 7 });
    });

    it('does not name the Locked album or the memory it was made from', async () => {
      prints.isAlbumLocked.mockResolvedValue(true);
      expect(JSON.stringify(await sut.getProject(auth, ORDER))).not.toContain('secret');
      prints.isAlbumLocked.mockResolvedValue(false);
      prints.getProject.mockResolvedValue(stored({ source: { kind: 'memory', id: KEY, name: 'Our secret trip' } }));
      expect(JSON.stringify(await sut.getProject(auth, ORDER))).not.toContain('secret');
    });

    it('is not saved without the PIN, which would take them out of the book', async () => {
      await expect(sut.updateProject(auth, ORDER, save)).rejects.toMatchObject({ status: 401 });
      expect(prints.updateProject).not.toHaveBeenCalled();
      await sut.updateProject(unlocked, ORDER, save);
      expect(prints.updateProject).toHaveBeenCalled();
    });

    it('still opens and saves when the hidden photo is somebody else’s, and names no file of theirs', async () => {
      prints.getAssetFacts.mockResolvedValue([
        facts(),
        facts({ id: LOCKED, ownerId: PARTNER, locked: true, width: 300, height: 200, title: 'IMG_secret' }),
      ]);
      const shown = await sut.getProject(auth, ORDER);
      expect(shown).toMatchObject({ book, revision: 3, warnings: [{ id: 'few' }] });
      await sut.updateProject(auth, ORDER, save);
      expect(prints.updateProject).toHaveBeenCalled();
    });

    it('refuses adding a partner’s Locked photo to a book or calendar, even after the PIN, while allowing own Locked photos (FL-2517)', async () => {
      const PARTNER_LOCKED = '5b1c0d2e-0000-4000-8000-0000000000a3';
      const OWN_LOCKED = '5b1c0d2e-0000-4000-8000-0000000000a4';
      const openBook = {
        sizeId: '28x21',
        cover: 'hard',
        pages: 24,
        coverId: PHOTO,
        title: 'Summer',
        spreads: [spread('s1', [PHOTO], 'Day one')],
      };
      const openCalendar = {
        year: 2027,
        start: 0,
        region: 'No holidays',
        weekStart: 0,
        sizeId: 'wall-a4',
        months: Array.from({ length: 12 }, (_, month) => ({ month, year: 2027, photoId: PHOTO })),
      };
      prints.getAssetFacts.mockImplementation((ids) =>
        Promise.resolve(
          [
            facts(),
            facts({ id: PARTNER_LOCKED, locked: true, partnerCopy: true }),
            facts({ id: OWN_LOCKED, locked: true, partnerCopy: false }),
          ].filter(({ id }) => ids.includes(id)),
        ),
      );
      prints.getHiddenFromSession.mockResolvedValue(new Set());

      // Book: refuses partner's Locked photo even when unlocked (elevated)
      prints.getProject.mockResolvedValue(stored({ kind: 'book', pages: openBook }));
      await expect(
        sut.updateProject(unlocked, ORDER, {
          revision: 3,
          title: 'Summer',
          book: { ...openBook, coverId: PARTNER_LOCKED },
        } as never),
      ).rejects.toThrow(ForbiddenException);
      expect(prints.updateProject).not.toHaveBeenCalled();

      // Calendar: refuses partner's Locked photo even when unlocked (elevated)
      prints.getProject.mockResolvedValue(stored({ kind: 'calendar', productId: 'wall-a4', pages: openCalendar }));
      await expect(
        sut.updateProject(unlocked, ORDER, {
          revision: 3,
          title: '2027',
          calendar: {
            ...openCalendar,
            months: openCalendar.months.map((entry, idx) =>
              idx === 0 ? { ...entry, photoId: PARTNER_LOCKED } : entry,
            ),
          },
        } as never),
      ).rejects.toThrow(ForbiddenException);
      expect(prints.updateProject).not.toHaveBeenCalled();

      // Book: allows the owner's own Locked photo after the PIN
      prints.getProject.mockResolvedValue(stored({ kind: 'book', pages: openBook }));
      prints.updateProject.mockResolvedValue(
        stored({ kind: 'book', revision: 4, pages: { ...openBook, coverId: OWN_LOCKED } }),
      );
      await sut.updateProject(unlocked, ORDER, {
        revision: 3,
        title: 'Summer',
        book: { ...openBook, coverId: OWN_LOCKED },
      } as never);
      expect(prints.updateProject).toHaveBeenCalledTimes(1);
    });

    it.each([false, true])(
      'keeps no preview; made from an encrypted file (%s) it is made in memory',
      async (sealed) => {
        const root = await mkdtemp(join(tmpdir(), 'print-preview-'));
        vi.stubEnv('FRAMELEAF_LOCKED_TMP', root);
        vi.stubEnv('FRAMELEAF_LOCKED_TMP_ALLOW_DISK', 'true');
        vi.mocked(isLockedPath).mockResolvedValueOnce(false).mockResolvedValueOnce(sealed);
        vi.spyOn(sut as any, 'picture').mockReturnValue((use: (file: string) => unknown) =>
          use(join(root, 'photo.jpg')),
        );
        await sharp({ create: { width: 90, height: 60, channels: 3, background: 'red' } }).toFile(
          join(root, 'photo.jpg'),
        );
        prints.getPrintSource.mockImplementation((id) => Promise.resolve({ path: `/photos/${id}`, revisionId: null }));
        try {
          const file = await sut.renderProject(unlocked, ORDER);
          expect(makeWorkDir).toHaveBeenLastCalledWith('print-preview', sealed);
          expect(file.path.startsWith(root)).toBe(sealed);
          await expect(access(file.path)).resolves.toBeUndefined();
          await file.release!();
          await expect(access(dirname(file.path))).rejects.toThrow();
        } finally {
          vi.unstubAllEnvs();
          vi.mocked(isLockedPath).mockReset();
          await rm(root, { recursive: true, force: true });
        }
      },
    );

    describe('orders', () => {
      const photo = { ...line, revisionId: null, projectId: null, crop: null, detail: 'Paper: Lustre', unitPrice: 129 };
      const made = { ...photo, assetId: null, projectId: KEY, productId: 'book', sizeId: '28x21', optionId: 'hard' };
      const order = () =>
        orderRow({
          status: 'shipped',
          items: [
            { ...photo, title: 'Print, 13 × 18 cm' },
            { ...photo, assetId: LOCKED, title: 'Print, 13 × 18 cm' },
            { ...made, title: 'Photo book: Our secret trip', document: book },
          ],
          totals: { subtotal: 100, shipping: 20, tax: 5, total: 125 },
          events: { _checkoutUrl: 'https://account.frameleaf.app/checkout/1' },
          tracking: { number: 'TRACK1', note: '' },
        });

      beforeEach(() => {
        prints.getOrders.mockResolvedValue([order()]);
        prints.getOrder.mockResolvedValue(order());
        prints.updateOrder.mockResolvedValue(order());
        vi.spyOn(sut, 'syncOrder').mockImplementation((row) => Promise.resolve(row));
        vi.spyOn(sut, 'syncOrderSometimes').mockImplementation((row) => Promise.resolve(row));
      });

      it('can be followed without the PIN, and say nothing of the Locked photos in them', async () => {
        const [listed] = (await sut.getOrders(auth)).orders;
        const reported = await sut.reportProblem(auth, ORDER, { text: 'Bent' } as never);
        for (const shown of [listed, await sut.getOrder(auth, ORDER), reported]) {
          expect(JSON.stringify(shown)).not.toMatch(new RegExp(`${LOCKED}|secret|checkout/1`));
          expect(shown).toMatchObject({
            number: expect.any(String),
            status: 'shipped',
            totals: { total: 125 },
            address: { line1: '1 Main St' },
            tracking: { number: 'TRACK1' },
            items: [
              { assetId: PHOTO },
              { assetId: null, title: 'Print, 13 × 18 cm', unitPrice: 129 },
              { title: 'Photo book' },
            ],
          });
        }
        await expect(sut.getOrder(unlocked, ORDER)).resolves.toMatchObject({
          items: [{ assetId: PHOTO }, { assetId: LOCKED }, { title: 'Photo book: Our secret trip' }],
          checkoutUrl: 'https://account.frameleaf.app/checkout/1',
        });
      });

      it('do not name a book whose Locked photo is gone for good, or that a Locked album is in', async () => {
        prints.getHiddenFromSession.mockResolvedValue(new Set());
        await expect(sut.getOrder(auth, ORDER)).resolves.toMatchObject({
          items: [{}, {}, { title: 'Photo book: Our secret trip' }],
        });
        // nor does somebody else's photo take the name of this person's own book
        prints.getHiddenFromSession.mockResolvedValue(new Set([LOCKED]));
        prints.getAssetFacts.mockResolvedValueOnce([facts(), facts({ id: LOCKED, ownerId: PARTNER })]);
        await expect(sut.getOrder(auth, ORDER)).resolves.toMatchObject({
          items: [{}, { assetId: null }, { title: 'Photo book: Our secret trip' }],
        });
        prints.getHiddenFromSession.mockResolvedValue(new Set());
        prints.isAlbumLocked.mockResolvedValue(true);
        expect(JSON.stringify(await sut.getOrder(auth, ORDER))).not.toContain('secret');
        prints.isAlbumLocked.mockResolvedValue(false);
        prints.getAssetFacts.mockResolvedValue([facts()]);
        // without a PIN nothing was ever Locked
        await expect(sut.getOrder(auth, ORDER)).resolves.toMatchObject({
          items: [{}, {}, { title: 'Photo book: Our secret trip' }],
        });
        mocks.user.getForPinCode.mockResolvedValue({ pinCode: 'hash', password: '' } as never);
        expect(JSON.stringify(await sut.getOrder(auth, ORDER))).not.toMatch(new RegExp(`${LOCKED}|secret`));
      });

      it('still to be paid ask for the PIN on a repeat, so they never come without their payment page', async () => {
        const pending = { ...order(), payment: 'pending', cloudOrderId: '11111111-1111-4111-8111-111111111111' };
        prints.getOrderByKey.mockResolvedValue(pending);
        const printCloud = { getOrder: vi.fn().mockResolvedValue({ paymentStatus: 'pending', status: 'pending' }) };
        Object.assign(sut, { printCloud });
        const again = (who: AuthDto) =>
          sut.createOrder(who, { items: [line], address, consentAccepted: true, idempotencyKey: KEY } as never);
        const checkoutUrl = 'https://account.frameleaf.app/checkout/1';

        mocks.user.getForPinCode.mockResolvedValue({ pinCode: 'hash', password: '' } as never);
        await expect(again(auth)).rejects.toMatchObject({ status: 401 });
        await expect(again(unlocked)).resolves.toMatchObject({ payment: 'pending', checkoutUrl });
        // someone without a PIN could never enter it
        mocks.user.getForPinCode.mockResolvedValue({ pinCode: null, password: '' } as never);
        await expect(again(auth)).resolves.toMatchObject({ payment: 'pending', checkoutUrl });
        // and a paid one needs no payment page
        prints.getOrderByKey.mockResolvedValue(order());
        await expect(again(auth)).resolves.toMatchObject({ payment: 'paid', checkoutUrl: null });
      });

      it('are priced again, or quoted, without the name of a Locked album', async () => {
        prints.isAlbumLocked.mockResolvedValue(true);
        prints.getOrder.mockResolvedValue(orderRow({ items: [{ ...made, title: 'Photo book: Our secret trip' }] }));
        for (const [who, title] of [
          [auth, 'Photo book'],
          [unlocked, 'Photo book: Our secret trip'],
        ] as const) {
          expect((await sut.orderAgain(who, ORDER)).lines).toMatchObject([{ title }]);
          const items = [{ projectId: KEY, productId: 'book', quantity: 1 }];
          expect((await sut.quote(who, { items } as never)).lines).toMatchObject([{ title }]);
        }
      });
    });

    it('stays as secret once its only Locked photo is deleted for good', async () => {
      prints.isAlbumLocked.mockResolvedValue(true);
      prints.getHiddenFromSession.mockResolvedValue(new Set());
      prints.getAssetFacts.mockResolvedValue([facts()]);
      mocks.user.getForPinCode.mockResolvedValue({ pinCode: 'hash', password: '' } as never);
      const shown = await sut.getProject(auth, ORDER);
      expect(JSON.stringify(shown)).not.toMatch(new RegExp(`${LOCKED}|secret|By the lake`));
      expect(shown).toMatchObject({ left: 0, revision: 0 });
      await expect(sut.updateProject(auth, ORDER, save)).rejects.toMatchObject({ status: 401 });

      // without a PIN nothing was ever Locked, so nobody is asked for one
      prints.isAlbumLocked.mockResolvedValue(false);
      mocks.user.getForPinCode.mockResolvedValue({ pinCode: null, password: '' } as never);
      await expect(sut.getProject(auth, ORDER)).resolves.toMatchObject({ book, revision: 3 });
    });

    it('removes the previews an earlier version kept, and nothing else', async () => {
      const root = await mkdtemp(join(tmpdir(), 'print-kept-'));
      const base = vi.spyOn(StorageCore, 'getBaseFolder').mockReturnValue(root);
      const [left, busy] = await Promise.all([1, 2].map(() => mkdtemp(join(tmpdir(), 'frameleaf-print-preview-'))));
      await utimes(left, 0, 0);
      // made before this process started, by another one that is still at it
      const recent = Date.now() / 1000 - 1800;
      await utimes(busy, recent, recent);
      const [preview, order] = ['projects', ORDER].map((folder) => join(root, ME, 'prints', folder, '1.pdf'));
      try {
        for (const file of [preview, order]) {
          await mkdir(dirname(file), { recursive: true });
          await writeFile(file, 'pdf');
        }
        // the mount check keeps a file of its own beside the users' folders
        await writeFile(join(root, '.frameleaf'), '');
        prints.getPreparingOrderIds.mockResolvedValue([]);
        await sut.onBootstrap();
        await expect(access(preview)).rejects.toThrow();
        await expect(access(left)).rejects.toThrow();
        await expect(access(busy)).resolves.toBeUndefined();
        await expect(access(order)).resolves.toBeUndefined();
        expect(mocks.logger.warn).not.toHaveBeenCalled();
      } finally {
        base.mockRestore();
        await rm(busy, { recursive: true, force: true });
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  describe('deleting a project permanently (FL-2332)', () => {
    const stored = (trashedAt: Date | null) =>
      ({ id: ORDER, ownerId: auth.user.id, kind: 'calendar', revision: 1, trashedAt }) as never;

    it('deletes a draft from the trash for good', async () => {
      prints.getProject.mockResolvedValue(stored(new Date()));
      prints.deleteTrashedProject.mockResolvedValue(true);
      await sut.deleteProject(auth, ORDER);
      expect(prints.deleteTrashedProject).toHaveBeenCalledWith(ORDER);
    });

    it('refuses a draft that is not in the trash, and anyone else’s', async () => {
      prints.getProject.mockResolvedValue(stored(null));
      prints.deleteTrashedProject.mockResolvedValue(false);
      await expect(sut.deleteProject(auth, ORDER)).rejects.toBeInstanceOf(BadRequestException);
      prints.getProject.mockResolvedValue({ ...(stored(new Date()) as object), ownerId: 'someone-else' } as never);
      prints.deleteTrashedProject.mockClear();
      await expect(sut.deleteProject(auth, ORDER)).rejects.toBeInstanceOf(NotFoundException);
      expect(prints.deleteTrashedProject).not.toHaveBeenCalled();
    });
  });

  it('shows an order with its timeline', () => {
    const view = mapPrintOrder(orderRow({ status: 'printing', events: { ordered: '2026-12-10T15:00:00.000Z' } }));
    expect(view.timeline.map((step) => step.state)).toEqual(['done', 'current', 'waiting', 'waiting']);
    expect(view.number).toHaveLength(8);
  });

  describe('multi-country, Walgreens pickup, consent, and Cloud Store relay', () => {
    it('returns regional currency, units, and providers per country', async () => {
      const us = await sut.getCatalogue(auth, 'US');
      expect(us.countryCode).toBe('US');
      expect(us.currency).toBe('USD');
      expect(us.unitSystem).toBe('imperial');
      expect(us.providers?.map((p) => p.id)).toEqual(['walgreens', 'delivery']);
      expect(us.countryList?.length).toBeGreaterThanOrEqual(20);

      const de = await sut.getCatalogue(auth, 'DE');
      expect(de.countryCode).toBe('DE');
      expect(de.currency).toBe('EUR');
      expect(de.unitSystem).toBe('metric');
      expect(de.providers?.map((p) => p.id)).toEqual(['delivery']);
    });

    it('finds nearby Walgreens stores in the US and rejects non-US store lookups', async () => {
      const res = await sut.searchStores(auth, { countryCode: 'US', postcode: '60601' });
      expect(res.providerId).toBe('walgreens');
      expect(res.stores.length).toBeGreaterThan(0);

      await expect(sut.searchStores(auth, { countryCode: 'DE', postcode: '10115' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('refuses to place an order when photo-sharing consent is not accepted', async () => {
      await expect(
        sut.createOrder(auth, {
          items: [line],
          speedId: 'standard',
          address,
          paymentToken: 'sandbox-paid',
          expectedTotal: 1005,
          idempotencyKey: KEY,
          consentAccepted: false,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prints.createOrder).not.toHaveBeenCalled();
    });

    it('offers no pickup for more copies or fewer pixels than Walgreens prints', async () => {
      const pickup = async (quantity: number, width: number, height: number) => {
        prints.getAssetFacts.mockResolvedValue([facts({ width, height })]);
        const items = [{ ...line, sizeId: '10x15', quantity }];
        const quote = await sut.quote(auth, { items, country: 'US', fulfillmentMode: 'pickup' });
        return quote.lines[0].available;
      };
      for (const printCloud of [undefined, linkedCloud({})]) {
        Object.assign(sut, { printCloud });
        await expect(pickup(20, 4000, 3000)).resolves.toBe(true);
        await expect(pickup(21, 4000, 3000)).resolves.toBe(false);
        await expect(pickup(1, 540, 360)).resolves.toBe(true);
        await expect(pickup(1, 530, 353)).resolves.toBe(false);
      }
    });

    it('places a US Walgreens 1-hour pickup order with pay_in_store and pickup code', async () => {
      const pickupQuote = await sut.quote(auth, {
        items: [line],
        country: 'US',
        providerId: 'walgreens',
        fulfillmentMode: 'pickup',
      });
      expect(pickupQuote.currency).toBe('USD');
      expect(pickupQuote.checkoutMode).toBe('pay_in_store');
      expect(pickupQuote.totals.shipping).toBe(0);

      const store = {
        storeNumber: '1012',
        providerId: 'walgreens' as const,
        name: 'Walgreens #1012',
        address: '151 N State St',
        city: 'Chicago',
        state: 'IL',
        postcode: '60601',
        phone: '(312) 555-0142',
        distanceMiles: 0.6,
        hours: '7:00 AM – 10:00 PM',
        readyEstimate: 'Ready in about 1 hour',
      };
      const order = await sut.createOrder(auth, {
        items: [line],
        speedId: 'pickup_1hr',
        providerId: 'walgreens',
        fulfillmentMode: 'pickup',
        pickupStore: store,
        consentAccepted: true,
        address: {
          name: 'Me',
          line1: store.address,
          line2: '',
          city: store.city,
          region: store.state,
          postcode: store.postcode,
          country: 'United States',
          countryCode: 'US',
          phone: '3125550199',
        },
        paymentToken: null,
        expectedTotal: pickupQuote.totals.total,
        idempotencyKey: KEY,
      });

      expect(order.providerId).toBe('walgreens');
      expect(order.fulfillmentMode).toBe('pickup');
      expect(order.checkoutMode).toBe('pay_in_store');
      expect(order.pickupCode).toMatch(/^WG[A-F0-9]{6}$/);
      expect(order.pickupStore?.storeNumber).toBe('1012');
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.PrintOrderRender, data: { id: ORDER } });
    });

    it('hands off delivery checkout to Frameleaf Cloud unified Store when linked without sandbox token', async () => {
      const printCloud = linkedCloud({
        createOrder: vi.fn().mockResolvedValue({
          cloudOrderId: '11111111-1111-4111-8111-111111111111',
          checkoutId: '22222222-2222-4222-8222-222222222222',
          checkoutUrl: 'https://account.frameleaf.app/store?printCheckout=22222222-2222-4222-8222-222222222222',
          checkoutExpiresAt: '2026-12-22T00:00:00.000Z',
          providerId: 'delivery',
          fulfillmentMode: 'delivery',
          checkoutMode: 'cloud_store',
          status: 'awaiting_payment',
          paymentStatus: 'pending',
          currency: 'USD',
          totals: CLOUD_TOTALS,
          uploadSlots: [],
        }),
        getOrder: vi.fn().mockResolvedValue({
          cloudOrderId: '11111111-1111-4111-8111-111111111111',
          serverOrderId: ORDER,
          checkoutId: '22222222-2222-4222-8222-222222222222',
          providerId: 'delivery',
          fulfillmentMode: 'delivery',
          checkoutMode: 'cloud_store',
          status: 'paid',
          paymentStatus: 'paid',
          filesReady: false,
          labOrderId: null,
          pickupCode: null,
          pickupStore: null,
          currency: 'USD',
          totals: CLOUD_TOTALS,
          events: { ordered: '2026-12-21T15:00:00.000Z' },
          tracking: null,
          problem: null,
          reprint: null,
          failureReason: null,
          submittedAt: null,
          arrivesFrom: null,
          arrivesTo: null,
        }),
      });
      Object.assign(sut, { printCloud });

      const usQuote = await sut.quote(auth, { items: [line], country: 'US', speedId: 'standard' });
      const created = await sut.createOrder(auth, {
        items: [line],
        speedId: 'standard',
        providerId: 'delivery',
        fulfillmentMode: 'delivery',
        consentAccepted: true,
        returnUrl: 'https://photos.example.com/prints?view=orders',
        address: {
          ...address,
          country: 'United States',
          countryCode: 'US',
        },
        paymentToken: null,
        expectedTotal: usQuote.totals.total,
        idempotencyKey: KEY,
      });

      expect(created.checkoutMode).toBe('cloud_store');
      expect(created.checkoutUrl).toBe(
        'https://account.frameleaf.app/store?printCheckout=22222222-2222-4222-8222-222222222222',
      );
      expect(printCloud.createOrder).toHaveBeenCalledWith(
        ME,
        expect.objectContaining({
          countryCode: 'US',
          providerId: 'delivery',
          consentAccepted: true,
        }),
      );

      // When user returns from unified Store and syncOrder runs, paid status marks order paid & queues render.
      await sut.syncOrder(
        orderRow({
          payment: 'pending',
          paymentId: null,
          cloudOrderId: '11111111-1111-4111-8111-111111111111',
        }),
      );
      expect(prints.setPayment).toHaveBeenCalledWith(ORDER, 'paid', '11111111-1111-4111-8111-111111111111');
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.PrintOrderRender, data: { id: ORDER } });
    });

    it('rejects omitted consentAccepted as well as explicit false', async () => {
      await expect(
        sut.createOrder(auth, {
          items: [line],
          speedId: 'standard',
          address,
          paymentToken: 'sandbox-paid',
          expectedTotal: 1005,
          idempotencyKey: KEY,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prints.createOrder).not.toHaveBeenCalled();
    });

    it('blocks sandbox paymentToken and sandbox fallback in Production', async () => {
      mocks.config.getEnv.mockReturnValue(
        mockEnvData({
          environment: FrameleafEnvironment.Production,
          frameleafCloud: { ...envData.frameleafCloud, url: 'https://account.frameleaf.app' },
        }),
      );

      // Client-supplied sandbox paymentToken is rejected outright in Production.
      await expect(
        sut.createOrder(auth, {
          items: [line],
          speedId: 'standard',
          address,
          consentAccepted: true,
          paymentToken: 'sandbox-paid',
          expectedTotal: 1005,
          idempotencyKey: KEY,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      // Without an active Cloud link, Production fails closed with cloud_unlinked instead of falling back to sandbox.
      const unlinkedCloud = { link: vi.fn().mockResolvedValue(null) };
      Object.assign(sut, { printCloud: unlinkedCloud });
      await expect(
        sut.createOrder(auth, {
          items: [line],
          speedId: 'standard',
          address,
          consentAccepted: true,
          paymentToken: null,
          expectedTotal: 1005,
          idempotencyKey: KEY,
        }),
      ).rejects.toMatchObject({ status: 409, response: { code: 'cloud_unlinked' } });
      expect(prints.createOrder).not.toHaveBeenCalled();
    });

    it('treats unlinked, revoked, and pending Frameleaf Cloud metadata as unlinked', async () => {
      for (const status of ['unlinked', 'revoked', 'pending']) {
        mocks.systemMetadata.get.mockResolvedValue({
          status,
          instanceId: 'inst-1',
          cloudUrl: 'https://account.frameleaf.app',
        } as never);
        const catalogue = await sut.getCatalogue(auth);
        expect(catalogue.cloudLinked).toBe(false);
        expect(catalogue.sample).toBe(true);
      }
    });

    it('validates returnUrl scheme and origin before forwarding to Cloud', async () => {
      const printCloud = {
        link: vi.fn().mockResolvedValue({ cloudUrl: 'https://account.frameleaf.app', instanceId: 'inst-1' }),
        createOrder: vi.fn(),
      };
      Object.assign(sut, { printCloud });

      await expect(
        sut.createOrder(
          auth,
          {
            items: [line],
            speedId: 'standard',
            address,
            consentAccepted: true,
            returnUrl: 'javascript:alert(1)',
            paymentToken: null,
            expectedTotal: 1005,
            idempotencyKey: KEY,
          },
          'photos.example.com',
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      await expect(
        sut.createOrder(
          auth,
          {
            items: [line],
            speedId: 'standard',
            address,
            consentAccepted: true,
            returnUrl: 'https://evil.example/phish',
            paymentToken: null,
            expectedTotal: 1005,
            idempotencyKey: KEY,
          },
          'photos.example.com',
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(printCloud.createOrder).not.toHaveBeenCalled();
    });

    it('preserves pending Cloud Store orders on idempotent retry instead of marking them failed', async () => {
      const cloudOrderId = '11111111-1111-4111-8111-111111111111';
      const pendingCloudOrder = orderRow({
        payment: 'pending',
        paymentId: null,
        cloudOrderId,
        events: { _checkoutUrl: 'https://account.frameleaf.app/store?printCheckout=abc' },
      });
      prints.getOrderByKey.mockResolvedValue(pendingCloudOrder);
      const printCloud = {
        link: vi.fn().mockResolvedValue({ cloudUrl: 'https://account.frameleaf.app', instanceId: 'inst-1' }),
        getOrder: vi.fn().mockResolvedValue({
          cloudOrderId,
          serverOrderId: ORDER,
          checkoutId: 'c1',
          providerId: 'delivery',
          fulfillmentMode: 'delivery',
          checkoutMode: 'cloud_store',
          status: 'awaiting_payment',
          paymentStatus: 'pending',
          filesReady: false,
          labOrderId: null,
          pickupCode: null,
          pickupStore: null,
          currency: 'CAD',
          totals: { subtotal: 258, shipping: 699, tax: 48, total: 1005 },
          events: {},
          tracking: null,
          problem: null,
          reprint: null,
          failureReason: null,
          submittedAt: null,
          arrivesFrom: null,
          arrivesTo: null,
        }),
        createOrder: vi.fn(),
      };
      Object.assign(sut, { printCloud });

      const repeated = await sut.createOrder(auth, {
        items: [line],
        speedId: 'standard',
        address,
        consentAccepted: true,
        paymentToken: null,
        expectedTotal: 1005,
        idempotencyKey: KEY,
      });

      expect(repeated.id).toBe(ORDER);
      expect(repeated.checkoutUrl).toBe('https://account.frameleaf.app/store?printCheckout=abc');
      expect(prints.setPayment).not.toHaveBeenCalled();
      expect(printCloud.createOrder).not.toHaveBeenCalled();
    });

    it('maps FrameleafCloudError in createOrder to 503 unreachable and marks local pending row failed', async () => {
      const printCloud = linkedCloud({
        createOrder: vi
          .fn()
          .mockRejectedValue(new FrameleafCloudError(MlAdmissionRefusal.CloudUnavailable, 503, 'upstream down')),
      });
      Object.assign(sut, { printCloud });

      await expect(
        sut.createOrder(auth, {
          items: [line],
          speedId: 'standard',
          address,
          consentAccepted: true,
          paymentToken: null,
          expectedTotal: CLOUD_TOTALS.total,
          idempotencyKey: KEY,
        }),
      ).rejects.toMatchObject({ status: 503, response: { code: 'unreachable' } });

      expect(prints.setPayment).toHaveBeenCalledWith(ORDER, 'failed');
    });

    it('does not fabricate a local WG pickup code for live Cloud Walgreens pickup orders', async () => {
      const printCloud = linkedCloud({
        createOrder: vi.fn().mockResolvedValue({
          cloudOrderId: '33333333-3333-4333-8333-333333333333',
          checkoutId: '44444444-4444-4444-8444-444444444444',
          checkoutUrl: null,
          checkoutExpiresAt: '2026-12-22T00:00:00.000Z',
          providerId: 'walgreens',
          fulfillmentMode: 'pickup',
          checkoutMode: 'pay_in_store',
          status: 'ordered',
          paymentStatus: 'paid',
          currency: 'USD',
          totals: { subtotal: 186, shipping: 0, tax: 13, total: 199 },
          uploadSlots: [],
        }),
      });
      Object.assign(sut, { printCloud });
      const pickupQuote = await sut.quote(auth, {
        items: [line],
        country: 'US',
        providerId: 'walgreens',
        fulfillmentMode: 'pickup',
      });
      const store = {
        storeNumber: '1012',
        providerId: 'walgreens' as const,
        name: 'Walgreens #1012',
        address: '151 N State St',
        city: 'Chicago',
        state: 'IL',
        postcode: '60601',
        phone: '(312) 555-0142',
        distanceMiles: 0.6,
        hours: '7:00 AM – 10:00 PM',
        readyEstimate: 'Ready in about 1 hour',
      };
      const order = await sut.createOrder(auth, {
        items: [line],
        speedId: 'pickup_1hr',
        providerId: 'walgreens',
        fulfillmentMode: 'pickup',
        pickupStore: store,
        consentAccepted: true,
        address: {
          name: 'Me',
          line1: store.address,
          line2: '',
          city: store.city,
          region: store.state,
          postcode: store.postcode,
          country: 'United States',
          countryCode: 'US',
          phone: '3125550199',
        },
        paymentToken: null,
        expectedTotal: pickupQuote.totals.total,
        idempotencyKey: KEY,
      });

      expect(order.pickupCode).toBeNull();
    });

    it('enforces idempotency integrity and restores failed -> pending on Cloud Store retry', async () => {
      const printCloud = linkedCloud({
        createOrder: vi.fn().mockResolvedValue({
          cloudOrderId: '11111111-1111-4111-8111-111111111111',
          checkoutId: '22222222-2222-4222-8222-222222222222',
          checkoutUrl: 'https://account.frameleaf.app/store?printCheckout=retry',
          checkoutExpiresAt: '2026-12-22T00:00:00.000Z',
          providerId: 'delivery',
          fulfillmentMode: 'delivery',
          checkoutMode: 'cloud_store',
          status: 'awaiting_payment',
          paymentStatus: 'pending',
          currency: 'CAD',
          totals: CLOUD_TOTALS,
          uploadSlots: [],
        }),
      });
      Object.assign(sut, { printCloud });

      // Mismatched order on existing failed key is rejected with 409 idempotency.
      prints.createOrder.mockImplementationOnce((order) =>
        Promise.resolve({
          order: orderRow({ ...order, totals: { ...order.totals, total: 1 }, payment: 'failed', paymentId: null }),
          created: false,
        }),
      );
      await expect(
        sut.createOrder(auth, {
          items: [line],
          speedId: 'standard',
          address,
          consentAccepted: true,
          paymentToken: null,
          expectedTotal: CLOUD_TOTALS.total,
          idempotencyKey: KEY,
        }),
      ).rejects.toMatchObject({ status: 409, response: { code: 'idempotency' } });
      expect(printCloud.createOrder).not.toHaveBeenCalled();

      // Exact matching retry restores failed -> pending before calling Cloud.
      prints.createOrder.mockImplementationOnce((order) =>
        Promise.resolve({
          order: orderRow({ ...order, payment: 'failed', paymentId: null }),
          created: false,
        }),
      );
      await sut.createOrder(auth, {
        items: [line],
        speedId: 'standard',
        address,
        consentAccepted: true,
        paymentToken: null,
        expectedTotal: CLOUD_TOTALS.total,
        idempotencyKey: KEY,
      });
      expect(prints.setPayment).toHaveBeenCalledWith(ORDER, 'pending');
      expect(printCloud.createOrder).toHaveBeenCalledOnce();
    });

    it('prices country consistently across quote, createOrder without countryCode, and orderAgain', async () => {
      const usQuote = await sut.quote(auth, { items: [line], country: 'United States', speedId: 'standard' });
      expect(usQuote.currency).toBe('USD');

      const created = await sut.createOrder(auth, {
        items: [line],
        speedId: 'standard',
        address: { ...address, country: 'United States' },
        consentAccepted: true,
        paymentToken: 'sandbox-paid',
        expectedTotal: usQuote.totals.total,
        idempotencyKey: KEY,
      });
      expect(created.currency).toBe('USD');
      expect(created.totals.total).toBe(usQuote.totals.total);

      prints.getOrder.mockResolvedValue(
        orderRow({
          currency: 'USD',
          speedId: 'pickup_1hr',
          address: { ...address, country: 'United States', countryCode: 'US' },
          events: { _providerId: 'walgreens', _fulfillmentMode: 'pickup' },
          items: [
            {
              ...line,
              revisionId: null,
              projectId: null,
              crop: null,
              title: 'Print, 13 × 18 cm',
              detail: 'Finish: Lustre',
              unitPrice: 93,
            },
          ],
        }),
      );
      const again = await sut.orderAgain(auth, ORDER);
      expect(again.currency).toBe('USD');
      expect(again.fulfillmentMode).toBe('pickup');
      expect(again.totals.shipping).toBe(0);
    });

    it('propagates 503 when printCloud.reportProblem fails instead of locking local order as problem', async () => {
      const shipped = orderRow({
        status: 'shipped',
        fulfilment: 'submitted',
        cloudOrderId: '11111111-1111-4111-8111-111111111111',
      });
      prints.getOrder.mockResolvedValue(shipped);
      const printCloud = {
        getOrder: vi.fn().mockResolvedValue({
          cloudOrderId: shipped.cloudOrderId,
          serverOrderId: ORDER,
          checkoutId: 'c1',
          providerId: 'delivery',
          fulfillmentMode: 'delivery',
          checkoutMode: 'cloud_store',
          status: 'shipped',
          paymentStatus: 'paid',
          filesReady: true,
          labOrderId: 'lab-1',
          pickupCode: null,
          pickupStore: null,
          currency: 'USD',
          totals: shipped.totals,
          events: {},
          tracking: null,
          problem: null,
          reprint: null,
          failureReason: null,
          submittedAt: null,
          arrivesFrom: null,
          arrivesTo: null,
        }),
        reportProblem: vi
          .fn()
          .mockRejectedValue(new FrameleafCloudError(MlAdmissionRefusal.CloudUnavailable, 503, 'down')),
      };
      Object.assign(sut, { printCloud });

      await expect(sut.reportProblem(auth, ORDER, { text: 'Damaged corner' })).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(prints.updateOrder).not.toHaveBeenCalled();
    });

    it('fails handleOrderRender cleanly when Cloud upload slots are missing and refreshes expired slots on 403', async () => {
      const cloudOrderId = '11111111-1111-4111-8111-111111111111';
      const itemWithFile = {
        ...line,
        revisionId: null,
        projectId: null,
        crop: null,
        title: 'Print',
        detail: '',
        unitPrice: 129,
        file: '/tmp/already-rendered.jpg',
      };
      // Ensure exists(item.file) returns true via renderPhotoFile spy
      vi.spyOn(sut as unknown as { renderPhotoFile: () => Promise<string> }, 'renderPhotoFile').mockResolvedValue(
        '/tmp/rendered-1.jpg',
      );

      // Missing slots: must NOT call submitFiles or mark submitted.
      const printCloudMissing = {
        uploadFile: vi.fn(),
        submitFiles: vi.fn(),
      };
      Object.assign(sut, { printCloud: printCloudMissing });
      prints.getOrder.mockResolvedValue(
        orderRow({
          cloudOrderId,
          items: [itemWithFile],
          events: {},
          createdAt: new Date(),
        }),
      );

      await expect(sut.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Failed);
      expect(printCloudMissing.submitFiles).not.toHaveBeenCalled();

      // Expired slot / HTTP 403 triggers refreshUploadSlots and submits uploaded fileIds.
      const future = new Date(Date.now() + 3_600_000).toISOString();
      const printCloudRefresh = {
        uploadFile: vi.fn().mockRejectedValueOnce(new PrintUploadHttpError(403)).mockResolvedValueOnce(undefined),
        refreshUploadSlots: vi.fn().mockResolvedValue([
          {
            index: 0,
            fileId: 'fresh-file-1',
            uploadUrl: 'https://uploads.frameleaf.app/fresh-1',
            method: 'PUT',
            headers: {},
            expiresAt: future,
          },
        ]),
        submitFiles: vi.fn().mockResolvedValue({
          cloudOrderId,
          serverOrderId: ORDER,
          checkoutId: 'c1',
          providerId: 'delivery',
          fulfillmentMode: 'delivery',
          checkoutMode: 'cloud_store',
          status: 'ordered',
          paymentStatus: 'paid',
          filesReady: true,
          labOrderId: 'lab-9',
          pickupCode: 'WG-REAL-1',
          pickupStore: null,
          currency: 'USD',
          totals: { subtotal: 0, shipping: 0, tax: 0, total: 0 },
          events: { ordered: future },
          tracking: null,
          problem: null,
          reprint: null,
          failureReason: null,
          submittedAt: future,
          arrivesFrom: null,
          arrivesTo: null,
        }),
      };
      Object.assign(sut, { printCloud: printCloudRefresh });
      prints.getOrder.mockResolvedValue(
        orderRow({
          cloudOrderId,
          items: [itemWithFile],
          events: {
            _uploadSlots: JSON.stringify([
              {
                index: 0,
                fileId: 'stale-file-1',
                uploadUrl: 'https://uploads.frameleaf.app/stale-1',
                method: 'PUT',
                headers: {},
                expiresAt: future,
              },
            ]),
          },
          createdAt: new Date(),
        }),
      );

      await expect(sut.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Success);
      expect(printCloudRefresh.refreshUploadSlots).toHaveBeenCalledWith(ME, cloudOrderId);
      expect(printCloudRefresh.submitFiles).toHaveBeenCalledWith(ME, cloudOrderId, ['fresh-file-1']);
    });

    describe('telling Cloud an order can’t be made', () => {
      const cloudOrderId = '11111111-1111-4111-8111-111111111111';
      const reported = { events: expect.objectContaining({ _supplyReported: expect.any(String) }) };
      let stored: PrintOrderRow;
      let printCloud: Record<
        'link' | 'pullEvents' | 'reportCannotSupply',
        ReturnType<typeof vi.fn<(...args: unknown[]) => unknown>>
      >;

      beforeEach(() => {
        // a photo without a file to print from, so the order can never be made
        const item = { ...line, revisionId: null, projectId: null, crop: null, title: 'P', detail: '', unitPrice: 1 };
        stored = orderRow({ cloudOrderId, items: [item], events: { _checkoutUrl: 'kept' } });
        prints.getPrintSource.mockResolvedValue(undefined);
        prints.getOrder.mockImplementation(() => Promise.resolve(stored));
        prints.updateOrder.mockImplementation((_id, patch) =>
          Promise.resolve((stored = { ...stored, ...patch } as PrintOrderRow)),
        );
        prints.getPreparingOrderIds.mockResolvedValue([]);
        prints.getOpenOrderIds.mockResolvedValue([]);
        prints.purgeUnpaidOrders.mockResolvedValue(undefined);
        prints.purgeTrashedProjects.mockResolvedValue([]);
        mocks.user.get.mockResolvedValue({ id: ME, metadata: [] } as never);
        mocks.notification.create.mockResolvedValue({ id: 'n' } as never);
        printCloud = {
          link: vi.fn().mockResolvedValue({ cloudUrl: 'https://account.frameleaf.app', instanceId: 'inst-1' }),
          pullEvents: vi.fn().mockResolvedValue([]),
          reportCannotSupply: vi.fn(),
        };
        Object.assign(sut, { printCloud });
      });

      it('reports it once the failure is recorded, and tells the owner', async () => {
        printCloud.reportCannotSupply.mockImplementation(() => {
          expect(stored.fulfilment).toBe('failed');
          return Promise.resolve('settled');
        });
        await expect(sut.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Failed);
        expect(printCloud.reportCannotSupply).toHaveBeenCalledExactlyOnceWith(ME, cloudOrderId);
        expect(stored).toMatchObject({ fulfilment: 'failed', ...reported });
        expect(stored.events._checkoutUrl).toBe('kept');
        expect(mocks.notification.create).toHaveBeenCalledTimes(1);
      });

      it('reports it again every night until Cloud has answered', async () => {
        prints.getUnreportedFailedOrders.mockImplementation(() =>
          Promise.resolve(stored.fulfilment === 'failed' && !stored.events._supplyReported ? [stored] : []),
        );
        printCloud.reportCannotSupply.mockResolvedValueOnce('later').mockResolvedValueOnce('later');
        printCloud.reportCannotSupply.mockResolvedValue('settled');
        await expect(sut.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Failed);
        await sut.handleOrderSync();
        expect(stored.events._supplyReported).toBeUndefined();
        await sut.handleOrderSync();
        expect(stored).toMatchObject({ fulfilment: 'failed', ...reported });
        await sut.handleOrderSync();
        expect(printCloud.reportCannotSupply).toHaveBeenCalledTimes(3);
        expect(mocks.notification.create).toHaveBeenCalledTimes(1);
      });

      it('follows an order the lab already has, instead of calling it failed', async () => {
        printCloud.reportCannotSupply.mockResolvedValue('submitted');
        await expect(sut.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Success);
        expect(stored).toMatchObject({ fulfilment: 'submitted', failure: null, submittedAt: expect.any(Date) });
        expect(mocks.notification.create).not.toHaveBeenCalled();
      });

      it('has nothing to report for a sandbox order, or while this server is not linked', async () => {
        printCloud.link.mockResolvedValue(null);
        await sut.handleOrderSync();
        expect(prints.getUnreportedFailedOrders).not.toHaveBeenCalled();
        stored = { ...stored, cloudOrderId: 'sandbox-1' };
        await expect(sut.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Failed);
        expect(printCloud.reportCannotSupply).not.toHaveBeenCalled();
      });
    });

    it('makes an order Cloud says is paid after this server had marked it failed', async () => {
      const cloudOrderId = '11111111-1111-4111-8111-111111111111';
      const printCloud = {
        link: vi.fn().mockResolvedValue({ cloudUrl: 'https://account.frameleaf.app', instanceId: 'inst-1' }),
        pullEvents: vi.fn().mockResolvedValue([
          {
            id: 'ev-paid',
            type: 'payment.paid',
            cloudOrderId,
            serverOrderId: ORDER,
            createdAt: '2026-12-21T15:00:00.000Z',
            status: 'received',
            paymentStatus: 'paid',
            labOrderId: null,
            pickupCode: null,
            tracking: null,
            reprint: null,
            failureReason: null,
            events: {},
          },
        ]),
        ackEvents: vi.fn().mockResolvedValue(undefined),
      };
      Object.assign(sut, { printCloud });
      prints.getOrder.mockResolvedValue(orderRow({ payment: 'failed', paymentId: null, cloudOrderId: null }));
      prints.setPayment.mockResolvedValue(orderRow({ payment: 'paid', cloudOrderId }));
      prints.getPreparingOrderIds.mockResolvedValue([]);
      prints.getOpenOrderIds.mockResolvedValue([]);
      prints.purgeUnpaidOrders.mockResolvedValue(undefined);
      prints.purgeTrashedProjects.mockResolvedValue([]);

      await sut.handleOrderSync();

      expect(prints.updateOrder).toHaveBeenCalledWith(ORDER, { cloudOrderId });
      expect(prints.setPayment).toHaveBeenCalledWith(ORDER, 'paid', cloudOrderId);
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.PrintOrderRender, data: { id: ORDER } });
    });

    it('handles failed/cancelled payment events and optimistic concurrency guard in pullCloudEvents', async () => {
      const printCloud = {
        link: vi.fn().mockResolvedValue({ cloudUrl: 'https://account.frameleaf.app', instanceId: 'inst-1' }),
        pullEvents: vi.fn().mockResolvedValue([
          {
            id: 'ev-fail',
            type: 'payment.failed',
            cloudOrderId: '11111111-1111-4111-8111-111111111111',
            serverOrderId: ORDER,
            createdAt: '2026-12-21T15:00:00.000Z',
            status: 'cancelled',
            paymentStatus: 'failed',
            labOrderId: null,
            pickupCode: null,
            tracking: null,
            reprint: null,
            failureReason: 'cancelled',
            events: {},
          },
        ]),
        ackEvents: vi.fn().mockResolvedValue(undefined),
      };
      Object.assign(sut, { printCloud });
      prints.getOrder.mockResolvedValue(
        orderRow({
          payment: 'pending',
          paymentId: null,
          cloudOrderId: '11111111-1111-4111-8111-111111111111',
        }),
      );
      prints.getPreparingOrderIds.mockResolvedValue([]);
      prints.getOpenOrderIds.mockResolvedValue([]);
      prints.purgeUnpaidOrders.mockResolvedValue(undefined);
      prints.purgeTrashedProjects.mockResolvedValue([]);

      await sut.handleOrderSync();

      expect(prints.setPayment).toHaveBeenCalledWith(ORDER, 'failed');
      expect(printCloud.ackEvents).toHaveBeenCalledWith(['ev-fail']);
    });

    describe('Cloud status changes', () => {
      const cloudOrderId = '11111111-1111-4111-8111-111111111111';
      const at = '2026-12-21T15:00:00.000Z';
      const cloudStatus = (overrides: Record<string, unknown> = {}) => ({
        status: 'ordered',
        paymentStatus: 'paid',
        labOrderId: null,
        pickupCode: null,
        tracking: null,
        reprint: null,
        failureReason: null,
        submittedAt: null,
        events: {},
        ...overrides,
      });
      const event = (id: string, status: string) => ({
        ...cloudStatus({ status }),
        id,
        type: `order.${status}`,
        cloudOrderId,
        serverOrderId: ORDER,
        createdAt: at,
      });
      const paidOrder = (overrides: Partial<PrintOrderRow> = {}) =>
        orderRow({ cloudOrderId, fulfilment: 'submitted', submittedAt: new Date(at), ...overrides });
      const titles = () => mocks.notification.create.mock.calls.map(([notice]) => notice.title);
      let stored: PrintOrderRow;
      let printCloud: Record<
        'link' | 'pullEvents' | 'ackEvents' | 'getOrder' | 'uploadFile' | 'submitFiles',
        ReturnType<typeof vi.fn>
      >;

      beforeEach(() => {
        stored = paidOrder();
        printCloud = {
          link: vi.fn().mockResolvedValue({ cloudUrl: 'https://account.frameleaf.app', instanceId: 'inst-1' }),
          pullEvents: vi.fn().mockResolvedValue([]),
          ackEvents: vi.fn().mockResolvedValue(undefined),
          getOrder: vi.fn(),
          uploadFile: vi.fn().mockResolvedValue(undefined),
          submitFiles: vi.fn(),
        };
        Object.assign(sut, { printCloud });
        prints.getOrder.mockImplementation(() => Promise.resolve(stored));
        prints.updateOrder.mockImplementation((_id, patch, from, going) => {
          if ((from && from !== stored.status) || (going && stored.fulfilment === 'failed'))
            return Promise.resolve(undefined);
          return Promise.resolve((stored = { ...stored, ...patch } as PrintOrderRow));
        });
        prints.stopOrder.mockImplementation((_id, failure, from) => {
          if (from !== stored.status || stored.fulfilment === 'failed') return Promise.resolve(undefined);
          return Promise.resolve((stored = { ...stored, fulfilment: 'failed', failure }));
        });
        prints.getPreparingOrderIds.mockResolvedValue([]);
        prints.getOpenOrderIds.mockResolvedValue([]);
        prints.purgeUnpaidOrders.mockResolvedValue(undefined);
        prints.purgeTrashedProjects.mockResolvedValue([]);
        mocks.user.get.mockResolvedValue({ id: ME, metadata: [] } as never);
        mocks.notification.create.mockResolvedValue({ id: 'n' } as never);
      });

      it('shows the days Cloud expects an order to arrive, and the quoted ones until it says', async () => {
        const quoted = { _arrivesFrom: '2027-01-08', _arrivesTo: '2027-01-13' };
        stored = paidOrder({ events: { ordered: at, ...quoted } });
        printCloud.getOrder.mockResolvedValue(cloudStatus({ arrivesFrom: null, arrivesTo: null }));
        await expect(sut.syncOrder(stored)).resolves.toMatchObject({ events: quoted });
        printCloud.getOrder.mockResolvedValue(cloudStatus({ arrivesFrom: '2027-01-11', arrivesTo: '2027-01-15' }));
        await sut.syncOrder(stored);
        expect(mapPrintOrder(stored)).toMatchObject({ arrivesFrom: '2027-01-11', arrivesTo: '2027-01-15' });
      });

      it.each([
        ['failed', 'The lab is closed.', 'The lab is closed.'],
        ['failed', null, 'failed'],
        ['refunded', null, 'refunded'],
        ['cancelled', null, 'cancelled'],
      ])(
        'stops a paid order Cloud says is %s (%s) and tells its owner once',
        async (status, failureReason, failure) => {
          printCloud.getOrder.mockResolvedValue(cloudStatus({ status, failureReason }));
          const before = stored;
          await expect(sut.syncOrder(before)).resolves.toMatchObject({ fulfilment: 'failed', failure });
          await sut.syncOrder(before); // a request that read the order before it was stopped
          await sut.syncOrder(stored);
          expect(titles()).toEqual(['Your order was stopped']);
        },
      );

      it('stops an order the lab refuses as soon as its files are sent', async () => {
        const slot = { index: 0, fileId: 'f', expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
        const item = { ...line, revisionId: null, projectId: null, crop: null, title: 'P', detail: '', unitPrice: 1 };
        stored = paidOrder({
          fulfilment: 'preparing',
          items: [item],
          events: { _uploadSlots: JSON.stringify([slot]) },
          createdAt: new Date(),
        });
        vi.spyOn(sut as unknown as { renderPhotoFile: () => Promise<string> }, 'renderPhotoFile').mockResolvedValue(
          '/tmp/rendered-1.jpg',
        );
        printCloud.submitFiles.mockResolvedValue(cloudStatus({ status: 'refunded', failureReason: 'Refused.' }));
        await expect(sut.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Failed);
        expect(stored).toMatchObject({ fulfilment: 'failed', failure: 'Refused.' });
        expect(titles()).toEqual(['Your order was stopped']);

        // stopped by the nightly sync while the files were on their way: the late answer does not undo that
        stored = { ...stored, fulfilment: 'preparing', failure: null };
        const stopped = { ...stored, fulfilment: 'failed', failure: 'cancelled' } as PrintOrderRow;
        prints.updateOrder.mockImplementationOnce(() => {
          stored = stopped;
          return Promise.resolve(stored);
        });
        printCloud.submitFiles.mockResolvedValue(cloudStatus());
        await expect(sut.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Failed);
        expect(stored).toMatchObject({ fulfilment: 'failed', failure: 'cancelled' });
      });

      it('never calls an order that was sent or delivered failed because it was refunded', async () => {
        printCloud.getOrder.mockResolvedValue(cloudStatus({ status: 'refunded', paymentStatus: 'refunded' }));
        for (const status of ['shipped', 'problem']) {
          stored = paidOrder({ status, problem: status === 'problem' ? { at, text: 'Bent' } : null });
          await expect(sut.syncOrder(stored)).resolves.toMatchObject({ status, fulfilment: 'submitted' });
        }
        expect(mocks.notification.create).not.toHaveBeenCalled();

        // delivered and refunded since it was last asked about
        stored = paidOrder();
        printCloud.getOrder.mockResolvedValue(cloudStatus({ status: 'refunded', events: { delivered: at } }));
        await expect(sut.syncOrder(stored)).resolves.toMatchObject({ status: 'delivered', fulfilment: 'submitted' });
        expect(prints.stopOrder).not.toHaveBeenCalled();
      });

      it.each([
        ['says it was sent', { status: 'shipped' }],
        ['still says refunded', { status: 'refunded', events: { shipped: at } }],
      ])('takes a stopped order up again when the lab goes on with it and Cloud %s', async (_name, cloud) => {
        stored = paidOrder({ fulfilment: 'failed', failure: 'refunded' });
        printCloud.getOrder.mockResolvedValue(cloudStatus({ paymentStatus: 'refunded', ...cloud }));
        await expect(sut.syncOrder(stored)).resolves.toMatchObject({
          status: 'shipped',
          fulfilment: 'submitted',
          failure: null,
        });
      });

      it('reads old events as a reason to ask Cloud, so an order never moves back', async () => {
        stored = paidOrder({ status: 'delivered' });
        printCloud.pullEvents.mockResolvedValue([event('e1', 'printing'), event('e2', 'shipped')]);
        printCloud.getOrder.mockResolvedValue(cloudStatus({ status: 'delivered' }));
        await sut.handleOrderSync();
        expect(stored.status).toBe('delivered');
        expect(mocks.notification.create).not.toHaveBeenCalled();
        expect(printCloud.getOrder).toHaveBeenCalledTimes(1);
        expect(printCloud.ackEvents).toHaveBeenCalledWith(['e1', 'e2']);
      });

      it('keeps an event when another request changed the order before it was recorded', async () => {
        stored = paidOrder({ status: 'shipped' });
        printCloud.pullEvents.mockResolvedValue([event('e1', 'reprint')]);
        printCloud.getOrder.mockResolvedValue(cloudStatus({ status: 'reprint' }));
        prints.updateOrder.mockImplementationOnce(() => {
          stored = { ...stored, status: 'delivered' };
          return Promise.resolve(undefined);
        });
        await sut.handleOrderSync();
        expect(stored.status).toBe('delivered');
        expect(printCloud.ackEvents).not.toHaveBeenCalled();

        await sut.handleOrderSync();
        expect(stored.status).toBe('reprint');
        expect(printCloud.ackEvents).toHaveBeenCalledWith(['e1']);
      });

      it('tells the owner about a reprint of an order already delivered', async () => {
        stored = paidOrder({ status: 'delivered' });
        printCloud.pullEvents.mockResolvedValue([event('e1', 'reprint')]);
        printCloud.getOrder.mockResolvedValue(cloudStatus({ status: 'reprint', reprint: { at, text: 'New copy' } }));
        await sut.handleOrderSync();
        expect(stored.status).toBe('reprint');
        expect(titles()).toEqual(['Your reprint is on its way']);
      });

      it('keeps an event until its order could be brought up to date', async () => {
        printCloud.pullEvents.mockResolvedValue([event('e1', 'shipped')]);
        printCloud.getOrder.mockRejectedValue(new Error('unreachable'));
        await sut.handleOrderSync();
        expect(stored.status).toBe('ordered');
        expect(printCloud.ackEvents).not.toHaveBeenCalled();

        printCloud.getOrder.mockRejectedValue(
          new FrameleafCloudError(MlAdmissionRefusal.CloudUnavailable, 404, 'Print order not found.'),
        );
        await sut.handleOrderSync();
        expect(printCloud.ackEvents).toHaveBeenCalledWith(['e1']);
      });
    });

    describe('store pickup crash recovery (FL-2519)', () => {
      const cloudOrderId = '55555555-5555-4555-8555-555555555555';
      const at = '2026-12-21T15:00:00.000Z';
      const store = {
        storeNumber: '1012',
        providerId: 'walgreens' as const,
        name: 'Walgreens #1012',
        address: '151 N State St',
        city: 'Chicago',
        state: 'IL',
        postcode: '60601',
        phone: '(312) 555-0142',
        distanceMiles: 0.6,
        hours: '7:00 AM – 10:00 PM',
        readyEstimate: 'Ready in about 1 hour',
      };
      const pickupDto = (expectedTotal: number) => ({
        items: [line],
        speedId: 'pickup_1hr' as const,
        providerId: 'walgreens' as const,
        fulfillmentMode: 'pickup' as const,
        pickupStore: store,
        consentAccepted: true,
        address: {
          name: 'Me',
          line1: store.address,
          line2: '',
          city: store.city,
          region: store.state,
          postcode: store.postcode,
          country: 'United States',
          countryCode: 'US',
          phone: '3125550199',
        },
        paymentToken: null,
        expectedTotal,
        idempotencyKey: KEY,
      });
      const slot = {
        index: 0,
        fileId: 'pickup-file-1',
        uploadUrl: 'https://uploads.frameleaf.app/pickup-file-1',
        method: 'PUT' as const,
        headers: { 'content-type': 'image/jpeg' },
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      };
      const pickupCloudStatus = (overrides: Record<string, unknown> = {}) => ({
        cloudOrderId,
        serverOrderId: ORDER,
        checkoutId: '66666666-6666-4666-8666-666666666666',
        providerId: 'walgreens' as const,
        fulfillmentMode: 'pickup' as const,
        checkoutMode: 'pay_in_store' as const,
        status: 'ordered',
        paymentStatus: 'pay_in_store',
        filesReady: false,
        labOrderId: null,
        pickupCode: 'WG-7742',
        pickupStore: store,
        currency: 'USD',
        totals: { subtotal: 650, shipping: 0, tax: 33, total: 683 },
        events: { ordered: at },
        tracking: null,
        problem: null,
        reprint: null,
        failureReason: null,
        submittedAt: null,
        arrivesFrom: null,
        arrivesTo: null,
        ...overrides,
      });

      let stored: PrintOrderRow | undefined;
      let printCloud: ReturnType<
        typeof linkedCloud<{
          createOrder: ReturnType<typeof vi.fn>;
          getOrder: ReturnType<typeof vi.fn>;
          uploadFile: ReturnType<typeof vi.fn>;
          submitFiles: ReturnType<typeof vi.fn>;
          pullEvents: ReturnType<typeof vi.fn>;
          ackEvents: ReturnType<typeof vi.fn>;
        }>
      >;

      beforeEach(() => {
        stored = undefined;
        printCloud = linkedCloud({
          createOrder: vi.fn().mockResolvedValue({
            cloudOrderId,
            checkoutId: '66666666-6666-4666-8666-666666666666',
            checkoutUrl: null,
            checkoutExpiresAt: '2026-12-22T00:00:00.000Z',
            providerId: 'walgreens',
            fulfillmentMode: 'pickup',
            checkoutMode: 'pay_in_store',
            status: 'ordered',
            paymentStatus: 'pay_in_store',
            currency: 'USD',
            totals: { subtotal: 650, shipping: 0, tax: 33, total: 683 },
            uploadSlots: [slot],
            pickupCode: 'WG-7742',
          }),
          getOrder: vi.fn().mockResolvedValue(pickupCloudStatus()),
          uploadFile: vi.fn().mockResolvedValue(undefined),
          submitFiles: vi.fn().mockResolvedValue(pickupCloudStatus({ status: 'printing', submittedAt: at })),
          pullEvents: vi.fn().mockResolvedValue([]),
          ackEvents: vi.fn().mockResolvedValue(undefined),
        });
        Object.assign(sut, { printCloud });

        prints.createOrder.mockImplementation((input) => {
          if (stored) return Promise.resolve({ order: stored, created: false });
          stored = orderRow({ ...input, payment: 'pending', paymentId: null, createdAt: new Date() });
          return Promise.resolve({ order: stored, created: true });
        });
        prints.getOrder.mockImplementation(() => Promise.resolve(stored));
        prints.getOrderByKey.mockImplementation(() => Promise.resolve(stored));
        prints.getOrders.mockImplementation(() => Promise.resolve(stored?.payment === 'paid' ? [stored] : []));
        prints.getPendingOrders.mockImplementation(() =>
          Promise.resolve(stored?.payment === 'pending' ? [stored] : []),
        );
        prints.updateOrder.mockImplementation((_id, patch) => {
          if (!stored) return Promise.resolve(undefined);
          stored = { ...stored, ...patch } as PrintOrderRow;
          return Promise.resolve(stored);
        });
        prints.setPayment.mockImplementation((_id, payment, paymentId = null) => {
          if (!stored || stored.payment === 'paid') return Promise.resolve(undefined);
          stored = { ...stored, payment, paymentId };
          return Promise.resolve(stored);
        });
        prints.getPreparingOrderIds.mockResolvedValue([]);
        prints.getOpenOrderIds.mockResolvedValue([]);
        prints.purgeUnpaidOrders.mockResolvedValue(undefined);
        prints.purgeTrashedProjects.mockResolvedValue([]);
        vi.spyOn(sut as unknown as { renderPhotoFile: () => Promise<string> }, 'renderPhotoFile').mockResolvedValue(
          '/tmp/pickup-1.jpg',
        );
      });

      const stopAfterSavingCloudPickupOrder = async () => {
        const pickupQuote = await sut.quote(auth, {
          items: [line],
          country: 'US',
          providerId: 'walgreens',
          fulfillmentMode: 'pickup',
        });
        // Simulate server stopping right after saving Cloud's pickup order and before markPaid runs.
        prints.setPayment.mockRejectedValueOnce(new Error('server stopped'));
        await expect(sut.createOrder(auth, pickupDto(pickupQuote.totals.total))).rejects.toThrow('server stopped');
        expect(stored).toMatchObject({ payment: 'pending', cloudOrderId, fulfilment: 'preparing' });
        expect(mocks.job.queue).not.toHaveBeenCalled();
        return pickupQuote;
      };

      it('settles a stopped pickup order on retry, lists it, and sends its files', async () => {
        const pickupQuote = await stopAfterSavingCloudPickupOrder();

        const retried = await sut.createOrder(auth, pickupDto(pickupQuote.totals.total));
        expect(retried.payment).toBe('paid');
        expect(retried.pickupCode).toBe('WG-7742');
        expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.PrintOrderRender, data: { id: ORDER } });

        const list = await sut.getOrders(auth);
        expect(list.orders.map((order) => order.id)).toEqual([ORDER]);

        await expect(sut.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Success);
        expect(printCloud.uploadFile).toHaveBeenCalledWith(slot, '/tmp/pickup-1.jpg');
        expect(printCloud.submitFiles).toHaveBeenCalledWith(ME, cloudOrderId, ['pickup-file-1']);
        expect(stored).toMatchObject({ payment: 'paid', fulfilment: 'submitted' });
      });

      it('settles a stopped pickup order via settlePendingOrders (getOrders / restart), lists it, and sends its files', async () => {
        await stopAfterSavingCloudPickupOrder();

        const list = await sut.getOrders(auth);
        expect(list.orders).toHaveLength(1);
        expect(list.orders[0]).toMatchObject({ id: ORDER, payment: 'paid', pickupCode: 'WG-7742' });
        expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.PrintOrderRender, data: { id: ORDER } });

        await expect(sut.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Success);
        expect(printCloud.uploadFile).toHaveBeenCalledWith(slot, '/tmp/pickup-1.jpg');
        expect(printCloud.submitFiles).toHaveBeenCalledWith(ME, cloudOrderId, ['pickup-file-1']);
        expect(stored).toMatchObject({ payment: 'paid', fulfilment: 'submitted' });
      });

      it('settles a stopped pickup order via applyCloudOrder when synced directly', async () => {
        await stopAfterSavingCloudPickupOrder();

        const synced = await sut.syncOrder(stored!);
        expect(synced).toMatchObject({ id: ORDER, payment: 'paid' });
        expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.PrintOrderRender, data: { id: ORDER } });
      });

      it('settles a stopped pickup order via pullCloudEvents even if cloudOrderId was not saved yet', async () => {
        stored = orderRow({ payment: 'pending', paymentId: null, cloudOrderId: null, createdAt: new Date() });
        printCloud.pullEvents.mockResolvedValue([
          {
            ...pickupCloudStatus(),
            id: 'evt-pickup-1',
            type: 'order.created',
            createdAt: at,
          },
        ]);

        await sut.handleOrderSync();
        expect(stored).toMatchObject({ payment: 'paid', cloudOrderId });
        expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.PrintOrderRender, data: { id: ORDER } });
        expect(printCloud.ackEvents).toHaveBeenCalledWith(['evt-pickup-1']);
      });

      it('marks a cancelled pay_in_store pickup order as failed instead of queueing its files', async () => {
        await stopAfterSavingCloudPickupOrder();
        printCloud.getOrder.mockResolvedValue(pickupCloudStatus({ status: 'cancelled' }));

        await sut.settlePendingOrders(ME);
        expect(stored).toMatchObject({ payment: 'failed' });
        expect(mocks.job.queue).not.toHaveBeenCalled();
      });
    });
  });
});
