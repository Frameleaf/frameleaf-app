import { render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import en from '$i18n/en.json';
import { galleryTheme } from '$lib/frameleaf/photography/gallery-theme';
import {
  printsApi,
  printStoreApi,
  PrintError,
  type GalleryPrintProducts,
  type PrintPriceList,
  type PrintPriceRow,
  type PrintStore,
} from '$lib/frameleaf/prints/api';
import {
  clientTotals,
  markupInput,
  markupOfType,
  markupValue,
  replaceList,
  sampleRow,
  switchItems,
} from '$lib/frameleaf/prints/store';
import PrintStoreView from './PrintStore.svelte';
import PrintStoreOrders from './PrintStoreOrders.svelte';

vi.mock('$lib/frameleaf/prints/api', async (original) => {
  const actual = await original<typeof import('$lib/frameleaf/prints/api')>();
  return {
    ...actual,
    printsApi: { catalogue: vi.fn() },
    printStoreApi: {
      get: vi.fn(),
      update: vi.fn(),
      createList: vi.fn(),
      updateList: vi.fn(),
      deleteList: vi.fn(),
      setShoot: vi.fn(),
      orders: vi.fn(),
    },
  };
});

vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf: vi.fn(() => Promise.resolve(true)) }));

const copy = (key: keyof typeof en) => en[key] as string;

const row = (key: string, change: Partial<PrintPriceRow> = {}): PrintPriceRow => {
  const [productId, sizeId] = key.split(':', 2);
  return {
    key,
    productId,
    sizeId,
    product: productId === 'prints' ? 'Prints' : 'Canvas',
    size: sizeId,
    on: true,
    custom: false,
    markup: { type: 'percent', value: 150 },
    cost: 129,
    price: 399,
    fee: 27,
    profit: 243,
    ...change,
  };
};
const standard: PrintPriceList = {
  id: 'list-1',
  name: 'Standard',
  isDefault: true,
  defaultMarkup: { type: 'percent', value: 150 },
  rounding: '99',
  off: ['canvas:60x90'],
  markups: {},
  currency: 'CAD',
  rows: [
    row('prints:10x15', { price: 299 }),
    row('prints:13x18'),
    row('canvas:60x90', { on: false, price: 32_299, cost: 12_900, fee: 1940, profit: 17_459 }),
  ],
  shootIds: ['shoot-1'],
  updatedAt: '2026-12-10T00:00:00Z',
};
const storeView = (change: Partial<PrintStore> = {}): PrintStore => ({
  enabled: true,
  sample: true,
  currency: 'CAD',
  feeRate: 0.1,
  cloudLinked: true,
  priceLists: [structuredClone(standard)],
  shoots: [
    { shootId: 'shoot-1', name: 'Bennett family', priceListId: 'list-1', chosen: false },
    { shootId: 'shoot-2', name: 'Studio tests', priceListId: null, chosen: true },
  ],
  ...change,
});

beforeAll(() => addMessages('dev', en));
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(printsApi.catalogue).mockRejectedValue(new Error('offline'));
});

describe('print store helpers', () => {
  it('turns a typed markup into what the server takes: fixed markups in cents, never negative', () => {
    expect(markupValue('fixed', '2.5')).toBe(250);
    expect(markupValue('fixed', '0.015')).toBe(2);
    expect(markupValue('percent', '220')).toBe(220);
    expect(markupValue('percent', '-5')).toBe(0);
    expect(markupValue('percent', '')).toBe(0);
    expect(markupInput({ type: 'fixed', value: 250 })).toBe(2.5);
    expect(markupInput({ type: 'percent', value: 150 })).toBe(150);
  });

  it('starts a switched markup from the mock’s figures and the list’s own percent', () => {
    expect(markupOfType('fixed')).toEqual({ type: 'fixed', value: 500 });
    expect(markupOfType('percent', { type: 'percent', value: 80 })).toEqual({ type: 'percent', value: 80 });
    expect(markupOfType('percent', { type: 'fixed', value: 300 })).toEqual({ type: 'percent', value: 150 });
  });

  it('switches items without duplicates and keeps a single default list', () => {
    expect(switchItems(['a'], ['a', 'b'], false)).toEqual(['a', 'b']);
    expect(switchItems(['a', 'b'], ['a'], true)).toEqual(['b']);
    const other = { ...standard, id: 'list-2', isDefault: false };
    const lists = replaceList([standard, other], { ...other, isDefault: true });
    expect(lists.map((entry) => entry.isDefault)).toEqual([false, true]);
  });

  it('samples the 13 × 18 cm print, else the first item for sale', () => {
    expect(sampleRow(standard.rows)?.key).toBe('prints:13x18');
    expect(sampleRow([row('canvas:30x30', { on: false }), row('prints:10x15')])?.key).toBe('prints:10x15');
  });

  it('works out the client’s estimated tax on the photos and delivery', () => {
    const store = {
      taxRate: 0.05,
      products: [
        {
          id: 'prints',
          sizes: [
            {
              id: '13x18',
              options: [
                { id: 'lustre', label: 'Lustre', price: 399 },
                { id: 'gloss', label: 'Gloss', price: 499 },
              ],
            },
          ],
        },
      ],
      shippingSpeeds: [{ id: 'standard', price: 900 }],
    } as unknown as GalleryPrintProducts;
    const line = { productId: 'prints', sizeId: '13x18', crop: { fit: 'fill', turn: 0, x: 50, y: 50 } } as const;
    expect(
      clientTotals(
        store,
        [
          { ...line, id: 'a', captureId: 'c', optionId: 'lustre', quantity: 4 },
          { ...line, id: 'b', captureId: 'c', optionId: 'gloss', quantity: 1 },
        ],
        'standard',
      ),
    ).toEqual({ subtotal: 2095, shipping: 900, tax: 150, total: 3145 });
  });

  it('shows the dialog dark only for a dark gallery', () => {
    expect(galleryTheme('charcoal')).toBe('dark');
    expect(galleryTheme('ivory', '#000000')).toBe('light');
    expect(galleryTheme('studio', '#171b19')).toBe('dark');
    expect(galleryTheme('studio', '#f5f3ed')).toBe('light');
  });
});

describe('PrintStore', () => {
  it('says plainly the print store is not offered on this server, without a request or a retry (FL-2326)', () => {
    vi.mocked(printStoreApi.get).mockClear();
    render(PrintStoreView, { available: false });
    expect(screen.getByText(copy('frameleaf_clients_print_store_unavailable_title'))).toBeInTheDocument();
    expect(printStoreApi.get).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: copy('frameleaf_error_retry') })).toBeNull();
  });

  it('treats the server refusing the store as not offered, not as a failed load (FL-2326)', async () => {
    vi.mocked(printStoreApi.get).mockRejectedValue(new PrintError('request_failed', 404));
    render(PrintStoreView);
    expect(await screen.findByText(copy('frameleaf_clients_print_store_unavailable_title'))).toBeInTheDocument();
    expect(screen.queryByText(copy('frameleaf_clients_print_lists_failed'))).toBeNull();
    expect(screen.queryByRole('button', { name: copy('frameleaf_error_retry') })).toBeNull();
  });

  it('lists price lists with the server’s sample price and the shoots that sell with them', async () => {
    vi.mocked(printStoreApi.get).mockResolvedValue(storeView());
    render(PrintStoreView);
    const list = await screen.findByText('Standard', { selector: 'strong' });
    const item = list.closest('li')!;
    expect(within(item).getByText('CA$3.99')).toBeInTheDocument();
    expect(screen.getByText(copy('frameleaf_prints_sample_prices'))).toBeInTheDocument();
    await fireEvent.change(screen.getByRole('combobox', { name: 'Price list for Studio tests' }), {
      target: { value: 'list-1' },
    });
    expect(printStoreApi.setShoot).toHaveBeenCalledWith('shoot-2', 'list-1');
  });

  it('offers a first price list when there is none, and says when clients can’t pay yet', async () => {
    vi.mocked(printStoreApi.get).mockResolvedValue(storeView({ priceLists: [], cloudLinked: false, sample: false }));
    vi.mocked(printStoreApi.createList).mockResolvedValue({ ...structuredClone(standard), id: 'list-9' });
    render(PrintStoreView);
    expect(await screen.findByText(copy('frameleaf_clients_print_empty_title'))).toBeInTheDocument();
    expect(screen.getByText(copy('frameleaf_clients_print_not_linked_title'))).toBeInTheDocument();
    expect(screen.queryByText(copy('frameleaf_prints_sample_prices'))).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: copy('frameleaf_clients_print_create') }));
    expect(printStoreApi.createList).toHaveBeenCalledWith(
      expect.objectContaining({
        isDefault: true,
        defaultMarkup: { type: 'percent', value: 150 },
        rounding: '99',
        off: [],
        markups: {},
      }),
    );
    // the editor opens on the new list
    expect(await screen.findAllByRole('columnheader', { name: copy('frameleaf_clients_print_col_cost') })).toHaveLength(
      2,
    );
  });

  it('saves a markup typed in the editor as cents, and shows the figures the server sends back', async () => {
    vi.mocked(printStoreApi.get).mockResolvedValue(storeView());
    vi.mocked(printStoreApi.updateList).mockImplementation((_id, body) =>
      Promise.resolve({
        ...structuredClone(standard),
        ...body,
        rows: standard.rows.map((entry) =>
          entry.key === 'prints:10x15'
            ? { ...entry, custom: true, markup: body.markups['prints:10x15'], price: 777, profit: 555 }
            : entry,
        ),
      } as PrintPriceList),
    );
    render(PrintStoreView);
    await fireEvent.click(await screen.findByRole('button', { name: 'Edit Standard' }));
    await fireEvent.change(screen.getByRole('combobox', { name: 'Markup type for Prints 10x15' }), {
      target: { value: 'fixed' },
    });
    await fireEvent.input(screen.getByRole('spinbutton', { name: 'Markup for Prints 10x15' }), {
      target: { value: '2.5' },
    });
    await waitFor(
      () =>
        expect(printStoreApi.updateList).toHaveBeenLastCalledWith(
          'list-1',
          expect.objectContaining({ markups: { 'prints:10x15': { type: 'fixed', value: 250 } } }),
        ),
      { timeout: 3000 },
    );
    expect(await screen.findByText('CA$7.77')).toBeInTheDocument();
    expect(screen.getByText('CA$5.55')).toBeInTheDocument();
  });

  it('explains why the default price list can’t be deleted', async () => {
    vi.mocked(printStoreApi.get).mockResolvedValue(storeView());
    vi.mocked(printStoreApi.deleteList).mockRejectedValue(new PrintError('default', 409));
    render(PrintStoreView);
    await fireEvent.click(await screen.findByRole('button', { name: 'Edit Standard' }));
    await fireEvent.click(screen.getByRole('button', { name: copy('frameleaf_clients_print_delete') }));
    expect(await screen.findByText(copy('frameleaf_clients_print_delete_default'))).toBeInTheDocument();
  });
});

describe('PrintStoreOrders', () => {
  it('shows the server’s sums in the tiles and each order’s split', async () => {
    vi.mocked(printStoreApi.orders).mockResolvedValue({
      summary: { orders: 1, sales: 12_345, cost: 4000, fee: 830, earnings: 7515 },
      orders: [
        {
          id: 'order',
          number: '3042',
          createdAt: '2026-12-08T12:00:00Z',
          shootId: 'shoot-1',
          shootName: 'Bennett family',
          client: { name: 'Priya Bennett', email: 'priya@example.com' },
          status: 'reprint',
          fulfilment: 'sandbox',
          failure: null,
          currency: 'CAD',
          items: [
            {
              captureId: null,
              title: 'Print, 13 × 18 cm',
              detail: '',
              quantity: 4,
              unitPrice: 399,
              unitCost: 129,
              unitFee: 27,
            },
          ],
          total: 12_345,
          cost: 4000,
          fee: 830,
          earnings: 7515,
        },
      ],
    });
    render(PrintStoreOrders, { feeRate: 0.1, currency: 'CAD' });
    const tiles = (await screen.findAllByRole('definition')).map((entry) => entry.textContent);
    expect(tiles.slice(0, 4)).toEqual(['CA$123.45', 'CA$40.00', 'CA$8.30', 'CA$75.15']);
    expect(screen.getByText(copy('frameleaf_clients_print_status_reprint'))).toBeInTheDocument();
    expect(screen.getByText(copy('frameleaf_clients_print_reprint_note'))).toBeInTheDocument();
    // lab cost and fee together, for the order
    expect(screen.getByText('CA$48.30')).toBeInTheDocument();
  });

  it.each([
    ['cancelled', copy('frameleaf_prints_order_cancelled')],
    ['failed', copy('frameleaf_prints_fulfilment_failed_title')],
    ['The lab is closed.', 'The lab is closed.'],
  ])('says why an order was stopped (%s) instead of where it was', async (failure, text) => {
    vi.mocked(printStoreApi.orders).mockResolvedValue({
      summary: { orders: 1, sales: 0, cost: 0, fee: 0, earnings: 0 },
      orders: [
        {
          id: 'order',
          number: '3042',
          createdAt: '2026-12-08T12:00:00Z',
          shootId: 'shoot-1',
          shootName: 'Bennett family',
          client: { name: 'Priya Bennett', email: 'priya@example.com' },
          status: 'printing',
          fulfilment: 'failed',
          failure,
          currency: 'CAD',
          items: [],
          total: 0,
          cost: 0,
          fee: 0,
          earnings: 0,
        },
      ],
    });
    render(PrintStoreOrders, { feeRate: 0.1, currency: 'CAD' });
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByText(copy('frameleaf_clients_print_status_printing'))).not.toBeInTheDocument();
  });
});
