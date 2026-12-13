import type { UploadSkipItemDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import UploadSkips from '$lib/components/frameleaf/settings/utilities/UploadSkips.svelte';
import { handleError } from '$lib/utils/handle-error';
import en from '../../../../../../../i18n/en.json';

vi.mock('$lib/utils/handle-error', () => ({ handleError: vi.fn() }));
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const item = (overrides: Partial<UploadSkipItemDto> = {}): UploadSkipItemDto => ({
  checksum: 'a'.repeat(64),
  deletedAt: hoursAgo(52),
  wasLocked: false,
  originalFileName: 'IMG_4094.HEIC',
  ...overrides,
});
const rows = () => within(screen.getByRole('list')).getAllByRole('listitem');

describe('Phones › Deleted photos that won’t upload again (FL-1625)', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => vi.clearAllMocks());

  it('counts the list and offers Bring back inside the day, Allow again after it', async () => {
    sdkMock.getUploadSkips.mockResolvedValue({
      enabled: true,
      total: 3,
      items: [
        item({
          checksum: '1'.repeat(64),
          deletedAt: hoursAgo(6),
          originalFileName: 'IMG_4120.HEIC',
          assetId: 'trashed',
        }),
        item(),
        item({ checksum: '3'.repeat(64), deletedAt: hoursAgo(900), originalFileName: undefined }),
      ],
    });
    render(UploadSkips);

    expect(await screen.findByRole('heading', { name: '3 skipped' })).toBeInTheDocument();
    expect(screen.getByText('Nothing is deleted from your phone')).toBeInTheDocument();
    const [recent, older, unnamed] = rows();
    expect(within(recent).getByText('IMG_4120.HEIC')).toBeInTheDocument();
    expect(within(recent).getByText(/can be brought back for 18 more hours/)).toBeInTheDocument();
    expect(within(recent).getByRole('button', { name: 'Bring back IMG_4120.HEIC' })).toBeInTheDocument();
    // a thumbnail only while the item is still in the Trash
    expect(recent.querySelector('img')).not.toBeNull();
    expect(older.querySelector('img')).toBeNull();
    expect(within(older).getByText(/won’t upload again/)).toBeInTheDocument();
    expect(within(older).getByRole('button', { name: 'Allow IMG_4094.HEIC to upload again' })).toBeInTheDocument();
    // a deletion recorded before names were kept
    expect(within(unnamed).getByText('A deleted photo or video')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });

  it('allows an item again and takes it off the list', async () => {
    sdkMock.getUploadSkips.mockResolvedValue({ enabled: true, total: 1, items: [item()] });
    sdkMock.allowUploadSkips.mockResolvedValue({ allowed: 1 });
    render(UploadSkips);

    await fireEvent.click(await screen.findByRole('button', { name: 'Allow IMG_4094.HEIC to upload again' }));

    expect(sdkMock.allowUploadSkips).toHaveBeenCalledWith({ uploadSkipAllowDto: { checksums: ['a'.repeat(64)] } });
    expect(await screen.findByText('IMG_4094.HEIC will upload next time the phone backs up.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Nothing is skipped' })).toBeInTheDocument();
  });

  it('brings an item back from the Trash inside the day', async () => {
    sdkMock.getUploadSkips.mockResolvedValue({
      enabled: true,
      total: 1,
      items: [item({ deletedAt: hoursAgo(2), originalFileName: 'IMG_4120.HEIC', assetId: 'trashed' })],
    });
    sdkMock.restoreAssets.mockResolvedValue({ count: 1 } as never);
    render(UploadSkips);

    await fireEvent.click(await screen.findByRole('button', { name: 'Bring back IMG_4120.HEIC' }));

    expect(sdkMock.restoreAssets).toHaveBeenCalledWith({ bulkIdsDto: { ids: ['trashed'] } });
    expect(sdkMock.allowUploadSkips).not.toHaveBeenCalled();
    expect(await screen.findByText('IMG_4120.HEIC is back in your library.')).toBeInTheDocument();
  });

  it('still brings back an item that has been in the Trash for longer than a day', async () => {
    sdkMock.getUploadSkips.mockResolvedValue({ enabled: true, total: 1, items: [item({ assetId: 'trashed' })] });
    sdkMock.restoreAssets.mockResolvedValue({ count: 1 } as never);
    render(UploadSkips);

    expect(await screen.findByText(/won’t upload again/)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Bring back IMG_4094.HEIC' }));

    expect(sdkMock.restoreAssets).toHaveBeenCalledWith({ bulkIdsDto: { ids: ['trashed'] } });
    expect(sdkMock.allowUploadSkips).not.toHaveBeenCalled();
  });

  it('says so and reads the list again when nothing was changed', async () => {
    sdkMock.getUploadSkips.mockResolvedValue({ enabled: true, total: 1, items: [item()] });
    sdkMock.allowUploadSkips.mockResolvedValue({ allowed: 0 });
    render(UploadSkips);

    await fireEvent.click(await screen.findByRole('button', { name: 'Allow IMG_4094.HEIC to upload again' }));

    await waitFor(() => expect(sdkMock.getUploadSkips).toHaveBeenCalledTimes(2));
    expect(handleError).toHaveBeenCalled();
    expect(screen.queryByText('IMG_4094.HEIC will upload next time the phone backs up.')).toBeNull();
    expect(rows()).toHaveLength(1);
  });

  it('reads the next page once every row on this one is dealt with', async () => {
    sdkMock.getUploadSkips.mockResolvedValueOnce({ enabled: true, total: 2, items: [item()] }).mockResolvedValueOnce({
      enabled: true,
      total: 1,
      items: [item({ checksum: 'b'.repeat(64), originalFileName: 'IMG_3410.HEIC' })],
    });
    sdkMock.allowUploadSkips.mockResolvedValue({ allowed: 1 });
    render(UploadSkips);

    await fireEvent.click(await screen.findByRole('button', { name: 'Allow IMG_4094.HEIC to upload again' }));

    expect(await screen.findByText('IMG_3410.HEIC')).toBeInTheDocument();
  });

  it('pages through a long list', async () => {
    sdkMock.getUploadSkips.mockResolvedValueOnce({ enabled: true, total: 2, items: [item()] }).mockResolvedValueOnce({
      enabled: true,
      total: 2,
      items: [item({ checksum: 'b'.repeat(64), originalFileName: 'IMG_3410.HEIC' })],
    });
    render(UploadSkips);

    await fireEvent.click(await screen.findByRole('button', { name: 'Show more' }));

    expect(sdkMock.getUploadSkips).toHaveBeenLastCalledWith({ limit: 50, offset: 1, includeTrashed: true });
    expect(await screen.findByText('IMG_3410.HEIC')).toBeInTheDocument();
    expect(rows()).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });

  it('says when nothing is skipped', async () => {
    sdkMock.getUploadSkips.mockResolvedValue({ enabled: true, total: 0, items: [] });
    render(UploadSkips);

    expect(await screen.findByRole('heading', { name: 'Nothing is skipped' })).toBeInTheDocument();
    expect(
      screen.getByText('When you delete a photo that is still on one of your phones, it appears here.'),
    ).toBeInTheDocument();
  });

  it('says when the setting is off', async () => {
    sdkMock.getUploadSkips.mockResolvedValue({ enabled: false, total: 0, items: [] });
    render(UploadSkips);

    expect(await screen.findByText('This is off')).toBeInTheDocument();
    expect(screen.queryByText('Nothing is deleted from your phone')).toBeNull();
  });

  it('offers a retry when the list cannot load', async () => {
    sdkMock.getUploadSkips.mockRejectedValueOnce(new Error('offline'));
    render(UploadSkips);

    expect(await screen.findByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});
