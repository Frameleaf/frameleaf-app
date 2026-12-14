import { MediaHealthRepairMethod, previewRepair, repair } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import LibraryCareRepairDialog from '$lib/components/frameleaf/LibraryCareRepairDialog.svelte';
import en from '../../../../../i18n/en.json';

vi.mock('@frameleaf/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@frameleaf/sdk')>()),
  isHttpError: (error: unknown) => error instanceof Error && 'data' in error,
  previewRepair: vi.fn(),
  repair: vi.fn(),
}));

const row = { findingId: 'health-1', assetId: 'asset-1', name: 'IMG_0001.JPG' };
const preview = {
  findingId: 'health-1',
  method: MediaHealthRepairMethod.Lossless,
  width: 640,
  height: 480,
  sizeInBytes: 2048,
  checksum: 'a'.repeat(40),
  preview: 'data:image/jpeg;base64,AAAA',
  metadataKept: true,
};

beforeAll(() => {
  addMessages('dev', en);
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };
});
beforeEach(() => vi.clearAllMocks());

describe('LibraryCareRepairDialog', () => {
  it('shows the damaged original beside the repair and replaces it only on approval', async () => {
    vi.mocked(previewRepair).mockResolvedValue(preview);
    vi.mocked(repair).mockResolvedValue({ findingId: 'health-1', assetId: 'asset-1', method: preview.method });
    const onRepaired = vi.fn();
    render(LibraryCareRepairDialog, { open: true, ...row, onRepaired });

    expect(screen.getByRole('img', { name: 'Damaged original' })).toBeInTheDocument();
    expect(await screen.findByRole('img', { name: 'Repaired' })).toHaveAttribute('src', preview.preview);
    expect(screen.getByText(/The picture itself is intact/)).toBeInTheDocument();
    expect(repair).not.toHaveBeenCalled();

    await fireEvent.click(screen.getByRole('button', { name: 'Replace with repaired photo' }));
    expect(repair).toHaveBeenCalledWith({
      mediaHealthRepairDto: { findingId: 'health-1', checksum: preview.checksum },
    });
    await waitFor(() => expect(onRepaired).toHaveBeenCalled());
  });

  it('says when only the embedded preview was saved and the details were lost', async () => {
    vi.mocked(previewRepair).mockResolvedValue({
      ...preview,
      method: MediaHealthRepairMethod.Preview,
      width: 160,
      height: 120,
      metadataKept: false,
    });
    render(LibraryCareRepairDialog, { open: true, ...row, onRepaired: vi.fn() });

    expect(
      await screen.findByText(/Only the small preview stored inside the file could be saved \(160 × 120\)/),
    ).toBeInTheDocument();
    expect(screen.getByText(/couldn’t be read from the damaged file/)).toBeInTheDocument();
  });

  it('from the photo viewer, asks the server to check the photo and repairs the finding it records', async () => {
    vi.mocked(previewRepair).mockResolvedValue({ ...preview, findingId: 'health-9' });
    vi.mocked(repair).mockResolvedValue({ findingId: 'health-9', assetId: 'asset-1', method: preview.method });
    const onClose = vi.fn();
    render(LibraryCareRepairDialog, { assetId: 'asset-1', name: 'IMG_0001.JPG', onRepaired: vi.fn(), onClose });

    await screen.findByRole('img', { name: 'Repaired' });
    expect(previewRepair).toHaveBeenCalledWith({ mediaHealthRepairPreviewDto: { assetId: 'asset-1' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Replace with repaired photo' }));
    expect(repair).toHaveBeenCalledWith({
      mediaHealthRepairDto: { findingId: 'health-9', checksum: preview.checksum },
    });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  describe('opened from the viewer on a photo nobody called damaged (FL-2111)', () => {
    const open = () =>
      render(LibraryCareRepairDialog, { assetId: 'asset-1', name: 'IMG_0001.JPG', onRepaired: vi.fn() });
    const noDamageClaimed = () => {
      expect(screen.queryByText('Damaged original')).toBeNull();
      expect(screen.queryByText('Nothing could be recovered')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Replace with repaired photo' })).toBeNull();
    };

    it('says a healthy photo is fine', async () => {
      const refusal = { code: 'nothing_to_repair', message: 'This photo isn’t damaged, so there is nothing to repair' };
      vi.mocked(previewRepair).mockRejectedValue(Object.assign(new Error('400'), { data: refusal }));
      open();
      noDamageClaimed();
      expect(await screen.findByText('This photo is fine. Nothing to repair.')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).toBeNull();
      noDamageClaimed();
    });

    it('says that the check failed, not that the photo is damaged', async () => {
      vi.mocked(previewRepair).mockRejectedValue(new Error('offline'));
      open();
      expect(await screen.findByRole('alert')).toHaveTextContent("Frameleaf couldn't check this photo");
      noDamageClaimed();
    });
  });

  it('says when nothing could be recovered and offers no replacement', async () => {
    vi.mocked(previewRepair).mockRejectedValue(new Error('no'));
    render(LibraryCareRepairDialog, { open: true, ...row, onRepaired: vi.fn() });

    expect(await screen.findByRole('alert')).toHaveTextContent('This photo could not be repaired.');
    expect(screen.getByRole('button', { name: 'Replace with repaired photo' })).toBeDisabled();
  });
});
