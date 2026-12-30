import { SamePhotoBlockedReason, SamePhotoDecisionKind, SamePhotoGroup } from '@frameleaf/sdk';
import { render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { addMessages } from 'svelte-i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import en from '../../../../../../../i18n/en.json';
import SamePhoto from './SamePhoto.svelte';

vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: { user: { id: 'admin-1', isAdmin: true, name: 'Taylor' } },
}));

describe('SamePhoto (FL-2467)', () => {
  beforeEach(() => {
    addMessages('dev', en);
    vi.clearAllMocks();
    sdkMock.getSamePhotoSummary.mockResolvedValue({
      strong: 2,
      together: 1,
      likely: 1,
      possible: 0,
      total: 3,
      answered: 0,
      previewAssetIds: ['a1'],
      otherPeople: { peopleCount: 1, pairCount: 37 },
    });
    sdkMock.getSamePhotoPairs.mockImplementation(async ({ group }) => {
      if (group === SamePhotoGroup.Strong) {
        return {
          total: 2,
          items: [
            {
              assetId: 'a1',
              fileName: 'IMG_4821.HEIC',
              hasPreview: true,
              group: SamePhotoGroup.Strong,
              together: true,
              keeps: { albumCount: 2, personCount: 4, isEdited: false, isFavorite: false },
              facts: {
                takenAt: '2023-07-12T18:42:00.000Z',
                camera: 'iPhone 14 Pro',
                width: 4032,
                height: 3024,
                sizeInBytes: 3_400_000,
              },
              files: [
                {
                  foundFileId: '01950000-0000-7000-8000-000000000001',
                  fileName: 'IMG_4821+1.HEIC',
                  displayPath: 'Library › 2023 › 07',
                  added: false,
                  addedAssetId: null,
                  addedAt: null,
                  blockedReason: null,
                  blockedAlbumName: null,
                  group: SamePhotoGroup.Strong,
                  same: { time: true, camera: true, pixels: true, name: true },
                  facts: {
                    takenAt: '2023-07-12T18:42:00.000Z',
                    camera: 'iPhone 14 Pro',
                    width: 4032,
                    height: 3024,
                    sizeInBytes: 3_300_000,
                  },
                },
              ],
            },
            {
              assetId: 'a2',
              fileName: 'Trail morning.JPG',
              hasPreview: true,
              group: SamePhotoGroup.Strong,
              together: false,
              keeps: { albumCount: 1, personCount: 0, isEdited: false, isFavorite: false },
              facts: {
                takenAt: '2018-08-03T10:31:00.000Z',
                camera: 'NIKON D750',
                width: 6016,
                height: 4016,
                sizeInBytes: 9_400_000,
              },
              files: [
                {
                  foundFileId: '01950000-0000-7000-8000-000000000002',
                  fileName: 'IMG_7731.JPG',
                  displayPath: 'Library › 2018 › 08',
                  added: true,
                  addedAssetId: 'added-1',
                  addedAt: '2026-12-26T00:00:00.000Z',
                  blockedReason: SamePhotoBlockedReason.InAlbum,
                  blockedAlbumName: 'Best of 2018',
                  group: SamePhotoGroup.Strong,
                  same: { time: true, camera: true, pixels: true, name: true },
                  facts: {
                    takenAt: '2018-08-03T10:31:00.000Z',
                    camera: 'NIKON D750',
                    width: 6016,
                    height: 4016,
                    sizeInBytes: 9_400_000,
                  },
                },
              ],
            },
          ],
        };
      }
      return { total: 0, items: [] };
    });
    sdkMock.getSamePhotoAnswered.mockResolvedValue({ batches: [], items: [], total: 0 });
    sdkMock.confirmSamePhoto.mockResolvedValue({
      id: '01950000-0000-7000-8000-000000000010',
      assetId: 'a1',
      assetFileName: 'IMG_4821.HEIC',
      foundFileId: '01950000-0000-7000-8000-000000000001',
      foundFileName: 'IMG_4821+1.HEIC',
      addedAssetId: null,
      decision: SamePhotoDecisionKind.Confirmed,
      decidedAt: '2026-12-30T14:00:00.000Z',
    });
    sdkMock.rejectSamePhoto.mockResolvedValue({
      id: '01950000-0000-7000-8000-000000000011',
      assetId: 'a1',
      assetFileName: 'IMG_4821.HEIC',
      foundFileId: '01950000-0000-7000-8000-000000000001',
      foundFileName: 'IMG_4821+1.HEIC',
      addedAssetId: null,
      decision: SamePhotoDecisionKind.Rejected,
      decidedAt: '2026-12-30T14:00:00.000Z',
    });
    sdkMock.confirmAllStrongSamePhotos.mockResolvedValue({
      confirmed: 1,
      skipped: 0,
      batchId: '33333333-3333-4333-8333-333333333333',
    });
    sdkMock.undoSamePhotoDecision.mockResolvedValue({
      undone: true,
      decision: SamePhotoDecisionKind.Confirmed,
    });
    sdkMock.undoSamePhotoBatch.mockResolvedValue({ undone: 1, skipped: 0 });
  });

  it('renders pairs, disables confirmation for blocked added photos, and shows anonymized other-people count', async () => {
    render(SamePhoto);

    await waitFor(() => {
      expect(screen.getByText('IMG_4821.HEIC')).toBeInTheDocument();
    });

    expect(screen.getByText(/Best of 2018/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Same photo: Trail morning.JPG' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Same photo: IMG_4821.HEIC' })).not.toBeDisabled();

    // Admin sees only anonymized count of other people (no names/pictures/file names)
    expect(screen.getByText('1 other person')).toBeInTheDocument();
    expect(screen.getByText('37 waiting')).toBeInTheDocument();
  });

  it('confirms a pair and allows undoing it from the live notice', async () => {
    const user = userEvent.setup();
    render(SamePhoto);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Same photo: IMG_4821.HEIC' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: 'Same photo: IMG_4821.HEIC' }));
    expect(sdkMock.confirmSamePhoto).toHaveBeenCalledWith({
      samePhotoAnswerDto: { assetId: 'a1', foundFileId: '01950000-0000-7000-8000-000000000001' },
    });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    });
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(sdkMock.undoSamePhotoDecision).toHaveBeenCalledWith({ id: '01950000-0000-7000-8000-000000000010' });
  });
});
