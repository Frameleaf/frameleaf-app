import { BadRequestException, ConflictException, ForbiddenException, HttpException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthSession } from 'src/database.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { JobName, JobStatus } from 'src/enum.js';
import { type PrintAssetFacts, type PrintOrderRow, PrintRepository } from 'src/repositories/print.repository.js';
import { PrintService, mapPrintOrder } from 'src/services/print.service.js';
import { AutoMocked, ServiceMocks, automock, newTestService } from 'test/utils.js';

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
    mocks.systemMetadata.get.mockResolvedValue({ cloudUserId: 'x' } as never);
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

  describe('createOrder', () => {
    const dto = {
      items: [line],
      speedId: 'standard' as const,
      address,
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
        expect(prints.updateOrder).toHaveBeenLastCalledWith(ORDER, expect.objectContaining({ fulfilment: 'failed' }));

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
      expect(prints.updateOrder).toHaveBeenLastCalledWith(ORDER, expect.objectContaining({ fulfilment: 'failed' }));

      // nor is it printed from the small picture a camera keeps inside a RAW file
      prints.getPrintSource.mockResolvedValue({ path: '/library/does-not-exist.dng', revisionId: null });
      mocks.media.renderRaw.mockResolvedValue({ rung: 'preview', buffer: Buffer.alloc(0) });
      await expect(sut.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Failed);
      expect(prints.updateOrder).toHaveBeenLastCalledWith(
        ORDER,
        expect.objectContaining({ fulfilment: 'failed', failure: expect.stringContaining('RAW') }),
      );
    });
  });

  it('tries an order again when something other than the order itself went wrong, for a few days', async () => {
    prints.getOrder.mockResolvedValue(orderRow({ createdAt: new Date() }));
    vi.spyOn(sut.lab, 'submit').mockRejectedValue(new Error('The lab did not answer'));
    mocks.user.get.mockResolvedValue(undefined);
    await expect(sut.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Failed);
    expect(prints.updateOrder).not.toHaveBeenCalled();

    prints.getOrder.mockResolvedValue(orderRow({ createdAt: new Date(Date.now() - 4 * 86_400_000) }));
    await expect(sut.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Failed);
    expect(prints.updateOrder).toHaveBeenCalledWith(ORDER, expect.objectContaining({ fulfilment: 'failed' }));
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
      const printCloud = {
        link: vi.fn().mockResolvedValue({ cloudUrl: 'https://account.frameleaf.app', instanceId: 'inst-1' }),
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
          totals: { subtotal: 192, shipping: 521, tax: 57, total: 770 },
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
          totals: { subtotal: 192, shipping: 521, tax: 57, total: 770 },
          events: { ordered: '2026-12-21T15:00:00.000Z' },
          tracking: null,
          problem: null,
          reprint: null,
          failureReason: null,
          submittedAt: null,
          arrivesFrom: null,
          arrivesTo: null,
        }),
      };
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
  });
});
