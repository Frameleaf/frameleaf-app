import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthSession } from 'src/database.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { GALLERY_MAX_COPIES, GALLERY_MAX_LINES, GalleryPrintOrderCreateDto } from 'src/dtos/print-store.dto.js';
import { PhotographyWorkspaceRepository } from 'src/repositories/photography-workspace.repository.js';
import { type PriceListRow, PrintRepository } from 'src/repositories/print.repository.js';
import { PhotographyWorkflowService } from 'src/services/photography-workflow.service.js';
import { PrintStoreService } from 'src/services/print-store.service.js';
import { PrintService } from 'src/services/print.service.js';
import { FrameleafEnvironment } from 'src/utils/environment-values.js';
import { envData, mockEnvData } from 'test/repositories/config.repository.mock.js';
import { AutoMocked, ServiceMocks, automock, newTestService } from 'test/utils.js';

const STUDIO = '6c1d0e2f-0000-4000-8000-000000000001';
const SHOOT = '6c1d0e2f-0000-4000-8000-0000000000a1';
const LIST = '6c1d0e2f-0000-4000-8000-0000000000c1';
const CAPTURE = '6c1d0e2f-0000-4000-8000-0000000000d1';
const ASSET = '6c1d0e2f-0000-4000-8000-0000000000e1';
const TOKEN = 'a'.repeat(64);
const KEY = '6c1d0e2f-0000-4000-8000-0000000000b2';

const auth: AuthDto = {
  user: {
    id: STUDIO,
    name: 'Studio',
    email: 's@example.com',
    isAdmin: false,
    quotaSizeInBytes: null,
    quotaUsageInBytes: 0,
  },
  session: { id: 'session', hasElevatedPermission: false } as AuthSession,
};
const list = (overrides: Partial<PriceListRow> = {}): PriceListRow => ({
  id: LIST,
  ownerId: STUDIO,
  name: 'Standard',
  isDefault: true,
  defaultMarkup: { type: 'percent', value: 100 },
  rounding: 'none',
  off: ['canvas:30x30'],
  markups: {},
  currency: 'CAD',
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides,
});
const address = {
  name: 'Client',
  line1: '1 Main St',
  line2: '',
  city: 'Calgary',
  region: 'AB',
  postcode: 'T2P 1A1',
  country: 'Canada',
  phone: '',
};

describe(PrintStoreService.name, () => {
  let sut: PrintStoreService;
  let mocks: ServiceMocks;
  let prints: AutoMocked<PrintRepository>;
  let workspace: AutoMocked<PhotographyWorkspaceRepository>;
  let printService: PrintService;
  const workflow = { printableCaptures: vi.fn() };

  beforeEach(() => {
    ({ sut, mocks } = newTestService(PrintStoreService));
    prints = automock(PrintRepository, { args: [{} as never] });
    workspace = automock(PhotographyWorkspaceRepository, { args: [{} as never] });
    let printServiceMocks: ServiceMocks;
    ({ sut: printService, mocks: printServiceMocks } = newTestService(PrintService));
    const testingEnv = mockEnvData({
      environment: FrameleafEnvironment.Testing,
      frameleafCloud: { ...envData.frameleafCloud, url: 'https://account.frameleaf.app' },
    });
    mocks.config.getEnv.mockReturnValue(testingEnv);
    printServiceMocks.config.getEnv.mockReturnValue(testingEnv);
    Object.assign(printService, { printRepository: prints });
    Object.assign(sut, {
      printRepository: prints,
      workspace,
      workflow: workflow as unknown as PhotographyWorkflowService,
      prints: printService,
    });
    workflow.printableCaptures.mockResolvedValue({
      ownerId: STUDIO,
      shootId: SHOOT,
      title: 'Wedding',
      recipient: { id: 'r', name: 'Client' },
      photos: [{ captureId: CAPTURE, number: 1, assetId: ASSET, revisionId: null }],
    });
    prints.getStoreSettings.mockResolvedValue({ enabled: true, shoots: {} });
    prints.getOrderByKey.mockResolvedValue(undefined);
    prints.getPriceLists.mockResolvedValue([list()]);
    prints.getAssetFacts.mockResolvedValue([
      {
        id: ASSET,
        ownerId: STUDIO,
        isVideo: false,
        width: 6000,
        height: 4000,
        locked: false,
        partnerCopy: false,
        trashed: false,
        revisionId: null,
        editPending: false,
        title: 'A',
      },
    ]);
    const row = (order: object) => ({
      ...order,
      id: '6c1d0e2f-0000-4000-8000-0000000000f1',
      cloudOrderId: null,
      status: 'ordered',
      fulfilment: 'preparing',
      failure: null,
      payment: 'pending',
      paymentId: null,
      events: {},
      tracking: null,
      problem: null,
      reprint: null,
      submittedAt: null,
      createdAt: new Date('2026-12-10T15:00:00Z'),
      updatedAt: new Date('2026-12-10T15:00:00Z'),
    });
    let stored: ReturnType<typeof row> | undefined;
    prints.createOrder.mockImplementation((order) => {
      stored = row(order);
      return Promise.resolve({ order: stored as never, created: true });
    });
    prints.updateOrder.mockImplementation((_id, patch) => Promise.resolve({ ...stored, ...patch } as never));
    prints.setPayment.mockImplementation((_id, payment, paymentId) =>
      Promise.resolve({ ...stored, payment, paymentId: paymentId ?? null } as never),
    );
    mocks.systemMetadata.get.mockResolvedValue({
      status: 'linked',
      instanceId: 'inst-1',
      cloudUrl: 'https://account.frameleaf.app',
    } as never);
  });

  describe('gallery products', () => {
    it('shows the client price only, without items the list turns off', async () => {
      const products = await sut.getProducts(SHOOT, TOKEN);
      expect(products.available).toBe(true);
      const json = JSON.stringify(products);
      for (const secret of ['cost', 'fee', 'markup', 'profit', 'earnings', 'margin'])
        expect(json).not.toContain(secret);
      const prints4x6 = products.products.find((product) => product.id === 'prints')!.sizes[0];
      expect(prints4x6.options[0].price).toBe(98);
      expect(products.products.find((product) => product.id === 'canvas')!.sizes.map((size) => size.id)).not.toContain(
        '30x30',
      );
    });

    it('sells nothing when the store is off, or the shoot sells no prints', async () => {
      prints.getStoreSettings.mockResolvedValue({ enabled: false, shoots: {} });
      expect((await sut.getProducts(SHOOT, TOKEN)).available).toBe(false);
      prints.getStoreSettings.mockResolvedValue({ enabled: true, shoots: { [SHOOT]: null } });
      expect((await sut.getProducts(SHOOT, TOKEN)).products).toEqual([]);
    });
  });

  describe('gallery orders', () => {
    const dto = {
      items: [{ captureId: CAPTURE, productId: 'prints', sizeId: '10x15', optionId: 'matte', quantity: 3 }],
      speedId: 'standard' as const,
      address,
      email: 'client@example.com',
      paymentToken: 'sandbox-paid',
      expectedTotal: 1169,
      idempotencyKey: KEY,
    };

    it('caps lines and copies on the public route', () => {
      const parse = (items: unknown[]) => GalleryPrintOrderCreateDto.schema.safeParse({ ...dto, items }).success;
      expect(parse(Array.from({ length: GALLERY_MAX_LINES }, () => dto.items[0]))).toBe(true);
      expect(parse(Array.from({ length: GALLERY_MAX_LINES + 1 }, () => dto.items[0]))).toBe(false);
      expect(parse([{ ...dto.items[0], quantity: GALLERY_MAX_COPIES + 1 }])).toBe(false);
    });

    it('counts and records a client’s order in one locked step, refusing past the hourly limit', async () => {
      await sut.createOrder(SHOOT, TOKEN, dto);
      // the repository counts and inserts under one advisory lock on studio, shoot and client
      expect(prints.createOrder).toHaveBeenCalledWith(expect.objectContaining({ shootId: SHOOT }), {
        recipientId: 'r',
        max: 5,
        since: expect.any(Date),
      });
      prints.createOrder.mockResolvedValue({ limited: true });
      await expect(sut.createOrder(SHOOT, TOKEN, { ...dto, idempotencyKey: SHOOT })).rejects.toMatchObject({
        status: 429,
      });
    });

    it('declines an order with no payment token', async () => {
      await expect(sut.createOrder(SHOOT, TOKEN, { ...dto, paymentToken: null })).rejects.toMatchObject({
        status: 402,
      });
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('works the prices out on the server and keeps the split for the studio', async () => {
      const order = await sut.createOrder(SHOOT, TOKEN, dto);
      // 10 × 15 lustre 49 + matte 20 = 69 lab cost, doubled = 138 each
      expect(order.items[0].unitPrice).toBe(138);
      expect(order.totals.subtotal).toBe(414);
      const stored = prints.createOrder.mock.calls[0][0];
      expect(stored.totals).toMatchObject({ subtotal: 414, cost: 207, fee: 21, earnings: 186 });
      expect(stored.totals.cost! + stored.totals.fee! + stored.totals.earnings!).toBe(stored.totals.subtotal);
      expect(stored).toMatchObject({
        shootId: SHOOT,
        client: { name: 'Client', email: 'client@example.com', recipientId: 'r' },
      });
      expect(JSON.stringify(order)).not.toMatch(/cost|fee|earnings/);
    });

    it('refuses photos the client can’t see, items turned off and Locked photos', async () => {
      await expect(
        sut.createOrder(SHOOT, TOKEN, { ...dto, items: [{ ...dto.items[0], captureId: ASSET }] }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        sut.createOrder(SHOOT, TOKEN, {
          ...dto,
          items: [{ ...dto.items[0], productId: 'canvas', sizeId: '30x30', optionId: undefined }],
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      prints.getAssetFacts.mockResolvedValue([
        {
          id: ASSET,
          ownerId: STUDIO,
          isVideo: false,
          width: 6000,
          height: 4000,
          locked: true,
          partnerCopy: false,
          trashed: false,
          revisionId: null,
          editPending: false,
          title: 'A',
        },
      ]);
      await expect(sut.createOrder(SHOOT, TOKEN, dto)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses when the gallery sells no prints, or the server is not linked or revoked', async () => {
      prints.getStoreSettings.mockResolvedValue({ enabled: false, shoots: {} });
      await expect(sut.createOrder(SHOOT, TOKEN, dto)).rejects.toBeInstanceOf(ForbiddenException);
      prints.getStoreSettings.mockResolvedValue({ enabled: true, shoots: {} });
      mocks.systemMetadata.get.mockResolvedValue(null);
      await expect(sut.createOrder(SHOOT, TOKEN, dto)).rejects.toBeInstanceOf(ConflictException);
      mocks.systemMetadata.get.mockResolvedValue({
        status: 'revoked',
        instanceId: 'inst-1',
        cloudUrl: 'https://account.frameleaf.app',
      } as never);
      await expect(sut.createOrder(SHOOT, TOKEN, dto)).rejects.toBeInstanceOf(ConflictException);
    });

    it('rejects sandbox Clients Print Store orders in Production', async () => {
      mocks.config.getEnv.mockReturnValue(
        mockEnvData({
          environment: FrameleafEnvironment.Production,
          frameleafCloud: { ...envData.frameleafCloud, url: 'https://account.frameleaf.app' },
        }),
      );
      await expect(sut.createOrder(SHOOT, TOKEN, dto)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('studio', () => {
    it('makes the first list the default and checks item keys', async () => {
      prints.getPriceLists.mockResolvedValue([]);
      prints.savePriceList.mockResolvedValue(list());
      await sut.createPriceList(auth, {
        name: 'Standard',
        isDefault: false,
        defaultMarkup: { type: 'percent', value: 100 },
        rounding: 'none',
        off: [],
        markups: {},
      });
      expect(prints.savePriceList).toHaveBeenCalledWith(STUDIO, expect.objectContaining({ isDefault: true }), 'CAD');
      await expect(
        sut.createPriceList(auth, {
          name: 'Bad',
          isDefault: false,
          defaultMarkup: { type: 'percent', value: 100 },
          rounding: 'none',
          off: ['nope:1'],
          markups: {},
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('keeps the default until another list takes over', async () => {
      prints.getPriceLists.mockResolvedValue([list(), list({ id: 'other', isDefault: false })]);
      await expect(sut.deletePriceList(auth, LIST)).rejects.toBeInstanceOf(ConflictException);
    });

    it('sums store orders into earnings', async () => {
      const summary = { orders: 2, sales: 2500, cost: 1250, fee: 125, earnings: 1125 };
      prints.getStoreSummary.mockResolvedValue(summary);
      prints.getStoreOrders.mockResolvedValue([]);
      workspace.get.mockResolvedValue({ value: { shoots: [] }, updateId: 'u' } as never);
      expect((await sut.getOrders(auth)).summary).toEqual(summary);
    });
  });
});
