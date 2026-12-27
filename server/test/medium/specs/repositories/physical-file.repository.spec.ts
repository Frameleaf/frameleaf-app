import { Kysely, sql } from 'kysely';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AssetFileType, AssetLockReason, AssetStatus, AssetType, AssetVisibility, PhysicalFileType } from 'src/enum.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { emptyHiddenContentFilter } from 'src/utils/hidden-content.js';
import { MediumTestContext, newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let defaultDatabase: Kysely<DB>;

const setup = () => {
  const { ctx } = newMediumService(BaseService, {
    database: defaultDatabase,
    real: [AssetRepository],
    mock: [LoggingRepository],
  });
  return { ctx, sut: ctx.get(PhysicalFileRepository), assets: ctx.get(AssetRepository) };
};

const newAssetWithSize = async (ctx: MediumTestContext, ownerId: string, dto: object = {}) => {
  // the factory default originalPath is shared between assets; refcount tests
  // need a path unique to each asset
  const { asset } = await ctx.newAsset({ ownerId, originalPath: `/data/upload/${randomUUID()}.jpg`, ...dto });
  await ctx.newExif({ assetId: asset.id, fileSizeInByte: 1000 });
  return asset;
};

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

describe(PhysicalFileRepository.name, () => {
  describe('ensureOriginalPhysicalFile', () => {
    it('creates the row once and links the asset; a second call reuses it', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const asset = await newAssetWithSize(ctx, user.id);

      const first = await sut.ensureOriginalPhysicalFile(asset.id);
      expect(first).toMatchObject({
        canonicalAssetId: asset.id,
        path: asset.originalPath,
        type: PhysicalFileType.Original,
        sizeInBytes: 1000,
      });

      const second = await sut.ensureOriginalPhysicalFile(asset.id);
      expect(second?.id).toBe(first?.id);

      const rows = await defaultDatabase
        .selectFrom('physical_file')
        .select('id')
        .where('canonicalAssetId', '=', asset.id)
        .execute();
      expect(rows).toHaveLength(1);
    });

    it('refuses external, offline and trashed assets', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const trashed = await newAssetWithSize(ctx, user.id, { deletedAt: new Date() });
      const offline = await newAssetWithSize(ctx, user.id, { isOffline: true });

      await expect(sut.ensureOriginalPhysicalFile(trashed.id)).resolves.toBeUndefined();
      await expect(sut.ensureOriginalPhysicalFile(offline.id)).resolves.toBeUndefined();
    });
  });

  describe('upsertPhysicalFile', () => {
    it('is keyed by path: a re-upsert updates in place instead of inserting', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const asset = await newAssetWithSize(ctx, user.id);
      const path = `/data/thumbs/${randomUUID()}.jpg`;

      const first = await sut.upsertPhysicalFile({
        canonicalAssetId: asset.id,
        checksum: randomBytes(20),
        path,
        sizeInBytes: 100,
        type: PhysicalFileType.Preview,
      });
      const second = await sut.upsertPhysicalFile({
        canonicalAssetId: asset.id,
        checksum: randomBytes(20),
        path,
        sizeInBytes: 200,
        type: PhysicalFileType.Preview,
      });

      expect(second.id).toBe(first.id);
      expect(second.sizeInBytes).toBe(200);
    });
  });

  describe('deleteUnreferencedPath (refcount gate)', () => {
    it('counts asset originalPath references and refuses to unlink while any remain', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const asset = await newAssetWithSize(ctx, user.id);
      const physicalFile = await sut.ensureOriginalPhysicalFile(asset.id);
      const unlink = vi.fn().mockResolvedValue(undefined);

      await expect(sut.deleteUnreferencedPath(asset.originalPath, unlink)).resolves.toMatchObject({
        deleted: false,
      });
      expect(unlink).not.toHaveBeenCalled();

      await defaultDatabase.deleteFrom('asset').where('id', '=', asset.id).execute();
      await expect(sut.deleteUnreferencedPath(asset.originalPath, unlink)).resolves.toEqual({
        deleted: true,
        references: 0,
      });
      expect(unlink).toHaveBeenCalledTimes(1);
      // orphan physical_file row is cleaned up in the same transaction
      await expect(sut.getPhysicalFile(physicalFile!.id)).resolves.toBeUndefined();
    });

    it('counts asset_file references against generated files', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const asset = await newAssetWithSize(ctx, user.id);
      const path = `/data/thumbs/${randomUUID()}-preview.jpg`;
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path });
      const unlink = vi.fn().mockResolvedValue(undefined);

      await expect(sut.deleteUnreferencedPath(path, unlink)).resolves.toEqual({
        deleted: false,
        references: 1,
      });
      expect(unlink).not.toHaveBeenCalled();

      await defaultDatabase.deleteFrom('asset_file').where('path', '=', path).execute();
      await expect(sut.deleteUnreferencedPath(path, unlink)).resolves.toEqual({ deleted: true, references: 0 });
    });
  });

  describe('canonical retained references', () => {
    it('retains a physical original through its asset pointer even when the asset path differs', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const asset = await newAssetWithSize(ctx, user.id);
      const physical = (await sut.ensureOriginalPhysicalFile(asset.id))!;
      await defaultDatabase
        .updateTable('asset')
        .set({ originalPath: `/data/other/${randomUUID()}.jpg` })
        .where('id', '=', asset.id)
        .execute();
      const unlink = vi.fn().mockResolvedValue(undefined);
      await expect(sut.deleteUnreferencedPath(physical.path, unlink)).resolves.toEqual({
        deleted: false,
        references: 1,
      });
      expect(unlink).not.toHaveBeenCalled();
    });

    it('keeps a Buddy capture path until the reference is released', async () => {
      const { sut } = setup();
      const path = `/data/library/${randomUUID()}.jpg`;
      const runId = randomUUID();
      await sql`INSERT INTO public.buddy_backup_reference ("runId", path) VALUES (${runId}::uuid, ${path})`.execute(
        defaultDatabase,
      );
      const unlink = vi.fn().mockResolvedValue(undefined);
      await expect(sut.deleteUnreferencedPath(path, unlink)).resolves.toEqual({ deleted: false, references: 1 });
      expect(unlink).not.toHaveBeenCalled();
      await sql`UPDATE public.buddy_backup_reference SET released = true WHERE "runId" = ${runId}::uuid`.execute(
        defaultDatabase,
      );
      await expect(sut.deleteUnreferencedPath(path, unlink)).resolves.toEqual({ deleted: true, references: 0 });
      expect(unlink).toHaveBeenCalledTimes(1);
    });
  });

  describe('deleteUnreferencedPath retained references (FL-44)', () => {
    it('keeps a preservation package until it is removed, and a restoration result', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const asset = await newAssetWithSize(ctx, user.id);
      const restorationPath = `/data/thumbs/${randomUUID()}-restored.jpg`;
      await sql`
        INSERT INTO public.asset_restoration
          ("assetId", "ownerId", revision, mode, workload, "destinationKind", "destinationName", "sourceType",
           "sourceChecksum", "sourceWidth", "sourceHeight", "previewRegion", "resultPath")
        VALUES (${asset.id}::uuid, ${user.id}::uuid, 1, 'restore', 'restoration', 'local', 'This server', 'IMAGE',
           ${randomBytes(20)}, 100, 100, '{}'::jsonb, ${restorationPath})
      `.execute(defaultDatabase);
      const packagePath = `/data/exports/${randomUUID()}.zip`;
      await sql`
        INSERT INTO public.preservation_package ("ownerId", origin, name, format, path)
        VALUES (${user.id}::uuid, 'export', 'Package', 'zip', ${packagePath})
      `.execute(defaultDatabase);
      const unlink = vi.fn().mockResolvedValue(undefined);

      await expect(sut.deleteUnreferencedPath(packagePath, unlink)).resolves.toMatchObject({ deleted: false });
      await sql`UPDATE public.preservation_package SET "removedAt" = now() WHERE path = ${packagePath}`.execute(
        defaultDatabase,
      );
      await expect(sut.deleteUnreferencedPath(packagePath, unlink)).resolves.toMatchObject({ deleted: true });

      await expect(sut.deleteUnreferencedPath(restorationPath, unlink)).resolves.toMatchObject({ deleted: false });
      expect(unlink).toHaveBeenCalledTimes(1);
    });
  });

  describe('ownership races (FL-44)', () => {
    const newSharedOriginal = async (ctx: MediumTestContext, sut: PhysicalFileRepository) => {
      const { user: master } = await ctx.newUser();
      const { user: other } = await ctx.newUser();
      const checksum = randomBytes(20);
      const retained = await newAssetWithSize(ctx, master.id, { checksum });
      const physical = (await sut.ensureOriginalPhysicalFile(retained.id))!;
      const copy = await newAssetWithSize(ctx, other.id, { checksum });
      return { master, other, retained, physical, copy };
    };

    it('unlinks a shared original only once no owner references it, when both owners are deleted at once', async () => {
      const { ctx, sut, assets } = setup();
      const { master, other, physical, copy } = await newSharedOriginal(ctx, sut);
      await sut.linkAssetToOriginalPhysicalFile(copy.id, physical);
      // what a reader outside the deleting transaction sees at the moment each unlink runs
      const referencesAtUnlink: number[] = [];
      const unlink = vi.fn(async () => {
        const { count } = await defaultDatabase
          .selectFrom('asset')
          .select((eb) => eb.fn.countAll<number>().as('count'))
          .where((eb) =>
            eb.or([eb('originalPath', '=', physical.path), eb('physicalOriginalFileId', '=', physical.id)]),
          )
          .executeTakeFirstOrThrow();
        referencesAtUnlink.push(Number(count));
      });

      const deleteOwner = async (ownerId: string) => {
        await assets.deleteAll(ownerId);
        return sut.deleteUnreferencedPath(physical.path, unlink);
      };
      const results = await Promise.all([deleteOwner(master.id), deleteOwner(other.id)]);

      // whichever owner goes last sees no reference left; an earlier one sees the survivor's
      expect(results.some(({ deleted }) => deleted)).toBe(true);
      expect(unlink).toHaveBeenCalled();
      expect(referencesAtUnlink.every((count) => count === 0)).toBe(true);
      await expect(sut.getPhysicalFile(physical.id)).resolves.toBeUndefined();
    });

    it('never unlinks a shared original while the other owner remains, however the deletes interleave', async () => {
      const { ctx, sut, assets } = setup();
      const { master, physical, copy } = await newSharedOriginal(ctx, sut);
      await sut.linkAssetToOriginalPhysicalFile(copy.id, physical);
      const unlink = vi.fn().mockResolvedValue(undefined);

      const results = await Promise.all([
        assets.deleteAll(master.id).then(() => sut.deleteUnreferencedPath(physical.path, unlink)),
        sut.deleteUnreferencedPath(physical.path, unlink),
      ]);

      expect(results.every(({ deleted }) => !deleted)).toBe(true);
      expect(unlink).not.toHaveBeenCalled();
      await expect(
        defaultDatabase
          .selectFrom('asset')
          .select(['originalPath', 'physicalOriginalFileId'])
          .where('id', '=', copy.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ originalPath: physical.path, physicalOriginalFileId: physical.id });
    });

    it('either keeps the original for a concurrent deduplication link or refuses the link', async () => {
      const { ctx, sut, assets } = setup();
      const { master, physical, copy } = await newSharedOriginal(ctx, sut);
      const unlink = vi.fn().mockResolvedValue(undefined);

      const [deleted, linked] = await Promise.allSettled([
        assets.deleteAll(master.id).then(() => sut.deleteUnreferencedPath(physical.path, unlink)),
        sut.linkAssetToOriginalPhysicalFile(copy.id, physical),
      ]);

      const row = await defaultDatabase
        .selectFrom('asset')
        .select(['originalPath', 'physicalOriginalFileId'])
        .where('id', '=', copy.id)
        .executeTakeFirstOrThrow();
      expect(deleted.status).toBe('fulfilled');
      if (deleted.status === 'fulfilled' && deleted.value.deleted) {
        // the file went first: the link found no physical file to point at and changed nothing
        expect(linked.status).toBe('rejected');
        expect(row.originalPath).toBe(copy.originalPath);
        expect(unlink).toHaveBeenCalledTimes(1);
      } else {
        // the link went first: the copy now owns the original and the file stays
        expect(linked.status).toBe('fulfilled');
        expect(row).toEqual({ originalPath: physical.path, physicalOriginalFileId: physical.id });
        expect(unlink).not.toHaveBeenCalled();
      }
    });
  });

  describe('linkUploadedOriginal (universal storage)', () => {
    // FL-412: a stored file is stood in for by its path: proven to hold the content, with a fixed identity
    const onDisk = (path: string) => Promise.resolve(`identity:${path}`);
    const checks = { verify: onDisk, identify: onDisk };
    const newUpload = async (ctx: MediumTestContext, checksum: Buffer, dto: object = {}) => {
      const { user } = await ctx.newUser();
      return newAssetWithSize(ctx, user.id, { checksum, ...dto });
    };
    const originalOf = (id: string) =>
      defaultDatabase
        .selectFrom('asset')
        .select(['originalPath', 'physicalOriginalFileId'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow();

    it.each([false, true])('rolls back a missing ingestion claim for already-linked=%s', async (linked) => {
      const { ctx, sut } = setup();
      const checksum = randomBytes(32);
      const upload = await newUpload(ctx, checksum);
      if (linked) await sut.ensureOriginalPhysicalFile(upload.id);
      const before = await originalOf(upload.id);
      const registered = await defaultDatabase
        .selectFrom('physical_file')
        .select('id')
        .where('path', '=', upload.originalPath)
        .execute();
      await expect(
        sut.linkUploadedOriginal(
          upload.id,
          { checksum, sizeInBytes: 1000 },
          {
            ...checks,
            ingestion: { resourceId: randomUUID(), token: randomUUID(), ownerId: upload.ownerId },
          },
        ),
      ).rejects.toThrow('Upload ingestion claim expired');
      expect(await originalOf(upload.id)).toEqual(before);
      expect(
        await defaultDatabase
          .selectFrom('physical_file')
          .select('id')
          .where('path', '=', upload.originalPath)
          .execute(),
      ).toEqual(registered);
    });

    it('links an upload to the file another library already holds, whoever owns it', async () => {
      const { ctx, sut } = setup();
      const checksum = randomBytes(32);
      const existing = await newUpload(ctx, checksum);
      const upload = await newUpload(ctx, checksum);

      const result = await sut.linkUploadedOriginal(upload.id, { checksum, sizeInBytes: 1000 }, checks);

      expect(result).toMatchObject({
        linked: true,
        physicalFile: { canonicalAssetId: existing.id, path: existing.originalPath },
      });
      await expect(originalOf(upload.id)).resolves.toEqual({
        originalPath: existing.originalPath,
        physicalOriginalFileId: result!.physicalFile.id,
      });
      await expect(originalOf(existing.id)).resolves.toEqual({
        originalPath: existing.originalPath,
        physicalOriginalFileId: result!.physicalFile.id,
      });
    });

    describe('encrypted Locked files (FL-721, spec §6.1)', () => {
      const encrypt = async (assetId: string, ownerId: string) => {
        await defaultDatabase
          .insertInto('locked_encryption')
          .values({ userId: ownerId, mode: 'pin', status: 'on', recoveryKeyCreatedAt: new Date() })
          .onConflict((oc) => oc.doNothing())
          .execute();
        await defaultDatabase
          .insertInto('asset_lock')
          .values({ assetId, reason: AssetLockReason.Marked, lockedBy: ownerId })
          .execute();
      };

      it('upload with a checksum matching an encrypted physical_file stores a new file instead of linking', async () => {
        const { ctx, sut } = setup();
        const checksum = randomBytes(32);
        const existing = await newUpload(ctx, checksum);
        await sut.ensureOriginalPhysicalFile(existing.id);
        await encrypt(existing.id, existing.ownerId);
        // a partner's copy reads the owner's (encrypted) file too, and never stands in for it
        const copy = await newUpload(ctx, checksum, { originalPath: existing.originalPath });
        await sql`INSERT INTO public.asset_origin ("assetId", "ownerId", "partnerSharedById", "rootOwnerId", "sourceAssetId")
          VALUES (${copy.id}::uuid, ${copy.ownerId}::uuid, ${existing.ownerId}::uuid, ${existing.ownerId}::uuid,
            ${existing.id}::uuid)`.execute(defaultDatabase);
        const upload = await newUpload(ctx, checksum);

        const result = await sut.linkUploadedOriginal(upload.id, { checksum, sizeInBytes: 1000 }, checks);

        expect(result).toMatchObject({
          linked: false,
          physicalFile: { canonicalAssetId: upload.id, path: upload.originalPath },
        });
        await expect(originalOf(existing.id)).resolves.toMatchObject({ originalPath: existing.originalPath });
      });

      it('an upload into an encrypted Locked keeps its own file', async () => {
        const { ctx, sut } = setup();
        const checksum = randomBytes(32);
        await newUpload(ctx, checksum);
        const upload = await newUpload(ctx, checksum);
        await encrypt(upload.id, upload.ownerId);

        const result = await sut.linkUploadedOriginal(upload.id, { checksum, sizeInBytes: 1000 }, checks);

        expect(result).toMatchObject({ linked: false, physicalFile: { canonicalAssetId: upload.id } });
      });

      it('never takes a sealed file back out of the file trash for an upload', async () => {
        const { ctx, sut } = setup();
        const checksum = randomBytes(32);
        const directory = await mkdtemp(join(tmpdir(), 'trash-locked-'));
        const trashed = join(directory, 'photo.jpg');
        await writeFile(trashed, Buffer.concat([Buffer.from('FLLK'), Buffer.alloc(64, 1)]));
        try {
          await sql`INSERT INTO public.physical_file_trash (id, path, checksum, "sizeInBytes", "originalFileName")
            VALUES (${randomUUID()}::uuid, ${trashed}, ${checksum}, 1000, 'photo.jpg')`.execute(defaultDatabase);
          const upload = await newUpload(ctx, checksum);
          const untrash = vi.fn();

          const result = await sut.linkUploadedOriginal(
            upload.id,
            { checksum, sizeInBytes: 1000 },
            { ...checks, untrash },
          );

          expect(untrash).not.toHaveBeenCalled();
          expect(result).toMatchObject({ linked: false, physicalFile: { canonicalAssetId: upload.id } });
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      });
    });

    it('registers new content as its own primary file', async () => {
      const { ctx, sut } = setup();
      const checksum = randomBytes(32);
      const upload = await newUpload(ctx, checksum);

      const result = await sut.linkUploadedOriginal(upload.id, { checksum, sizeInBytes: 1000 }, checks);

      expect(result).toMatchObject({
        linked: false,
        physicalFile: { canonicalAssetId: upload.id, path: upload.originalPath, type: PhysicalFileType.Original },
      });
    });

    it('never links to an external-library file, a size mismatch or a file missing on disk', async () => {
      const { ctx, sut } = setup();
      const checksum = randomBytes(32);
      const { user } = await ctx.newUser();
      const library = await defaultDatabase
        .insertInto('library')
        .values({ name: 'External', ownerId: user.id, importPaths: [], exclusionPatterns: [] })
        .returning('id')
        .executeTakeFirstOrThrow();
      await newAssetWithSize(ctx, user.id, { checksum, isExternal: true, libraryId: library.id });
      const missing = await newUpload(ctx, checksum);
      const upload = await newUpload(ctx, checksum);

      const present = (path: string) => Promise.resolve(path === missing.originalPath ? null : `identity:${path}`);
      const result = await sut.linkUploadedOriginal(
        upload.id,
        { checksum, sizeInBytes: 1000 },
        { verify: present, identify: present },
      );

      expect(result).toMatchObject({ linked: false, physicalFile: { canonicalAssetId: upload.id } });
      await expect(originalOf(missing.id)).resolves.toMatchObject({ physicalOriginalFileId: null });
    });

    it('re-checks the file under its path lock: one a concurrent FileDelete moved away is never linked', async () => {
      const { ctx, sut } = setup();
      const checksum = randomBytes(32);
      const existing = await newUpload(ctx, checksum);
      const upload = await newUpload(ctx, checksum);
      // proven on disk first, gone (moved to the file trash) once the path lock is held
      let identified = 0;
      const movedAway = (path: string) => {
        identified++;
        return Promise.resolve(path === existing.originalPath ? null : `identity:${path}`);
      };

      const result = await sut.linkUploadedOriginal(
        upload.id,
        { checksum, sizeInBytes: 1000 },
        { verify: onDisk, identify: movedAway },
      );

      expect(identified).toBe(1);
      expect(result).toMatchObject({
        linked: false,
        physicalFile: { canonicalAssetId: upload.id, path: upload.originalPath },
      });
      await expect(originalOf(upload.id)).resolves.toEqual({
        originalPath: upload.originalPath,
        physicalOriginalFileId: result!.physicalFile.id,
      });
    });

    it('stores identical new content uploaded by two users at once as one file (Review Focus 1)', async () => {
      const { ctx, sut } = setup();
      const checksum = randomBytes(32);
      const first = await newUpload(ctx, checksum);
      const second = await newUpload(ctx, checksum);

      const results = await Promise.all([
        sut.linkUploadedOriginal(first.id, { checksum, sizeInBytes: 1000 }, checks),
        sut.linkUploadedOriginal(second.id, { checksum, sizeInBytes: 1000 }, checks),
      ]);

      const files = await defaultDatabase
        .selectFrom('physical_file')
        .selectAll()
        .where('checksum', '=', checksum)
        .execute();
      expect(files).toHaveLength(1);
      expect(results.map((result) => result!.physicalFile.id)).toEqual([files[0].id, files[0].id]);
      // exactly one upload keeps its file; the other's temporary upload is released
      expect(results.filter((result) => result!.linked)).toHaveLength(1);
      const rows = await Promise.all([originalOf(first.id), originalOf(second.id)]);
      expect(rows).toEqual([
        { originalPath: files[0].path, physicalOriginalFileId: files[0].id },
        { originalPath: files[0].path, physicalOriginalFileId: files[0].id },
      ]);
    });

    it('never lets an upload go for a stored file that holds other bytes (FL-412)', async () => {
      const { ctx, sut } = setup();
      const checksum = randomBytes(32);
      const damaged = await newUpload(ctx, checksum);
      const upload = await newUpload(ctx, checksum);
      const proofs: string[] = [];
      const rotted = (path: string) => {
        proofs.push(path);
        return Promise.resolve(path === damaged.originalPath ? null : `identity:${path}`);
      };

      const result = await sut.linkUploadedOriginal(
        upload.id,
        { checksum, sizeInBytes: 1000 },
        { verify: rotted, identify: onDisk },
      );

      // read once: the same damaged file is not read (or reported) again
      expect(proofs).toEqual([damaged.originalPath]);
      expect(result).toMatchObject({
        linked: false,
        physicalFile: { canonicalAssetId: upload.id, path: upload.originalPath },
      });
      await expect(originalOf(damaged.id)).resolves.toMatchObject({ physicalOriginalFileId: null });
    });

    it('never lets an upload go for a stored file changed after it was proven (FL-412)', async () => {
      const { ctx, sut } = setup();
      const checksum = randomBytes(32);
      const existing = await newUpload(ctx, checksum);
      const upload = await newUpload(ctx, checksum);
      const changed = (path: string) => Promise.resolve(`changed:${path}`);

      const result = await sut.linkUploadedOriginal(
        upload.id,
        { checksum, sizeInBytes: 1000 },
        { verify: onDisk, identify: changed },
      );

      expect(result).toMatchObject({ linked: false, physicalFile: { canonicalAssetId: upload.id } });
      await expect(originalOf(existing.id)).resolves.toMatchObject({ physicalOriginalFileId: null });
    });

    it("proves a stored file that became the content's candidate after the first proof (FL-412)", async () => {
      const { ctx, sut } = setup();
      const checksum = randomBytes(32);
      await newUpload(ctx, checksum);
      const upload = await newUpload(ctx, checksum);
      const proven: string[] = [];
      let earliest: { originalPath: string } | undefined;
      const verify = async (path: string) => {
        proven.push(path);
        if (!earliest) {
          // the oldest photo is every upload's candidate (FL-413): it arrives while the first candidate is proven
          earliest = await newUpload(ctx, checksum, { createdAt: new Date('2000-01-01') });
        }
        return `identity:${path}`;
      };

      const result = await sut.linkUploadedOriginal(
        upload.id,
        { checksum, sizeInBytes: 1000 },
        { verify, identify: onDisk },
      );

      expect(proven).toHaveLength(2);
      expect(proven[1]).toBe(earliest!.originalPath);
      expect(result).toMatchObject({ linked: true, physicalFile: { path: earliest!.originalPath } });
    });
  });

  describe('registering a path that already has a row (FL-412)', () => {
    it("keeps the existing primary: an asset on another asset's file never takes it over", async () => {
      const { ctx, sut } = setup();
      const checksum = randomBytes(32);
      const { user: alice } = await ctx.newUser();
      const { user: bob } = await ctx.newUser();
      const owner = await newAssetWithSize(ctx, alice.id, { checksum });
      const registered = await sut.ensureOriginalPhysicalFile(owner.id);
      // an older copy that names the same path without being linked to its row
      const sharer = await newAssetWithSize(ctx, bob.id, { checksum, originalPath: owner.originalPath });

      const physicalFile = await sut.ensureOriginalPhysicalFile(sharer.id);

      expect(physicalFile).toMatchObject({ id: registered!.id, canonicalAssetId: owner.id });
      await expect(
        defaultDatabase
          .selectFrom('asset')
          .select('physicalOriginalFileId')
          .where('id', '=', sharer.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ physicalOriginalFileId: registered!.id });
    });

    it('fills in a missing primary', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const asset = await newAssetWithSize(ctx, user.id);
      const orphan = await sut.upsertPhysicalFile({
        canonicalAssetId: null,
        checksum: randomBytes(32),
        path: asset.originalPath,
        sizeInBytes: 1000,
        type: PhysicalFileType.Original,
      });

      await expect(sut.ensureOriginalPhysicalFile(asset.id)).resolves.toMatchObject({
        id: orphan.id,
        canonicalAssetId: asset.id,
      });
    });
  });

  describe('isOriginalShared (FL-412)', () => {
    it('is true while another asset, even one in the trash, uses the same file or path', async () => {
      const { ctx, sut } = setup();
      const checksum = randomBytes(32);
      const { user: alice } = await ctx.newUser();
      const { user: bob } = await ctx.newUser();
      const owner = await newAssetWithSize(ctx, alice.id, { checksum });
      const alone = await newAssetWithSize(ctx, alice.id);
      await newAssetWithSize(ctx, bob.id, { checksum, originalPath: owner.originalPath, deletedAt: new Date() });

      await expect(sut.isOriginalShared(owner.id)).resolves.toBe(true);
      await expect(sut.isOriginalShared(alone.id)).resolves.toBe(false);
    });
  });

  describe('getOwnOriginalSharer (FL-2465)', () => {
    it('names only a photo of the person’s own that they can see', async () => {
      const { ctx, sut } = setup();
      const { user: alice } = await ctx.newUser();
      const { user: bob } = await ctx.newUser();
      const auth = factory.auth({ user: { id: alice.id }, session: { hasElevatedPermission: true } });
      const checksum = randomBytes(32);
      const photo = await newAssetWithSize(ctx, alice.id, { checksum });
      const share = (ownerId: string, dto: object = {}) =>
        newAssetWithSize(ctx, ownerId, { checksum: randomBytes(32), originalPath: photo.originalPath, ...dto });

      await share(bob.id);
      await share(alice.id, { deletedAt: new Date(), status: AssetStatus.Trashed });
      await share(alice.id, { visibility: AssetVisibility.Hidden });
      await share(alice.id, { visibility: AssetVisibility.Locked });
      await expect(sut.isOriginalShared(photo.id)).resolves.toBe(true);
      await expect(sut.getOwnOriginalSharer(auth, photo.id)).resolves.toBeUndefined();

      const own = await share(alice.id, { originalFileName: 'IMG_9001.jpg' });
      await expect(sut.getOwnOriginalSharer(auth, photo.id)).resolves.toEqual({ id: own.id, name: 'IMG_9001.jpg' });

      // tagged with something this session hides
      const { tag } = await ctx.newTag({ userId: alice.id, value: `hidden-${randomUUID()}` });
      await ctx.newTagAsset({ tagIds: [tag.id], assetIds: [own.id] });
      const hiddenContent = { ...emptyHiddenContentFilter(alice.id), includeNsfw: false, tagIds: [tag.id] };
      await expect(sut.getOwnOriginalSharer({ ...auth, hiddenContent }, photo.id)).resolves.toBeUndefined();
    });

    it('finds a photo that shares the file’s record under another path', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user: { id: user.id } });
      const photo = await newAssetWithSize(ctx, user.id);
      const other = await newAssetWithSize(ctx, user.id);
      await expect(sut.getOwnOriginalSharer(auth, photo.id)).resolves.toBeUndefined();
      const file = await sut.ensureOriginalPhysicalFile(photo.id);
      await defaultDatabase
        .updateTable('asset')
        .set({ physicalOriginalFileId: file!.id })
        .where('id', '=', other.id)
        .execute();
      await expect(sut.getOwnOriginalSharer(auth, photo.id)).resolves.toMatchObject({ id: other.id });
    });
  });

  describe('getGeneratedPathPrimaryAssetId', () => {
    it('names the oldest live asset whose generated file is at the path (a copy never owns its source file)', async () => {
      const { ctx, sut } = setup();
      const { user: alice } = await ctx.newUser();
      const { user: bob } = await ctx.newUser();
      const path = `/data/thumbs/${randomUUID()}-preview.jpeg`;
      const source = await newAssetWithSize(ctx, alice.id);
      await ctx.newAssetFile({ assetId: source.id, type: AssetFileType.Preview, path });
      const copy = await newAssetWithSize(ctx, bob.id);
      await ctx.newAssetFile({ assetId: copy.id, type: AssetFileType.Preview, path });
      await defaultDatabase
        .updateTable('asset')
        .set({ createdAt: new Date('2020-01-01') })
        .where('id', '=', source.id)
        .execute();

      await expect(sut.getGeneratedPathPrimaryAssetId(path)).resolves.toBe(source.id);
      await expect(sut.getGeneratedPathPrimaryAssetId('/data/thumbs/nothing.jpeg')).resolves.toBeUndefined();
    });
  });

  describe('electNextCanonical (primary handover)', () => {
    const newSharedByThree = async (ctx: MediumTestContext, sut: PhysicalFileRepository) => {
      const checksum = randomBytes(32);
      const assets = [];
      for (let i = 0; i < 3; i++) {
        const { user } = await ctx.newUser();
        assets.push(await newAssetWithSize(ctx, user.id, { checksum, createdAt: new Date(Date.UTC(2020, 0, i + 1)) }));
      }
      const physical = (await sut.ensureOriginalPhysicalFile(assets[0].id))!;
      await sut.linkAssetToOriginalPhysicalFile(assets[1].id, physical);
      await sut.linkAssetToOriginalPhysicalFile(assets[2].id, physical);
      return { assets, physical };
    };

    it('makes the oldest remaining asset primary once the primary is deleted', async () => {
      const { ctx, sut } = setup();
      const { assets, physical } = await newSharedByThree(ctx, sut);
      const preview = await sut.upsertPhysicalFile({
        canonicalAssetId: assets[0].id,
        checksum: randomBytes(20),
        path: `/data/thumbs/${randomUUID()}-preview.jpg`,
        sizeInBytes: 100,
        type: PhysicalFileType.Preview,
      });
      await ctx.newAssetFile({
        assetId: assets[1].id,
        type: AssetFileType.Preview,
        path: preview.path,
        physicalFileId: preview.id,
      });

      await defaultDatabase.deleteFrom('asset').where('id', '=', assets[0].id).execute();

      await expect(sut.electNextCanonical(physical.id)).resolves.toEqual({ assetId: assets[1].id });
      await expect(sut.isOriginalCanonical(assets[1].id, physical.id)).resolves.toBe(true);
      await expect(sut.getPhysicalFile(preview.id)).resolves.toMatchObject({ canonicalAssetId: assets[1].id });
      // a second call changes nothing: the file has its primary
      await expect(sut.electNextCanonical(physical.id)).resolves.toBeUndefined();
    });

    it('changes nothing when a non-primary copy is deleted', async () => {
      const { ctx, sut } = setup();
      const { assets, physical } = await newSharedByThree(ctx, sut);

      await defaultDatabase.deleteFrom('asset').where('id', '=', assets[2].id).execute();

      await expect(sut.electNextCanonical(physical.id)).resolves.toBeUndefined();
      await expect(sut.isOriginalCanonical(assets[0].id, physical.id)).resolves.toBe(true);
    });
  });

  describe('getCanonicalGeneratedFile', () => {
    it('does not overwrite a cover published after migration reviewed its file', async () => {
      const { ctx, sut, assets } = setup();
      const { user } = await ctx.newUser();
      const asset = await newAssetWithSize(ctx, user.id, { type: AssetType.Video });
      const master = await newAssetWithSize(ctx, user.id, { type: AssetType.Video });
      const primary = await sut.upsertPhysicalFile({
        canonicalAssetId: master.id,
        checksum: randomBytes(32),
        path: `/data/thumbs/${randomUUID()}-primary.jpg`,
        sizeInBytes: 10,
        type: PhysicalFileType.Preview,
      });
      const path = `/data/thumbs/${randomUUID()}-new-cover.jpg`;
      await assets.upsertFile({
        assetId: asset.id,
        type: AssetFileType.Preview,
        path,
        renditionIdentity: 'bb'.repeat(32),
      });
      await sut.linkGeneratedFile(asset.id, AssetFileType.Preview, primary.id, primary.path, {
        path: '/reviewed-old-cover.jpg',
        renditionIdentity: 'aa'.repeat(32),
      });
      await expect(
        defaultDatabase
          .selectFrom('asset_file')
          .select('path')
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ path });
    });

    it('publishes a new cover identity without retaining the old shared physical binding', async () => {
      const { ctx, sut, assets } = setup();
      const { user } = await ctx.newUser();
      const asset = await newAssetWithSize(ctx, user.id, { type: AssetType.Video });
      await sut.ensureOriginalPhysicalFile(asset.id);
      const old = await sut.upsertPhysicalFile({
        canonicalAssetId: asset.id,
        checksum: randomBytes(32),
        path: `/data/thumbs/${randomUUID()}-old.jpg`,
        sizeInBytes: 10,
        type: PhysicalFileType.Preview,
      });
      await assets.upsertFile({
        assetId: asset.id,
        type: AssetFileType.Preview,
        path: old.path,
        physicalFileId: old.id,
        renditionIdentity: 'aa'.repeat(32),
      });
      const path = `/data/thumbs/${randomUUID()}-new.jpg`;
      await assets.upsertFiles([
        {
          assetId: asset.id,
          type: AssetFileType.Preview,
          path,
          physicalFileId: null,
          renditionIdentity: 'bb'.repeat(32),
        },
      ]);
      await expect(
        defaultDatabase
          .selectFrom('asset_file')
          .select(['path', 'physicalFileId', 'renditionIdentity'])
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ path, physicalFileId: null, renditionIdentity: 'bb'.repeat(32) });
    });

    it('requires matching video cover identity for both registered and legacy generated files', async () => {
      const { ctx, sut, assets } = setup();
      const { user } = await ctx.newUser();
      const master = await newAssetWithSize(ctx, user.id, { type: AssetType.Video });
      const duplicate = await newAssetWithSize(ctx, user.id, { type: AssetType.Video });
      const original = (await sut.ensureOriginalPhysicalFile(master.id))!;
      await sut.linkAssetToOriginalPhysicalFile(duplicate.id, original);
      const path = `/data/thumbs/${randomUUID()}-cover.jpg`,
        identity = 'aa'.repeat(32);
      await assets.upsertFile({ assetId: master.id, type: AssetFileType.Preview, path, renditionIdentity: identity });
      await expect(sut.getCanonicalGeneratedFile(duplicate.id, AssetFileType.Preview)).resolves.toBeUndefined();
      await expect(
        sut.getCanonicalGeneratedFile(duplicate.id, AssetFileType.Preview, 'bb'.repeat(32)),
      ).resolves.toBeUndefined();
      await expect(sut.getCanonicalGeneratedFile(duplicate.id, AssetFileType.Preview, identity)).resolves.toMatchObject(
        { path },
      );
      const generated = await sut.upsertPhysicalFile({
        canonicalAssetId: master.id,
        checksum: randomBytes(32),
        path,
        sizeInBytes: 10,
        type: PhysicalFileType.Preview,
      });
      await assets.upsertFile({
        assetId: master.id,
        type: AssetFileType.Preview,
        path,
        physicalFileId: generated.id,
        renditionIdentity: identity,
      });
      await expect(sut.getCanonicalGeneratedFile(duplicate.id, AssetFileType.Preview)).resolves.toBeUndefined();
      await expect(
        sut.getCanonicalGeneratedFile(duplicate.id, AssetFileType.Preview, 'bb'.repeat(32)),
      ).resolves.toBeUndefined();
      await expect(sut.getCanonicalGeneratedFile(duplicate.id, AssetFileType.Preview, identity)).resolves.toMatchObject(
        { id: generated.id, path },
      );
    });

    it('resolves the master-owned generated file only for linked duplicates', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const master = await newAssetWithSize(ctx, user.id);
      const duplicate = await newAssetWithSize(ctx, user.id);
      const masterPhysical = await sut.ensureOriginalPhysicalFile(master.id);
      const generated = await sut.upsertPhysicalFile({
        canonicalAssetId: master.id,
        checksum: randomBytes(20),
        path: `/data/thumbs/${randomUUID()}-preview.jpg`,
        sizeInBytes: 100,
        type: PhysicalFileType.Preview,
      });

      // the master itself is canonical, so it never resolves through this path
      await expect(sut.getCanonicalGeneratedFile(master.id, AssetFileType.Preview)).resolves.toBeUndefined();
      // unlinked duplicate: nothing to resolve
      await expect(sut.getCanonicalGeneratedFile(duplicate.id, AssetFileType.Preview)).resolves.toBeUndefined();

      await sut.linkAssetToOriginalPhysicalFile(duplicate.id, masterPhysical!);
      await expect(sut.getCanonicalGeneratedFile(duplicate.id, AssetFileType.Preview)).resolves.toEqual({
        id: generated.id,
        path: generated.path,
        canonicalAssetId: master.id,
      });
    });
  });
});
