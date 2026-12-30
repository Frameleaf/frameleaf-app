import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import PrintsCheckout from '$lib/components/frameleaf/prints/PrintsCheckout.svelte';
import { askForPin } from '$lib/frameleaf/locked-access';
import { PrintError, printsApi, type PrintCatalogue, type PrintQuote } from '$lib/frameleaf/prints/api';
import { printBasket } from '$lib/frameleaf/prints/basket.svelte';
import { writeSavedAddress } from '$lib/frameleaf/prints/checkout';
import type { PrintsRoute } from '$lib/frameleaf/prints/route';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { userAdminFactory } from '@test-data/factories/user-factory';
import en from '../../../../../../i18n/en.json';

vi.mock('$lib/frameleaf/prints/api', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/prints/api')>()),
  printsApi: {
    quote: vi.fn(),
    createOrder: vi.fn(),
    order: vi.fn(),
    searchStores: vi.fn(),
    searchAddresses: vi.fn(),
    lookupAddress: vi.fn(),
  },
}));
vi.mock('$lib/frameleaf/locked-access', () => ({ askForPin: vi.fn() }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

const catalogue = {
  sample: false,
  cloudLinked: true,
  countryCode: 'US',
  countryName: 'United States',
  currency: 'USD',
  countries: ['United States', 'Germany', 'Canada'],
  countryList: [
    { code: 'US', name: 'United States' },
    { code: 'DE', name: 'Germany' },
    { code: 'CA', name: 'Canada' },
  ],
  providers: [{ id: 'delivery' }, { id: 'walgreens' }],
  shippingSpeeds: [
    { id: 'standard', name: 'Standard', note: '', price: 1, arrivesFrom: '2027-01-01', arrivesTo: '2027-01-01' },
    { id: 'express', name: 'Express', note: '', price: 2, arrivesFrom: '2027-01-01', arrivesTo: '2027-01-01' },
    { id: 'pickup_1hr', name: 'Pickup', note: '', price: 0, arrivesFrom: '2027-01-01', arrivesTo: '2027-01-01' },
  ],
} as unknown as PrintCatalogue;
const address = {
  name: 'Me',
  line1: '1 Main St',
  line2: '',
  city: 'Austin',
  region: 'TX',
  postcode: '78701',
  country: 'United States',
  phone: '',
};

/** Standard is 8.99; express costs what a test says; 13 × 18 is delivered and picked up unless a test says not. */
function answer({ express = 1999, delivered = true, pickedUp = true } = {}) {
  vi.mocked(printsApi.quote).mockImplementation(({ speedId }) => {
    const pickup = speedId === 'pickup_1hr';
    const shipping = pickup ? 0 : speedId === 'express' ? express : 899;
    const day = shipping === 899 ? '2027-01-08' : '2027-01-05';
    return Promise.resolve({
      currency: 'USD',
      fulfillmentMode: pickup ? 'pickup' : 'delivery',
      checkoutMode: pickup ? 'pay_in_store' : 'cloud_store',
      arrivesFrom: day,
      arrivesTo: day,
      lines: [
        {
          title: 'Print, 13 × 18 cm',
          quantity: 2,
          lineTotal: 650,
          available: pickup ? pickedUp : delivered,
          unprintableReason: null,
        },
      ],
      totals: { subtotal: 650, shipping, tax: 0, total: 650 + shipping },
    } as unknown as PrintQuote);
  });
}
const show = (step?: string, over: Partial<PrintCatalogue> = {}) => {
  const go = vi.fn();
  const view = render(PrintsCheckout, {
    catalogue: { ...catalogue, ...over },
    route: { view: 'checkout', step } as PrintsRoute,
    go,
  });
  return { go, at: (next: string) => view.rerender({ route: { view: 'checkout', step: next } as PrintsRoute }) };
};

describe('PrintsCheckout', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    addMessages('dev', en);
    authManager.setUser(userAdminFactory.build());
    printBasket().clear();
    printBasket().add([{ assetId: 'p1', productId: 'prints', sizeId: '13x18', optionId: 'lustre', quantity: 2 }]);
    writeSavedAddress(address);
    answer();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    authManager.reset();
  });

  it('orders the speed that was picked, at the total it showed', async () => {
    const { at } = show('shipping');
    const express = await screen.findByRole('radio', { name: /Express/ });
    expect(screen.getByRole('radio', { name: /Standard/ })).toHaveTextContent('$8.99');
    expect(express).toHaveTextContent('$19.99');
    await fireEvent.click(express);
    await at('payment');
    for (const box of screen.getAllByRole('checkbox')) {
      await fireEvent.click(box);
    }
    vi.mocked(printsApi.createOrder).mockRejectedValue(new PrintError('price_changed', 409));
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_prints_continue_to_store }));
    expect(vi.mocked(printsApi.createOrder).mock.calls[0][0]).toMatchObject({
      speedId: 'express',
      expectedTotal: 2649,
      address: { countryCode: 'US' },
    });
    expect(await screen.findByText(en.frameleaf_prints_price_changed_title)).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: en.frameleaf_prints_continue_to_store })).toBeEnabled(),
    );
    vi.mocked(printsApi.createOrder).mockRejectedValue(new PrintError('edit_pending', 409));
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_prints_continue_to_store }));
    expect(await screen.findByText(en.frameleaf_prints_edit_pending_title)).toBeInTheDocument();
  });

  it('never shows an order still to be paid as placed, and asks for the PIN when the server does (FL-2513)', async () => {
    const { go } = show('payment');
    for (const box of screen.getAllByRole('checkbox')) {
      await fireEvent.click(box);
    }
    const pay = () => screen.getByRole('button', { name: en.frameleaf_prints_continue_to_store });
    await waitFor(() => expect(pay()).toBeEnabled());
    const unpaid = { id: 'o1', payment: 'pending', checkoutMode: 'cloud_store', checkoutUrl: null };
    vi.mocked(printsApi.createOrder).mockResolvedValueOnce(unpaid as never);
    await fireEvent.click(pay());
    expect(await screen.findByText(en.frameleaf_prints_unconfirmed_title)).toBeInTheDocument();
    expect(go).not.toHaveBeenCalled();
    expect(printBasket().lines).toHaveLength(1);

    vi.mocked(printsApi.createOrder).mockRejectedValueOnce(new PrintError('request_failed', 401));
    await fireEvent.click(pay());
    await waitFor(() => expect(askForPin).toHaveBeenCalledTimes(1));
    expect(printBasket().lines).toHaveLength(1);

    vi.mocked(printsApi.createOrder).mockResolvedValueOnce({ ...unpaid, payment: 'paid' } as never);
    await vi.mocked(askForPin).mock.calls[0][0]();
    expect(go).toHaveBeenCalledWith({ view: 'checkout', step: 'done', order: 'o1' });
    expect(printBasket().lines).toHaveLength(0);
    // all three were the same attempt
    const keys = vi.mocked(printsApi.createOrder).mock.calls.map(([body]) => body.idempotencyKey);
    expect(new Set(keys).size).toBe(1);
  });

  it('does not offer express where it is only standard again', async () => {
    answer({ express: 899 });
    show('shipping');
    await waitFor(() => expect(screen.getByRole('radio', { name: /Standard/ })).toHaveTextContent('$8.99'));
    expect(screen.queryByRole('radio', { name: /Express/ })).not.toBeInTheDocument();
  });

  it('stops at something that can’t be delivered, and still offers to pick it up', async () => {
    answer({ delivered: false });
    show();
    expect(await screen.findByText(en.frameleaf_prints_order_unavailable_title)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: en.frameleaf_prints_continue_to_speed })).toBeDisabled();
    const pickup = screen.getByRole('radio', { name: /Walgreens/ });
    await waitFor(() => expect(pickup).toBeEnabled());
    await fireEvent.click(pickup);
    expect(screen.queryByText(en.frameleaf_prints_order_unavailable_title)).not.toBeInTheDocument();
  });

  it('offers no pickup for what the store doesn’t print', async () => {
    answer({ pickedUp: false });
    show();
    expect(await screen.findByText(en.frameleaf_prints_pickup_items_unavailable)).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Walgreens/ })).toBeDisabled();
  });

  it('never shows Walgreens to someone outside the US', async () => {
    writeSavedAddress({ ...address, region: 'AB', postcode: 'T2P 1A1', country: 'Canada' });
    show();
    expect(await screen.findByText('$15.49')).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: /Walgreens/ })).not.toBeInTheDocument();
    expect(vi.mocked(printsApi.quote).mock.calls.map(([body]) => body.providerId)).not.toContain('walgreens');
    // Nor to an address being typed, once its country is another one.
    await fireEvent.click(screen.getByRole('radio', { name: /different address/i }));
    expect(screen.getByRole('radio', { name: /Walgreens/ })).toBeInTheDocument();
    await fireEvent.change(screen.getByLabelText(en.frameleaf_prints_country), { target: { value: 'Canada' } });
    expect(screen.queryByRole('radio', { name: /Walgreens/ })).not.toBeInTheDocument();
  });

  it('shows the Walgreens stores near the address, and near another ZIP code when asked', async () => {
    const store = (storeNumber: string) => ({ storeNumber, name: `Walgreens #${storeNumber}`, distanceMiles: 1 });
    vi.mocked(printsApi.searchStores).mockImplementation(
      ({ postcode }) => Promise.resolve({ stores: [store(postcode!)] }) as never,
    );
    show();
    const pickup = screen.getByRole('radio', { name: /Walgreens/ });
    await waitFor(() => expect(pickup).toBeEnabled());
    await fireEvent.click(pickup);
    expect(await screen.findByRole('radio', { name: /#78701/ })).toBeChecked();

    const zip = screen.getByLabelText(en.frameleaf_prints_pickup_search_label);
    const find = screen.getByRole('button', { name: en.frameleaf_prints_pickup_find_stores });
    await fireEvent.input(zip, { target: { value: 'Austin' } });
    expect(find).toBeDisabled();
    await fireEvent.input(zip, { target: { value: '60601' } });
    await fireEvent.click(find);
    expect(await screen.findByRole('radio', { name: /#60601/ })).toBeChecked();

    // Another address moves the stores to it, once its ZIP code is whole; the store chosen before is let go at once.
    await fireEvent.input(screen.getByLabelText(en.frameleaf_prints_pickup_phone), { target: { value: '3125550142' } });
    const next = screen.getByRole('button', { name: en.frameleaf_prints_continue_to_confirm });
    expect(next).toBeEnabled();
    await fireEvent.click(screen.getByRole('radio', { name: /different address/i }));
    expect(next).toBeDisabled();
    expect(screen.queryByRole('radio', { name: /#60601/ })).not.toBeInTheDocument();
    const postcode = screen.getByLabelText(en.frameleaf_prints_zip_or_postal_code);
    await fireEvent.input(postcode, { target: { value: '1000' } });
    await fireEvent.input(postcode, { target: { value: '10001' } });
    expect(await screen.findByRole('radio', { name: /#10001/ })).toBeChecked();
    expect(vi.mocked(printsApi.searchStores).mock.calls.map(([query]) => query.postcode)).toEqual([
      '78701',
      '60601',
      '10001',
    ]);
  });

  it('asks for the state a kept address is missing', async () => {
    writeSavedAddress({ ...address, region: '' });
    show();
    const next = screen.getByRole('button', { name: en.frameleaf_prints_continue_to_speed });
    expect(next).toBeDisabled();
    expect(screen.getByText(en.frameleaf_prints_address_needs)).toBeInTheDocument();
    expect(screen.getByLabelText(en.frameleaf_prints_address)).toHaveValue('1 Main St');
    await fireEvent.input(screen.getByLabelText(en.frameleaf_prints_state_or_province), { target: { value: 'TX' } });
    await waitFor(() => expect(next).toBeEnabled());
  });

  it('fills in the address that was looked up', async () => {
    localStorage.clear();
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('ja');
    vi.mocked(printsApi.searchAddresses).mockResolvedValue({
      suggestions: [
        { id: 'a1', title: '1 Main Road', detail: 'Austin, TX' },
        { id: 'a2', title: '1 Main Street', detail: 'Dallas, TX' },
      ],
    });
    const found = { line1: '1 Main St', line2: '', city: 'Dallas', region: 'TX', postcode: '75201', countryCode: 'US' };
    vi.mocked(printsApi.lookupAddress).mockResolvedValue(found);
    show(undefined, { addressSearch: true });
    const search = screen.getByRole('combobox', { name: en.frameleaf_prints_address_find });
    await fireEvent.input(search, { target: { value: '1 main' } });
    await screen.findByRole('option', { name: /1 Main Street/ });
    await fireEvent.keyDown(search, { key: 'ArrowDown' });
    await fireEvent.keyDown(search, { key: 'Enter' });
    await fireEvent.blur(search);
    await waitFor(() => expect(screen.getByLabelText(en.frameleaf_prints_address)).toHaveValue('1 Main St'));
    expect(screen.getByLabelText(en.frameleaf_prints_city)).toHaveValue('Dallas');
    expect(screen.getByLabelText(en.frameleaf_prints_state_or_province)).toHaveValue('TX');
    expect(screen.getByLabelText(en.frameleaf_prints_zip_or_postal_code)).toHaveValue('75201');
    const [asked] = vi.mocked(printsApi.searchAddresses).mock.calls[0];
    expect(asked).toMatchObject({ input: '1 main', countryCode: 'US', language: 'ja' });
    expect(vi.mocked(printsApi.lookupAddress).mock.calls[0][0]).toMatchObject({
      id: 'a2',
      language: 'en',
      sessionToken: asked.sessionToken,
    });
  });

  it('leaves the address to be typed where nothing looks it up, or when that fails', async () => {
    localStorage.clear();
    show();
    expect(screen.queryByLabelText(en.frameleaf_prints_address_find)).not.toBeInTheDocument();
    cleanup();
    vi.mocked(printsApi.searchAddresses).mockRejectedValue(new PrintError('unreachable', 503));
    show(undefined, { addressSearch: true });
    await fireEvent.input(screen.getByRole('combobox', { name: en.frameleaf_prints_address_find }), {
      target: { value: '1 main' },
    });
    await waitFor(() => expect(printsApi.searchAddresses).toHaveBeenCalled());
    expect(screen.getByLabelText(en.frameleaf_prints_address)).toBeEnabled();
    expect(screen.queryByRole('option', { name: /Main/ })).not.toBeInTheDocument();
  });

  it('says what Cloud wants changed in the address', async () => {
    const { go, at } = show('payment');
    await screen.findAllByText('$15.49');
    for (const box of screen.getAllByRole('checkbox')) {
      await fireEvent.click(box);
    }
    const said = 'Shorten the street to two lines of 35 characters.';
    vi.mocked(printsApi.createOrder).mockRejectedValue(new PrintError('undeliverable', 409, said));
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_prints_continue_to_store }));
    await waitFor(() => expect(go).toHaveBeenCalledWith({ view: 'checkout', step: 'address' }));
    await at('address');
    expect(screen.getByText(said)).toBeInTheDocument();
    expect(screen.getByLabelText(en.frameleaf_prints_address)).toHaveValue('1 Main St');
  });
});
