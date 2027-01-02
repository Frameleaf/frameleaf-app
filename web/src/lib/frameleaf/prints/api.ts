import {
  approvePrintDesign,
  createGalleryPrintOrder,
  createPrintDesign,
  createPrintOrder,
  createPrintPriceList,
  createPrintProject,
  deletePrintPriceList,
  deletePrintProject,
  getGalleryPrintProducts,
  getPrintCatalogue,
  getPrintDesignStore,
  getPrintOrder,
  getPrintOrders,
  getPrintProject,
  getPrintProjectDesign,
  getPrintProjects,
  getPrintStore,
  getPrintStoreOrders,
  isHttpError,
  lookupPrintAddress,
  orderPrintsAgain,
  quotePrints,
  renderPrintProject,
  reportPrintProblem,
  restorePrintProject,
  searchPrintAddresses,
  searchPrintStores,
  trashPrintProject,
  updatePrintDesign,
  updatePrintPriceList,
  updatePrintProject,
  updatePrintStore,
  updatePrintStoreShoot,
  type GalleryPrintOrderCreateDto,
  type GalleryPrintOrderResponseDto,
  type GalleryPrintProductsResponseDto,
  type PrintAddressDto,
  type PrintAddressLookupDto,
  type PrintAddressSearchDto,
  type PrintCatalogueResponseDto,
  type PrintDesignCreateDto,
  type PrintDesignUpdateDto,
  type PrintOrderCreateDto,
  type PrintOrderItemDto,
  type PrintOrderNoteDto,
  type PrintOrderResponseDto,
  type PrintPickupStoreDto,
  type PrintPriceListResponseDto,
  type PrintPriceListSaveDto,
  type PrintPriceRowDto,
  type PrintProductDto,
  type PrintProjectCreateDto,
  type PrintProjectResponseDto,
  type PrintProjectUpdateDto,
  type PrintProjectWarningDto,
  type PrintQuoteDto,
  type PrintQuoteLineDto,
  type PrintQuoteResponseDto,
  type PrintShippingSpeedDto,
  type PrintStoreOrderDto,
  type PrintStoreOrdersResponseDto,
  type PrintStoreResponseDto,
  type PrintStoreSearchResponseDto,
  type PrintTimelineStepDto,
  type PrintTotalsDto,
} from '@frameleaf/sdk';
import type { PrintDesign } from '$lib/frameleaf/prints/design';
import type { DesignStore } from '$lib/frameleaf/prints/design-store';

/*
 * Prints, books and calendars (FL-1065, FL-1067), the Clients print store and gallery orders (FL-1069),
 * through the generated SDK. Every amount is in cents; every figure comes from the server.
 *
 * What the pages read is the SDK's own response types. What the pages build and send (a crop, a basket
 * line, a book or calendar, a price list) is typed here with plain string unions, because the SDK's
 * enums do not accept string literals; the wrappers below hand them to the SDK as they are (the values
 * are the same strings). The wrappers also turn the server's error codes into a `PrintError`.
 */

/* ---------- What the pages build and send ---------- */

export type PrintCrop = { fit: 'fill' | 'fit'; turn: 0 | 90; x: number; y: number };
export type PrintLine = {
  assetId?: string;
  projectId?: string;
  productId: string;
  sizeId?: string;
  optionId?: string;
  quantity: number;
  crop?: PrintCrop;
};
export type PrintAddress = PrintAddressDto;
export type BookSpread = { id: string; layout: string; photoIds: string[]; caption: string };
export type BookDocument = {
  sizeId: string;
  cover: 'soft' | 'hard';
  pages: number;
  coverId: string | null;
  title: string;
  spreads: BookSpread[];
};
export type CalendarMonth = { month: number; year: number; photoId: string | null; borrowed?: boolean };
export type CalendarDocument = {
  year: number;
  start: number;
  region: string;
  weekStart: 0 | 1;
  sizeId: string;
  months: CalendarMonth[];
};
export type PrintProjectCreate = {
  kind: 'book' | 'calendar';
  albumId?: string;
  memoryId?: string;
  assetIds?: string[];
  title?: string;
  sizeId?: string;
  cover?: 'soft' | 'hard';
  pages?: number;
  year?: number;
  startMonth?: number;
  region?: string;
  weekStart?: 0 | 1;
};
export type PrintProjectUpdate = { revision: number; title: string; book?: BookDocument; calendar?: CalendarDocument };
export type PrintMarkup = { type: 'percent' | 'fixed'; value: number };
export type PrintPriceListSave = {
  name: string;
  isDefault: boolean;
  defaultMarkup: PrintMarkup;
  rounding: string;
  off: string[];
  markups: Record<string, PrintMarkup>;
};
export type GalleryPrintOrderCreate = Omit<GalleryPrintOrderCreateDto, 'items' | 'speedId'> & {
  items: (Omit<GalleryPrintOrderCreateDto['items'][number], 'crop'> & { crop?: PrintCrop })[];
  speedId: 'standard' | 'express';
};
export type PrintPickupStore = PrintPickupStoreDto;
export type PrintStoreSearchResponse = PrintStoreSearchResponseDto;
type StoreSearchQuery = {
  countryCode?: string;
  postcode?: string;
  city?: string;
  lat?: number;
  lng?: number;
};
type OrderCreate = {
  items: PrintLine[];
  speedId: string;
  address: PrintAddress;
  providerId?: 'delivery' | 'walgreens';
  fulfillmentMode?: 'delivery' | 'pickup';
  pickupStore?: PrintPickupStore | null;
  consentAccepted?: boolean;
  consentVersion?: string;
  returnUrl?: string;
  paymentToken?: string | null;
  /** The total the buyer was shown; the server charges nothing when it is another one now (`price_changed`). */
  expectedTotal: number;
  idempotencyKey: string;
};
type QuoteRequest = {
  items: PrintLine[];
  speedId?: string;
  country?: string;
  providerId?: 'delivery' | 'walgreens';
  fulfillmentMode?: 'delivery' | 'pickup';
};

/* ---------- What the pages read (the SDK's responses) ---------- */

export type BookSize = Omit<PrintCatalogueResponseDto['bookSizes'][number], 'covers'> & {
  covers: BookDocument['cover'][];
};
export type PrintCatalogue = Omit<PrintCatalogueResponseDto, 'bookSizes'> & { bookSizes: BookSize[] };
export type PrintProduct = PrintProductDto;
export type PrintSize = PrintProductDto['sizes'][number];
export type PrintOption = PrintProductDto['options'][number];
export type PrintSpeed = PrintShippingSpeedDto;
export type CalendarSize = PrintCatalogueResponseDto['calendarSizes'][number];
export type SpreadLayout = PrintCatalogueResponseDto['layouts'][number];
export type PrintTotals = PrintTotalsDto;
export type PrintQuoteLine = PrintQuoteLineDto;
export type PrintQuote = PrintQuoteResponseDto;
export type PrintTimelineStep = PrintTimelineStepDto;
export type PrintNote = PrintOrderNoteDto;
export type PrintOrderItem = Omit<PrintOrderItemDto, 'crop'> & { crop: PrintCrop | null };
export type PrintOrder = Omit<PrintOrderResponseDto, 'items'> & { items: PrintOrderItem[] };
export type PrintWarning = PrintProjectWarningDto;
export type PrintProject = Omit<PrintProjectResponseDto, 'book' | 'calendar'> & {
  book: BookDocument | null;
  calendar: CalendarDocument | null;
};
export type PrintPriceRow = Omit<PrintPriceRowDto, 'markup'> & { markup: PrintMarkup };
export type PrintPriceList = Omit<PrintPriceListResponseDto, 'defaultMarkup' | 'markups' | 'rows'> & {
  defaultMarkup: PrintMarkup;
  markups: Record<string, PrintMarkup>;
  rows: PrintPriceRow[];
};
export type PrintStoreShoot = PrintStoreResponseDto['shoots'][number];
export type PrintStore = Omit<PrintStoreResponseDto, 'priceLists'> & { priceLists: PrintPriceList[] };
export type PrintStoreOrder = PrintStoreOrderDto;
export type PrintStoreOrders = PrintStoreOrdersResponseDto;
export type GalleryPrintProduct = GalleryPrintProductsResponseDto['products'][number];
export type GalleryPrintSize = GalleryPrintProduct['sizes'][number];
export type GalleryPrintProducts = GalleryPrintProductsResponseDto;
export type GalleryPrintOrder = GalleryPrintOrderResponseDto;

/* ---------- Errors ---------- */

/**
 * Why a print request failed. `code` is the server's (`cloud_unlinked`, `undeliverable`, `unavailable`,
 * `unprintable`, `price_changed`, `declined`, `unreachable`, `unconfirmed`, `revision`, `default`) or `request_failed`; the page turns
 * it into a translated sentence. `detail` is the server's own explanation, for logs.
 */
export class PrintError extends Error {
  override readonly name = 'PrintError';
  constructor(
    readonly code: string,
    readonly status?: number,
    readonly detail?: string,
  ) {
    super(code);
  }
}

export const printErrorCode = (error: unknown) => (error instanceof PrintError ? error.code : 'request_failed');

/**
 * Why paying failed. With no answer, or a server error that names no reason, the payment may have gone
 * through: that is `unconfirmed`, never "nothing was charged".
 */
export function payErrorCode(error: unknown) {
  const code = printErrorCode(error);
  const status = error instanceof PrintError ? error.status : undefined;
  return code === 'request_failed' && (status === undefined || status >= 500) ? 'unconfirmed' : code;
}

/** The server's error as a `PrintError`; an aborted request is passed on as it is. */
export function toPrintError(error: unknown): unknown {
  if (!isHttpError(error)) {
    return error instanceof DOMException && error.name === 'AbortError' ? error : new PrintError('request_failed');
  }
  const body = error.data as { code?: string; message?: string | string[] } | undefined;
  const message = Array.isArray(body?.message) ? body.message.join(' ') : body?.message;
  const code = body?.code ?? (error.status === 402 ? 'declined' : 'request_failed');
  return new PrintError(code, error.status, message);
}

async function call<T>(request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    throw toPrintError(error);
  }
}

// The SDK's enums hold the same strings the pages build; this hands a body over as the SDK's type.
const sdkBody = <T>(body: unknown) => body as T;

export const printsApi = {
  catalogue: (country?: string): Promise<PrintCatalogue> => call(getPrintCatalogue({ country })),
  searchStores: (query: StoreSearchQuery): Promise<PrintStoreSearchResponse> => call(searchPrintStores(query)),
  searchAddresses: (body: PrintAddressSearchDto) => call(searchPrintAddresses({ printAddressSearchDto: body })),
  lookupAddress: (body: PrintAddressLookupDto) => call(lookupPrintAddress({ printAddressLookupDto: body })),
  quote: (body: QuoteRequest, signal?: AbortSignal): Promise<PrintQuote> =>
    call(quotePrints({ printQuoteDto: sdkBody<PrintQuoteDto>(body) }, { signal })),
  createOrder: (body: OrderCreate): Promise<PrintOrder> =>
    call(createPrintOrder({ printOrderCreateDto: sdkBody<PrintOrderCreateDto>(body) })),
  orders: (): Promise<{ orders: PrintOrder[] }> => call(getPrintOrders()),
  order: (id: string): Promise<PrintOrder> => call(getPrintOrder({ id })),
  reportProblem: (id: string, text: string): Promise<PrintOrder> =>
    call(reportPrintProblem({ id, printProblemDto: { text } })),
  orderAgain: (id: string): Promise<PrintQuote> => call(orderPrintsAgain({ id })),
  createProject: (body: PrintProjectCreate): Promise<PrintProject> =>
    call(createPrintProject({ printProjectCreateDto: sdkBody<PrintProjectCreateDto>(body) })),
  projects: (trashed = false): Promise<{ projects: PrintProject[] }> =>
    call(getPrintProjects({ trashed: trashed || undefined })),
  project: (id: string): Promise<PrintProject> => call(getPrintProject({ id })),
  saveProject: (id: string, body: PrintProjectUpdate): Promise<PrintProject> =>
    call(updatePrintProject({ id, printProjectUpdateDto: sdkBody<PrintProjectUpdateDto>(body) })),
  trashProject: (id: string): Promise<void> => call(trashPrintProject({ id })),
  /** FL-2332: only from the trash; it cannot be restored afterwards. */
  deleteProject: (id: string): Promise<void> => call(deletePrintProject({ id })),
  restoreProject: (id: string): Promise<PrintProject> => call(restorePrintProject({ id })),
  /** The products of the print store in one country (FL-2552). */
  store: (country: string): Promise<DesignStore> => call(getPrintDesignStore({ country })),
  createDesign: (body: { country: string; title?: string; design: PrintDesign }): Promise<PrintProject> =>
    call(createPrintDesign({ printDesignCreateDto: sdkBody<PrintDesignCreateDto>(body) })),
  saveDesign: (
    id: string,
    body: { country: string; revision: number; title: string; design: PrintDesign },
  ): Promise<PrintProject> =>
    call(updatePrintDesign({ id, printDesignUpdateDto: sdkBody<PrintDesignUpdateDto>(body) })),
  /** A design, or a book or calendar made before the designer as one; nothing changes until it is saved. */
  design: (id: string, country: string): Promise<PrintProject> => call(getPrintProjectDesign({ id, country })),
  approveDesign: (id: string, body: { country: string; revision: number; version: string }): Promise<PrintProject> =>
    call(approvePrintDesign({ id, printDesignApproveDto: body })),
  renderProject: (id: string): Promise<Blob> =>
    call(renderPrintProject({ id }, { headers: { Accept: 'application/pdf' } })) as Promise<Blob>,
};

export const printStoreApi = {
  get: (): Promise<PrintStore> => call(getPrintStore()),
  update: (enabled: boolean): Promise<PrintStore> => call(updatePrintStore({ printStoreUpdateDto: { enabled } })),
  createList: (body: PrintPriceListSave): Promise<PrintPriceList> =>
    call(createPrintPriceList({ printPriceListSaveDto: sdkBody<PrintPriceListSaveDto>(body) })),
  updateList: (id: string, body: PrintPriceListSave): Promise<PrintPriceList> =>
    call(updatePrintPriceList({ id, printPriceListSaveDto: sdkBody<PrintPriceListSaveDto>(body) })),
  deleteList: (id: string): Promise<void> => call(deletePrintPriceList({ id })),
  setShoot: (id: string, priceListId: string | null): Promise<PrintStore> =>
    call(updatePrintStoreShoot({ id, printStoreShootUpdateDto: { priceListId } })),
  orders: (): Promise<PrintStoreOrders> => call(getPrintStoreOrders()),
};

// A gallery visitor's request never carries the owner's cookies.
const visitor = { credentials: 'omit' } as const;

export const galleryPrintsApi = {
  products: (id: string, session: string): Promise<GalleryPrintProducts> =>
    call(getGalleryPrintProducts({ id, xPhotographySession: session }, visitor)),
  createOrder: (id: string, session: string, body: GalleryPrintOrderCreate): Promise<GalleryPrintOrder> =>
    call(
      createGalleryPrintOrder(
        { id, xPhotographySession: session, galleryPrintOrderCreateDto: sdkBody<GalleryPrintOrderCreateDto>(body) },
        visitor,
      ),
    ),
};
