import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { access, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { JobOf } from 'src/types.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { mapNotification } from 'src/dtos/notification.dto.js';
import {
  BookDocumentSchema,
  CalendarDocumentSchema,
  type PrintAddress,
  PrintAddressLookupDto,
  PrintAddressLookupResponseDto,
  PrintAddressSearchDto,
  PrintAddressSearchResponseDto,
  PrintCatalogueResponseDto,
  type PrintLine,
  PrintOrderCreateDto,
  PrintOrderListResponseDto,
  type PrintOrderResponse,
  PrintProblemDto,
  PrintProjectCreateDto,
  PrintProjectListQueryDto,
  type PrintProjectResponse,
  PrintProjectUpdateDto,
  PrintQuoteDto,
  PrintQuoteResponseDto,
  type PrintStock,
  PrintStoreSearchQueryDto,
  PrintStoreSearchResponseDto,
} from 'src/dtos/print.dto.js';
import {
  CacheControl,
  FrameleafWorker,
  JobName,
  JobStatus,
  NotificationLevel,
  NotificationType,
  Permission,
  QueueName,
  StorageFolder,
} from 'src/enum.js';
import {
  type NewPrintOrder,
  type PrintAssetFacts,
  type PrintOrderItem,
  type PrintOrderRow,
  type PrintProjectRow,
  PrintRepository,
  type PrintSource,
} from 'src/repositories/print.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { PhotographyWorkflowService } from 'src/services/photography-workflow.service.js';
import {
  type CloudPrintItem,
  type CloudPrintOrderCreated,
  type CloudPrintOrderStatus,
  type CloudPrintStore,
  type CloudPrintUploadSlot,
  PrintCloudService,
  PrintUploadHttpError,
} from 'src/services/print-cloud.service.js';
import { requireElevatedPermission } from 'src/utils/access.js';
import { isOwnAddress } from 'src/utils/clients-payments.js';
import { asDateTimeString } from 'src/utils/date.js';
import { FrameleafEnvironment } from 'src/utils/environment-values.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import { readCloudLink } from 'src/utils/frameleaf-cloud-gateway.js';
import { FrameleafCloudError } from 'src/utils/frameleaf-cloud.js';
import {
  everyOwnersRules,
  getHiddenContentQueryOptions,
  getOthersRulesQueryOptions,
} from 'src/utils/hidden-content.js';
import {
  LockedKeyUnavailableError,
  deferForLockedKey,
  isLockedPath,
  makeWorkDir,
  withPlainCopy,
} from 'src/utils/locked-read.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { type SystemNotificationTemplate, renderSystemNotification } from 'src/utils/notification-locale.js';
import { localeOf } from 'src/utils/preferences.js';
import {
  BOOK_PAGES,
  BOOK_SIZES,
  CALENDAR_SIZES,
  HOLIDAY_REGIONS,
  PRINT_COUNTRIES,
  PRINT_COUNTRY_PROFILES,
  PRINT_CURRENCY,
  PRINT_GOOD_PPI,
  PRINT_PRODUCTS,
  PRINT_PROJECT_TRASH_DAYS,
  PRINT_TAX_RATE,
  type PrintCountryProfile,
  type PrintProduct,
  SHIPPING_SPEEDS,
  findPrintCountryProfile,
  resolvePrintCountryProfile,
} from 'src/utils/print-catalogue.js';
import { renderDesignFile } from 'src/utils/print-design-render.js';
import {
  type DesignPages,
  bookLabPages,
  checkDesign,
  designAssetIds,
  designProduct,
  isSamePrint,
  withoutPhotos,
} from 'src/utils/print-design.js';
import {
  type CheckoutResult,
  type CloudCheckout,
  type PrintLab,
  type PrintPickupStore,
  SandboxCloudCheckout,
  SandboxPrintLab,
} from 'src/utils/print-lab.js';
import {
  type BookDocument,
  type CalendarDocument,
  type LayoutPhoto,
  SPREAD_LAYOUTS,
  autoLayout,
  bookWarnings,
  calendarMonths,
  holidaysFor,
} from 'src/utils/print-layout.js';
import {
  DEFAULT_CROP,
  type PrintTotals,
  bookPrice,
  bookSizeById,
  calendarSizeById,
  deliveryWindow,
  largestGoodSize,
  lineTitle,
  optionById,
  orderTimeline,
  printPpi,
  printQuality,
  printTotals,
  productById,
  sizeById,
  sizeLabel,
  unitPrice,
  unprintableReason,
} from 'src/utils/print-pricing.js';
import { type PrintPicture, renderBookPdf, renderCalendarPdf, renderPrintFile } from 'src/utils/print-render.js';

/** A line worked out: its price and, for a photo, how well it prints. */
export type PricedLine = {
  line: PrintLine;
  item: PrintOrderItem;
  ppi: number | null;
  quality: 'good' | 'low' | 'unprintable';
  largestGoodSizeId: string | null;
  warning: string | null;
  unprintableReason: string | null;
  available: boolean;
  /** A design to approve first, or again. */
  needsApproval?: boolean;
  /** Photos a project prints (for the access check before ordering). */
  photoIds: string[];
};
/** Lines worked out together: what the buyer is shown is what an order is made from. */
type PricedOrder = {
  lines: PricedLine[];
  pickup: boolean;
  currency: string;
  totals: PrintTotals;
  arrivesFrom: string;
  arrivesTo: string;
};

type PrintNoticeKey =
  | 'print-order-printing'
  | 'print-order-shipped'
  | 'print-order-delivered'
  | 'print-order-reprint'
  | 'print-order-failed'
  | 'print-order-stopped';
const STATUS_NOTICE: Record<string, PrintNoticeKey | undefined> = {
  printing: 'print-order-printing',
  shipped: 'print-order-shipped',
  delivered: 'print-order-delivered',
  reprint: 'print-order-reprint',
};

/** What a draft is called when it was given no name, or its name may not be shown. */
const PROJECT_NAMES = { book: 'Photo book', calendar: 'Calendar', design: 'Design' };
/** What the lab is sent for a design, and how its file ends. */
const DESIGN_FILES = {
  jpeg: { contentType: 'image/jpeg', extension: 'jpg' },
  png: { contentType: 'image/png', extension: 'png' },
  pdf: { contentType: 'application/pdf', extension: 'pdf' },
};
const photoVersion = async ({ path: file, revisionId }: PrintSource) => {
  if (revisionId) return `edit:${revisionId}`;
  const made = await stat(file).catch(() => null);
  return `file:${made?.size}:${made?.mtimeMs}`;
};
/** An order's line as the project it was made from. */
const orderedProject = (item: PrintOrderItem): Pick<PrintProjectRow, 'kind' | 'productId' | 'pages'> => ({
  kind: item.designRevision ? 'design' : (item.productId as 'book' | 'calendar'),
  productId: item.sizeId ?? '',
  pages: item.document ?? {},
});
const PREVIEW_PPI = 150;
const DAY_MS = 86_400_000;
const LIST_SYNC_MS = 5 * 60_000;
/** An order still `pending` this long after it was recorded lost its request mid-charge. */
const PENDING_SETTLE_MS = 10 * 60_000;
/** An order whose files keep failing to be made for this long is given up on. */
const RENDER_GIVE_UP_MS = 3 * DAY_MS;
/** How long an order nobody paid for (and its address) is kept. */
const UNPAID_KEEP_MS = 30 * DAY_MS;
/** Statuses after which the lab has the files: ours are removed. */
const FILES_DONE = new Set(['shipped', 'delivered', 'problem', 'reprint']);
/** Walgreens' paper in cm: it prints in inches, and 5 × 7" is a little wider than our 13 × 18 cm. */
const PICKUP_PAPER: Partial<Record<string, { long: number; short: number }>> = {
  'prints:10x15': { long: 6 * 2.54, short: 4 * 2.54 },
  'prints:13x18': { long: 7 * 2.54, short: 5 * 2.54 },
  'prints:20x25': { long: 10 * 2.54, short: 8 * 2.54 },
};
/** Walgreens takes 20 copies of a photo at most, and 540 × 360 pixels for 4 × 6", 630 × 450 for 5 × 7" and so on. */
const withinPickupLimits = (copies: number, ppi: number | null) => copies <= 20 && (ppi ?? 90) >= 90;

const PHOTO_GONE =
  'A photo in this order was locked, hidden, unshared or moved to the trash after it was ordered. Nothing was sent to the print lab.';
/** Why an order can never be made, in words; anything else that stops it is tried again. */
class PrintRefusedError extends Error {}
const exists = (file: string) =>
  access(file)
    .then(() => true)
    .catch(() => false);
/** Whether `cloudOrderId` points to a real Frameleaf Cloud order rather than a local sandbox stub. */
const isCloudOrderId = (id: string | null | undefined): id is string => Boolean(id && !id.startsWith('sandbox-'));
/** Whether Cloud considers the order settled so this server should list it and send its print files. */
const isCloudSettled = (cloud: { paymentStatus: string; status: string }) =>
  cloud.paymentStatus === 'paid' || (cloud.paymentStatus === 'pay_in_store' && cloud.status !== 'cancelled');

const mapCloudStatus = (status: string): string => {
  switch (status) {
    case 'printing': {
      return 'printing';
    }
    case 'shipped':
    case 'ready_for_pickup': {
      return 'shipped';
    }
    case 'delivered': {
      return 'delivered';
    }
    case 'problem': {
      return 'problem';
    }
    case 'reprint': {
      return 'reprint';
    }
    default: {
      return 'ordered';
    }
  }
};

/** Cloud statuses that end an order. When Cloud gives no reason the status is stored, and the page translates it. */
const CLOUD_STOPPED = new Set(['failed', 'refunded', 'cancelled']);

/**
 * Where an order is, from Cloud's answer; null when it was stopped. Cloud also says `refunded` for a refund given after
 * the order was sent (in part, or for a problem), so an order already on its way or delivered keeps its place.
 */
const cloudProgress = (cloud: Pick<CloudPrintOrderStatus, 'status' | 'events' | 'reprint'>, current: string) => {
  if (!CLOUD_STOPPED.has(cloud.status)) return mapCloudStatus(cloud.status);
  if (cloud.reprint) return 'reprint';
  if (['delivered', 'problem', 'reprint'].includes(current)) return current;
  if (cloud.events.delivered) return 'delivered';
  const sent = current === 'shipped' || cloud.events.shipped || cloud.events.ready_for_pickup;
  return sent && cloud.status === 'refunded' ? 'shipped' : null;
};

/** Keeps internal `_`-prefixed order metadata keys when merging lab/cloud status timelines. */
const preserveMetaEvents = (existing: Record<string, string> | null | undefined): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(existing ?? {})) {
    if (key.startsWith('_') && key !== '_uploadSlots') {
      out[key] = value;
    }
  }
  return out;
};

/** The order number people see: short, and stable for the order. */
export const orderNumber = (id: string) => id.replaceAll('-', '').slice(0, 8).toUpperCase();
const iso = (value: Date | string) => asDateTimeString(value) as string;
/** Whether a repeated request asks for what was recorded, as JSON stores it (jsonb drops undefined, reorders keys). */
const sameOrder = (order: PrintOrderRow, input: NewPrintOrder) => {
  const what = ({ items, totals, currency, speedId, address }: PrintOrderRow | NewPrintOrder) =>
    JSON.parse(JSON.stringify({ items, totals, currency, speedId, address })) as unknown;
  return isDeepStrictEqual(what(order), what(input));
};

export const printNoticeText = (key: PrintNoticeKey, args: Record<string, string>, locale: string) => {
  const template = { version: 1, key, args } as SystemNotificationTemplate;
  return renderSystemNotification(template, locale, renderSystemNotification(template, 'en', { title: '', body: '' }));
};

/** When Cloud expects an order to arrive, once it says; the days it was quoted stay until then. */
const cloudArrival = ({ arrivesFrom, arrivesTo }: CloudPrintOrderStatus): Record<string, string> =>
  arrivesFrom && arrivesTo ? { _arrivesFrom: arrivesFrom, _arrivesTo: arrivesTo } : {};

const bookCovers = (softPrice: number | null): ('soft' | 'hard')[] =>
  softPrice === null ? ['hard'] : ['soft', 'hard'];

export const mapPrintOrder = (order: PrintOrderRow): PrintOrderResponse => {
  const window = ['delivered', 'problem', 'reprint'].includes(order.status)
    ? null
    : deliveryWindow(order.speedId, order.submittedAt ?? order.createdAt);
  const address = order.address as PrintAddress;
  const rawEvents = (order.events ?? {}) as Record<string, string>;
  // Cloud's own days when it gave them; the sample's otherwise.
  const arrives =
    window && rawEvents._arrivesFrom ? { from: rawEvents._arrivesFrom, to: rawEvents._arrivesTo } : window;
  let pickupStore: PrintPickupStore | null = null;
  if (rawEvents._pickupStore) {
    try {
      pickupStore = JSON.parse(rawEvents._pickupStore) as PrintPickupStore;
    } catch {
      pickupStore = null;
    }
  }
  return {
    id: order.id,
    number: orderNumber(order.id),
    status: order.status,
    fulfilment: order.fulfilment,
    payment: order.payment,
    failure: order.failure,
    createdAt: iso(order.createdAt),
    currency: order.currency,
    speedId: order.speedId,
    items: order.items.map((item) => ({
      assetId: item.assetId,
      projectId: item.projectId,
      productId: item.productId,
      sizeId: item.sizeId,
      optionId: item.optionId,
      variantId: item.variantId ?? null,
      crop: item.crop,
      quantity: item.quantity,
      title: item.title,
      detail: item.detail,
      unitPrice: item.unitPrice,
    })),
    totals: {
      subtotal: order.totals.subtotal,
      shipping: order.totals.shipping,
      tax: order.totals.tax,
      total: order.totals.total,
    },
    address: {
      name: address.name ?? '',
      line1: address.line1 ?? '',
      line2: address.line2 ?? '',
      city: address.city ?? '',
      region: address.region ?? '',
      postcode: address.postcode ?? '',
      country: address.country ?? '',
      phone: address.phone ?? '',
    },
    timeline: orderTimeline(order.status, order.events).map((step) => ({
      id: step.id,
      at: step.at,
      state: step.state,
    })),
    tracking: order.tracking,
    problem: order.problem,
    reprint: order.reprint,
    arrivesFrom: arrives?.from ?? null,
    arrivesTo: arrives?.to ?? null,
    providerId: rawEvents._providerId ?? 'delivery',
    fulfillmentMode: rawEvents._fulfillmentMode ?? 'delivery',
    checkoutMode: rawEvents._checkoutMode ?? 'cloud_store',
    checkoutUrl: rawEvents._checkoutUrl ?? null,
    pickupStore,
    pickupCode: rawEvents._pickupCode ?? null,
  };
};

/**
 * FL-1065 (prints, wall art and orders) and FL-1067 (photo books and calendars). Ordering goes through the print lab
 * and Frameleaf Cloud checkout interfaces in `print-lab.ts`, whose only implementations are sandboxes until the
 * print partner (FL-841) and the Cloud relay (FL-1064) exist: nothing is ever charged or printed for real.
 */
@Injectable()
export class PrintService extends BaseService {
  @Inject(PrintRepository)
  private printRepository!: PrintRepository;
  @Inject(PhotographyWorkflowService)
  private workflow!: PhotographyWorkflowService;
  @Optional()
  @Inject(PrintCloudService)
  private printCloud?: PrintCloudService;

  /** Swapped for the real lab and checkout once FL-841 / FL-1064 land; tests replace them. */
  lab: PrintLab = new SandboxPrintLab();
  cloudCheckout: CloudCheckout = new SandboxCloudCheckout();

  requireUser(auth: AuthDto) {
    if (!auth.session || auth.sharedLink || auth.apiKey) {
      throw new ForbiddenException('Prints and books need a signed-in session');
    }
  }

  private isProduction() {
    return this.configRepository.getEnv().environment === FrameleafEnvironment.Production;
  }

  cloudUnlinkedException() {
    return new ConflictException({
      message: 'Ordering goes through Frameleaf Cloud. Link this server to Frameleaf Cloud to order.',
      code: 'cloud_unlinked',
    });
  }

  private unreachable() {
    return new ServiceUnavailableException({
      message: "We couldn't reach Frameleaf Cloud. Nothing was charged and your basket is kept.",
      code: 'unreachable',
    });
  }

  /** The Cloud this server is linked to; null when it is not linked, and shows the sample catalogue. */
  private async linkedCloud() {
    return this.printCloud && (await this.printCloud.link()) ? this.printCloud : null;
  }

  /**
   * What Cloud sells in one country, without the products and sizes this version can't make the files of; null when
   * this server is not linked.
   */
  private async cloudStock(countryCode: string): Promise<PrintStock | null> {
    const cloud = await this.linkedCloud();
    if (!cloud) return null;
    let stock: PrintStock;
    try {
      stock = await cloud.catalogue(countryCode);
    } catch (error) {
      this.logger.warn(`Cloud print catalogue failed: ${error}`);
      throw this.unreachable();
    }
    return {
      ...stock,
      products: stock.products.flatMap((product) => {
        const known = productById(product.id);
        if (!known) return [];
        // Smallest first, whatever order Cloud lists them in: the first is the default, the last good one the largest.
        const sizes = product.sizes
          .filter((size) => sizeById(known, size.id))
          .toSorted((a, b) => a.long * a.short - b.long * b.short);
        return [{ ...product, sizes, available: product.available && sizes.length > 0 }];
      }),
      bookSizes: stock.bookSizes.filter((size) => bookSizeById(size.id)),
      calendarSizes: stock.calendarSizes.filter((size) => calendarSizeById(size.id)),
    };
  }

  /** The products of the print store in one country; null when this server is not linked. */
  async designStore(countryCode: string): Promise<CloudPrintStore | null> {
    const cloud = await this.linkedCloud();
    if (!cloud) return null;
    return cloud.store(countryCode).catch((error) => {
      this.logger.warn(`Cloud print store failed: ${error}`);
      throw this.unreachable();
    });
  }

  private async cloudLinked() {
    if (this.printCloud) {
      return Boolean(await this.printCloud.link());
    }
    const { linked } = await readCloudLink({
      configRepository: this.configRepository,
      systemMetadataRepository: this.systemMetadataRepository,
    });
    return linked;
  }

  private async validateReturnUrl(returnUrl?: string, hostname?: string): Promise<string | undefined> {
    if (!returnUrl) return undefined;
    let parsed: URL;
    try {
      parsed = new URL(returnUrl);
    } catch {
      throw new BadRequestException('Invalid return URL.');
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new BadRequestException('Invalid return URL.');
    }
    let publicUrl: string | null = null;
    try {
      const { server } = await this.getConfig({ withCache: true });
      publicUrl = (await this.getPublicUrl(server)) ?? null;
    } catch {
      // Leave publicUrl null when config is unavailable in isolated unit tests.
    }
    if (publicUrl || hostname) {
      if (!isOwnAddress(returnUrl, publicUrl, hostname ?? '')) {
        throw new BadRequestException('Return URL must match this server’s address.');
      }
      return returnUrl;
    }
    if (this.isProduction()) {
      throw new BadRequestException('Return URL could not be verified against this server’s address.');
    }
    return returnUrl;
  }

  /* ---------- Catalogue and quotes ---------- */

  private scaleAmount(cents: number, profile: PrintCountryProfile) {
    return profile.fxFromCad === 1 ? cents : Math.max(0, Math.round(cents * profile.fxFromCad));
  }

  private providersFor(profile: PrintCountryProfile) {
    const providers = [];
    if (profile.pickupAvailable) {
      providers.push({
        id: 'walgreens',
        name: 'Walgreens Photo',
        fulfillmentMode: 'pickup',
        checkoutMode: 'pay_in_store',
        badge: 'Ready in ~1 hour',
        description: 'Pick up and pay in store at 8,600+ Walgreens & Duane Reade locations.',
      });
    }
    providers.push({
      id: 'delivery',
      name: 'Home delivery',
      fulfillmentMode: 'delivery',
      checkoutMode: 'cloud_store',
      badge: 'Locally printed',
      description: `Printed locally and delivered to your door in ${profile.name}.`,
    });
    return providers;
  }

  async searchStores(auth: AuthDto, query: PrintStoreSearchQueryDto): Promise<PrintStoreSearchResponseDto> {
    this.requireUser(auth);
    if ((query.countryCode || 'US').toUpperCase() !== 'US') {
      throw new BadRequestException('In-store pickup is currently available in the United States only.');
    }
    if (!query.postcode?.trim() && !query.city?.trim() && (query.lat === undefined || query.lng === undefined)) {
      throw new BadRequestException('Enter a ZIP code or city to find nearby Walgreens stores.');
    }
    if (this.printCloud) {
      return this.printCloud.searchStores(query);
    }
    if (this.isProduction()) {
      throw new ServiceUnavailableException('Link this server to Frameleaf Cloud to search nearby Walgreens stores.');
    }
    const zip = /^\d{5}/.test((query.postcode ?? '').trim()) ? (query.postcode ?? '').trim().slice(0, 5) : '60601';
    const place = (query.city ?? '').trim() || 'Chicago';
    return {
      providerId: 'walgreens',
      sandbox: true,
      stores: [
        {
          storeNumber: '1012',
          providerId: 'walgreens',
          name: 'Walgreens #1012',
          address: '151 N State St',
          city: place,
          state: 'IL',
          postcode: zip,
          phone: '(312) 555-0142',
          distanceMiles: 0.6,
          hours: '7:00 AM – 10:00 PM',
          readyEstimate: 'Ready in about 1 hour',
        },
      ],
    };
  }

  async searchAddresses(auth: AuthDto, dto: PrintAddressSearchDto): Promise<PrintAddressSearchResponseDto> {
    return (await this.addressCloud(auth)).searchAddresses(dto).catch(() => {
      throw this.unreachable();
    });
  }

  async lookupAddress(auth: AuthDto, dto: PrintAddressLookupDto): Promise<PrintAddressLookupResponseDto> {
    return (await this.addressCloud(auth)).lookupAddress(dto).catch(() => {
      throw this.unreachable();
    });
  }

  private async addressCloud(auth: AuthDto) {
    this.requireUser(auth);
    const cloud = await this.linkedCloud();
    if (!cloud) throw this.unreachable();
    return cloud;
  }

  async getCatalogue(auth: AuthDto, country?: string): Promise<PrintCatalogueResponseDto> {
    this.requireUser(auth);
    const profile = resolvePrintCountryProfile(country);
    const unavailable = this.lab.unavailableProducts(country ?? profile.name);
    const now = new Date();
    const speeds = SHIPPING_SPEEDS.filter((s) => s.id !== 'pickup_1hr' || profile.pickupAvailable);
    const linked = await this.cloudLinked();
    const stock = await this.cloudStock(profile.code);
    return {
      sample: !linked,
      countryCode: profile.code,
      countryName: profile.name,
      unitSystem: profile.unitSystem,
      providers: this.providersFor(profile),
      countryList: PRINT_COUNTRY_PROFILES.map((c) => ({
        code: c.code,
        name: c.name,
        currency: c.currency,
        unitSystem: c.unitSystem,
        pickupAvailable: c.pickupAvailable,
      })),
      currency: country ? profile.currency : PRINT_CURRENCY,
      taxRate: country ? profile.taxRate : PRINT_TAX_RATE,
      goodPpi: PRINT_GOOD_PPI,
      cloudLinked: linked,
      products: PRINT_PRODUCTS.map((product) => ({
        id: product.id,
        name: product.name,
        blurb: product.blurb,
        optionLabel: product.optionLabel,
        available: !unavailable.includes(product.id),
        unavailableReason: unavailable.includes(product.id) ? this.unavailableText(product.name) : null,
        options: product.options.map((option) => ({
          ...option,
          add: country ? this.scaleAmount(option.add, profile) : option.add,
        })),
        sizes: product.sizes.map((size) => ({
          ...size,
          price: country ? this.scaleAmount(size.price, profile) : size.price,
          label: sizeLabel(size),
        })),
      })),
      shippingSpeeds: speeds.map((speed) => {
        const window = deliveryWindow(speed.id, now);
        return {
          id: speed.id,
          name: speed.name,
          note: speed.note,
          price: country ? this.scaleAmount(speed.price, profile) : speed.price,
          arrivesFrom: window.from,
          arrivesTo: window.to,
        };
      }),
      countries: [...PRINT_COUNTRIES],
      bookSizes: BOOK_SIZES.filter((size) => !size.retired).map((size) => ({
        id: size.id,
        label: size.label,
        covers: bookCovers(size.soft),
        softPrice: country ? this.scaleAmount(size.soft ?? size.hard, profile) : (size.soft ?? size.hard),
        hardPrice: country ? this.scaleAmount(size.hard, profile) : size.hard,
        extraPagePrice: country ? this.scaleAmount(size.extraPage, profile) : size.extraPage,
        fullPagePixels: size.fullPagePixels,
        page: { ...size.page },
      })),
      bookPages: { ...BOOK_PAGES, included: BOOK_PAGES.min },
      calendarSizes: CALENDAR_SIZES.filter((size) => !size.retired).map((size) => ({
        id: size.id,
        label: size.label,
        price: country ? this.scaleAmount(size.price, profile) : size.price,
      })),
      holidayRegions: [...HOLIDAY_REGIONS],
      holidays: Object.fromEntries(HOLIDAY_REGIONS.map((region) => [region, holidaysFor(region)])),
      layouts: SPREAD_LAYOUTS.map((layout) => ({
        id: layout.id,
        name: layout.name,
        slots: layout.slots.map((slot) => [...slot]),
        text: layout.text === true,
      })),
      addressSearch: false,
      ...(stock && {
        ...stock,
        countries: stock.countries.map(({ name }) => name),
        countryList: stock.countries,
        bookSizes: stock.bookSizes.map((size) => ({
          ...size,
          covers: bookCovers(size.softPrice),
          softPrice: size.softPrice ?? size.hardPrice,
        })),
      }),
    };
  }

  private unavailableText(name: string) {
    return `${name} prints are not available right now. The print lab can't make them for your delivery address at the moment.`;
  }

  async quote(auth: AuthDto, dto: PrintQuoteDto): Promise<PrintQuoteResponseDto> {
    this.requireUser(auth);
    const pickup = dto.fulfillmentMode === 'pickup' || dto.providerId === 'walgreens' || dto.speedId === 'pickup_1hr';
    const country = dto.country ?? (pickup ? 'US' : undefined);
    const quote = await this.priceOrder(auth, dto.items, { country, pickup, speedId: dto.speedId });
    // Nobody chose delivery or pickup yet: what can't be delivered but can all be picked up is priced for that.
    const chosen = pickup || dto.fulfillmentMode || dto.providerId || dto.speedId;
    if (!chosen && quote.lines.some((line) => !line.available)) {
      const profile = resolvePrintCountryProfile(country);
      if (country && profile.pickupAvailable) {
        // Only an offer: when it can't be priced, the delivery quote still says what can't be had.
        const inStore = await this.priceOrder(auth, dto.items, { country, pickup: true }).catch(() => null);
        if (inStore?.lines.every((line) => line.available)) return this.quoteResponse(inStore);
      }
    }
    return this.quoteResponse(quote);
  }

  /** Prices lines for one delivery or pickup: at Cloud's prices when this server is linked, else the sample's. */
  private async priceOrder(
    auth: AuthDto,
    items: PrintLine[],
    { country, pickup, speedId }: { country?: string | null; pickup: boolean; speedId?: string },
  ): Promise<PricedOrder> {
    const profile = country ? resolvePrintCountryProfile(country) : undefined;
    const speed = pickup ? 'pickup_1hr' : speedId;
    const stock = await this.cloudStock((profile ?? resolvePrintCountryProfile()).code);
    const lines = await this.priceLines(auth, items, country, { pickup, profile, products: stock?.products });
    const cloud = stock && (await this.linkedCloud());
    if (cloud) return this.cloudPrices(cloud, lines, (profile ?? resolvePrintCountryProfile()).code, pickup, speed);

    const subtotal = lines
      .filter((line) => line.available && !line.unprintableReason)
      .reduce((sum, line) => sum + line.item.unitPrice * line.item.quantity, 0);
    const rawTotals = printTotals(subtotal, speed);
    const shipping = profile ? this.scaleAmount(rawTotals.shipping, profile) : rawTotals.shipping;
    const tax = Math.round((subtotal + shipping) * (profile ? profile.taxRate : PRINT_TAX_RATE));
    const window = deliveryWindow(speed, new Date());
    return {
      lines,
      pickup,
      currency: profile ? profile.currency : PRINT_CURRENCY,
      totals: { subtotal, shipping, tax, total: subtotal + shipping + tax },
      arrivesFrom: window.from,
      arrivesTo: window.to,
    };
  }

  /** The lines as Cloud prices them; one that can't be printed is left out of the question, and of the totals. */
  private async cloudPrices(
    cloud: PrintCloudService,
    lines: PricedLine[],
    countryCode: string,
    pickup: boolean,
    speedId = 'standard',
  ): Promise<PricedOrder> {
    // A design Cloud no longer sells here is not asked about: one unknown product would refuse the whole question.
    const asked = lines.filter(
      (line) => !line.unprintableReason && (line.available || line.item.designRevision === undefined),
    );
    const today = new Date().toISOString().slice(0, 10);
    const nothing = {
      currency: resolvePrintCountryProfile(countryCode).currency,
      totals: { subtotal: 0, shipping: 0, tax: 0, total: 0 },
      arrivesFrom: today,
      arrivesTo: today,
      lines: [],
    };
    const { lines: prices, ...rest } =
      asked.length === 0
        ? nothing
        : await cloud
            .quote({
              countryCode,
              providerId: pickup ? 'walgreens' : 'delivery',
              fulfillmentMode: pickup ? 'pickup' : 'delivery',
              speedId,
              items: asked.map((line) => this.cloudItem(line.item)),
            })
            .catch((error) => {
              this.logger.warn(`Cloud print quote failed: ${error}`);
              throw this.unreachable();
            });
    return {
      ...rest,
      pickup,
      lines: lines.map((line) => {
        const price = prices[asked.indexOf(line)];
        return {
          ...line,
          item: { ...line.item, unitPrice: price?.unitPrice ?? 0 },
          available:
            (price?.available ?? line.available) && (!pickup || withinPickupLimits(line.item.quantity, line.ppi)),
        };
      }),
    };
  }

  private cloudItem(item: PrintOrderItem): CloudPrintItem {
    const { productId, sizeId, optionId, quantity, document, variantId } = item;
    if (variantId) {
      const { design, product } = document as DesignPages;
      const pages = product.designer === 'book' ? { pages: bookLabPages(design) } : {};
      return { productId, variantId, sizeId, optionId, quantity, ...pages };
    }
    const pages = productId === 'book' ? (document as BookDocument | undefined)?.pages : undefined;
    return { productId, sizeId, optionId, quantity, ...(pages ? { pages } : {}) };
  }

  /** Lines as an order sends them to Cloud: priced as in the quote, with their names. */
  private cloudOrderItems(lines: PricedLine[]) {
    return lines.map(({ item }) => ({
      ...this.cloudItem(item),
      title: item.title,
      detail: item.detail,
      contentType: item.variantId
        ? DESIGN_FILES[(item.document as DesignPages).product.fileKind].contentType
        : item.projectId
          ? 'application/pdf'
          : 'image/jpeg',
    }));
  }

  private quoteResponse({ lines, pickup, ...priced }: PricedOrder): PrintQuoteResponseDto {
    return {
      ...priced,
      providerId: pickup ? 'walgreens' : 'delivery',
      fulfillmentMode: pickup ? 'pickup' : 'delivery',
      checkoutMode: pickup ? 'pay_in_store' : 'cloud_store',
      lines: lines.map((line) => ({
        assetId: line.item.assetId,
        projectId: line.item.projectId,
        productId: line.item.productId,
        sizeId: line.item.sizeId,
        optionId: line.item.optionId,
        variantId: line.item.variantId ?? null,
        quantity: line.item.quantity,
        title: line.item.title,
        detail: line.item.detail,
        unitPrice: line.item.unitPrice,
        lineTotal: line.item.unitPrice * line.item.quantity,
        ppi: line.ppi,
        quality: line.quality,
        largestGoodSizeId: line.largestGoodSizeId,
        warning: line.warning,
        unprintableReason: line.unprintableReason,
        available: line.available,
        needsApproval: line.needsApproval ?? false,
      })),
      taxEstimated: true,
    };
  }

  /**
   * Prices each line at today's prices and checks it may be printed: photos this person may download, never someone
   * else's Locked item (a partner's locked copy included), nothing hidden from this session, nothing in the trash.
   */
  async priceLines(
    auth: AuthDto,
    lines: PrintLine[],
    country?: string | null,
    opts?: { pickup?: boolean; profile?: PrintCountryProfile; products?: PrintProduct[] },
  ): Promise<PricedLine[]> {
    const assetIds = [...new Set(lines.flatMap((line) => (line.assetId ? [line.assetId] : [])))];
    const facts = await this.printableFacts(auth, assetIds);
    const unavailable = this.lab.unavailableProducts(country);
    const pickup = opts?.pickup === true;
    const profile = opts?.profile;
    const pickupAllowed = new Set(['prints:10x15', 'prints:13x18', 'prints:20x25', 'canvas:30x30', 'canvas:40x60']);
    const priced: PricedLine[] = [];
    for (const line of lines) {
      if (line.projectId) {
        const proj = await this.priceProjectLine(auth, line, (profile ?? resolvePrintCountryProfile()).code);
        if (pickup) proj.available = false;
        if (profile && profile.fxFromCad !== 1) proj.item.unitPrice = this.scaleAmount(proj.item.unitPrice, profile);
        priced.push(proj);
        continue;
      }
      // What Cloud sells here when linked; something it doesn't is still named from the built-in list, and refused by it.
      const sold = opts?.products?.find(({ id, sizes }) => id === line.productId && sizes.length > 0);
      const known = productById(line.productId);
      const product = sold ?? known;
      const size = product && (sizeById(product, line.sizeId) ?? (known && sizeById(known, line.sizeId)));
      const option = product && (optionById(product, line.optionId) ?? (known && optionById(known, line.optionId)));
      if (!product || !size || !option)
        throw new BadRequestException(`Unknown product, size or option: ${line.productId}`);
      const photo = facts.get(line.assetId!)!;
      const crop = line.crop ?? DEFAULT_CROP;
      const reason = unprintableReason(
        photo,
        opts?.products?.filter(({ sizes }) => sizes.length > 0),
      );
      const quality = printQuality(photo, size, crop);
      const best = largestGoodSize(photo, product, crop);
      const rawPrice = unitPrice(size, option);
      const scaledPrice = profile ? this.scaleAmount(rawPrice, profile) : rawPrice;
      const ppi = photo.isVideo ? null : printPpi(photo, size, crop);
      const itemAvailable = pickup
        ? pickupAllowed.has(`${product.id}:${size.id}`) && withinPickupLimits(line.quantity, ppi)
        : !unavailable.includes(product.id);
      priced.push({
        line,
        item: {
          assetId: line.assetId!,
          revisionId: photo.revisionId,
          projectId: null,
          productId: product.id,
          sizeId: size.id,
          optionId: option.id,
          crop,
          quantity: line.quantity,
          title: lineTitle(product, size),
          detail: `${product.optionLabel}: ${option.label}`,
          unitPrice: scaledPrice,
        },
        ppi,
        quality: reason ? 'unprintable' : quality,
        largestGoodSizeId: best?.id ?? null,
        warning:
          !reason && quality === 'low'
            ? `Too small for ${sizeLabel(size)}. This photo is ${photo.width} × ${photo.height} pixels, so it will look soft at this size.${best ? ` The largest size that will look good is ${sizeLabel(best)}.` : ''}`
            : null,
        unprintableReason: reason,
        available: itemAvailable,
        photoIds: [],
      });
    }
    return priced;
  }

  /** The facts of photos this person may print; refuses the request when any may not be. */
  private async printableFacts(auth: AuthDto, ids: string[]): Promise<Map<string, PrintAssetFacts>> {
    if (ids.length === 0) return new Map();
    await this.requireAccess({ auth, permission: Permission.AssetDownload, ids });
    const hidden = await this.hiddenFrom(auth, ids);
    const facts = new Map((await this.printRepository.getAssetFacts(ids)).map((fact) => [fact.id, fact]));
    for (const id of ids) {
      const fact = facts.get(id);
      if (!fact || fact.trashed || hidden.has(id)) throw new BadRequestException('Not found or no access');
      // Locked items print only for their owner; a partner's Locked items reach a partner only as locked copies,
      // which are never printable (rule-hidden items reach partners the same way).
      if (fact.locked && (fact.ownerId !== auth.user.id || fact.partnerCopy)) {
        throw new ForbiddenException('Locked items can only be printed by their owner');
      }
    }
    return facts;
  }

  async ownProject(auth: AuthDto, id: string) {
    const project = await this.printRepository.getProject(id);
    if (!project || project.ownerId !== auth.user.id) throw new NotFoundException('Project not found');
    return project;
  }

  /** A design as it would be ordered: in the country's store, with the proof that was approved. Cloud has the price. */
  private async priceDesignLine(
    auth: AuthDto,
    line: PrintLine,
    stored: PrintProjectRow,
    countryCode: string,
  ): Promise<PricedLine> {
    const store = await this.designStore(countryCode);
    const { project } = await this.forSession(auth, stored);
    const { design, product } = stored.pages as DesignPages;
    const sold = store && designProduct(store.products, design.productId, design.variantId);
    const { approved } = await this.designState(auth, project);
    const { title, detail, minQuantity } = sold ?? product;
    return {
      line,
      item: {
        assetId: null,
        revisionId: null,
        projectId: stored.id,
        productId: design.productId,
        sizeId: null,
        optionId: null,
        variantId: design.variantId,
        designRevision: stored.revision,
        crop: null,
        quantity: line.quantity,
        title: project.title === title ? title : `${title}: ${project.title}`,
        detail,
        unitPrice: 0,
        document: stored.pages,
      },
      ppi: null,
      quality: 'good',
      largestGoodSizeId: null,
      warning: null,
      unprintableReason: line.quantity < minQuantity ? `This is sold in sets of ${minQuantity} or more.` : null,
      available: !!sold,
      needsApproval: !!sold && !(approved && isSamePrint(sold, product)),
      photoIds: designAssetIds(design),
    };
  }

  /**
   * Of these photos, the ones a design may print for this person now. Stricter than a print: nothing Locked, hidden or
   * matched by anyone's Locked rules, whoever owns it and whether or not the PIN was entered.
   */
  async designPhotos(auth: AuthDto, ids: string[]): Promise<Map<string, PrintAssetFacts>> {
    if (ids.length === 0) return new Map();
    const facts = await this.printRepository.getAssetFacts(ids);
    const granted = await this.checkAccess({ auth, permission: Permission.AssetDownload, ids });
    const hidden = await this.printRepository.getHiddenFromSession(ids, {
      ...getHiddenContentQueryOptions(auth),
      ...everyOwnersRules,
    });
    return new Map(
      facts
        .filter(
          ({ id, locked, trashed, isVideo }) => !locked && !trashed && !isVideo && granted.has(id) && !hidden.has(id),
        )
        .map((fact) => [fact.id, fact]),
    );
  }

  /**
   * The file of each photo a design prints now, and what stands for its content. An edit is a file of its own; a crop
   * or turn is written over the last one, so that goes by the file's size and time.
   */
  async designSources(photos: Map<string, PrintAssetFacts>) {
    const sources = new Map<string, { path: string; version: string }>();
    for (const { id, revisionId } of photos.values()) {
      const source = await this.printRepository.getPrintSource(id, revisionId);
      if (source) sources.set(id, { path: source.path, version: await photoVersion(source) });
    }
    return sources;
  }

  /** One short name for the photos as they are now. */
  designVersion(sources: Map<string, { version: string }>) {
    const all = [...sources].map(([id, { version }]) => `${id} ${version}`).toSorted();
    return createHash('sha256').update(all.join('\n')).digest('base64url');
  }

  /** A design with what is wrong with it now, and whether the proof that was approved is still what it would print. */
  async designState(auth: AuthDto, project: Pick<PrintProjectRow, 'pages' | 'revision'>) {
    const { design, product, approved } = project.pages as DesignPages;
    const ids = designAssetIds(design);
    const photos = await this.designPhotos(auth, ids);
    const sources = await this.designSources(photos);
    const issues = checkDesign(design, product, photos);
    return {
      document: withoutPhotos(design, photos),
      issues,
      photos,
      sources,
      version: this.designVersion(sources),
      approved:
        approved?.revision === project.revision &&
        !issues.some(({ level }) => level === 'stop') &&
        ids.every((id) => !photos.get(id)?.editPending && sources.get(id)?.version === approved.photos[id]),
    };
  }

  private async priceProjectLine(auth: AuthDto, line: PrintLine, countryCode: string): Promise<PricedLine> {
    const project = await this.ownProject(auth, line.projectId!);
    if (project.trashedAt) throw new BadRequestException('This project is in the trash');
    if (project.kind === 'design') return this.priceDesignLine(auth, line, project, countryCode);
    const { unitPrice: price, detail, photoIds, made } = this.projectFacts(project);
    const { title } = (await this.forSession(auth, project)).project;
    return {
      line,
      item: {
        assetId: null,
        revisionId: null,
        projectId: project.id,
        productId: project.kind,
        sizeId: project.productId,
        optionId: project.kind === 'book' ? (project.pages as BookDocument).cover : null,
        crop: null,
        quantity: line.quantity,
        title: project.kind === 'book' && title !== PROJECT_NAMES.book ? `Photo book: ${title}` : title,
        detail,
        unitPrice: price,
        document: project.pages,
      },
      ppi: null,
      quality: 'good',
      largestGoodSizeId: null,
      warning: null,
      unprintableReason: photoIds.length === 0 ? 'This project has no photos yet.' : null,
      available: made,
      photoIds,
    };
  }

  /** `made`: still sold in this size and cover, as far as this server knows. Cloud's own answer goes first. */
  private projectFacts(project: Pick<PrintProjectRow, 'kind' | 'productId' | 'pages'>) {
    if (project.kind === 'book') {
      const book = project.pages as BookDocument;
      const size = bookSizeById(book.sizeId) ?? BOOK_SIZES[0];
      return {
        unitPrice: bookPrice(size, book.cover, book.pages),
        made: !size.retired && bookCovers(size.soft).includes(book.cover),
        detail: `${size.label}, ${book.cover} cover, ${book.pages} pages`,
        photoIds: [...new Set([...(book.coverId ? [book.coverId] : []), ...book.spreads.flatMap((s) => s.photoIds)])],
      };
    }
    if (project.kind === 'design') {
      const { design, product } = project.pages as DesignPages;
      return { unitPrice: 0, made: true, detail: product.detail, photoIds: designAssetIds(design) };
    }
    const calendar = project.pages as CalendarDocument;
    const size = calendarSizeById(calendar.sizeId) ?? CALENDAR_SIZES[0];
    return {
      unitPrice: size.price,
      made: !size.retired,
      detail: size.label,
      photoIds: [...new Set(calendar.months.flatMap((month) => (month.photoId ? [month.photoId] : [])))],
    };
  }

  /* ---------- Orders ---------- */

  async createOrder(auth: AuthDto, dto: PrintOrderCreateDto, hostname?: string): Promise<PrintOrderResponse> {
    this.requireUser(auth);
    if (dto.consentAccepted !== true) {
      throw new BadRequestException('Consent is required before sharing photos with a print partner.');
    }
    if (this.isProduction() && dto.paymentToken) {
      throw new BadRequestException('Sandbox payment tokens are not accepted in production.');
    }
    const returnUrl = await this.validateReturnUrl(dto.returnUrl, hostname);
    // Before anything else can refuse it: a retry of a payment that went through answers with its order.
    const paid = await this.findPaidRepeat(auth.user.id, dto.idempotencyKey, { shootId: null });
    if (paid) return this.showRepeat(auth, paid);
    if (!(await this.cloudLinked())) {
      throw this.cloudUnlinkedException();
    }
    const isPickup = dto.fulfillmentMode === 'pickup' || dto.providerId === 'walgreens' || dto.speedId === 'pickup_1hr';
    if (isPickup && !dto.pickupStore) {
      throw new BadRequestException('Choose a Walgreens store for 1-hour pickup.');
    }
    const countryInput = isPickup ? 'US' : (dto.address.countryCode ?? dto.address.country);
    const profile = findPrintCountryProfile(countryInput);
    const speedId = isPickup ? 'pickup_1hr' : dto.speedId;
    const priced = await this.priceOrder(auth, dto.items, { country: profile?.code, pickup: isPickup, speedId });
    const { lines, totals, currency } = priced;
    const photos = await this.printableFacts(auth, [
      ...new Set(lines.flatMap(({ item, photoIds }) => (item.assetId ? [item.assetId] : photoIds))),
    ]);
    // Read after pricing: an edit finished in between makes the priced version an old one too.
    const outdated = lines.some(({ item }) => item.assetId && photos.get(item.assetId)?.revisionId !== item.revisionId);
    if (outdated || photos.values().some((photo) => photo.editPending)) {
      throw new ConflictException({
        message: 'The latest edit of a photo is still being made. Try again in a moment.',
        code: 'edit_pending',
      });
    }
    if (lines.some((line) => line.photoIds.some((id) => photos.get(id)?.isVideo))) {
      throw new ConflictException({ message: 'A book or calendar has a video in it', code: 'unprintable' });
    }
    if (isPickup) {
      const unavailable = lines.find((line) => !line.available);
      if (unavailable) {
        throw new ConflictException({
          message: `${unavailable.item.title} is not available for store pickup.`,
          code: 'unavailable',
        });
      }
      const unprintable = lines.find((line) => line.unprintableReason);
      if (unprintable) {
        throw new ConflictException({ message: unprintable.unprintableReason, code: 'unprintable' });
      }
    } else {
      if (!dto.address.line1.trim() || !dto.address.city.trim()) {
        throw new BadRequestException('Enter a street address and city for delivery.');
      }
      this.requireOrderable(
        lines.map((line) => ({
          ...line,
          name: line.item.title,
          unprintableReason:
            line.unprintableReason ??
            (line.needsApproval ? 'Check this design and approve its proof before you order it.' : null),
        })),
        dto.address,
      );
    }
    this.requireExpectedTotal(totals.total, dto.expectedTotal);
    const nowIso = new Date().toISOString();
    const orderInput: NewPrintOrder = {
      ownerId: auth.user.id,
      items: lines.map((line) => line.item),
      totals,
      currency,
      speedId,
      address: dto.address,
      idempotencyKey: dto.idempotencyKey,
      shootId: null,
      client: null,
    };
    const cloudLink = this.printCloud ? await this.printCloud.link() : null;
    const arrives = { _arrivesFrom: priced.arrivesFrom, _arrivesTo: priced.arrivesTo };

    // Walgreens US 1-hour pickup: pay in store (no upfront card required).
    if (isPickup) {
      if (this.isProduction() && (!this.printCloud || !cloudLink)) {
        throw this.cloudUnlinkedException();
      }
      const order = await this.recordOrReuseOrder(orderInput);
      if (order.payment === 'paid') return mapPrintOrder(order);
      let cloudOrderId: string | null = order.cloudOrderId;
      let uploadSlotsJson: string | undefined;
      let pickupCode: string | null;
      if (this.printCloud && cloudLink) {
        const photoCount = Math.max(
          1,
          lines.reduce((sum, l) => sum + (l.item.assetId ? 1 : l.photoIds.length), 0),
        );
        const cloudOrder = await this.submitCloudCreateOrder(order, auth.user.id, {
          idempotencyKey: dto.idempotencyKey,
          serverOrderId: order.id,
          orderKind: 'household',
          countryCode: 'US',
          providerId: 'walgreens',
          fulfillmentMode: 'pickup',
          speedId: 'pickup_1hr',
          consentAccepted: dto.consentAccepted,
          consentVersion: dto.consentVersion ?? 'prints-share-v1',
          consentPhotoCount: photoCount,
          address: { ...dto.address, countryCode: 'US' },
          pickupStore: dto.pickupStore,
          returnUrl,
          items: this.cloudOrderItems(lines),
        });
        cloudOrderId = cloudOrder.cloudOrderId;
        pickupCode = cloudOrder.pickupCode ?? null;
        if (cloudOrder.uploadSlots.length > 0) {
          uploadSlotsJson = JSON.stringify(cloudOrder.uploadSlots);
        }
      } else {
        // Local non-production sandbox only: synthetic pickup code for offline testing.
        pickupCode = `WG${createHash('sha256').update(order.id).digest('hex').slice(0, 6).toUpperCase()}`;
      }
      const metaEvents: Record<string, string> = {
        ...order.events,
        ordered: order.events.ordered ?? nowIso,
        _providerId: 'walgreens',
        _fulfillmentMode: 'pickup',
        _checkoutMode: 'pay_in_store',
        ...(pickupCode ? { _pickupCode: pickupCode } : {}),
        _pickupStore: JSON.stringify(dto.pickupStore),
        ...arrives,
        _consentAcceptedAt: nowIso,
        ...(uploadSlotsJson ? { _uploadSlots: uploadSlotsJson } : {}),
      };
      await this.printRepository.updateOrder(order.id, {
        ...(cloudOrderId ? { cloudOrderId } : {}),
        events: metaEvents,
      });
      const marked = await this.markPaid(order.id, cloudOrderId ?? `walgreens-pickup-${order.id}`);
      return mapPrintOrder({ ...marked, cloudOrderId: cloudOrderId ?? marked.cloudOrderId, events: metaEvents });
    }

    // Unified Frameleaf Cloud Store checkout (required in Production; used whenever linked without sandbox token).
    if (this.isProduction() && (!this.printCloud || !cloudLink)) {
      throw this.cloudUnlinkedException();
    }
    if (!dto.paymentToken && this.printCloud && cloudLink) {
      const order = await this.recordOrReuseOrder(orderInput);
      if (order.payment === 'paid') return mapPrintOrder(order);
      const photoCount = Math.max(
        1,
        lines.reduce((sum, l) => sum + (l.item.assetId ? 1 : l.photoIds.length), 0),
      );
      const cloudOrder = await this.submitCloudCreateOrder(order, auth.user.id, {
        idempotencyKey: dto.idempotencyKey,
        serverOrderId: order.id,
        orderKind: 'household',
        countryCode: profile?.code ?? 'CA',
        providerId: 'delivery',
        fulfillmentMode: 'delivery',
        speedId,
        consentAccepted: dto.consentAccepted,
        consentVersion: dto.consentVersion ?? 'prints-share-v1',
        consentPhotoCount: photoCount,
        address: { ...dto.address, countryCode: profile?.code ?? 'CA' },
        returnUrl,
        items: this.cloudOrderItems(lines),
      });
      const metaEvents: Record<string, string> = {
        ...order.events,
        ordered: order.events.ordered ?? nowIso,
        _providerId: 'delivery',
        _fulfillmentMode: 'delivery',
        _checkoutMode: 'cloud_store',
        ...(cloudOrder.checkoutUrl ? { _checkoutUrl: cloudOrder.checkoutUrl } : {}),
        ...(cloudOrder.uploadSlots.length > 0 ? { _uploadSlots: JSON.stringify(cloudOrder.uploadSlots) } : {}),
        ...arrives,
        _consentAcceptedAt: nowIso,
      };
      const updated = await this.printRepository.updateOrder(order.id, {
        cloudOrderId: cloudOrder.cloudOrderId,
        events: metaEvents,
      });
      return mapPrintOrder(updated ?? { ...order, cloudOrderId: cloudOrder.cloudOrderId, events: metaEvents });
    }

    if (this.isProduction()) {
      throw this.cloudUnlinkedException();
    }

    const order = await this.placeOrder(orderInput, dto.paymentToken);
    return mapPrintOrder(order);
  }

  private async recordOrReuseOrder(input: NewPrintOrder): Promise<PrintOrderRow> {
    const recorded = await this.printRepository.createOrder(input);
    if ('limited' in recorded) {
      throw new HttpException(
        { message: 'Too many orders right now.', code: 'rate_limited' },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const { order, created } = recorded;
    if (!created) {
      this.requireSameBuyer(order, { shootId: input.shootId, recipientId: input.client?.recipientId });
      if (order.payment === 'paid') return order;
      if (!sameOrder(order, input)) {
        if (order.payment === 'pending') throw this.unconfirmed();
        throw new ConflictException({ message: 'This idempotency key belongs to another order', code: 'idempotency' });
      }
      if (order.payment !== 'pending') {
        const reopened = await this.printRepository.setPayment(order.id, 'pending');
        if (!reopened) {
          const current = await this.printRepository.getOrder(order.id);
          if (current?.payment === 'paid') return current;
        }
      }
    }
    return order;
  }

  private async submitCloudCreateOrder(
    order: PrintOrderRow,
    ownerId: string,
    payload: Record<string, unknown>,
  ): Promise<CloudPrintOrderCreated> {
    try {
      const created = await this.printCloud!.createOrder(ownerId, payload);
      // Cloud's price changed since it was asked a moment ago. Its order stays unpaid and runs out. A pickup order is
      // already placed by now, and paid for in the store.
      if (created.checkoutMode !== 'pay_in_store') {
        this.requireExpectedTotal(created.totals.total, order.totals.total);
      }
      return created;
    } catch (error) {
      if (!isCloudOrderId(order.cloudOrderId)) {
        await this.printRepository.setPayment(order.id, 'failed').catch(() => {});
      }
      this.logger.warn(`Cloud createOrder failed for print order ${order.id}: ${error}`);
      if (error instanceof FrameleafCloudError) throw this.cloudRefusal(error) ?? this.unreachable();
      if (error instanceof HttpException && error.getStatus() < 500) throw error;
      throw this.unreachable();
    }
  }

  /** Cloud's own words for an address it can't deliver to, or something it doesn't sell there; null for the rest. */
  private cloudRefusal({ status, message, envelope }: FrameleafCloudError) {
    const reason = envelope?.data?.reason;
    if (status === 422 || (status === 409 && reason === 'undeliverable')) {
      return new ConflictException({ message, code: 'undeliverable' });
    }
    if (status === 409 && reason === 'unavailable') return new ConflictException({ message, code: 'unavailable' });
    return null;
  }

  /** The buyer pays what they were shown, or is asked again. */
  requireExpectedTotal(total: number, expected: number) {
    if (total === expected) return;
    throw new ConflictException({
      message: 'The price changed since you saw it. Nothing was charged. Check the new total and pay again.',
      code: 'price_changed',
    });
  }

  private requireSameBuyer(order: PrintOrderRow, buyer: { shootId: string | null; recipientId?: string }) {
    if (order.shootId !== buyer.shootId || order.client?.recipientId !== buyer.recipientId) {
      throw new ConflictException({ message: 'This idempotency key belongs to another order', code: 'idempotency' });
    }
  }

  private unconfirmed() {
    return new ServiceUnavailableException({
      message: 'We couldn’t confirm your payment. Try again: you won’t be charged twice for the same order.',
      code: 'unconfirmed',
    });
  }

  /**
   * The paid order this key already made. An attempt whose charge got no answer is settled with checkout first, so
   * whatever the buyer does next (the price, the photos or the product may have changed) can't pay for it twice.
   */
  async findPaidRepeat(
    ownerId: string,
    idempotencyKey: string,
    buyer: { shootId: string | null; recipientId?: string },
  ): Promise<PrintOrderRow | undefined> {
    const order = await this.printRepository.getOrderByKey(ownerId, idempotencyKey);
    if (!order) return;
    this.requireSameBuyer(order, buyer);
    if (order.payment === 'paid') {
      if (order.fulfilment === 'preparing') await this.queueRender(order.id);
      return order;
    }
    if (order.payment !== 'pending') return;
    if (isCloudOrderId(order.cloudOrderId) && this.printCloud) {
      let cloud: CloudPrintOrderStatus;
      try {
        cloud = await this.printCloud.getOrder(order.ownerId, order.cloudOrderId);
      } catch {
        throw this.unconfirmed();
      }
      if (isCloudSettled(cloud)) {
        return this.markPaid(order.id, order.cloudOrderId);
      }
      if (cloud.paymentStatus === 'failed' || cloud.status === 'cancelled') {
        const settled = await this.printRepository.setPayment(order.id, 'failed');
        return settled ? undefined : this.printRepository.getOrder(order.id);
      }
      // Still awaiting payment on Frameleaf Cloud Store: return the existing pending order (with its checkoutUrl).
      return order;
    }
    if (this.isProduction()) {
      throw this.unconfirmed();
    }
    const result = await this.cloudCheckout.lookup(order.id).catch(() => {
      throw this.unconfirmed();
    });
    if (result.outcome === 'paid') return this.markPaid(order.id, result.paymentId);
    if (result.outcome === 'unreachable') throw this.unconfirmed();
    const settled = await this.printRepository.setPayment(order.id, 'failed');
    // another request recorded the charge meanwhile
    return settled ? undefined : this.printRepository.getOrder(order.id);
  }

  private queueRender(id: string) {
    return this.jobRepository.queue({ name: JobName.PrintOrderRender, data: { id } });
  }

  /**
   * Records the order unpaid, pays with the order id as the charge's reference, then marks it paid and starts it. A
   * repeat of the same idempotency key returns the order it made; one not yet paid (declined, unreachable, or cut
   * off mid-charge) tries the same charge again, so a retry never pays twice. A failed charge leaves the order unpaid,
   * never listed and never made. ponytail: two repeats racing a pending charge both ask checkout, which must treat one
   * reference as one charge (the sandbox does); add a row lock if the real checkout can't.
   */
  async placeOrder(
    input: NewPrintOrder,
    paymentToken: string | null,
    limit?: { recipientId: string; max: number; since: Date },
  ): Promise<PrintOrderRow> {
    const recorded = await this.printRepository.createOrder(input, limit);
    if ('limited' in recorded) {
      throw new HttpException(
        { message: 'Too many orders from this gallery just now. Try again later.', code: 'rate_limited' },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const { order, created } = recorded;
    if (!created) this.requireSameBuyer(order, { shootId: input.shootId, recipientId: input.client?.recipientId });
    if (order.payment === 'paid') return order;
    if (!created) {
      // The charge is for what was recorded, so a repeat may only ask for exactly that.
      if (!sameOrder(order, input)) {
        // Another request may be charging it right now, so the buyer must not be sent off with a new key.
        if (order.payment === 'pending') throw this.unconfirmed();
        throw new ConflictException({ message: 'This idempotency key belongs to another order', code: 'idempotency' });
      }
      // Pending again while it is tried again, so a crash mid-charge is settled like a first attempt's.
      if (order.payment !== 'pending') await this.printRepository.setPayment(order.id, 'pending');
    }
    let result: CheckoutResult;
    try {
      result = await this.cloudCheckout.charge({
        reference: order.id,
        amount: order.totals.total,
        currency: order.currency,
        paymentToken,
      });
    } catch (error) {
      // It may have been charged: the order stays pending, and `settlePendingOrders` asks checkout what became of it.
      this.logger.error(`Print order ${order.id}: no answer to its charge: ${error}`);
      throw this.unconfirmed();
    }
    if (result.outcome === 'declined') {
      await this.printRepository.setPayment(order.id, 'declined');
      throw new HttpException(
        {
          message: 'Your card was declined. Nothing was charged. Check the card details, or try another card.',
          code: 'declined',
        },
        HttpStatus.PAYMENT_REQUIRED,
      );
    }
    if (result.outcome === 'unreachable') {
      await this.printRepository.setPayment(order.id, 'failed');
      throw new ServiceUnavailableException({
        message: "We couldn't reach Frameleaf Cloud. Nothing was charged and your basket is kept.",
        code: 'unreachable',
      });
    }
    return this.markPaid(order.id, result.paymentId);
  }

  /** Records a charge; only the request whose update wins queues the order's files. */
  private async markPaid(id: string, paymentId: string): Promise<PrintOrderRow> {
    const paid = await this.printRepository.setPayment(id, 'paid', paymentId);
    if (!paid) return (await this.printRepository.getOrder(id))!;
    await this.queueRender(paid.id);
    return paid;
  }

  /**
   * Orders left `pending` (a crash between the charge and recording it) are settled by asking checkout about the
   * charge with the order's id: paid ones are made, the rest are marked failed.
   */
  async settlePendingOrders(ownerId?: string) {
    const before = new Date(Date.now() - PENDING_SETTLE_MS);
    for (const order of await this.printRepository.getPendingOrders(before, ownerId)) {
      if (isCloudOrderId(order.cloudOrderId) && this.printCloud) {
        try {
          const cloud = await this.printCloud.getOrder(order.ownerId, order.cloudOrderId);
          if (isCloudSettled(cloud)) {
            await this.markPaid(order.id, order.cloudOrderId);
          } else if (cloud.paymentStatus === 'failed' || cloud.status === 'cancelled') {
            await this.printRepository.setPayment(order.id, 'failed');
          }
        } catch {
          continue;
        }
        continue;
      }
      if (this.isProduction()) {
        await this.printRepository.setPayment(order.id, 'failed');
        continue;
      }
      let result: CheckoutResult | { outcome: 'none' };
      try {
        result = await this.cloudCheckout.lookup(order.id);
      } catch {
        continue;
      }
      if (result.outcome === 'paid') await this.markPaid(order.id, result.paymentId);
      else if (result.outcome !== 'unreachable') await this.printRepository.setPayment(order.id, 'failed');
    }
  }

  /** Refuses an order the lab can't deliver or make, or with lines that can't be printed. */
  requireOrderable(
    lines: { available: boolean; unprintableReason: string | null; name: string }[],
    address: PrintAddress,
  ) {
    const undeliverable = this.lab.deliverable(address);
    if (undeliverable) {
      throw new ConflictException({
        message: `We can't deliver to this address. ${undeliverable}`,
        code: 'undeliverable',
      });
    }
    const unavailable = lines.find((line) => !line.available);
    if (unavailable) {
      throw new ConflictException({ message: `${unavailable.name} is not available right now.`, code: 'unavailable' });
    }
    const unprintable = lines.find((line) => line.unprintableReason);
    if (unprintable) {
      throw new ConflictException({ message: unprintable.unprintableReason, code: 'unprintable' });
    }
  }

  async getOrders(auth: AuthDto): Promise<PrintOrderListResponseDto> {
    this.requireUser(auth);
    await this.settlePendingOrders(auth.user.id);
    const orders = await this.printRepository.getOrders(auth.user.id);
    const synced = await Promise.all(orders.map((order) => this.syncOrderSometimes(order)));
    return { orders: await Promise.all(synced.map((order) => this.showOrder(auth, order))) };
  }

  private async ownOrder(auth: AuthDto, id: string) {
    this.requireUser(auth);
    const order = await this.printRepository.getOrder(id);
    if (!order || order.ownerId !== auth.user.id || order.shootId) throw new NotFoundException('Order not found');
    return order;
  }

  async getOrder(auth: AuthDto, id: string): Promise<PrintOrderResponse> {
    return this.showOrder(auth, await this.syncOrder(await this.ownOrder(auth, id)));
  }

  /** The order a repeated attempt made. One still to be paid is no use without its payment page, so that needs the PIN. */
  private async showRepeat(auth: AuthDto, order: PrintOrderRow): Promise<PrintOrderResponse> {
    const shown = await this.showOrder(auth, order);
    const checkoutUrl = order.events._checkoutUrl;
    if (order.payment === 'paid' || !checkoutUrl || shown.checkoutUrl) return shown;
    if (await this.hasPin(auth)) requireElevatedPermission(auth);
    return { ...shown, checkoutUrl };
  }

  /**
   * An order as this session may see it: where it is, what it cost and where it goes always show. A photo hidden now
   * keeps its line, without the photo. Without the PIN, a book or calendar that has one, or was made from a Locked
   * album, has no name, and Cloud's payment page, which names it, is left out.
   */
  private async showOrder(auth: AuthDto, order: PrintOrderRow): Promise<PrintOrderResponse> {
    const photosOf = (item: PrintOrderItem) =>
      item.assetId ? [item.assetId] : this.projectFacts(orderedProject(item)).photoIds;
    const ids = [...new Set(order.items.flatMap((item) => photosOf(item)))];
    const { hidden, own } = await this.secretPhotos(auth, ids);
    let nameless = false;
    const items: PrintOrderItem[] = [];
    for (const item of order.items) {
      if (item.assetId) {
        items.push(hidden.has(item.assetId) ? { ...item, assetId: null } : item);
        continue;
      }
      const secret =
        !auth.session?.hasElevatedPermission &&
        (photosOf(item).some((id) => own.has(id)) || (await this.isFromLockedAlbum(item.projectId!)));
      items.push(secret ? { ...item, title: PROJECT_NAMES[orderedProject(item).kind] } : item);
      nameless ||= secret;
    }
    const shown = mapPrintOrder({ ...order, items });
    return nameless ? { ...shown, checkoutUrl: null } : shown;
  }

  /**
   * Which of these photos this session may not see (`hidden`), and which of those are the person's own (`own`). One
   * deleted for good may have been Locked, if this person has a PIN at all: nothing can say so any more.
   */
  private async secretPhotos(auth: AuthDto, ids: string[]) {
    const facts = await this.printRepository.getAssetFacts(ids);
    const hidden = await this.hiddenFrom(auth, ids);
    const own = new Set(facts.flatMap(({ id, ownerId }) => (ownerId === auth.user.id && hidden.has(id) ? [id] : [])));
    const known = new Set(facts.map(({ id }) => id));
    const gone = auth.session?.hasElevatedPermission ? [] : ids.filter((id) => !known.has(id));
    if (gone.length > 0 && (await this.hasPin(auth))) {
      for (const id of gone) {
        hidden.add(id);
        own.add(id);
      }
    }
    return { facts, hidden, own };
  }

  private async hasPin(auth: AuthDto) {
    return !!(await this.userRepository.getForPinCode(auth.user.id))?.pinCode;
  }

  private async isFromLockedAlbum(projectId: string) {
    const project = await this.printRepository.getProject(projectId);
    return !!project && this.hasLockedSource(project);
  }

  private async hasLockedSource({ source }: Pick<PrintProjectRow, 'source'>) {
    const { kind, id } = source as { kind?: string; id?: string | null };
    return kind === 'album' && !!id && (await this.printRepository.isAlbumLocked(id));
  }

  private hiddenFrom(auth: AuthDto, ids: string[]) {
    return this.printRepository.getHiddenFromSession(ids, {
      ...getHiddenContentQueryOptions(auth),
      ...getOthersRulesQueryOptions(auth),
    });
  }

  /** "If something arrived damaged or printed badly, we reprint it at no cost." */
  async reportProblem(auth: AuthDto, id: string, dto: PrintProblemDto): Promise<PrintOrderResponse> {
    const order = await this.syncOrder(await this.ownOrder(auth, id));
    if (order.problem) throw new ConflictException({ message: 'A problem is already reported', code: 'reported' });
    if (!['shipped', 'delivered'].includes(order.status)) {
      throw new ConflictException({ message: 'Report a problem once the order has arrived', code: 'not_arrived' });
    }
    if (isCloudOrderId(order.cloudOrderId) && this.printCloud) {
      try {
        await this.printCloud.reportProblem(order.ownerId, order.cloudOrderId, dto.text);
      } catch (error) {
        this.logger.warn(`Cloud reportProblem failed for order ${order.id}: ${error}`);
        throw new ServiceUnavailableException({
          message: 'Could not reach Frameleaf Cloud to report this problem. Try again.',
          code: 'unreachable',
        });
      }
    }
    const updated = await this.printRepository.updateOrder(
      order.id,
      { status: 'problem', problem: { at: new Date().toISOString(), text: dto.text } },
      order.status,
    );
    if (!updated) throw new ConflictException({ message: 'The order just changed. Try again.', code: 'changed' });
    return this.showOrder(auth, updated);
  }

  /** "Order again": the same items at today's prices, for the basket. Nothing is ordered. */
  async orderAgain(auth: AuthDto, id: string): Promise<PrintQuoteResponseDto> {
    const order = await this.ownOrder(auth, id);
    const lines: PrintLine[] = order.items.map((item) =>
      item.projectId
        ? { projectId: item.projectId, productId: item.productId, quantity: item.quantity }
        : {
            assetId: item.assetId!,
            productId: item.productId,
            sizeId: item.sizeId ?? undefined,
            optionId: item.optionId ?? undefined,
            quantity: item.quantity,
            crop: item.crop ?? undefined,
          },
    );
    const isPickup =
      order.events?._fulfillmentMode === 'pickup' ||
      order.events?._providerId === 'walgreens' ||
      order.speedId === 'pickup_1hr';
    const address = order.address as PrintAddress;
    const countryInput = isPickup ? 'US' : (address?.countryCode ?? address?.country);
    const country = findPrintCountryProfile(countryInput)?.code;
    return this.quoteResponse(
      await this.priceOrder(auth, lines, { country, pickup: isPickup, speedId: order.speedId }),
    );
  }

  private lastSynced = new Map<string, number>();
  /**
   * Lists sync an order at most every few minutes; the nightly job and opening one order sync it always.
   * ponytail: per-process memory, so each worker asks once per window; a `syncedAt` column if that ever matters.
   */
  async syncOrderSometimes(order: PrintOrderRow): Promise<PrintOrderRow> {
    const now = Date.now();
    if (now - (this.lastSynced.get(order.id) ?? 0) < LIST_SYNC_MS) return order;
    this.lastSynced.set(order.id, now);
    return this.syncOrder(order);
  }

  /** Asks the lab (or Frameleaf Cloud relay) where an order is, and records (and tells the owner about) any change. */
  async syncOrder(order: PrintOrderRow, now = new Date()): Promise<PrintOrderRow> {
    if (isCloudOrderId(order.cloudOrderId) && this.printCloud) {
      return this.syncCloudOrder(order);
    }
    if (order.fulfilment !== 'submitted' || !order.cloudOrderId || !order.submittedAt) return order;
    if (order.status === 'reprint' || (order.status === 'delivered' && !order.problem)) return order;
    const lab = this.lab.status(
      {
        labOrderId: order.cloudOrderId,
        submittedAt: new Date(order.submittedAt),
        speedId: order.speedId,
        problemAt: order.problem ? new Date(order.problem.at) : null,
      },
      now,
    );
    const events = {
      ...preserveMetaEvents(order.events),
      ...lab.events,
      ...(order.events.ordered ? { ordered: order.events.ordered } : {}),
    };
    const changed =
      lab.status !== order.status ||
      JSON.stringify(events) !== JSON.stringify(order.events) ||
      JSON.stringify(lab.tracking) !== JSON.stringify(order.tracking) ||
      JSON.stringify(lab.reprint) !== JSON.stringify(order.reprint);
    if (!changed) return order;
    const updated = await this.printRepository.updateOrder(
      order.id,
      { status: lab.status, events, tracking: lab.tracking, reprint: lab.reprint },
      order.status,
    );
    // Another request recorded the change (and told the owner) first.
    if (!updated) return (await this.printRepository.getOrder(order.id)) ?? order;
    if (FILES_DONE.has(lab.status) && !FILES_DONE.has(order.status)) await this.removeOrderFiles(order);
    const notice = STATUS_NOTICE[lab.status];
    if (lab.status !== order.status && notice && !order.shootId) await this.notify(order, notice);
    return updated;
  }

  private async syncCloudOrder(order: PrintOrderRow): Promise<PrintOrderRow> {
    if (!this.printCloud || !isCloudOrderId(order.cloudOrderId)) return order;
    if (order.status === 'reprint' || (order.status === 'delivered' && !order.problem && order.payment === 'paid')) {
      return order;
    }
    let cloud;
    try {
      cloud = await this.printCloud.getOrder(order.ownerId, order.cloudOrderId);
    } catch (error) {
      this.logger.warn(`Cloud sync failed for print order ${order.id}: ${error}`);
      return order;
    }
    return (await this.applyCloudOrder(order, cloud)) ?? (await this.printRepository.getOrder(order.id)) ?? order;
  }

  /**
   * Records where Cloud says an order is now, and tells the owner about any change. Undefined when another request
   * changed the order meanwhile (and told the owner): this answer was not recorded.
   */
  private async applyCloudOrder(
    order: PrintOrderRow,
    cloud: CloudPrintOrderStatus,
  ): Promise<PrintOrderRow | undefined> {
    if (order.payment !== 'paid' && isCloudSettled(cloud)) {
      return this.markPaid(order.id, order.cloudOrderId!);
    }
    if (order.payment === 'pending') {
      if (cloud.paymentStatus === 'failed' || cloud.status === 'cancelled') {
        const failed = await this.printRepository.setPayment(order.id, 'failed');
        return failed ?? order;
      }
      return order;
    }
    const nextStatus = cloudProgress(cloud, order.status);
    if (!nextStatus) return this.stopCloudOrder(order, cloud);
    // The lab went on with an order recorded as failed, for example after a refund of only part of it (Cloud may still
    // say `refunded` then).
    const resumed = order.fulfilment === 'failed' && nextStatus !== 'ordered';
    const events: Record<string, string> = {
      ...preserveMetaEvents(order.events),
      ...(order.events._uploadSlots ? { _uploadSlots: order.events._uploadSlots } : {}),
      ...cloudArrival(cloud),
      ...cloud.events,
      ...(order.events.ordered ? { ordered: order.events.ordered } : {}),
      ...(cloud.pickupCode ? { _pickupCode: cloud.pickupCode } : {}),
    };
    const tracking = cloud.tracking ? { number: cloud.tracking.number, note: cloud.tracking.note } : order.tracking;
    const reprint = cloud.reprint ?? order.reprint;
    const changed =
      resumed ||
      nextStatus !== order.status ||
      JSON.stringify(events) !== JSON.stringify(order.events) ||
      JSON.stringify(tracking) !== JSON.stringify(order.tracking) ||
      JSON.stringify(reprint) !== JSON.stringify(order.reprint);
    if (!changed) return order;
    const updated = await this.printRepository.updateOrder(
      order.id,
      {
        status: nextStatus,
        events,
        tracking,
        reprint,
        ...(resumed ? { fulfilment: 'submitted', failure: null } : {}),
      },
      order.status,
    );
    if (!updated) return;
    if (FILES_DONE.has(nextStatus) && !FILES_DONE.has(order.status)) await this.removeOrderFiles(order);
    const notice = STATUS_NOTICE[nextStatus];
    if (nextStatus !== order.status && notice && !order.shootId) await this.notify(order, notice);
    return updated;
  }

  /** Cloud ended a paid order: recorded, and its owner told (as for any failed order), once. */
  private async stopCloudOrder(
    order: PrintOrderRow,
    cloud: Pick<CloudPrintOrderStatus, 'status' | 'failureReason'>,
  ): Promise<PrintOrderRow | undefined> {
    if (order.fulfilment === 'failed') return order;
    const failure = cloud.failureReason || cloud.status;
    const stopped = await this.printRepository.stopOrder(order.id, failure, order.status);
    if (!stopped) return;
    await this.removeOrderFiles(order);
    await this.notify(order, 'print-order-stopped');
    return stopped;
  }

  private async notify(order: PrintOrderRow, key: PrintNoticeKey) {
    try {
      const user = await this.userRepository.get(order.ownerId, {});
      if (!user) return;
      const { title, body } = printNoticeText(key, { number: orderNumber(order.id) }, localeOf(user.metadata));
      const item = await this.notificationRepository.create({
        userId: order.ownerId,
        type: NotificationType.SystemMessage,
        level:
          key === 'print-order-failed' || key === 'print-order-stopped'
            ? NotificationLevel.Error
            : NotificationLevel.Info,
        title,
        description: body,
        data: JSON.stringify({ kind: 'print-order', orderId: order.id }),
      });
      this.websocketRepository.clientSend('on_notification', order.ownerId, mapNotification(item));
    } catch (error) {
      this.logger.warn(`Print order notification not created: ${error}`);
    }
  }

  private orderFolder(order: Pick<PrintOrderRow, 'id' | 'ownerId'>) {
    return path.join(StorageCore.getFolderLocation(StorageFolder.Exports, order.ownerId), 'prints', order.id);
  }

  /**
   * Makes each line's print-ready file (the current edited version if any, cropped to the product's shape, sRGB,
   * JPEG quality 95 at the lab's pixels; a PDF for a book or calendar), then hands the order to the lab. A file
   * already made is kept, so a restart picks up where it stopped. Originals are only read. An order that can't be made
   * as ordered fails; anything else that goes wrong (a full disk, the lab not answering) leaves it being prepared, to
   * be tried again by the nightly job for a few days.
   */
  @OnJob({ name: JobName.PrintOrderRender, queue: QueueName.BackgroundTask })
  async handleOrderRender({ id }: JobOf<JobName.PrintOrderRender>): Promise<JobStatus> {
    const order = await this.printRepository.getOrder(id);
    if (!order || order.fulfilment !== 'preparing' || order.payment !== 'paid') return JobStatus.Skipped;
    const folder = this.orderFolder(order);
    const items = [...order.items];
    try {
      // Checked again now: a photo may have been Locked, hidden away or trashed since it was ordered.
      const assetIds = [...new Set(items.flatMap((item) => (item.assetId ? [item.assetId] : [])))];
      const allowed = await this.printablePhotos(order, assetIds);
      // A store order's photos must still be published in that gallery, for that client.
      const published = order.shootId
        ? new Set(
            (await this.workflow.printableCapturesFor(order.shootId, order.client?.recipientId ?? '')).map(
              (photo) => `${photo.captureId}:${photo.assetId}`,
            ),
          )
        : null;
      const stillPrintable = (item: PrintOrderItem) =>
        !item.assetId ||
        (allowed.has(item.assetId) && (!published || published.has(`${item.captureId}:${item.assetId}`)));
      if (items.some((item) => !stillPrintable(item))) {
        throw new PrintRefusedError(PHOTO_GONE);
      }
      for (const item of items) {
        if (item.designRevision) await this.requireDesignPhotos(order, item);
      }
      for (const [index, item] of items.entries()) {
        if (item.file && (await exists(item.file))) continue;
        const file = item.designRevision
          ? await this.renderDesignItem(item, path.join(folder, String(index + 1)))
          : item.projectId
            ? await this.renderProjectFile(
                { ...orderedProject(item), title: item.title },
                order,
                path.join(folder, `${index + 1}.pdf`),
                { ppi: this.lab.filePpi(), complete: true, viewerId: null },
              )
            : await this.renderPhotoFile(order, item, path.join(folder, `${index + 1}.jpg`));
        items[index] = { ...item, file };
        await this.printRepository.updateOrder(order.id, { items });
      }
      if (isCloudOrderId(order.cloudOrderId) && this.printCloud) {
        let slots: CloudPrintUploadSlot[] = [];
        if (order.events._uploadSlots) {
          try {
            slots = JSON.parse(order.events._uploadSlots) as CloudPrintUploadSlot[];
          } catch {
            slots = [];
          }
        }
        const slotFor = (candidate: CloudPrintUploadSlot[], index: number) =>
          candidate.find((s) => s.index === index) ?? candidate[index];
        const slotsReady = (candidate: CloudPrintUploadSlot[]) =>
          items.every((_, index) => {
            const slot = slotFor(candidate, index);
            if (!slot) return false;
            const expires = Date.parse(slot.expiresAt);
            return !Number.isNaN(expires) && expires > Date.now() + 30_000;
          });
        let refreshed = false;
        const refreshSlots = async () => {
          if (refreshed || typeof this.printCloud?.refreshUploadSlots !== 'function') return false;
          refreshed = true;
          slots = await this.printCloud.refreshUploadSlots(order.ownerId, order.cloudOrderId!);
          await this.printRepository.updateOrder(order.id, {
            events: { ...order.events, _uploadSlots: JSON.stringify(slots) },
          });
          return true;
        };
        if (!slotsReady(slots)) {
          await refreshSlots();
        }
        const uploadedFileIds: string[] = [];
        for (const [index, item] of items.entries()) {
          let slot = slotFor(slots, index);
          if (!slot || !item.file) {
            throw new Error(`Missing print upload slot or rendered file for order ${order.id} item ${index}`);
          }
          try {
            await this.printCloud.uploadFile(slot, item.file);
          } catch (error) {
            if (error instanceof PrintUploadHttpError && error.status === 403 && (await refreshSlots())) {
              slot = slotFor(slots, index);
              if (!slot) {
                throw new Error(`Missing refreshed upload slot for order ${order.id} item ${index}`, { cause: error });
              }
              await this.printCloud.uploadFile(slot, item.file);
            } else {
              throw error;
            }
          }
          uploadedFileIds.push(slot.fileId);
        }
        if (uploadedFileIds.length !== items.length) {
          throw new Error(`Incomplete print file uploads for order ${order.id}`);
        }
        const cloudStatus = await this.printCloud.submitFiles(order.ownerId, order.cloudOrderId, uploadedFileIds);
        const nextStatus = cloudProgress(cloudStatus, order.status);
        if (!nextStatus) {
          await this.stopCloudOrder(order, cloudStatus);
          return JobStatus.Failed;
        }
        const nextEvents: Record<string, string> = {
          ...preserveMetaEvents(order.events),
          ...cloudArrival(cloudStatus),
          ...cloudStatus.events,
          ...(order.events.ordered ? { ordered: order.events.ordered } : {}),
          ...(cloudStatus.pickupCode ? { _pickupCode: cloudStatus.pickupCode } : {}),
        };
        const submitted = await this.printRepository.updateOrder(
          order.id,
          {
            items,
            fulfilment: 'submitted',
            status: nextStatus,
            events: nextEvents,
            submittedAt: cloudStatus.submittedAt ? new Date(cloudStatus.submittedAt) : new Date(),
          },
          undefined,
          true,
        );
        // Stopped by another request while the files were sent; that request told the owner.
        return submitted ? JobStatus.Success : JobStatus.Failed;
      }
      if (this.isProduction()) {
        throw new PrintRefusedError('Sandbox print lab is not available in production.');
      }
      const { labOrderId } = await this.lab.submit({
        orderId: order.id,
        files: items.map((item) => ({
          path: item.file!,
          productId: item.productId,
          sizeId: item.sizeId,
          optionId: item.optionId,
          quantity: item.quantity,
        })),
        address: order.address as PrintAddress,
        speedId: order.speedId,
      });
      await this.printRepository.updateOrder(order.id, {
        items,
        fulfilment: 'submitted',
        cloudOrderId: labOrderId,
        submittedAt: new Date(),
      });
      return JobStatus.Success;
    } catch (error) {
      const locked = error instanceof LockedKeyUnavailableError;
      const late = Date.now() - new Date(order.createdAt).getTime() >= RENDER_GIVE_UP_MS;
      if (locked && !late) {
        deferForLockedKey(error);
        return JobStatus.Failed;
      }
      this.logger.error(`Print order ${order.id} could not be prepared: ${error}`);
      const refused = error instanceof PrintRefusedError;
      if (!refused && !late) return JobStatus.Failed;
      const failure = refused
        ? error.message
        : locked
          ? 'A photo in this order is Locked and was not unlocked in time. Nothing was sent to the print lab.'
          : 'The print files could not be made. Nothing was sent to the print lab.';
      // Recorded first, so a report that doesn't get through is made again later.
      const failed = await this.printRepository.updateOrder(
        order.id,
        { items, fulfilment: 'failed', failure },
        undefined,
        true,
      );
      await this.removeOrderFiles(order);
      if (!failed) return JobStatus.Failed;
      if (await this.reportCannotSupply(order)) return JobStatus.Success;
      await this.notify(order, 'print-order-failed');
      return JobStatus.Failed;
    }
  }

  /**
   * Tells Cloud about a paid order this server can't make, so the buyer gets their money back. True when the lab has the
   * order after all (the answer to sending its files was lost), which is then followed like any other.
   */
  private async reportCannotSupply({ id, ownerId, cloudOrderId }: PrintOrderRow): Promise<boolean> {
    if (!this.printCloud || !isCloudOrderId(cloudOrderId)) return false;
    const outcome = await this.printCloud.reportCannotSupply(ownerId, cloudOrderId);
    if (outcome === 'later') return false;
    const submitted = outcome === 'submitted';
    const current = await this.printRepository.getOrder(id);
    await this.printRepository.updateOrder(id, {
      events: { ...current?.events, _supplyReported: new Date().toISOString() },
      ...(submitted ? { fulfilment: 'submitted', failure: null, submittedAt: new Date() } : {}),
    });
    return submitted;
  }

  private async reportFailedOrders() {
    if (!this.printCloud || !(await this.printCloud.link())) return;
    for (const order of await this.printRepository.getUnreportedFailedOrders()) await this.reportCannotSupply(order);
  }

  /**
   * Of these photos, the ones an order may still print: not trashed, and not Locked unless it is the owner's own
   * (never a partner's locked copy, and never in a Clients print store order).
   */
  private async printablePhotos(order: Pick<PrintOrderRow, 'ownerId' | 'shootId'>, assetIds: string[]) {
    const facts = await this.printRepository.getAssetFacts(assetIds);
    let ids = facts
      .filter(
        (fact) =>
          !fact.trashed && (!fact.locked || (fact.ownerId === order.ownerId && !fact.partnerCopy && !order.shootId)),
      )
      .map((fact) => fact.id);
    if (!order.shootId && ids.length > 0) {
      // The same eligibility a quote checks, for the owner now: still theirs, or still shared with them (partner,
      // album or item share), and not hidden by another owner's Locked rules. The owner's own Locked and hidden
      // items stay printable for them (they act normally for their owner).
      const owner = { user: { id: order.ownerId }, session: { hasElevatedPermission: true } } as AuthDto;
      const granted = await this.checkAccess({ auth: owner, permission: Permission.AssetDownload, ids });
      const hidden = await this.printRepository.getHiddenFromOthers(ids, order.ownerId);
      ids = ids.filter((id) => granted.has(id) && !hidden.has(id));
    }
    return new Set(ids);
  }

  private async requireDesignPhotos({ ownerId }: Pick<PrintOrderRow, 'ownerId'>, item: PrintOrderItem) {
    const owner = { user: { id: ownerId }, session: { hasElevatedPermission: true } } as AuthDto;
    const ids = designAssetIds((item.document as DesignPages).design);
    const photos = await this.designPhotos(owner, ids);
    if (photos.size < ids.length) throw new PrintRefusedError(PHOTO_GONE);
  }

  /** A design as it was ordered, from the version of each photo that was in the approved proof. */
  private async renderDesignItem(item: PrintOrderItem, base: string) {
    const { design, product, approved } = item.document as DesignPages;
    const photos = new Map<string, PrintPicture>();
    for (const id of designAssetIds(design)) {
      const version = approved?.photos[id] ?? '';
      const edit = version.startsWith('edit:') ? version.slice('edit:'.length) : null;
      const source = await this.printRepository.getPrintSource(id, edit);
      if (!source) throw new PrintRefusedError('A photo in this order has no file to print from.');
      if ((await photoVersion(source)) !== version) {
        throw new PrintRefusedError(
          'A photo in this order was edited after its proof was approved. Nothing was sent to the print lab.',
        );
      }
      photos.set(id, this.picture(source.path, null));
    }
    const out = `${base}.${DESIGN_FILES[product.fileKind].extension}`;
    await renderDesignFile(design, product, photos, out);
    return out;
  }

  private async removeOrderFiles(order: Pick<PrintOrderRow, 'id' | 'ownerId'>) {
    await rm(this.orderFolder(order), { recursive: true, force: true }).catch((error) =>
      this.logger.warn(`Print files for order ${order.id} not removed: ${error}`),
    );
  }

  /**
   * Previews used to be kept beside the exports, as ordinary files even of encrypted Locked photos. They are made for
   * one download now, so what an earlier version left goes.
   */
  private async removeKeptPreviews() {
    // Scratch folders of a server that stopped while making one. Another process may be making a newer one now.
    const before = Date.now() - 3_600_000;
    for (const name of await readdir(tmpdir()).catch(() => [])) {
      if (!name.startsWith('frameleaf-print-preview-')) continue;
      const folder = path.join(tmpdir(), name);
      const made = await stat(folder).catch(() => null);
      if (made && made.mtimeMs < before) await rm(folder, { recursive: true, force: true }).catch(() => {});
    }
    const exports = StorageCore.getBaseFolder(StorageFolder.Exports);
    const entries = await readdir(exports, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const ownerId = entry.name;
      await rm(path.join(exports, ownerId, 'prints', 'projects'), { recursive: true, force: true }).catch((error) =>
        this.logger.warn(`Old print previews of ${ownerId} not removed: ${error}`),
      );
    }
  }

  private async renderPhotoFile(order: Pick<PrintOrderRow, 'shootId' | 'speedId'>, item: PrintOrderItem, out: string) {
    const product = productById(item.productId);
    const size = product && sizeById(product, item.sizeId ?? undefined);
    if (!size) throw new Error(`Unknown size ${item.productId}:${item.sizeId}`);
    const source = await this.printRepository.getPrintSource(item.assetId!, item.revisionId, !!order.shootId);
    if (!source) throw new PrintRefusedError('A photo in this order has no file to print from.');
    const paper = (order.speedId === 'pickup_1hr' && PICKUP_PAPER[`${item.productId}:${size.id}`]) || size;
    const print = { out, size: paper, crop: item.crop ?? DEFAULT_CROP, ppi: this.lab.filePpi() };
    await this.picture(source.path, null)((file) => renderPrintFile({ ...print, source: file }));
    return out;
  }

  /**
   * A stored file as something sharp can open: a Locked one decrypted for that long, a RAW one as its picture. An order
   * (no viewer) is never printed from the small picture a camera keeps inside a RAW file nothing here can develop.
   */
  picture(source: string, viewerId: string | null): PrintPicture {
    return (use) =>
      withPlainCopy(
        source,
        async (file) => {
          if (!mimeTypes.isRaw(file)) return use(file);
          const { rung, buffer } = await this.mediaRepository.renderRaw(file);
          if (rung === 'preview' && !viewerId) {
            throw new PrintRefusedError(
              'A RAW photo in this order could not be developed for printing. Nothing was sent to the print lab.',
            );
          }
          return use(buffer);
        },
        { viewerId },
      );
  }

  /**
   * A book or calendar as one PDF at `ppi`, written to `out` (or where it says, once the files it is made from are known). `complete` refuses one with a photo that can't be printed
   * any more (a paid order never has an empty place nobody left there); a preview leaves its place blank.
   */
  private async renderProjectFile(
    project: Pick<PrintProjectRow, 'kind' | 'productId' | 'title' | 'pages'>,
    owner: Pick<PrintOrderRow, 'ownerId' | 'shootId'>,
    target: string | ((sources: string[]) => Promise<string>),
    { ppi, complete, viewerId }: { ppi: number; complete: boolean; viewerId: string | null },
  ) {
    const { photoIds } = this.projectFacts(project);
    const facts = new Map((await this.printRepository.getAssetFacts(photoIds)).map((fact) => [fact.id, fact]));
    const allowed = await this.printablePhotos(owner, photoIds);
    const photos = new Map<string, PrintPicture>();
    const sources: string[] = [];
    for (const id of photoIds) {
      const fact = facts.get(id);
      // Tried again later, rather than printed as it was before the edit.
      if (complete && fact?.editPending && !fact.revisionId) throw new Error(`The edit of photo ${id} is not ready`);
      const source =
        fact && !fact.isVideo && allowed.has(id)
          ? await this.printRepository.getPrintSource(id, fact.revisionId)
          : undefined;
      if (source) {
        photos.set(id, this.picture(source.path, viewerId));
        sources.push(source.path);
      } else if (complete) throw new PrintRefusedError(PHOTO_GONE);
    }
    const out = typeof target === 'string' ? target : await target(sources);
    await (project.kind === 'book'
      ? renderBookPdf(
          project.pages as BookDocument,
          bookSizeById((project.pages as BookDocument).sizeId) ?? BOOK_SIZES[0],
          photos,
          ppi,
          out,
        )
      : renderCalendarPdf(
          project.pages as CalendarDocument,
          calendarSizeById((project.pages as CalendarDocument).sizeId) ?? CALENDAR_SIZES[0],
          project.title,
          photos,
          ppi,
          out,
        ));
    return out;
  }

  /**
   * Every night: unsettled charges, orders still to be made, failed ones Cloud has yet to refund, where each order at
   * the lab is, and the trash's 30 days.
   */
  @OnJob({ name: JobName.PrintOrderSync, queue: QueueName.BackgroundTask })
  async handleOrderSync(): Promise<JobStatus> {
    await this.pullCloudEvents();
    await this.settlePendingOrders();
    await this.queuePreparing();
    await this.reportFailedOrders();
    await this.printRepository.purgeUnpaidOrders(new Date(Date.now() - UNPAID_KEEP_MS));
    for (const id of await this.printRepository.getOpenOrderIds()) {
      const order = await this.printRepository.getOrder(id);
      if (order) await this.syncOrder(order);
    }
    await this.printRepository.purgeTrashedProjects(new Date(Date.now() - PRINT_PROJECT_TRASH_DAYS * DAY_MS));
    return JobStatus.Success;
  }

  /**
   * Events may be old by the time they are read, so they only settle payments and name the orders to ask Cloud about.
   * An event is kept for the next night when its order could not be brought up to date.
   */
  private async pullCloudEvents(): Promise<void> {
    if (!this.printCloud || !(await this.printCloud.link())) return;
    let events;
    try {
      events = await this.printCloud.pullEvents();
    } catch (error) {
      this.logger.warn(`Could not pull print events from Frameleaf Cloud: ${error}`);
      return;
    }
    const ackIds: string[] = [];
    const affected = new Map<string, { order: PrintOrderRow; eventIds: string[] }>();
    for (const event of events) {
      let order = await this.printRepository.getOrder(event.serverOrderId);
      if (order && order.payment !== 'paid' && isCloudSettled(event)) {
        // no answer came when the order was made there, so its Cloud id was never saved; its files are sent to it
        if (!order.cloudOrderId) {
          await this.printRepository.updateOrder(order.id, { cloudOrderId: event.cloudOrderId });
        }
        order = await this.markPaid(order.id, event.cloudOrderId);
      } else if (order?.payment === 'pending' && (event.paymentStatus === 'failed' || event.status === 'cancelled')) {
        await this.printRepository.setPayment(order.id, 'failed');
        ackIds.push(event.id);
        continue;
      }
      if (!order || order.payment !== 'paid' || !isCloudOrderId(order.cloudOrderId)) {
        ackIds.push(event.id);
        continue;
      }
      affected.set(order.id, { order, eventIds: [...(affected.get(order.id)?.eventIds ?? []), event.id] });
    }
    for (const { order, eventIds } of affected.values()) {
      try {
        // Not through `syncCloudOrder`: it leaves delivered orders alone, and a reprint can follow a delivery.
        const applied = await this.applyCloudOrder(
          order,
          await this.printCloud.getOrder(order.ownerId, order.cloudOrderId!),
        );
        // changed by another request meanwhile: that one may know less than Cloud said here, so look again next time
        if (applied) ackIds.push(...eventIds);
      } catch (error) {
        this.logger.warn(`Cloud sync failed for print order ${order.id}: ${error}`);
        // Cloud no longer has the order: asking again every night would only fill up the events it hands over.
        if (error instanceof FrameleafCloudError && error.status === 404) ackIds.push(...eventIds);
      }
    }
    if (ackIds.length > 0) {
      await this.printCloud.ackEvents(ackIds).catch((error) => this.logger.warn(`Cloud event ack failed: ${error}`));
    }
  }

  /** Orders interrupted while their files were being made carry on after a restart. */
  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrap() {
    await this.removeKeptPreviews();
    await this.settlePendingOrders();
    await this.queuePreparing();
  }

  private async queuePreparing() {
    const ids = await this.printRepository.getPreparingOrderIds();
    if (ids.length > 0) {
      await this.jobRepository.queueAll(ids.map((id) => ({ name: JobName.PrintOrderRender, data: { id } })));
    }
  }

  /* ---------- Books and calendars ---------- */

  async createProject(auth: AuthDto, dto: PrintProjectCreateDto): Promise<PrintProjectResponse> {
    this.requireUser(auth);
    let source: { kind: string; id: string | null; name: string };
    let assetIds: string[] | undefined;
    if (dto.albumId) {
      await this.requireAccess({ auth, permission: Permission.AlbumRead, ids: [dto.albumId] });
      source = { kind: 'album', id: dto.albumId, name: (await this.printRepository.getAlbumName(dto.albumId)) ?? '' };
    } else if (dto.memoryId) {
      await this.requireAccess({ auth, permission: Permission.MemoryRead, ids: [dto.memoryId] });
      source = { kind: 'memory', id: dto.memoryId, name: dto.title ?? '' };
    } else {
      assetIds = [...(await this.checkAccess({ auth, permission: Permission.AssetView, ids: dto.assetIds! }))];
      source = { kind: 'photos', id: null, name: dto.title ?? '' };
    }
    const candidates = await this.printRepository.getLayoutCandidates(
      { albumId: dto.albumId, memoryId: dto.memoryId, assetIds },
      { ...getHiddenContentQueryOptions(auth), ...getOthersRulesQueryOptions(auth) },
    );
    const photos: LayoutPhoto[] = candidates.map((photo) => ({ ...photo, score: photo.score ?? 50 }));
    // an album's name may be longer than a title may be
    const title = dto.title || source.name.slice(0, 200) || PROJECT_NAMES[dto.kind];
    let pages: BookDocument | CalendarDocument;
    let left = 0;
    let productId: string;
    if (dto.kind === 'book') {
      const size = bookSizeById(dto.sizeId);
      if (!size) throw new BadRequestException('Unknown book size');
      const count = Math.max(
        BOOK_PAGES.min,
        Math.min(BOOK_PAGES.max, (dto.pages ?? BOOK_PAGES.min) + ((dto.pages ?? 0) % 2)),
      );
      const layout = autoLayout(photos, { pages: count });
      left = layout.left;
      productId = size.id;
      pages = {
        sizeId: size.id,
        cover: dto.cover ?? 'hard',
        pages: count,
        coverId: layout.coverId,
        title,
        spreads: layout.spreads,
      };
    } else {
      const size = calendarSizeById(dto.sizeId);
      if (!size) throw new BadRequestException('Unknown calendar size');
      const year = dto.year ?? new Date().getUTCFullYear() + 1;
      const start = dto.startMonth ?? 0;
      productId = size.id;
      pages = {
        year,
        start,
        region: dto.region ?? 'No holidays',
        weekStart: dto.weekStart ?? 0,
        sizeId: size.id,
        months: calendarMonths(photos, { year, start }),
      };
    }
    const project = await this.printRepository.createProject({
      ownerId: auth.user.id,
      kind: dto.kind,
      productId,
      title,
      source: { ...source, left },
      pages,
    });
    return this.mapProject(auth, project);
  }

  async getProjects(auth: AuthDto, dto: PrintProjectListQueryDto) {
    this.requireUser(auth);
    const projects = await this.printRepository.getProjects(auth.user.id, dto.trashed ?? false);
    return { projects: await Promise.all(projects.map((project) => this.mapProject(auth, project, true))) };
  }

  async getProject(auth: AuthDto, id: string) {
    this.requireUser(auth);
    return this.mapProject(auth, await this.ownProject(auth, id));
  }

  /** Saves an edit made on `revision`; a newer save answers 409 so neither is lost unseen. */
  async updateProject(auth: AuthDto, id: string, dto: PrintProjectUpdateDto): Promise<PrintProjectResponse> {
    this.requireUser(auth);
    const project = await this.ownProject(auth, id);
    if (project.trashedAt) throw new BadRequestException('This project is in the trash');
    if (project.kind === 'design') throw new BadRequestException('A design is saved with PUT prints/designs/:id');
    // Without the PIN it was read without its Locked photos: saving that would take them out of the draft.
    const { locked } = await this.forSession(auth, project);
    if (locked) requireElevatedPermission(auth);
    const document = project.kind === 'book' ? dto.book : dto.calendar;
    if (!document) throw new BadRequestException(`Send the ${project.kind}`);
    const productId =
      project.kind === 'book' ? bookSizeById(document.sizeId)?.id : calendarSizeById(document.sizeId)?.id;
    if (!productId) throw new BadRequestException('Unknown size');
    const before = new Set(this.projectFacts(project).photoIds);
    const added = this.projectFacts({ kind: project.kind, productId, pages: document }).photoIds.filter(
      (photoId) => !before.has(photoId),
    );
    if (added.length > 0) await this.printableFacts(auth, added);
    const updated = await this.printRepository.updateProject(id, dto.revision, {
      title: dto.title,
      productId,
      pages: document,
    });
    if (!updated) {
      throw new ConflictException({
        message: 'This project changed since you opened it. Reload it to see the latest version.',
        code: 'revision',
      });
    }
    return this.mapProject(auth, updated);
  }

  /** "… moved to trash. It stays there for 30 days." */
  async trashProject(auth: AuthDto, id: string) {
    this.requireUser(auth);
    await this.ownProject(auth, id);
    await this.printRepository.setProjectTrashed(id, true);
  }

  async restoreProject(auth: AuthDto, id: string) {
    this.requireUser(auth);
    await this.ownProject(auth, id);
    return this.mapProject(auth, (await this.printRepository.setProjectTrashed(id, false))!);
  }

  /**
   * FL-2332: deletes a draft in the trash for good instead of waiting the 30 days. Only a
   * trashed draft goes; one still in Your projects is moved to the trash first.
   */
  async deleteProject(auth: AuthDto, id: string) {
    this.requireUser(auth);
    await this.ownProject(auth, id);
    if (!(await this.printRepository.deleteTrashedProject(id))) {
      throw new BadRequestException('Move this project to the trash before deleting it');
    }
  }

  /**
   * A preview PDF of the draft as it is now (lower resolution than the lab's file), for this one download: it is made
   * in a scratch folder, in memory when a photo in it is encrypted, and removed once sent.
   */
  async renderProject(auth: AuthDto, id: string): Promise<FileDownloadResponse> {
    this.requireUser(auth);
    const { project, hidden } = await this.forSession(auth, await this.ownProject(auth, id));
    if (project.kind === 'design') throw new BadRequestException('A design has a proof of each side instead');
    const { photoIds } = this.projectFacts(project);
    const allowed = await this.checkAccess({ auth, permission: Permission.AssetView, ids: photoIds });
    const visible = new Set(photoIds.filter((photoId) => allowed.has(photoId) && !hidden.has(photoId)));
    let folder: string | undefined;
    const release = async () => {
      if (folder) await rm(folder, { recursive: true, force: true });
    };
    try {
      const out = await this.renderProjectFile(
        { ...project, pages: this.withoutPhotos(project, visible) },
        { ownerId: auth.user.id, shootId: null },
        async (sources) => {
          const sealed = await Promise.all(sources.map((source) => isLockedPath(source)));
          folder = await makeWorkDir('print-preview', sealed.includes(true));
          return path.join(folder, 'preview.pdf');
        },
        { ppi: PREVIEW_PPI, complete: false, viewerId: auth.user.id },
      );
      return new FileDownloadResponse({
        path: out,
        contentType: 'application/pdf',
        cacheControl: CacheControl.PrivateWithoutCache,
        fileName: `${project.title || project.kind}.pdf`,
        release,
      });
    } catch (error) {
      await release();
      throw error;
    }
  }

  /**
   * A draft as this session may see it. Without the PIN, the owner's own Locked photos and those their Locked rules
   * hide are left out, and so is what else tells of them: how many photos did not fit, and the name of the memory or
   * Locked album the draft was made from. `hidden` also has other people's photos that may not be shown now.
   */
  async forSession(auth: AuthDto, project: PrintProjectRow) {
    const { photoIds } = this.projectFacts(project);
    const { facts, hidden, own } = await this.secretPhotos(auth, photoIds);
    const elevated = !!auth.session?.hasElevatedPermission;
    const nameless =
      !elevated &&
      ((await this.hasLockedSource(project)) ||
        (own.size > 0 && (project.kind === 'design' || project.source.kind === 'memory')));
    if (elevated || (own.size === 0 && !nameless)) return { project, facts, hidden, locked: false };

    const pages = this.withoutPhotos(project, new Set(photoIds.filter((id) => !own.has(id))));
    const title = PROJECT_NAMES[project.kind];
    return {
      project: {
        ...project,
        pages: nameless && project.kind === 'book' ? { ...pages, title } : pages,
        source: { ...project.source, left: 0, ...(nameless && { name: '' }) },
        ...(nameless && { title }),
      },
      facts,
      hidden,
      locked: true,
    };
  }

  /** The document with photos outside `keep` taken out of their places, and the words beside them. */
  private withoutPhotos(project: PrintProjectRow, keep: Set<string>): Record<string, unknown> {
    if (project.kind === 'book') {
      const book = project.pages as BookDocument;
      return {
        ...book,
        coverId: book.coverId && keep.has(book.coverId) ? book.coverId : null,
        spreads: book.spreads.map((spread) =>
          spread.photoIds.every((id) => keep.has(id))
            ? spread
            : { ...spread, photoIds: spread.photoIds.filter((id) => keep.has(id)), caption: '' },
        ),
      };
    }
    if (project.kind === 'design') {
      const { design, product } = project.pages as DesignPages;
      return { design: withoutPhotos(design, keep, true), product };
    }
    const calendar = project.pages as CalendarDocument;
    return {
      ...calendar,
      months: calendar.months.map((month) => ({
        ...month,
        photoId: month.photoId && keep.has(month.photoId) ? month.photoId : null,
      })),
    };
  }

  async mapProject(auth: AuthDto, stored: PrintProjectRow, listed = false): Promise<PrintProjectResponse> {
    const { project, facts, hidden, locked } = await this.forSession(auth, stored);
    const { unitPrice: price } = this.projectFacts(project);
    const source = project.source as { kind?: string; id?: string | null; name?: string; left?: number };
    let warnings: PrintProjectResponse['warnings'] = [];
    let book: PrintProjectResponse['book'] = null;
    let calendar: PrintProjectResponse['calendar'] = null;
    let design: PrintProjectResponse['design'] = null;
    if (project.kind === 'book') {
      const parsed = BookDocumentSchema.safeParse(project.pages);
      book = parsed.success ? parsed.data : null;
      if (book) {
        warnings = bookWarnings(
          book,
          bookSizeById(book.sizeId) ?? BOOK_SIZES[0],
          new Map(facts.flatMap((fact) => (hidden.has(fact.id) ? [] : [[fact.id, fact]]))),
        ).map((warning) => ({ ...warning, spreadId: warning.spreadId ?? null }));
      }
    } else if (project.kind === 'design') {
      if (listed) {
        const { design: document } = project.pages as DesignPages;
        design = { document: withoutPhotos(document, await this.designPhotos(auth, designAssetIds(document))) };
      } else {
        const { document, issues, approved, version } = await this.designState(auth, project);
        design = { document, issues, approved, version };
      }
    } else {
      const parsed = CalendarDocumentSchema.safeParse(project.pages);
      calendar = parsed.success ? parsed.data : null;
    }
    return {
      id: project.id,
      kind: project.kind,
      title: project.title,
      productId: project.productId,
      source: { kind: source.kind ?? 'photos', id: source.id ?? null, name: source.name ?? '' },
      book,
      calendar,
      design,
      // never a stored revision, so this shortened draft can't be saved over the whole one
      revision: locked ? 0 : project.revision,
      price,
      currency: PRINT_CURRENCY,
      left: source.left ?? 0,
      warnings,
      trashedAt: project.trashedAt ? iso(project.trashedAt) : null,
      createdAt: iso(project.createdAt),
      updatedAt: iso(project.updatedAt),
    };
  }
}
