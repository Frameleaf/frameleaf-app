import { ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MlAdmissionRefusal, SystemMetadataKey } from 'src/enum.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { FrameleafCloudRepository } from 'src/repositories/frameleaf-cloud.repository.js';
import { InstanceIdentityRepository } from 'src/repositories/instance-identity.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import {
  type CloudPrintUploadSlot,
  PrintCloudService,
  PrintUploadHttpError,
  timelineSchema,
} from 'src/services/print-cloud.service.js';
import { FrameleafEnvironment } from 'src/utils/environment-values.js';
import { FrameleafCloudError } from 'src/utils/frameleaf-cloud.js';
import { envData, mockEnvData } from 'test/repositories/config.repository.mock.js';

const CLOUD_URL = 'https://account.frameleaf.cloud';
const INSTANCE_ID = 'inst-1234';
const OWNER_ID = '5b1c0d2e-0000-4000-8000-000000000001';

describe(PrintCloudService.name, () => {
  let sut: PrintCloudService;
  let configRepository: { getEnv: ReturnType<typeof vi.fn> };
  let databaseRepository: { withLock: ReturnType<typeof vi.fn> };
  let systemMetadataRepository: {
    get: ReturnType<typeof vi.fn<(key: SystemMetadataKey) => Promise<unknown>>>;
    set: ReturnType<typeof vi.fn>;
  };
  let instanceIdentityRepository: { loadOrCreate: ReturnType<typeof vi.fn>; currentSigner: ReturnType<typeof vi.fn> };
  let frameleafCloudRepository: {
    discovery: ReturnType<typeof vi.fn>;
    accessToken: ReturnType<typeof vi.fn>;
    requestJson: ReturnType<typeof vi.fn>;
    requestBytes: ReturnType<typeof vi.fn>;
  };
  let logger: LoggingRepository;

  const setEnv = (environment: FrameleafEnvironment, url: string | null = CLOUD_URL) => {
    configRepository.getEnv.mockReturnValue(
      mockEnvData({
        environment,
        frameleafCloud: { ...envData.frameleafCloud, url, identityDir: '/tmp/frameleaf-test-identity' },
      }),
    );
  };

  const setLinked = (status: 'linked' | 'unlinked' | 'revoked' | 'pending' = 'linked', cloudUrl = CLOUD_URL) => {
    systemMetadataRepository.get.mockImplementation((key: SystemMetadataKey) => {
      if (key === SystemMetadataKey.FrameleafCloudLink) {
        return Promise.resolve({ status, instanceId: INSTANCE_ID, cloudUrl });
      }
      if (key === SystemMetadataKey.FrameleafInstance) {
        return Promise.resolve({ kid: 'k1', instanceId: INSTANCE_ID });
      }
      return Promise.resolve(null);
    });
  };

  beforeEach(() => {
    configRepository = { getEnv: vi.fn() };
    databaseRepository = { withLock: vi.fn((_lock, fn: () => unknown) => fn()) };
    systemMetadataRepository = { get: vi.fn(), set: vi.fn().mockResolvedValue(undefined) };
    instanceIdentityRepository = {
      loadOrCreate: vi.fn().mockResolvedValue({ kid: 'k1', instanceId: INSTANCE_ID }),
      currentSigner: vi.fn().mockReturnValue({ kid: 'k1', sign: () => 'sig' }),
    };
    frameleafCloudRepository = {
      discovery: vi.fn().mockResolvedValue({ api: 'https://api.frameleaf.cloud/' }),
      accessToken: vi.fn().mockResolvedValue({ accessToken: 'tok', signer: { kid: 'k1' } }),
      requestJson: vi.fn(),
      requestBytes: vi.fn(),
    };
    logger = LoggingRepository.create();

    setEnv(FrameleafEnvironment.Production, CLOUD_URL);
    setLinked('linked');

    sut = new PrintCloudService(
      configRepository as unknown as ConfigRepository,
      databaseRepository as unknown as DatabaseRepository,
      systemMetadataRepository as unknown as SystemMetadataRepository,
      instanceIdentityRepository as unknown as InstanceIdentityRepository,
      frameleafCloudRepository as unknown as FrameleafCloudRepository,
      logger,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('link', () => {
    it('returns cloudUrl and instanceId only when link status is linked and matches configured cloudUrl', async () => {
      await expect(sut.link()).resolves.toEqual({ cloudUrl: CLOUD_URL, instanceId: INSTANCE_ID });

      for (const status of ['unlinked', 'revoked', 'pending'] as const) {
        setLinked(status);
        await expect(sut.link()).resolves.toBeNull();
      }

      setLinked('linked', 'https://other.frameleaf.cloud');
      await expect(sut.link()).resolves.toBeNull();
    });
  });

  describe('reportCannotSupply', () => {
    const refused = (status: number | null, reason?: string) =>
      new FrameleafCloudError(MlAdmissionRefusal.CloudUnavailable, status, 'no', {
        code: 'forbidden',
        message: 'no',
        retryable: false,
        refusal: null,
        detail: null,
        data: reason ? { reason } : null,
        requestId: null,
      });

    it('reports the order as its owner', async () => {
      frameleafCloudRepository.requestJson.mockResolvedValue({ status: 'refunded', events: { voucherCents: 5 } });
      await expect(sut.reportCannotSupply(OWNER_ID, 'order-1')).resolves.toBe('settled');
      expect(frameleafCloudRepository.requestJson).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          method: 'POST',
          url: 'https://api.frameleaf.cloud/v1/instance/prints/orders/order-1/cannot-supply',
          headers: { 'X-Frameleaf-User-Fingerprint': expect.any(String) },
        }),
      );
    });

    it.each([
      ['the lab has the order', refused(409, 'submitted'), 'submitted'],
      ['the lab refused it', refused(409, 'lab-failed'), 'settled'],
      ['it is on its way to the lab', refused(409, 'submitting'), 'later'],
      ['Cloud is unreachable', refused(null), 'later'],
      ['the refund failed', refused(503), 'later'],
      ['Cloud does not have this call yet', refused(404), 'later'],
      ['something else went wrong', new Error('socket hang up'), 'later'],
    ])('when %s', async (_, error, outcome) => {
      frameleafCloudRepository.requestJson.mockRejectedValue(error);
      await expect(sut.reportCannotSupply(OWNER_ID, 'order-1')).resolves.toBe(outcome);
    });

    it('waits while this server is not linked', async () => {
      setLinked('unlinked');
      await expect(sut.reportCannotSupply(OWNER_ID, 'order-1')).resolves.toBe('later');
      expect(frameleafCloudRepository.requestJson).not.toHaveBeenCalled();
    });
  });

  describe('request normalization & DPoP', () => {
    it('strips trailing slashes from discovery.api before requesting accessToken and calling requestJson', async () => {
      frameleafCloudRepository.discovery.mockResolvedValue({ api: 'https://api.frameleaf.cloud///' });
      frameleafCloudRepository.requestJson.mockResolvedValue({ events: [] });

      await sut.pullEvents();

      expect(frameleafCloudRepository.accessToken).toHaveBeenCalledWith(
        { api: 'https://api.frameleaf.cloud///' },
        INSTANCE_ID,
        'https://api.frameleaf.cloud',
        expect.anything(),
      );
      expect(frameleafCloudRepository.requestJson).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          url: 'https://api.frameleaf.cloud/v1/instance/prints/events',
          dpop: { accessToken: 'tok', signer: { kid: 'k1' } },
        }),
      );
    });

    it('reads an order paid with a voucher, whose timeline also holds an amount', () => {
      const timeline = { ordered: '2026-12-01T00:00:00.000Z', voucherDiscountCents: 500 };
      expect(timelineSchema.parse(timeline)).toEqual({ ordered: '2026-12-01T00:00:00.000Z' });
    });

    it('skips network call on ackEvents when ids is empty', async () => {
      await sut.ackEvents([]);
      expect(frameleafCloudRepository.requestJson).not.toHaveBeenCalled();

      frameleafCloudRepository.requestJson.mockResolvedValue({});
      await sut.ackEvents(['ev-1']);
      expect(frameleafCloudRepository.requestJson).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          method: 'POST',
          url: 'https://api.frameleaf.cloud/v1/instance/prints/events/ack',
          body: { ids: ['ev-1'] },
        }),
      );
    });
  });

  describe('catalogue and quote', () => {
    const body = {
      countryCode: 'CA',
      providerId: 'delivery' as const,
      fulfillmentMode: 'delivery' as const,
      speedId: 'standard',
      items: [{ productId: 'prints', sizeId: '13x18', optionId: 'lustre', quantity: 1 }],
    };
    const quote = {
      currency: 'CAD',
      arrivesFrom: '2027-01-08',
      arrivesTo: '2027-01-13',
      lines: [{ unitPrice: 325, available: true }],
      totals: { subtotal: 325, shipping: 899, tax: 61, total: 1285 },
    };

    const picture = { id: 'mug-1', url: 'https://elsewhere.example/mug-1', sha256: '', place: null };
    const mug = {
      id: 'mug',
      category: 'mugs',
      name: 'Mug',
      blurb: '',
      designer: 'wrap',
      fileKind: 'png',
      options: [{ id: 'colour', label: 'Colour', values: [{ id: 'white', label: 'White', hex: '#ffffff' }] }],
      variants: [
        {
          id: 'mug-white',
          options: { colour: 'white' },
          price: 1900,
          minQuantity: 1,
          areas: [{ id: 'wrap', widthMm: 200, heightMm: 90, bleedMm: 0, safeMm: 3, shape: 'rect', pages: 1 }],
          pictureId: 'mug-1',
        },
      ],
      pictures: [{ ...picture, sha256: 'a'.repeat(64) }],
    };
    const shop = {
      countryCode: 'CA',
      currency: 'CAD',
      unitSystem: 'metric',
      countries: [],
      categories: [{ id: 'mugs', name: 'Mugs' }],
      products: [mug, { ...mug, id: 'hologram', designer: 'hologram' }],
    };

    it('keeps a country’s store, without the kinds of product this version can’t make', async () => {
      frameleafCloudRepository.requestJson.mockImplementation((schema) => Promise.resolve(schema.parse(shop)) as never);
      const store = await sut.store('CA');
      expect(store.products).toEqual([mug]);
      await sut.store('CA');
      expect(frameleafCloudRepository.requestJson).toHaveBeenCalledOnce();
      expect(frameleafCloudRepository.requestJson.mock.calls[0][1]).toMatchObject({
        url: 'https://api.frameleaf.cloud/v1/instance/prints/store?country=CA',
      });
    });

    it('fetches a picture once, from Cloud’s own address, and refuses another than Cloud described', async () => {
      const bytes = Buffer.from('a picture');
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      frameleafCloudRepository.requestBytes.mockResolvedValue(bytes);
      await expect(sut.storePicture({ ...picture, sha256 })).resolves.toEqual(bytes);
      await sut.storePicture({ ...picture, sha256 });
      expect(frameleafCloudRepository.requestBytes).toHaveBeenCalledOnce();
      expect(frameleafCloudRepository.requestBytes.mock.calls[0][0]).toMatchObject({
        url: 'https://api.frameleaf.cloud/v1/instance/prints/store/pictures/mug-1',
      });
      await expect(sut.storePicture({ ...picture, sha256: 'b'.repeat(64) })).rejects.toThrow('another picture');
    });

    it('keeps a country’s catalogue for five minutes', async () => {
      vi.useFakeTimers();
      const stock = {
        countryName: 'Canada',
        unitSystem: 'metric',
        currency: 'CAD',
        taxRate: 0.05,
        providers: [],
        countries: [],
        products: [],
        shippingSpeeds: [],
        bookSizes: [
          {
            id: '28x21',
            label: '28 × 21 cm',
            softPrice: null,
            hardPrice: 6100,
            extraPagePrice: 80,
            fullPagePixels: 1650,
            page: { width: 28, height: 21 },
          },
        ],
        bookPages: { min: 24, max: 120, step: 2, included: 26 },
        calendarSizes: [],
      };
      frameleafCloudRepository.requestJson.mockResolvedValue(stock);
      await expect(sut.catalogue('CA')).resolves.toEqual(stock);
      await sut.catalogue('CA');
      expect(frameleafCloudRepository.requestJson).toHaveBeenCalledOnce();
      expect(frameleafCloudRepository.requestJson.mock.calls[0][1]).toMatchObject({
        url: 'https://api.frameleaf.cloud/v1/instance/prints/catalogue?country=CA',
      });
      await sut.catalogue('US');
      vi.advanceTimersByTime(5 * 60_000);
      await sut.catalogue('CA');
      expect(frameleafCloudRepository.requestJson).toHaveBeenCalledTimes(3);
      vi.useRealTimers();
    });

    it('asks Cloud for addresses in the body, so none is in a URL', async () => {
      const search = { input: '151 N State', countryCode: 'US', sessionToken: '0123456789abcdef' };
      const suggestions = [{ id: 'a1', title: '151 N State St', detail: 'Chicago, IL' }];
      frameleafCloudRepository.requestJson.mockResolvedValue({ suggestions });
      await expect(sut.searchAddresses(search)).resolves.toEqual({ suggestions });
      expect(frameleafCloudRepository.requestJson.mock.calls[0][1]).toMatchObject({
        url: 'https://api.frameleaf.cloud/v1/instance/prints/addresses/search',
        method: 'POST',
        body: search,
      });
    });

    it('asks Cloud for a quote, and refuses one that misses a line', async () => {
      frameleafCloudRepository.requestJson.mockResolvedValue(quote);
      await expect(sut.quote(body)).resolves.toEqual(quote);
      expect(frameleafCloudRepository.requestJson.mock.calls[0][1]).toMatchObject({
        method: 'POST',
        url: 'https://api.frameleaf.cloud/v1/instance/prints/quotes',
      });
      frameleafCloudRepository.requestJson.mockResolvedValue({ ...quote, lines: [] });
      await expect(sut.quote(body)).rejects.toBeInstanceOf(ServiceUnavailableException);
    });
  });

  describe('createOrder checkoutUrl validation', () => {
    const baseResponse = {
      cloudOrderId: '11111111-1111-4111-8111-111111111111',
      checkoutId: '22222222-2222-4222-8222-222222222222',
      checkoutUrl: 'https://account.frameleaf.cloud/store?printCheckout=22222222',
      checkoutExpiresAt: '2026-12-22T00:00:00.000Z',
      providerId: 'delivery',
      fulfillmentMode: 'delivery',
      checkoutMode: 'cloud_store',
      status: 'awaiting_payment',
      paymentStatus: 'pending',
      currency: 'USD',
      totals: { subtotal: 100, shipping: 500, tax: 42, total: 642 },
      uploadSlots: [],
    };

    it('accepts a valid Frameleaf Cloud checkoutUrl', async () => {
      frameleafCloudRepository.requestJson.mockResolvedValue(baseResponse);
      const res = await sut.createOrder(OWNER_ID, { serverOrderId: 'o1' });
      expect(res.checkoutUrl).toBe(baseResponse.checkoutUrl);
    });

    it('rejects javascript: and off-origin checkoutUrl values', async () => {
      frameleafCloudRepository.requestJson.mockResolvedValueOnce({
        ...baseResponse,
        checkoutUrl: 'javascript:alert(1)',
      });
      await expect(sut.createOrder(OWNER_ID, { serverOrderId: 'o1' })).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );

      frameleafCloudRepository.requestJson.mockResolvedValueOnce({
        ...baseResponse,
        checkoutUrl: 'https://evil.example/store?printCheckout=22222222',
      });
      await expect(sut.createOrder(OWNER_ID, { serverOrderId: 'o1' })).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });
  });

  describe('searchStores', () => {
    it('throws ServiceUnavailableException on Cloud failure when linked instead of returning fake sandbox stores', async () => {
      frameleafCloudRepository.requestJson.mockRejectedValue(new Error('cloud down'));
      await expect(sut.searchStores({ countryCode: 'US', postcode: '60601' })).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });

    it('throws ServiceUnavailableException when unlinked in Production', async () => {
      setEnv(FrameleafEnvironment.Production, CLOUD_URL);
      setLinked('unlinked');
      await expect(sut.searchStores({ countryCode: 'US', postcode: '60601' })).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });

    it('returns sandbox stores when unlinked in Testing environment', async () => {
      setEnv(FrameleafEnvironment.Testing, CLOUD_URL);
      setLinked('unlinked');
      const res = await sut.searchStores({ countryCode: 'US', postcode: '98101' });
      expect(res.sandbox).toBe(true);
      expect(res.stores.length).toBeGreaterThan(0);
    });
  });

  describe('uploadFile', () => {
    const slot = (uploadUrl: string): CloudPrintUploadSlot => ({
      index: 0,
      fileId: 'file-1',
      uploadUrl,
      method: 'PUT',
      headers: { 'content-type': 'image/jpeg' },
      expiresAt: '2026-12-23T00:00:00.000Z',
    });

    it('refuses off-origin uploadUrl before calling fetch', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      await expect(sut.uploadFile(slot('https://evil.example/upload'), '/tmp/missing.jpg')).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('streams the file with content-length, cancels response body, and raises PrintUploadHttpError on HTTP error', async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'frameleaf-print-upload-'));
      const filePath = path.join(dir, 'print.jpg');
      await writeFile(filePath, Buffer.from('hello-print-bytes'));
      try {
        const cancelOk = vi.fn().mockResolvedValue(undefined);
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
          ok: true,
          status: 200,
          body: { cancel: cancelOk },
        } as unknown as Response);

        await sut.uploadFile(slot('https://uploads.frameleaf.cloud/slot-1'), filePath);

        expect(fetchSpy).toHaveBeenCalledWith(
          'https://uploads.frameleaf.cloud/slot-1',
          expect.objectContaining({
            method: 'PUT',
            redirect: 'error',
            headers: expect.objectContaining({
              'content-type': 'image/jpeg',
              'content-length': String('hello-print-bytes'.length),
            }),
          }),
        );
        expect(cancelOk).toHaveBeenCalledOnce();

        const cancelErr = vi.fn().mockResolvedValue(undefined);
        fetchSpy.mockResolvedValueOnce({
          ok: false,
          status: 403,
          body: { cancel: cancelErr },
        } as unknown as Response);

        await expect(sut.uploadFile(slot('https://uploads.frameleaf.cloud/slot-1'), filePath)).rejects.toMatchObject({
          name: PrintUploadHttpError.name,
          status: 403,
        });
        expect(cancelErr).toHaveBeenCalledOnce();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  describe('refreshUploadSlots', () => {
    it('requests fresh upload slots for an order', async () => {
      const refreshed: CloudPrintUploadSlot[] = [
        {
          index: 0,
          fileId: 'file-fresh',
          uploadUrl: 'https://uploads.frameleaf.cloud/fresh-0',
          method: 'PUT',
          headers: { 'content-type': 'image/jpeg' },
          expiresAt: '2026-12-25T00:00:00.000Z',
        },
      ];
      frameleafCloudRepository.requestJson.mockResolvedValue({ uploadSlots: refreshed });

      await expect(sut.refreshUploadSlots(OWNER_ID, 'cloud-1')).resolves.toEqual(refreshed);
      expect(frameleafCloudRepository.requestJson).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          method: 'POST',
          url: 'https://api.frameleaf.cloud/v1/instance/prints/orders/cloud-1/upload-slots',
        }),
      );
    });
  });
});
