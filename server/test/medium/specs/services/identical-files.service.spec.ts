import { Kysely, sql } from 'kysely';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { StorageCore } from 'src/cores/storage.core.js';
import { MediaOperationBulkCreateDto } from 'src/dtos/media-operation.dto.js';
import {
  AssetLockReason,
  AssetStatus,
  AssetVisibility,
  ChecksumAlgorithm,
  JobName,
  JobStatus,
  StorageFolder,
  SystemMetadataKey,
} from 'src/enum.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetChecksumRepository } from 'src/repositories/asset-checksum.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { DuplicateRepository } from 'src/repositories/duplicate.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { FoundFileRepository } from 'src/repositories/found-file.repository.js';
import { IdenticalFilesRepository } from 'src/repositories/identical-files.repository.js';
import { IntegrityRepository } from 'src/repositories/integrity.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LibraryRepository } from 'src/repositories/library.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaHealthRepository } from 'src/repositories/media-health.repository.js';
import { PhysicalFileTrashRepository } from 'src/repositories/physical-file-trash.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { FoundFilesService } from 'src/services/found-files.service.js';
import {
  IdenticalFilesService,
  ORPHAN_SETTLE_MS,
  RECOVERED_MEDIA_ALBUM,
} from 'src/services/identical-files.service.js';
import { MediaHealthService } from 'src/services/media-health.service.js';
import { MediaOperationService } from 'src/services/media-operation.service.js';
import { PhysicalFileTrashService } from 'src/services/physical-file-trash.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

/**
 * FL-413 with real files and Postgres: the identical-files run reads every original from disk, shares the
 * oldest copy across people, merges identical photos inside a library through the owner's duplicate
 * decision job, recovers orphans into Recovered Media, and never removes a byte that is not proven kept.
 */
let database: Kysely<DB>;
let media: string;

beforeEach(async () => {
  // every test gets its own database: a run reads the whole server
  database = await getKyselyDB();
  media = await mkdtemp(join(tmpdir(), 'fl413-'));
  StorageCore.setMediaLocation(media);
  for (const folder of [StorageFolder.Library, StorageFolder.Upload]) {
    // the marker of a drive that is there
    await mkdir(StorageCore.getBaseFolder(folder), { recursive: true });
    await writeFile(join(StorageCore.getBaseFolder(folder), '.frameleaf'), '');
  }
});

afterEach(async () => {
  await chmod(media, 0o755).catch(() => {});
  await rm(media, { recursive: true, force: true });
});

const sha1 = (bytes: Buffer) => createHash('sha1').update(bytes).digest();
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest();
const old = new Date(Date.now() - 2 * ORPHAN_SETTLE_MS);

const write = async (path: string, bytes: Buffer, mtime = old) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
  await utimes(path, mtime, mtime);
};

const exists = (path: string) =>
  stat(path)
    .then(() => true)
    .catch(() => false);

const setup = () => {
  const { ctx } = newMediumService(BaseService, {
    database,
    real: [
      AssetRepository,
      AlbumRepository,
      LibraryRepository,
      PhysicalFileRepository,
      PhysicalFileTrashRepository,
      UserRepository,
    ],
    mock: [LoggingRepository],
  });
  const jobs = {
    queue: vi.fn().mockResolvedValue(undefined),
    queueAll: vi.fn().mockResolvedValue(undefined),
    isPaused: vi.fn().mockResolvedValue(false),
    hasDedupJob: vi.fn().mockResolvedValue(false),
  };
  const createBulk = vi.fn().mockResolvedValue({ id: randomUUID() });
  const crypto = new CryptoRepository();
  // the media check's decode is its own spec's; here a file starting "BROKEN" is damaged
  const integrity = {
    validate: vi.fn(async ({ path }: { path: string }) => {
      const bytes = await readFile(path);
      if (bytes.subarray(0, 6).toString() === 'BROKEN') {
        return { status: 'corrupt', reason: 'decode_failed' };
      }
      return { status: 'healthy', reason: 'verified', ...(await crypto.hashFileDigests(path)), identity: {} };
    }),
  };
  const metadata = new SystemMetadataRepository(database);
  const logger = LoggingRepository.create();
  const storage = new StorageRepository(logger);
  const found = new FoundFileRepository(database);
  const integrityReports = new IntegrityRepository(database);
  // FL-2458: the sorter every check hands unlisted files to, as it is
  const mediaHealth = new MediaHealthService(
    logger,
    ctx.get(AssetRepository),
    crypto,
    { emit: vi.fn() } as never,
    new AssetChecksumRepository(database),
    jobs as never,
    ctx.get(LibraryRepository),
    new MediaHealthRepository(database),
    {} as never,
    ctx.get(PhysicalFileRepository),
    storage,
    ctx.get(UserRepository),
    integrity as never,
    { getEnv: () => ({ storage: { ignoreMountCheckErrors: false, recoveryRoots: [] } }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    metadata,
    {} as never,
    {} as never,
    {} as never,
    found,
    ctx.get(PhysicalFileTrashRepository),
  );
  const settings = { putBackFoundFiles: true, clearGonePreviews: true };
  vi.spyOn(mediaHealth, 'careSettings').mockResolvedValue(settings as never);
  const foundFiles = new FoundFilesService(
    logger,
    found,
    mediaHealth,
    crypto,
    storage,
    ctx.get(UserRepository),
    ctx.get(AssetRepository),
    ctx.get(PhysicalFileRepository),
    jobs as never,
    integrityReports,
    integrity as never,
  );
  const sut = new IdenticalFilesService(
    logger,
    new IdenticalFilesRepository(database),
    ctx.get(AssetRepository),
    ctx.get(AlbumRepository),
    crypto,
    { withLock: (_lock: unknown, callback: () => Promise<unknown>) => callback() } as unknown as DatabaseRepository,
    { emit: (_event: unknown, files: never) => foundFiles.onUntrackedFound(files) } as never,
    jobs as never,
    ctx.get(PhysicalFileRepository),
    ctx.get(PhysicalFileTrashRepository),
    storage,
    metadata,
    ctx.get(UserRepository),
    { createBulk } as unknown as MediaOperationService,
    found,
    integrityReports,
    mediaHealth,
  );

  /** A photo as the Immich importer leaves it: its file on disk, a SHA-1 record, no storage record. */
  const photo = async (ownerId: string, path: string, bytes: Buffer, createdAt: Date, dto: object = {}) => {
    await write(path, bytes);
    const { asset } = await ctx.newAsset({
      ownerId,
      originalPath: path,
      originalFileName: path.split('/').at(-1)!,
      checksum: sha1(bytes),
      checksumAlgorithm: ChecksumAlgorithm.sha1File,
      createdAt,
      ...dto,
    });
    await ctx.newExif({ assetId: asset.id, fileSizeInByte: bytes.length });
    return asset;
  };
  const user = async (label: string) =>
    (await ctx.newUser({ storageLabel: `${label}${randomUUID().slice(0, 6)}` })).user;
  const row = (id: string) =>
    database
      .selectFrom('asset')
      .select([
        'id',
        'originalPath',
        'libraryPath',
        'checksum',
        'checksumAlgorithm',
        'physicalOriginalFileId',
        'duplicateId',
      ])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
  const unused = () =>
    sql<{ id: string; path: string; lastAssetId: string | null; lastOwnerId: string | null }>`
      SELECT id, path, "lastAssetId", "lastOwnerId" FROM public.physical_file_trash`
      .execute(database)
      .then(({ rows }) => rows);
  const run = async () => {
    await sut.check({ user: { id: (await user('admin')).id } } as never);
    return sut.handleCheck({ resume: true });
  };
  return {
    ctx,
    sut,
    jobs,
    createBulk,
    integrity,
    metadata,
    photo,
    user,
    row,
    unused,
    run,
    found,
    foundFiles,
    settings,
  };
};

describe(IdenticalFilesService.name, () => {
  it('counts extra copies on the drive from what was recorded, without reading a file (FL-520)', async () => {
    const { photo, user, sut } = setup();
    const alice = await user('alice');
    const bob = await user('bob');
    const bytes = Buffer.from('the same photo twice');
    const repository = new IdenticalFilesRepository(database);
    for (const [owner, name] of [
      [alice, 'one.jpg'],
      [bob, 'two.jpg'],
    ] as const) {
      const path = join(media, 'library', owner.storageLabel!, name);
      const asset = await photo(owner.id, path, bytes, old);
      await repository.recordDigests({
        assetId: asset.id,
        sha1: sha1(bytes),
        sha256: sha256(bytes),
        sizeInBytes: bytes.length,
        path,
      });
    }

    await expect(sut.getExtraCopies()).resolves.toEqual({ files: 1, contents: 1, bytes: bytes.length });
  });

  it('counts as extra only the copies another check stores once (FL-2090)', async () => {
    const { photo, user, run, sut } = setup();
    const alice = await user('alice');
    const bob = await user('bob');
    const carol = await user('carol');
    const at = (owner: { storageLabel: string | null }, name: string) =>
      join(media, 'library', owner.storageLabel!, name);

    // left for a person: the newer twin in one library is edited
    const edited = Buffer.from('edited twin');
    await photo(alice.id, at(alice, 'e1.jpg'), edited, new Date('2020-01-01'));
    await photo(alice.id, at(alice, 'e2.jpg'), edited, new Date('2021-01-01'), {
      isEdited: true,
      checksum: sha256(edited),
      checksumAlgorithm: ChecksumAlgorithm.sha256File,
    });
    // a merge between people that was undone
    const shared = Buffer.from('undone between people');
    await photo(alice.id, at(alice, 's.jpg'), shared, new Date('2020-01-01'));
    const bobs = await photo(bob.id, at(bob, 's.jpg'), shared, new Date('2021-01-01'));
    await run();
    const [change] = await sut.getChanges(bobs.id);
    await sut.undoChange(change.id);

    await expect(sut.getExtraCopies()).resolves.toEqual({ files: 0, contents: 0, bytes: 0 });

    // a third person's copy of the same file is still one to store once
    const carols = await photo(carol.id, at(carol, 's.jpg'), shared, new Date('2022-01-01'));
    await new IdenticalFilesRepository(database).recordDigests({
      assetId: carols.id,
      sha1: sha1(shared),
      sha256: sha256(shared),
      sizeInBytes: shared.length,
      path: carols.originalPath,
    });
    await expect(sut.getExtraCopies()).resolves.toEqual({ files: 1, contents: 1, bytes: shared.length });
  });

  it('reads every original, upgrades SHA-1 records and registers their files', async () => {
    const { photo, user, row, run, sut } = setup();
    const alice = await user('alice');
    const bytes = Buffer.from('a photo of the beach');
    const asset = await photo(alice.id, join(media, 'library', alice.storageLabel!, 'beach.jpg'), bytes, old);

    await expect(run()).resolves.toBe(JobStatus.Success);

    expect(await row(asset.id)).toMatchObject({
      checksum: sha256(bytes),
      checksumAlgorithm: ChecksumAlgorithm.sha256File,
      physicalOriginalFileId: expect.any(String),
    });
    const { rows } = await sql<{
      sha1: Buffer;
    }>`SELECT sha1 FROM public.asset_checksum WHERE "assetId" = ${asset.id}::uuid`.execute(database);
    // the SHA-1 stays recorded for upstream clients' duplicate checks
    expect(rows[0].sha1).toEqual(sha1(bytes));
    const status = await sut.getStatus();
    expect(status).toMatchObject({
      status: 'completed',
      stage: 'done',
      counts: { scanned: 1, upgraded: 1, registered: 1 },
    });
  });

  it('leaves a photo whose file no longer holds its recorded bytes alone', async () => {
    const { photo, user, row, run, sut } = setup();
    const alice = await user('alice');
    const path = join(media, 'library', alice.storageLabel!, 'changed.jpg');
    const asset = await photo(alice.id, path, Buffer.from('recorded'), old);
    await write(path, Buffer.from('something else'));

    await run();

    expect(await row(asset.id)).toMatchObject({
      checksumAlgorithm: ChecksumAlgorithm.sha1File,
      physicalOriginalFileId: null,
    });
    expect((await sut.getStatus()).problems).toContainEqual(
      expect.objectContaining({ kind: 'changed', assetId: asset.id }),
    );
  });

  describe('encrypted Locked files (FL-721, spec §6.1)', () => {
    /** The photo is in Alice's Locked with encryption on: its file is sealed, or about to be. */
    const encrypt = async (assetId: string, ownerId: string) => {
      await database
        .insertInto('locked_encryption')
        .values({ userId: ownerId, mode: 'pin', status: 'on', recoveryKeyCreatedAt: new Date() })
        .onConflict((oc) => oc.doNothing())
        .execute();
      await database
        .insertInto('asset_lock')
        .values({ assetId, reason: AssetLockReason.Marked, lockedBy: ownerId })
        .execute();
    };

    it.each([
      ['into', 'the encrypted photo is the oldest'],
      ['out of', 'the encrypted photo is the newer one'],
    ])('identical-files merge never merges %s an encrypted physical_file (%s)', async (direction) => {
      const { photo, user, row, unused, run } = setup();
      const alice = await user('alice');
      const bob = await user('bob');
      const bytes = Buffer.from('a photo alice keeps in Locked');
      const alicePath = join(media, 'library', alice.storageLabel!, 'IMG_1.jpg');
      const bobPath = join(media, 'library', bob.storageLabel!, 'IMG_1.jpg');
      const encryptedFirst = direction === 'into';
      const locked = await photo(alice.id, alicePath, bytes, new Date(encryptedFirst ? '2020-01-01' : '2021-01-01'));
      const plain = await photo(bob.id, bobPath, bytes, new Date(encryptedFirst ? '2021-01-01' : '2020-01-01'));
      await encrypt(locked.id, alice.id);

      await run();

      expect(await row(locked.id)).toMatchObject({ originalPath: alicePath });
      expect(await row(plain.id)).toMatchObject({ originalPath: bobPath });
      expect(await readFile(alicePath)).toEqual(bytes);
      expect(await readFile(bobPath)).toEqual(bytes);
      expect(await unused()).toEqual([]);
    });

    it('passes over a sealed file without calling it changed', async () => {
      const { photo, user, row, run, sut } = setup();
      const alice = await user('alice');
      const path = join(media, 'library', alice.storageLabel!, 'sealed.jpg');
      const locked = await photo(alice.id, path, Buffer.from('the plain photo'), old);
      await encrypt(locked.id, alice.id);
      // sealed: the file now holds the FLLK container, not the bytes the photo recorded
      await write(path, Buffer.concat([Buffer.from('FLLK'), Buffer.alloc(64, 1)]));

      await run();

      expect(await row(locked.id)).toMatchObject({ originalPath: path, checksumAlgorithm: ChecksumAlgorithm.sha1File });
      expect((await sut.getStatus()).problems).not.toContainEqual(expect.objectContaining({ assetId: locked.id }));
    });
  });

  it('shares the oldest file across people and moves the other copy to Unused files, never removing bytes', async () => {
    const { photo, user, row, unused, run, sut } = setup();
    const alice = await user('alice');
    const bob = await user('bob');
    const bytes = Buffer.from('the same holiday photo');
    const alicePath = join(media, 'library', alice.storageLabel!, 'Holidays', 'IMG_1.jpg');
    const bobPath = join(media, 'library', bob.storageLabel!, '2023', 'IMG_1.jpg');
    const kept = await photo(alice.id, alicePath, bytes, new Date('2020-01-01'));
    const linked = await photo(bob.id, bobPath, bytes, new Date('2021-01-01'));

    await run();

    expect(await row(linked.id)).toMatchObject({ originalPath: alicePath, libraryPath: bobPath });
    expect(await row(kept.id)).toMatchObject({ originalPath: alicePath, libraryPath: null });
    expect(await readFile(alicePath)).toEqual(bytes);
    expect(await exists(bobPath)).toBe(false);
    const [entry] = await unused();
    expect(entry).toMatchObject({ lastAssetId: linked.id, lastOwnerId: bob.id });
    expect(await readFile(entry.path)).toEqual(bytes);
    expect((await sut.getChanges(linked.id))[0]).toMatchObject({
      kind: 'link',
      keptAssetId: kept.id,
      restorable: true,
    });
    expect((await sut.getStatus()).counts).toMatchObject({
      linked: 1,
      filesMovedToUnused: 1,
      bytesMovedToUnused: bytes.length,
    });
  });

  it('keeps the next oldest when the oldest file changed, and links nothing onto a changed file', async () => {
    const { photo, user, row, unused, run, jobs, metadata } = setup();
    const alice = await user('alice');
    const bob = await user('bob');
    const bytes = Buffer.from('identical bytes');
    const alicePath = join(media, 'library', alice.storageLabel!, 'a.jpg');
    const bobPath = join(media, 'library', bob.storageLabel!, 'b.jpg');
    const oldest = await photo(alice.id, alicePath, bytes, new Date('2020-01-01'));
    const newer = await photo(bob.id, bobPath, bytes, new Date('2021-01-01'));
    // the oldest file changes after the scan read it, before the link
    let changed = false;
    jobs.isPaused.mockImplementation(async () => {
      if (!changed && (await metadata.get(SystemMetadataKey.IdenticalFiles))?.stage === 'link') {
        changed = true;
        await write(alicePath, Buffer.from('edited elsewhere'));
      }
      return false;
    });

    await run();

    expect(changed).toBe(true);
    expect(await row(oldest.id)).toMatchObject({ originalPath: alicePath, libraryPath: null });
    expect(await row(newer.id)).toMatchObject({ originalPath: bobPath, libraryPath: null });
    expect(await readFile(bobPath)).toEqual(bytes);
    expect(await unused()).toEqual([]);
  });

  it('stops between batches when the storage queue pauses and carries on without doing anything twice', async () => {
    const { photo, user, row, unused, run, jobs, metadata, sut } = setup();
    const alice = await user('alice');
    const bob = await user('bob');
    const bytes = Buffer.from('paused mid run');
    const bobPath = join(media, 'library', bob.storageLabel!, 'b.jpg');
    await photo(alice.id, join(media, 'library', alice.storageLabel!, 'a.jpg'), bytes, new Date('2020-01-01'));
    const linked = await photo(bob.id, bobPath, bytes, new Date('2021-01-01'));
    let paused = false;
    jobs.isPaused.mockImplementation(async () => {
      if (!paused && (await metadata.get(SystemMetadataKey.IdenticalFiles))?.stage === 'link') {
        paused = true;
        return true;
      }
      return false;
    });

    await expect(run()).resolves.toBe(JobStatus.Success);
    expect(jobs.queue).toHaveBeenLastCalledWith({ name: JobName.IdenticalFilesCheck, data: { resume: true } });
    expect((await sut.getStatus()).status).toBe('running');
    expect((await row(linked.id)).libraryPath).toBeNull();

    await expect(sut.handleCheck({ resume: true })).resolves.toBe(JobStatus.Success);
    await expect(sut.handleCheck({ resume: true })).resolves.toBe(JobStatus.Skipped);

    expect((await row(linked.id)).libraryPath).toBe(bobPath);
    expect(await unused()).toHaveLength(1);
    expect((await sut.getStatus()).counts).toMatchObject({ scanned: 2, linked: 1 });
  });

  it('restores a photo’s own file on undo, and never links it again', async () => {
    const { photo, user, row, unused, run, sut } = setup();
    const alice = await user('alice');
    const bob = await user('bob');
    const bytes = Buffer.from('undo me');
    const bobPath = join(media, 'library', bob.storageLabel!, 'b.jpg');
    await photo(alice.id, join(media, 'library', alice.storageLabel!, 'a.jpg'), bytes, new Date('2020-01-01'));
    const linked = await photo(bob.id, bobPath, bytes, new Date('2021-01-01'));
    await run();
    const [change] = await sut.getChanges(linked.id);

    await expect(sut.undoChange(change.id)).resolves.toMatchObject({ undoneAt: expect.any(String), restorable: false });

    expect(await row(linked.id)).toMatchObject({ originalPath: bobPath, libraryPath: null });
    expect(await readFile(bobPath)).toEqual(bytes);
    expect(await unused()).toEqual([]);

    await run();
    expect((await row(linked.id)).originalPath).toBe(bobPath);
    expect((await sut.getStatus()).problems).toContainEqual(
      expect.objectContaining({ kind: 'undone', assetId: linked.id }),
    );
  });

  describe('Restore in Unused files (FL-2091)', () => {
    const merged = async () => {
      const context = setup();
      const { photo, user, unused, run, sut } = context;
      const alice = await user('alice');
      const bob = await user('bob');
      const bytes = Buffer.from('restore me');
      const bobPath = join(media, 'library', bob.storageLabel!, 'b.jpg');
      await photo(alice.id, join(media, 'library', alice.storageLabel!, 'a.jpg'), bytes, new Date('2020-01-01'));
      const linked = await photo(bob.id, bobPath, bytes, new Date('2021-01-01'));
      await run();
      const [entry] = await unused();
      const { sut: trash } = newMediumService(PhysicalFileTrashService, {
        database,
        real: [AssetRepository, CryptoRepository, PhysicalFileRepository, PhysicalFileTrashRepository, UserRepository],
        mock: [EventRepository, JobRepository, LoggingRepository, StorageRepository],
      });
      Object.assign(trash, { identicalFiles: sut, requireServerOwner: () => Promise.resolve() });
      const restore = () => trash.restore({ user: { id: alice.id } } as never, entry.id);
      const photos = () => database.selectFrom('asset').select('id').where('ownerId', '=', bob.id).execute();
      return { ...context, bobPath, bytes, linked, restore, photos };
    };

    it('gives the photo its own file back by undoing the merge, and keeps them apart', async () => {
      const { restore, linked, row, bobPath, bytes, unused, photos, sut, run } = await merged();

      await expect(restore()).resolves.toEqual({ assetId: linked.id });

      expect(await photos()).toEqual([{ id: linked.id }]);
      expect((await row(linked.id)).originalPath).toBe(bobPath);
      expect(await readFile(bobPath)).toEqual(bytes);
      expect(await unused()).toEqual([]);
      expect(await sut.getChanges(linked.id)).toEqual([expect.objectContaining({ undoneAt: expect.any(String) })]);
      await run();
      expect((await row(linked.id)).originalPath).toBe(bobPath);
    });

    it('says the library already holds it while the photo is in the Trash, and keeps the file', async () => {
      const { restore, linked, unused, bobPath } = await merged();
      await database
        .updateTable('asset')
        .set({ deletedAt: new Date(), status: AssetStatus.Trashed })
        .where('id', '=', linked.id)
        .execute();

      await expect(restore()).rejects.toMatchObject({ status: 409, response: { code: 'library_holds_file' } });

      expect(await unused()).toHaveLength(1);
      expect(await exists(bobPath)).toBe(false);
    });
  });

  // chmod cannot make a folder read-only for root (CI's medium runner); a real read-only mount would.
  it.skipIf(process.getuid?.() === 0)(
    'keeps the photo linked but its own file in place when its folder is read-only',
    async () => {
      const { photo, user, row, unused, run, sut } = setup();
      const alice = await user('alice');
      const bob = await user('bob');
      const bytes = Buffer.from('read-only folder');
      const bobFolder = join(media, 'library', bob.storageLabel!, 'locked');
      const bobPath = join(bobFolder, 'b.jpg');
      await photo(alice.id, join(media, 'library', alice.storageLabel!, 'a.jpg'), bytes, new Date('2020-01-01'));
      const linked = await photo(bob.id, bobPath, bytes, new Date('2021-01-01'));
      await chmod(bobFolder, 0o555);
      try {
        await run();
      } finally {
        await chmod(bobFolder, 0o755);
      }

      expect((await row(linked.id)).libraryPath).toBe(bobPath);
      expect(await readFile(bobPath)).toEqual(bytes);
      expect(await unused()).toEqual([]);
      expect((await sut.getStatus()).problems).toContainEqual(
        expect.objectContaining({ kind: 'kept-for-now', assetId: linked.id }),
      );
    },
  );

  it('merges identical photos in one library through the owner’s duplicate decision, keeping the oldest', async () => {
    const { photo, user, row, run, createBulk, sut } = setup();
    const carol = await user('carol');
    const bytes = Buffer.from('imported twice');
    const folder = join(media, 'library', carol.storageLabel!);
    // the newer copy was uploaded to Frameleaf after the Immich import: SHA-256, so it was never matched
    const newer = await photo(carol.id, join(folder, 'copy.jpg'), bytes, new Date('2022-01-01'), {
      checksum: sha256(bytes),
      checksumAlgorithm: ChecksumAlgorithm.sha256File,
    });
    const oldest = await photo(carol.id, join(folder, 'first.jpg'), bytes, new Date('2020-01-01'));
    const edited = await photo(
      carol.id,
      join(folder, 'edited.jpg'),
      Buffer.from('edited twin'),
      new Date('2021-01-01'),
    );
    const editedTwin = await photo(
      carol.id,
      join(folder, 'edited-2.jpg'),
      Buffer.from('edited twin'),
      new Date('2022-06-01'),
      { isEdited: true, checksum: sha256(Buffer.from('edited twin')), checksumAlgorithm: ChecksumAlgorithm.sha256File },
    );

    await run();

    expect(createBulk).toHaveBeenCalledTimes(1);
    const [auth, dto] = createBulk.mock.calls[0];
    expect(auth.user.id).toBe(carol.id);
    expect(dto.payload.duplicateGroups).toEqual([
      expect.objectContaining({ decision: 'keepers', memberIds: [oldest.id, newer.id], keepAssetIds: [oldest.id] }),
    ]);
    // FL-2089: the same decision sent through the API, as Undo and "Keep 1, trash 1" do, is accepted (a person sends no
    // engine request id)
    expect(MediaOperationBulkCreateDto.schema.safeParse({ ...dto, requestId: undefined }).error).toBeUndefined();
    // the kept photo takes the SHA-256; the one going to the Trash keeps its SHA-1
    expect(await row(oldest.id)).toMatchObject({
      checksum: sha256(bytes),
      duplicateId: dto.payload.duplicateGroups[0].duplicateId,
    });
    expect(await row(newer.id)).toMatchObject({
      checksum: sha1(bytes),
      duplicateId: dto.payload.duplicateGroups[0].duplicateId,
    });
    // an edited twin is listed for review instead
    expect((await sut.getStatus()).problems).toContainEqual(
      expect.objectContaining({ kind: 'check-before-merging', assetId: editedTwin.id, detail: 'edited' }),
    );
    expect((await row(edited.id)).duplicateId).toEqual((await row(editedTwin.id)).duplicateId);

    // FL-2090: the review knows the two hold one content, though their checksums differ
    const contents = await new DuplicateRepository(database).getFileContents([edited.id, editedTwin.id]);
    expect(contents.get(edited.id)).toEqual(expect.any(String));
    expect(contents.get(edited.id)).toBe(contents.get(editedTwin.id));
    // evidence of other bytes than the photo records now says nothing
    await database
      .updateTable('asset')
      .set({ checksum: sha256(Buffer.from('replaced')) })
      .where('id', '=', editedTwin.id)
      .execute();
    const replaced = await new DuplicateRepository(database).getFileContents([edited.id, editedTwin.id]);
    expect(replaced.has(editedTwin.id)).toBe(false);
  });

  it('recovers orphans into Recovered Media, by owner and content, and never imports damaged or settling files', async () => {
    const { photo, user, unused, run, sut } = setup();
    const dave = await user('dave');
    const erin = await user('erin');
    const daveFolder = join(media, 'library', dave.storageLabel!);
    const known = Buffer.from('dave already has this');
    await photo(dave.id, join(daveFolder, 'kept.jpg'), known, old);
    const erinBytes = Buffer.from('erin holds this content');
    await photo(erin.id, join(media, 'library', erin.storageLabel!, 'e.jpg'), erinBytes, old);

    await write(join(daveFolder, 'lost', 'new.jpg'), Buffer.from('a forgotten photo'));
    await write(join(daveFolder, 'lost', 'dup.jpg'), known);
    await write(join(daveFolder, 'lost', 'shared.jpg'), erinBytes);
    await write(join(daveFolder, 'lost', 'broken.jpg'), Buffer.from('BROKEN upload'));
    await write(join(daveFolder, 'lost', 'fresh.jpg'), Buffer.from('still uploading'), new Date());
    await write(join(daveFolder, '.frameleaf', 'hidden.jpg'), Buffer.from('internal'));
    await write(join(media, 'upload', dave.id, 'ab', 'cd', 'up.jpg'), Buffer.from('an orphaned upload'));

    await run();

    const status = await sut.getStatus();
    expect(status.counts).toMatchObject({ orphansFound: 5, photosRecovered: 3, orphanDuplicates: 1, damaged: 1 });
    expect(status.recovered).toEqual([{ ownerId: dave.id, photos: 3, albumId: expect.any(String) }]);
    const album = await sql<{ albumName: string; assets: number }>`
      SELECT a."albumName", (SELECT count(*)::int FROM public.album_asset aa WHERE aa."albumId" = a.id) AS assets
      FROM public.album a WHERE a.id = ${status.recovered[0].albumId}::uuid`.execute(database);
    expect(album.rows[0]).toEqual({ albumName: RECOVERED_MEDIA_ALBUM, assets: 3 });
    // imported in place
    const imported = await database
      .selectFrom('asset')
      .select(['originalPath', 'libraryPath'])
      .where('ownerId', '=', dave.id)
      .execute();
    expect(imported.map(({ originalPath }) => originalPath)).toEqual(
      expect.arrayContaining([
        join(daveFolder, 'lost', 'new.jpg'),
        join(media, 'upload', dave.id, 'ab', 'cd', 'up.jpg'),
      ]),
    );
    // the content Erin holds comes back with its own file, which the next run stores once
    expect(imported).toContainEqual({ originalPath: join(daveFolder, 'lost', 'shared.jpg'), libraryPath: null });
    // the duplicate waits in Unused files; the damaged file stays where it is, and nothing was deleted
    expect((await unused()).map(({ path, lastOwnerId }) => [path.split('/').at(-1)!, lastOwnerId])).toEqual([
      ['dup.jpg', dave.id],
    ]);
    expect(await exists(join(daveFolder, 'lost', 'broken.jpg'))).toBe(true);
    expect(status.problems).toEqual([expect.objectContaining({ kind: 'damaged' })]);
    expect(await exists(join(daveFolder, 'lost', 'fresh.jpg'))).toBe(true);
    expect(await exists(join(daveFolder, '.frameleaf', 'hidden.jpg'))).toBe(true);
  });

  describe('unlisted files follow the rules of every other check (FL-2458)', () => {
    const arrange = async () => {
      const context = setup();
      const [ivy, jack] = [await context.user('ivy'), await context.user('jack')];
      const folder = join(media, 'library', ivy.storageLabel!);
      const bytes = Buffer.from(`a photo ${randomUUID()}`);
      const ids = () => database.selectFrom('asset').select('id').execute();
      return { ...context, ivy, jack, folder, bytes, ids, stray: join(folder, 'stray.jpg') };
    };

    it('leaves another account’s Locked photo alone', async () => {
      const { photo, run, unused, found, ids, ivy, jack, bytes, stray } = await arrange();
      const path = join(media, 'library', jack.storageLabel!, 'private.jpg');
      const locked = await photo(jack.id, path, bytes, old, { visibility: AssetVisibility.Locked });
      await photo(ivy.id, join(media, 'library', ivy.storageLabel!, 'other.jpg'), Buffer.from('other'), old);
      await write(stray, bytes);
      await run();
      await run();
      expect(await ids()).toHaveLength(2);
      expect(await unused()).toEqual([]);
      expect(await exists(stray)).toBe(true);
      expect(await found.getByPaths([stray])).toMatchObject([
        { outcome: 'spare', ownerId: jack.id, assetId: locked.id },
      ]);
    });

    it('does not bring back a photo its account permanently deleted', async () => {
      const { photo, run, unused, found, ids, ivy, bytes, folder, stray } = await arrange();
      const { id } = await photo(ivy.id, join(folder, 'deleted.jpg'), bytes, old);
      await database.deleteFrom('asset').where('id', '=', id).execute();
      await rm(join(folder, 'deleted.jpg'));
      await write(stray, bytes);
      await run();
      expect(await ids()).toEqual([]);
      expect(await unused()).toEqual([]);
      expect(await found.getByPaths([stray])).toMatchObject([{ outcome: 'left' }]);
    });

    it('puts the file of a missing photo back, and keeps a person’s Undo of that', async () => {
      const { photo, run, row, unused, found, foundFiles, sut, ivy, jack, bytes, folder, stray } = await arrange();
      const gone = join(folder, 'gone.jpg');
      const { id } = await photo(ivy.id, gone, bytes, old);
      await rm(gone);
      await write(stray, bytes);
      await run();
      expect((await row(id)).originalPath).toBe(stray);
      expect((await sut.getStatus()).counts).toMatchObject({ orphansFound: 1, photosRecovered: 0 });

      const [file] = await found.getByPaths([stray]);
      await foundFiles.undo({ user: { id: ivy.id } } as never, file.id);
      // another copy, and another account's photo, may not stand in for it either
      const second = join(folder, 'second.jpg');
      await write(second, bytes);
      await photo(jack.id, join(media, 'library', jack.storageLabel!, 'same.jpg'), bytes, old);
      await run();
      await run();
      expect((await row(id)).originalPath).toBe(gone);
      expect(await unused()).toEqual([]);
      expect(await exists(stray)).toBe(true);
      expect(await exists(second)).toBe(true);
    });

    it('adds nothing while putting found files back is switched off', async () => {
      const { run, sut, settings, unused, ids, bytes, stray } = await arrange();
      settings.putBackFoundFiles = false;
      await write(stray, bytes);
      await run();
      expect(await ids()).toEqual([]);
      expect(await unused()).toEqual([]);
      const { counts, problems } = await sut.getStatus();
      expect(counts).toMatchObject({ orphansFound: 1, photosRecovered: 0 });
      expect(problems).toEqual([expect.objectContaining({ kind: 'needs-a-look' })]);
    });

    it('keeps a spare copy whose photo is only in the Trash, or whose photo’s file changed', async () => {
      const { photo, run, unused, ivy, bytes, folder, stray } = await arrange();
      const other = Buffer.from('another photo');
      await photo(ivy.id, join(folder, 'trashed.jpg'), bytes, old, {
        deletedAt: new Date(),
        status: AssetStatus.Trashed,
      });
      await photo(ivy.id, join(folder, 'changed.jpg'), other, old);
      await write(join(folder, 'changed.jpg'), Buffer.from('not that photo'));
      await write(stray, bytes);
      await write(join(folder, 'good.jpg'), other);
      await run();
      expect(await unused()).toEqual([]);
    });
  });

  it('leaves a photo’s own file where it is when the folder walk finds it under another spelling (FL-2191)', async () => {
    const { photo, user, unused, run, sut } = setup();
    const fay = await user('fay');
    const folder = join(media, 'library', fay.storageLabel!);
    const bytes = Buffer.from('the only copy');
    await write(join(folder, 'été.jpg'), bytes);
    await symlink(folder, join(media, 'fay-linked'));
    const { originalPath } = await photo(fay.id, join(media, 'fay-linked', 'été.jpg'), bytes, old);

    // the same name in another letter case and Unicode form
    const name = 'éTé.JPG'.normalize('NFD');
    await expect(new IdenticalFilesRepository(database).getOriginalsNamed(['other.jpg', name])).resolves.toEqual([
      { name, originalPath },
    ]);

    await run();

    expect((await sut.getStatus()).counts).toMatchObject({ orphansFound: 0, orphanDuplicates: 0 });
    expect(await unused()).toEqual([]);
    expect(await readFile(originalPath)).toEqual(bytes);
  });

  it('adds later recoveries to the same Recovered Media album, even after a rename', async () => {
    const { user, run, sut } = setup();
    const frank = await user('frank');
    const folder = join(media, 'library', frank.storageLabel!);
    await write(join(folder, 'one.jpg'), Buffer.from('first orphan'));
    await run();
    const albumId = (await sut.getStatus()).recovered[0].albumId!;
    await database.updateTable('album').set({ albumName: 'Found again' }).where('id', '=', albumId).execute();

    await write(join(folder, 'two.jpg'), Buffer.from('second orphan'));
    await run();

    expect((await sut.getStatus()).recovered).toEqual([{ ownerId: frank.id, photos: 1, albumId }]);
    const { rows } = await sql<{ count: number }>`SELECT count(*)::int AS count FROM public.album a
      JOIN public.album_user u ON u."albumId" = a.id WHERE u."userId" = ${frank.id}::uuid`.execute(database);
    expect(rows[0].count).toBe(1);
  });

  it('upgrades an imported Immich library after activation, once, leaving the Immich source untouched (FL-414)', async () => {
    const { photo, user, row, unused, sut } = setup();
    const alice = await user('alice');
    const bob = await user('bob');
    // independent-copy mode: the Immich source media sits outside Frameleaf's media location
    const source = join(media, '..', `${media.split('/').at(-1)}-immich-source`);
    const bytes = Buffer.from('a photo both people uploaded to Immich');
    await write(join(source, 'library', 'alice', 'a.jpg'), bytes);
    const sourceBefore = await stat(join(source, 'library', 'alice', 'a.jpg'), { bigint: true });
    // what the importer left: SHA-1 records, no storage records, an orphan in Bob's folder
    const kept = await photo(
      alice.id,
      join(media, 'library', alice.storageLabel!, 'a.jpg'),
      bytes,
      new Date('2020-01-01'),
    );
    const twin = await photo(bob.id, join(media, 'library', bob.storageLabel!, 'b.jpg'), bytes, new Date('2021-01-01'));
    await write(join(media, 'library', bob.storageLabel!, 'untracked.jpg'), Buffer.from('an Immich untracked file'));

    try {
      await expect(sut.handleCheck({ importRunId: 'import-run', id: 'identical-files' })).resolves.toBe(
        JobStatus.Success,
      );
      // the import's item retried after its run finished changes nothing
      await expect(sut.handleCheck({ importRunId: 'import-run', id: 'identical-files' })).resolves.toBe(
        JobStatus.Skipped,
      );

      expect(await sut.getStatus()).toMatchObject({
        status: 'completed',
        trigger: 'immich-import',
        counts: { scanned: 2, upgraded: 2, linked: 1, photosRecovered: 1 },
      });
      expect(await row(kept.id)).toMatchObject({ checksumAlgorithm: ChecksumAlgorithm.sha256File, libraryPath: null });
      expect((await row(twin.id)).originalPath).toBe((await row(kept.id)).originalPath);
      expect(await unused()).toHaveLength(1);
      const registered = await sql<{ count: number }>`SELECT count(*)::int AS count FROM public.asset
        WHERE "physicalOriginalFileId" IS NULL`.execute(database);
      expect(registered.rows[0].count).toBe(0);
      const sourceAfter = await stat(join(source, 'library', 'alice', 'a.jpg'), { bigint: true });
      expect([sourceAfter.ino, sourceAfter.size, sourceAfter.mtimeNs]).toEqual([
        sourceBefore.ino,
        sourceBefore.size,
        sourceBefore.mtimeNs,
      ]);
      expect(await readFile(join(source, 'library', 'alice', 'a.jpg'))).toEqual(bytes);
    } finally {
      await rm(source, { recursive: true, force: true });
    }
  });

  it('never touches an external library', async () => {
    const { ctx, photo, user, row, run } = setup();
    const gina = await user('gina');
    const hank = await user('hank');
    const library = await ctx.get(LibraryRepository).create({
      ownerId: gina.id,
      name: 'external',
      importPaths: [join(media, 'external')],
      exclusionPatterns: [],
    });
    const bytes = Buffer.from('on an external drive');
    const external = await photo(gina.id, join(media, 'external', 'x.jpg'), bytes, new Date('2019-01-01'), {
      libraryId: library.id,
      isExternal: true,
    });
    const managed = await photo(
      hank.id,
      join(media, 'library', hank.storageLabel!, 'x.jpg'),
      bytes,
      new Date('2021-01-01'),
    );

    await run();

    expect(await row(external.id)).toMatchObject({
      checksumAlgorithm: ChecksumAlgorithm.sha1File,
      physicalOriginalFileId: null,
    });
    expect((await row(managed.id)).libraryPath).toBeNull();
  });

  it('reads a library larger than one batch', async () => {
    const { photo, user, run, sut } = setup();
    const ivy = await user('ivy');
    for (let index = 0; index < 250; index++) {
      await photo(
        ivy.id,
        join(media, 'library', ivy.storageLabel!, `${index}.jpg`),
        Buffer.from(`photo ${index}`),
        old,
      );
    }

    await run();

    expect((await sut.getStatus()).counts).toMatchObject({ scanned: 250, upgraded: 250, registered: 250, problems: 0 });
  });
});
