import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import {
  GALLERY_ORDERS_PER_HOUR,
  GalleryPrintOrderCreateDto,
  GalleryPrintOrderResponseDto,
  GalleryPrintProductsResponseDto,
  PrintPriceListResponseDto,
  PrintPriceListSaveDto,
  PrintStoreOrdersResponseDto,
  PrintStoreResponseDto,
  PrintStoreShootUpdateDto,
  PrintStoreUpdateDto,
} from 'src/dtos/print-store.dto.js';
import { PhotographyWorkspaceRepository } from 'src/repositories/photography-workspace.repository.js';
import {
  type PriceListRow,
  type PrintOrderItem,
  type PrintOrderRow,
  PrintRepository,
} from 'src/repositories/print.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { PhotographyWorkflowService } from 'src/services/photography-workflow.service.js';
import { PrintService, orderNumber } from 'src/services/print.service.js';
import { asDateTimeString } from 'src/utils/date.js';
import { readCloudLink } from 'src/utils/frameleaf-cloud-gateway.js';
import {
  PRINT_COUNTRIES,
  PRINT_CURRENCY,
  PRINT_FRAMELEAF_FEE,
  PRINT_PRODUCTS,
  PRINT_TAX_RATE,
  type PriceRounding,
  SHIPPING_SPEEDS,
} from 'src/utils/print-catalogue.js';
import { arePrintStoreAvailable } from 'src/utils/print-lab.js';
import {
  DEFAULT_CROP,
  type PriceListRules,
  STORE_ITEMS,
  deliveryWindow,
  priceRows,
  printTotals,
  sizeLabel,
  storeUnit,
  unprintableReason,
} from 'src/utils/print-pricing.js';

const iso = (value: Date | string) => asDateTimeString(value) as string;
const rules = (list: PriceListRow): PriceListRules => ({
  defaultMarkup: list.defaultMarkup,
  rounding: list.rounding as PriceRounding,
  off: list.off,
  markups: list.markups,
});

/**
 * FL-1069: a studio sells prints from its client galleries with its own price lists. The client pays the studio's
 * price; the lab cost and Frameleaf's fee (a SAMPLE 10% of the markup) come out of it, and the studio keeps the rest.
 * Clients only ever see their own price.
 */
@Injectable()
export class PrintStoreService extends BaseService {
  @Inject(PrintRepository)
  private printRepository!: PrintRepository;
  @Inject(PhotographyWorkspaceRepository)
  private workspace!: PhotographyWorkspaceRepository;
  @Inject(PhotographyWorkflowService)
  private workflow!: PhotographyWorkflowService;
  @Inject(PrintService)
  private prints!: PrintService;

  private studio(auth: AuthDto) {
    if (!auth.session || auth.sharedLink || auth.apiKey) {
      throw new ForbiddenException('The print store needs a signed-in session');
    }
    return auth.user.id;
  }

  private async cloudLinked() {
    const { linked } = await readCloudLink({
      configRepository: this.configRepository,
      systemMetadataRepository: this.systemMetadataRepository,
    });
    return linked;
  }

  /* ---------- Studio ---------- */

  async get(auth: AuthDto): Promise<PrintStoreResponseDto> {
    const ownerId = this.studio(auth);
    const [settings, lists, workspace, linked] = await Promise.all([
      this.printRepository.getStoreSettings(ownerId),
      this.printRepository.getPriceLists(ownerId),
      this.workspace.get(ownerId),
      this.cloudLinked(),
    ]);
    const shoots = (workspace?.value.shoots ?? []).map((shoot) => ({
      shootId: shoot.id,
      name: shoot.name,
      priceListId: this.listFor(settings.shoots, lists, shoot.id)?.id ?? null,
      chosen: shoot.id in settings.shoots,
    }));
    return {
      enabled: settings.enabled,
      sample: true,
      currency: PRINT_CURRENCY,
      feeRate: PRINT_FRAMELEAF_FEE,
      cloudLinked: linked,
      priceLists: lists.map((list) =>
        this.mapList(
          list,
          shoots.filter((shoot) => shoot.priceListId === list.id).map((shoot) => shoot.shootId),
        ),
      ),
      shoots,
    };
  }

  /** The list a shoot sells with: its chosen list, else the default; none when it chose to sell no prints. */
  private listFor(chosen: Record<string, string | null>, lists: PriceListRow[], shootId: string) {
    if (shootId in chosen && chosen[shootId] === null) return;
    return lists.find((list) => list.id === chosen[shootId]) ?? lists.find((list) => list.isDefault);
  }

  private mapList(list: PriceListRow, shootIds: string[]): PrintPriceListResponseDto {
    return {
      id: list.id,
      name: list.name,
      isDefault: list.isDefault,
      defaultMarkup: list.defaultMarkup,
      rounding: list.rounding,
      off: list.off,
      markups: list.markups,
      currency: list.currency,
      rows: priceRows(rules(list)),
      shootIds,
      updatedAt: iso(list.updatedAt),
    };
  }

  async update(auth: AuthDto, dto: PrintStoreUpdateDto): Promise<PrintStoreResponseDto> {
    const ownerId = this.studio(auth);
    await this.printRepository.updateStoreSettings(ownerId, (settings) => ({ ...settings, enabled: dto.enabled }));
    return this.get(auth);
  }

  private validateList(dto: PrintPriceListSaveDto) {
    const keys = new Set(STORE_ITEMS.map((item) => item.key));
    const unknown = [...dto.off, ...Object.keys(dto.markups)].find((key) => !keys.has(key));
    if (unknown) throw new BadRequestException(`Unknown item ${unknown}`);
    for (const markup of [dto.defaultMarkup, ...Object.values(dto.markups)]) {
      if (markup.type === 'percent' && markup.value > 1000) throw new BadRequestException('Markup is over 1000%');
    }
  }

  async createPriceList(auth: AuthDto, dto: PrintPriceListSaveDto): Promise<PrintPriceListResponseDto> {
    const ownerId = this.studio(auth);
    this.validateList(dto);
    const first = (await this.printRepository.getPriceLists(ownerId)).length === 0;
    const list = await this.printRepository.savePriceList(
      ownerId,
      { ...dto, isDefault: dto.isDefault || first },
      PRINT_CURRENCY,
    );
    return this.mapList(list!, []);
  }

  async updatePriceList(auth: AuthDto, id: string, dto: PrintPriceListSaveDto): Promise<PrintPriceListResponseDto> {
    const ownerId = this.studio(auth);
    this.validateList(dto);
    const current = await this.printRepository.getPriceList(id);
    if (!current || current.ownerId !== ownerId) throw new NotFoundException('Price list not found');
    // The default stays the default until another list takes over.
    const list = await this.printRepository.savePriceList(
      ownerId,
      { ...dto, isDefault: dto.isDefault || current.isDefault },
      current.currency,
      id,
    );
    return (await this.get(auth)).priceLists.find((entry) => entry.id === list!.id)!;
  }

  /** Shoots that chose this list follow the default afterwards. The default goes last. */
  async deletePriceList(auth: AuthDto, id: string) {
    const ownerId = this.studio(auth);
    const lists = await this.printRepository.getPriceLists(ownerId);
    const list = lists.find((entry) => entry.id === id);
    if (!list) throw new NotFoundException('Price list not found');
    if (list.isDefault && lists.length > 1) {
      throw new ConflictException({ message: 'Make another list the default first', code: 'default' });
    }
    await this.printRepository.deletePriceList(ownerId, id);
    await this.printRepository.updateStoreSettings(ownerId, (settings) => ({
      ...settings,
      shoots: Object.fromEntries(Object.entries(settings.shoots).filter(([, listId]) => listId !== id)),
    }));
  }

  async setShoot(auth: AuthDto, shootId: string, dto: PrintStoreShootUpdateDto): Promise<PrintStoreResponseDto> {
    const ownerId = this.studio(auth);
    const workspace = await this.workspace.get(ownerId);
    if (!workspace?.value.shoots.some((shoot) => shoot.id === shootId)) throw new NotFoundException('Shoot not found');
    if (dto.priceListId) {
      const list = await this.printRepository.getPriceList(dto.priceListId);
      if (!list || list.ownerId !== ownerId) throw new BadRequestException('Unknown price list');
    }
    await this.printRepository.updateStoreSettings(ownerId, (settings) => ({
      ...settings,
      shoots: { ...settings.shoots, [shootId]: dto.priceListId },
    }));
    return this.get(auth);
  }

  async getOrders(auth: AuthDto): Promise<PrintStoreOrdersResponseDto> {
    const ownerId = this.studio(auth);
    const [rows, summary, workspace] = await Promise.all([
      this.printRepository.getStoreOrders(ownerId),
      this.printRepository.getStoreSummary(ownerId),
      this.workspace.get(ownerId),
    ]);
    const names = new Map((workspace?.value.shoots ?? []).map((shoot) => [shoot.id, shoot.name]));
    const orders = await Promise.all(rows.map((row) => this.prints.syncOrderSometimes(row)));
    const mapped = orders.map((order) => ({
      id: order.id,
      number: orderNumber(order.id),
      createdAt: iso(order.createdAt),
      shootId: order.shootId!,
      shootName: names.get(order.shootId!) ?? '',
      client: { name: order.client?.name ?? '', email: order.client?.email ?? '' },
      status: order.status,
      fulfilment: order.fulfilment,
      failure: order.failure,
      currency: order.currency,
      items: order.items.map((item) => ({
        captureId: item.captureId ?? null,
        title: item.title,
        detail: item.detail,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        unitCost: item.unitCost ?? 0,
        unitFee: item.unitFee ?? 0,
      })),
      total: order.totals.subtotal,
      cost: order.totals.cost ?? 0,
      fee: order.totals.fee ?? 0,
      earnings: order.totals.earnings ?? 0,
    }));
    return { summary, orders: mapped };
  }

  /* ---------- Gallery (client): their price only ---------- */

  private async galleryStore(id: string, token: string | undefined) {
    const gallery = await this.workflow.printableCaptures(id, token);
    const settings = await this.printRepository.getStoreSettings(gallery.ownerId);
    const lists = await this.printRepository.getPriceLists(gallery.ownerId);
    const list = settings.enabled ? this.listFor(settings.shoots, lists, gallery.shootId) : undefined;
    return { gallery, list };
  }

  async getProducts(id: string, token: string | undefined): Promise<GalleryPrintProductsResponseDto> {
    const { gallery, list } = await this.galleryStore(id, token);
    const now = new Date();
    const products = list
      ? PRINT_PRODUCTS.map((product) => ({
          id: product.id,
          name: product.name,
          blurb: product.blurb,
          optionLabel: product.optionLabel,
          sizes: product.sizes
            .filter((size) => !list.off.includes(`${product.id}:${size.id}`))
            .map((size) => {
              const entry = STORE_ITEMS.find((item) => item.key === `${product.id}:${size.id}`)!;
              return {
                id: size.id,
                label: sizeLabel(size),
                long: size.long,
                short: size.short,
                options: product.options.map((option) => ({
                  id: option.id,
                  label: option.label,
                  price: storeUnit(rules(list), entry, option).price,
                })),
              };
            }),
        })).filter((product) => product.sizes.length > 0)
      : [];
    return {
      available: products.length > 0 && gallery.photos.length > 0,
      sample: true,
      currency: PRINT_CURRENCY,
      taxRate: PRINT_TAX_RATE,
      photos: products.length > 0 ? gallery.photos.map(({ captureId, number }) => ({ captureId, number })) : [],
      products,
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
    };
  }

  /** Prices are worked out here from the studio's list, never taken from the client. */
  async createOrder(
    id: string,
    token: string | undefined,
    dto: GalleryPrintOrderCreateDto,
  ): Promise<GalleryPrintOrderResponseDto> {
    if (!arePrintStoreAvailable(this.configRepository.getEnv().environment)) {
      throw new NotFoundException('Clients print store is not available on this server');
    }
    const { gallery, list } = await this.galleryStore(id, token);
    // Before anything else can refuse it: a retry of a payment that went through answers with its order.
    const paid = await this.prints.findPaidRepeat(gallery.ownerId, dto.idempotencyKey, {
      shootId: gallery.shootId,
      recipientId: gallery.recipient.id,
    });
    if (paid) return this.mapGalleryOrder(paid);
    if (!list) throw new ForbiddenException('This gallery does not sell prints');
    if (!(await this.cloudLinked())) {
      throw new ConflictException({
        message: 'Prints can’t be ordered from this gallery right now.',
        code: 'cloud_unlinked',
      });
    }
    const photos = new Map(gallery.photos.map((photo) => [photo.captureId, photo]));
    const facts = new Map(
      (await this.printRepository.getAssetFacts([...new Set(gallery.photos.map((photo) => photo.assetId))])).map(
        (fact) => [fact.id, fact],
      ),
    );
    const unavailable = this.prints.lab.unavailableProducts(dto.address.country);
    const items: PrintOrderItem[] = [];
    const checks: { available: boolean; unprintableReason: string | null; name: string }[] = [];
    for (const line of dto.items) {
      const photo = photos.get(line.captureId);
      const fact = photo && facts.get(photo.assetId);
      if (!photo || !fact || fact.locked || fact.trashed) throw new BadRequestException('Not found or no access');
      const product = PRINT_PRODUCTS.find((entry) => entry.id === line.productId);
      const size = product?.sizes.find((entry) => entry.id === line.sizeId);
      const option = line.optionId ? product?.options.find((entry) => entry.id === line.optionId) : product?.options[0];
      const key = `${line.productId}:${line.sizeId}`;
      if (!product || !size || !option || list.off.includes(key)) throw new BadRequestException(`Not for sale: ${key}`);
      const unit = storeUnit(
        rules(list),
        STORE_ITEMS.find((item) => item.key === key)!,
        option,
      );
      const title = `${product.id === 'prints' ? 'Print' : product.name}, ${sizeLabel(size)}`;
      checks.push({
        available: !unavailable.includes(product.id),
        unprintableReason: unprintableReason(fact),
        name: title,
      });
      items.push({
        assetId: photo.assetId,
        revisionId: photo.revisionId,
        projectId: null,
        captureId: photo.captureId,
        productId: product.id,
        sizeId: size.id,
        optionId: option.id,
        crop: line.crop ?? DEFAULT_CROP,
        quantity: line.quantity,
        title,
        detail: `${product.optionLabel}: ${option.label}`,
        unitPrice: unit.price,
        unitCost: unit.cost,
        unitFee: unit.fee,
      });
    }
    this.prints.requireOrderable(checks, dto.address);
    const sum = (pick: (item: PrintOrderItem) => number) =>
      items.reduce((total, item) => total + pick(item) * item.quantity, 0);
    const totals = printTotals(
      sum((item) => item.unitPrice),
      dto.speedId,
    );
    this.prints.requireExpectedTotal(totals.total, dto.expectedTotal);
    const cost = sum((item) => item.unitCost ?? 0);
    const fee = sum((item) => item.unitFee ?? 0);
    const order = await this.prints.placeOrder(
      {
        ownerId: gallery.ownerId,
        items,
        totals: { ...totals, cost, fee, earnings: totals.subtotal - cost - fee },
        currency: PRINT_CURRENCY,
        speedId: dto.speedId,
        address: dto.address,
        idempotencyKey: dto.idempotencyKey,
        shootId: gallery.shootId,
        client: {
          name: dto.address.name || gallery.recipient.name,
          email: dto.email,
          recipientId: gallery.recipient.id,
        },
      },
      dto.paymentToken,
      // Each client may start only a few orders an hour (paid or not): a public page can't fill the studio's disk.
      { recipientId: gallery.recipient.id, max: GALLERY_ORDERS_PER_HOUR, since: new Date(Date.now() - 3_600_000) },
    );
    return this.mapGalleryOrder(order);
  }

  /** An order as the client sees it: their price only. */
  private mapGalleryOrder(order: PrintOrderRow): GalleryPrintOrderResponseDto {
    const window = deliveryWindow(order.speedId, order.createdAt);
    return {
      id: order.id,
      number: orderNumber(order.id),
      status: order.status,
      currency: order.currency,
      items: order.items.map((item) => ({
        captureId: item.captureId!,
        title: item.title,
        detail: item.detail,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
      })),
      totals: {
        subtotal: order.totals.subtotal,
        shipping: order.totals.shipping,
        tax: order.totals.tax,
        total: order.totals.total,
      },
      arrivesFrom: window.from,
      arrivesTo: window.to,
    };
  }
}
