import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AssetLockReason, AssetStatus, AssetType, ChecksumAlgorithm } from 'src/enum.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import {
  MediaRecoveryRepository,
  RecoveryCandidate,
  RecoveryReservation,
} from 'src/repositories/media-recovery.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { MediaIntegrityService } from 'src/services/media-integrity.service.js';
import { MediaRecoveryInput, MediaRecoveryService } from 'src/services/media-recovery.service.js';
import { getMocks } from 'test/utils.js';

describe(MediaRecoveryService.name, () => {
  const bytes = Buffer.from('complete synthetic original');
  let directory: string;
  let input: MediaRecoveryInput;
  let sut: MediaRecoveryService;
  let original: string;
  let candidate: RecoveryCandidate;
  let reservation: RecoveryReservation;
  const importedId = randomUUID();
  const repository = {
    getResource: vi.fn(),
    enqueueLocalEffects: vi.fn().mockResolvedValue(0),
    findCandidates: vi.fn(),
    reserve: vi.fn(),
    commit: vi.fn(),
    commitVerifiedReuse: vi.fn(),
    identityReuseAuthority: vi.fn(),
  };
  beforeEach(async () => {
    vi.clearAllMocks();
    repository.identityReuseAuthority.mockResolvedValue({ required: false });
    directory = await mkdtemp(join(tmpdir(), 'icloud-recovery-test-'));
    const mocks = getMocks();
    mocks.media.decodeImage.mockResolvedValue({ data: bytes, info: {} } as never);
    const integrity = new MediaIntegrityService(
      new StorageRepository(mocks.logger as never),
      new CryptoRepository(),
      mocks.media as never,
    );
    input = {
      resourceId: randomUUID(),
      leaseToken: randomUUID(),
      ownerId: randomUUID(),
      stagedPath: join(directory, 'stage.jpg'),
      originalFileName: 'photo.jpg',
      type: AssetType.Image,
      includeHidden: false,
    };
    await writeFile(input.stagedPath, bytes);
    const verified = await integrity.validate({
      path: input.stagedPath,
      originalFileName: 'photo.jpg',
      type: AssetType.Image,
    });
    if (verified.status !== 'healthy') {
      throw new Error('fixture_failed');
    }
    original = join(directory, 'old.jpg');
    candidate = {
      id: randomUUID(),
      ownerId: input.ownerId,
      updateId: randomUUID(),
      originalPath: original,
      checksum: verified.sha256,
      checksumAlgorithm: ChecksumAlgorithm.sha256File,
      originalFileName: 'photo.jpg',
      type: AssetType.Image,
      isExternal: false,
      libraryId: null,
      deletedAt: null,
      status: AssetStatus.Active,
      isOffline: false,
      hidden: false,
      physicalOriginalFileId: null,
      sizeInBytes: bytes.length,
      damaged: false,
      matchesContent: true,
      identityConflict: false,
      lockReason: null,
    };
    repository.getResource.mockResolvedValue({
      stagingPath: input.stagedPath,
      expectedSize: bytes.length,
      assetId: candidate.id,
      sha1: verified.sha1,
      sha256: verified.sha256,
    });
    repository.findCandidates.mockResolvedValue([candidate]);
    repository.reserve.mockImplementation(({ outcome, proposedPath, candidate: target }) => {
      expect(proposedPath === original || proposedPath.includes('/.icloud-recovery/')).toBe(true);
      reservation = {
        promotedPath: outcome === 'reused' ? original : join(directory, '.icloud-recovery', 'final.jpg'),
        target: {
          assetId: target?.id ?? importedId,
          updateId: candidate.updateId,
          originalPath: original,
          checksumHex: candidate.checksum.toString('hex'),
          checksumAlgorithm: candidate.checksumAlgorithm,
          isExternal: false,
          libraryId: null,
          physicalOriginalFileId: null,
          outcome,
        },
      };
      return Promise.resolve(reservation);
    });
    repository.commit.mockImplementation(async ({ verifyFinal, reservation }) => {
      expect(await verifyFinal()).toMatchObject({
        status: 'healthy',
        sha256: verified.sha256,
        sizeInBytes: bytes.length,
      });
      return { outcome: reservation.target.outcome, assetId: reservation.target.assetId };
    });
    repository.commitVerifiedReuse.mockImplementation(async ({ verifyFinal }) => {
      expect(await verifyFinal()).toMatchObject({ status: 'healthy', sha256: verified.sha256 });
      return { outcome: 'reused', assetId: candidate.id };
    });
    sut = new MediaRecoveryService(repository as unknown as MediaRecoveryRepository, integrity);
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  it('awaits the durable local-effect wake after a committed edited sync result', async () => {
    repository.getResource.mockResolvedValue({
      ...(await repository.getResource(input)),
      role: 'edited-image',
      auditRequestId: null,
    });
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    repository.enqueueLocalEffects.mockImplementationOnce(async () => {
      expect(repository.commit).toHaveBeenCalledOnce();
      entered.resolve();
      await release.promise;
      return 1;
    });
    let complete = false;
    const pending = sut.reconcile(input).then((result) => {
      complete = true;
      return result;
    });
    await entered.promise;
    expect(complete).toBe(false);
    release.resolve();
    expect(await pending).toEqual({ outcome: 'repaired-missing', assetId: candidate.id });
  });
  it('retries a failed postcommit wake and awaits it on mapped edited receipt settlement', async () => {
    await writeFile(original, bytes);
    repository.getResource.mockResolvedValue({
      ...(await repository.getResource(input)),
      role: 'edited-image',
      auditRequestId: null,
      assetId: candidate.id,
    });
    repository.enqueueLocalEffects.mockRejectedValueOnce(new Error('queue unavailable'));
    await expect(sut.verifyMapped(input)).rejects.toThrow('local_effects_pending');
    expect(repository.commitVerifiedReuse).toHaveBeenCalledOnce();
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    repository.enqueueLocalEffects.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return 1;
    });
    let complete = false;
    const pending = sut.verifyMapped(input).then((result) => {
      complete = true;
      return result;
    });
    await entered.promise;
    expect(complete).toBe(false);
    release.resolve();
    expect(await pending).toEqual({ outcome: 'reused', assetId: candidate.id });
    expect(repository.enqueueLocalEffects).toHaveBeenCalledTimes(2);
  });
  it.each(['audit_authority_changed', 'audit_authority_expired'])(
    'preserves the manual audit control refusal %s without confusing ordinary recovery errors',
    async (reason) => {
      input.audit = { auditRequestId: randomUUID(), operationId: randomUUID(), operationClaimToken: randomUUID() };
      repository.getResource.mockRejectedValueOnce(new Error(reason));
      expect(await sut.reconcile(input)).toEqual({ outcome: 'retry', reason: 'manual_audit_authority_changed' });
      repository.getResource.mockRejectedValueOnce(new Error('fixture_integrity_or_commit_error'));
      expect(await sut.reconcile(input)).toEqual({ outcome: 'retry', reason: 'recovery_not_committed' });
      input.audit = undefined;
      repository.getResource.mockRejectedValueOnce(new Error(reason));
      expect(await sut.reconcile(input)).toEqual({ outcome: 'retry', reason: 'recovery_not_committed' });
    },
  );

  it.each(['55P03', '40P01'])('passes a lost database lock (%s) on instead of reporting a failed try', async (code) => {
    const lost = Object.assign(new Error('lock lost'), { code });
    repository.getResource.mockRejectedValueOnce(lost);
    await expect(sut.verifyMapped(input)).rejects.toBe(lost);
    repository.reserve.mockRejectedValueOnce(lost);
    await expect(sut.reconcile(input)).rejects.toBe(lost);
  });

  it('waits for a free validation slot instead of putting the item off (FL-1848)', async () => {
    const validate = vi
      .spyOn(MediaIntegrityService.prototype, 'validate')
      .mockResolvedValueOnce({ status: 'transient', reason: 'validation_busy' });
    try {
      expect(await sut.reconcile(input)).toEqual({ outcome: 'repaired-missing', assetId: candidate.id });
      expect(validate.mock.calls[0]).toEqual(validate.mock.calls[1]);
    } finally {
      validate.mockRestore();
    }
  });

  it('repairs missing originals at a new path with the same ID and retained stage', async () => {
    expect(await sut.reconcile(input)).toEqual({ outcome: 'repaired-missing', assetId: candidate.id });
    expect(await readFile(reservation.promotedPath)).toEqual(bytes);
    expect(await readFile(input.stagedPath)).toEqual(bytes);
  });
  it('repairs incorrect bytes without overwriting a shared original', async () => {
    await writeFile(original, 'damaged original');
    expect(await sut.reconcile(input)).toEqual({ outcome: 'repaired-corrupt', assetId: candidate.id });
    expect(await readFile(original, 'utf8')).toBe('damaged original');
    expect(await readFile(input.stagedPath)).toEqual(bytes);
  });
  it('never repairs or replaces an encrypted Locked original (FL-721)', async () => {
    await writeFile(original, Buffer.concat([Buffer.from('FLLK'), Buffer.alloc(64, 1)]));
    expect(await sut.reconcile(input)).toEqual({ outcome: 'needs-review', reason: 'locked_encrypted' });
    expect(repository.reserve).not.toHaveBeenCalled();
    expect(repository.commit).not.toHaveBeenCalled();
    expect((await readFile(original)).subarray(0, 4).toString()).toBe('FLLK');
  });
  it('rehashes the actual healthy original before reuse', async () => {
    await writeFile(original, bytes);
    expect(await sut.reconcile(input)).toEqual({ outcome: 'reused', assetId: candidate.id });
    expect(reservation.promotedPath).toBe(original);
  });
  it.each([
    [{ hidden: true }, 'needs-review', 'hidden_match_requires_consent'],
    [{ status: AssetStatus.Trashed }, 'preserve-trashed', 'destination_not_active'],
  ])('preserves lifecycle/privacy %j', async (patch, outcome, reason) => {
    Object.assign(candidate, patch);
    expect(await sut.reconcile(input)).toMatchObject({ outcome, reason });
    expect(repository.commit).not.toHaveBeenCalled();
    expect(await readFile(input.stagedPath)).toEqual(bytes);
  });
  it('does not equate an unrelated mapping with content identity', async () => {
    candidate.matchesContent = false;
    expect(await sut.reconcile(input)).toMatchObject({
      outcome: 'needs-review',
      reason: 'mapped_asset_identity_changed',
    });
    expect(repository.reserve).not.toHaveBeenCalled();
  });
  it('retains both recovery copies when commit loses a race', async () => {
    repository.commit.mockResolvedValue({ outcome: 'retry', reason: 'target_changed' });
    expect(await sut.reconcile(input)).toMatchObject({ outcome: 'retry' });
    expect(await readFile(input.stagedPath)).toEqual(bytes);
    expect(await readFile(reservation.promotedPath)).toEqual(bytes);
  });
  it('rejects a truncated staged transfer before reserving', async () => {
    await writeFile(input.stagedPath, 'short');
    expect(await sut.reconcile(input)).toMatchObject({ outcome: 'failed', reason: 'expected_mismatch' });
    expect(repository.reserve).not.toHaveBeenCalled();
  });
  it('skips transfer only after verified mapped bytes and a CAS commit', async () => {
    await writeFile(original, bytes);
    expect(await sut.verifyMapped(input)).toEqual({ outcome: 'reused', assetId: candidate.id });
    expect(repository.commitVerifiedReuse).toHaveBeenCalledOnce();
  });
  it.each(['missing', 'wrong bytes', 'offline', 'dismissed damage'])('redownloads mapped %s', async (condition) => {
    if (condition !== 'missing') {
      await writeFile(original, condition === 'wrong bytes' ? 'bad' : bytes);
    }
    candidate.isOffline = condition === 'offline';
    candidate.damaged = condition === 'dismissed damage';
    expect(await sut.verifyMapped(input)).toBeUndefined();
    expect(repository.commitVerifiedReuse).not.toHaveBeenCalled();
  });
  // owner decision (FL-69): recovery always stores a managed copy; an external match is evidence only
  it.each(['healthy', 'missing', 'damaged'])(
    'imports a new managed asset beside a %s external original and leaves it untouched',
    async (condition) => {
      candidate.isExternal = true;
      candidate.libraryId = randomUUID();
      if (condition !== 'missing') {
        await writeFile(original, condition === 'damaged' ? 'damaged original' : bytes);
      }
      const external = { ...candidate, checksum: Buffer.from(candidate.checksum) };
      expect(await sut.verifyMapped(input)).toBeUndefined();
      expect(repository.commitVerifiedReuse).not.toHaveBeenCalled();
      expect(await sut.reconcile(input)).toEqual({ outcome: 'imported', assetId: importedId });
      expect(repository.reserve).toHaveBeenCalledWith(
        expect.objectContaining({ candidate: undefined, outcome: 'imported', matchedExternalAssetId: candidate.id }),
      );
      expect(reservation.promotedPath).not.toBe(original);
      expect(await readFile(reservation.promotedPath)).toEqual(bytes);
      expect(candidate).toEqual(external);
      if (condition === 'missing') {
        await expect(readFile(original)).rejects.toThrow();
      } else {
        expect(await readFile(original)).toEqual(condition === 'damaged' ? Buffer.from('damaged original') : bytes);
      }
    },
  );
  describe('a Locked external original (FL-69)', () => {
    beforeEach(() => {
      Object.assign(candidate, { isExternal: true, hidden: true, lockReason: AssetLockReason.Marked });
    });
    it('still asks for consent before importing a copy of it', async () => {
      expect(await sut.reconcile(input)).toMatchObject({
        outcome: 'needs-review',
        reason: 'hidden_match_requires_consent',
      });
      expect(repository.reserve).not.toHaveBeenCalled();
    });
    it('imports the copy with consent, naming the original so the copy is locked like it', async () => {
      input.includeHidden = true;
      expect(await sut.reconcile(input)).toEqual({ outcome: 'imported', assetId: importedId });
      expect(repository.reserve).toHaveBeenCalledWith(
        expect.objectContaining({ candidate: undefined, matchedExternalAssetId: candidate.id }),
      );
    });
  });
  it('keeps reusing a managed original when an external original matches too', async () => {
    await writeFile(original, bytes);
    repository.findCandidates.mockResolvedValue([{ ...candidate, id: randomUUID(), isExternal: true }, candidate]);
    expect(await sut.reconcile(input)).toEqual({ outcome: 'reused', assetId: candidate.id });
    expect(repository.reserve).toHaveBeenCalledWith(
      expect.not.objectContaining({ matchedExternalAssetId: expect.anything() }),
    );
  });
  describe('several library photos with the same content', () => {
    let other: typeof candidate;
    beforeEach(async () => {
      await writeFile(original, bytes);
      other = { ...candidate, id: randomUUID(), hidden: true };
      repository.findCandidates.mockResolvedValue([other, candidate]);
    });
    const resourceWith = async (source: unknown) => {
      const resource = await repository.getResource(input);
      repository.getResource.mockResolvedValue({ ...resource, assetId: null, source });
    };
    it('links to the visible photo without asking, and adds no copy', async () => {
      await resourceWith({});
      input.includeHidden = true;
      expect(await sut.reconcile(input)).toEqual({ outcome: 'reused', assetId: candidate.id });
    });
  });
  it('keeps an established mapping when another same-owner content match exists', async () => {
    repository.findCandidates.mockResolvedValue([{ ...candidate, id: randomUUID() }, candidate]);
    expect(await sut.reconcile(input)).toEqual({ outcome: 'repaired-missing', assetId: candidate.id });
  });

  it('hard-links on the same filesystem without running a second deep validation', async () => {
    const validate = vi.spyOn(MediaIntegrityService.prototype, 'validate');
    try {
      expect(await sut.reconcile(input)).toEqual({ outcome: 'repaired-missing', assetId: candidate.id });
      // Staged file is validated once (deep: true); promoted file shares the same inode and is not re-decoded.
      const callsForPromoted = validate.mock.calls.filter(([arg]) => arg.path === reservation.promotedPath);
      expect(callsForPromoted).toHaveLength(0);
      expect(await readFile(reservation.promotedPath)).toEqual(bytes);
      expect(await readFile(input.stagedPath)).toEqual(bytes);
    } finally {
      validate.mockRestore();
    }
  });
});
