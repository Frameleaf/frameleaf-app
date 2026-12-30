import { describe, expect, it, vi } from 'vitest';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { SamePhotoController } from 'src/controllers/same-photo.controller.js';

describe('SamePhotoController (FL-2467)', () => {
  const auth = { user: { id: 'member-1', isAdmin: false } } as AuthDto;
  const service = {
    getSummary: vi.fn().mockResolvedValue({
      strong: 1,
      together: 1,
      likely: 0,
      possible: 0,
      total: 1,
      answered: 0,
      previewAssetIds: [],
      otherPeople: null,
    }),
    listPairs: vi.fn().mockResolvedValue({ items: [], total: 0 }),
    listAnswered: vi.fn().mockResolvedValue({ batches: [], items: [], total: 0 }),
    confirm: vi.fn().mockResolvedValue({ id: 'd1', decision: 'confirmed' }),
    reject: vi.fn().mockResolvedValue({ id: 'd2', decision: 'rejected' }),
    confirmStrong: vi.fn().mockResolvedValue({ confirmed: 2, skipped: 0, batchId: 'b1' }),
    undoDecision: vi.fn().mockResolvedValue({ undone: true, decision: 'confirmed' }),
    undoBatch: vi.fn().mockResolvedValue({ undone: 2, skipped: 0 }),
  };
  const controller = new SamePhotoController({} as never, service as never);

  it('delegates all Same Photo? endpoints for any signed-in user', async () => {
    await expect(controller.getSamePhotoSummary(auth)).resolves.toMatchObject({ strong: 1 });
    await expect(controller.getSamePhotoPairs(auth, { group: 'strong' })).resolves.toEqual({ items: [], total: 0 });
    await expect(controller.getSamePhotoAnswered(auth, {})).resolves.toEqual({ batches: [], items: [], total: 0 });
    await expect(controller.confirmSamePhoto(auth, { assetId: 'a1', foundFileId: 'f1' })).resolves.toMatchObject({
      decision: 'confirmed',
    });
    await expect(controller.rejectSamePhoto(auth, { assetId: 'a1', foundFileId: 'f1' })).resolves.toMatchObject({
      decision: 'rejected',
    });
    await expect(controller.confirmAllStrongSamePhotos(auth)).resolves.toMatchObject({ confirmed: 2 });
    await expect(controller.undoSamePhotoDecision(auth, { id: 'd1' })).resolves.toEqual({
      undone: true,
      decision: 'confirmed',
    });
    await expect(controller.undoSamePhotoBatch(auth, { id: 'b1' })).resolves.toEqual({ undone: 2, skipped: 0 });
  });
});
