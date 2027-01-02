import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { BOOK_PAGES, HOLIDAY_REGIONS } from 'src/utils/print-catalogue.js';
import { PrintDesignSchema } from 'src/utils/print-design.js';
import { SPREAD_LAYOUT_IDS } from 'src/utils/print-layout.js';
import { stringToBool } from 'src/validation.js';

// FL-1065, FL-1067 (epic FL-754): prints, wall art, photo books and calendars. Statuses and kinds in responses are
// plain strings, so values added once the print partner is chosen (FL-841) never break a strict client.

const Id = z.uuidv4();
const Cents = z.int().min(0);
const DateTime = z.string().meta({ format: 'date-time' });
const Key = z.string().min(1).max(40);

// Every choice has its own name: an unnamed one takes a shared name (`Kind10`) in the generated client and renames
// the ones already there.
const FitSchema = z
  .enum(['fill', 'fit'])
  .describe('`fill` covers the paper, cropping the photo; `fit` shows the whole photo')
  .meta({ id: 'PrintFit' });
export const PrintSpeedSchema = z
  .enum(['standard', 'express', 'pickup_1hr'])
  .describe('Delivery or store pickup speed')
  .meta({ id: 'PrintSpeed' });
export const PrintProviderIdSchema = z
  .enum(['delivery', 'walgreens'])
  .describe('Fulfillment provider')
  .meta({ id: 'PrintProviderId' });
export const PrintFulfillmentModeSchema = z
  .enum(['delivery', 'pickup'])
  .describe('Delivery to an address or in-store pickup')
  .meta({ id: 'PrintFulfillmentMode' });
export const PrintUnitSystemSchema = z
  .enum(['imperial', 'metric', 'dual'])
  .describe('Preferred print dimension units for the country')
  .meta({ id: 'PrintUnitSystem' });
const CoverSchema = z.enum(['soft', 'hard']).describe('Book cover').meta({ id: 'PrintBookCover' });
const LayoutSchema = z.enum(SPREAD_LAYOUT_IDS).describe('Spread layout').meta({ id: 'PrintSpreadLayout' });
const RegionSchema = z
  .enum(HOLIDAY_REGIONS as [string, ...string[]])
  .describe('Whose holidays a calendar shows')
  .meta({ id: 'PrintHolidayRegion' });
const ProjectKindSchema = z.enum(['book', 'calendar']).describe('Project kind').meta({ id: 'PrintProjectKind' });

export const PrintCropSchema = z
  .strictObject({
    fit: FitSchema,
    turn: z.union([z.literal(0), z.literal(90)]).describe('90 turns the paper against the photo’s own orientation'),
    x: z
      .number()
      .meta({ format: 'double' })
      .min(0)
      .max(100)
      .describe('Where the crop sits across, in percent of the room left beside it: 0 left, 50 centred, 100 right'),
    y: z
      .number()
      .meta({ format: 'double' })
      .min(0)
      .max(100)
      .describe('Where the crop sits down, in percent of the room left above and below: 0 top, 50 centred, 100 bottom'),
  })
  .meta({ id: 'PrintCropDto' });

const PrintLineSchema = z
  .strictObject({
    assetId: Id.optional().describe('The photo to print (not with projectId)'),
    projectId: Id.optional().describe('The book, calendar or design to print (not with assetId)'),
    productId: Key.describe('`prints`, `canvas`, `metal` or `framed` for a photo; ignored for a project'),
    sizeId: Key.optional().describe('The size; the product’s smallest when left out'),
    optionId: Key.optional().describe('The finish, edge, surface or frame; the product’s first when left out'),
    quantity: z.int().min(1).max(100).describe('Copies'),
    crop: PrintCropSchema.optional().describe('How the photo sits on the paper; fill, centred, when left out'),
  })
  .refine((line) => !!line.assetId !== !!line.projectId, 'A line prints either a photo or a project')
  .meta({ id: 'PrintLineDto' });
export type PrintLine = z.infer<typeof PrintLineSchema>;

const PrintCatalogueQuerySchema = z
  .strictObject({
    country: z
      .string()
      .trim()
      .max(100)
      .optional()
      .describe('Country code or name (e.g. US, CA, DE) for regional providers, currency and units'),
  })
  .meta({ id: 'PrintCatalogueQueryDto' });

const PrintStoreSearchQuerySchema = z
  .strictObject({
    countryCode: z.string().trim().length(2).default('US'),
    postcode: z.string().trim().max(20).optional(),
    city: z.string().trim().max(100).optional(),
    lat: z.coerce.number().meta({ format: 'double' }).min(-90).max(90).optional(),
    lng: z.coerce.number().meta({ format: 'double' }).min(-180).max(180).optional(),
  })
  .meta({ id: 'PrintStoreSearchQueryDto' });

export const PrintPickupStoreSchema = z
  .strictObject({
    storeNumber: z.string().trim().min(1).max(40),
    providerId: z.literal('walgreens').default('walgreens'),
    name: z.string().trim().min(1).max(200),
    address: z.string().trim().min(1).max(200),
    city: z.string().trim().min(1).max(100),
    state: z.string().trim().max(40).default(''),
    postcode: z.string().trim().max(20).default(''),
    phone: z.string().trim().max(40).default(''),
    distanceMiles: z.number().meta({ format: 'double' }).nullable().default(null),
    hours: z.string().trim().max(200).default(''),
    readyEstimate: z.string().trim().max(120).default('Ready in about 1 hour'),
  })
  .meta({ id: 'PrintPickupStoreDto' });

const PrintStoreSearchResponseSchema = z
  .object({
    providerId: z.string(),
    sandbox: z.boolean(),
    stores: z.array(PrintPickupStoreSchema),
  })
  .meta({ id: 'PrintStoreSearchResponseDto' });

const AddressSession = z
  .string()
  .regex(/^[A-Za-z0-9_-]{16,64}$/)
  .describe('One random value per address, from the first letter typed to the address chosen');
const AddressLanguage = z.string().max(35).optional().describe('The language to answer in, such as `fr` or `pt-BR`');

const PrintAddressSearchSchema = z
  .strictObject({
    input: z.string().trim().min(3).max(200).describe('What the person has typed so far'),
    countryCode: z.string().trim().length(2),
    language: AddressLanguage,
    sessionToken: AddressSession,
  })
  .meta({ id: 'PrintAddressSearchDto' });

export const PrintAddressSearchResponseSchema = z
  .object({ suggestions: z.array(z.object({ id: z.string(), title: z.string(), detail: z.string() })) })
  .meta({ id: 'PrintAddressSearchResponseDto' });

const PrintAddressLookupSchema = z
  .strictObject({
    id: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,512}$/)
      .describe('The `id` of a suggestion'),
    language: AddressLanguage,
    sessionToken: AddressSession,
  })
  .meta({ id: 'PrintAddressLookupDto' });

export const PrintAddressLookupResponseSchema = z
  .object({
    line1: z.string(),
    line2: z.string(),
    city: z.string(),
    region: z.string(),
    postcode: z.string(),
    countryCode: z.string(),
  })
  .meta({ id: 'PrintAddressLookupResponseDto' });

const PrintQuoteSchema = z
  .strictObject({
    items: z.array(PrintLineSchema).min(1).max(200),
    speedId: PrintSpeedSchema.optional().describe('Delivery or pickup speed; standard when left out'),
    country: z.string().max(100).optional().describe('Delivery or pickup country, when known'),
    providerId: PrintProviderIdSchema.optional().describe('Provider (`delivery` or `walgreens`)'),
    fulfillmentMode: PrintFulfillmentModeSchema.optional().describe('`delivery` or `pickup`'),
  })
  .meta({ id: 'PrintQuoteDto' });

export const PrintAddressSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(200),
    line1: z.string().trim().min(1).max(200),
    line2: z.string().trim().max(200).default(''),
    city: z.string().trim().min(1).max(100),
    region: z.string().trim().max(100).default(''),
    postcode: z.string().trim().max(20).default(''),
    country: z.string().trim().min(1).max(100),
    countryCode: z.string().trim().length(2).optional(),
    phone: z.string().trim().max(40).default(''),
    email: z.string().trim().max(320).optional(),
  })
  .meta({ id: 'PrintAddressDto' });

export const ExpectedTotalSchema = Cents.describe(
  'The total the buyer was shown; 409 `price_changed` (nothing charged) when the order costs something else now',
);

const PrintOrderCreateSchema = z
  .strictObject({
    items: z.array(PrintLineSchema).min(1).max(200),
    speedId: PrintSpeedSchema,
    address: PrintAddressSchema,
    providerId: PrintProviderIdSchema.optional().describe('Fulfillment provider (`delivery` or `walgreens`)'),
    fulfillmentMode: PrintFulfillmentModeSchema.optional().describe('`delivery` or `pickup`'),
    pickupStore: PrintPickupStoreSchema.nullable().optional().describe('Selected store for in-store pickup orders'),
    consentAccepted: z
      .boolean()
      .optional()
      .describe('Explicit user consent to share cropped print files with the chosen print partner'),
    consentVersion: z.string().trim().max(40).optional(),
    returnUrl: z
      .string()
      .trim()
      .max(2000)
      .optional()
      .describe('URL to return to after unified Frameleaf Store checkout'),
    paymentToken: z
      .string()
      .max(500)
      .nullable()
      .default(null)
      .describe(
        'Optional sandbox payment token for local testing; live delivery orders check out through the unified Frameleaf Store and pickup orders pay in store',
      ),
    expectedTotal: ExpectedTotalSchema,
    idempotencyKey: z
      .uuidv4()
      .describe(
        'A key the app makes for one checkout attempt; sending it again returns the same order, never a second one',
      ),
  })
  .meta({ id: 'PrintOrderCreateDto' });

const PrintProblemSchema = z
  .strictObject({ text: z.string().trim().min(1).max(2000).describe('What arrived damaged or printed badly') })
  .meta({ id: 'PrintProblemDto' });

/* ---------- Catalogue ---------- */

const PrintOptionResponse = z.object({
  id: z.string(),
  label: z.string(),
  add: Cents.describe('Added to the size’s price'),
});
const PrintSizeResponse = z.object({
  id: z.string(),
  label: z.string().describe('"10 × 15 cm"'),
  long: z.number().meta({ format: 'double' }).describe('Long edge, centimetres'),
  short: z.number().meta({ format: 'double' }).describe('Short edge, centimetres'),
  price: Cents,
});
const PrintProductResponse = z
  .object({
    id: z.string(),
    name: z.string(),
    blurb: z.string(),
    optionLabel: z.string().describe('What the options are: Finish, Edge, Surface or Frame'),
    available: z.boolean().describe('Whether the lab can make it for the delivery country now'),
    unavailableReason: z.string().nullable(),
    options: z.array(PrintOptionResponse),
    sizes: z.array(PrintSizeResponse),
  })
  .meta({ id: 'PrintProductDto' });
const PrintSpeedResponse = z
  .object({
    id: z.string(),
    name: z.string(),
    note: z.string(),
    price: Cents,
    arrivesFrom: z.string().describe('Earliest arrival for an order placed now (YYYY-MM-DD)'),
    arrivesTo: z.string().describe('Latest arrival for an order placed now (YYYY-MM-DD)'),
  })
  .meta({ id: 'PrintShippingSpeedDto' });
const BookSizeResponse = z.object({
  id: z.string(),
  label: z.string(),
  covers: z.array(z.enum(['soft', 'hard'])).describe('The covers this size is sold with'),
  softPrice: Cents.describe('The hard cover price when this size has no soft cover'),
  hardPrice: Cents,
  extraPagePrice: Cents.describe('About what each page after the included ones adds; a quote has the exact price'),
  fullPagePixels: z.int().describe('The long edge a photo needs to fill one page without looking soft'),
  page: z
    .object({ width: z.number().meta({ format: 'double' }), height: z.number().meta({ format: 'double' }) })
    .describe('One page, in centimetres'),
});
const CalendarSizeResponse = z.object({ id: z.string(), label: z.string(), price: Cents });
const LayoutResponse = z.object({
  id: z.string(),
  name: z.string(),
  slots: z
    .array(z.array(z.number().meta({ format: 'double' })))
    .describe('[x, y, width, height] in percent of the spread; the first is largest'),
  text: z.boolean(),
});
const PrintProviderResponse = z
  .object({
    id: z.string(),
    name: z.string(),
    fulfillmentMode: z.string(),
    checkoutMode: z.string(),
    badge: z.string(),
    description: z.string(),
  })
  .meta({ id: 'PrintProviderDto' });

const PrintCountryOptionResponse = z
  .object({
    code: z.string(),
    name: z.string(),
    currency: z.string(),
    unitSystem: z.string(),
    pickupAvailable: z.boolean(),
  })
  .meta({ id: 'PrintCountryOptionDto' });

/** What Frameleaf Cloud's print catalogue says it sells in one country; the rest of it is left out. */
export const PrintStockSchema = z.object({
  countryName: z.string(),
  unitSystem: z.string(),
  currency: z.string(),
  taxRate: z.number(),
  providers: z.array(PrintProviderResponse),
  countries: z.array(PrintCountryOptionResponse),
  products: z.array(PrintProductResponse),
  shippingSpeeds: z.array(PrintSpeedResponse),
  // Cloud says null where there is no soft cover; apps already out there need a number (see `covers`).
  bookSizes: z.array(BookSizeResponse.omit({ covers: true }).extend({ softPrice: Cents.nullable() })),
  bookPages: z.object({ min: z.int(), max: z.int(), step: z.int(), included: z.int() }),
  calendarSizes: z.array(CalendarSizeResponse),
  addressSearch: z.boolean().default(false),
});
export type PrintStock = z.infer<typeof PrintStockSchema>;

const PrintCatalogueSchema = z
  .object({
    sample: z.boolean().describe('True while using sandbox fulfillment instead of live lab credentials'),
    countryCode: z.string().optional(),
    countryName: z.string().optional(),
    unitSystem: z.string().optional(),
    providers: z.array(PrintProviderResponse).optional(),
    countryList: z.array(PrintCountryOptionResponse).optional(),
    currency: z.string(),
    taxRate: z
      .number()
      .meta({ format: 'double' })
      .describe('Estimated tax rate, shown as an estimate until the address is confirmed'),
    goodPpi: z.int().describe('Pixels per inch, after the crop, below which a print looks soft'),
    cloudLinked: z.boolean().describe('Ordering needs this server linked to Frameleaf Cloud; designing does not'),
    products: z.array(PrintProductResponse),
    shippingSpeeds: z.array(PrintSpeedResponse),
    countries: z.array(z.string()),
    bookSizes: z.array(BookSizeResponse),
    bookPages: z.object({ min: z.int(), max: z.int(), step: z.int(), included: z.int() }),
    calendarSizes: z.array(CalendarSizeResponse),
    holidayRegions: z.array(z.string()),
    holidays: z
      .record(z.string(), z.record(z.string(), z.string()))
      .describe('Each region’s holidays by `MM-DD` (a province’s include its country’s); a region with none is empty'),
    layouts: z.array(LayoutResponse),
    addressSearch: z.boolean().describe('Whether Frameleaf Cloud can look up a delivery address while it is typed'),
  })
  .meta({ id: 'PrintCatalogueResponseDto' });

/* ---------- Quote ---------- */

const PrintQuoteLineResponse = z
  .object({
    assetId: Id.nullable(),
    projectId: Id.nullable(),
    productId: z.string(),
    sizeId: z.string().nullable(),
    optionId: z.string().nullable(),
    variantId: z.string().nullable().optional().describe('A design’s variant in the print store'),
    quantity: z.int(),
    title: z.string().describe('"Print, 13 × 18 cm" or "Photo book: Summer in the Rockies"'),
    detail: z.string().describe('"Finish: Lustre" or "28 × 21 cm, hard cover, 24 pages"'),
    unitPrice: Cents,
    lineTotal: Cents,
    ppi: z.int().nullable().describe('Pixels per inch of the photo on paper, after the crop'),
    quality: z.string().describe('`good`, `low` (prints, but soft) or `unprintable`; `good` for a project'),
    largestGoodSizeId: z.string().nullable().describe('The largest size of this product that will look good'),
    warning: z.string().nullable().describe('The low-resolution warning, in words'),
    unprintableReason: z.string().nullable().describe('Why it can’t be printed at all; it is left out of an order'),
    available: z.boolean().describe('Whether the lab can make this product for the delivery country now'),
    needsApproval: z
      .boolean()
      .optional()
      .describe('A design whose proof was not approved yet, or that changed since; it can’t be ordered like this'),
  })
  .meta({ id: 'PrintQuoteLineDto' });
export const PrintTotalsSchema = z
  .object({ subtotal: Cents, shipping: Cents, tax: Cents, total: Cents })
  .meta({ id: 'PrintTotalsDto' });
const PrintQuoteResponseSchema = z
  .object({
    currency: z.string(),
    providerId: z.string().optional(),
    fulfillmentMode: z.string().optional(),
    checkoutMode: z.string().optional(),
    lines: z.array(PrintQuoteLineResponse),
    totals: PrintTotalsSchema.describe('Without the lines that can’t be printed or made'),
    taxEstimated: z.boolean(),
    arrivesFrom: z.string().describe('YYYY-MM-DD'),
    arrivesTo: z.string().describe('YYYY-MM-DD'),
  })
  .meta({ id: 'PrintQuoteResponseDto' });

/* ---------- Orders ---------- */

const PrintOrderItemResponse = z
  .object({
    assetId: Id.nullable(),
    projectId: Id.nullable(),
    productId: z.string(),
    sizeId: z.string().nullable(),
    optionId: z.string().nullable(),
    variantId: z.string().nullable().optional().describe('A design’s variant in the print store'),
    crop: PrintCropSchema.nullable(),
    quantity: z.int(),
    title: z.string(),
    detail: z.string(),
    unitPrice: Cents,
  })
  .meta({ id: 'PrintOrderItemDto' });
const PrintTimelineStep = z
  .object({
    id: z.string().describe('`ordered`, `printing`, `shipped` or `delivered`'),
    at: DateTime.nullable(),
    state: z.string().describe('`done`, `current` or `waiting`'),
  })
  .meta({ id: 'PrintTimelineStepDto' });
const PrintNote = z.object({ at: DateTime, text: z.string() }).meta({ id: 'PrintOrderNoteDto' });
export const PrintOrderResponseSchema = z
  .object({
    id: Id,
    number: z.string().describe('The order number people see'),
    status: z.string().describe('`ordered`, `printing`, `shipped`, `delivered`, `problem` or `reprint`'),
    fulfilment: z
      .string()
      .describe('`preparing` (making the print files), `submitted` (with the lab) or `failed` (see failure)'),
    failure: z
      .string()
      .nullable()
      .describe('Why it failed: `failed`, `refunded` or `cancelled` (translate these), or the reason as text'),
    createdAt: DateTime,
    currency: z.string(),
    speedId: z.string(),
    payment: z.string().optional().describe('`pending`, `paid`, `declined` or `failed`'),
    items: z.array(PrintOrderItemResponse),
    totals: PrintTotalsSchema,
    address: PrintAddressSchema,
    timeline: z.array(PrintTimelineStep),
    tracking: z.object({ number: z.string(), note: z.string() }).nullable(),
    problem: PrintNote.nullable(),
    reprint: PrintNote.nullable(),
    arrivesFrom: z.string().nullable().describe('YYYY-MM-DD, until delivered'),
    arrivesTo: z.string().nullable().describe('YYYY-MM-DD, until delivered'),
    providerId: z.string().optional(),
    fulfillmentMode: z.string().optional(),
    checkoutMode: z.string().optional(),
    checkoutUrl: z.string().nullable().optional(),
    pickupStore: PrintPickupStoreSchema.nullable().optional(),
    pickupCode: z.string().nullable().optional(),
  })
  .meta({ id: 'PrintOrderResponseDto' });
const PrintOrderListSchema = z
  .object({ orders: z.array(PrintOrderResponseSchema) })
  .meta({ id: 'PrintOrderListResponseDto' });

/* ---------- Projects ---------- */

const SpreadSchema = z.strictObject({
  id: z.string().min(1).max(40),
  layout: LayoutSchema,
  photoIds: z.array(Id).max(4),
  caption: z.string().max(500),
});
export const BookDocumentSchema = z
  .strictObject({
    sizeId: Key,
    cover: CoverSchema,
    pages: z
      .int()
      .min(BOOK_PAGES.min)
      .max(BOOK_PAGES.max)
      .refine((pages) => pages % BOOK_PAGES.step === 0, 'Pages come in twos'),
    coverId: Id.nullable(),
    title: z.string().max(200),
    spreads: z.array(SpreadSchema).max(BOOK_PAGES.max / 2),
  })
  .refine((book) => book.spreads.length * 2 <= book.pages, 'The book has fewer pages than its spreads need')
  .meta({ id: 'PrintBookDocumentDto' });
export const CalendarDocumentSchema = z
  .strictObject({
    year: z.int().min(2000).max(2100),
    start: z.int().min(0).max(11).describe('The first month, 0 for January'),
    region: RegionSchema,
    weekStart: z.union([z.literal(0), z.literal(1)]).describe('0 Sunday, 1 Monday'),
    sizeId: Key,
    months: z
      .array(
        z.strictObject({
          month: z.int().min(0).max(11),
          year: z.int().min(2000).max(2101),
          photoId: Id.nullable(),
          borrowed: z.boolean().optional(),
        }),
      )
      .length(12),
  })
  .meta({ id: 'PrintCalendarDocumentDto' });

const PrintProjectCreateSchema = z
  .strictObject({
    kind: ProjectKindSchema,
    albumId: Id.optional(),
    memoryId: Id.optional(),
    assetIds: z.array(Id).min(1).max(2000).optional().describe('Chosen photos, or a trip’s photos'),
    title: z.string().trim().max(200).optional(),
    sizeId: Key.optional().describe('A book or calendar size; the first when left out'),
    cover: CoverSchema.optional(),
    pages: z.int().min(BOOK_PAGES.min).max(BOOK_PAGES.max).optional(),
    year: z.int().min(2000).max(2100).optional().describe('A calendar’s year; next year when left out'),
    startMonth: z.int().min(0).max(11).optional(),
    region: RegionSchema.optional(),
    weekStart: z.union([z.literal(0), z.literal(1)]).optional(),
  })
  .refine(
    (input) => [input.albumId, input.memoryId, input.assetIds].filter((value) => value !== undefined).length === 1,
    'Start from one album, one memory, or a list of photos',
  )
  .meta({ id: 'PrintProjectCreateDto' });
const PrintProjectUpdateSchema = z
  .strictObject({
    revision: z.int().min(1).describe('The revision this edit was made on; a newer one answers 409'),
    title: z.string().trim().max(200),
    book: BookDocumentSchema.optional(),
    calendar: CalendarDocumentSchema.optional(),
  })
  .refine((input) => !!input.book !== !!input.calendar, 'Send the book or the calendar')
  .meta({ id: 'PrintProjectUpdateDto' });
const PrintProjectListQuerySchema = z
  .object({ trashed: stringToBool.optional().describe('List the trash instead') })
  .meta({ id: 'PrintProjectListQueryDto' });

const PrintWarning = z
  .object({ id: z.string(), spreadId: z.string().nullable(), title: z.string(), text: z.string() })
  .meta({ id: 'PrintProjectWarningDto' });

const PrintDesignStateResponse = z
  .object({
    document: PrintDesignSchema.describe('A photo that can’t be printed now has left an empty space'),
    issues: z
      .array(
        z
          .object({
            sideIndex: z.int().describe('Its place in the design; -1 for a side that isn’t there'),
            areaId: z.string(),
            page: z.int(),
            level: z.string().describe('`stop` (can’t be approved) or `warn`'),
            code: z.string().describe('`empty`, `sample-text`, `small-photo`, `near-edge` or `unprintable-text`'),
            characters: z.string().optional().describe('With `unprintable-text`: what can’t be printed'),
          })
          .meta({ id: 'PrintDesignIssueDto' }),
      )
      .optional()
      .describe('Left out of a list, like what follows'),
    approved: z.boolean().optional().describe('Whether its proof was approved and nothing in it changed since'),
    version: z
      .string()
      .optional()
      .describe('Stands for the photos as they are now: a proof and an approval are of one version'),
  })
  .meta({ id: 'PrintDesignStateDto' });
export const PrintProjectResponseSchema = z
  .object({
    id: Id,
    kind: z.string().describe('`book`, `calendar` or `design`'),
    title: z.string(),
    productId: z
      .string()
      .describe('The book or calendar size; the store product of a design, or of a book or calendar shown as one'),
    source: z.object({ kind: z.string(), id: Id.nullable(), name: z.string() }).describe('Where it started'),
    book: BookDocumentSchema.nullable(),
    calendar: CalendarDocumentSchema.nullable(),
    design: PrintDesignStateResponse.nullable().optional(),
    revision: z
      .int()
      .describe('0 while Locked photos are left out because the PIN was not entered; such a draft cannot be saved'),
    price: Cents.describe('0 for a design: a quote has its price'),
    currency: z.string(),
    left: z.int().describe('Photos from the source that did not fit'),
    warnings: z.array(PrintWarning),
    trashedAt: DateTime.nullable(),
    createdAt: DateTime,
    updatedAt: DateTime,
  })
  .meta({ id: 'PrintProjectResponseDto' });
const PrintProjectListSchema = z
  .object({ projects: z.array(PrintProjectResponseSchema) })
  .meta({ id: 'PrintProjectListResponseDto' });

/* ---------- The print store and its designs (FL-2551) ---------- */

const Country = z.string().trim().min(1).max(100).describe('Delivery country, code or name');
const Revision = z.int().min(1).describe('The revision that was shown; a newer one answers 409 `revision`');
const PrintDesignStoreQuerySchema = z.strictObject({ country: Country }).meta({ id: 'PrintDesignStoreQueryDto' });
const PrintDesignCreateSchema = z
  .strictObject({
    country: Country,
    title: z.string().trim().min(1).max(200).optional().describe('The product’s name when left out'),
    design: PrintDesignSchema,
  })
  .meta({ id: 'PrintDesignCreateDto' });
const PrintDesignUpdateSchema = z
  .strictObject({
    country: Country,
    title: z.string().trim().min(1).max(200),
    design: PrintDesignSchema,
    revision: Revision,
  })
  .meta({ id: 'PrintDesignUpdateDto' });
const Version = z
  .string()
  .max(64)
  .describe('The `version` that was shown; 409 `photos_changed` when a photo was edited since');
const PrintDesignApproveSchema = z
  .strictObject({ country: Country, revision: Revision, version: Version })
  .meta({ id: 'PrintDesignApproveDto' });
const PrintDesignProofQuerySchema = z
  .strictObject({
    side: z.coerce.number().int().min(0).max(199).describe('The side’s place in the design'),
    revision: z.coerce.number().int().min(1),
    version: Version,
  })
  .meta({ id: 'PrintDesignProofQueryDto' });

const Millimetres = z.number().meta({ format: 'double' });
const PrintDesignStoreSchema = z
  .object({
    countryCode: z.string(),
    currency: z.string(),
    unitSystem: z.string(),
    countries: z.array(PrintCountryOptionResponse),
    categories: z.array(z.object({ id: z.string(), name: z.string() })),
    products: z.array(
      z
        .object({
          id: z.string(),
          category: z.string(),
          name: z.string(),
          blurb: z.string(),
          designer: z.string().describe('`flat`, `wrap`, `free`, `book`, `calendar` or `card`'),
          fileKind: z.string().describe('`jpeg`, `png` (see-through where nothing is printed) or `pdf`'),
          canTurn: z.boolean().describe('Whether it can be printed on its side'),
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
              options: z.record(z.string(), z.string()).describe('One value of each option'),
              price: Cents.describe('Each, before delivery; a book’s with its fewest pages'),
              minQuantity: z.int(),
              areas: z
                .array(
                  z
                    .object({
                      id: z.string(),
                      widthMm: Millimetres,
                      heightMm: Millimetres,
                      bleedMm: Millimetres.describe('How far the picture runs past the edge'),
                      safeMm: Millimetres.describe('How far words stay inside it'),
                      shape: z.string().describe('`rect`, `circle` or `heart`'),
                      pages: z.int().describe('How many of these sides there are; the most, for a book'),
                    })
                    .meta({ id: 'PrintDesignAreaDto' }),
                )
                .describe('The sides to design; a book’s `page` is a double page'),
              pictureId: z.string().nullable(),
            }),
          ),
          pictures: z.array(
            z.object({
              id: z.string(),
              place: z
                .array(z.object({ x: z.number().meta({ format: 'double' }), y: z.number().meta({ format: 'double' }) }))
                .nullable()
                .describe('The four corners where the design sits, as shares of the picture'),
            }),
          ),
        })
        .meta({ id: 'PrintDesignProductDto' }),
    ),
  })
  .meta({ id: 'PrintDesignStoreResponseDto' });

export class PrintDesignStoreQueryDto extends createZodDto(PrintDesignStoreQuerySchema) {}
export class PrintDesignStoreResponseDto extends createZodDto(PrintDesignStoreSchema) {}
export class PrintDesignCreateDto extends createZodDto(PrintDesignCreateSchema) {}
export class PrintDesignUpdateDto extends createZodDto(PrintDesignUpdateSchema) {}
export class PrintDesignApproveDto extends createZodDto(PrintDesignApproveSchema) {}
export class PrintDesignProofQueryDto extends createZodDto(PrintDesignProofQuerySchema) {}
export class PrintCatalogueQueryDto extends createZodDto(PrintCatalogueQuerySchema) {}
export class PrintStoreSearchQueryDto extends createZodDto(PrintStoreSearchQuerySchema) {}
export class PrintStoreSearchResponseDto extends createZodDto(PrintStoreSearchResponseSchema) {}
export class PrintAddressSearchDto extends createZodDto(PrintAddressSearchSchema) {}
export class PrintAddressSearchResponseDto extends createZodDto(PrintAddressSearchResponseSchema) {}
export class PrintAddressLookupDto extends createZodDto(PrintAddressLookupSchema) {}
export class PrintAddressLookupResponseDto extends createZodDto(PrintAddressLookupResponseSchema) {}
export class PrintQuoteDto extends createZodDto(PrintQuoteSchema) {}
export class PrintOrderCreateDto extends createZodDto(PrintOrderCreateSchema) {}
export class PrintProblemDto extends createZodDto(PrintProblemSchema) {}
export class PrintCatalogueResponseDto extends createZodDto(PrintCatalogueSchema) {}
export class PrintQuoteResponseDto extends createZodDto(PrintQuoteResponseSchema) {}
export class PrintOrderResponseDto extends createZodDto(PrintOrderResponseSchema) {}
export class PrintOrderListResponseDto extends createZodDto(PrintOrderListSchema) {}
export class PrintProjectCreateDto extends createZodDto(PrintProjectCreateSchema) {}
export class PrintProjectUpdateDto extends createZodDto(PrintProjectUpdateSchema) {}
export class PrintProjectListQueryDto extends createZodDto(PrintProjectListQuerySchema) {}
export class PrintProjectResponseDto extends createZodDto(PrintProjectResponseSchema) {}
export class PrintProjectListResponseDto extends createZodDto(PrintProjectListSchema) {}

export type PrintAddress = z.infer<typeof PrintAddressSchema>;
export type PrintOrderResponse = z.infer<typeof PrintOrderResponseSchema>;
export type PrintProjectResponse = z.infer<typeof PrintProjectResponseSchema>;
export type BookDocumentInput = z.infer<typeof BookDocumentSchema>;
export type CalendarDocumentInput = z.infer<typeof CalendarDocumentSchema>;
