import { Kysely } from 'kysely';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  AssetFileType,
  ChecksumAlgorithm,
  IntegrityReport,
  MediaHealthCategory,
  MediaHealthSeverity,
  MediaHealthStatus,
} from 'src/enum.js';
import { FoundFileRepository, FoundFileWrite } from 'src/repositories/found-file.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { DB } from 'src/schema/index.js';
import { SyncService } from 'src/services/sync.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

/** FL-1532: what is remembered about a found file comes back from a real database as it was written. */

let defaultDatabase: Kysely<DB>;

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

const file = (path: string) => ({
  path,
  sizeInBytes: 10,
  modifiedAt: new Date('2026-11-01T10:00:00.000Z'),
  sha1: Buffer.alloc(20, 1),
  sha256: Buffer.alloc(32, 2),
  outcome: 'spare' as const,
  reason: null,
  ownerId: randomUUID(),
  assetId: randomUUID(),
  previousPath: null,
  steps: [
    { step: 'found', at: '2026-11-12T03:40:00.000Z' },
    { step: 'read', at: '2026-11-12T03:40:01.000Z', outcome: 'ok' },
  ],
});

describe(FoundFileRepository.name, () => {
  it('FL-2458: a sort never replaces what a fix wrote since the sort read the file', async () => {
    const sut = new FoundFileRepository(defaultDatabase);
    const spare = file(`/data/upload/${randomUUID()}/IMG_0001.jpg`);
    const back = { ...spare, outcome: 'back' as const, previousPath: '/data/library/IMG_0001.jpg' };
    const read = async () => (await sut.getByPaths([spare.path]))[0];

    // put back before the sort had read anything about it
    await sut.upsert(back);
    await expect(sut.upsertSorted(spare, undefined)).resolves.toBe(false);
    await expect(read()).resolves.toMatchObject({ outcome: 'back', previousPath: back.previousPath });

    // a put-back the sort knew of is replaced
    await expect(sut.upsertSorted(spare, await read())).resolves.toBe(true);
    const known = await read();
    expect(known).toMatchObject({ outcome: 'spare', previousPath: null });

    // and one written after the sort read the row is not
    await sut.upsert(back);
    await expect(sut.upsertSorted(spare, known)).resolves.toBe(false);
    await expect(read()).resolves.toMatchObject({ outcome: 'back' });

    // any other row is replaced, and a new one written
    await sut.upsert({ ...spare, outcome: 'needs' });
    await expect(sut.upsertSorted(spare, known)).resolves.toBe(true);
    await expect(sut.upsertSorted(file(`/data/upload/${randomUUID()}/new.jpg`), undefined)).resolves.toBe(true);
  });

  it.each([
    ['put-back', { outcome: 'back' as const }],
    ['Undo', { outcome: 'left' as const }],
  ])('FL-2458: a sort never replaces a newer %s, whatever its time', async (_, patch) => {
    const sut = new FoundFileRepository(defaultDatabase);
    const spare = file(`/data/upload/${randomUUID()}/IMG_0001.jpg`);
    const read = async () => (await sut.getByPaths([spare.path]))[0];
    await sut.upsert(spare);
    const known = await read();

    const decided = { ...spare, ...patch, previousPath: '/data/library/IMG_0001.jpg' };
    await sut.upsert(decided);
    // written by a transaction that began before the sort read the file, and in the same millisecond
    await defaultDatabase
      .updateTable('found_file')
      .set({ sortedAt: known.sortedAt })
      .where('path', '=', spare.path)
      .execute();
    await expect(sut.upsertSorted(spare, known)).resolves.toBe(false);
    await expect(sut.upsertSorted(spare, undefined)).resolves.toBe(false);
    await expect(read()).resolves.toMatchObject({ outcome: patch.outcome, previousPath: decided.previousPath });

    // the very row the sort read is replaced
    await expect(sut.upsertSorted(spare, await read())).resolves.toBe(true);
    await expect(read()).resolves.toMatchObject({ outcome: 'spare', previousPath: null });
  });

  it('reads back what was written, with the steps as a list and the digests as bytes', async () => {
    const sut = new FoundFileRepository(defaultDatabase);
    const path = `/data/upload/${randomUUID()}/IMG_0001.jpg`;
    const written = file(path);

    await sut.upsert(written);

    const [read] = await sut.getByPaths([path, `/data/upload/${randomUUID()}/other.jpg`]);
    expect(read).toMatchObject({
      path,
      outcome: 'spare',
      reason: null,
      ownerId: written.ownerId,
      assetId: written.assetId,
      previousPath: null,
      steps: written.steps,
    });
    expect(Array.isArray(read.steps)).toBe(true);
    expect(Number(read.sizeInBytes)).toBe(10);
    expect(new Date(read.modifiedAt).getTime()).toBe(written.modifiedAt.getTime());
    expect(Buffer.from(read.sha1!).equals(written.sha1)).toBe(true);
    expect(Buffer.from(read.sha256!).equals(written.sha256)).toBe(true);
  });

  it('replaces what was known about a path, keeping one row for it', async () => {
    const sut = new FoundFileRepository(defaultDatabase);
    const path = `/data/upload/${randomUUID()}/IMG_0002.jpg`;
    await sut.upsert(file(path));

    await sut.upsert({
      ...file(path),
      outcome: 'back',
      previousPath: '/data/library/taylor/2020/08/IMG_0002.jpg',
      steps: [
        { step: 'found', at: '2026-11-12T03:40:00.000Z' },
        { step: 'back', at: '2026-11-13T03:40:00.000Z' },
      ],
    });

    const rows = await sut.getByPaths([path]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'back', previousPath: '/data/library/taylor/2020/08/IMG_0002.jpg' });
    expect(rows[0].steps.map(({ step }) => step)).toEqual(['found', 'back']);
  });

  it('remembers what a search read, and keeps what is known of a file that has not changed (FL-1534)', async () => {
    const sut = new FoundFileRepository(defaultDatabase);
    const fresh = `/data/upload/${randomUUID()}/IMG_0003.jpg`;
    const sorted = `/data/upload/${randomUUID()}/IMG_0004.jpg`;
    const read = {
      sizeInBytes: 10,
      modifiedAt: file(fresh).modifiedAt,
      sha1: Buffer.alloc(20, 3),
      sha256: Buffer.alloc(32, 4),
    };

    // a file nothing was known about is remembered as only read
    await sut.remember({ path: fresh, ...read });
    const [remembered] = await sut.getByPaths([fresh]);
    expect(remembered).toMatchObject({ outcome: 'read', reason: null, ownerId: null, assetId: null, steps: [] });
    expect(Number(remembered.sizeInBytes)).toBe(10);
    expect(new Date(remembered.modifiedAt).getTime()).toBe(read.modifiedAt.getTime());
    expect(Buffer.from(remembered.sha1!).equals(read.sha1)).toBe(true);

    // a file that was sorted, and is the same file still, keeps what was done with it
    await sut.upsert(file(sorted));
    await sut.remember({ path: sorted, ...read });
    const [kept] = await sut.getByPaths([sorted]);
    expect(kept).toMatchObject({ outcome: 'spare', reason: null });
    expect(kept.assetId).not.toBeNull();
    expect(kept.steps).toHaveLength(2);
    expect(Buffer.from(kept.sha1!).equals(file(sorted).sha1)).toBe(true);

    // once it changed, what was known was about another file: it starts again as only read
    await sut.remember({ path: sorted, ...read, sizeInBytes: 11 });
    const [changed] = await sut.getByPaths([sorted]);
    expect(changed).toMatchObject({ outcome: 'read', assetId: null, previousPath: null, steps: [] });
    expect(Number(changed.sizeInBytes)).toBe(11);
    expect(Buffer.from(changed.sha1!).equals(read.sha1)).toBe(true);
    expect(await sut.getByPaths([sorted])).toHaveLength(1);
  });

  it('keeps whose file it is when a search reads the same contents with a new modified time (FL-2458)', async () => {
    const sut = new FoundFileRepository(defaultDatabase);
    const owned = file(`/data/upload/${randomUUID()}/IMG_0005.jpg`);
    const { path, sizeInBytes, sha1, sha256 } = owned;
    const modifiedAt = new Date('2026-11-02T10:00:00.000Z');
    await sut.upsert(owned);

    await sut.remember({ path, sizeInBytes, modifiedAt, sha1, sha256 });
    const [kept] = await sut.getByPaths([path]);
    expect(kept).toMatchObject({ outcome: 'spare', reason: null, ownerId: owned.ownerId, assetId: owned.assetId });
    expect(kept.steps).toEqual(owned.steps);
    // the file is known as it is now, so it is not read again
    expect(new Date(kept.modifiedAt).getTime()).toBe(modifiedAt.getTime());

    // the same size, but other contents: what was known was about another file
    const later = new Date('2026-11-03T10:00:00.000Z');
    await sut.remember({ path, sizeInBytes, modifiedAt: later, sha1, sha256: Buffer.alloc(32, 9) });
    const [changed] = await sut.getByPaths([path]);
    expect(changed).toMatchObject({ outcome: 'read', ownerId: null, assetId: null });
  });

  it('tells which photos have a missing or damaged original on record (FL-2458)', async () => {
    const database = await getKyselyDB('found_file_troubled');
    const { ctx } = newMediumService(SyncService, { database, real: [], mock: [LoggingRepository] });
    try {
      const sut = new FoundFileRepository(database);
      const { user } = await ctx.newUser();
      const asset = async () => (await ctx.newAsset({ ownerId: user.id })).asset.id;
      const [open, resolved, reported, healthy] = [await asset(), await asset(), await asset(), await asset()];
      const [damaged, mismatched, dismissed] = [await asset(), await asset(), await asset()];
      const finding = (
        assetId: string,
        resolvedAt: Date | null,
        category = MediaHealthCategory.Missing,
        dismissedAt: Date | null = null,
      ) =>
        database
          .insertInto('asset_health')
          .values({
            assetId,
            runId: null,
            category,
            status:
              category === MediaHealthCategory.Corrupt ? MediaHealthStatus.CorruptConfirmed : MediaHealthStatus.Missing,
            severity: MediaHealthSeverity.Critical,
            originalPath: `/data/upload/${assetId}.jpg`,
            originalFileName: 'IMG_1.jpg',
            evidence: {},
            resolution: {},
            checkedAt: new Date(),
            dismissedAt,
            resolvedAt,
          })
          .execute();
      await finding(open, null);
      await finding(resolved, new Date());
      await finding(damaged, null, MediaHealthCategory.Corrupt);
      await finding(dismissed, null, MediaHealthCategory.Corrupt, new Date());
      await database
        .insertInto('integrity_report')
        .values([
          { type: IntegrityReport.MissingFile, path: `/data/upload/${reported}.jpg`, assetId: reported },
          { type: IntegrityReport.ChecksumFail, path: `/data/upload/${mismatched}.jpg`, assetId: mismatched },
        ])
        .execute();

      await expect(
        sut.troubledAssetIds([open, resolved, reported, healthy, damaged, mismatched, dismissed]),
      ).resolves.toEqual(new Set([open, reported, damaged, mismatched, dismissed]));
      await expect(sut.troubledAssetIds([])).resolves.toEqual(new Set());
    } finally {
      await database.destroy();
    }
  });

  it('finds the files in no library with these contents, by either digest (FL-2458)', async () => {
    const sut = new FoundFileRepository(defaultDatabase);
    const [sha1, sha256] = [randomBytes(20), randomBytes(32)];
    const add = async (patch: Partial<FoundFileWrite>) => {
      const path = `/data/upload/${randomUUID()}.jpg`;
      await sut.upsert({ ...file(path), sha1, sha256, ...patch });
      return path;
    };
    const known = [await add({ outcome: 'read' }), await add({}), await add({ outcome: 'needs', reason: 'asked' })];
    const bySha1 = await add({ sha256: randomBytes(32) });
    for (const outcome of ['left', 'back', 'added', 'tidied'] as const) {
      await add({ outcome });
    }
    // its account permanently deleted the photo: the file is left, but may go back under one that needs it
    const wasDeleted = [{ step: 'was-deleted', at: '2026-11-12T03:40:02.000Z' }];
    known.push(await add({ outcome: 'left', steps: wasDeleted }));
    await add({ outcome: 'left', steps: wasDeleted, previousPath: '/data/library/a.jpg' });
    await add({ outcome: 'left', steps: [...wasDeleted, { step: 'undone', at: '2026-11-12T03:40:03.000Z' }] });
    await add({ sha1: randomBytes(20), sha256: randomBytes(32) });
    const paths = async (digests: Buffer[]) => (await sut.getByDigests(digests)).map(({ path }) => path).toSorted();

    await expect(paths([sha1])).resolves.toEqual([...known, bySha1].toSorted());
    await expect(paths([sha256])).resolves.toEqual(known.toSorted());
    await expect(paths([])).resolves.toEqual([]);
  });

  it('tells a put-back a person undid from a file they only left (FL-2458)', async () => {
    const sut = new FoundFileRepository(defaultDatabase);
    const [undone, left, back] = [randomUUID(), randomUUID(), randomUUID()];
    const add = (assetId: string, patch: Partial<FoundFileWrite>) =>
      sut.upsert({ ...file(`/data/upload/${randomUUID()}.jpg`), assetId, ...patch });
    await add(undone, { outcome: 'left', previousPath: '/data/library/a.jpg' });
    await add(left, { outcome: 'left' });
    await add(back, { outcome: 'back', previousPath: '/data/library/b.jpg' });

    await expect(sut.isPutBackUndone(undone)).resolves.toBe(true);
    await expect(sut.isPutBackUndone(left)).resolves.toBe(false);
    await expect(sut.isPutBackUndone(back)).resolves.toBe(false);
  });

  it('asks the database nothing for no paths', async () => {
    await expect(new FoundFileRepository(defaultDatabase).getByPaths([])).resolves.toEqual([]);
  });

  describe('FL-1537 review', () => {
    it('lists by outcome in pages, counts by outcome and groups what waits by its decision', async () => {
      const database = await getKyselyDB('found_file_review');
      try {
        const sut = new FoundFileRepository(database);
        const owner = randomUUID();
        const lost = `/data/upload/${randomUUID()}`;
        const waiting = { outcome: 'needs' as const, assetId: null };
        await sut.upsert({ ...file(`${lost}/aa/1.jpg`), ...waiting, reason: 'no-owner', ownerId: null });
        await sut.upsert({ ...file(`${lost}/bb/2.jpg`), ...waiting, reason: 'no-owner', ownerId: null });
        await sut.upsert({ ...file('/data/library/gone/2020/3.jpg'), ...waiting, reason: 'no-owner', ownerId: null });
        await sut.upsert({
          ...file(`/data/upload/${owner}/aa/4.mov`),
          ...waiting,
          reason: 'over-limit',
          ownerId: owner,
        });
        await sut.upsert({ ...file(`/data/upload/${owner}/aa/5.jpg`), ownerId: owner });

        const counts = await sut.counts();
        expect(counts).toEqual(
          expect.arrayContaining([
            { outcome: 'needs', reason: 'no-owner', count: 3, sizeInBytes: 30 },
            { outcome: 'needs', reason: 'over-limit', count: 1, sizeInBytes: 10 },
            { outcome: 'spare', reason: null, count: 1, sizeInBytes: 10 },
          ]),
        );
        expect(await sut.needsGroups()).toEqual([
          { reason: 'no-owner', ownerId: null, folder: lost, count: 2, sizeInBytes: 20 },
          expect.objectContaining({ count: 1 }),
          expect.objectContaining({ count: 1 }),
        ]);
        expect(await sut.needsGroups()).toEqual(
          expect.arrayContaining([
            { reason: 'no-owner', ownerId: null, folder: '/data/library/gone', count: 1, sizeInBytes: 10 },
            { reason: 'over-limit', ownerId: owner, folder: null, count: 1, sizeInBytes: 10 },
          ]),
        );

        const inFolder = await sut.list({ outcome: 'needs', reason: 'no-owner', folder: lost, size: 1 });
        expect(inFolder).toHaveLength(1);
        const next = await sut.list({
          outcome: 'needs',
          reason: 'no-owner',
          folder: lost,
          size: 1,
          cursor: inFolder[0].id,
        });
        expect(next).toHaveLength(1);
        // pages follow the row id, so either file may come first; together they are the folder, once each
        expect([...inFolder, ...next].map(({ path }) => path).sort()).toEqual([`${lost}/aa/1.jpg`, `${lost}/bb/2.jpg`]);
        expect(await sut.list({ outcome: 'needs', ownerId: owner, size: 10 })).toHaveLength(1);

        // a file with no account of its own and no photo belongs to nobody
        expect((await sut.get(inFolder[0].id))?.effectiveOwnerId).toBeNull();
        await sut.delete(inFolder[0].id);
        expect(await sut.get(inFolder[0].id)).toBeUndefined();
      } finally {
        await database.destroy();
      }
    });
  });
});

it('FL-1537: undoing a put-back points the photo at its old path again, once', async () => {
  const db = await getKyselyDB('found_file_undo');
  const { ctx } = newMediumService(SyncService, { database: db, real: [], mock: [LoggingRepository] });
  try {
    const { user } = await ctx.newUser();
    const bytes = Buffer.from('a photo found on the drive');
    const sha1 = createHash('sha1').update(bytes).digest();
    const sha256 = createHash('sha256').update(bytes).digest();
    const lostPath = `/data/library/${user.id}/2020/08/IMG_3310.jpg`;
    const foundPath = `/data/upload/${user.id}/3f/9a/7c2e-41d0.jpg`;
    const { asset } = await ctx.newAsset({
      ownerId: user.id,
      originalPath: lostPath,
      checksum: sha1,
      checksumAlgorithm: ChecksumAlgorithm.sha1File,
    });
    const sut = new PhysicalFileRepository(db);
    await expect(
      sut.restoreLostOriginal({
        assetId: asset.id,
        expectedOriginalPath: lostPath,
        originalPath: foundPath,
        sha1,
        sha256,
        sizeInBytes: bytes.length,
        reason: 'restored_from_untracked_file',
      }),
    ).resolves.toBe(true);
    const read = () =>
      db
        .selectFrom('asset')
        .leftJoin('physical_file', 'physical_file.id', 'asset.physicalOriginalFileId')
        .select(['asset.originalPath', 'physical_file.path'])
        .where('asset.id', '=', asset.id)
        .executeTakeFirstOrThrow();
    await expect(read()).resolves.toEqual({ originalPath: foundPath, path: foundPath });

    const undo = () => sut.revertRestoredOriginal({ assetId: asset.id, foundPath, previousPath: lostPath });
    await expect(undo()).resolves.toBe(true);
    await expect(read()).resolves.toEqual({ originalPath: lostPath, path: lostPath });
    // the photo no longer points at the found file: there is nothing left to undo
    await expect(undo()).resolves.toBe(false);
  } finally {
    await db.destroy();
  }
});

it('FL-1579: finds the photos named like an XMP file without its ending, and whether they have one', async () => {
  const db = await getKyselyDB('found_file_named');
  const { ctx } = newMediumService(SyncService, { database: db, real: [], mock: [LoggingRepository] });
  try {
    const { user } = await ctx.newUser();
    const folder = `/data/upload/${user.id}/3f/9a`;
    const add = (name: string, patch: Record<string, unknown> = {}) =>
      ctx.newAsset({ ownerId: user.id, originalPath: `${folder}/${name}`, ...patch }).then(({ asset }) => asset);
    const one = await add('IMG_0001.jpg');
    const upper = await add('IMG_0002.HEIC');
    const live = await add('IMG_0003.heic');
    const motion = await add('IMG_0003.mov');
    const own = await add('IMG_0004.jpg');
    await ctx.newAssetFile({ assetId: own.id, type: AssetFileType.Sidecar, path: `${folder}/IMG_0004.jpg.xmp` });
    await add('IMG_0005.jpg', { deletedAt: new Date() });
    // names that only start the same, or sit in another folder, are other photos
    await add('IMG_00010.jpg');
    await add('IMG_0001.jpg.png');
    await ctx.newAsset({ ownerId: user.id, originalPath: `/data/upload/${user.id}/00/11/IMG_0001.jpg` });

    const sut = new FoundFileRepository(db);
    const stems = ['IMG_0001', 'IMG_0002', 'IMG_0003', 'IMG_0004', 'IMG_0005', 'IMG_0006'].map(
      (name) => `${folder}/${name}`,
    );
    const found = await sut.assetsNamed(stems, ['.jpg', '.JPG', '.heic', '.HEIC', '.mov', '.MOV']);
    expect(found.toSorted((a, b) => a.originalPath.localeCompare(b.originalPath))).toEqual([
      { id: one.id, originalPath: `${folder}/IMG_0001.jpg`, stem: `${folder}/IMG_0001`, hasSidecar: false },
      { id: upper.id, originalPath: `${folder}/IMG_0002.HEIC`, stem: `${folder}/IMG_0002`, hasSidecar: false },
      { id: live.id, originalPath: `${folder}/IMG_0003.heic`, stem: `${folder}/IMG_0003`, hasSidecar: false },
      { id: motion.id, originalPath: `${folder}/IMG_0003.mov`, stem: `${folder}/IMG_0003`, hasSidecar: false },
      { id: own.id, originalPath: `${folder}/IMG_0004.jpg`, stem: `${folder}/IMG_0004`, hasSidecar: true },
    ]);
    await expect(sut.assetsNamed([], ['.jpg'])).resolves.toEqual([]);
    await expect(sut.assetsNamed(stems, [])).resolves.toEqual([]);
  } finally {
    await db.destroy();
  }
});
