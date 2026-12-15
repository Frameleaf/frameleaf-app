import { AssetVisibility } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { openFileUploadDialog } from '$lib/utils/file-uploader';
import { assetFactory } from '@test-data/factories/asset-factory';
import StackPhotoPicker from './StackPhotoPicker.svelte';

vi.mock('$lib/utils/file-uploader', () => ({ openFileUploadDialog: vi.fn() }));

const asset = assetFactory.build({
  fileCreatedAt: '2026-05-04T12:00:00.000Z',
  visibility: AssetVisibility.Timeline,
});
const near = assetFactory.build({
  ownerId: asset.ownerId,
  originalFileName: 'near.jpg',
  visibility: AssetVisibility.Timeline,
});
const named = assetFactory.build({
  ownerId: asset.ownerId,
  originalFileName: 'named.jpg',
  visibility: AssetVisibility.Timeline,
});
const partners = assetFactory.build({ ownerId: 'partner', originalFileName: 'partner.jpg' });
const found = (...items: unknown[]) => ({ assets: { items, nextPage: null } }) as never;

describe('StackPhotoPicker (FL-2126)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    sdkMock.searchAssets.mockResolvedValue(found(asset, near, partners));
    sdkMock.searchSmart.mockResolvedValue(found(named));
  });

  it('offers the library from around the time the photo was taken, and gives back what was chosen', async () => {
    sdkMock.getAssetInfo.mockImplementation(({ id }) =>
      Promise.resolve((id === named.id ? { id, stack: { id: 'stack' } } : { id }) as never),
    );
    sdkMock.getStack.mockResolvedValue({ assets: [{ id: named.id }, { id: 'its-partner' }] } as never);
    const onClose = vi.fn();
    render(StackPhotoPicker, { asset, onClose });

    await fireEvent.click(await screen.findByRole('button', { name: 'near.jpg' }));
    expect(sdkMock.searchAssets).toHaveBeenCalledWith({
      metadataSearchDto: expect.objectContaining({
        takenBefore: '2026-05-04T12:10:00.000Z',
        visibility: 'timeline',
        withStacked: false,
      }),
    });
    // neither the photo itself nor another person's can join the stack
    expect(screen.queryByRole('button', { name: asset.originalFileName })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'partner.jpg' })).not.toBeInTheDocument();

    await fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'beach' } });
    await fireEvent.click(await screen.findByRole('button', { name: 'named.jpg' }));
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_stack_pick_add' }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    // an item of another stack brings that stack along, so none is left with one item
    await expect(onClose.mock.calls[0][0]).resolves.toEqual([near.id, named.id, 'its-partner']);
    expect(openFileUploadDialog).not.toHaveBeenCalled();
  });

  it('never mixes Locked and other photos, which would lock them all', async () => {
    const lockedItem = assetFactory.build({
      ownerId: asset.ownerId,
      originalFileName: 'locked.jpg',
      visibility: AssetVisibility.Locked,
    });
    sdkMock.searchAssets.mockResolvedValue(found(near, lockedItem));
    const { unmount } = render(StackPhotoPicker, { asset, onClose: vi.fn() });
    expect(await screen.findByRole('button', { name: 'near.jpg' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'locked.jpg' })).not.toBeInTheDocument();
    unmount();

    render(StackPhotoPicker, { asset: { ...asset, visibility: AssetVisibility.Locked }, onClose: vi.fn() });
    expect(await screen.findByRole('button', { name: 'locked.jpg' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'near.jpg' })).not.toBeInTheDocument();
    expect(sdkMock.searchAssets).toHaveBeenLastCalledWith({
      metadataSearchDto: expect.objectContaining({ visibility: 'locked' }),
    });
  });

  it('keeps what is listed when more cannot be loaded', async () => {
    sdkMock.searchAssets.mockResolvedValueOnce({ assets: { items: [near], nextPage: '2' } } as never);
    render(StackPhotoPicker, { asset, onClose: vi.fn() });
    await screen.findByRole('button', { name: 'near.jpg' });
    sdkMock.searchAssets.mockRejectedValueOnce(new Error('offline'));
    await fireEvent.click(screen.getByRole('button', { name: 'load_more' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'near.jpg' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'load_more' })).toBeEnabled();
  });

  it('uploads instead when asked, and hands over the upload', async () => {
    vi.mocked(openFileUploadDialog).mockResolvedValue(['uploaded']);
    const onClose = vi.fn();
    render(StackPhotoPicker, { asset, onClose });
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_stack_pick_upload' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    await expect(onClose.mock.calls[0][0]).resolves.toEqual(['uploaded']);
  });
});
