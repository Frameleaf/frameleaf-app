import { createPostgres } from '@frameleaf/sql-tools';
import { Kysely, sql } from 'kysely';
import { PostgresJSDialect } from 'kysely-postgres-js';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { StorageCore } from 'src/cores/storage.core.js';
import { AssetFileType, AssetLockReason, AssetVisibility } from 'src/enum.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { LockedEncryptionRepository } from 'src/repositories/locked-encryption.repository.js';
import { LOCKED_PATH_BUSY, LockedFileRepository } from 'src/repositories/locked-file.repository.js';
import { LockedKeyRepository } from 'src/repositories/locked-key.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { LOCKED_TEMP_NAME } from 'src/utils/locked-backup.js';
import { LIBRARY_CARE_FOLDER } from 'src/utils/media-health-roots.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

/** FL-721 Task 5: the Locked file registry and the database side of the seal and unseal jobs. */

let db: Kysely<DB>;
let media: string;

const setup = () => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const sut = new LockedFileRepository(db, new LockedKeyRepository(), new LockedEncryptionRepository(db));
  return { ctx, sut, assets: ctx.get(AssetRepository) };
};

const turnOn = (userId: string, status: 'encrypting' | 'on' | 'decrypting' = 'on') =>
  db
    .insertInto('locked_encryption')
    .values({ userId, mode: 'pin', status, recoveryKeyCreatedAt: new Date() })
    .execute();

const lockRow = (assetId: string) =>
  db.selectFrom('asset_lock').select(['assetId', 'pendingUnlockAt']).where('assetId', '=', assetId).executeTakeFirst();

beforeAll(async () => {
  db = await getKyselyDB();
  media = await fs.mkdtemp(join(tmpdir(), 'locked-file-'));
  StorageCore.setMediaLocation(media);
});

afterAll(async () => {
  await fs.rm(media, { recursive: true, force: true });
  await db?.destroy();
});

describe(LockedFileRepository.name, () => {
  describe('filesOf', () => {
    it('lists the original, 3 asset_file rows, a develop revision and a video edit version: 6 paths', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const original = `/media/${randomUUID()}/IMG_0001.jpg`;
      const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: original });
      const thumbnail = `/media/${asset.id}_thumbnail.webp`;
      const preview = `/media/${asset.id}_preview.jpeg`;
      const sidecar = `${original}.xmp`;
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Thumbnail, path: thumbnail });
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: preview });
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Sidecar, path: sidecar });
      const master = `/media/${asset.id}-develop-1.jpg`;
      await sql`INSERT INTO public.asset_develop_revision ("assetId", "ownerId", revision, recipe, "masterPath")
        VALUES (${asset.id}::uuid, ${user.id}::uuid, 1, ${{ version: 3 }}::jsonb, ${master})`.execute(db);
      const extra = `/media/${asset.id}-edit.mp4`;
      await sql`INSERT INTO public.video_edit_version ("assetId", "ownerId", purpose, recipe, "sourceChecksum", "sourcePath", files)
        VALUES (${asset.id}::uuid, ${user.id}::uuid, 'save', '[]'::jsonb, ${Buffer.alloc(32, 7)}, ${original},
          ${JSON.stringify([{ path: extra }])}::text::jsonb)`.execute(db);

      const files = await sut.filesOf(asset.id);

      expect(files.map(({ path }) => path).toSorted()).toEqual(
        [original, thumbnail, preview, sidecar, master, extra].toSorted(),
      );
      expect(files.find(({ path }) => path === original)).toMatchObject({ kind: 'original', table: 'asset' });
      expect(files.find(({ path }) => path === thumbnail)).toMatchObject({ kind: 'thumbnail', table: 'asset_file' });
      expect(files.find(({ path }) => path === sidecar)).toMatchObject({ kind: 'sidecar', table: 'asset_file' });
      expect(files.find(({ path }) => path === master)).toMatchObject({ table: 'asset_develop_revision' });
      expect(files.find(({ path }) => path === extra)).toMatchObject({ table: 'video_edit_version' });
    });

    it('reads the kept paths Library care records of the photo, and which of them something else names (FL-1364)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const care = `/media/${randomUUID()}/.library-care`;
      const original = `${care}/${randomUUID()}.jpg`;
      const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: original });
      const { asset: other } = await ctx.newAsset({ ownerId: user.id });
      const damaged = `${care}/${asset.id}-1.damaged.jpg`;
      const changed = `${care}/${asset.id}-2.changed.jpg`;
      const orphan = `${care}/${asset.id}-repaired.jpg`;
      const theirs = `${care}/${asset.id}-theirs.jpg`;
      const theirThumbnail = `${care}/${asset.id}-thumb.webp`;
      await ctx.newAssetFile({ assetId: other.id, type: AssetFileType.Thumbnail, path: theirThumbnail });
      await sql`UPDATE public.asset SET "originalPath" = ${theirs} WHERE id = ${other.id}::uuid`.execute(db);
      const finding = async (
        assetId: string,
        category: string,
        retainedPath: string | null,
        undos: Record<string, unknown>[],
      ) => {
        const { rows } = await sql<{ id: string }>`
          INSERT INTO public.asset_health ("assetId", category, status, severity, "originalPath", "originalFileName",
            evidence, resolution, "checkedAt")
          VALUES (${assetId}::uuid, ${category}, 'resolved', 'info', ${original}, 'IMG_0001.jpg',
            ${JSON.stringify(retainedPath ? { retainedPath } : {})}::text::jsonb, '{}'::jsonb, now())
          RETURNING id`.execute(db);
        for (const undo of undos) {
          await sql`INSERT INTO public.asset_health_step ("healthId", "assetId", step, outcome, undo)
            VALUES (${rows[0].id}::uuid, ${assetId}::uuid, 'fix', 'ok', ${JSON.stringify(undo)}::text::jsonb)`.execute(
            db,
          );
        }
      };
      await finding(asset.id, 'corrupt', damaged, [
        { kind: 'repair', previousPath: damaged, originalPath: orphan },
        // a path outside Library care that the photo used right after a fix is not a kept file
        { kind: 'relink', previousPath: theirs, originalPath: `/media/${randomUUID()}/elsewhere.jpg` },
        { kind: 'restore', previousPath: original, originalPath: original, retainedPath: changed },
        { kind: 'relink', previousPath: 'relative.jpg', originalPath: original, retainedPath: theirThumbnail },
      ]);
      // another photo's findings are its own
      const otherDamaged = `${care}/${other.id}.damaged.jpg`;
      await finding(other.id, 'corrupt', otherDamaged, []);
      const trashed = `${care}/${asset.id}-trashed.jpg`;
      await sql`INSERT INTO public.physical_file_trash (checksum, "originalFileName", path, "sizeInBytes")
        VALUES (${Buffer.alloc(32, 2)}, 'IMG_0001.jpg', ${trashed}, 1)`.execute(db);

      // what the records name, unchecked (an `originalPath` only inside Library care)
      expect((await sut.recordedKeptPaths(asset.id)).toSorted()).toEqual(
        [damaged, orphan, theirs, original, changed, 'relative.jpg', theirThumbnail].toSorted(),
      );
      // of those, what something else names: never the photo's to seal
      const taken = await db
        .transaction()
        .execute((trx) =>
          sut.keptPathsTaken(asset.id, [damaged, changed, orphan, theirs, theirThumbnail, otherDamaged, trashed], trx),
        );
      expect([...taken].toSorted()).toEqual([theirs, theirThumbnail, otherDamaged, trashed].toSorted());
    });

    it('is empty for an asset that does not exist', async () => {
      const { sut } = setup();
      await expect(sut.filesOf(randomUUID())).resolves.toEqual([]);
    });
  });

  describe('encryptedSetOwner', () => {
    it('is the owner only for their own Locked item while their encryption has a row', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset: locked } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });
      const { asset: open } = await ctx.newAsset({ ownerId: user.id });

      await expect(sut.encryptedSetOwner(locked.id)).resolves.toBeNull();
      await turnOn(user.id);
      await expect(sut.encryptedSetOwner(locked.id)).resolves.toBe(user.id);
      await expect(sut.encryptedSetOwner(open.id)).resolves.toBeNull();
    });

    it('read-only source assets are never in the set (libraryId IS NOT NULL)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      await turnOn(user.id);
      const libraryId = randomUUID();
      await sql`INSERT INTO public.library (id, name, "ownerId", "importPaths", "exclusionPatterns")
        VALUES (${libraryId}::uuid, 'Read-only', ${user.id}::uuid, '{}', '{}')`.execute(db);
      const { asset } = await ctx.newAsset({ ownerId: user.id, libraryId, visibility: AssetVisibility.Locked });

      await expect(sut.encryptedSetOwner(asset.id)).resolves.toBeNull();
      await expect(sut.isReadOnlySource(asset.id)).resolves.toBe(true);
      await expect(sut.getSealState(asset.id)).resolves.toMatchObject({ encryptable: false, locked: true });
    });
  });

  describe('unlock marks pendingUnlockAt (spec §7.3)', () => {
    it('keeps the lock row of an encrypted item until finishPendingUnlock, and deletes it otherwise', async () => {
      const { ctx, sut, assets } = setup();
      const { user } = await ctx.newUser();
      const { user: other } = await ctx.newUser();
      await turnOn(user.id);
      const { asset: encrypted } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });
      const { asset: plain } = await ctx.newAsset({ ownerId: other.id, visibility: AssetVisibility.Locked });

      const unlocked = await assets.unlock([encrypted.id, plain.id]);

      expect(unlocked.map(({ assetId }) => assetId).toSorted()).toEqual([encrypted.id, plain.id].toSorted());
      expect(await lockRow(plain.id)).toBeUndefined();
      expect((await lockRow(encrypted.id))?.pendingUnlockAt).toBeInstanceOf(Date);
      await expect(sut.encryptedSetOwner(encrypted.id)).resolves.toBeNull();
      await expect(assets.getLockedEncryptionItems([encrypted.id])).resolves.toEqual([
        { id: encrypted.id, ownerId: user.id, pending: true, mode: 'pin' },
      ]);

      await expect(sut.finishPendingUnlock(encrypted.id)).resolves.toBe(true);
      expect(await lockRow(encrypted.id)).toBeUndefined();
      await expect(sut.finishPendingUnlock(encrypted.id)).resolves.toBe(false);
    });

    it('locking an item again while it is pending keeps it Locked and reports it as locked', async () => {
      const { ctx, sut, assets } = setup();
      const { user } = await ctx.newUser();
      await turnOn(user.id);
      const { asset } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });
      await assets.unlock([asset.id]);

      await expect(assets.lock([asset.id], AssetLockReason.Marked, user.id)).resolves.toContain(asset.id);

      expect((await lockRow(asset.id))?.pendingUnlockAt).toBeNull();
      await expect(sut.finishPendingUnlock(asset.id)).resolves.toBe(false);
      expect(await lockRow(asset.id)).toBeDefined();
    });

    it('a stack that locks around an item on its way out keeps it Locked', async () => {
      const { ctx, sut, assets } = setup();
      const { user } = await ctx.newUser();
      await turnOn(user.id);
      const { asset: leaving } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });
      const { asset: other } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newStack({ ownerId: user.id }, [leaving.id, other.id]);
      await db
        .updateTable('asset_lock')
        .set({ pendingUnlockAt: new Date() })
        .where('assetId', '=', leaving.id)
        .execute();

      await assets.lock([other.id], AssetLockReason.Marked, user.id);

      expect((await lockRow(leaving.id))?.pendingUnlockAt).toBeNull();
      await expect(sut.finishPendingUnlock(leaving.id)).resolves.toBe(false);
    });
  });

  describe('unshareOriginal (spec §6.1)', () => {
    const storedFile = async () => {
      const path = join(media, 'library', randomUUID(), 'shared.jpg');
      await fs.mkdir(join(path, '..'), { recursive: true });
      const bytes = randomBytes(5000);
      await fs.writeFile(path, bytes);
      return { path, bytes };
    };

    it('copies an original another user reads to the owner’s own path; the other file stays byte-identical', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { user: other } = await ctx.newUser();
      await turnOn(user.id);
      const { path, bytes } = await storedFile();
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        originalPath: path,
        visibility: AssetVisibility.Locked,
      });
      const { asset: theirs } = await ctx.newAsset({ ownerId: other.id, originalPath: path });

      await expect(sut.plainReaders(asset.id, path)).resolves.toEqual([theirs.id]);
      await expect(sut.unshareOriginal(asset.id)).resolves.toBe(true);

      const moved = await db
        .selectFrom('asset')
        .select(['originalPath', 'physicalOriginalFileId', 'libraryPath'])
        .where('id', '=', asset.id)
        .executeTakeFirstOrThrow();
      expect(moved.originalPath).not.toBe(path);
      expect(moved.originalPath.startsWith(join(media, 'upload', user.id))).toBe(true);
      expect(moved.libraryPath).toBe(path);
      expect((await fs.readFile(moved.originalPath)).equals(bytes)).toBe(true);
      const physical = await db
        .selectFrom('physical_file')
        .select(['path', 'canonicalAssetId'])
        .where('id', '=', moved.physicalOriginalFileId!)
        .executeTakeFirstOrThrow();
      expect(physical).toEqual({ path: moved.originalPath, canonicalAssetId: asset.id });
      // the other asset and its file are untouched
      const kept = await db
        .selectFrom('asset')
        .select('originalPath')
        .where('id', '=', theirs.id)
        .executeTakeFirstOrThrow();
      expect(kept.originalPath).toBe(path);
      expect((await fs.readFile(path)).equals(bytes)).toBe(true);
      // nothing is shared any more
      await expect(sut.unshareOriginal(asset.id)).resolves.toBe(false);
    });

    it('writes the copy under a .fllk.tmp name beside the shared file until the repoint commits (M5)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { user: other } = await ctx.newUser();
      await turnOn(user.id);
      const { path, bytes } = await storedFile();
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        originalPath: path,
        visibility: AssetVisibility.Locked,
      });
      await ctx.newAsset({ ownerId: other.id, originalPath: path });
      const target = join(media, 'upload', user.id, 'aa', 'bb', `${randomUUID()}.jpg`);
      let staged = '';

      const moved = await sut.copyAndRepoint(
        asset.id,
        { path, kind: 'original', table: 'asset' },
        target,
        async (to) => {
          staged = to;
          await fs.writeFile(to, bytes, { flag: 'wx' });
          // a crash now leaves only a file the start-up sweep removes: named after a path the registry lists
          expect(LOCKED_TEMP_NAME.exec(basename(to))?.[1]).toBe(basename(path));
          expect(dirname(to)).toBe(dirname(path));
          await expect(fs.stat(target)).rejects.toThrow();
        },
      );

      expect(moved).toBe(true);
      expect((await fs.readFile(target)).equals(bytes)).toBe(true);
      await expect(fs.stat(staged)).rejects.toThrow();
      const row = await db
        .selectFrom('asset')
        .select('originalPath')
        .where('id', '=', asset.id)
        .executeTakeFirstOrThrow();
      expect(row.originalPath).toBe(target);
    });

    it('leaves neither the copy nor its staging file when the repoint does not happen (M5)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { path, bytes } = await storedFile();
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        originalPath: path,
        visibility: AssetVisibility.Locked,
      });
      const target = join(media, 'upload', user.id, 'cc', 'dd', `${randomUUID()}.jpg`);
      let staged = '';

      // the asset no longer names that path: nothing moves
      const moved = await sut.copyAndRepoint(
        asset.id,
        { path: `${path}.elsewhere`, kind: 'original', table: 'asset' },
        target,
        async (to) => {
          staged = to;
          await fs.writeFile(to, bytes, { flag: 'wx' });
        },
      );

      expect(moved).toBe(false);
      await expect(fs.stat(staged)).rejects.toThrow();
      await expect(fs.stat(target)).rejects.toThrow();
    });

    it('does not un-share for a partner copy, which follows the owner’s file', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();
      await turnOn(user.id);
      const { path } = await storedFile();
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        originalPath: path,
        visibility: AssetVisibility.Locked,
      });
      const { asset: copy } = await ctx.newAsset({ ownerId: partner.id, originalPath: path });
      await sql`INSERT INTO public.asset_origin ("assetId", "ownerId", "partnerSharedById", "rootOwnerId", "sourceAssetId")
        VALUES (${copy.id}::uuid, ${partner.id}::uuid, ${user.id}::uuid, ${user.id}::uuid, ${asset.id}::uuid)`.execute(
        db,
      );

      await expect(sut.plainReaders(asset.id, path)).resolves.toEqual([]);
      await expect(sut.unshareOriginal(asset.id)).resolves.toBe(false);
      await expect(sut.encryptedSetOwner(copy.id)).resolves.toBeNull();
      await expect(sut.getSealState(copy.id)).resolves.toMatchObject({ partnerCopy: true });
    });

    it('does not un-share between two of the same person’s encrypted Locked items', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      await turnOn(user.id);
      const { path } = await storedFile();
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        originalPath: path,
        visibility: AssetVisibility.Locked,
      });
      const { asset: twin } = await ctx.newAsset({
        ownerId: user.id,
        originalPath: path,
        visibility: AssetVisibility.Locked,
      });

      await expect(sut.unshareOriginal(asset.id)).resolves.toBe(false);
      // an unlock of one of them must not decrypt what the other still reads encrypted
      await expect(sut.sealedReaders(asset.id, path)).resolves.toEqual([twin.id]);
    });
  });

  describe('partnerRecipients', () => {
    it('lists the partners the owner shares with that have a key file', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();
      const { user: unkeyed } = await ctx.newUser();
      await ctx.newPartner({ sharedById: user.id, sharedWithId: partner.id });
      await ctx.newPartner({ sharedById: user.id, sharedWithId: unkeyed.id });
      const publicKey = randomBytes(32);
      await new LockedKeyRepository().write({
        format: 'frameleaf-locked-key/1',
        userId: partner.id,
        label: 'Partner',
        publicKey: publicKey.toString('base64'),
        mode: 'pin',
        encrypting: false,
        wraps: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      await expect(sut.partnerRecipients(user.id)).resolves.toEqual([{ userId: partner.id, publicKey }]);
    });

    it("leaves a child's guardians out of the child's Locked keys (FL-2023)", async () => {
      const { ctx, sut } = setup();
      const repository = new LockedEncryptionRepository(db);
      const { user: child } = await ctx.newUser();
      const { user: guardian } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();
      await ctx.newPartner({ sharedById: child.id, sharedWithId: guardian.id });
      await ctx.newPartner({ sharedById: child.id, sharedWithId: partner.id });
      await sql`insert into "user_guardian" ("childId", "guardianId") values (${child.id}, ${guardian.id})`.execute(db);
      await turnOn(child.id);

      await expect(sut.getPartnerIds(child.id)).resolves.toEqual([partner.id]);
      await expect(repository.getOwnersSharingWith(guardian.id)).resolves.toEqual([]);
      await expect(repository.getOwnersSharingWith(partner.id)).resolves.toEqual([child.id]);
    });
  });

  describe('getOwnersSharingWith (Task 8)', () => {
    it('lists the people with encryption on who share their library with the partner', async () => {
      const { ctx } = setup();
      const repository = new LockedEncryptionRepository(db);
      const { user: partner } = await ctx.newUser();
      const { user: encrypted } = await ctx.newUser();
      const { user: plain } = await ctx.newUser();
      const { user: sharedWith } = await ctx.newUser();
      await ctx.newPartner({ sharedById: encrypted.id, sharedWithId: partner.id });
      await ctx.newPartner({ sharedById: plain.id, sharedWithId: partner.id });
      // the other direction: the partner shares with someone who encrypts
      await ctx.newPartner({ sharedById: partner.id, sharedWithId: sharedWith.id });
      await turnOn(encrypted.id);
      await turnOn(sharedWith.id, 'decrypting');

      await expect(repository.getOwnersSharingWith(partner.id)).resolves.toEqual([encrypted.id]);
      await expect(repository.getOwnersSharingWith(sharedWith.id)).resolves.toEqual([]);
    });
  });

  describe('withFileLock (fix round 1, C1 and I3)', () => {
    it('lets one job at a time replace a path; the second is told it is busy', async () => {
      const { sut } = setup();
      const path = `/media/${randomUUID()}/shared.jpg`;
      const ownerId = randomUUID();
      let release!: () => void;
      const holding = new Promise<void>((resolve) => (release = resolve));
      let entered!: () => void;
      const inside = new Promise<void>((resolve) => (entered = resolve));

      const first = sut.withFileLock(path, ownerId, async () => {
        entered();
        await holding;
        return 'first';
      });
      await inside;
      await expect(sut.withFileLock(path, ownerId, () => Promise.resolve('second'))).resolves.toBe(LOCKED_PATH_BUSY);
      await expect(sut.withFileLock(`${path}.other`, ownerId, () => Promise.resolve('other'))).resolves.toBe('other');
      release();
      await expect(first).resolves.toBe('first');
      await expect(sut.withFileLock(path, ownerId, () => Promise.resolve('again'))).resolves.toBe('again');
    });

    it('a replacement uses exactly one connection: it completes on a pool of one (N1)', async () => {
      const { ctx } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });
      const url = new URL(process.env.FRAMELEAF_TEST_POSTGRES_URL!);
      url.pathname = `/${(await sql<{ name: string }>`select current_database() as name`.execute(db)).rows[0].name}`;
      const single = new Kysely<DB>({
        dialect: new PostgresJSDialect({
          postgres: createPostgres({ connection: { connectionType: 'url', url: url.href }, maxConnections: 1 }),
        }),
      });
      try {
        const sut = new LockedFileRepository(single, new LockedKeyRepository(), new LockedEncryptionRepository(single));
        const run = sut.withFileLock(`/media/${randomUUID()}.jpg`, user.id, (commit) =>
          commit((trx) => sut.getSealState(asset.id, trx)),
        );
        const timeout = new Promise<'deadlock'>((resolve) => setTimeout(() => resolve('deadlock'), 10_000));
        await expect(Promise.race([run, timeout])).resolves.toMatchObject({ id: asset.id, locked: true });
      } finally {
        await single.destroy();
      }
    });

    it('a rename step waits while turning off or an unlock holds the per-user lock exclusively', async () => {
      const { ctx, sut } = setup();
      const database = ctx.get(DatabaseRepository);
      const ownerId = randomUUID();
      const order: string[] = [];
      let release!: () => void;
      const holding = new Promise<void>((resolve) => (release = resolve));
      let entered!: () => void;
      const inside = new Promise<void>((resolve) => (entered = resolve));

      const exclusive = database.withLockedKeyFileLock(ownerId, async () => {
        entered();
        await holding;
        order.push('finish');
      });
      await inside;
      const rename = sut.withFileLock(`/media/${randomUUID()}.jpg`, ownerId, (commit) =>
        commit(() => {
          order.push('rename');
          return Promise.resolve();
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(order).toEqual([]);
      release();
      await Promise.all([exclusive, rename]);
      expect(order).toEqual(['finish', 'rename']);
    });
  });

  describe('LockedEncryptionRepository.getUnlockedFilePaths (FL-721 backups)', () => {
    it('lists the files of the person’s own items that are not Locked, on storage Frameleaf owns', async () => {
      const { ctx, assets } = setup();
      const { user } = await ctx.newUser();
      const { user: other } = await ctx.newUser();
      const left = `/media/${randomUUID()}/left.jpg`;
      const { asset: unlocked } = await ctx.newAsset({ ownerId: user.id, originalPath: left });
      const thumbnail = `/media/${unlocked.id}_thumbnail.webp`;
      await ctx.newAssetFile({ assetId: unlocked.id, type: AssetFileType.Thumbnail, path: thumbnail });
      const { asset: locked } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });
      await assets.lock([locked.id], AssetLockReason.Marked, user.id);
      const libraryId = randomUUID();
      await sql`INSERT INTO public.library (id, name, "ownerId", "importPaths", "exclusionPatterns")
        VALUES (${libraryId}::uuid, 'Read-only', ${user.id}::uuid, '{}', '{}')`.execute(db);
      const { asset: external } = await ctx.newAsset({ ownerId: user.id, libraryId });
      const { asset: theirs } = await ctx.newAsset({ ownerId: other.id });

      const paths = await new LockedEncryptionRepository(db).getUnlockedFilePaths(user.id);

      expect(paths.toSorted()).toEqual([left, thumbnail].toSorted());
      expect(paths).not.toContain(locked.originalPath);
      expect(paths).not.toContain(external.originalPath);
      expect(paths).not.toContain(theirs.originalPath);
    });

    it('adds the paths Library care records only inside the owner’s own folders, in normal form (FL-1364)', async () => {
      const { ctx } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const upload = join(media, 'upload', user.id);
      // gone from disk: still cleaned beside
      const kept = join(upload, 'ab', 'cd', LIBRARY_CARE_FOLDER, `${asset.id}-1.damaged.jpg`);
      const outside = `/srv/elsewhere/${randomUUID()}.jpg`;
      const crooked = `${upload}/x/../${randomUUID()}.jpg`;
      const { rows } = await sql<{ id: string }>`
        INSERT INTO public.asset_health ("assetId", category, status, severity, "originalPath", "originalFileName",
          evidence, resolution, "checkedAt")
        VALUES (${asset.id}::uuid, 'corrupt', 'resolved', 'info', ${asset.originalPath}, 'x.jpg',
          ${JSON.stringify({ retainedPath: kept })}::text::jsonb, '{}'::jsonb, now())
        RETURNING id`.execute(db);
      for (const previousPath of [outside, crooked]) {
        await sql`INSERT INTO public.asset_health_step ("healthId", "assetId", step, outcome, undo)
          VALUES (${rows[0].id}::uuid, ${asset.id}::uuid, 'put-back', 'ok',
            ${JSON.stringify({ kind: 'relink', previousPath, originalPath: asset.originalPath })}::text::jsonb)`.execute(
          db,
        );
      }

      const paths = await new LockedEncryptionRepository(db).getUnlockedFilePaths(user.id);

      expect(paths).toContain(kept);
      expect(paths).toContain(asset.originalPath);
      expect(paths).not.toContain(outside);
      expect(paths).not.toContain(crooked);
    });
  });

  describe('LockedEncryptionRepository.countPlainPartnerCopies (FL-721 I3)', () => {
    it('counts the person’s Locked copies of partner items whose owner doesn’t encrypt them', async () => {
      const { ctx, assets } = setup();
      const { user: sam } = await ctx.newUser();
      const { user: taylor } = await ctx.newUser();
      const { user: alex } = await ctx.newUser();
      await turnOn(sam.id);
      await turnOn(alex.id);
      const copyOf = async (source: { id: string; originalPath: string }, sharedBy: string) => {
        const { asset: copy } = await ctx.newAsset({ ownerId: sam.id, originalPath: source.originalPath });
        await sql`INSERT INTO public.asset_origin ("assetId", "ownerId", "partnerSharedById", "rootOwnerId", "sourceAssetId")
          VALUES (${copy.id}::uuid, ${sam.id}::uuid, ${sharedBy}::uuid, ${sharedBy}::uuid, ${source.id}::uuid)`.execute(
          db,
        );
        await assets.lock([copy.id], AssetLockReason.Marked, sam.id);
        return copy;
      };
      // Taylor doesn't encrypt: the copy of Taylor's Locked item stays plain
      const { asset: taylors } = await ctx.newAsset({ ownerId: taylor.id, originalPath: `/media/${randomUUID()}.jpg` });
      await assets.lock([taylors.id], AssetLockReason.Marked, taylor.id);
      await copyOf(taylors, taylor.id);
      // Alex encrypts, but this item is Locked only in Sam's library: plain too
      const { asset: alexOpen } = await ctx.newAsset({ ownerId: alex.id, originalPath: `/media/${randomUUID()}.jpg` });
      await copyOf(alexOpen, alex.id);
      // Alex encrypts this Locked item: the copy reads the encrypted file
      const { asset: alexLocked } = await ctx.newAsset({
        ownerId: alex.id,
        originalPath: `/media/${randomUUID()}.jpg`,
      });
      await assets.lock([alexLocked.id], AssetLockReason.Marked, alex.id);
      await copyOf(alexLocked, alex.id);
      // Sam's own Locked item is never a partner copy
      const { asset: own } = await ctx.newAsset({ ownerId: sam.id });
      await assets.lock([own.id], AssetLockReason.Marked, sam.id);

      const repository = new LockedEncryptionRepository(db);

      await expect(repository.countPlainPartnerCopies(sam.id)).resolves.toBe(2);
      await expect(repository.countPlainPartnerCopies(taylor.id)).resolves.toBe(0);
    });
  });
});
