import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Mock } from 'vitest';
import { AssetLockReason, ChecksumAlgorithm, JobName, MetadataKey } from 'src/enum.js';
import { PhysicalFileTrashService } from 'src/services/physical-file-trash.service.js';
import { ASSET_CHECKSUM_CONSTRAINT } from 'src/utils/database.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const moves = vi.hoisted(() => ({ rename: (_from: string, _to: string): Promise<unknown> => Promise.resolve() }));

// The never-replace move is proved on real files in media-health-roots.spec.ts; here it is the storage mock's rename.
vi.mock('src/utils/media-health-roots.js', async (original) => ({
  ...(await original<typeof import('src/utils/media-health-roots.js')>()),
  retainFile: (from: string, to: string) => moves.rename(from, to),
}));

const checksum = Buffer.from('c'.repeat(64), 'hex');
const entry = {
  id: 'trash-id',
  physicalFileId: 'physical-file-id',
  path: '/data/file-trash/physical-file-id/IMG_0001.jpg',
  checksum,
  sizeInBytes: 1234,
  lastOwnerId: 'owner-id',
  lastAssetId: 'old-asset-id',
  originalFileName: 'IMG_0001.jpg',
  trashedAt: new Date('2026-10-01T10:00:00.000Z'),
  wasLocked: false as boolean | null,
};

describe(PhysicalFileTrashService.name, () => {
  let sut: PhysicalFileTrashService;
  let mocks: ServiceMocks;
  let identicalFiles: { restoreEntry: Mock };
  /** FL-416: the server owner, the first administrator; the admin stub unless a test says otherwise. */
  let ownerId: string;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(PhysicalFileTrashService));
    identicalFiles = { restoreEntry: vi.fn().mockResolvedValue(undefined) };
    Object.assign(sut, { identicalFiles });
    moves.rename = (from, to) => mocks.storage.rename(from, to);
    ownerId = authStub.admin.user.id;
    mocks.user.getAdmins.mockImplementation(() =>
      Promise.resolve([{ id: ownerId }, { id: 'second-admin-id' }] as never),
    );
  });

  it('runs the same recovery at startup and nightly cleanup', async () => {
    mocks.physicalFileTrash.recoverMoves.mockResolvedValue(0);
    expect(new Reflector().get(MetadataKey.EventConfig, sut.onBootstrap).name).toBe('AppBootstrap');
    expect(new Reflector().get(MetadataKey.EventConfig, sut.recoverMoves).name).toBe('NightlyDatabaseCleanup');
    await sut.onBootstrap();
    await sut.recoverMoves();
    expect(mocks.physicalFileTrash.recoverMoves).toHaveBeenCalledTimes(2);
  });

  describe('Locked trash privacy', () => {
    const elevatedOwner = {
      ...authStub.adminWithElevatedPermission,
      user: { ...authStub.admin.user, id: entry.lastOwnerId },
    };
    const ordinaryOwner = { ...authStub.admin, user: elevatedOwner.user };
    it.each([true, null])(
      'hides Locked or unknown originals from other admins and ordinary owner sessions (%s)',
      async (wasLocked) => {
        mocks.physicalFileTrash.getById.mockResolvedValue({ ...entry, wasLocked });
        mocks.user.get.mockResolvedValue({ id: entry.lastOwnerId, name: 'Owner' } as never);
        mocks.storage.stat.mockResolvedValue({ mtime: new Date() } as never);
        mocks.asset.create.mockResolvedValue({ id: 'restored-id', ownerId: entry.lastOwnerId } as never);
        mocks.physicalFileTrash.untrash.mockImplementation(async (_id, target, move, register) => {
          await move(entry.path, target);
          await register?.({} as never, { ...entry, wasLocked });
          return { ...entry, wasLocked };
        });
        for (const auth of [authStub.admin, authStub.adminWithElevatedPermission, ordinaryOwner]) {
          ownerId = auth.user.id;
          await expect(sut.restore(auth, entry.id)).rejects.toBeInstanceOf(NotFoundException);
          await expect(sut.purge(auth, entry.id)).rejects.toBeInstanceOf(NotFoundException);
        }
        expect(mocks.physicalFileTrash.untrash).not.toHaveBeenCalled();
        expect(mocks.storage.unlink).not.toHaveBeenCalled();
      },
    );
    it.each([true, null])(
      'restores Locked or unknown originals atomically protected for the elevated owner (%s)',
      async (wasLocked) => {
        mocks.physicalFileTrash.getById.mockResolvedValue({ ...entry, wasLocked });
        mocks.physicalFileTrash.untrash.mockImplementation(async (_id, target, move, register) => {
          await move(entry.path, target);
          await register?.({} as never, { ...entry, wasLocked });
          return { ...entry, wasLocked };
        });
        mocks.user.get.mockResolvedValue({ id: entry.lastOwnerId, name: 'Owner' } as never);
        mocks.storage.stat.mockResolvedValue({ mtime: new Date() } as never);
        mocks.asset.create.mockResolvedValue({ id: 'restored-id', ownerId: entry.lastOwnerId } as never);
        ownerId = entry.lastOwnerId;
        await expect(sut.restore(elevatedOwner, entry.id)).resolves.toEqual({ assetId: 'restored-id' });
        expect(mocks.asset.create.mock.calls[0][1]).toEqual({
          reason: AssetLockReason.Marked,
          lockedBy: entry.lastOwnerId,
        });
      },
    );
    it('filters Locked and unknown trash before pagination and total calculation', async () => {
      mocks.physicalFileTrash.list.mockResolvedValue({ items: [], total: 0, totalBytes: 0 });
      await sut.list(authStub.admin, { page: 1, size: 50 });
      expect(mocks.physicalFileTrash.list).toHaveBeenLastCalledWith({ skip: 0, take: 50, lockedOwnerId: undefined });
      ownerId = entry.lastOwnerId;
      await sut.list(elevatedOwner, { page: 1, size: 50 });
      expect(mocks.physicalFileTrash.list).toHaveBeenLastCalledWith({
        skip: 0,
        take: 50,
        lockedOwnerId: entry.lastOwnerId,
      });
    });
    it('rechecks Locked lineage inside restore registration before exposing a new asset', async () => {
      mocks.physicalFileTrash.getById.mockResolvedValue(entry);
      mocks.physicalFileTrash.untrash.mockImplementation(async (_id, target, move, register) => {
        await move(entry.path, target);
        await register?.({} as never, { ...entry, wasLocked: true });
        return entry;
      });
      mocks.user.get.mockResolvedValue({ id: entry.lastOwnerId, name: 'Owner' } as never);
      mocks.storage.stat.mockResolvedValue({ mtime: new Date() } as never);
      mocks.asset.create.mockResolvedValue({ id: 'restored-id', ownerId: entry.lastOwnerId } as never);
      await expect(sut.restore(authStub.admin, entry.id)).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.asset.create).not.toHaveBeenCalled();
    });
  });

  describe('server owner only (FL-416)', () => {
    const secondAdmin = { ...authStub.admin, user: { ...authStub.admin.user, id: 'second-admin-id' } };
    const member = authStub.user1;

    it.each([
      ['a second administrator', secondAdmin],
      ['a member', member],
    ])('refuses %s every Unused files action', async (_label, auth) => {
      mocks.physicalFileTrash.getById.mockResolvedValue(entry);
      await expect(sut.list(auth, { page: 1, size: 50 })).rejects.toBeInstanceOf(ForbiddenException);
      await expect(sut.restore(auth, entry.id)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(sut.purge(auth, entry.id)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(sut.empty(auth)).rejects.toBeInstanceOf(ForbiddenException);
      expect(mocks.physicalFileTrash.list).not.toHaveBeenCalled();
      expect(mocks.physicalFileTrash.untrash).not.toHaveBeenCalled();
      expect(mocks.physicalFileTrash.purge).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
    });

    it('refuses a shared link even when it belongs to the first administrator', async () => {
      const shared = { ...authStub.admin, sharedLink: { id: 'link-id' } } as never;
      await expect(sut.list(shared, { page: 1, size: 50 })).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('takes the oldest administrator as the owner', async () => {
      ownerId = 'second-admin-id';
      mocks.physicalFileTrash.list.mockResolvedValue({ items: [], total: 0, totalBytes: 0 });
      await expect(sut.list(authStub.admin, { page: 1, size: 50 })).rejects.toBeInstanceOf(ForbiddenException);
      await expect(sut.list(secondAdmin, { page: 1, size: 50 })).resolves.toEqual({
        items: [],
        total: 0,
        totalBytes: 0,
      });
    });
  });

  describe('empty', () => {
    const second = { ...entry, id: 'trash-2', path: '/data/file-trash/2/IMG_0002.jpg', sizeInBytes: 766 };

    it('deletes every file it holds and answers the files and space that came back', async () => {
      mocks.physicalFileTrash.list
        .mockResolvedValueOnce({ items: [entry, second], total: 2, totalBytes: 2000 })
        .mockResolvedValueOnce({ items: [], total: 0, totalBytes: 0 });
      mocks.physicalFileTrash.purge.mockImplementation(async (id, unlink) => {
        const current = id === entry.id ? entry : second;
        await unlink(current.path, current);
        return current;
      });

      await expect(sut.empty(authStub.admin)).resolves.toEqual({ files: 2, bytes: 2000, kept: 0 });
      expect(mocks.storage.unlink).toHaveBeenCalledWith(entry.path);
      expect(mocks.storage.unlink).toHaveBeenCalledWith(second.path);
      expect(mocks.physicalFileTrash.list).toHaveBeenNthCalledWith(1, { skip: 0, take: 200, lockedOwnerId: undefined });
    });

    it('passes over a file it cannot delete and carries on with the rest', async () => {
      mocks.physicalFileTrash.list
        .mockResolvedValueOnce({ items: [entry, second], total: 2, totalBytes: 2000 })
        .mockResolvedValueOnce({ items: [], total: 1, totalBytes: 1234 });
      mocks.physicalFileTrash.purge.mockImplementation((id) =>
        id === entry.id ? Promise.reject(new Error('EBUSY')) : Promise.resolve(second),
      );

      await expect(sut.empty(authStub.admin)).resolves.toEqual({ files: 1, bytes: 766, kept: 1 });
      expect(mocks.physicalFileTrash.list).toHaveBeenLastCalledWith({ skip: 1, take: 200, lockedOwnerId: undefined });
    });
  });

  describe('list', () => {
    it('lists entries with the total size held and the last owner’s name', async () => {
      mocks.physicalFileTrash.list.mockResolvedValue({ items: [entry], total: 1, totalBytes: 1234 });
      mocks.user.get.mockResolvedValue({ id: 'owner-id', name: 'Ada' } as never);

      await expect(sut.list(authStub.admin, { page: 2, size: 50 })).resolves.toEqual({
        items: [
          {
            id: 'trash-id',
            originalFileName: 'IMG_0001.jpg',
            sizeInBytes: 1234,
            checksum: 'c'.repeat(64),
            lastOwnerId: 'owner-id',
            lastOwnerName: 'Ada',
            lastAssetId: 'old-asset-id',
            trashedAt: '2026-10-01T10:00:00.000Z',
          },
        ],
        total: 1,
        totalBytes: 1234,
      });
      expect(mocks.physicalFileTrash.list).toHaveBeenCalledWith({ skip: 50, take: 50, lockedOwnerId: undefined });
    });
  });

  describe('restore', () => {
    const transaction = {} as never;
    beforeEach(() => {
      mocks.physicalFileTrash.getById.mockResolvedValue(entry);
      mocks.physicalFileTrash.untrash.mockImplementation(async (_id, target, move, register) => {
        await move(entry.path, target);
        await register?.(transaction, entry);
        return entry;
      });
      mocks.user.get.mockResolvedValue({ id: 'owner-id', name: 'Ada' } as never);
      mocks.storage.stat.mockResolvedValue({ mtime: new Date('2020-01-01T00:00:00.000Z') } as never);
      mocks.asset.create.mockResolvedValue({ id: 'new-asset-id', ownerId: 'owner-id' } as never);
    });

    it.each([
      [checksum, ChecksumAlgorithm.sha256File],
      [Buffer.from('c'.repeat(40), 'hex'), ChecksumAlgorithm.sha1File],
    ])('re-imports the file with its retained checksum algorithm (%s, %s)', async (checksum, checksumAlgorithm) => {
      mocks.physicalFileTrash.getById.mockResolvedValue({ ...entry, checksum });
      mocks.physicalFile.linkUploadedOriginal.mockResolvedValue({
        physicalFile: { id: 'new-physical' },
        linked: false,
      } as never);

      await expect(sut.restore(authStub.admin, 'trash-id')).resolves.toEqual({ assetId: 'new-asset-id' });

      const target = mocks.physicalFileTrash.untrash.mock.calls[0][1];
      expect(target).toMatch(/^\/data\/upload\/owner-id\/.+\.jpg$/);
      expect(mocks.asset.create).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerId: 'owner-id',
          checksum,
          checksumAlgorithm,
          originalPath: target,
          originalFileName: 'IMG_0001.jpg',
        }),
        undefined,
        transaction,
        'recovered',
      );
      expect(mocks.physicalFile.linkUploadedOriginal).toHaveBeenCalledWith(
        'new-asset-id',
        { checksum, sizeInBytes: 1234 },
        expect.anything(),
        { transaction, proof: undefined },
      );
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.AssetExtractMetadata,
        data: { id: 'new-asset-id', source: 'upload' },
      });
      expect(mocks.event.emit).toHaveBeenCalledWith(
        'AssetCreate',
        expect.objectContaining({ file: expect.objectContaining({ size: 1234 }) }),
      );
      expect(mocks.storage.stat).toHaveBeenCalledWith(target);
      expect(mocks.storage.rename).toHaveBeenCalledExactlyOnceWith(entry.path, target);
      expect(mocks.physicalFile.deleteUnreferencedPath).not.toHaveBeenCalled();
    });

    it('undoes the merge the file came from instead of adding a photo (FL-2091)', async () => {
      identicalFiles.restoreEntry.mockResolvedValue('merged-asset-id');

      await expect(sut.restore(authStub.admin, 'trash-id')).resolves.toEqual({ assetId: 'merged-asset-id' });

      expect(identicalFiles.restoreEntry).toHaveBeenCalledWith('trash-id');
      expect(mocks.asset.create).not.toHaveBeenCalled();
      expect(mocks.physicalFileTrash.untrash).not.toHaveBeenCalled();
    });

    it('finishes stored-copy proof before opening the restore transaction', async () => {
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<{ path: string; identity: string }>();
      const proof = { path: '/data/library/existing.jpg', identity: 'stable-file' };
      mocks.physicalFile.proveStoredCopy.mockImplementationOnce(() => {
        entered.resolve();
        return resume.promise;
      });
      const restoring = sut.restore(authStub.admin, entry.id);
      try {
        await entered.promise;
        expect(mocks.physicalFileTrash.untrash).not.toHaveBeenCalled();
        expect(mocks.asset.create).not.toHaveBeenCalled();
      } finally {
        resume.resolve(proof);
        await restoring;
      }
      expect(mocks.physicalFile.linkUploadedOriginal).toHaveBeenCalledWith(
        'new-asset-id',
        { checksum, sizeInBytes: entry.sizeInBytes },
        expect.anything(),
        { transaction, proof },
      );
      const plannedId = mocks.physicalFile.proveStoredCopy.mock.calls[0][0];
      expect(mocks.asset.create.mock.calls[0][0].id).toBe(plannedId);
    });

    it('lets the restored file go only for a stored copy proven to hold its bytes (FL-412)', async () => {
      mocks.physicalFile.linkUploadedOriginal.mockResolvedValue({
        physicalFile: { id: 'new-physical' },
        linked: false,
      } as never);
      await sut.restore(authStub.admin, 'trash-id');
      const options = mocks.physicalFile.linkUploadedOriginal.mock.calls[0][2];
      const shared = '/data/library/other/IMG_0001.jpg';
      mocks.storage.stat.mockResolvedValue({
        isFile: () => true,
        dev: 1,
        ino: 2,
        size: 1234,
        mtimeMs: 3,
        ctimeMs: 4,
      } as never);

      mocks.crypto.hashFileMatching.mockResolvedValue(Buffer.from('other bytes'));
      await expect(options.verify(shared)).resolves.toBeNull();
      expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining(shared));

      mocks.crypto.hashFileMatching.mockResolvedValue(entry.checksum);
      await expect(options.verify(shared)).resolves.toEqual(expect.any(String));
    });

    it('returns an uninspected file to its original trash entry and restores it on retry', async () => {
      const inspectionError = new Error('stat failed');
      const files = new Set([entry.path]);
      let trashed = true;
      mocks.physicalFileTrash.getById.mockImplementation(() => Promise.resolve(trashed ? entry : undefined));
      mocks.physicalFileTrash.untrash.mockImplementation(async (_id, target, move, register) => {
        if (!trashed) {
          return;
        }
        await move(entry.path, target);
        await register?.(transaction, entry);
        trashed = false;
        return entry;
      });
      mocks.storage.rename.mockImplementation((from, to) => {
        if (!files.delete(from)) {
          throw new Error('source missing');
        }
        files.add(to);
        return Promise.resolve();
      });
      mocks.storage.stat.mockRejectedValueOnce(inspectionError);

      await expect(sut.restore(authStub.admin, entry.id)).rejects.toBe(inspectionError);

      expect(trashed).toBe(true);
      expect(files).toEqual(new Set([entry.path]));
      expect(mocks.asset.create).not.toHaveBeenCalled();
      expect(mocks.physicalFile.deleteUnreferencedPath).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalled();

      await expect(sut.restore(authStub.admin, entry.id)).resolves.toEqual({ assetId: 'new-asset-id' });
      expect(trashed).toBe(false);
      expect(files).toEqual(new Set([mocks.physicalFileTrash.untrash.mock.calls[1][1]]));
      expect(mocks.physicalFileTrash.untrash.mock.calls.map(([id]) => id)).toEqual([entry.id, entry.id]);
    });

    it('keeps its trash entry until asset registration finishes', async () => {
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      let committed = false;
      mocks.physicalFileTrash.untrash.mockImplementation(async (_id, target, move, register) => {
        await move(entry.path, target);
        await register?.(transaction, entry);
        committed = true;
        return entry;
      });
      mocks.asset.create.mockImplementationOnce(async () => {
        entered.resolve();
        await resume.promise;
        return { id: 'new-asset-id', ownerId: 'owner-id' } as never;
      });
      const restoring = sut.restore(authStub.admin, entry.id);
      try {
        await entered.promise;
        expect(committed).toBe(false);
      } finally {
        resume.resolve();
        await restoring;
      }
      expect(committed).toBe(true);
    });

    it('reports inspection and compensation failures while retaining the file', async () => {
      const inspectionError = new Error('stat failed');
      const compensationError = new Error('move back failed');
      const files = new Set([entry.path]);
      mocks.storage.rename.mockImplementationOnce((from, to) => {
        files.delete(from);
        files.add(to);
        return Promise.resolve();
      });
      mocks.storage.rename.mockRejectedValueOnce(compensationError);
      mocks.storage.stat.mockRejectedValueOnce(inspectionError);

      await expect(sut.restore(authStub.admin, entry.id)).rejects.toMatchObject({
        errors: [inspectionError, compensationError],
        cause: compensationError,
      });

      const target = mocks.physicalFileTrash.untrash.mock.calls[0][1];
      expect(files).toEqual(new Set([target]));
      expect(mocks.logger.error).toHaveBeenCalledWith('File-trash inspection failed', inspectionError);
      expect(mocks.logger.error).toHaveBeenCalledWith('File-trash move-back failed', compensationError);
      expect(mocks.storage.rename).toHaveBeenLastCalledWith(target, entry.path);
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      expect(mocks.asset.create).not.toHaveBeenCalled();
      expect(mocks.physicalFile.deleteUnreferencedPath).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalled();
    });

    it('refuses when the last owner no longer exists', async () => {
      mocks.user.get.mockResolvedValue(void 0);

      await expect(sut.restore(authStub.admin, 'trash-id')).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.physicalFileTrash.untrash).not.toHaveBeenCalled();
    });

    it('is not found for an unknown entry', async () => {
      mocks.physicalFileTrash.getById.mockResolvedValue(void 0);

      await expect(sut.restore(authStub.admin, 'trash-id')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('lets the untrash transaction roll back when the library already holds it', async () => {
      const error = new Error('unique key violation');
      (error as any).constraint_name = ASSET_CHECKSUM_CONSTRAINT;
      mocks.asset.create.mockRejectedValue(error);

      await expect(sut.restore(authStub.admin, 'trash-id')).rejects.toMatchObject({
        status: 409,
        response: { message: 'That library already holds this file', code: 'library_holds_file' },
      });

      const target = mocks.physicalFileTrash.untrash.mock.calls[0][1];
      expect(target).toMatch(/\/upload\/owner-id\//);
      expect(mocks.physicalFile.deleteUnreferencedPath).not.toHaveBeenCalled();
      expect(mocks.asset.remove).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
    });

    it('retains the registered asset when post-commit metadata scheduling fails', async () => {
      const failure = new Error('queue admission failed');
      mocks.job.queue.mockRejectedValueOnce(failure);

      await expect(sut.restore(authStub.admin, entry.id)).rejects.toBe(failure);

      expect(mocks.asset.create).toHaveBeenCalled();
      expect(mocks.physicalFile.linkUploadedOriginal).toHaveBeenCalled();
      expect(mocks.asset.remove).not.toHaveBeenCalled();
      expect(mocks.physicalFile.deleteUnreferencedPath).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
    });
  });

  describe('purge', () => {
    it('unlinks the file and removes the entry', async () => {
      mocks.physicalFileTrash.getById.mockResolvedValue(entry);
      mocks.physicalFileTrash.purge.mockImplementation(async (_id, unlink) => {
        await unlink(entry.path, entry);
        return entry;
      });

      await sut.purge(authStub.admin, 'trash-id');

      expect(mocks.storage.unlink).toHaveBeenCalledWith(entry.path);
    });

    it('is not found for an unknown entry', async () => {
      mocks.physicalFileTrash.purge.mockResolvedValue(void 0);

      await expect(sut.purge(authStub.admin, 'trash-id')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('passes a live disk verifier to purge that rejects missing or corrupted kept copies (FL-2160)', async () => {
      mocks.physicalFileTrash.getById.mockResolvedValue(entry);
      mocks.physicalFileTrash.purge.mockImplementation(async (_id, unlink, options) => {
        const healthy = await options?.verifyKept?.(['/data/library/other/IMG_0001.jpg'], entry);
        if (!healthy) {
          throw new Error('kept copy missing');
        }
        await unlink(entry.path, entry);
        return entry;
      });
      mocks.storage.stat.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

      await expect(sut.purge(authStub.admin, 'trash-id')).rejects.toThrow('kept copy missing');
      expect(mocks.storage.unlink).not.toHaveBeenCalled();

      mocks.storage.stat.mockResolvedValue({
        isFile: () => true,
        dev: 1,
        ino: 2,
        size: entry.sizeInBytes,
        mtimeMs: 3,
        ctimeMs: 4,
      } as never);
      mocks.crypto.hashFileMatching.mockResolvedValue(entry.checksum);

      await sut.purge(authStub.admin, 'trash-id');
      expect(mocks.storage.unlink).toHaveBeenCalledWith(entry.path);
    });

    it('never treats a Locked FLLK header alone (e.g. truncated file) as proof of a healthy kept copy (FL-2160)', async () => {
      const folder = await mkdtemp(join(tmpdir(), 'trash-locked-'));
      try {
        const truncatedSealed = join(folder, 'truncated.jpg');
        await writeFile(truncatedSealed, Buffer.from('FLLK'));
        mocks.physicalFileTrash.getById.mockResolvedValue(entry);
        mocks.physicalFileTrash.purge.mockImplementation(async (_id, unlink, options) => {
          const healthy = await options?.verifyKept?.([truncatedSealed], entry);
          if (!healthy) {
            throw new Error('no verified kept copy');
          }
          await unlink(entry.path, entry);
          return entry;
        });

        await expect(sut.purge(authStub.admin, 'trash-id')).rejects.toThrow('no verified kept copy');
        expect(mocks.storage.unlink).not.toHaveBeenCalled();

        // Continues past the sealed candidate and succeeds if another candidate is verified plain on disk.
        mocks.storage.stat.mockResolvedValue({
          isFile: () => true,
          dev: 1,
          ino: 2,
          size: entry.sizeInBytes,
          mtimeMs: 3,
          ctimeMs: 4,
        } as never);
        mocks.crypto.hashFileMatching.mockResolvedValue(entry.checksum);
        mocks.physicalFileTrash.purge.mockImplementation(async (_id, unlink, options) => {
          const healthy = await options?.verifyKept?.([truncatedSealed, '/data/library/other/verified.jpg'], entry);
          if (!healthy) {
            throw new Error('no verified kept copy');
          }
          await unlink(entry.path, entry);
          return entry;
        });

        await sut.purge(authStub.admin, 'trash-id');
        expect(mocks.storage.unlink).toHaveBeenCalledWith(entry.path);
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    });
  });
});
