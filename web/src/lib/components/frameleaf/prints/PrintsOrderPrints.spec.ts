import { AssetTypeEnum, AssetVisibility } from '@frameleaf/sdk';
import { render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import PrintsOrderPrints from '$lib/components/frameleaf/prints/PrintsOrderPrints.svelte';
import { printsApi, type PrintCatalogue } from '$lib/frameleaf/prints/api';
import { assetFactory } from '@test-data/factories/asset-factory';
import en from '../../../../../../i18n/en.json';

vi.mock('$app/navigation', () => ({ beforeNavigate: vi.fn(), goto: vi.fn() }));
vi.mock('$lib/frameleaf/prints/api', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/prints/api')>()),
  printsApi: { quote: vi.fn(() => new Promise(() => {})) },
}));

const catalogue = {
  currency: 'CAD',
  countryCode: 'CA',
  goodPpi: 200,
  products: [
    {
      id: 'prints',
      label: 'Prints',
      available: true,
      sizes: [{ id: '10x15', label: '10 × 15 cm', long: 15, short: 10, price: 49 }],
      options: [{ id: 'matte', label: 'Matte' }],
    },
  ],
} as unknown as PrintCatalogue;

describe('PrintsOrderPrints', () => {
  beforeAll(() => addMessages('dev', en));

  it('leaves a partner’s Locked copy out of the order, and says why (FL-2513)', async () => {
    const photo = { type: AssetTypeEnum.Image, width: 6000, height: 4000 };
    const origin = { rootOwnerId: 'partner', rootOwnerName: 'Jamie' };
    const [own, copy, plainCopy] = [
      assetFactory.build({ ...photo, visibility: AssetVisibility.Locked }),
      assetFactory.build({ ...photo, visibility: AssetVisibility.Locked, origin }),
      assetFactory.build({ ...photo, visibility: AssetVisibility.Timeline, origin }),
    ];
    sdkMock.getAssetInfo.mockImplementation(({ id }) =>
      Promise.resolve([own, copy, plainCopy].find((asset) => asset.id === id)!),
    );
    render(PrintsOrderPrints, {
      catalogue,
      route: { view: 'order', step: 'product', photos: [own.id, copy.id, plainCopy.id].join(',') },
      go: vi.fn(),
      say: vi.fn(),
    });

    await waitFor(() => expect(printsApi.quote).toHaveBeenCalled());
    const { items } = vi.mocked(printsApi.quote).mock.calls[0][0];
    expect(items.map(({ assetId }) => assetId)).toEqual([own.id, plainCopy.id]);
    expect(screen.getByText(/This is a partner’s Locked photo\./)).toBeInTheDocument();
  });

  it('starts with the size, finish and copies chosen in the store', async () => {
    const own = assetFactory.build({ type: AssetTypeEnum.Image, width: 6000, height: 4000 });
    sdkMock.getAssetInfo.mockResolvedValue(own);
    vi.mocked(printsApi.quote).mockClear();
    const [prints] = catalogue.products;
    const products = [
      {
        ...prints,
        sizes: ['10x15', '13x18', '20x25'].map((id) => ({ ...prints.sizes[0], id, label: id })),
        options: ['lustre', 'matte'].map((id) => ({ ...prints.options[0], id, label: id })),
      },
    ];
    render(PrintsOrderPrints, {
      catalogue: { ...catalogue, products },
      route: { view: 'order', step: 'product', photos: own.id, product: 'prints', variant: '20x25,matte', copies: '3' },
      go: vi.fn(),
      say: vi.fn(),
    });
    await waitFor(() => expect(printsApi.quote).toHaveBeenCalled());
    expect(vi.mocked(printsApi.quote).mock.calls[0][0].items).toMatchObject([
      { productId: 'prints', sizeId: '20x25', optionId: 'matte', quantity: 3 },
    ]);
  });

  it('shows no old price once only a partner’s Locked copy is left (FL-2513)', async () => {
    const photo = { type: AssetTypeEnum.Image, width: 6000, height: 4000, visibility: AssetVisibility.Locked };
    const own = assetFactory.build(photo);
    const copy = assetFactory.build({ ...photo, origin: { rootOwnerId: 'partner', rootOwnerName: 'Jamie' } });
    sdkMock.getAssetInfo.mockImplementation(({ id }) => Promise.resolve([own, copy].find((asset) => asset.id === id)!));
    vi.mocked(printsApi.quote).mockResolvedValue({
      lines: [{ title: '10 × 15 cm print', quality: 'good', available: true, unitPrice: 4900, lineTotal: 4900 }],
    } as never);
    const props = { catalogue, go: vi.fn(), say: vi.fn() };
    const step = { view: 'order' as const, step: 'product' as const };
    const view = render(PrintsOrderPrints, { ...props, route: { ...step, photos: `${own.id},${copy.id}` } });
    await waitFor(() => expect(view.container).toHaveTextContent('$49.00'));
    await view.rerender({ ...props, route: { ...step, photos: copy.id } });
    await waitFor(() => expect(view.container).not.toHaveTextContent('$49.00'));
  });
});
