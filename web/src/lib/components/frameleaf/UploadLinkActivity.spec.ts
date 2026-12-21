import { AssetTypeEnum, SharedLinkType, type SharedLinkResponseDto } from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { fireEvent, render, screen } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sharedLinkFactory } from '$lib/../test-data/factories/shared-link-factory';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { confirmFrameleaf } from '$lib/frameleaf/confirm';
import en from '../../../../../i18n/en.json';
import UploadLinkActivity from './UploadLinkActivity.svelte';

vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf: vi.fn() }));
vi.mock('$lib/services/shared-link.service', () => ({ asUrl: () => 'https://frameleaf.local/s/grandpa' }));

const copy = en.frameleaf_upload_link;
const DAY = 24 * 60 * 60 * 1000;

const link = () =>
  sharedLinkFactory.build({
    type: SharedLinkType.Album,
    assets: [],
    uploadOnly: true,
    askUploaderName: true,
    uploadLimit: 200,
    uploadCount: 47,
    expiresAt: new Date(Date.now() + 7 * DAY).toISOString(),
  });

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

beforeEach(() => {
  vi.clearAllMocks();
  addMessages('dev', en);
  sdkMock.getAssetThumbnailPath?.mockImplementation((id: string) => `/assets/${id}/thumbnail`);
});

describe('UploadLinkActivity (FL-887)', () => {
  it('shows the link’s status and who added what, a visit at a time', async () => {
    sdkMock.getSharedLinkUploads.mockResolvedValue([
      { assetId: 'a1', uploaderName: 'Ruth', createdAt: minutesAgo(1), type: AssetTypeEnum.Image },
      { assetId: 'a2', uploaderName: 'Ruth', createdAt: minutesAgo(2), type: AssetTypeEnum.Video },
      { assetId: 'a3', uploaderName: null, createdAt: minutesAgo(90), type: AssetTypeEnum.Image },
    ]);
    render(UploadLinkActivity, { props: { open: true, link: link() } });

    expect(screen.getByText(copy.status_working)).toBeVisible();
    expect(screen.getByText(copy.asks_name)).toBeVisible();
    expect(screen.getByText('47 of 200 items')).toBeVisible();
    expect(await screen.findByText('Ruth')).toBeVisible();
    expect(screen.getByText(/1 photo and 1 video/)).toBeVisible();
    expect(screen.getByText(copy.no_name)).toBeVisible();
    expect(screen.getAllByRole('button', { name: copy.remove })).toHaveLength(2);
  });

  it('says when nothing has been added yet', async () => {
    sdkMock.getSharedLinkUploads.mockResolvedValue([]);
    render(UploadLinkActivity, { props: { open: true, link: link() } });
    expect(await screen.findByText(copy.log_empty)).toBeVisible();
  });

  it('moves what one visitor added to the Trash once confirmed', async () => {
    sdkMock.getSharedLinkUploads.mockResolvedValue([
      { assetId: 'a1', uploaderName: 'Ruth', createdAt: minutesAgo(1), type: AssetTypeEnum.Image },
      { assetId: 'a2', uploaderName: 'Ruth', createdAt: minutesAgo(2), type: AssetTypeEnum.Image },
      { assetId: 'a3', uploaderName: 'Dev', createdAt: minutesAgo(3), type: AssetTypeEnum.Image },
    ]);
    sdkMock.deleteAssets.mockResolvedValue(undefined as never);
    render(UploadLinkActivity, { props: { open: true, link: link() } });
    const [ruth] = await screen.findAllByRole('button', { name: copy.remove });

    vi.mocked(confirmFrameleaf).mockResolvedValueOnce(false);
    await fireEvent.click(ruth);
    expect(sdkMock.deleteAssets).not.toHaveBeenCalled();

    vi.mocked(confirmFrameleaf).mockResolvedValueOnce(true);
    await fireEvent.click(ruth);
    await vi.waitFor(() =>
      expect(sdkMock.deleteAssets).toHaveBeenCalledWith({ assetBulkDeleteDto: { ids: ['a1', 'a2'] } }),
    );
    expect(confirmFrameleaf).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: copy.remove_title.replace('{name}', 'Ruth') }),
    );
  });

  it('stops the link by ending it now', async () => {
    sdkMock.getSharedLinkUploads.mockResolvedValue([]);
    const current = link();
    sdkMock.updateSharedLink.mockResolvedValue({ ...current, expiresAt: new Date().toISOString() });
    render(UploadLinkActivity, { props: { open: true, link: current } });

    await fireEvent.click(screen.getByRole('button', { name: copy.stop }));
    expect(sdkMock.updateSharedLink).toHaveBeenCalledWith({
      id: current.id,
      sharedLinkEditDto: { expiresAt: expect.any(String) },
    });
    expect(await screen.findByText(copy.status_ended)).toBeVisible();
  });

  it('says the link is stopped inside the open dialog, where a toast would be hidden behind it', async () => {
    const toast = vi.spyOn(toastManager, 'primary');
    sdkMock.getSharedLinkUploads.mockResolvedValue([]);
    const current = { ...link(), album: { albumName: 'Grandpa’s 80th' } as SharedLinkResponseDto['album'] };
    sdkMock.updateSharedLink.mockResolvedValue({ ...current, expiresAt: new Date().toISOString() });
    render(UploadLinkActivity, { props: { open: true, link: current } });

    await fireEvent.click(screen.getByRole('button', { name: copy.stop }));
    const stopped = copy.stopped.replace('{album}', 'Grandpa’s 80th');
    expect(await screen.findByRole('status')).toHaveTextContent(stopped);
    expect(toast).not.toHaveBeenCalled();
  });
});
