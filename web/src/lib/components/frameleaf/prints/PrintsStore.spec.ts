import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import PrintsCountry from '$lib/components/frameleaf/prints/PrintsCountry.svelte';
import PrintsProduct from '$lib/components/frameleaf/prints/PrintsProduct.svelte';
import PrintsStore from '$lib/components/frameleaf/prints/PrintsStore.svelte';
import { storeFixture } from '$lib/frameleaf/prints/design-store.fixture';
import { locateCountry } from '$lib/frameleaf/prints/location';
import type { PrintPhoto } from '$lib/frameleaf/prints/photos';
import en from '../../../../../../i18n/en.json';

vi.mock('$lib/frameleaf/prints/location', () => ({ locateCountry: vi.fn() }));
vi.mock('$lib/components/frameleaf/prints/PrintsPhotoPicker.svelte', async () => ({
  default: (await import('./designer/PickerStub.svelte')).default,
}));

const photos = ['a', 'b'].map((id) => ({
  id,
  name: id,
  thumb: `/${id}`,
  image: `/${id}`,
  width: 4000,
  height: 3000,
  isVideo: false,
  date: '',
  place: '',
}));

describe('the print store pages', () => {
  const go = vi.fn();
  const onCountry = vi.fn();
  const onPickCountry = vi.fn();
  const store = storeFixture();
  const base = { store, photos, go };

  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    localStorage.clear();
    sdkMock.searchAssets.mockResolvedValue({ assets: { items: [] } } as never);
  });

  const shop = (props = {}) =>
    render(PrintsStore, { ...base, route: { view: 'home' as const }, onCountry, onPickCountry, ...props });

  it('shows each category in order with its products and prices', () => {
    shop();
    const headings = screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent);
    expect(headings.slice(-3)).toEqual(['Prints', 'Wall art', 'Mugs and drinkware']);
    expect(screen.getByRole('button', { name: /Photo mug/ })).toHaveTextContent('From CA$15.00');
    expect(screen.getByRole('button', { name: /Photo prints/ })).toHaveTextContent('CA$4.00');
  });

  it('searches, and says when nothing matches', async () => {
    shop();
    const search = screen.getByRole('searchbox', { name: en.frameleaf_prints_store_search });
    await fireEvent.input(search, { target: { value: 'mug' } });
    expect(screen.queryByRole('button', { name: /Canvas print/ })).toBeNull();
    await fireEvent.input(search, { target: { value: 'sofa' } });
    expect(screen.getByText('Nothing matches “sofa”')).toBeInTheDocument();
  });

  it('opens one category from its address', () => {
    shop({ route: { view: 'home', category: 'wall' } });
    expect(screen.getByRole('button', { name: /Canvas print/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Photo mug/ })).toBeNull();
  });

  it('asks the browser for its location only after our own explanation', async () => {
    vi.mocked(locateCountry).mockResolvedValue('DE');
    shop();
    expect(screen.getByText(en.frameleaf_prints_store_where_text)).toBeInTheDocument();
    expect(locateCountry).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_prints_store_use_location }));
    await waitFor(() => expect(onCountry).toHaveBeenCalledWith('DE'));
    expect(onPickCountry).not.toHaveBeenCalled();
  });

  it.each(['unknown', 'elsewhere'])('opens the list when the location is %s', async (place) => {
    vi.mocked(locateCountry).mockResolvedValue(place);
    shop();
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_prints_store_use_location }));
    await waitFor(() => expect(onPickCountry).toHaveBeenCalledWith(place));
    expect(onCountry).not.toHaveBeenCalled();
  });

  it('does not ask again once a country was chosen', () => {
    localStorage.setItem('frameleaf-prints-country', 'CA');
    shop();
    expect(screen.queryByText(en.frameleaf_prints_store_where_text)).toBeNull();
  });

  it('lists countries with the current one first, and finds one by name', async () => {
    const onClose = vi.fn();
    render(PrintsCountry, { countries: store.countries, current: 'DE', reason: 'elsewhere', onCountry, onClose });
    expect(screen.getByText(en.frameleaf_prints_store_elsewhere)).toBeInTheDocument();
    const list = within(screen.getByRole('list', { name: en.frameleaf_prints_store_countries }));
    expect(list.getAllByRole('button').map((button) => button.textContent)).toEqual([
      expect.stringContaining('Germany'),
      expect.stringContaining('Canada'),
    ]);
    const search = screen.getByRole('searchbox', { name: en.frameleaf_prints_store_search_countries });
    await fireEvent.input(search, { target: { value: 'can' } });
    await fireEvent.click(list.getByRole('button', { name: /Canada/ }));
    expect(onCountry).toHaveBeenCalledWith('CA');
  });

  it('explains the location in the list of countries too', () => {
    render(PrintsCountry, { countries: store.countries, current: 'CA', onCountry, onClose: vi.fn() });
    expect(screen.getByText(en.frameleaf_prints_store_where_text)).toBeInTheDocument();
  });

  it('never lets a late location replace a country that was picked', async () => {
    let found = (_: string) => {};
    vi.mocked(locateCountry).mockImplementation(() => new Promise((resolve) => (found = resolve)));
    onCountry.mockClear();
    render(PrintsCountry, { countries: store.countries, current: 'DE', onCountry, onClose: vi.fn() });
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_prints_store_use_location }));
    await fireEvent.click(screen.getByRole('button', { name: /Canada/ }));
    found('DE');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onCountry.mock.calls).toEqual([['CA']]);
    onCountry.mockClear();
    onPickCountry.mockClear();
    shop();
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_prints_store_use_location }));
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_prints_store_choose_country }));
    found('DE');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onCountry).not.toHaveBeenCalled();
  });

  it('adds to and takes from the photos that show as chosen, and keeps the size and copies', async () => {
    const go = vi.fn();
    render(PrintsProduct, { ...base, go, route: { view: 'product', product: 'prints' }, onMakeBook: vi.fn() });
    const pressed = (name: string) => screen.getByRole('button', { name }).getAttribute('aria-pressed');
    await fireEvent.click(screen.getByRole('button', { name: 'b' }));
    expect([pressed('a'), pressed('b')]).toEqual(['true', 'true']);
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_prints_one_more }));
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_prints_store_design_prints }));
    expect(go).toHaveBeenCalledWith({
      view: 'order',
      step: 'product',
      photos: 'a,b',
      product: 'prints',
      variant: '20x25,',
      copies: '2',
    });
    await fireEvent.click(screen.getByRole('button', { name: 'a' }));
    await fireEvent.click(screen.getByRole('button', { name: 'b' }));
    expect([pressed('a'), pressed('b')]).toEqual(['false', 'false']);
  });

  it('shows a photo picked twice once', async () => {
    render(PrintsProduct, { ...base, route: { view: 'product', product: 'prints' }, onMakeBook: vi.fn() });
    for (let times = 0; times < 2; times++) {
      await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_prints_store_open_library }));
      await fireEvent.click(screen.getByRole('button', { name: 'pick three' }));
    }
    const own = within(screen.getByRole('group', { name: en.frameleaf_prints_store_your_photos }));
    expect(own.getAllByRole('button')).toHaveLength(4);
  });

  it('prices the chosen size and colour, and starts a design of them', async () => {
    render(PrintsProduct, { ...base, route: { view: 'product', product: 'mug' }, onMakeBook: vi.fn() });
    expect(screen.getByText('CA$15.00')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /11 oz/ })).toBeChecked();
    await fireEvent.click(screen.getByRole('radio', { name: /15 oz/ }));
    expect(screen.getByText('CA$19.00')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'b' }));
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_prints_one_more }));
    expect(screen.getByText('CA$38.00')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_prints_store_design }));
    expect(go).toHaveBeenCalledWith({
      view: 'design',
      product: 'mug',
      variant: 'mug-15-white',
      photos: 'b',
      copies: '2',
    });
  });

  it('shows inches first in Canada and centimetres first in Germany', async () => {
    const { rerender } = render(PrintsProduct, {
      ...base,
      route: { view: 'product', product: 'canvas' },
      onMakeBook: vi.fn(),
    });
    expect(screen.getAllByRole('radio')[1]).toHaveTextContent(/^24 × 36 in\s*60 × 90 cm$/);
    await rerender({ store: storeFixture({ unitSystem: 'metric' }) });
    expect(screen.getAllByRole('radio')[1]).toHaveTextContent(/^60 × 90 cm\s*24 × 36 in$/);
  });

  it('never offers a Locked photo for a design', async () => {
    const photo = (id: string, extra = {}) =>
      ({ id, name: id, thumb: `/${id}`, image: `/${id}`, width: 4000, height: 3000, ...extra }) as PrintPhoto;
    const go = vi.fn();
    render(PrintsProduct, {
      store: storeFixture(),
      photos: [photo('hidden', { secret: true }), photo('partner', { partnerLocked: true }), photo('open')],
      route: { view: 'product', product: 'canvas' },
      go,
      onMakeBook: vi.fn(),
    });
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_prints_store_design }));
    expect(go).toHaveBeenCalledWith(expect.objectContaining({ photos: 'open' }));
  });

  it('says when a product can’t be sent to this country', () => {
    render(PrintsProduct, { ...base, route: { view: 'product', product: 'hoodie' }, onMakeBook: vi.fn() });
    expect(screen.getByText('This product can’t be sent to Canada')).toBeInTheDocument();
  });
});
