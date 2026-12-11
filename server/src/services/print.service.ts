import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import path from 'node:path';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { JobOf } from 'src/types.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { mapNotification } from 'src/dtos/notification.dto.js';
import {
  BookDocumentSchema,
  CalendarDocumentSchema,
  type PrintAddress,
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
  SystemMetadataKey,
} from 'src/enum.js';
import {
  type PrintAssetFacts,
  type PrintOrderItem,
  type PrintOrderRow,
  type PrintProjectRow,
  PrintRepository,
} from 'src/repositories/print.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { asDateTimeString } from 'src/utils/date.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import { getHiddenContentQueryOptions, getOthersRulesQueryOptions } from 'src/utils/hidden-content.js';
import { type SystemNotificationTemplate, renderSystemNotification } from 'src/utils/notification-locale.js';
import { localeOf } from 'src/utils/preferences.js';
import {
  BOOK_PAGES,
  BOOK_SIZES,
  CALENDAR_SIZES,
  HOLIDAY_REGIONS,
  PRINT_COUNTRIES,
  PRINT_CURRENCY,
  PRINT_GOOD_PPI,
  PRINT_PRODUCTS,
  PRINT_PROJECT_TRASH_DAYS,
  PRINT_TAX_RATE,
  SHIPPING_SPEEDS,
} from 'src/utils/print-catalogue.js';
import {
  type CheckoutResult,
  type CloudCheckout,
  type PrintLab,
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
import { renderBookPdf, renderCalendarPdf, renderPrintFile, writeAtomic } from 'src/utils/print-render.js';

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
  /** Photos a project prints (for the access check before ordering). */
  photoIds: string[];
};

type PrintNoticeKey =
  | 'print-order-printing'
  | 'print-order-shipped'
  | 'print-order-delivered'
  | 'print-order-reprint'
  | 'print-order-failed';
const STATUS_NOTICE: Record<string, PrintNoticeKey | undefined> = {
  printing: 'print-order-printing',
  shipped: 'print-order-shipped',
  delivered: 'print-order-delivered',
  reprint: 'print-order-reprint',
};

const PREVIEW_PPI = 150;
const DAY_MS = 86_400_000;
const exists = (file: string) =>
  access(file)
    .then(() => true)
    .catch(() => false);
/** The order number people see: short, and stable for the order. */
export const orderNumber = (id: string) => id.replaceAll('-', '').slice(0, 8).toUpperCase();
const iso = (value: Date | string) => asDateTimeString(value) as string;

export const printNoticeText = (key: PrintNoticeKey, args: Record<string, string>, locale: string) => {
  const template = { version: 1, key, args } as SystemNotificationTemplate;
  return renderSystemNotification(template, locale, renderSystemNotification(template, 'en', { title: '', body: '' }));
};

export const mapPrintOrder = (order: PrintOrderRow): PrintOrderResponse => {
  const window = ['delivered', 'problem', 'reprint'].includes(order.status)
    ? null
    : deliveryWindow(order.speedId, order.submittedAt ?? order.createdAt);
  const address = order.address as PrintAddress;
  return {
    id: order.id,
    number: orderNumber(order.id),
    status: order.status,
    fulfilment: order.fulfilment,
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
    arrivesFrom: window?.from ?? null,
    arrivesTo: window?.to ?? null,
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

  /** Swapped for the real lab and checkout once FL-841 / FL-1064 land; tests replace them. */
  lab: PrintLab = new SandboxPrintLab();
  cloudCheckout: CloudCheckout = new SandboxCloudCheckout();

  private requireUser(auth: AuthDto) {
    if (!auth.session || auth.sharedLink || auth.apiKey) {
      throw new ForbiddenException('Prints and books need a signed-in session');
    }
  }

  private async cloudLinked() {
    return !!(await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudLink));
  }

  /* ---------- Catalogue and quotes ---------- */

  async getCatalogue(auth: AuthDto, country?: string): Promise<PrintCatalogueResponseDto> {
    this.requireUser(auth);
    const unavailable = this.lab.unavailableProducts(country);
    const now = new Date();
    return {
      sample: true,
      currency: PRINT_CURRENCY,
      taxRate: PRINT_TAX_RATE,
      goodPpi: PRINT_GOOD_PPI,
      cloudLinked: await this.cloudLinked(),
      products: PRINT_PRODUCTS.map((product) => ({
        id: product.id,
        name: product.name,
        blurb: product.blurb,
        optionLabel: product.optionLabel,
        available: !unavailable.includes(product.id),
        unavailableReason: unavailable.includes(product.id) ? this.unavailableText(product.name) : null,
        options: product.options.map((option) => ({ ...option })),
        sizes: product.sizes.map((size) => ({ ...size, label: sizeLabel(size) })),
      })),
      shippingSpeeds: SHIPPING_SPEEDS.map((speed) => {
        const window = deliveryWindow(speed.id, now);
        return {
          id: speed.id,
          name: speed.name,
          note: speed.note,
          price: speed.price,
          arrivesFrom: window.from,
          arrivesTo: window.to,
        };
      }),
      countries: [...PRINT_COUNTRIES],
      bookSizes: BOOK_SIZES.map((size) => ({
        id: size.id,
        label: size.label,
        softPrice: size.soft,
        hardPrice: size.hard,
        extraPagePrice: size.extraPage,
        fullPagePixels: size.fullPagePixels,
        page: { ...size.page },
      })),
      bookPages: { ...BOOK_PAGES, included: BOOK_PAGES.min },
      calendarSizes: CALENDAR_SIZES.map((size) => ({ id: size.id, label: size.label, price: size.price })),
      holidayRegions: [...HOLIDAY_REGIONS],
      holidays: Object.fromEntries(HOLIDAY_REGIONS.map((region) => [region, holidaysFor(region)])),
      layouts: SPREAD_LAYOUTS.map((layout) => ({
        id: layout.id,
        name: layout.name,
        slots: layout.slots.map((slot) => [...slot]),
        text: layout.text === true,
      })),
    };
  }

  private unavailableText(name: string) {
    return `${name} prints are not available right now. The print lab can't make them for your delivery address at the moment.`;
  }

  async quote(auth: AuthDto, dto: PrintQuoteDto): Promise<PrintQuoteResponseDto> {
    this.requireUser(auth);
    const lines = await this.priceLines(auth, dto.items, dto.country);
    return this.quoteResponse(lines, dto.speedId);
  }

  private quoteResponse(lines: PricedLine[], speedId?: string): PrintQuoteResponseDto {
    const subtotal = lines
      .filter((line) => line.available && !line.unprintableReason)
      .reduce((sum, line) => sum + line.item.unitPrice * line.item.quantity, 0);
    const window = deliveryWindow(speedId, new Date());
    return {
      currency: PRINT_CURRENCY,
      lines: lines.map((line) => ({
        assetId: line.item.assetId,
        projectId: line.item.projectId,
        productId: line.item.productId,
        sizeId: line.item.sizeId,
        optionId: line.item.optionId,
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
      })),
      totals: printTotals(subtotal, speedId),
      taxEstimated: true,
      arrivesFrom: window.from,
      arrivesTo: window.to,
    };
  }

  /**
   * Prices each line at today's prices and checks it may be printed: photos this person may download, never someone
   * else's Locked item (a partner's locked copy included), nothing hidden from this session, nothing in the trash.
   */
  async priceLines(auth: AuthDto, lines: PrintLine[], country?: string | null): Promise<PricedLine[]> {
    const assetIds = [...new Set(lines.flatMap((line) => (line.assetId ? [line.assetId] : [])))];
    const facts = await this.printableFacts(auth, assetIds);
    const unavailable = this.lab.unavailableProducts(country);
    const priced: PricedLine[] = [];
    for (const line of lines) {
      if (line.projectId) {
        priced.push(await this.priceProjectLine(auth, line));
        continue;
      }
      const product = productById(line.productId);
      const size = product && sizeById(product, line.sizeId);
      const option = product && optionById(product, line.optionId);
      if (!product || !size || !option)
        throw new BadRequestException(`Unknown product, size or option: ${line.productId}`);
      const photo = facts.get(line.assetId!)!;
      const crop = line.crop ?? DEFAULT_CROP;
      const reason = unprintableReason(photo);
      const quality = printQuality(photo, size, crop);
      const best = largestGoodSize(photo, product, crop);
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
          unitPrice: unitPrice(size, option),
        },
        ppi: photo.isVideo ? null : printPpi(photo, size, crop),
        quality: reason ? 'unprintable' : quality,
        largestGoodSizeId: best?.id ?? null,
        warning:
          !reason && quality === 'low'
            ? `Too small for ${sizeLabel(size)}. This photo is ${photo.width} × ${photo.height} pixels, so it will look soft at this size.${best ? ` The largest size that will look good is ${sizeLabel(best)}.` : ''}`
            : null,
        unprintableReason: reason,
        available: !unavailable.includes(product.id),
        photoIds: [],
      });
    }
    return priced;
  }

  /** The facts of photos this person may print; refuses the request when any may not be. */
  private async printableFacts(auth: AuthDto, ids: string[]): Promise<Map<string, PrintAssetFacts>> {
    if (ids.length === 0) return new Map();
    await this.requireAccess({ auth, permission: Permission.AssetDownload, ids });
    const hidden = await this.printRepository.getHiddenFromSession(ids, {
      ...getHiddenContentQueryOptions(auth),
      ...getOthersRulesQueryOptions(auth),
    });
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

  private async ownProject(auth: AuthDto, id: string) {
    const project = await this.printRepository.getProject(id);
    if (!project || project.ownerId !== auth.user.id) throw new NotFoundException('Project not found');
    return project;
  }

  private async priceProjectLine(auth: AuthDto, line: PrintLine): Promise<PricedLine> {
    const project = await this.ownProject(auth, line.projectId!);
    if (project.trashedAt) throw new BadRequestException('This project is in the trash');
    const { unitPrice: price, detail, photoIds } = this.projectFacts(project);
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
        title: project.kind === 'book' ? `Photo book: ${project.title}` : project.title,
        detail,
        unitPrice: price,
        document: project.pages,
      },
      ppi: null,
      quality: 'good',
      largestGoodSizeId: null,
      warning: null,
      unprintableReason: photoIds.length === 0 ? 'This project has no photos yet.' : null,
      available: true,
      photoIds,
    };
  }

  private projectFacts(project: Pick<PrintProjectRow, 'kind' | 'productId' | 'pages'>) {
    if (project.kind === 'book') {
      const book = project.pages as BookDocument;
      const size = bookSizeById(book.sizeId) ?? BOOK_SIZES[0];
      return {
        unitPrice: bookPrice(size, book.cover, book.pages),
        detail: `${size.label}, ${book.cover} cover, ${book.pages} pages`,
        photoIds: [...new Set([...(book.coverId ? [book.coverId] : []), ...book.spreads.flatMap((s) => s.photoIds)])],
      };
    }
    const calendar = project.pages as CalendarDocument;
    const size = calendarSizeById(calendar.sizeId) ?? CALENDAR_SIZES[0];
    return {
      unitPrice: size.price,
      detail: size.label,
      photoIds: [...new Set(calendar.months.flatMap((month) => (month.photoId ? [month.photoId] : [])))],
    };
  }

  /* ---------- Orders ---------- */

  async createOrder(auth: AuthDto, dto: PrintOrderCreateDto): Promise<PrintOrderResponse> {
    this.requireUser(auth);
    if (!(await this.cloudLinked())) {
      throw new ConflictException({
        message: 'Ordering goes through Frameleaf Cloud. Link this server to Frameleaf Cloud to order.',
        code: 'cloud_unlinked',
      });
    }
    const lines = await this.priceLines(auth, dto.items, dto.address.country);
    await this.printableFacts(auth, [...new Set(lines.flatMap((line) => line.photoIds))]);
    this.requireOrderable(
      lines.map((line) => ({ ...line, name: line.item.title })),
      dto.address,
    );
    const subtotal = lines.reduce((sum, line) => sum + line.item.unitPrice * line.item.quantity, 0);
    const totals = printTotals(subtotal, dto.speedId);
    const paymentId = await this.charge(totals.total, dto.paymentToken);
    const order = await this.printRepository.createOrder({
      ownerId: auth.user.id,
      items: lines.map((line) => line.item),
      totals,
      currency: PRINT_CURRENCY,
      speedId: dto.speedId,
      address: dto.address,
      paymentId,
      shootId: null,
      client: null,
    });
    await this.startOrder(order);
    return mapPrintOrder(order);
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

  /** Pays through Frameleaf Cloud checkout (the sandbox: never real money). Throws for declined and unreachable. */
  async charge(amount: number, paymentToken: string | null): Promise<string> {
    let result: CheckoutResult;
    try {
      result = await this.cloudCheckout.charge({
        reference: randomUUID(),
        amount,
        currency: PRINT_CURRENCY,
        paymentToken,
      });
    } catch {
      result = { outcome: 'unreachable' };
    }
    if (result.outcome === 'declined') {
      throw new HttpException(
        {
          message: 'Your card was declined. Nothing was charged. Check the card details, or try another card.',
          code: 'declined',
        },
        HttpStatus.PAYMENT_REQUIRED,
      );
    }
    if (result.outcome === 'unreachable') {
      throw new ServiceUnavailableException({
        message: "We couldn't reach Frameleaf Cloud. Nothing was charged and your basket is kept.",
        code: 'unreachable',
      });
    }
    return result.paymentId;
  }

  /** Queues making the order's print-ready files; the job then hands the order to the lab. */
  async startOrder(order: PrintOrderRow) {
    await this.jobRepository.queue({ name: JobName.PrintOrderRender, data: { id: order.id } });
  }

  async getOrders(auth: AuthDto): Promise<PrintOrderListResponseDto> {
    this.requireUser(auth);
    const orders = await this.printRepository.getOrders(auth.user.id);
    const synced = await Promise.all(orders.map((order) => this.syncOrder(order)));
    return { orders: synced.map((order) => mapPrintOrder(order)) };
  }

  private async ownOrder(auth: AuthDto, id: string) {
    this.requireUser(auth);
    const order = await this.printRepository.getOrder(id);
    if (!order || order.ownerId !== auth.user.id || order.shootId) throw new NotFoundException('Order not found');
    return order;
  }

  async getOrder(auth: AuthDto, id: string): Promise<PrintOrderResponse> {
    return mapPrintOrder(await this.syncOrder(await this.ownOrder(auth, id)));
  }

  /** "If something arrived damaged or printed badly, we reprint it at no cost." */
  async reportProblem(auth: AuthDto, id: string, dto: PrintProblemDto): Promise<PrintOrderResponse> {
    const order = await this.syncOrder(await this.ownOrder(auth, id));
    if (order.problem) throw new ConflictException({ message: 'A problem is already reported', code: 'reported' });
    if (!['shipped', 'delivered'].includes(order.status)) {
      throw new ConflictException({ message: 'Report a problem once the order has arrived', code: 'not_arrived' });
    }
    const updated = await this.printRepository.updateOrder(order.id, {
      status: 'problem',
      problem: { at: new Date().toISOString(), text: dto.text },
    });
    return mapPrintOrder(updated!);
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
    return this.quoteResponse(await this.priceLines(auth, lines), order.speedId);
  }

  /** Asks the lab where a submitted order is, and records (and tells the owner about) any change. */
  async syncOrder(order: PrintOrderRow, now = new Date()): Promise<PrintOrderRow> {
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
    const events = { ...lab.events, ...(order.events.ordered ? { ordered: order.events.ordered } : {}) };
    const changed =
      lab.status !== order.status ||
      JSON.stringify(events) !== JSON.stringify(order.events) ||
      JSON.stringify(lab.tracking) !== JSON.stringify(order.tracking) ||
      JSON.stringify(lab.reprint) !== JSON.stringify(order.reprint);
    if (!changed) return order;
    const updated = await this.printRepository.updateOrder(order.id, {
      status: lab.status,
      events,
      tracking: lab.tracking,
      reprint: lab.reprint,
    });
    const notice = STATUS_NOTICE[lab.status];
    if (lab.status !== order.status && notice && !order.shootId) await this.notify(order, notice);
    return updated ?? order;
  }

  private async notify(order: PrintOrderRow, key: PrintNoticeKey) {
    try {
      const user = await this.userRepository.get(order.ownerId, {});
      if (!user) return;
      const { title, body } = printNoticeText(key, { number: orderNumber(order.id) }, localeOf(user.metadata));
      const item = await this.notificationRepository.create({
        userId: order.ownerId,
        type: NotificationType.SystemMessage,
        level: key === 'print-order-failed' ? NotificationLevel.Error : NotificationLevel.Info,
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
   * already made is kept, so a restart picks up where it stopped. Originals are only read.
   */
  @OnJob({ name: JobName.PrintOrderRender, queue: QueueName.BackgroundTask })
  async handleOrderRender({ id }: JobOf<JobName.PrintOrderRender>): Promise<JobStatus> {
    const order = await this.printRepository.getOrder(id);
    if (!order || order.fulfilment !== 'preparing') return JobStatus.Skipped;
    const folder = this.orderFolder(order);
    const items = [...order.items];
    try {
      for (const [index, item] of items.entries()) {
        if (item.file && (await exists(item.file))) continue;
        const file = item.projectId
          ? await this.renderProjectFile(
              {
                kind: item.productId as 'book' | 'calendar',
                productId: item.sizeId ?? '',
                title: item.title,
                pages: item.document ?? {},
              },
              path.join(folder, `${index + 1}.pdf`),
              this.lab.filePpi(),
            )
          : await this.renderPhotoFile(item, path.join(folder, `${index + 1}.jpg`));
        items[index] = { ...item, file };
        await this.printRepository.updateOrder(order.id, { items });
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
      this.logger.error(`Print order ${order.id} could not be prepared: ${error}`);
      await this.printRepository.updateOrder(order.id, {
        items,
        fulfilment: 'failed',
        failure: 'The print files could not be made. Nothing was sent to the print lab.',
      });
      await this.notify(order, 'print-order-failed');
      return JobStatus.Failed;
    }
  }

  private async renderPhotoFile(item: PrintOrderItem, out: string) {
    const product = productById(item.productId);
    const size = product && sizeById(product, item.sizeId ?? undefined);
    if (!size) throw new Error(`Unknown size ${item.productId}:${item.sizeId}`);
    const source = await this.printRepository.getPrintSource(item.assetId!, item.revisionId);
    if (!source) throw new Error(`No printable file for ${item.assetId}`);
    await renderPrintFile({ source: source.path, out, size, crop: item.crop ?? DEFAULT_CROP, ppi: this.lab.filePpi() });
    return out;
  }

  /** A book or calendar as one PDF at `ppi`, written to `out`. */
  private async renderProjectFile(
    project: Pick<PrintProjectRow, 'kind' | 'productId' | 'title' | 'pages'>,
    out: string,
    ppi: number,
  ) {
    const { photoIds } = this.projectFacts(project);
    const facts = new Map((await this.printRepository.getAssetFacts(photoIds)).map((fact) => [fact.id, fact]));
    const photos = new Map<string, string>();
    for (const id of photoIds) {
      const fact = facts.get(id);
      if (!fact || fact.isVideo) continue;
      const source = await this.printRepository.getPrintSource(id, fact.revisionId);
      if (source) photos.set(id, source.path);
    }
    const bytes =
      project.kind === 'book'
        ? await renderBookPdf(
            project.pages as BookDocument,
            bookSizeById((project.pages as BookDocument).sizeId) ?? BOOK_SIZES[0],
            photos,
            ppi,
          )
        : await renderCalendarPdf(
            project.pages as CalendarDocument,
            calendarSizeById((project.pages as CalendarDocument).sizeId) ?? CALENDAR_SIZES[0],
            project.title,
            photos,
            ppi,
          );
    await writeAtomic(out, bytes);
    return out;
  }

  /** Every night: where each order at the lab is, and the trash's 30 days. */
  @OnJob({ name: JobName.PrintOrderSync, queue: QueueName.BackgroundTask })
  async handleOrderSync(): Promise<JobStatus> {
    for (const id of await this.printRepository.getOpenOrderIds()) {
      const order = await this.printRepository.getOrder(id);
      if (order) await this.syncOrder(order);
    }
    await this.printRepository.purgeTrashedProjects(new Date(Date.now() - PRINT_PROJECT_TRASH_DAYS * DAY_MS));
    return JobStatus.Success;
  }

  /** Orders interrupted while their files were being made carry on after a restart. */
  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrap() {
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
    const title = dto.title || source.name || (dto.kind === 'book' ? 'Photo book' : 'Calendar');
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
    return this.mapProject(project);
  }

  async getProjects(auth: AuthDto, dto: PrintProjectListQueryDto) {
    this.requireUser(auth);
    const projects = await this.printRepository.getProjects(auth.user.id, dto.trashed ?? false);
    return { projects: await Promise.all(projects.map((project) => this.mapProject(project))) };
  }

  async getProject(auth: AuthDto, id: string) {
    this.requireUser(auth);
    return this.mapProject(await this.ownProject(auth, id));
  }

  /** Saves an edit made on `revision`; a newer save answers 409 so neither is lost unseen. */
  async updateProject(auth: AuthDto, id: string, dto: PrintProjectUpdateDto): Promise<PrintProjectResponse> {
    this.requireUser(auth);
    const project = await this.ownProject(auth, id);
    if (project.trashedAt) throw new BadRequestException('This project is in the trash');
    const document = project.kind === 'book' ? dto.book : dto.calendar;
    if (!document) throw new BadRequestException(`Send the ${project.kind}`);
    const productId =
      project.kind === 'book' ? bookSizeById(document.sizeId)?.id : calendarSizeById(document.sizeId)?.id;
    if (!productId) throw new BadRequestException('Unknown size');
    const before = new Set(this.projectFacts(project).photoIds);
    const added = this.projectFacts({ kind: project.kind, productId, pages: document }).photoIds.filter(
      (photoId) => !before.has(photoId),
    );
    if (added.length > 0) await this.requireAccess({ auth, permission: Permission.AssetView, ids: added });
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
    return this.mapProject(updated);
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
    return this.mapProject((await this.printRepository.setProjectTrashed(id, false))!);
  }

  /** A preview PDF of the draft as it is now (lower resolution than the lab's file). */
  async renderProject(auth: AuthDto, id: string): Promise<FileDownloadResponse> {
    this.requireUser(auth);
    const project = await this.ownProject(auth, id);
    const { photoIds } = this.projectFacts(project);
    const allowed = await this.checkAccess({ auth, permission: Permission.AssetView, ids: photoIds });
    const hidden = await this.printRepository.getHiddenFromSession(photoIds, {
      ...getHiddenContentQueryOptions(auth),
      ...getOthersRulesQueryOptions(auth),
    });
    const visible = new Set(photoIds.filter((photoId) => allowed.has(photoId) && !hidden.has(photoId)));
    const pages = this.withoutPhotos(project, visible);
    const out = path.join(
      StorageCore.getFolderLocation(StorageFolder.Exports, auth.user.id),
      'prints',
      'projects',
      `${project.id}-${project.revision}.pdf`,
    );
    await this.renderProjectFile({ ...project, pages }, out, PREVIEW_PPI);
    return new FileDownloadResponse({
      path: out,
      contentType: 'application/pdf',
      cacheControl: CacheControl.PrivateWithoutCache,
      fileName: `${project.title || project.kind}.pdf`,
    });
  }

  /** The document with photos outside `keep` taken out of their places. */
  private withoutPhotos(project: PrintProjectRow, keep: Set<string>): Record<string, unknown> {
    if (project.kind === 'book') {
      const book = project.pages as BookDocument;
      return {
        ...book,
        coverId: book.coverId && keep.has(book.coverId) ? book.coverId : null,
        spreads: book.spreads.map((spread) => ({ ...spread, photoIds: spread.photoIds.filter((id) => keep.has(id)) })),
      };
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

  private async mapProject(project: PrintProjectRow): Promise<PrintProjectResponse> {
    const { unitPrice: price, photoIds } = this.projectFacts(project);
    const source = project.source as { kind?: string; id?: string | null; name?: string; left?: number };
    let warnings: PrintProjectResponse['warnings'] = [];
    let book: PrintProjectResponse['book'] = null;
    let calendar: PrintProjectResponse['calendar'] = null;
    if (project.kind === 'book') {
      const parsed = BookDocumentSchema.safeParse(project.pages);
      book = parsed.success ? parsed.data : null;
      const facts = await this.printRepository.getAssetFacts(photoIds);
      if (book) {
        warnings = bookWarnings(
          book,
          bookSizeById(book.sizeId) ?? BOOK_SIZES[0],
          new Map(facts.map((fact) => [fact.id, fact])),
        ).map((warning) => ({ ...warning, spreadId: warning.spreadId ?? null }));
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
      revision: project.revision,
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
