import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import {
  ExpectedTotalSchema,
  PrintAddressSchema,
  PrintCropSchema,
  PrintSpeedSchema,
  PrintTotalsSchema,
} from 'src/dtos/print.dto.js';
import { PRICE_ROUNDINGS } from 'src/utils/print-catalogue.js';

// FL-1069 (epic FL-754): the Clients print store. Studio responses carry lab cost, fee and margin; gallery responses
// carry the client's price only.

const Id = z.uuidv4();
const Cents = z.int().min(0);
const DateTime = z.string().meta({ format: 'date-time' });
/** A public gallery order is capped: lines, and copies of each. */
export const GALLERY_MAX_LINES = 50;
export const GALLERY_MAX_COPIES = 20;
/** Orders one gallery client may start an hour, paid or not. */
export const GALLERY_ORDERS_PER_HOUR = 5;

const MarkupTypeSchema = z.enum(['percent', 'fixed']).describe('Markup type').meta({ id: 'PrintMarkupType' });
const RoundingSchema = z.enum(PRICE_ROUNDINGS).describe('Client price rounding').meta({ id: 'PrintPriceRounding' });

const MarkupSchema = z
  .strictObject({
    type: MarkupTypeSchema,
    value: z
      .number()
      .meta({ format: 'double' })
      .min(0)
      .max(100_000)
      .describe('Percent of the lab cost, or cents added to it'),
  })
  .meta({ id: 'PrintMarkupDto' });

const PriceListSaveSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(100),
    isDefault: z.boolean().default(false).describe('New shoots sell with the default list'),
    defaultMarkup: MarkupSchema,
    rounding: RoundingSchema.default('none').describe('Rounds client prices up: none, to .99, whole or 5'),
    off: z.array(z.string().max(60)).max(200).default([]).describe('Items (`product:size`) not sold'),
    markups: z.record(z.string().max(60), MarkupSchema).default({}).describe('Markups for single items'),
  })
  .meta({ id: 'PrintPriceListSaveDto' });

const PrintStoreUpdateSchema = z
  .strictObject({ enabled: z.boolean().describe('Sell prints from client galleries') })
  .meta({ id: 'PrintStoreUpdateDto' });

const PrintStoreShootSchema = z
  .strictObject({
    priceListId: Id.nullable().describe('The price list this shoot sells with; null sells no prints'),
  })
  .meta({ id: 'PrintStoreShootUpdateDto' });

const PriceRowResponse = z
  .object({
    key: z.string().describe('`product:size`'),
    productId: z.string(),
    sizeId: z.string(),
    product: z.string(),
    size: z.string(),
    on: z.boolean(),
    custom: z.boolean().describe('Has its own markup'),
    markup: MarkupSchema,
    cost: Cents.describe('Lab cost'),
    price: Cents.describe('The client pays'),
    fee: Cents.describe('Frameleaf’s fee'),
    profit: Cents.describe('You keep'),
  })
  .meta({ id: 'PrintPriceRowDto' });
const PriceListResponseSchema = z
  .object({
    id: Id,
    name: z.string(),
    isDefault: z.boolean(),
    defaultMarkup: MarkupSchema,
    rounding: z.string().describe('`none`, `99`, `whole` or `five`'),
    off: z.array(z.string()),
    markups: z.record(z.string(), MarkupSchema),
    currency: z.string(),
    rows: z.array(PriceRowResponse),
    shootIds: z.array(Id).describe('Shoots selling with this list'),
    updatedAt: DateTime,
  })
  .meta({ id: 'PrintPriceListResponseDto' });

const PrintStoreResponseSchema = z
  .object({
    enabled: z.boolean(),
    sample: z.boolean().describe('True while lab costs and the fee are sample figures (FL-841)'),
    currency: z.string(),
    feeRate: z.number().meta({ format: 'double' }).describe('Frameleaf’s fee, as a share of the markup'),
    cloudLinked: z.boolean(),
    priceLists: z.array(PriceListResponseSchema),
    shoots: z.array(
      z.object({
        shootId: Id,
        name: z.string(),
        priceListId: Id.nullable().describe('The list in force (the default unless chosen); null sells no prints'),
        chosen: z.boolean().describe('Chosen for this shoot rather than following the default'),
      }),
    ),
  })
  .meta({ id: 'PrintStoreResponseDto' });

const StoreSummary = z
  .object({ orders: z.int(), sales: Cents, cost: Cents, fee: Cents, earnings: Cents })
  .meta({ id: 'PrintStoreSummaryDto' });
const StoreOrderLine = z
  .object({
    captureId: Id.nullable(),
    title: z.string(),
    detail: z.string(),
    quantity: z.int(),
    unitPrice: Cents,
    unitCost: Cents,
    unitFee: Cents,
  })
  .meta({ id: 'PrintStoreOrderLineDto' });
const StoreOrder = z
  .object({
    id: Id,
    number: z.string(),
    createdAt: DateTime,
    shootId: Id,
    shootName: z.string(),
    client: z.object({ name: z.string(), email: z.string() }),
    status: z.string().describe('`ordered`, `printing`, `shipped`, `delivered`, `problem` or `reprint`'),
    fulfilment: z.string().describe('`preparing`, `submitted` or `failed` (see failure)'),
    failure: z
      .string()
      .nullable()
      .describe('Why it failed: `failed`, `refunded` or `cancelled` (translate these), or the reason as text'),
    currency: z.string(),
    items: z.array(StoreOrderLine),
    total: Cents.describe('The client pays, for the photos (delivery and tax are passed on at cost)'),
    cost: Cents.describe('Lab cost'),
    fee: Cents.describe('Frameleaf’s fee'),
    earnings: Cents.describe('You keep; cost + fee + earnings = total'),
  })
  .meta({ id: 'PrintStoreOrderDto' });
const PrintStoreOrdersSchema = z
  .object({ summary: StoreSummary, orders: z.array(StoreOrder) })
  .meta({ id: 'PrintStoreOrdersResponseDto' });

/* ---------- Gallery (client) ---------- */

const GalleryPrintProductsSchema = z
  .object({
    available: z.boolean().describe('Whether this gallery sells prints'),
    sample: z.boolean(),
    currency: z.string(),
    taxRate: z.number().meta({ format: 'double' }),
    photos: z.array(z.object({ captureId: Id, number: z.int() })).describe('The photos you can order prints of'),
    products: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        blurb: z.string(),
        optionLabel: z.string(),
        sizes: z.array(
          z.object({
            id: z.string(),
            label: z.string(),
            long: z.number().meta({ format: 'double' }),
            short: z.number().meta({ format: 'double' }),
            options: z.array(z.object({ id: z.string(), label: z.string(), price: Cents })),
          }),
        ),
      }),
    ),
    shippingSpeeds: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        note: z.string(),
        price: Cents,
        arrivesFrom: z.string(),
        arrivesTo: z.string(),
      }),
    ),
    countries: z.array(z.string()),
  })
  .meta({ id: 'GalleryPrintProductsResponseDto' });

const GalleryPrintOrderCreateSchema = z
  .strictObject({
    items: z
      .array(
        z.strictObject({
          captureId: Id,
          productId: z.string().max(40),
          sizeId: z.string().max(40),
          optionId: z.string().max(40).optional(),
          quantity: z.int().min(1).max(GALLERY_MAX_COPIES),
          crop: PrintCropSchema.optional(),
        }),
      )
      .min(1)
      .max(GALLERY_MAX_LINES),
    speedId: PrintSpeedSchema,
    address: PrintAddressSchema,
    email: z.email().max(320),
    paymentToken: z.string().max(500).nullable().default(null).describe('As for a household order'),
    expectedTotal: ExpectedTotalSchema,
    idempotencyKey: z
      .uuidv4()
      .describe(
        'A key the app makes for one checkout attempt; sending it again returns the same order, never a second one',
      ),
  })
  .meta({ id: 'GalleryPrintOrderCreateDto' });

const GalleryPrintOrderSchema = z
  .object({
    id: Id,
    number: z.string(),
    status: z.string(),
    currency: z.string(),
    items: z.array(
      z.object({ captureId: Id, title: z.string(), detail: z.string(), quantity: z.int(), unitPrice: Cents }),
    ),
    totals: PrintTotalsSchema,
    arrivesFrom: z.string(),
    arrivesTo: z.string(),
  })
  .meta({ id: 'GalleryPrintOrderResponseDto' });

export class PrintPriceListSaveDto extends createZodDto(PriceListSaveSchema) {}
export class PrintStoreUpdateDto extends createZodDto(PrintStoreUpdateSchema) {}
export class PrintStoreShootUpdateDto extends createZodDto(PrintStoreShootSchema) {}
export class PrintPriceListResponseDto extends createZodDto(PriceListResponseSchema) {}
export class PrintStoreResponseDto extends createZodDto(PrintStoreResponseSchema) {}
export class PrintStoreOrdersResponseDto extends createZodDto(PrintStoreOrdersSchema) {}
export class GalleryPrintProductsResponseDto extends createZodDto(GalleryPrintProductsSchema) {}
export class GalleryPrintOrderCreateDto extends createZodDto(GalleryPrintOrderCreateSchema) {}
export class GalleryPrintOrderResponseDto extends createZodDto(GalleryPrintOrderSchema) {}
