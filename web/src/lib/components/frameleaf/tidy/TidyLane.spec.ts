import { AssetVisibility, type TidyLaneItemDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import en from '../../../../../../i18n/en.json';
import TidyLane from './TidyLane.svelte';

vi.mock('$lib/managers/server-config-manager.svelte', () => ({
  serverConfigManager: { value: { trashDays: 30 } },
}));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { value: { trash: true } },
}));

/** Tidy › one pile (FL-992): nothing selected on arrival; trash and Archive act only on the selection. */
const item = (id: string, name: string): TidyLaneItemDto => ({
  id,
  bytes: 10_000_000,
  reason: 'screenshot',
  originalFileName: name,
  localDateTime: '2026-05-02T09:14:22.000Z',
  durationMs: null,
  stackId: null,
});
const ITEMS = [item('a1', 'IMG_5120.PNG'), item('a2', 'IMG_5188.PNG'), item('a3', 'IMG_5302.PNG')];

describe('Tidy lane (FL-992)', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    vi.clearAllMocks();
    sdkMock.getTidyLane.mockResolvedValue({
      lane: 'screenshots',
      total: 3,
      bytes: 30_000_000,
      available: true,
      items: ITEMS,
      nextPage: null,
    });
    sdkMock.trashTidyAssets.mockResolvedValue({ count: 2 });
    sdkMock.restoreTidyAssets.mockResolvedValue({ count: 2 });
    sdkMock.updateAssets.mockResolvedValue(undefined as never);
    sdkMock.getBaseUrl.mockReturnValue('/api');
  });

  it('starts with nothing selected and moves only the selection to trash, with Undo', async () => {
    render(TidyLane, { lane: 'screenshots' });

    expect(await screen.findByText('3 screenshots')).toBeInTheDocument();
    const tiles = screen.getAllByRole('button', { pressed: false });
    expect(tiles).toHaveLength(3);
    expect(screen.queryAllByRole('button', { pressed: true })).toHaveLength(0);
    expect(screen.getByText('Nothing selected')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Move to trash' })).toBeDisabled();
    expect(
      screen.getByText('Favourites, photos you gave stars and Locked photos are never offered here.'),
    ).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: /IMG_5120\.PNG/ }));
    await fireEvent.click(screen.getByRole('button', { name: /IMG_5302\.PNG/ }));
    expect(screen.getByText('2 selected · 20 MB')).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: 'Move 2 to trash · frees 20 MB' }));

    await waitFor(() =>
      expect(sdkMock.trashTidyAssets).toHaveBeenCalledWith({ tidyAssetIdsDto: { assetIds: ['a1', 'a3'] } }),
    );
    expect(sdkMock.updateAssets).not.toHaveBeenCalled();
    expect(await screen.findByText('2 screenshots moved to trash')).toBeInTheDocument();
    expect(screen.getByText(/Trash keeps them for 30 days\. Nothing is removed from your phone\./)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { pressed: false })).toHaveLength(1);

    await fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() =>
      expect(sdkMock.restoreTidyAssets).toHaveBeenCalledWith({ tidyAssetIdsDto: { assetIds: ['a1', 'a3'] } }),
    );
    expect(await screen.findByText('Put back. Everything is where it was.')).toBeInTheDocument();
  });

  it('Select all then Move to Archive archives the whole selection, and Undo puts it back on the timeline', async () => {
    render(TidyLane, { lane: 'screenshots' });

    await fireEvent.click(await screen.findByRole('button', { name: 'Select all' }));
    expect(screen.getAllByRole('button', { pressed: true })).toHaveLength(3);
    await fireEvent.click(screen.getByRole('button', { name: 'Move to Archive' }));

    await waitFor(() =>
      expect(sdkMock.updateAssets).toHaveBeenCalledWith({
        assetBulkUpdateDto: { ids: ['a1', 'a2', 'a3'], visibility: AssetVisibility.Archive },
      }),
    );
    expect(sdkMock.trashTidyAssets).not.toHaveBeenCalled();
    expect(await screen.findByText('3 screenshots moved to the Archive')).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() =>
      expect(sdkMock.updateAssets).toHaveBeenCalledWith({
        assetBulkUpdateDto: { ids: ['a1', 'a2', 'a3'], visibility: AssetVisibility.Timeline },
      }),
    );
  });

  it('says when the pile is empty', async () => {
    sdkMock.getTidyLane.mockResolvedValue({
      lane: 'memes',
      total: 0,
      bytes: 0,
      available: true,
      items: [],
      nextPage: null,
    });
    render(TidyLane, { lane: 'memes' });

    expect(await screen.findByText('No memes and downloads to tidy')).toBeInTheDocument();
  });
});
