import { defaults, getBaseUrl } from '@frameleaf/sdk';

/*
 * Prints, books and calendars (FL-1065, FL-1067), the Clients print store and gallery orders (FL-1069).
 * The generated SDK does not carry these endpoints yet, so they are called here through the SDK's own
 * fetch and base URL, like the photography helpers. Types mirror server/src/dtos/print.dto.ts and
 * print-store.dto.ts. Every amount is in cents; every figure comes from the server.
 */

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
export type PrintAddress = {
  name: string;
  line1: string;
  line2: string;
  city: string;
  region: string;
  postcode: string;
  country: string;
  phone: string;
};
export type PrintSize = { id: string; label: string; long: number; short: number; price: number };
export type PrintOption = { id: string; label: string; add: number };
export type PrintProduct = {
  id: string;
  name: string;
  blurb: string;
  optionLabel: string;
  available: boolean;
  unavailableReason: string | null;
  options: PrintOption[];
  sizes: PrintSize[];
};
export type PrintSpeed = {
  id: string;
  name: string;
  note: string;
  price: number;
  arrivesFrom: string;
  arrivesTo: string;
};
export type BookSize = {
  id: string;
  label: string;
  softPrice: number;
  hardPrice: number;
  extraPagePrice: number;
  fullPagePixels: number;
  /** The page in cm, width first. */
  page?: { width: number; height: number };
};
export type CalendarSize = { id: string; label: string; price: number };
export type SpreadLayout = { id: string; name: string; slots: number[][]; text: boolean };
export type PrintCatalogue = {
  sample: boolean;
  currency: string;
  taxRate: number;
  goodPpi: number;
  cloudLinked: boolean;
  products: PrintProduct[];
  shippingSpeeds: PrintSpeed[];
  countries: string[];
  bookSizes: BookSize[];
  bookPages: { min: number; max: number; step: number; included: number };
  calendarSizes: CalendarSize[];
  holidayRegions: string[];
  /** Region › "MM-DD" › holiday name. */
  holidays?: Record<string, Record<string, string>>;
  layouts: SpreadLayout[];
};
export type PrintTotals = { subtotal: number; shipping: number; tax: number; total: number };
export type PrintQuoteLine = {
  assetId: string | null;
  projectId: string | null;
  productId: string;
  sizeId: string | null;
  optionId: string | null;
  quantity: number;
  title: string;
  detail: string;
  unitPrice: number;
  lineTotal: number;
  ppi: number | null;
  quality: string;
  largestGoodSizeId: string | null;
  warning: string | null;
  unprintableReason: string | null;
  available: boolean;
};
export type PrintQuote = {
  currency: string;
  lines: PrintQuoteLine[];
  totals: PrintTotals;
  taxEstimated: boolean;
  arrivesFrom: string;
  arrivesTo: string;
};
export type PrintTimelineStep = { id: string; at: string | null; state: string };
export type PrintNote = { at: string; text: string };
export type PrintOrderItem = {
  assetId: string | null;
  projectId: string | null;
  productId: string;
  sizeId: string | null;
  optionId: string | null;
  crop: PrintCrop | null;
  quantity: number;
  title: string;
  detail: string;
  unitPrice: number;
};
export type PrintOrder = {
  id: string;
  number: string;
  status: string;
  fulfilment: string;
  failure: string | null;
  createdAt: string;
  currency: string;
  speedId: string;
  items: PrintOrderItem[];
  totals: PrintTotals;
  address: PrintAddress;
  timeline: PrintTimelineStep[];
  tracking: { number: string; note: string } | null;
  problem: PrintNote | null;
  reprint: PrintNote | null;
  arrivesFrom: string | null;
  arrivesTo: string | null;
};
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
export type PrintWarning = { id: string; spreadId: string | null; title: string; text: string };
export type PrintProject = {
  id: string;
  kind: string;
  title: string;
  productId: string;
  source: { kind: string; id: string | null; name: string };
  book: BookDocument | null;
  calendar: CalendarDocument | null;
  revision: number;
  price: number;
  currency: string;
  left: number;
  warnings: PrintWarning[];
  trashedAt: string | null;
  createdAt: string;
  updatedAt: string;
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
export type PrintProjectUpdate = {
  revision: number;
  title: string;
  book?: BookDocument;
  calendar?: CalendarDocument;
};

/* ---------- Clients print store (studio side: lab cost, fee and margin) ---------- */

export type PrintMarkup = { type: 'percent' | 'fixed'; value: number };
export type PrintPriceRow = {
  key: string;
  productId: string;
  sizeId: string;
  product: string;
  size: string;
  on: boolean;
  custom: boolean;
  markup: PrintMarkup;
  cost: number;
  price: number;
  fee: number;
  profit: number;
};
export type PrintPriceList = {
  id: string;
  name: string;
  isDefault: boolean;
  defaultMarkup: PrintMarkup;
  rounding: string;
  off: string[];
  markups: Record<string, PrintMarkup>;
  currency: string;
  rows: PrintPriceRow[];
  shootIds: string[];
  updatedAt: string;
};
export type PrintPriceListSave = {
  name: string;
  isDefault: boolean;
  defaultMarkup: PrintMarkup;
  rounding: string;
  off: string[];
  markups: Record<string, PrintMarkup>;
};
export type PrintStoreShoot = { shootId: string; name: string; priceListId: string | null; chosen: boolean };
export type PrintStore = {
  enabled: boolean;
  sample: boolean;
  currency: string;
  feeRate: number;
  cloudLinked: boolean;
  priceLists: PrintPriceList[];
  shoots: PrintStoreShoot[];
};
export type PrintStoreOrder = {
  id: string;
  number: string;
  createdAt: string;
  shootId: string;
  shootName: string;
  client: { name: string; email: string };
  status: string;
  fulfilment: string;
  currency: string;
  items: {
    captureId: string | null;
    title: string;
    detail: string;
    quantity: number;
    unitPrice: number;
    unitCost: number;
    unitFee: number;
  }[];
  total: number;
  cost: number;
  fee: number;
  earnings: number;
};
export type PrintStoreOrders = {
  summary: { orders: number; sales: number; cost: number; fee: number; earnings: number };
  orders: PrintStoreOrder[];
};

/* ---------- Gallery (client): the client's prices only ---------- */

export type GalleryPrintSize = {
  id: string;
  label: string;
  long: number;
  short: number;
  options: { id: string; label: string; price: number }[];
};
export type GalleryPrintProduct = {
  id: string;
  name: string;
  blurb: string;
  optionLabel: string;
  sizes: GalleryPrintSize[];
};
export type GalleryPrintProducts = {
  available: boolean;
  sample: boolean;
  currency: string;
  taxRate: number;
  photos: { captureId: string; number: number }[];
  products: GalleryPrintProduct[];
  shippingSpeeds: PrintSpeed[];
  countries: string[];
};
export type GalleryPrintOrderCreate = {
  items: {
    captureId: string;
    productId: string;
    sizeId: string;
    optionId?: string;
    quantity: number;
    crop?: PrintCrop;
  }[];
  speedId: 'standard' | 'express';
  address: PrintAddress;
  email: string;
  paymentToken: string | null;
};
export type GalleryPrintOrder = {
  id: string;
  number: string;
  status: string;
  currency: string;
  items: { captureId: string; title: string; detail: string; quantity: number; unitPrice: number }[];
  totals: PrintTotals;
  arrivesFrom: string;
  arrivesTo: string;
};

/* ---------- Errors ---------- */

/**
 * Why a print request failed. `code` is the server's (`cloud_unlinked`, `undeliverable`, `unavailable`,
 * `unprintable`, `declined`, `unreachable`, `revision`, `default`) or `request_failed`; the page turns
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

async function failure(response: Response): Promise<PrintError> {
  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as { code?: string; message?: string | string[] } | null;
  const message = Array.isArray(body?.message) ? body.message.join(' ') : body?.message;
  const code =
    body?.code ?? (response.status === 402 ? 'declined' : response.status === 503 ? 'unreachable' : 'request_failed');
  return new PrintError(code, response.status, message);
}

type Options = { session?: string; accept?: string; signal?: AbortSignal };

async function send(path: string, method = 'GET', body?: unknown, options: Options = {}): Promise<Response> {
  const gallery = options.session !== undefined;
  // A gallery visitor's request never carries the owner's SDK headers or cookies.
  const headers = new Headers(gallery ? {} : (defaults.headers as HeadersInit));
  headers.set('Accept', options.accept ?? 'application/json');
  if (gallery && options.session) {
    headers.set('X-Photography-Session', options.session);
  }
  if (body !== undefined) {
    headers.set('Content-Type', 'application/json');
  }
  const response = await (defaults.fetch ?? fetch)(`${getBaseUrl()}${path}`, {
    method,
    headers,
    credentials: gallery ? 'omit' : 'include',
    cache: 'no-store',
    signal: options.signal,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    throw await failure(response);
  }
  return response;
}

async function json<T>(path: string, method = 'GET', body?: unknown, options?: Options): Promise<T> {
  const response = await send(path, method, body, options);
  return response.status === 204 ? (undefined as T) : ((await response.json()) as T);
}

const id = (value: string) => encodeURIComponent(value);

export const printsApi = {
  catalogue: () => json<PrintCatalogue>('/prints/catalogue'),
  quote: (body: { items: PrintLine[]; speedId?: string; country?: string }, signal?: AbortSignal) =>
    json<PrintQuote>('/prints/quote', 'POST', body, { signal }),
  createOrder: (body: { items: PrintLine[]; speedId: string; address: PrintAddress; paymentToken: string | null }) =>
    json<PrintOrder>('/prints/orders', 'POST', body),
  orders: () => json<{ orders: PrintOrder[] }>('/prints/orders'),
  order: (orderId: string) => json<PrintOrder>(`/prints/orders/${id(orderId)}`),
  reportProblem: (orderId: string, text: string) =>
    json<PrintOrder>(`/prints/orders/${id(orderId)}/problem`, 'POST', { text }),
  orderAgain: (orderId: string) => json<PrintQuote>(`/prints/orders/${id(orderId)}/again`, 'POST'),
  createProject: (body: PrintProjectCreate) => json<PrintProject>('/prints/projects', 'POST', body),
  projects: (trashed = false) =>
    json<{ projects: PrintProject[] }>(`/prints/projects${trashed ? '?trashed=true' : ''}`),
  project: (projectId: string) => json<PrintProject>(`/prints/projects/${id(projectId)}`),
  saveProject: (projectId: string, body: PrintProjectUpdate) =>
    json<PrintProject>(`/prints/projects/${id(projectId)}`, 'PUT', body),
  trashProject: (projectId: string) => json<void>(`/prints/projects/${id(projectId)}`, 'DELETE'),
  restoreProject: (projectId: string) => json<PrintProject>(`/prints/projects/${id(projectId)}/restore`, 'POST'),
  renderProject: async (projectId: string) =>
    (await send(`/prints/projects/${id(projectId)}/render`, 'POST', undefined, { accept: 'application/pdf' })).blob(),
};

export const printStoreApi = {
  get: () => json<PrintStore>('/photography/print-store'),
  update: (enabled: boolean) => json<PrintStore>('/photography/print-store', 'PUT', { enabled }),
  createList: (body: PrintPriceListSave) => json<PrintPriceList>('/photography/print-store/price-lists', 'POST', body),
  updateList: (listId: string, body: PrintPriceListSave) =>
    json<PrintPriceList>(`/photography/print-store/price-lists/${id(listId)}`, 'PUT', body),
  deleteList: (listId: string) => json<void>(`/photography/print-store/price-lists/${id(listId)}`, 'DELETE'),
  setShoot: (shootId: string, priceListId: string | null) =>
    json<PrintStore>(`/photography/print-store/shoots/${id(shootId)}`, 'PUT', { priceListId }),
  orders: () => json<PrintStoreOrders>('/photography/print-store/orders'),
};

export const galleryPrintsApi = {
  products: (galleryId: string, session: string) =>
    json<GalleryPrintProducts>(`/photography/galleries/${id(galleryId)}/print-products`, 'GET', undefined, {
      session,
    }),
  createOrder: (galleryId: string, session: string, body: GalleryPrintOrderCreate) =>
    json<GalleryPrintOrder>(`/photography/galleries/${id(galleryId)}/print-orders`, 'POST', body, { session }),
};
