import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StorageCore } from 'src/cores/storage.core.js';
import {
  AssetFileType,
  AssetStatus,
  JobName,
  JobStatus,
  QueueName,
  StorageFolder,
  SystemMetadataKey,
} from 'src/enum.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { IdenticalFilesService, ORPHAN_SETTLE_MS } from 'src/services/identical-files.service.js';

/** FL-413 run control; the stages themselves are proved with real files in the medium spec. */
const setup = (state: Record<string, unknown> | null) => {
  let saved = state;
  const repository = {
    getOriginalsNamed: vi.fn().mockResolvedValue([]),
    countOriginals: vi.fn().mockResolvedValue(3),
    getOriginals: vi.fn().mockResolvedValue([]),
    getSharedContents: vi.fn().mockResolvedValue([]),
    getLibraryContents: vi.fn().mockResolvedValue([]),
    getExternalImportPaths: vi.fn().mockResolvedValue([]),
    getKnownPaths: vi.fn().mockResolvedValue(new Set()),
    getOwners: vi.fn().mockResolvedValue([]),
    listRecentChanges: vi.fn().mockResolvedValue([]),
  };
  const jobs = {
    queue: vi.fn(),
    isPaused: vi.fn().mockResolvedValue(false),
    hasDedupJob: vi.fn().mockResolvedValue(false),
  };
  const metadata = {
    get: vi.fn((key: SystemMetadataKey) => Promise.resolve(key === SystemMetadataKey.IdenticalFiles ? saved : null)),
    set: vi.fn((_key: SystemMetadataKey, value: Record<string, unknown>) => {
      saved = structuredClone(value);
      return Promise.resolve();
    }),
  };
  const storage = {
    // eslint-disable-next-line require-yield
    walkWithCursor: vi.fn(function* (cursor: unknown[]) {
      cursor.length = 0;
    }),
  };
  const sut = new IdenticalFilesService(
    { setContext: vi.fn(), log: vi.fn(), warn: vi.fn() } as never,
    repository as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { withLock: (_: unknown, callback: () => Promise<unknown>) => callback() } as never,
    {} as never,
    jobs as never,
    {} as never,
    {} as never,
    storage as never,
    metadata as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { sut, jobs, metadata, repository, saved: () => saved };
};

const auth = { user: { id: 'admin' } } as never;

beforeAll(() => {
  StorageCore.setMediaLocation('/data');
});

describe(IdenticalFilesService.name, () => {
  it('lists the newest links for the "Merged for you" history (FL-416)', async () => {
    const { sut, repository } = setup(null);
    repository.listRecentChanges.mockResolvedValue([
      {
        id: 'change-1',
        assetId: 'asset-1',
        originalFileName: 'VID_0311.MOV',
        ownerId: 'morgan',
        ownerName: 'Morgan',
        keptAssetId: 'asset-0',
        keptOwnerName: 'Taylor',
        sizeInBytes: 412,
        createdAt: new Date('2026-10-22T03:40:00.000Z'),
        undoneAt: null,
        restorable: true,
      },
      {
        id: 'change-2',
        assetId: 'asset-2',
        originalFileName: 'IMG_2040.HEIC',
        ownerId: 'emma',
        ownerName: 'Emma',
        keptAssetId: null,
        keptOwnerName: null,
        sizeInBytes: 8,
        createdAt: new Date('2026-10-21T03:40:00.000Z'),
        undoneAt: new Date('2026-10-22T09:00:00.000Z'),
        restorable: true,
      },
    ]);
    const changes = await sut.getRecentChanges(20);
    expect(repository.listRecentChanges).toHaveBeenCalledWith(20);
    expect(changes).toEqual([
      expect.objectContaining({ id: 'change-1', ownerName: 'Morgan', keptOwnerName: 'Taylor', restorable: true }),
      // an undone link is never restorable again
      expect.objectContaining({ id: 'change-2', undoneAt: '2026-10-22T09:00:00.000Z', restorable: false }),
    ]);
    expect(changes[0].createdAt).toBe('2026-10-22T03:40:00.000Z');
  });

  it('reports a server that was never checked', async () => {
    const { sut } = setup(null);
    await expect(sut.getStatus()).resolves.toMatchObject({ status: 'never-run', stage: null, problems: [] });
  });

  it('starts a fresh run on "Check again", keeping the Recovered Media albums', async () => {
    const { sut, jobs, saved } = setup({ status: 'completed', recoveredAlbums: { owner: 'album' } });
    await sut.check(auth);
    expect(saved()).toMatchObject({
      status: 'running',
      stage: 'scan',
      cursor: null,
      trigger: 'manual',
      requestedBy: 'admin',
      totalOriginals: 3,
      recoveredAlbums: { owner: 'album' },
    });
    expect(jobs.queue).toHaveBeenCalledWith({ name: JobName.IdenticalFilesCheck, data: { resume: true } });
  });

  it('lets a run in progress carry on instead of starting again', async () => {
    const { sut, jobs, saved } = setup({ status: 'running', stage: 'link', cursor: 'abc', runId: 'run' });
    jobs.hasDedupJob.mockResolvedValue(true);
    await sut.check(auth);
    expect(saved()).toMatchObject({ runId: 'run', stage: 'link', cursor: 'abc' });
    expect(jobs.hasDedupJob).toHaveBeenCalledWith(QueueName.StorageTemplateMigration, JobName.IdenticalFilesCheck);
    expect(jobs.queue).not.toHaveBeenCalled();
  });

  it('queues a run in progress again when its job stopped with the worker', async () => {
    const { sut, jobs } = setup({ status: 'running', stage: 'link', cursor: 'abc', runId: 'run' });
    await sut.check(auth);
    expect(jobs.queue).toHaveBeenCalledWith({ name: JobName.IdenticalFilesCheck, data: { resume: true } });
  });

  it('never starts a run from a resume job whose run has finished', async () => {
    const { sut, metadata } = setup({ status: 'completed' });
    await expect(sut.handleCheck({ resume: true })).resolves.toBe(JobStatus.Skipped);
    expect(metadata.set).not.toHaveBeenCalled();
  });

  it('works through every stage to the report', async () => {
    const { sut, saved } = setup(null);
    await expect(sut.handleCheck()).resolves.toBe(JobStatus.Success);
    expect(saved()).toMatchObject({ status: 'completed', stage: 'done', finishedAt: expect.any(String) });
  });

  it('stops between batches while a library move pauses the storage queue', async () => {
    const { sut, jobs, saved, repository } = setup({
      status: 'running',
      stage: 'scan',
      cursor: null,
      walk: null,
      counts: {},
      problems: [],
    });
    jobs.isPaused.mockResolvedValue(true);
    await expect(sut.handleCheck({ resume: true })).resolves.toBe(JobStatus.Success);
    expect(repository.getOriginals).not.toHaveBeenCalled();
    expect(saved()).toMatchObject({ status: 'running', stage: 'scan' });
    expect(jobs.queue).toHaveBeenCalledWith({ name: JobName.IdenticalFilesCheck, data: { resume: true } });
  });

  it('records a failure and keeps the cursor for the retry', async () => {
    const { sut, saved, repository } = setup({
      status: 'running',
      stage: 'scan',
      cursor: 'last-done',
      walk: null,
      counts: { problems: 0 },
      problems: [],
    });
    repository.getOriginals.mockRejectedValue(new Error('database went away'));
    await expect(sut.handleCheck({ resume: true })).rejects.toThrow('database went away');
    expect(saved()).toMatchObject({
      status: 'running',
      cursor: 'last-done',
      problems: [{ kind: 'failed', detail: 'database went away' }],
    });
  });

  it('starts an Immich import its own run, whatever ran before (FL-414)', async () => {
    const { sut, saved } = setup({
      status: 'running',
      stage: 'link',
      cursor: 'abc',
      runId: 'manual',
      recoveredAlbums: {},
    });
    await expect(sut.handleCheck({ importRunId: 'import-run' })).resolves.toBe(JobStatus.Success);
    expect(saved()).toMatchObject({ trigger: 'immich-import', importRunId: 'import-run', status: 'completed' });
    expect(saved()?.runId).not.toBe('manual');
  });

  it('changes nothing when the import item is retried after its run finished (FL-414)', async () => {
    const { sut, metadata } = setup({ status: 'completed', importRunId: 'import-run' });
    await expect(sut.handleCheck({ importRunId: 'import-run' })).resolves.toBe(JobStatus.Skipped);
    expect(metadata.set).not.toHaveBeenCalled();
  });

  it('skips the retired per-account jobs', async () => {
    const { sut } = setup(null);
    await expect(sut.handleRetiredDryRun()).resolves.toBe(JobStatus.Skipped);
    await expect(sut.handleRetiredApply()).resolves.toBe(JobStatus.Skipped);
  });

  // FL-1333: a sidecar written between the check and the copy is never replaced.
  it('keeps a sidecar that appears while another is being kept', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'identical-sidecar-'));
    try {
      StorageCore.setMediaLocation(folder);
      const original = join(folder, 'external', 'IMG_1.jpg');
      await mkdir(join(folder, 'external'), { recursive: true });
      await writeFile(`${original}.xmp`, 'the sidecar');
      const storage = new StorageRepository({ setContext: vi.fn(), log: vi.fn(), warn: vi.fn() } as never);
      const target = StorageCore.getNestedPath(StorageFolder.Upload, 'owner', 'asset.xmp');
      // The folder is made just before the copy; the sidecar appears right after that.
      const mkdirSync = storage.mkdirSync.bind(storage);
      vi.spyOn(storage, 'mkdirSync').mockImplementation((path: string) => {
        mkdirSync(path);
        writeFileSync(target, 'written meanwhile');
      });
      const upsertFile = vi.fn();
      const { sut, jobs } = setup(null);
      Object.assign(sut as object, { storageRepository: storage, assetRepository: { upsertFile } });

      await (sut as unknown as { keepSidecar: (...args: string[]) => Promise<void> }).keepSidecar(
        'asset',
        'owner',
        original,
      );

      await expect(readFile(target, 'utf8')).resolves.toBe('written meanwhile');
      expect(upsertFile).toHaveBeenCalledWith({ assetId: 'asset', type: AssetFileType.Sidecar, path: target });
      // its edits are imported, though metadata extraction ran before the sidecar was its own
      expect(jobs.queue).toHaveBeenCalledWith({ name: JobName.DevelopImport, data: { id: 'asset' } });
    } finally {
      StorageCore.setMediaLocation('/data');
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('never moves an aliased directory entry to Unused files in linkMember (FL-2160)', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'identical-alias-'));
    try {
      StorageCore.setMediaLocation(folder);
      const realDir = join(folder, 'library', 'alice');
      const aliasDir = join(folder, 'library', 'bob');
      await mkdir(realDir, { recursive: true });
      const bytes = Buffer.from('shared bytes');
      const keptPath = join(realDir, 'photo.jpg');
      await writeFile(keptPath, bytes);
      await symlink(realDir, aliasDir);
      const ownPath = join(aliasDir, 'photo.jpg');
      const sha256 = createHash('sha256').update(bytes).digest();
      const storage = new StorageRepository({ setContext: vi.fn(), log: vi.fn(), warn: vi.fn() } as never);
      const crypto = new CryptoRepository();
      const deleteUnreferencedPath = vi.fn();
      const ensureOriginalPhysicalFile = vi.fn();
      const linkToKept = vi.fn().mockResolvedValue('change-id');
      const { sut, repository } = setup(null);
      Object.assign(repository, { linkToKept });
      Object.assign(sut as object, {
        storageRepository: storage,
        cryptoRepository: crypto,
        physicalFileRepository: { deleteUnreferencedPath, ensureOriginalPhysicalFile },
      });
      const state = { runId: 'run-id', requestedBy: 'admin', counts: { linked: 0, problems: 0 }, problems: [] };
      const keptIdentity = await storage
        .stat(keptPath)
        .then((s) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(':'));

      await (sut as any).linkMember(
        state,
        { sha256, sizeInBytes: bytes.length },
        { member: { id: 'kept-id', ownerId: 'alice' }, file: { id: 'pf-1', path: keptPath }, identity: keptIdentity },
        { id: 'member-id', ownerId: 'bob', originalPath: ownPath },
      );

      expect(linkToKept).toHaveBeenCalledTimes(1);
      expect(ensureOriginalPhysicalFile).not.toHaveBeenCalled();
      expect(deleteUnreferencedPath).not.toHaveBeenCalled();
      await expect(readFile(keptPath)).resolves.toEqual(bytes);
    } finally {
      StorageCore.setMediaLocation('/data');
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('lists identical pairs for review instead of auto-merging permanently when Trash is disabled (FL-2160)', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'identical-trash-off-'));
    try {
      StorageCore.setMediaLocation(folder);
      const bytes = Buffer.from('same photo');
      const keptPath = join(folder, 'kept.jpg');
      await writeFile(keptPath, bytes);
      const sha256 = createHash('sha256').update(bytes).digest();
      const sha1 = createHash('sha1').update(bytes).digest();
      const { sut, repository, metadata } = setup(null);
      metadata.get.mockImplementation((key: SystemMetadataKey) =>
        Promise.resolve(key === SystemMetadataKey.SystemConfig ? { trash: { enabled: false } } : null),
      );
      const groupPhotos = vi.fn().mockResolvedValue(undefined);
      const swapChecksums = vi.fn().mockResolvedValue(true);
      const createBulk = vi.fn();
      Object.assign(repository, {
        getLibraryContents: vi.fn().mockResolvedValue([{ ownerId: 'owner-1', sha256, sizeInBytes: bytes.length }]),
        getMembers: vi.fn().mockResolvedValue([
          { id: 'kept-id', ownerId: 'owner-1', originalPath: keptPath, checksum: sha256, sha1 },
          { id: 'dup-id', ownerId: 'owner-1', originalPath: join(folder, 'dup.jpg'), checksum: sha1, sha1 },
        ]),
        getMergeGuards: vi.fn().mockResolvedValue(new Map()),
        groupPhotos,
        swapChecksums,
      });
      Object.assign(sut as object, {
        storageRepository: new StorageRepository({ setContext: vi.fn(), log: vi.fn(), warn: vi.fn() } as never),
        cryptoRepository: new CryptoRepository(),
        mediaOperations: { createBulk },
      });
      const state = { runId: 'run-id', cursor: null, counts: { photosMerged: 0, problems: 0 }, problems: [] };

      await (sut as any).mergeBatch(state);

      expect(createBulk).not.toHaveBeenCalled();
      expect(groupPhotos).toHaveBeenCalledWith('owner-1', ['kept-id', 'dup-id'], expect.any(String));
      expect(state.counts.photosMerged).toBe(0);
      expect(state.problems).toContainEqual(
        expect.objectContaining({ kind: 'check-before-merging', assetId: 'dup-id', detail: 'trash-disabled' }),
      );
    } finally {
      StorageCore.setMediaLocation('/data');
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('restores a missing managed original from a healthy orphan instead of moving it to Unused files (FL-2160)', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'identical-orphan-restore-'));
    try {
      StorageCore.setMediaLocation(folder);
      const orphanPath = join(folder, 'library', 'owner-1', 'orphan.jpg');
      await mkdir(join(folder, 'library', 'owner-1'), { recursive: true });
      const bytes = Buffer.from('healthy orphan bytes');
      await writeFile(orphanPath, bytes);
      const oldTime = new Date(Date.now() - 2 * ORPHAN_SETTLE_MS);
      await utimes(orphanPath, oldTime, oldTime);
      const sha256 = createHash('sha256').update(bytes).digest();
      const sha1 = createHash('sha1').update(bytes).digest();
      const restoreLostOriginal = vi.fn().mockResolvedValue(true);
      const deleteUnreferencedPath = vi.fn();
      const { sut, repository, jobs } = setup(null);
      Object.assign(repository, {
        isUnreferenced: vi.fn().mockResolvedValue(true),
        findOwnerMatches: vi.fn().mockResolvedValue([
          {
            id: 'missing-asset',
            originalPath: join(folder, 'library', 'owner-1', 'gone.jpg'),
            deletedAt: null,
            status: AssetStatus.Active,
            libraryId: null,
            isExternal: false,
            isOffline: false,
            hasOpenHealth: true,
          },
        ]),
      });
      Object.assign(sut as object, {
        storageRepository: new StorageRepository({ setContext: vi.fn(), log: vi.fn(), warn: vi.fn() } as never),
        physicalFileRepository: { restoreLostOriginal, deleteUnreferencedPath },
        integrityService: {
          validate: vi.fn().mockResolvedValue({ status: 'healthy', sha1, sha256, sizeInBytes: bytes.length }),
        },
      });
      const state = { runId: 'run-id', counts: { orphansFound: 0, orphanDuplicates: 0, problems: 0 }, problems: [] };

      await (sut as any).recoverOrphan(state, orphanPath, [
        { id: 'owner-1', storageLabel: 'owner-1', deletedAt: null },
      ]);

      expect(restoreLostOriginal).toHaveBeenCalledWith(
        expect.objectContaining({ assetId: 'missing-asset', originalPath: orphanPath }),
      );
      expect(deleteUnreferencedPath).not.toHaveBeenCalled();
      expect(state.counts.orphanDuplicates).toBe(0);
      expect(jobs.queue).toHaveBeenCalledWith({
        name: JobName.AssetExtractMetadata,
        data: { id: 'missing-asset', source: 'upload' },
      });
    } finally {
      StorageCore.setMediaLocation('/data');
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('keeps a healthy orphan in place when the owner copy holds wrong bytes or is Deleted (FL-2160)', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'identical-orphan-verify-'));
    try {
      StorageCore.setMediaLocation(folder);
      const ownerDir = join(folder, 'library', 'owner-1');
      await mkdir(ownerDir, { recursive: true });
      const orphanPath = join(ownerDir, 'orphan.jpg');
      const corruptedOwnerPath = join(ownerDir, 'owner.jpg');
      const goodBytes = Buffer.from('healthy orphan bytes');
      await writeFile(orphanPath, goodBytes);
      await writeFile(corruptedOwnerPath, Buffer.from('corrupted owner bytes'));
      const oldTime = new Date(Date.now() - 2 * ORPHAN_SETTLE_MS);
      await utimes(orphanPath, oldTime, oldTime);
      const sha256 = createHash('sha256').update(goodBytes).digest();
      const sha1 = createHash('sha1').update(goodBytes).digest();

      const deleteUnreferencedPath = vi.fn();
      const createAsset = vi.fn();
      const { sut, repository } = setup(null);
      Object.assign(repository, {
        isUnreferenced: vi.fn().mockResolvedValue(true),
        findOwnerMatches: vi.fn().mockResolvedValue([
          {
            id: 'corrupt-owner-asset',
            originalPath: corruptedOwnerPath,
            deletedAt: null,
            status: AssetStatus.Active,
            libraryId: null,
            isExternal: false,
            isOffline: false,
            hasOpenHealth: false,
          },
        ]),
      });
      Object.assign(sut as object, {
        storageRepository: new StorageRepository({ setContext: vi.fn(), log: vi.fn(), warn: vi.fn() } as never),
        cryptoRepository: new CryptoRepository(),
        assetRepository: { create: createAsset },
        physicalFileRepository: { deleteUnreferencedPath },
        integrityService: {
          validate: vi.fn().mockResolvedValue({ status: 'healthy', sha1, sha256, sizeInBytes: goodBytes.length }),
        },
      });
      const state = { runId: 'run-id', counts: { orphansFound: 0, orphanDuplicates: 0, problems: 0 }, problems: [] };

      await (sut as any).recoverOrphan(state, orphanPath, [
        { id: 'owner-1', storageLabel: 'owner-1', deletedAt: null },
      ]);

      expect(deleteUnreferencedPath).not.toHaveBeenCalled();
      expect(createAsset).not.toHaveBeenCalled();
      expect(state.counts.orphanDuplicates).toBe(0);

      // Deleted checksum reservation also defers without inserting or moving to Unused files.
      Object.assign(repository, {
        findOwnerMatches: vi.fn().mockResolvedValue([
          {
            id: 'deleted-owner-asset',
            originalPath: join(ownerDir, 'deleted.jpg'),
            deletedAt: new Date(),
            status: AssetStatus.Deleted,
            libraryId: null,
            isExternal: false,
            isOffline: false,
            hasOpenHealth: false,
          },
        ]),
      });
      await (sut as any).recoverOrphan(state, orphanPath, [
        { id: 'owner-1', storageLabel: 'owner-1', deletedAt: null },
      ]);
      expect(deleteUnreferencedPath).not.toHaveBeenCalled();
      expect(createAsset).not.toHaveBeenCalled();
    } finally {
      StorageCore.setMediaLocation('/data');
      await rm(folder, { recursive: true, force: true });
    }
  });

  it.each(['healthy', 'corrupt'])(
    "never moves away a photo's own %s file found under another spelling of its path (FL-2191)",
    async (status) => {
      const folder = await mkdtemp(join(tmpdir(), 'identical-orphan-alias-'));
      try {
        StorageCore.setMediaLocation(folder);
        await mkdir(join(folder, 'library', 'owner-1'), { recursive: true });
        // The stored path goes through a linked folder; the walk finds the file where it really is.
        await symlink(join(folder, 'library', 'owner-1'), join(folder, 'linked'));
        const found = join(folder, 'library', 'owner-1', 'photo.jpg');
        const stored = join(folder, 'linked', 'photo.jpg');
        const bytes = Buffer.from('the only copy');
        await writeFile(found, bytes);
        const oldTime = new Date(Date.now() - 2 * ORPHAN_SETTLE_MS);
        await utimes(found, oldTime, oldTime);
        const sha256 = createHash('sha256').update(bytes).digest();
        const sha1 = createHash('sha1').update(bytes).digest();
        const deleteUnreferencedPath = vi.fn().mockResolvedValue({ deleted: true, references: 0 });
        const { sut, repository } = setup(null);
        const match = { id: 'asset-1', originalPath: stored, deletedAt: null, status: AssetStatus.Active };
        Object.assign(repository, {
          isUnreferenced: vi.fn().mockResolvedValue(true),
          findOwnerMatches: vi.fn().mockResolvedValue([{ ...match, isOffline: false, hasOpenHealth: false }]),
          getOwners: vi.fn().mockResolvedValue([{ id: 'owner-1', storageLabel: 'owner-1', deletedAt: null }]),
          getOriginalsNamed: vi.fn().mockResolvedValue([
            { name: 'photo.jpg', originalPath: join(folder, 'elsewhere', 'photo.jpg') },
            { name: 'photo.jpg', originalPath: stored },
          ]),
        });
        Object.assign(sut as object, {
          storageRepository: new StorageRepository({ setContext: vi.fn(), log: vi.fn(), warn: vi.fn() } as never),
          cryptoRepository: new CryptoRepository(),
          physicalFileRepository: { deleteUnreferencedPath },
          integrityService: {
            validate: vi.fn().mockResolvedValue({ status, sha1, sha256, sizeInBytes: bytes.length }),
          },
        });
        const counts = {
          orphansFound: 0,
          orphanDuplicates: 0,
          damaged: 0,
          filesMovedToUnused: 0,
          bytesMovedToUnused: 0,
        };
        const state = { runId: 'run-id', counts, problems: [] };

        await (sut as any).orphanBatch(state);

        expect(repository).toHaveProperty('getOriginalsNamed.mock.calls', [[['photo.jpg']]]);
        expect(deleteUnreferencedPath).not.toHaveBeenCalled();
        expect(counts).toMatchObject({ orphansFound: 0, orphanDuplicates: 0, damaged: 0 });
      } finally {
        StorageCore.setMediaLocation('/data');
        await rm(folder, { recursive: true, force: true });
      }
    },
  );

  it('verifies the trashed copy BEFORE calling untrash in undoChange (FL-2160)', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'identical-undo-'));
    try {
      StorageCore.setMediaLocation(folder);
      const trashPath = join(folder, 'file-trash', 'entry-1', 'photo.jpg');
      await mkdir(join(folder, 'file-trash', 'entry-1'), { recursive: true });
      await writeFile(trashPath, Buffer.from('corrupted bytes'));
      const untrash = vi.fn();
      const { sut, repository } = setup(null);
      Object.assign(repository, {
        getChange: vi.fn().mockResolvedValue({
          id: 'change-1',
          assetId: 'asset-1',
          ownPath: join(folder, 'library', 'bob', 'photo.jpg'),
          checksum: createHash('sha256').update(Buffer.from('expected bytes')).digest(),
          sizeInBytes: 'expected bytes'.length,
          trashEntryId: 'entry-1',
          undoneAt: null,
        }),
      });
      Object.assign(sut as object, {
        storageRepository: new StorageRepository({ setContext: vi.fn(), log: vi.fn(), warn: vi.fn() } as never),
        cryptoRepository: new CryptoRepository(),
        fileTrashRepository: { getById: vi.fn().mockResolvedValue({ id: 'entry-1', path: trashPath }), untrash },
      });

      await expect(sut.undoChange('change-1')).rejects.toThrow('does not hold the photo’s bytes');
      expect(untrash).not.toHaveBeenCalled();
    } finally {
      StorageCore.setMediaLocation('/data');
      await rm(folder, { recursive: true, force: true });
    }
  });
});
