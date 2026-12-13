import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import WildlifeRow from './WildlifeRow.svelte';

/** FL-1002 (prototype `TidySpecies.jsx` `WildlifeRow`): the Info panel's Wildlife row and its "Not right?" list. */
describe('WildlifeRow', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
  });

  beforeEach(() => {
    vi.resetAllMocks();
    sdkMock.getAssetWildlife.mockResolvedValue({ name: 'Elk', group: 'Mammals', source: 'auto', canEdit: true });
    sdkMock.getAssetWildlifeChoices.mockResolvedValue([
      { name: 'Elk', group: 'Mammals' },
      { name: 'Moose', group: 'Mammals' },
      { name: 'Mule deer', group: 'Mammals' },
    ]);
    sdkMock.getWildlifeNames.mockResolvedValue([
      { name: 'Great blue heron', group: 'Birds' },
      { name: 'Elk', group: 'Mammals' },
      { name: 'Moose', group: 'Mammals' },
    ]);
  });

  it('shows the name as a link to every photo with that animal', async () => {
    render(WildlifeRow, { assetId: 'asset-1' });

    const link = await screen.findByRole('link', { name: 'Elk' });
    expect(link).toHaveAttribute('href', '/wildlife?name=Elk');
    expect(sdkMock.getAssetWildlife).toHaveBeenCalledWith({ id: 'asset-1' });
  });

  it('opens "Not right?" with the cursor in its search field and the closest names first', async () => {
    render(WildlifeRow, { assetId: 'asset-1' });

    await fireEvent.click(await screen.findByRole('button', { name: 'Not right?' }));

    const field = screen.getByRole('searchbox', { name: 'Find a bird or animal' });
    await waitFor(() => expect(field).toHaveFocus());
    expect(await screen.findByRole('button', { name: /^Moose/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Mule deer/ })).toBeInTheDocument();
    // the name the photo already has is not offered again
    expect(screen.queryByRole('button', { name: /^Elk/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'It isn’t wildlife: remove the name' })).toBeInTheDocument();
  });

  it('saves the chosen name and then says "You named this" with Undo', async () => {
    sdkMock.updateAssetWildlife.mockResolvedValue({ name: 'Moose', group: 'Mammals', source: 'user', canEdit: true });
    sdkMock.resetAssetWildlife.mockResolvedValue({ name: 'Elk', group: 'Mammals', source: 'auto', canEdit: true });
    render(WildlifeRow, { assetId: 'asset-1' });

    await fireEvent.click(await screen.findByRole('button', { name: 'Not right?' }));
    await fireEvent.click(await screen.findByRole('button', { name: /^Moose/ }));

    expect(sdkMock.updateAssetWildlife).toHaveBeenCalledWith({
      id: 'asset-1',
      wildlifeAssetUpdateDto: { name: 'Moose' },
    });
    expect(await screen.findByText('You named this')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Moose' })).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(sdkMock.resetAssetWildlife).toHaveBeenCalledWith({ id: 'asset-1' });
    expect(await screen.findByRole('link', { name: 'Elk' })).toBeInTheDocument();
  });

  it('finds any name from the whole list once something is typed', async () => {
    render(WildlifeRow, { assetId: 'asset-1' });

    await fireEvent.click(await screen.findByRole('button', { name: 'Not right?' }));
    await screen.findByRole('button', { name: /^Moose/ });
    await fireEvent.input(screen.getByRole('searchbox', { name: 'Find a bird or animal' }), {
      target: { value: 'heron' },
    });

    expect(await screen.findByRole('button', { name: /^Great blue heron/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Moose/ })).not.toBeInTheDocument();
  });

  it('removes the name when it isn’t wildlife', async () => {
    sdkMock.updateAssetWildlife.mockResolvedValue({ name: null, group: null, source: 'none', canEdit: true });
    render(WildlifeRow, { assetId: 'asset-1' });

    await fireEvent.click(await screen.findByRole('button', { name: 'Not right?' }));
    await fireEvent.click(screen.getByRole('button', { name: 'It isn’t wildlife: remove the name' }));

    expect(sdkMock.updateAssetWildlife).toHaveBeenCalledWith({ id: 'asset-1', wildlifeAssetUpdateDto: { name: null } });
    expect(await screen.findByText('You removed it')).toBeInTheDocument();
  });

  it('offers no correction to someone who doesn’t own the photo', async () => {
    sdkMock.getAssetWildlife.mockResolvedValue({ name: 'Elk', group: 'Mammals', source: 'auto', canEdit: false });
    render(WildlifeRow, { assetId: 'asset-1' });

    await screen.findByRole('link', { name: 'Elk' });
    expect(screen.queryByRole('button', { name: 'Not right?' })).not.toBeInTheDocument();
  });

  it('says the owner named or removed it, not "You", to someone who doesn’t own the photo', async () => {
    sdkMock.getAssetWildlife.mockResolvedValue({ name: 'Moose', group: 'Mammals', source: 'user', canEdit: false });
    render(WildlifeRow, { assetId: 'asset-1' });

    expect(await screen.findByText('Named by the owner')).toBeInTheDocument();
    expect(screen.queryByText('You named this')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
  });

  it('puts the cursor back on "Not right?" when Escape closes the list from any control', async () => {
    render(WildlifeRow, { assetId: 'asset-1' });

    const trigger = await screen.findByRole('button', { name: 'Not right?' });
    await fireEvent.click(trigger);
    const choice = await screen.findByRole('button', { name: /^Moose/ });
    choice.focus();
    await fireEvent.keyDown(choice, { key: 'Escape' });

    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('refreshes the current photo when a save from an earlier visit completes after returning', async () => {
    let resolveSave!: (value: { name: string; group: string; source: 'user'; canEdit: boolean }) => void;
    sdkMock.updateAssetWildlife.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );

    const view = render(WildlifeRow, { assetId: 'asset-1' });
    await fireEvent.click(await screen.findByRole('button', { name: 'Not right?' }));
    await fireEvent.click(await screen.findByRole('button', { name: /^Moose/ }));

    // Move away to another photo and return before the PUT commits; the revisit GET returns Elk first.
    await view.rerender({ assetId: 'asset-2' });
    await view.rerender({ assetId: 'asset-1' });
    expect(await screen.findByRole('link', { name: 'Elk' })).toBeInTheDocument();

    // Now the server has Moose stored and the earlier PUT resolves.
    sdkMock.getAssetWildlife.mockResolvedValue({ name: 'Moose', group: 'Mammals', source: 'user', canEdit: true });
    resolveSave({ name: 'Moose', group: 'Mammals', source: 'user', canEdit: true });

    expect(await screen.findByRole('link', { name: 'Moose' })).toBeInTheDocument();
    expect(await screen.findByText('You named this')).toBeInTheDocument();
  });

  it('draws no row when the photo has no name (or naming is off)', async () => {
    sdkMock.getAssetWildlife.mockResolvedValue({ name: null, group: null, source: null, canEdit: true });
    render(WildlifeRow, { assetId: 'asset-1' });

    await waitFor(() => expect(sdkMock.getAssetWildlife).toHaveBeenCalled());
    expect(screen.queryByTestId('frameleaf-info-wildlife')).not.toBeInTheDocument();
  });
});
