import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import z from 'zod';
import type { PrintPickupStore } from 'src/utils/print-lab.js';
import {
  type PrintAddressLookupDto,
  PrintAddressLookupResponseSchema,
  type PrintAddressSearchDto,
  PrintAddressSearchResponseSchema,
  type PrintStock,
  PrintStockSchema,
} from 'src/dtos/print.dto.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { FrameleafCloudRepository } from 'src/repositories/frameleaf-cloud.repository.js';
import { InstanceIdentityRepository } from 'src/repositories/instance-identity.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { FrameleafEnvironment } from 'src/utils/environment-values.js';
import { loadInstanceIdentity, readCloudLink } from 'src/utils/frameleaf-cloud-gateway.js';
import { FrameleafCloudError, cloudAddressProblem } from 'src/utils/frameleaf-cloud.js';

const BASE = '/v1/instance/prints';
/** Cloud's list of products changes with its releases; the prices people pay come from a quote, which is never kept. */
const CATALOGUE_KEEP_MS = 5 * 60_000;
/** About 400 kB today for the variants of every product. */
const STORE_MAX_BYTES = 8 * 1024 * 1024;
const PICTURE_MAX_BYTES = 2 * 1024 * 1024;
/** 10-minute transfer ceiling matching Frameleaf Cloud ML uploads for large photo-book PDFs. */
export const PRINT_UPLOAD_TIMEOUT_MS = 10 * 60_000;

export class PrintUploadHttpError extends Error {
  constructor(
    readonly status: number,
    message = `Print file upload failed with HTTP ${status}`,
  ) {
    super(message);
    this.name = 'PrintUploadHttpError';
  }
}

const pickupStoreSchema = z.object({
  storeNumber: z.string(),
  providerId: z.literal('walgreens').default('walgreens'),
  name: z.string(),
  address: z.string(),
  city: z.string(),
  state: z.string(),
  postcode: z.string(),
  phone: z.string().default(''),
  distanceMiles: z.number().nullable().default(null),
  hours: z.string().default(''),
  readyEstimate: z.string().default('Ready in about 1 hour'),
});

const storeSearchSchema = z.object({
  providerId: z.literal('walgreens'),
  sandbox: z.boolean(),
  stores: z.array(pickupStoreSchema),
});

const uploadSlotSchema = z.object({
  index: z.number().int(),
  fileId: z.string(),
  uploadUrl: z.string(),
  method: z.enum(['PUT', 'POST']),
  headers: z.record(z.string(), z.string()),
  expiresAt: z.string(),
});

const totalsSchema = z.object({
  subtotal: z.number().int(),
  shipping: z.number().int(),
  tax: z.number().int(),
  total: z.number().int(),
});

const quoteResponseSchema = z.object({
  currency: z.string(),
  arrivesFrom: z.string(),
  arrivesTo: z.string(),
  lines: z.array(z.object({ unitPrice: z.number().int(), available: z.boolean() })),
  totals: totalsSchema,
});

const orderCreateResponseSchema = z.object({
  cloudOrderId: z.string(),
  checkoutId: z.string(),
  checkoutUrl: z.string().nullable(),
  checkoutExpiresAt: z.string(),
  providerId: z.enum(['delivery', 'walgreens']),
  fulfillmentMode: z.enum(['delivery', 'pickup']),
  checkoutMode: z.enum(['cloud_store', 'pay_in_store']),
  status: z.string(),
  paymentStatus: z.string(),
  currency: z.string(),
  totals: totalsSchema,
  uploadSlots: z.array(uploadSlotSchema),
  pickupCode: z.string().nullable().optional(),
});

const uploadSlotsResponseSchema = z.object({
  uploadSlots: z.array(uploadSlotSchema),
});

/** When each step happened. Cloud keeps other values here too, such as a voucher's amount; those are left out. */
export const timelineSchema = z
  .record(z.string(), z.unknown())
  .transform((events) =>
    Object.fromEntries(
      Object.entries(events).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    ),
  );

const orderStatusSchema = z.object({
  cloudOrderId: z.string(),
  serverOrderId: z.string(),
  checkoutId: z.string(),
  providerId: z.enum(['delivery', 'walgreens']),
  fulfillmentMode: z.enum(['delivery', 'pickup']),
  checkoutMode: z.enum(['cloud_store', 'pay_in_store']),
  status: z.string(),
  paymentStatus: z.string(),
  filesReady: z.boolean(),
  labOrderId: z.string().nullable(),
  pickupCode: z.string().nullable(),
  pickupStore: pickupStoreSchema.nullable(),
  currency: z.string(),
  totals: totalsSchema,
  events: timelineSchema,
  tracking: z
    .object({
      number: z.string(),
      carrier: z.string().optional(),
      url: z.string().optional(),
      note: z.string(),
    })
    .nullable(),
  problem: z.object({ at: z.string(), text: z.string() }).nullable(),
  reprint: z.object({ at: z.string(), text: z.string() }).nullable(),
  failureReason: z.string().nullable(),
  submittedAt: z.string().nullable(),
  arrivesFrom: z.string().nullable(),
  arrivesTo: z.string().nullable(),
});

const eventsResponseSchema = z.object({
  events: z.array(
    z.object({
      id: z.string(),
      type: z.string(),
      cloudOrderId: z.string(),
      serverOrderId: z.string(),
      createdAt: z.string(),
      status: z.string(),
      paymentStatus: z.string(),
      labOrderId: z.string().nullable(),
      pickupCode: z.string().nullable(),
      tracking: z
        .object({
          number: z.string(),
          carrier: z.string().optional(),
          url: z.string().optional(),
          note: z.string(),
        })
        .nullable(),
      reprint: z.object({ at: z.string(), text: z.string() }).nullable(),
      failureReason: z.string().nullable(),
      events: timelineSchema,
    }),
  ),
});

const storeAreaSchema = z.object({
  id: z.enum(['front', 'back', 'wrap', 'inside', 'cover', 'page', 'month']),
  widthMm: z.number().positive(),
  heightMm: z.number().positive(),
  bleedMm: z.number().min(0),
  safeMm: z.number().min(0),
  shape: z.enum(['rect', 'circle', 'heart']),
  pages: z.number().int().positive(),
});
const storeProductSchema = z.object({
  id: z.string(),
  category: z.string(),
  name: z.string(),
  blurb: z.string(),
  designer: z.enum(['flat', 'wrap', 'free', 'book', 'calendar', 'card']),
  fileKind: z.enum(['jpeg', 'png', 'pdf']),
  options: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      values: z.array(
        z.object({
          id: z.string(),
          label: z.string(),
          imperialLabel: z.string().optional(),
          hex: z.string().optional(),
        }),
      ),
    }),
  ),
  variants: z.array(
    z.object({
      id: z.string(),
      options: z.record(z.string(), z.string()),
      price: z.number().int().min(0),
      minQuantity: z.number().int().min(1),
      areas: z.array(storeAreaSchema),
      pictureId: z.string().nullable(),
    }),
  ),
  pictures: z.array(
    z.object({
      id: z.string(),
      url: z.string(),
      sha256: z.string(),
      place: z.array(z.object({ x: z.number(), y: z.number() })).nullable(),
    }),
  ),
});
const storeSchema = z.object({
  countryCode: z.string(),
  currency: z.string(),
  unitSystem: z.string(),
  countries: z.array(
    z.object({
      code: z.string(),
      name: z.string(),
      currency: z.string(),
      unitSystem: z.string(),
      pickupAvailable: z.boolean(),
    }),
  ),
  categories: z.array(z.object({ id: z.string(), name: z.string() })),
  // A kind of product a later Cloud adds, which this version can't make the file of, is left out.
  products: z.array(z.unknown()).transform((products) =>
    products.flatMap((product) => {
      const known = storeProductSchema.safeParse(product);
      return known.success ? [known.data] : [];
    }),
  ),
});
export type CloudPrintStore = z.infer<typeof storeSchema>;
export type CloudPrintPicture = CloudPrintStore['products'][number]['pictures'][number];

/** One line as Cloud prices it; a book costs what its pages do. */
export type CloudPrintItem = {
  productId: string;
  sizeId: string | null;
  optionId: string | null;
  quantity: number;
  pages?: number;
  /** A product of the store; the size and option then say nothing. */
  variantId?: string;
};
export type CloudPrintQuoteRequest = {
  countryCode: string;
  providerId: 'delivery' | 'walgreens';
  fulfillmentMode: 'delivery' | 'pickup';
  speedId: string;
  items: CloudPrintItem[];
};
export type CloudPrintQuote = z.infer<typeof quoteResponseSchema>;
export type CloudPrintUploadSlot = z.infer<typeof uploadSlotSchema>;
export type CloudPrintOrderCreated = z.infer<typeof orderCreateResponseSchema>;
export type CloudPrintOrderStatus = z.infer<typeof orderStatusSchema>;
export type CloudPrintEvent = z.infer<typeof eventsResponseSchema>['events'][number];

/**
 * FL-1064: DPoP-authenticated client to Frameleaf Cloud's `/v1/instance/prints/*` relay (FC-319).
 *
 * Self-hosted servers never hold partner API keys (Gelato, Walgreens, Stripe). This client calls Frameleaf Cloud
 * with the instance's DPoP-bound token and uploads EXIF-stripped print files only to the presigned regional URLs
 * returned after explicit user consent.
 */
@Injectable()
export class PrintCloudService {
  constructor(
    private readonly configRepository: ConfigRepository,
    private readonly databaseRepository: DatabaseRepository,
    private readonly systemMetadataRepository: SystemMetadataRepository,
    private readonly instanceIdentityRepository: InstanceIdentityRepository,
    private readonly frameleafCloudRepository: FrameleafCloudRepository,
    private readonly logger: LoggingRepository,
  ) {}

  private deps() {
    return {
      configRepository: this.configRepository,
      databaseRepository: this.databaseRepository,
      systemMetadataRepository: this.systemMetadataRepository,
      instanceIdentityRepository: this.instanceIdentityRepository,
      frameleafCloudRepository: this.frameleafCloudRepository,
    };
  }

  private static fingerprint(instanceId: string, ownerId: string) {
    return createHash('sha256').update(`${instanceId}${ownerId}`).digest('hex');
  }

  async link() {
    const { cloudUrl, link, linked } = await readCloudLink(this.deps());
    return linked && cloudUrl && link?.instanceId ? { cloudUrl, instanceId: link.instanceId } : null;
  }

  /** A call as this server: who it is, and its key. */
  private async signed(ownerId: string | null = null) {
    const link = await this.link();
    if (!link) throw new ServiceUnavailableException('Link this server to Frameleaf Cloud first');
    await loadInstanceIdentity(this.deps());
    const document = await this.frameleafCloudRepository.discovery(link.cloudUrl);
    const api = document.api.replace(/\/+$/, '');
    const dpop = await this.frameleafCloudRepository.accessToken(
      document,
      link.instanceId,
      api,
      this.instanceIdentityRepository.currentSigner(),
    );
    const headers: Record<string, string> = ownerId
      ? { 'X-Frameleaf-User-Fingerprint': PrintCloudService.fingerprint(link.instanceId, ownerId) }
      : {};
    return { api, dpop, headers };
  }

  private async request<T extends z.ZodType>(
    schema: T,
    path: string,
    ownerId: string | null,
    options: { method?: 'GET' | 'POST'; body?: unknown } = {},
  ): Promise<z.infer<T>> {
    const { api, ...signed } = await this.signed(ownerId);
    return this.frameleafCloudRepository.requestJson(schema, { ...options, ...signed, url: `${api}${BASE}${path}` });
  }

  async searchStores(query: {
    countryCode?: string;
    postcode?: string;
    city?: string;
    lat?: number;
    lng?: number;
  }): Promise<{ providerId: 'walgreens'; sandbox: boolean; stores: PrintPickupStore[] }> {
    const params = new URLSearchParams();
    params.set('countryCode', (query.countryCode || 'US').toUpperCase());
    if (query.postcode?.trim()) params.set('postcode', query.postcode.trim());
    if (query.city?.trim()) params.set('city', query.city.trim());
    if (query.lat !== undefined) params.set('lat', String(query.lat));
    if (query.lng !== undefined) params.set('lng', String(query.lng));

    if (await this.link()) {
      try {
        return await this.request(storeSearchSchema, `/stores?${params.toString()}`, null);
      } catch (error) {
        this.logger.warn(`Cloud Walgreens store lookup failed: ${error}`);
        throw new ServiceUnavailableException('Could not reach Frameleaf Cloud to search nearby Walgreens stores.');
      }
    }

    if (this.configRepository.getEnv().environment === FrameleafEnvironment.Production) {
      throw new ServiceUnavailableException('Link this server to Frameleaf Cloud to search nearby Walgreens stores.');
    }

    return {
      providerId: 'walgreens',
      sandbox: true,
      stores: this.sandboxWalgreensStores(query.postcode ?? '', query.city ?? ''),
    };
  }

  searchAddresses(body: PrintAddressSearchDto) {
    return this.request(PrintAddressSearchResponseSchema, '/addresses/search', null, { method: 'POST', body });
  }

  lookupAddress(body: PrintAddressLookupDto) {
    return this.request(PrintAddressLookupResponseSchema, '/addresses/lookup', null, { method: 'POST', body });
  }

  private catalogues = new Map<string, { at: number; stock: PrintStock }>();

  /** What Cloud sells in one country, kept for a few minutes. */
  async catalogue(countryCode: string): Promise<PrintStock> {
    const key = `${(await this.link())?.cloudUrl}:${countryCode}`;
    const kept = this.catalogues.get(key);
    if (kept && Date.now() - kept.at < CATALOGUE_KEEP_MS) return kept.stock;
    const stock = await this.request(PrintStockSchema, `/catalogue?country=${encodeURIComponent(countryCode)}`, null);
    this.catalogues.set(key, { at: Date.now(), stock });
    return stock;
  }

  private stores = new Map<string, { at: number; store: CloudPrintStore }>();

  /** The products of the print store in one country, kept for a few minutes. */
  async store(countryCode: string): Promise<CloudPrintStore> {
    const key = `${(await this.link())?.cloudUrl}:${countryCode}`;
    const kept = this.stores.get(key);
    if (kept && Date.now() - kept.at < CATALOGUE_KEEP_MS) return kept.store;
    const { api, ...signed } = await this.signed();
    const store = await this.frameleafCloudRepository.requestJson(storeSchema, {
      ...signed,
      url: `${api}${BASE}/store?country=${encodeURIComponent(countryCode)}`,
      maxBodyBytes: STORE_MAX_BYTES,
    });
    this.stores.set(key, { at: Date.now(), store });
    return store;
  }

  /** ponytail: in memory, about 5 MB for a picture of every product; on disk if Cloud ever has many more. */
  private pictures = new Map<string, Buffer>();

  /** A product's picture, fetched once. */
  async storePicture({ id, sha256 }: CloudPrintPicture): Promise<Buffer> {
    const kept = this.pictures.get(sha256);
    if (kept) return kept;
    const { api, ...signed } = await this.signed();
    const picture = await this.frameleafCloudRepository.requestBytes({
      ...signed,
      url: `${api}${BASE}/store/pictures/${encodeURIComponent(id)}`,
      maxBodyBytes: PICTURE_MAX_BYTES,
    });
    if (createHash('sha256').update(picture).digest('hex') !== sha256) {
      throw new ServiceUnavailableException('Frameleaf Cloud sent another picture than it described');
    }
    if (this.pictures.size >= 200) this.pictures.clear();
    this.pictures.set(sha256, picture);
    return picture;
  }

  /** What Cloud charges for these lines now: the same sums as its checkout. */
  async quote(body: CloudPrintQuoteRequest): Promise<CloudPrintQuote> {
    const quote = await this.request(quoteResponseSchema, '/quotes', null, { method: 'POST', body });
    if (quote.lines.length !== body.items.length) {
      throw new ServiceUnavailableException('Frameleaf Cloud did not price every line');
    }
    return quote;
  }

  async createOrder(ownerId: string, body: Record<string, unknown>): Promise<CloudPrintOrderCreated> {
    const link = await this.link();
    if (!link) throw new ServiceUnavailableException('Link this server to Frameleaf Cloud first');
    const created = await this.request(orderCreateResponseSchema, '/orders', ownerId, { method: 'POST', body });
    if (created.checkoutUrl) {
      const problem = cloudAddressProblem(link.cloudUrl, 'print checkout address', created.checkoutUrl);
      if (problem) {
        throw new ServiceUnavailableException(`Refused print checkout address: ${problem}`);
      }
    }
    return created;
  }

  async refreshUploadSlots(ownerId: string, cloudOrderId: string): Promise<CloudPrintUploadSlot[]> {
    const { uploadSlots } = await this.request(
      uploadSlotsResponseSchema,
      `/orders/${encodeURIComponent(cloudOrderId)}/upload-slots`,
      ownerId,
      { method: 'POST' },
    );
    return uploadSlots;
  }

  async uploadFile(slot: CloudPrintUploadSlot, filePath: string): Promise<void> {
    const link = await this.link();
    if (!link) throw new ServiceUnavailableException('Link this server to Frameleaf Cloud first');
    const problem = cloudAddressProblem(link.cloudUrl, 'print upload address', slot.uploadUrl);
    if (problem) {
      throw new ServiceUnavailableException(`Refused print upload address: ${problem}`);
    }
    const { size } = await stat(filePath);
    const stream = createReadStream(filePath);
    let res: Response | undefined;
    try {
      res = await fetch(slot.uploadUrl, {
        method: slot.method,
        redirect: 'error',
        signal: AbortSignal.timeout(PRINT_UPLOAD_TIMEOUT_MS),
        headers: {
          ...slot.headers,
          'content-length': String(size),
        },
        body: Readable.toWeb(stream) as unknown as BodyInit,
        duplex: 'half',
      } as RequestInit);
      if (!res.ok) {
        throw new PrintUploadHttpError(res.status);
      }
    } finally {
      stream.destroy();
      await res?.body?.cancel().catch(() => {});
    }
  }

  async submitFiles(ownerId: string, cloudOrderId: string, fileIds: string[]): Promise<CloudPrintOrderStatus> {
    return this.request(orderStatusSchema, `/orders/${encodeURIComponent(cloudOrderId)}/submit`, ownerId, {
      method: 'POST',
      body: { fileIds },
    });
  }

  async getOrder(ownerId: string, cloudOrderId: string): Promise<CloudPrintOrderStatus> {
    return this.request(orderStatusSchema, `/orders/${encodeURIComponent(cloudOrderId)}`, ownerId);
  }

  async reportProblem(ownerId: string, cloudOrderId: string, text: string): Promise<CloudPrintOrderStatus> {
    return this.request(orderStatusSchema, `/orders/${encodeURIComponent(cloudOrderId)}/problem`, ownerId, {
      method: 'POST',
      body: { text },
    });
  }

  /**
   * Tells Cloud that this server can't supply an order's files, so Cloud cancels it and returns the payment. `settled`:
   * nothing more to report. `submitted`: the lab has the order after all. `later`: Cloud was unreachable, could not
   * refund yet, or is a version that doesn't know this call; asking again is safe.
   */
  async reportCannotSupply(ownerId: string, cloudOrderId: string): Promise<'settled' | 'submitted' | 'later'> {
    try {
      await this.request(z.unknown(), `/orders/${encodeURIComponent(cloudOrderId)}/cannot-supply`, ownerId, {
        method: 'POST',
      });
      return 'settled';
    } catch (error) {
      if (error instanceof FrameleafCloudError && error.status === 409) {
        const reason = error.envelope?.data?.reason;
        if (reason === 'submitted') return 'submitted';
        // Cloud already knows the order failed, and its support has it
        if (reason === 'lab-failed') return 'settled';
      }
      this.logger.warn(`Cloud was not told that print order ${cloudOrderId} failed; trying again later: ${error}`);
      return 'later';
    }
  }

  async pullEvents(): Promise<CloudPrintEvent[]> {
    const { events } = await this.request(eventsResponseSchema, '/events', null);
    return events;
  }

  async ackEvents(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.request(z.unknown(), '/events/ack', null, { method: 'POST', body: { ids } });
  }

  private sandboxWalgreensStores(postcode: string, city: string): PrintPickupStore[] {
    const zip = /^\d{5}/.test(postcode.trim()) ? postcode.trim().slice(0, 5) : '60601';
    const place = city.trim() || (zip.startsWith('9') ? 'Seattle' : zip.startsWith('1') ? 'New York' : 'Chicago');
    const state = zip.startsWith('9') ? 'WA' : zip.startsWith('1') ? 'NY' : 'IL';
    const base = Number(zip.slice(0, 4)) || 1000;
    return [
      {
        storeNumber: String(base + 12),
        providerId: 'walgreens',
        name: `Walgreens #${base + 12}`,
        address: '151 N State St',
        city: place,
        state,
        postcode: zip,
        phone: '(312) 555-0142',
        distanceMiles: 0.6,
        hours: '7:00 AM – 10:00 PM',
        readyEstimate: 'Ready in about 1 hour',
      },
      {
        storeNumber: String(base + 47),
        providerId: 'walgreens',
        name: `Walgreens #${base + 47}`,
        address: '757 N Michigan Ave',
        city: place,
        state,
        postcode: zip,
        phone: '(312) 555-0188',
        distanceMiles: 1.4,
        hours: 'Open 24 hours',
        readyEstimate: 'Ready in about 1 hour',
      },
      {
        storeNumber: String(base + 93),
        providerId: 'walgreens',
        name: `Walgreens #${base + 93}`,
        address: '2001 N Milwaukee Ave',
        city: place,
        state,
        postcode: zip,
        phone: '(312) 555-0194',
        distanceMiles: 2.8,
        hours: '8:00 AM – 9:00 PM',
        readyEstimate: 'Ready in about 1 hour',
      },
    ];
  }
}
