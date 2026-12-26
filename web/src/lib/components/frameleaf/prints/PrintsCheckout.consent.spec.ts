import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import PrintsCheckout from '$lib/components/frameleaf/prints/PrintsCheckout.svelte';
import { printsApi, type PrintCatalogue } from '$lib/frameleaf/prints/api';
import { printBasket } from '$lib/frameleaf/prints/basket.svelte';
import { writeSavedAddress } from '$lib/frameleaf/prints/checkout';
import { blankAddress } from '$lib/frameleaf/prints/prints';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { userAdminFactory } from '@test-data/factories/user-factory';
import en from '../../../../../../i18n/en.json';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/frameleaf/prints/api', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/prints/api')>()),
  printsApi: { quote: vi.fn(), createOrder: vi.fn(), searchStores: vi.fn(), order: vi.fn() },
}));

const speed = (id: string) => ({ id, name: id, note: '', price: 0, arrivesFrom: null, arrivesTo: null });
const catalogue = {
  sample: false,
  cloudLinked: true,
  currency: 'USD',
  countryCode: 'US',
  countryName: 'United States',
  countries: ['United States'],
  countryList: [{ code: 'US', name: 'United States' }],
  providers: [{ id: 'delivery' }, { id: 'walgreens' }],
  shippingSpeeds: [speed('standard'), speed('pickup_1hr')],
} as unknown as PrintCatalogue;
const store = {
  storeNumber: '1',
  name: 'Walgreens #1',
  address: '1 Main St',
  city: 'Chicago',
  state: 'IL',
  postcode: '60601',
};

const TERMS = 'https://frameleaf.app/legal/photo-printing-terms';
const WALGREENS = 'https://www.walgreens.com/topic/help/generalhelp/termsofuse.jsp';
const box = (name: string | RegExp) => screen.getByRole('checkbox', { name });
const accept = async () => {
  await fireEvent.click(box(en.frameleaf_prints_consent_checkbox));
  await fireEvent.click(box(en.frameleaf_prints_consent_rights));
  await fireEvent.click(box(/Photo Printing Terms/));
};

describe('PrintsCheckout consent', () => {
  beforeAll(() => {
    addMessages('dev', en);
    Element.prototype.scrollTo ??= vi.fn() as never;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    authManager.setUser(userAdminFactory.build());
    writeSavedAddress({
      ...blankAddress('United States'),
      name: 'Ada',
      line1: '1 Main St',
      city: 'Chicago',
      region: 'IL',
      postcode: '60601',
      phone: '3125550100',
    });
    const basket = printBasket();
    basket.clear();
    basket.add([{ assetId: 'photo-1', productId: 'prints', sizeId: '10x15', quantity: 1 }]);
    vi.mocked(printsApi.quote).mockResolvedValue({
      currency: 'USD',
      lines: [],
      totals: { subtotal: 49, shipping: 0, tax: 0, total: 49 },
    } as never);
    vi.mocked(printsApi.searchStores).mockResolvedValue({ stores: [store] } as never);
    vi.mocked(printsApi.createOrder).mockResolvedValue({ id: 'order-1', items: [] } as never);
  });

  afterEach(() => authManager.reset());

  it('takes a delivery order only once sharing, ownership and the terms are all accepted', async () => {
    render(PrintsCheckout, { catalogue, route: { view: 'checkout', step: 'payment' }, go: vi.fn() });
    const order = screen.getByRole('button', { name: en.frameleaf_prints_continue_to_store });
    expect(screen.getByRole('link', { name: 'Photo Printing Terms' })).toHaveAttribute('href', TERMS);
    expect(screen.queryByText(/Walgreens/)).toBeNull();

    await accept();
    await waitFor(() => expect(order).toBeEnabled());
    for (const name of [
      en.frameleaf_prints_consent_checkbox,
      en.frameleaf_prints_consent_rights,
      /Photo Printing Terms/,
    ]) {
      await fireEvent.click(box(name));
      expect(order).toBeDisabled();
      await fireEvent.click(box(name));
      expect(order).toBeEnabled();
    }

    await fireEvent.click(order);
    expect(printsApi.createOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        fulfillmentMode: 'delivery',
        consentAccepted: true,
        consentVersion: 'prints-share-v2',
      }),
    );
  });

  it('asks again, with the Walgreens terms, when a delivery buyer goes back and chooses pickup', async () => {
    const view = render(PrintsCheckout, { catalogue, route: { view: 'checkout', step: 'payment' }, go: vi.fn() });
    await accept();

    await view.rerender({ route: { view: 'checkout' } });
    const pickup = screen.getByRole('radio', { name: /Walgreens/ });
    await waitFor(() => expect(pickup).toBeEnabled());
    await fireEvent.click(pickup);
    await fireEvent.input(screen.getByLabelText(en.frameleaf_prints_full_name), { target: { value: 'Ada' } });
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_prints_pickup_find_stores }));
    await screen.findByRole('radio', { name: /Walgreens #1/ });
    await view.rerender({ route: { view: 'checkout', step: 'payment' } });

    const order = screen.getByRole('button', { name: en.frameleaf_prints_pickup_place_order });
    expect(order).toBeDisabled();
    expect(screen.getByRole('link', { name: 'Photo Printing Terms' })).toHaveAttribute('href', TERMS);
    expect(screen.getByRole('link', { name: /^Walgreens Terms/ })).toHaveAttribute('href', WALGREENS);
    expect(screen.getByText(en.frameleaf_prints_consent_licence_pickup)).toBeInTheDocument();
    expect(screen.getByText(en.frameleaf_prints_consent_time_pickup)).toBeInTheDocument();

    await accept();
    await waitFor(() => expect(order).toBeEnabled());
    await fireEvent.click(order);
    expect(printsApi.createOrder).toHaveBeenCalledWith(
      expect.objectContaining({ fulfillmentMode: 'pickup', consentAccepted: true, consentVersion: 'prints-share-v2' }),
    );
  });
});
