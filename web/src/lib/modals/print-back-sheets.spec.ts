import { screen } from '@testing-library/svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { renderWithTooltips } from '$tests/helpers';
import { assetFactory } from '@test-data/factories/asset-factory';
import AddPrintBackSheet from './AddPrintBackSheet.svelte';

it('draws its buttons as Frameleaf buttons (FL-2512)', async () => {
  sdkMock.searchAssets.mockResolvedValue({ assets: { items: [], nextPage: null } } as never);
  renderWithTooltips(AddPrintBackSheet, { asset: assetFactory.build(), onClose: vi.fn() } as never);
  expect(await screen.findByRole('button', { name: 'cancel' })).toHaveClass('fl-control');
  expect(screen.getByRole('button', { name: 'frameleaf_print_back_add_action' })).toHaveClass('fl-control', 'primary');
});
