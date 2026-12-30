import { Kysely } from 'kysely';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { vi } from 'vitest';
import type { ConflictException } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { StorageCore } from 'src/cores/storage.core.js';
import {
  AssetStatus,
  AssetVisibility,
  ChecksumAlgorithm,
  IntegrityReport,
  JobName,
  MediaHealthCategory,
  MediaHealthSeverity,
  MediaHealthStatus,
  StorageFolder,
} from 'src/enum.js';
import { AssetChecksumRepository } from 'src/repositories/asset-checksum.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { FoundFileRepository } from 'src/repositories/found-file.repository.js';
import { IdenticalFilesRepository } from 'src/repositories/identical-files.repository.js';
import { IntegrityRepository } from 'src/repositories/integrity.repository.js';
import { LibraryRepository } from 'src/repositories/library.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaHealthRepository } from 'src/repositories/media-health.repository.js';
import { PhysicalFileTrashRepository } from 'src/repositories/physical-file-trash.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { FoundFilesService } from 'src/services/found-files.service.js';
import { MediaHealthService } from 'src/services/media-health.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

/** FL-2458: files found on a real drive are sorted against a real database, check after check. */

let db: Kysely<DB>;
let root: string;

beforeAll(async () => {
  db = await getKyselyDB();
});

afterAll(async () => {
  await db.destroy();
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'found-files-'));
  StorageCore.setMediaLocation(root);
  for (const folder of [
    StorageFolder.Upload,
    StorageFolder.Library,
    StorageFolder.Thumbnails,
    StorageFolder.EncodedVideo,
  ]) {
    await mkdir(StorageCore.getBaseFolder(folder), { recursive: true });
    await writeFile(join(StorageCore.getBaseFolder(folder), '.frameleaf'), '');
  }
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const setup = async () => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [AssetRepository], mock: [LoggingRepository] });
  const logger = ctx.getMock(LoggingRepository);
  const jobs = {
    queue: vi.fn().mockResolvedValue(undefined),
    queueAll: vi.fn().mockResolvedValue(undefined),
    queueOutsideRun: vi.fn().mockResolvedValue(undefined),
    isOtherFixRunning: vi.fn().mockResolvedValue(false),
    cancelWaitingFixes: vi.fn().mockResolvedValue(undefined),
  };
  const cloud = { restoreLostOriginal: vi.fn().mockResolvedValue({ outcome: 'not-in-backup' }) };
  const integrity = { validate: vi.fn().mockResolvedValue({ status: 'healthy' }) };
  const crypto = ctx.get(CryptoRepository);
  const storage = ctx.get(StorageRepository);
  const found = ctx.get(FoundFileRepository);
  const mediaHealth = new MediaHealthService(
    logger as never,
    ctx.get(AssetRepository),
    crypto,
    { emit: vi.fn().mockResolvedValue(undefined) } as never,
    ctx.get(AssetChecksumRepository),
    jobs as never,
    ctx.get(LibraryRepository),
    ctx.get(MediaHealthRepository),
    {} as never,
    ctx.get(PhysicalFileRepository),
    storage,
    ctx.get(UserRepository),
    integrity as never,
    { getEnv: () => ({ storage: { ignoreMountCheckErrors: false, recoveryRoots: [] } }) } as never,
    { list: vi.fn().mockResolvedValue({ items: [], total: 0 }) } as never,
    {} as never,
    {} as never,
    {} as never,
    { get: vi.fn().mockResolvedValue({}) } as never,
    cloud as never,
    { getByUserId: vi.fn().mockResolvedValue([]) } as never,
    { requestRepair: vi.fn().mockResolvedValue([]) } as never,
    found,
    ctx.get(PhysicalFileTrashRepository),
  );
  const settings = { putBackFoundFiles: true, clearGonePreviews: true };
  vi.spyOn(mediaHealth, 'careSettings').mockResolvedValue(settings as never);
  const sut = new FoundFilesService(
    logger as never,
    found,
    mediaHealth,
    crypto,
    storage,
    ctx.get(UserRepository),
    ctx.get(AssetRepository),
    ctx.get(PhysicalFileRepository),
    jobs as never,
    ctx.get(IntegrityRepository),
    integrity as never,
  );
  const hashed = vi.spyOn(crypto, 'hashFileDigests');

  /** A photo's contents, and what a file with them is recorded as. */
  const photo = () => {
    const bytes = randomBytes(64);
    return { bytes, sha256: createHash('sha256').update(bytes).digest() };
  };
  /** A file that was written long ago in an account's upload folder. */
  const write = async (ownerId: string, bytes: Buffer, path = `${randomUUID()}.jpg`) => {
    const file = path.startsWith(root)
      ? path
      : join(StorageCore.getFolderLocation(StorageFolder.Upload, ownerId), path);
    const longAgo = new Date(Date.now() - 24 * 60 * 60_000);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
    await utimes(file, longAgo, longAgo);
    return file;
  };
  const check = async (...paths: string[]) => {
    const placed: string[] = [];
    await sut.onUntrackedFound({ paths, placed });
    return placed;
  };
  const row = async (path: string) => {
    const [file] = await found.getByPaths([path]);
    return file;
  };
  const originalPath = async (id: string) =>
    (await db.selectFrom('asset').select('originalPath').where('id', '=', id).executeTakeFirst())?.originalPath;
  const { user } = await ctx.newUser();
  const auth = { user: { id: user.id } } as AuthDto;
  /** The jobs a fix, or its search, asked for since the last call, by name and data. */
  const asked = () => {
    const items = jobs.queueOutsideRun.mock.calls.flatMap(([list]) => list as { name: JobName; data: never }[]);
    jobs.queueOutsideRun.mockClear();
    return items;
  };
  return {
    ctx,
    sut,
    found,
    mediaHealth,
    settings,
    integrity,
    jobs,
    asked,
    cloud,
    hashed,
    photo,
    write,
    check,
    row,
    originalPath,
    user,
    auth,
  };
};

describe('files found on the drive', () => {
  it.each(['is refused, as a person decided about the file meanwhile', 'fails'])(
    'leaves a missing photo missing when what its Undo goes by %s',
    async (how) => {
      const { ctx, found, jobs, photo, write, check, row, originalPath, user } = await setup();
      const { bytes, sha256 } = photo();
      const gone = join(StorageCore.getFolderLocation(StorageFolder.Upload, user.id), `${randomUUID()}.jpg`);
      const copy = await write(user.id, bytes);
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        originalPath: gone,
        checksum: sha256,
        checksumAlgorithm: ChecksumAlgorithm.sha256File,
      });
      const recorded = vi.spyOn(found, 'upsertSorted');
      if (how === 'fails') {
        recorded.mockRejectedValueOnce(new Error('connection lost'));
      } else {
        recorded.mockResolvedValueOnce(false);
      }
      jobs.queueAll.mockClear();

      await expect(check(copy)).resolves.toEqual([]);

      await expect(originalPath(asset.id)).resolves.toBe(gone);
      expect(jobs.queueAll).not.toHaveBeenCalled();

      // the next check puts it back, with its Undo
      await expect(check(copy)).resolves.toEqual([copy]);
      await expect(originalPath(asset.id)).resolves.toBe(copy);
      await expect(row(copy)).resolves.toMatchObject({ outcome: 'back', assetId: asset.id, previousPath: gone });
    },
  );

  it.each([false, true])(
    'never adds a photo its account permanently deleted, until that person asks (Locked: %s)',
    async (locked) => {
      const { ctx, sut, found, hashed, photo, write, check, row, user, auth } = await setup();
      const { bytes, sha256 } = photo();
      const original = await write(user.id, bytes);
      const copy = await write(user.id, bytes);
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        originalPath: original,
        checksum: sha256,
        checksumAlgorithm: ChecksumAlgorithm.sha256File,
        ...(locked && { visibility: AssetVisibility.Locked }),
      });
      const photos = () => db.selectFrom('asset').select('id').where('ownerId', '=', user.id).execute();
      await db
        .updateTable('asset')
        .set({ deletedAt: new Date(), status: AssetStatus.Trashed })
        .where('id', '=', asset.id)
        .execute();
      await expect(check(copy)).resolves.toEqual([]);
      await expect(row(copy)).resolves.toMatchObject({ outcome: 'spare' });

      // the Trash is emptied: the photo and its file go
      await db.deleteFrom('asset').where('id', '=', asset.id).execute();
      await rm(original);
      hashed.mockClear();
      await expect(check(copy)).resolves.toEqual([]);
      await expect(check(copy)).resolves.toEqual([]);

      await expect(photos()).resolves.toEqual([]);
      expect(hashed).not.toHaveBeenCalled();
      const left = await row(copy);
      expect(left).toMatchObject({ outcome: 'left', ownerId: user.id });
      // listed, and its picture is its account's alone
      const { items } = await sut.list(
        { user: { id: randomUUID() } } as AuthDto,
        { outcome: 'left', size: 1000 } as never,
      );
      expect(items.find(({ id }) => id === left.id)).toMatchObject({ path: copy, viewable: false });

      await expect(sut.sortAgain(auth, left.id)).resolves.toMatchObject({ outcome: 'added' });
      await expect(photos()).resolves.toHaveLength(1);
      await expect(found.getByPaths([copy])).resolves.toHaveLength(1);
    },
  );

  describe('the file of a photo that was permanently deleted, once that photo is uploaded again and lost', () => {
    const arrange = async () => {
      const context = await setup();
      const { ctx, photo, write, check, row, user } = context;
      const { bytes, sha256 } = photo();
      const file = await write(user.id, bytes);
      const lost = join(StorageCore.getFolderLocation(StorageFolder.Upload, user.id), 'gone', 'IMG_0001.jpg');
      const upload = async () => {
        const { asset } = await ctx.newAsset({
          ownerId: user.id,
          originalPath: lost,
          checksum: sha256,
          checksumAlgorithm: ChecksumAlgorithm.sha256File,
        });
        return asset;
      };
      const first = await upload();
      await db.deleteFrom('asset').where('id', '=', first.id).execute();
      await expect(check(file)).resolves.toEqual([]);
      await expect(row(file)).resolves.toMatchObject({ outcome: 'left', ownerId: user.id });
      return { ...context, bytes, sha256, file, lost, upload };
    };

    it('goes back at the next check, read once, and a person’s Undo of that holds', async () => {
      const { sut, check, row, file, lost, upload, hashed, originalPath, auth } = await arrange();
      const asset = await upload();
      hashed.mockClear();
      await expect(check(file)).resolves.toEqual([file]);
      await expect(originalPath(asset.id)).resolves.toBe(file);
      expect(hashed).not.toHaveBeenCalled();

      await sut.undo(auth, (await row(file)).id);
      await expect(check(file)).resolves.toEqual([]);
      await expect(originalPath(asset.id)).resolves.toBe(lost);
    });

    it('goes back by the fix job, as a copy that is known', async () => {
      const { mediaHealth, asked, row, file, upload, originalPath } = await arrange();
      const asset = await upload();
      await mediaHealth.handleFixAsset({ id: asset.id, from: 'check' });
      expect(asked()).toEqual([]);
      await expect(originalPath(asset.id)).resolves.toBe(file);
      await expect(row(file)).resolves.toMatchObject({ outcome: 'back', assetId: asset.id });
    });

    it('stays missing, to be tried again, when what its Undo goes by could not be recorded', async () => {
      const { mediaHealth, sut, found, file, upload, lost, row, originalPath, auth } = await arrange();
      const asset = await upload();
      vi.spyOn(found, 'upsertSorted').mockRejectedValueOnce(new Error('connection lost'));
      const fix = () => mediaHealth.handleFixAsset({ id: asset.id, from: 'check' });
      await expect(fix()).rejects.toThrow('connection lost');
      await expect(originalPath(asset.id)).resolves.toBe(lost);

      await fix();
      await expect(originalPath(asset.id)).resolves.toBe(file);
      await expect(sut.undo(auth, (await row(file)).id)).resolves.toMatchObject({ outcome: 'left' });
    });

    it('is still never added by itself, also when its account allows these contents again', async () => {
      const { ctx, check, row, file, sha256, user } = await arrange();
      await ctx.get(AssetRepository).allowUploadSkips(user.id, [sha256], new Date(0), { includeLocked: true });
      await expect(check(file)).resolves.toEqual([]);
      await expect(row(file)).resolves.toMatchObject({ outcome: 'left', ownerId: user.id });
      await expect(db.selectFrom('asset').select('id').where('ownerId', '=', user.id).execute()).resolves.toEqual([]);
    });

    it('stays its account’s when another account has the photo', async () => {
      const { ctx, check, row, file, sha256, user } = await arrange();
      const { user: other } = await ctx.newUser();
      await ctx.newAsset({
        ownerId: other.id,
        originalPath: join(StorageCore.getLibraryFolder(other), 'IMG_0001.jpg'),
        checksum: sha256,
        checksumAlgorithm: ChecksumAlgorithm.sha256File,
        visibility: AssetVisibility.Locked,
      });
      await expect(check(file)).resolves.toEqual([]);
      await expect(row(file)).resolves.toMatchObject({ outcome: 'left', ownerId: user.id });
    });
  });

  it.each([true, false])(
    'shows the file of a permanently deleted Locked photo in a folder no account uses to its account only (put back: %s)',
    async (putBack) => {
      const { ctx, sut, settings, photo, write, check, row, originalPath, user, auth } = await setup();
      settings.putBackFoundFiles = putBack;
      const deleted = async (visibility: AssetVisibility) => {
        const { bytes, sha256 } = photo();
        const at = join(StorageCore.getLibraryFolder(user), `${randomUUID()}.jpg`);
        const values = { ownerId: user.id, originalPath: at, checksum: sha256, visibility };
        const { asset } = await ctx.newAsset({ ...values, checksumAlgorithm: ChecksumAlgorithm.sha256File });
        await db.deleteFrom('asset').where('id', '=', asset.id).execute();
        return { file: await write(randomUUID(), bytes), values };
      };
      const [locked, open] = [await deleted(AssetVisibility.Locked), await deleted(AssetVisibility.Timeline)];
      await expect(check(locked.file, open.file)).resolves.toEqual([]);
      await expect(check(locked.file, open.file)).resolves.toEqual([]);

      const left = await row(locked.file);
      expect(left).toMatchObject({ outcome: 'left', ownerId: user.id });
      await expect(sut.getFile({ user: { id: randomUUID() } } as AuthDto, left.id)).rejects.toThrow('another account');
      await expect(sut.getFile(auth, left.id)).resolves.toBeDefined();
      await expect(row(open.file)).resolves.toMatchObject({ outcome: 'needs', ownerId: null });

      // the same photo uploaded again, not Locked, and lost: the file goes back under it
      const { asset } = await ctx.newAsset({
        ...locked.values,
        visibility: AssetVisibility.Timeline,
        checksumAlgorithm: ChecksumAlgorithm.sha256File,
      });
      settings.putBackFoundFiles = true;
      await expect(check(locked.file)).resolves.toEqual([locked.file]);
      await expect(originalPath(asset.id)).resolves.toBe(locked.file);
    },
  );

  it('puts no other copy back after a person undid one, until that person asks', async () => {
    const { ctx, sut, photo, write, check, row, originalPath, user, auth } = await setup();
    const { bytes, sha256 } = photo();
    const lost = join(StorageCore.getFolderLocation(StorageFolder.Upload, user.id), 'gone', 'IMG_0001.jpg');
    const { asset } = await ctx.newAsset({
      ownerId: user.id,
      originalPath: lost,
      checksum: sha256,
      checksumAlgorithm: ChecksumAlgorithm.sha256File,
    });
    const [one, two] = [await write(user.id, bytes), await write(user.id, bytes)];
    await expect(check(one, two)).resolves.toEqual([one]);
    await expect(originalPath(asset.id)).resolves.toBe(one);

    await sut.undo(auth, (await row(one)).id);
    await expect(check(one, two)).resolves.toEqual([]);

    await expect(originalPath(asset.id)).resolves.toBe(lost);
    await expect(row(one)).resolves.toMatchObject({ outcome: 'left' });
    await expect(row(two)).resolves.toMatchObject({ outcome: 'spare', assetId: asset.id });

    await expect(sut.sortAgain(auth, (await row(one)).id)).resolves.toMatchObject({ outcome: 'back' });
    await expect(originalPath(asset.id)).resolves.toBe(one);
  });

  it('leaves a photo missing after a person’s Undo, also when a search of the drive would find another copy', async () => {
    const { ctx, sut, mediaHealth, asked, cloud, photo, write, check, row, originalPath, user, auth } = await setup();
    const { bytes, sha256 } = photo();
    const lost = join(StorageCore.getFolderLocation(StorageFolder.Upload, user.id), 'gone', 'IMG_0001.jpg');
    const { asset } = await ctx.newAsset({
      ownerId: user.id,
      originalPath: lost,
      checksum: sha256,
      checksumAlgorithm: ChecksumAlgorithm.sha256File,
    });
    const one = await write(user.id, bytes);
    await expect(check(one)).resolves.toEqual([one]);
    await sut.undo(auth, (await row(one)).id);
    // no check has read this one yet: only a search of the drive finds it
    const two = await write(user.id, bytes);

    await mediaHealth.handleFixAsset({ id: asset.id, from: 'check' });
    expect(asked()).toEqual([]);
    await mediaHealth.handleLocateMissing({ userId: user.id, pending: true });
    expect(asked()).toEqual([]);
    expect(cloud.restoreLostOriginal).not.toHaveBeenCalled();
    await expect(originalPath(asset.id)).resolves.toBe(lost);

    // that person's Try again searches, and what it finds goes back
    await mediaHealth.handleFixAsset({ id: asset.id, from: 'person' });
    const [search] = asked();
    expect(search.name).toBe(JobName.MediaHealthLocateMissing);
    await mediaHealth.handleLocateMissing(search.data);
    const [fix] = asked();
    expect(fix).toMatchObject({ name: JobName.MediaHealthFixAsset, data: { id: asset.id, searched: true } });
    await mediaHealth.handleFixAsset(fix.data);
    await expect(originalPath(asset.id)).resolves.not.toBe(lost);
    await expect(readFile((await originalPath(asset.id))!)).resolves.toEqual(bytes);
    await expect(readFile(two)).resolves.toEqual(bytes);
  });

  it.each(['another dated folder', 'where the photo pointed before'])(
    'undoes a put-back after the storage template moved the file to %s, and leaves the file there',
    async (where) => {
      const { ctx, sut, photo, write, check, row, originalPath, user, auth } = await setup();
      const { bytes, sha256 } = photo();
      const library = StorageCore.getLibraryFolder(user);
      const lost = join(library, '2020', 'IMG_0001.jpg');
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        originalPath: lost,
        checksum: sha256,
        checksumAlgorithm: ChecksumAlgorithm.sha256File,
      });
      const file = await write(user.id, bytes);
      await expect(check(file)).resolves.toEqual([file]);
      const id = (await row(file)).id;

      // as a move by the storage template leaves it
      const moved = where === 'another dated folder' ? join(library, '2021', 'IMG_0001.jpg') : lost;
      await write(user.id, bytes, moved);
      await rm(file);
      await db.updateTable('asset').set({ originalPath: moved }).where('id', '=', asset.id).execute();
      await db.updateTable('physical_file').set({ path: moved }).where('path', '=', file).execute();

      await expect(sut.undo(auth, id)).resolves.toMatchObject({ outcome: 'left', path: moved });

      const pointed = await originalPath(asset.id);
      expect(pointed).toBe(moved === lost ? file : lost);
      await expect(stat(pointed!)).rejects.toThrow('ENOENT');
      await expect(readFile(moved)).resolves.toEqual(bytes);
      await expect(row(file)).resolves.toBeUndefined();
      // and it stays undone, until that person asks
      await expect(check(moved)).resolves.toEqual([]);
      await expect(originalPath(asset.id)).resolves.toBe(pointed);
      await expect(sut.sortAgain(auth, (await row(moved)).id)).resolves.toMatchObject({ outcome: 'back' });
      await expect(originalPath(asset.id)).resolves.toBe(moved);
    },
  );

  it.each([false, true])('can be undone again when an Undo was not recorded (moved since: %s)', async (isMoved) => {
    const { ctx, sut, found, photo, write, check, row, originalPath, user, auth } = await setup();
    const { bytes, sha256 } = photo();
    const library = StorageCore.getLibraryFolder(user);
    const lost = join(library, '2020', 'IMG_0001.jpg');
    const { asset } = await ctx.newAsset({
      ownerId: user.id,
      originalPath: lost,
      checksum: sha256,
      checksumAlgorithm: ChecksumAlgorithm.sha256File,
    });
    const file = await write(user.id, bytes);
    await check(file);
    const { id } = await row(file);
    let now = file;
    if (isMoved) {
      now = join(library, '2021', 'IMG_0001.jpg');
      await write(user.id, bytes, now);
      await rm(file);
      await db.updateTable('asset').set({ originalPath: now }).where('id', '=', asset.id).execute();
      await db.updateTable('physical_file').set({ path: now }).where('path', '=', file).execute();
    }

    vi.spyOn(found, 'upsert').mockRejectedValueOnce(new Error('connection lost'));
    await expect(sut.undo(auth, id)).rejects.toThrow('connection lost');
    await expect(originalPath(asset.id)).resolves.toBe(now);
    await expect(row(file)).resolves.toMatchObject({ outcome: 'back' });

    await expect(sut.undo(auth, id)).resolves.toMatchObject({ outcome: 'left', path: now });
    await expect(originalPath(asset.id)).resolves.toBe(lost);
  });

  it.each([
    ['another account’s folder', 'missing'],
    ['another account’s folder', 'Locked'],
    ['a folder no account uses', 'missing'],
    ['a folder no account uses', 'Locked'],
  ])(
    'shows a file in %s only to the account whose %s photo it is while putting back is switched off',
    async (folder, kind) => {
      const { ctx, sut, settings, jobs, photo, write, check, row, originalPath, user } = await setup();
      settings.putBackFoundFiles = false;
      const { user: owner } = await ctx.newUser();
      const { bytes, sha256 } = photo();
      const lost = join(StorageCore.getLibraryFolder(owner), 'IMG_0001.jpg');
      const { asset } = await ctx.newAsset({
        ownerId: owner.id,
        originalPath: lost,
        checksum: sha256,
        checksumAlgorithm: ChecksumAlgorithm.sha256File,
        ...(kind === 'Locked' && { visibility: AssetVisibility.Locked }),
      });
      const file = await write(folder === 'a folder no account uses' ? randomUUID() : user.id, bytes);

      await expect(check(file)).resolves.toEqual([]);

      const waiting = await row(file);
      expect(waiting).toMatchObject({ outcome: 'needs', reason: 'asked', ownerId: owner.id });
      await expect(sut.getFile({ user: { id: user.id } } as AuthDto, waiting.id)).rejects.toThrow('another account');
      await expect(sut.getFile({ user: { id: owner.id } } as AuthDto, waiting.id)).resolves.toBeDefined();
      await expect(originalPath(asset.id)).resolves.toBe(lost);
      await expect(readFile(file)).resolves.toEqual(bytes);
      expect(jobs.queue).not.toHaveBeenCalled();
      await expect(db.selectFrom('asset').select('id').where('ownerId', '=', user.id).execute()).resolves.toEqual([]);
    },
  );

  it.each([
    ['are the ones recorded', true, ChecksumAlgorithm.sha256File, true],
    ['still open but are not the ones recorded', false, ChecksumAlgorithm.sha256File, false],
    ['cannot be told from what is recorded', true, ChecksumAlgorithm.sha1Path, false],
  ])('clears a changed-contents report only when proven: the contents %s', async (_, same, algorithm, cleared) => {
    const { ctx, mediaHealth, photo, write, user } = await setup();
    const { bytes, sha256 } = photo();
    const originalPath = await write(user.id, same ? bytes : randomBytes(64));
    const values = { ownerId: user.id, checksumAlgorithm: algorithm };
    const { asset } = await ctx.newAsset({ ...values, originalPath, checksum: sha256 });
    const { asset: other } = await ctx.newAsset({ ...values, originalPath: `/${randomUUID()}.jpg` });
    const report = (assetId: string, path: string, type = IntegrityReport.ChecksumFail) =>
      ctx.get(IntegrityRepository).create({ type, assetId, path });
    await report(asset.id, originalPath);
    // about where the photo was before, about something else, and about another photo
    const before = await report(asset.id, `/${randomUUID()}.jpg`);
    const missing = await report(asset.id, originalPath, IntegrityReport.MissingFile);
    const others = await report(other.id, other.originalPath);

    await mediaHealth.handleFixAsset({ id: asset.id, from: 'check' });

    const left = await db
      .selectFrom('integrity_report')
      .select('id')
      .where('assetId', 'in', [asset.id, other.id])
      .execute();
    expect(left).toHaveLength(cleared ? 3 : 4);
    expect(left.map(({ id }) => id)).toEqual(expect.arrayContaining([before.id, missing.id, others.id]));
  });

  describe('Undo once the photo shares its file with another account’s photo', () => {
    // FL-2465: it says why, and never whose photo or which one
    const sharedRefusal = { message: 'Another photo uses the same file', code: 'original_shared' };
    const arrange = async (kind: 'back' | 'added') => {
      const context = await setup();
      const { ctx, photo, write, check, row, user } = context;
      const { bytes, sha256 } = photo();
      const { user: other } = await ctx.newUser();
      if (kind === 'back') {
        await ctx.newAsset({
          ownerId: user.id,
          originalPath: join(StorageCore.getLibraryFolder(user), 'gone', 'IMG_0001.jpg'),
          checksum: sha256,
          checksumAlgorithm: ChecksumAlgorithm.sha256File,
        });
      }
      const file = await write(user.id, bytes);
      await expect(check(file)).resolves.toEqual([file]);
      const found = await row(file);
      expect(found.outcome).toBe(kind);
      // the other account's own photo of it, with its own file
      const path = await write(other.id, bytes);
      const { asset: theirs } = await ctx.newAsset({
        ownerId: other.id,
        originalPath: path,
        checksum: sha256,
        checksumAlgorithm: ChecksumAlgorithm.sha256File,
      });
      await ctx.newExif({ assetId: theirs.id, fileSizeInByte: bytes.length });
      const kept = await ctx.get(PhysicalFileRepository).ensureOriginalPhysicalFile(theirs.id);
      const link = (assetId: string, ownPath: string, keptAssetId: string, to: { id: string; path: string }) =>
        new IdenticalFilesRepository(db).linkToKept({
          runId: randomUUID(),
          assetId,
          ownPath,
          keptAssetId,
          kept: to,
          content: { sha256, sizeInBytes: bytes.length },
          unchanged: () => Promise.resolve(true),
        });
      const state = (ids: string[]) =>
        db
          .selectFrom('asset')
          .leftJoin('physical_file', 'physical_file.id', 'asset.physicalOriginalFileId')
          .select([
            'asset.id',
            'asset.originalPath',
            'asset.status',
            'physical_file.id as fileId',
            'physical_file.path',
          ])
          .where('asset.id', 'in', ids)
          .orderBy('asset.id')
          .execute();
      return { ...context, bytes, sha256, file, found, theirs, kept: kept!, link, state, mine: found.assetId! };
    };

    it.each(['back', 'added'] as const)('is refused when the photo uses that account’s file (%s)', async (kind) => {
      const { sut, auth, row, bytes, file, found, mine, theirs, kept, link, state } = await arrange(kind);
      await expect(link(mine, file, theirs.id, kept)).resolves.toEqual(expect.any(String));
      await rm(file);
      const before = await state([mine, theirs.id]);
      expect(before.map(({ originalPath }) => originalPath)).toEqual([kept.path, kept.path]);

      const refusal = await sut.undo(auth, found.id).catch((error: unknown) => error);
      expect((refusal as ConflictException).getResponse()).toEqual(sharedRefusal);

      await expect(state([mine, theirs.id])).resolves.toEqual(before);
      await expect(readFile(before[0].originalPath)).resolves.toEqual(bytes);
      await expect(row(kept.path)).resolves.toBeUndefined();
      await expect(row(file)).resolves.toMatchObject({ outcome: kind });
    });

    it.each(['back', 'added'] as const)(
      'is refused when that account’s photo uses the found file (%s)',
      async (kind) => {
        const { ctx, sut, auth, row, bytes, sha256, file, found, mine, theirs, kept, link, state } =
          await arrange(kind);
        const [own] = await state([mine]);
        await ctx.get(AssetChecksumRepository).recordAssetChecksums({
          assetId: theirs.id,
          sha1: createHash('sha1').update(bytes).digest(),
          sha256,
          sizeInBytes: bytes.length,
          path: kept.path,
          source: 'integrity',
        });
        await expect(link(theirs.id, kept.path, mine, { id: own.fileId!, path: file })).resolves.toEqual(
          expect.any(String),
        );
        const before = await state([mine, theirs.id]);
        expect(before.map(({ originalPath }) => originalPath)).toEqual([file, file]);

        const refusal = await sut.undo(auth, found.id).catch((error: unknown) => error);
        expect((refusal as ConflictException).getResponse()).toEqual(sharedRefusal);

        await expect(state([mine, theirs.id])).resolves.toEqual(before);
        await expect(readFile(file)).resolves.toEqual(bytes);
        await expect(row(file)).resolves.toMatchObject({ outcome: kind });
      },
    );
  });

  it('leaves a damaged photo as it is after a person’s Undo, also when its fix was waiting to try again', async () => {
    const { ctx, mediaHealth, integrity, jobs, asked, photo, write, originalPath, user } = await setup();
    const auth = { user: { id: user.id, name: 'Ann' }, session: { hasElevatedPermission: false } } as AuthDto;
    const { bytes, sha256 } = photo();
    const damaged = await write(user.id, randomBytes(64));
    const good = await write(user.id, bytes);
    const { asset } = await ctx.newAsset({
      ownerId: user.id,
      originalPath: damaged,
      originalFileName: 'IMG_0001.jpg',
      checksum: sha256,
      checksumAlgorithm: ChecksumAlgorithm.sha256File,
    });
    await ctx.get(MediaHealthRepository).upsertFinding({
      runId: null,
      assetId: asset.id,
      category: MediaHealthCategory.Corrupt,
      status: MediaHealthStatus.CorruptConfirmed,
      severity: MediaHealthSeverity.Critical,
      originalPath: damaged,
      originalFileName: 'IMG_0001.jpg',
      evidence: {},
      resolution: { reuploadRecommended: true },
      checkedAt: new Date(),
    });
    const opens = async ({ path }: { path: string }) => {
      const file = await readFile(path).catch(() => null);
      return file?.equals(bytes)
        ? { status: 'healthy' }
        : { status: file ? 'corrupt' : 'missing', reason: file ? 'decode_failed' : 'missing' };
    };
    // the found file takes the damaged one's place while the fix is looking at it
    integrity.validate.mockImplementationOnce(async () => {
      integrity.validate.mockImplementation(opens);
      await mediaHealth.handlePutBackUpload({ id: asset.id, path: good, keepSource: true });
      return { status: 'transient', reason: 'source_changed' };
    });
    await mediaHealth.handleFixAsset({ id: asset.id, from: 'check' });
    const retry = jobs.queue.mock.calls
      .map(([job]) => job as { name: JobName; data: never })
      .find(({ name }) => name === JobName.MediaHealthFixAsset);
    expect(retry).toMatchObject({ data: { attempt: 1, startedAt: expect.any(String) } });
    const repaired = await originalPath(asset.id);
    await expect(readFile(repaired!)).resolves.toEqual(bytes);

    const [{ id }] = await ctx.get(MediaHealthRepository).getFindingsForAsset(asset.id);
    await mediaHealth.undoFileProblemFix(auth, id);
    const undone = await originalPath(asset.id);
    expect(undone).not.toBe(repaired);
    asked();

    await mediaHealth.handleFixAsset(retry!.data);
    expect(asked()).toEqual([]);
    await expect(originalPath(asset.id)).resolves.toBe(undone);

    // that person's own Try again still looks for it
    jobs.queue.mockClear();
    await mediaHealth.tryFileProblemAgain(auth, id);
    const again = jobs.queue.mock.calls.map(([job]) => job as { data: never })[0];
    await mediaHealth.handleFixAsset(again.data);
    expect(asked()).toEqual([{ name: JobName.MediaHealthLocateMissing, data: { userId: user.id, pending: true } }]);
  });
});
