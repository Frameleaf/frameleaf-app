import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import PrintsBasket from '$lib/components/frameleaf/prints/PrintsBasket.svelte';
import { printsApi, type PrintCatalogue, type PrintQuote } from '$lib/frameleaf/prints/api';
import { printBasket } from '$lib/frameleaf/prints/basket.svelte';
import { storeFixture } from '$lib/frameleaf/prints/design-store.fixture';
import en from '../../../../../../i18n/en.json';

vi.mock('$lib/frameleaf/prints/api', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/prints/api')>()),
  printsApi: { quote: vi.fn(), project: vi.fn() },
}));

const COUNTRIES = [
  { code: 'CA', name: 'Canada', currency: 'CAD', unitSystem: 'dual' },
  { code: 'DE', name: 'Germany', currency: 'EUR', unitSystem: 'metric' },
];
const catalogue = (countryCode: string) =>
  ({
    sample: false,
    cloudLinked: true,
    countryCode,
    currency: countryCode === 'CA' ? 'CAD' : 'EUR',
    countryList: COUNTRIES,
    products: [],
    bookSizes: [],
    calendarSizes: [],
  }) as unknown as PrintCatalogue;

describe('PrintsBasket', () => {
  const props = {
    go: vi.fn(),
    say: vi.fn(),
    unlinked: false,
    store: storeFixture(),
    onPickCountry: vi.fn(),
    onCountry: vi.fn(),
  };
  const quote = (lines: object[], currency = 'CAD') => {
    const all = lines.map((line) => ({
      title: 'Photo mug',
      detail: 'White',
      unitPrice: 1500,
      lineTotal: 1500,
      available: true,
      quality: 'good',
      unprintableReason: null,
      ...line,
    }));
    vi.mocked(printsApi.quote).mockResolvedValue({
      currency,
      lines: all,
      fulfillmentMode: 'delivery',
      totals: { subtotal: all.reduce((sum, { lineTotal }) => sum + lineTotal, 0), shipping: 899, tax: 0, total: 0 },
    } as unknown as PrintQuote);
  };
  const checkOut = () => screen.getByRole('button', { name: en.frameleaf_prints_check_out });

  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    localStorage.clear();
    printBasket().clear();
    printBasket().add([
      { projectId: 'one', productId: 'mug', quantity: 1 },
      { projectId: 'two', productId: 'canvas', quantity: 1 },
    ]);
    vi.mocked(printsApi.project).mockImplementation((id) =>
      Promise.resolve({ id, kind: 'design', title: id } as never),
    );
  });

  it('follows the country: money, prices, and what the basket cost before', async () => {
    quote([{}, {}]);
    const { rerender } = render(PrintsBasket, { ...props, catalogue: catalogue('CA') });
    await screen.findByText('Canada');
    await waitFor(() => expect(screen.getByText('CA$30.00')).toBeInTheDocument());
    quote([{ lineTotal: 1100 }, { available: false, lineTotal: 0 }], 'EUR');
    await rerender({ catalogue: catalogue('DE') });
    await waitFor(() =>
      expect(printsApi.quote).toHaveBeenLastCalledWith(expect.objectContaining({ country: 'DE' }), expect.anything()),
    );
    const note = await screen.findByText(/now match Germany/);
    expect(note).toHaveTextContent('from CA$30.00 to €11.00, leaving out 1 item');
    await fireEvent.click(screen.getByRole('button', { name: 'Go back to Canada' }));
    expect(props.onCountry).toHaveBeenCalledWith('CA');
  });

  it('flags what doesn’t ship, holds checkout, and takes it out', async () => {
    quote([{}, { title: 'Canvas', available: false, lineTotal: 0 }]);
    render(PrintsBasket, { ...props, catalogue: catalogue('CA') });
    expect(await screen.findByText('Doesn’t ship to Canada')).toBeInTheDocument();
    expect(checkOut()).toBeDisabled();
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_prints_store_see_similar }));
    expect(props.go).toHaveBeenCalledWith({ view: 'home', category: 'wall' });
    await fireEvent.click(screen.getByRole('button', { name: 'Remove it' }));
    expect(printBasket().lines.map(({ projectId }) => projectId)).toEqual(['one']);
  });

  it('holds checkout until a changed design is checked again', async () => {
    quote([{ needsApproval: true }, {}]);
    render(PrintsBasket, { ...props, catalogue: catalogue('CA') });
    await fireEvent.click(await screen.findByRole('button', { name: en.frameleaf_prints_store_check_design }));
    expect(props.go).toHaveBeenCalledWith({ view: 'design', project: 'one', step: 'check' });
    expect(checkOut()).toBeDisabled();
  });

  it('never goes below the smallest set, and holds checkout for what can’t be ordered', async () => {
    const store = storeFixture();
    store.products.find(({ id }) => id === 'mug')!.variants[0].minQuantity = 5;
    printBasket().update(printBasket().lines[0].id, { quantity: 5, seen: { price: 1500, currency: 'CAD' } });
    vi.mocked(printsApi.project).mockImplementation((id) =>
      Promise.resolve({
        id,
        kind: 'design',
        title: id,
        design: { document: { productId: 'mug', variantId: 'mug-11-white', sides: [] } },
      } as never),
    );
    quote([{ unprintableReason: 'This is sold in sets of 5 or more.', unitPrice: 0, lineTotal: 0 }, {}]);
    render(PrintsBasket, { ...props, store, catalogue: catalogue('CA') });
    expect(await screen.findByText(en.frameleaf_prints_store_not_ready)).toBeInTheDocument();
    expect(screen.queryByText(/Price changed/i)).toBeNull();
    expect(checkOut()).toBeDisabled();
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: en.frameleaf_prints_one_fewer })[0]).toBeDisabled(),
    );
  });

  it('shows a price that changed since the basket was last open', async () => {
    quote([{}, {}]);
    const first = render(PrintsBasket, { ...props, catalogue: catalogue('CA') });
    await screen.findByText('CA$30.00');
    first.unmount();
    quote([{ unitPrice: 1800, lineTotal: 1800 }, {}]);
    render(PrintsBasket, { ...props, catalogue: catalogue('CA') });
    expect(await screen.findByText('The price changed from CA$15.00 to CA$18.00.')).toBeInTheDocument();
  });

  it('never shows an old price change in another currency', async () => {
    printBasket().update(printBasket().lines[0].id, { seen: { price: 1000, currency: 'CAD' } });
    quote([{}, {}]);
    const { rerender } = render(PrintsBasket, { ...props, catalogue: catalogue('CA') });
    await screen.findByText('The price changed from CA$10.00 to CA$15.00.');
    quote([{ unitPrice: 800, lineTotal: 800 }, {}], 'EUR');
    await rerender({ catalogue: catalogue('DE') });
    await screen.findByText(/now match Germany/);
    expect(screen.queryByText(/The price changed/)).toBeNull();
  });

  it('drops the note about the country once the basket changes', async () => {
    quote([{}, {}]);
    const { rerender } = render(PrintsBasket, { ...props, catalogue: catalogue('CA') });
    await screen.findByText('CA$30.00');
    quote([{}, {}], 'EUR');
    await rerender({ catalogue: catalogue('DE') });
    await screen.findByText(/now match Germany/);
    await fireEvent.click(screen.getAllByRole('button', { name: en.frameleaf_prints_one_more })[0]);
    await waitFor(() => expect(screen.queryByText(/now match Germany/)).toBeNull());
  });

  it('takes nothing out while the prices of another country are on their way', async () => {
    quote([{}, { available: false, lineTotal: 0 }]);
    const { rerender } = render(PrintsBasket, { ...props, catalogue: catalogue('CA') });
    expect(await screen.findByRole('button', { name: 'Remove it' })).toBeEnabled();
    vi.mocked(printsApi.quote).mockReturnValue(new Promise(() => {}));
    await rerender({ catalogue: catalogue('DE') });
    expect(screen.getByRole('button', { name: 'Remove it' })).toBeDisabled();
  });

  it('opens a design for editing', async () => {
    quote([{}, {}]);
    render(PrintsBasket, { ...props, catalogue: catalogue('CA') });
    await fireEvent.click((await screen.findAllByRole('button', { name: en.frameleaf_prints_store_edit_design }))[0]);
    expect(props.go).toHaveBeenCalledWith({ view: 'design', project: 'one' });
  });
});
