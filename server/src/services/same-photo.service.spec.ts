import { ConflictException, ForbiddenException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { RawSamePhotoCandidateRow } from 'src/repositories/same-photo.repository.js';
import { SamePhotoService } from 'src/services/same-photo.service.js';

const authOf = (id: string, isAdmin = false): AuthDto =>
  ({ user: { id, isAdmin, name: isAdmin ? 'Admin' : 'Member' } }) as AuthDto;

const makeCandidate = (overrides: Partial<RawSamePhotoCandidateRow> = {}): RawSamePhotoCandidateRow => ({
  assetId: '11111111-1111-4111-8111-111111111111',
  assetFileName: 'IMG_4821.HEIC',
  assetTakenAt: new Date('2023-07-12T18:42:00Z'),
  assetMake: 'Apple',
  assetModel: 'iPhone 14 Pro',
  assetWidth: 4032,
  assetHeight: 3024,
  assetSizeInBytes: 3_400_000,
  assetFavorite: false,
  foundFileId: '01950000-0000-7000-8000-000000000001',
  foundPath: '/data/library/u1/2023/07/IMG_4821+1.HEIC',
  foundOutcome: 'needs',
  foundReason: 'asked',
  foundSortedAt: new Date('2026-12-26T00:00:00Z'),
  addedAssetId: null,
  foundTakenAt: new Date('2023-07-12T18:42:00Z'),
  foundMake: 'Apple',
  foundModel: 'iPhone 14 Pro',
  foundWidth: 4032,
  foundHeight: 3024,
  foundSizeInBytes: 3_300_000,
  ...overrides,
});

function createSut() {
  const logger = { setContext: vi.fn(), warn: vi.fn(), log: vi.fn() };
  const samePhotoRepository = {
    findCandidateRows: vi.fn().mockResolvedValue([]),
    findUnaddedFilesNeedingMetadata: vi.fn().mockResolvedValue([]),
    updateFoundFileMetadata: vi.fn().mockResolvedValue(undefined),
    isAssetOwnedBy: vi.fn().mockResolvedValue(true),
    isFoundFileLockedByAsset: vi.fn().mockResolvedValue(false),
    countActiveDecisions: vi.fn().mockResolvedValue(0),
    countOtherPeopleWaiting: vi.fn().mockResolvedValue({ peopleCount: 2, pairCount: 37 }),
    getAssetKeeps: vi.fn().mockResolvedValue(new Map()),
    getAddedAssetBlocks: vi.fn().mockResolvedValue(new Map()),
    listAnswered: vi.fn().mockResolvedValue({ batches: [], items: [], total: 0 }),
    getDecision: vi.fn(),
    getActiveBatchDecisions: vi.fn().mockResolvedValue([]),
    recordRejection: vi.fn(),
    undoRejection: vi.fn().mockResolvedValue(true),
    confirmMatch: vi.fn(),
    undoConfirmation: vi.fn().mockResolvedValue({ ok: true }),
  };
  const foundFileRepository = {
    get: vi.fn(),
  };
  const cryptoRepository = {
    hashFileDigests: vi.fn().mockResolvedValue({
      sha1: Buffer.from('a'),
      sha256: Buffer.from('b'),
      sizeInBytes: 3_300_000,
    }),
  };
  const storageRepository = {
    checkFileExists: vi.fn().mockResolvedValue(true),
    stat: vi.fn().mockResolvedValue({ size: 100, mtime: new Date('2026-12-26T00:00:00Z') }),
  };

  const sut = new SamePhotoService(
    logger as never,
    samePhotoRepository as never,
    foundFileRepository as never,
    cryptoRepository as never,
    storageRepository as never,
  );
  return { sut, samePhotoRepository, foundFileRepository, cryptoRepository, storageRepository };
}

describe('SamePhotoService (FL-2467)', () => {
  it('returns summary with anonymized otherPeople counts for admins and null for non-admins', async () => {
    const { sut, samePhotoRepository } = createSut();
    samePhotoRepository.findCandidateRows.mockResolvedValue([makeCandidate()]);
    samePhotoRepository.getAssetKeeps.mockResolvedValue(
      new Map([
        ['11111111-1111-4111-8111-111111111111', { albumCount: 2, personCount: 4, isEdited: false, hasPreview: true }],
      ]),
    );

    const adminSummary = await sut.getSummary(authOf('admin-1', true));
    expect(adminSummary).toEqual({
      strong: 1,
      together: 1,
      likely: 0,
      possible: 0,
      total: 1,
      answered: 0,
      previewAssetIds: ['11111111-1111-4111-8111-111111111111'],
      otherPeople: { peopleCount: 2, pairCount: 37 },
    });

    const memberSummary = await sut.getSummary(authOf('member-1', false));
    expect(memberSummary.otherPeople).toBeNull();
    expect(samePhotoRepository.countOtherPeopleWaiting).toHaveBeenCalledTimes(1);
  });

  it('shows blocked added photos in listPairs but excludes them from together count', async () => {
    const { sut, samePhotoRepository } = createSut();
    const addedId = '22222222-2222-4222-8222-222222222222';
    samePhotoRepository.findCandidateRows.mockResolvedValue([
      makeCandidate({ foundOutcome: 'added', addedAssetId: addedId }),
    ]);
    samePhotoRepository.getAddedAssetBlocks.mockResolvedValue(
      new Map([[addedId, { reason: 'in-album', albumName: 'Best of 2018' }]]),
    );

    const summary = await sut.getSummary(authOf('member-1', false));
    expect(summary.strong).toBe(1);
    expect(summary.together).toBe(0);

    const list = await sut.listPairs(authOf('member-1', false), { group: 'strong' });
    expect(list.items).toHaveLength(1);
    expect(list.items[0].together).toBe(false);
    expect(list.items[0].files[0].blockedReason).toBe('in-album');
    expect(list.items[0].files[0].blockedAlbumName).toBe('Best of 2018');
  });

  it('refuses confirming another account’s found file or a blocked added photo', async () => {
    const { sut, foundFileRepository, samePhotoRepository } = createSut();
    foundFileRepository.get.mockResolvedValue({
      id: '01950000-0000-7000-8000-000000000001',
      path: '/data/library/other/a.jpg',
      outcome: 'needs',
      effectiveOwnerId: 'other-user',
      sha1: Buffer.from('1'),
      sha256: Buffer.from('2'),
      sizeInBytes: 100,
    });

    await expect(
      sut.confirm(authOf('member-1', false), {
        assetId: '11111111-1111-4111-8111-111111111111',
        foundFileId: '01950000-0000-7000-8000-000000000001',
      }),
    ).rejects.toThrow(ForbiddenException);

    foundFileRepository.get.mockResolvedValue({
      id: '01950000-0000-7000-8000-000000000001',
      path: '/data/library/member-1/a.jpg',
      outcome: 'added',
      effectiveOwnerId: 'member-1',
      sha1: Buffer.from('1'),
      sha256: Buffer.from('2'),
      sizeInBytes: 100,
      modifiedAt: new Date('2026-12-26T00:00:00Z'),
    });
    samePhotoRepository.confirmMatch.mockResolvedValue({ ok: false, reason: 'blocked-added' });

    await expect(
      sut.confirm(authOf('member-1', false), {
        assetId: '11111111-1111-4111-8111-111111111111',
        foundFileId: '01950000-0000-7000-8000-000000000001',
      }),
    ).rejects.toThrow(ConflictException);
  });

  it('refuses rejecting another account’s asset (IDOR) and downloading a locked asset’s found file', async () => {
    const { sut, foundFileRepository, samePhotoRepository } = createSut();
    foundFileRepository.get.mockResolvedValue({
      id: '01950000-0000-7000-8000-000000000001',
      path: '/data/library/member-1/a.jpg',
      outcome: 'added',
      assetId: 'locked-asset-1',
      effectiveOwnerId: 'member-1',
    });

    samePhotoRepository.isAssetOwnedBy.mockResolvedValue(false);
    await expect(
      sut.reject(authOf('member-1', false), {
        assetId: 'other-users-asset',
        foundFileId: '01950000-0000-7000-8000-000000000001',
      }),
    ).rejects.toThrow(ForbiddenException);

    samePhotoRepository.isFoundFileLockedByAsset.mockResolvedValue(true);
    await expect(
      sut.getFoundFilePicture(authOf('member-1', false), '01950000-0000-7000-8000-000000000001'),
    ).rejects.toThrow(ForbiddenException);
  });

  it('allows non-admin members to undo their own confirmed and rejected answers', async () => {
    const { sut, samePhotoRepository } = createSut();
    samePhotoRepository.getDecision.mockResolvedValue({
      id: '01950000-0000-7000-8000-000000000099',
      ownerId: 'member-1',
      decision: 'confirmed',
      undoneAt: null,
    });

    const result = await sut.undoDecision(authOf('member-1', false), '01950000-0000-7000-8000-000000000099');
    expect(result).toEqual({ undone: true, decision: 'confirmed' });

    await expect(sut.undoDecision(authOf('other-admin', true), '01950000-0000-7000-8000-000000000099')).rejects.toThrow(
      ForbiddenException,
    );
  });
});
