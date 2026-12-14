import { BadRequestException } from '@nestjs/common';
import { Kysely } from 'kysely';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  AssetStatus,
  AssetVisibility,
  MediaOperationDestination,
  MediaOperationKind,
  MediaOperationStatus,
} from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { TakeoutConflict, TakeoutRepository } from 'src/repositories/takeout.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { TakeoutService } from 'src/services/takeout.service.js';
import { tryPromise } from 'src/utils/promise.js';
import { TAKEOUT_DEFAULT_OPTIONS, takeoutStableId } from 'src/utils/takeout.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let defaultDatabase: Kysely<DB>;

const setup = () => {
  const { ctx } = newMediumService(BaseService, {
    database: defaultDatabase,
    real: [],
    mock: [LoggingRepository],
  });
  return { ctx, sut: new TakeoutRepository(defaultDatabase), operations: ctx.get(MediaOperationRepository) };
};

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

afterEach(async () => {
  await defaultDatabase.deleteFrom('takeout_import').execute();
  await defaultDatabase.deleteFrom('media_operation').execute();
});

/** One staged photo with an item, as a scan records it. */
const seedItem = async (
  sut: TakeoutRepository,
  importId: string,
  sourceId: string,
  { name = 'IMG_1.jpg', ...rest }: { name?: string; folder?: string; locked?: boolean; checksum?: Buffer } = {},
) => {
  const options = { name, ...rest };
  const folder = options.folder ?? 'Trip';
  const id = takeoutStableId(`${sourceId}:${folder}/${options.name}`);
  await sut.recordFile({
    id,
    importId,
    sourceId,
    entryName: `Takeout/Google Photos/${folder}/${options.name}`,
    relativePath: `${folder}/${options.name}`,
    folder,
    name: options.name,
    kind: 'image',
    path: `/staging/${id}`,
    size: 10,
    checksum: options.checksum ?? randomBytes(32),
    legacyChecksum: randomBytes(20),
    modifiedAt: new Date(0),
    metadata: null,
  });
  await sut.recordItem({
    id,
    importId,
    state: 'ready',
    metadata: { title: options.name },
    sidecarId: null,
    candidates: [],
    albums: [folder],
    warnings: ['no_sidecar'],
    locked: options.locked ?? false,
  });
  return id;
};

const seedImport = async (sut: TakeoutRepository, ownerId: string) => {
  const row = await sut.create(ownerId, 'Google Photos import', { ...TAKEOUT_DEFAULT_OPTIONS });
  const source = await sut.withImport(ownerId, row.id, (tx) =>
    sut.addSource(tx, { importId: row.id, name: 'takeout-001.zip', kind: 'zip', path: '/staging/a.zip', size: 100 }),
  );
  return { row, source };
};

const newOperation = (operations: MediaOperationRepository, ownerId: string, importId: string, action: string) =>
  operations.create({
    ownerId,
    kind: MediaOperationKind.TakeoutImport,
    destination: MediaOperationDestination.Local,
    label: 'Google Photos import',
    snapshot: { importId, action },
    settings: {},
  });

const requestService = (repository: TakeoutRepository) =>
  new TakeoutService(
    { setContext: vi.fn(), log: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    repository,
    { prepare: () => Promise.resolve('/staging/admission'), freeBytes: () => tryPromise(() => 1024 ** 4) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );

const staleAuth = (ownerId: string) => ({
  ...authStub.user1,
  user: { ...authStub.user1.user, id: ownerId, quotaSizeInBytes: 100, quotaUsageInBytes: 0 },
});

describe(TakeoutRepository.name, () => {
  it('admits archives using current database quota and usage rather than stale auth', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    await ctx.database
      .updateTable('user')
      .set({ quotaSizeInBytes: 10, quotaUsageInBytes: 8 })
      .where('id', '=', user.id)
      .execute();
    const row = await sut.create(user.id, 'Quota', { ...TAKEOUT_DEFAULT_OPTIONS });
    await expect(
      requestService(sut).addArchive(staleAuth(user.id), row.id, { name: 'takeout.zip', size: 6 }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(await sut.sources(row.id)).toEqual([]);
  });

  it('admits only one of two concurrent archives in different imports of the same account', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    await ctx.database
      .updateTable('user')
      .set({ quotaSizeInBytes: 10, quotaUsageInBytes: 0 })
      .where('id', '=', user.id)
      .execute();
    const first = await sut.create(user.id, 'First', { ...TAKEOUT_DEFAULT_OPTIONS });
    const second = await sut.create(user.id, 'Second', { ...TAKEOUT_DEFAULT_OPTIONS });
    const service = requestService(sut);
    const results = await Promise.allSettled([
      service.addArchive(staleAuth(user.id), first.id, { name: 'first.zip', size: 6 }),
      service.addArchive(staleAuth(user.id), second.id, { name: 'second.zip', size: 6 }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(BadRequestException);
    const sources = [...(await sut.sources(first.id)), ...(await sut.sources(second.id))];
    expect(sources).toHaveLength(1);
    expect(sources[0].size).toBe(6);
  });

  it('releases a failed admission and rolls back its staged bytes before the next attempt', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    await ctx.database
      .updateTable('user')
      .set({ quotaSizeInBytes: 10, quotaUsageInBytes: 0 })
      .where('id', '=', user.id)
      .execute();
    const row = await sut.create(user.id, 'Rollback', { ...TAKEOUT_DEFAULT_OPTIONS });
    await expect(
      sut.withImport(user.id, row.id, async (tx, _row, _operation, quota) => {
        expect(quota).toEqual({ quotaSizeInBytes: 10, quotaUsageInBytes: 0 });
        await sut.addSource(tx, {
          importId: row.id,
          name: 'failed.zip',
          kind: 'zip',
          path: '/staging/failed.zip',
          size: 6,
        });
        throw new Error('injected admission failure');
      }),
    ).rejects.toThrow('injected admission failure');
    expect(await sut.sources(row.id)).toEqual([]);
    await expect(
      requestService(sut).addArchive(staleAuth(user.id), row.id, { name: 'retry.zip', size: 6 }),
    ).resolves.toMatchObject({ size: 6 });
  });

  it('answers only to the import’s owner', async () => {
    const { ctx, sut } = setup();
    const { user: owner } = await ctx.newUser();
    const { user: other } = await ctx.newUser();
    const { row } = await seedImport(sut, owner.id);

    await expect(sut.get(owner.id, row.id)).resolves.toMatchObject({ id: row.id, phase: 'sources' });
    await expect(sut.get(other.id, row.id)).resolves.toBeUndefined();
    await expect(sut.withImport(other.id, row.id, () => Promise.resolve())).rejects.toThrow('Import not found');
  });

  it.each(['chosen', 'equal-count', 'skipped'] as const)(
    'upgrades a %s pending rescan to Locked without replacing its decision',
    async (mode) => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { row, source } = await seedImport(sut, user.id);
      const id = await seedItem(sut, row.id, source.id);
      const metadata = { title: 'IMG_1.jpg', description: 'Retained choice' };
      const candidate = { id: randomUUID(), path: 'Trip/original.json', metadata };
      const candidates = mode === 'equal-count' ? [candidate, { ...candidate, id: randomUUID() }] : [candidate];
      const state = mode === 'equal-count' ? 'review' : mode === 'skipped' ? 'skipped' : 'ready';
      await sut.recordItem({
        id,
        importId: row.id,
        state,
        metadata,
        sidecarId: candidate.id,
        candidates,
        albums: ['Trip'],
        warnings: [],
        locked: false,
      });
      const privateCandidate = {
        id: randomUUID(),
        path: 'Trip/private.json',
        metadata: { title: 'IMG_1.jpg', locked: true },
      };
      await sut.recordItem({
        id,
        importId: row.id,
        state: 'review',
        metadata: privateCandidate.metadata,
        sidecarId: privateCandidate.id,
        candidates: mode === 'equal-count' ? [candidate, privateCandidate] : [...candidates, privateCandidate],
        albums: ['Trip'],
        warnings: ['locked'],
        locked: true,
      });
      expect(await sut.getItem(row.id, id)).toMatchObject({
        state,
        metadata,
        sidecarId: candidate.id,
        candidates,
        locked: true,
        withheld: true,
        warnings: ['locked'],
      });
      expect(await sut.items(row.id, { offset: 0, limit: 50, includeLocked: false })).toEqual({ items: [], total: 0 });
    },
  );

  it('does not relabel an already published item through a later scan record', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { row, source } = await seedImport(sut, user.id);
    const id = await seedItem(sut, row.id, source.id);
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    await sut.itemAsset(id, asset.id, 'created');
    await sut.itemDone(id, 'imported');
    await sut.recordItem({
      id,
      importId: row.id,
      state: 'review',
      metadata: { title: 'Changed' },
      sidecarId: null,
      candidates: [],
      albums: ['Trip'],
      warnings: ['locked'],
      locked: true,
    });
    expect(await sut.getItem(row.id, id)).toMatchObject({ state: 'imported', assetId: asset.id, locked: false });
  });

  it('never unlocks a pending private item when a public rescan has more candidates', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { row, source } = await seedImport(sut, user.id);
    const id = await seedItem(sut, row.id, source.id, { locked: true });
    const candidate = { id: randomUUID(), path: 'Trip/public.json', metadata: { title: 'IMG_1.jpg' } };
    await sut.recordItem({
      id,
      importId: row.id,
      state: 'ready',
      metadata: candidate.metadata,
      sidecarId: candidate.id,
      candidates: [candidate],
      albums: ['Trip'],
      warnings: [],
      locked: false,
    });
    expect(await sut.getItem(row.id, id)).toMatchObject({ locked: true, withheld: true });
  });

  it('records a staged file once, however often the scan meets it', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { row, source } = await seedImport(sut, user.id);

    const id = await seedItem(sut, row.id, source.id, { name: 'IMG_1.jpg' });
    await seedItem(sut, row.id, source.id, { name: 'IMG_1.jpg' });

    expect(await sut.hasFile(id)).toBe(true);
    expect((await sut.counts(row.id)).files).toBe(1);
    expect((await sut.counts(row.id)).items).toBe(1);
  });

  it('never overwrites a decision, but takes more sidecars for an item still waiting', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { row, source } = await seedImport(sut, user.id);
    const id = await seedItem(sut, row.id, source.id, { name: 'IMG_1.jpg' });
    const candidate = { id: randomUUID(), path: 'Trip/IMG_1.jpg.json', metadata: { title: 'IMG_1.jpg' } };

    // A later scan found the sidecar in an archive added since.
    await sut.recordItem({
      id,
      importId: row.id,
      state: 'ready',
      metadata: candidate.metadata,
      sidecarId: candidate.id,
      candidates: [candidate],
      albums: ['Trip'],
      warnings: [],
      locked: false,
    });
    expect((await sut.getItem(row.id, id))?.sidecarId).toBe(candidate.id);

    // Once a sidecar is chosen, a scan changes nothing.
    await sut.recordItem({
      id,
      importId: row.id,
      state: 'review',
      metadata: { title: 'IMG_1.jpg' },
      sidecarId: null,
      candidates: [candidate, { ...candidate, id: randomUUID() }],
      albums: ['Trip'],
      warnings: ['ambiguous_sidecar'],
      locked: false,
    });
    expect(await sut.getItem(row.id, id)).toMatchObject({ state: 'ready', sidecarId: candidate.id });
  });

  it('lets one job at a time hold an import', async () => {
    const { ctx, sut, operations } = setup();
    const { user } = await ctx.newUser();
    const { row } = await seedImport(sut, user.id);
    const first = await newOperation(operations, user.id, row.id, 'scan');
    const second = await newOperation(operations, user.id, row.id, 'scan');

    await expect(sut.claimRun(row.id, first.id)).resolves.toBe(true);
    await expect(sut.claimRun(row.id, first.id)).resolves.toBe(true);
    await expect(sut.claimRun(row.id, second.id)).resolves.toBe(false);

    await ctx.database
      .updateTable('media_operation')
      .set({ status: MediaOperationStatus.Failed })
      .where('id', '=', first.id)
      .execute();
    await expect(sut.claimRun(row.id, second.id)).resolves.toBe(true);
  });

  it('reports the latest job of each step, never another owner’s', async () => {
    const { ctx, sut, operations } = setup();
    const { user } = await ctx.newUser();
    const { user: other } = await ctx.newUser();
    const { row } = await seedImport(sut, user.id);
    await newOperation(operations, user.id, row.id, 'scan');
    const scan = await newOperation(operations, user.id, row.id, 'scan');
    const importing = await newOperation(operations, user.id, row.id, 'import');
    await newOperation(operations, other.id, row.id, 'import');

    const latest = await sut.latestOperations(user.id, [row.id]);

    expect(latest.map(({ operation }) => operation.id).sort()).toEqual([scan.id, importing.id].sort());
  });

  it('leaves Locked items out of a listing for a locked session and counts them', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { row, source } = await seedImport(sut, user.id);
    await seedItem(sut, row.id, source.id, { name: 'IMG_1.jpg' });
    await seedItem(sut, row.id, source.id, { name: 'IMG_2.jpg', folder: 'Locked Folder', locked: true });

    const hidden = await sut.items(row.id, { offset: 0, limit: 50, includeLocked: false });
    const shown = await sut.items(row.id, { offset: 0, limit: 50, includeLocked: true });

    expect(hidden.items.map((item) => item.name)).toEqual(['IMG_1.jpg']);
    expect(hidden.total).toBe(1);
    expect(shown.total).toBe(2);
    expect((await sut.counts(row.id)).hiddenLocked).toBe(1);
  });

  it('also withholds an item that matched a photo already Locked in the library', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { row, source } = await seedImport(sut, user.id);
    const { asset } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });
    const matched = await seedItem(sut, row.id, source.id, { name: 'IMG_1.jpg' });
    await seedItem(sut, row.id, source.id, { name: 'IMG_2.jpg' });
    await sut.itemAsset(matched, asset.id, 'matched');

    const hidden = await sut.items(row.id, { offset: 0, limit: 50, includeLocked: false });

    expect(hidden.items.map((item) => item.name)).toEqual(['IMG_2.jpg']);
    expect((await sut.counts(row.id)).hiddenLocked).toBe(1);
    expect(await sut.albums(row.id, false)).toEqual([{ folder: 'Trip', count: 1 }]);
    expect(await sut.albums(row.id, true)).toEqual([{ folder: 'Trip', count: 2 }]);
  });

  it('counts what is already in the owner’s library by checksum', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { user: other } = await ctx.newUser();
    const { row, source } = await seedImport(sut, user.id);
    const checksum = randomBytes(32);
    await ctx.newAsset({ ownerId: user.id, checksum });
    const elsewhere = randomBytes(32);
    await ctx.newAsset({ ownerId: other.id, checksum: elsewhere });
    await seedItem(sut, row.id, source.id, { name: 'IMG_1.jpg', checksum });
    await seedItem(sut, row.id, source.id, { name: 'IMG_2.jpg', checksum: elsewhere });
    await seedItem(sut, row.id, source.id, { name: 'IMG_3.jpg' });

    await expect(sut.matchSummary(user.id, row.id)).resolves.toEqual({ matchedOriginals: 1, inTrash: 0, newAssets: 2 });
  });

  it('counts a photo only the trash holds apart from what the library already has', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { row, source } = await seedImport(sut, user.id);
    const kept = randomBytes(32);
    const trashed = randomBytes(32);
    await ctx.newAsset({ ownerId: user.id, checksum: kept });
    await ctx.newAsset({ ownerId: user.id, checksum: trashed, deletedAt: new Date(), status: AssetStatus.Trashed });
    await seedItem(sut, row.id, source.id, { name: 'IMG_1.jpg', checksum: kept });
    await seedItem(sut, row.id, source.id, { name: 'IMG_2.jpg', checksum: trashed });
    // An original that went offline has `deletedAt` too, but there is nothing to restore in the trash.
    const offline = randomBytes(32);
    await ctx.newAsset({ ownerId: user.id, checksum: offline, deletedAt: new Date(), status: AssetStatus.Active });
    await seedItem(sut, row.id, source.id, { name: 'IMG_4.jpg', checksum: offline });
    await seedItem(sut, row.id, source.id, { name: 'IMG_3.jpg' });

    await expect(sut.matchSummary(user.id, row.id)).resolves.toEqual({ matchedOriginals: 1, inTrash: 1, newAssets: 1 });
  });

  it('counts an album copy of a photo once, as the importer adds it once (FL-658)', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { row, source } = await seedImport(sut, user.id);
    // Google Photos exports a photo in its year folder and again in each album that holds it.
    const fresh = randomBytes(32);
    await seedItem(sut, row.id, source.id, { folder: 'Photos from 2024', name: 'IMG_1.jpg', checksum: fresh });
    await seedItem(sut, row.id, source.id, { folder: 'Beach', name: 'IMG_1.jpg', checksum: fresh });
    await seedItem(sut, row.id, source.id, { folder: 'Summer', name: 'IMG_1(1).jpg', checksum: fresh });
    await seedItem(sut, row.id, source.id, { folder: 'Photos from 2024', name: 'IMG_2.jpg' });
    const owned = randomBytes(32);
    await ctx.newAsset({ ownerId: user.id, checksum: owned });
    await seedItem(sut, row.id, source.id, { folder: 'Photos from 2024', name: 'IMG_3.jpg', checksum: owned });
    await seedItem(sut, row.id, source.id, { folder: 'Beach', name: 'IMG_3.jpg', checksum: owned });

    await expect(sut.matchSummary(user.id, row.id)).resolves.toEqual({ matchedOriginals: 1, inTrash: 0, newAssets: 2 });
  });

  it('counts the photos a run still imports once each, as the check step does (FL-668)', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { row, source } = await seedImport(sut, user.id);
    const shared = randomBytes(32);
    await seedItem(sut, row.id, source.id, { folder: 'Photos from 2024', name: 'IMG_1.jpg', checksum: shared });
    await seedItem(sut, row.id, source.id, { folder: 'Beach', name: 'IMG_1.jpg', checksum: shared });
    await seedItem(sut, row.id, source.id, { folder: 'Photos from 2024', name: 'IMG_2.jpg' });
    const finished = await seedItem(sut, row.id, source.id, { folder: 'Photos from 2024', name: 'IMG_3.jpg' });
    await sut.itemDone(finished, 'imported');

    await expect(sut.pendingPhotos(row.id)).resolves.toEqual({ total: 2, alreadyIn: [] });
    // the photos still to import are the ones the check step counts
    const summary = await sut.matchSummary(user.id, row.id);
    expect(summary.matchedOriginals + summary.newAssets).toBe(2);
  });

  it('leaves a photo already brought in out of a retry’s total (FL-668)', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { row, source } = await seedImport(sut, user.id);
    // the year-folder copy came in; the album copy failed and is back to ready for the retry
    const done = randomBytes(32);
    const imported = await seedItem(sut, row.id, source.id, {
      folder: 'Photos from 2024',
      name: 'IMG_1.jpg',
      checksum: done,
    });
    await sut.itemDone(imported, 'imported');
    await seedItem(sut, row.id, source.id, { folder: 'Beach', name: 'IMG_1.jpg', checksum: done });
    await seedItem(sut, row.id, source.id, { folder: 'Photos from 2024', name: 'IMG_2.jpg' });

    const { total, alreadyIn } = await sut.pendingPhotos(row.id);
    expect(total).toBe(1);
    expect(alreadyIn.map((checksum) => checksum.toString('hex'))).toEqual([done.toString('hex')]);
  });

  it('reuses the album a folder became only while the owner still has it', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { album } = await ctx.newAlbum({ ownerId: user.id, albumName: 'Trip' });

    await expect(sut.setAlbumFor(user.id, '', 'Trip', album.id)).resolves.toBe(album.id);
    await expect(sut.getAlbumFor(user.id, '', 'Trip')).resolves.toBe(album.id);

    await ctx.database.updateTable('album').set({ deletedAt: new Date() }).where('id', '=', album.id).execute();
    await expect(sut.getAlbumFor(user.id, '', 'Trip')).resolves.toBeUndefined();
    await expect(sut.isFolderAlbumRemoved(user.id, '', 'Trip')).resolves.toBe(true);
  });

  it('remembers a folder album the person deleted, so it is not made again (FL-1840)', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { album } = await ctx.newAlbum({ ownerId: user.id, albumName: 'Trip' });
    const { album: replacement } = await ctx.newAlbum({ ownerId: user.id, albumName: 'Trip' });
    await sut.setAlbumFor(user.id, '', 'Trip', album.id);

    await ctx.database.deleteFrom('album').where('id', '=', album.id).execute();

    await expect(sut.getAlbumFor(user.id, '', 'Trip')).resolves.toBeUndefined();
    await expect(sut.isFolderAlbumRemoved(user.id, '', 'Trip')).resolves.toBe(true);
    // a run that made one anyway (racing the delete) is told to drop it
    await expect(sut.setAlbumFor(user.id, '', 'Trip', replacement.id)).resolves.toBeNull();
  });

  it('tells a run racing a move to the trash to drop the album it made (FL-1840)', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { album } = await ctx.newAlbum({ ownerId: user.id, albumName: 'Trip' });
    const { album: replacement } = await ctx.newAlbum({ ownerId: user.id, albumName: 'Trip' });
    await sut.setAlbumFor(user.id, '', 'Trip', album.id);
    await ctx.database.updateTable('album').set({ deletedAt: new Date() }).where('id', '=', album.id).execute();

    await expect(sut.setAlbumFor(user.id, '', 'Trip', replacement.id)).resolves.toBeNull();
  });

  it('keeps each source’s albums apart: a Dropbox "Trips" and a Drive "Trips" (FL-1840)', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { album: dropbox } = await ctx.newAlbum({ ownerId: user.id, albumName: 'Trips' });
    const { album: drive } = await ctx.newAlbum({ ownerId: user.id, albumName: 'Trips' });
    const dropboxId = '019a0000-0000-7000-8000-000000000001';
    const driveId = '019a0000-0000-7000-8000-000000000002';

    await expect(sut.setAlbumFor(user.id, dropboxId, 'Trips', dropbox.id)).resolves.toBe(dropbox.id);
    await expect(sut.setAlbumFor(user.id, driveId, 'Trips', drive.id)).resolves.toBe(drive.id);
    await expect(sut.getAlbumFor(user.id, dropboxId, 'Trips')).resolves.toBe(dropbox.id);
    await expect(sut.getAlbumFor(user.id, driveId, 'Trips')).resolves.toBe(drive.id);
    await expect(sut.getAlbumFor(user.id, '', 'Trips')).resolves.toBeUndefined();
  });

  it('closes archive uploads once the scan has started', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { row, source } = await seedImport(sut, user.id);
    await sut.withImport(user.id, row.id, (tx) => sut.setPhase(tx, row.id, 'scanning'));

    await expect(sut.writeChunk(user.id, row.id, source.id, () => Promise.resolve(10))).rejects.toBeInstanceOf(
      TakeoutConflict,
    );
  });

  it('refuses a second Live Photo pair that shares a part with an approved one', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { row, source } = await seedImport(sut, user.id);
    const photo = await seedItem(sut, row.id, source.id, { name: 'IMG_1.HEIC' });
    const video = await seedItem(sut, row.id, source.id, { name: 'IMG_1.MP4' });
    const other = await seedItem(sut, row.id, source.id, { name: 'IMG_1(1).MP4' });
    await sut.recordPair(row.id, photo, video);
    await sut.recordPair(row.id, photo, other);

    await sut.withImport(user.id, row.id, (tx) => sut.decidePair(tx, row.id, photo, video, true));
    await expect(
      sut.withImport(user.id, row.id, (tx) => sut.decidePair(tx, row.id, photo, other, true)),
    ).rejects.toBeInstanceOf(TakeoutConflict);
    expect((await sut.counts(row.id)).suggestedPairs).toBe(1);
  });

  it('gives failed items their automatic retry and imports only what is still to do', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { row, source } = await seedImport(sut, user.id);
    const done = await seedItem(sut, row.id, source.id, { name: 'IMG_1.jpg' });
    const failed = await seedItem(sut, row.id, source.id, { name: 'IMG_2.jpg' });
    await sut.itemDone(done, 'imported');
    await sut.itemDone(failed, 'failed', 'Album membership could not be restored');

    expect(await sut.pendingItems(row.id, 50)).toEqual([]);
    await expect(sut.retryFailed(row.id)).resolves.toBe(1);
    expect((await sut.pendingItems(row.id, 50)).map((item) => item.id)).toEqual([failed]);
  });

  it('imports unclear photos with their chosen details, and trashed photos only when asked', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { row, source } = await seedImport(sut, user.id);
    const unclear = await seedItem(sut, row.id, source.id, { name: 'IMG_1.jpg' });
    const trashed = await seedItem(sut, row.id, source.id, { name: 'IMG_2.jpg' });
    const chosen = { title: 'IMG_1.jpg', description: 'most likely' };
    await defaultDatabase
      .updateTable('takeout_item')
      .set({ state: 'review', sidecarId: unclear, metadata: chosen as never })
      .where('id', '=', unclear)
      .execute();
    await defaultDatabase
      .updateTable('takeout_item')
      .set({ state: 'skipped', warnings: ['trashed'] as never })
      .where('id', '=', trashed)
      .execute();

    await sut.withImport(user.id, row.id, (tx) => sut.releaseReview(tx, row.id));
    await expect(sut.getItem(row.id, unclear)).resolves.toMatchObject({
      state: 'ready',
      sidecarId: unclear,
      metadata: chosen,
    });
    await expect(sut.getItem(row.id, trashed)).resolves.toMatchObject({ state: 'skipped' });

    await sut.withImport(user.id, row.id, (tx) => sut.includeTrashed(tx, row.id));
    await expect(sut.getItem(row.id, trashed)).resolves.toMatchObject({ state: 'ready' });
  });

  describe('another export’s format (FL-1045)', () => {
    /** One staged photo of a Flickr export with its item, as the scan records it; the fixture is made up. */
    const seedFlickr = async (
      sut: TakeoutRepository,
      importId: string,
      sourceId: string,
      name: string,
      item: {
        metadata?: Record<string, unknown>;
        candidates?: Array<{ id: string; path: string; metadata: Record<string, unknown> }>;
        albums?: string[];
        warnings?: string[];
      } = {},
    ) => {
      const id = takeoutStableId(`${sourceId}:${name}`);
      await sut.recordFile({
        id,
        importId,
        sourceId,
        entryName: name,
        relativePath: name,
        folder: '',
        name,
        kind: 'image',
        path: `/staging/${id}`,
        size: 10,
        checksum: randomBytes(32),
        legacyChecksum: randomBytes(20),
        modifiedAt: new Date(0),
        metadata: null,
      });
      await sut.recordItem({
        id,
        importId,
        state: 'ready',
        metadata: { title: name, ...item.metadata } as never,
        sidecarId: null,
        candidates: (item.candidates ?? []) as never,
        albums: item.albums ?? [],
        warnings: (item.warnings ?? []) as never,
        locked: false,
        refreshAlbums: true,
      });
      return id;
    };

    const seedFlickrImport = async (sut: TakeoutRepository, ownerId: string) => {
      const row = await sut.create(ownerId, 'Flickr import', { ...TAKEOUT_DEFAULT_OPTIONS, format: 'flickr' });
      const add = (name: string) =>
        sut.withImport(ownerId, row.id, (tx) =>
          sut.addSource(tx, { importId: row.id, name, kind: 'zip', path: `/staging/${name}`, size: 100 }),
        );
      return { row, photos: await add('data-download-1.zip'), account: await add('account-data.zip') };
    };

    it('keeps the format on the import and reads every part’s files together', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { row, photos, account } = await seedFlickrImport(sut, user.id);
      await seedFlickr(sut, row.id, photos.id, 'sunset_49213456789_o.jpg');
      const sidecarId = takeoutStableId(`${account.id}:photo_49213456789.json`);
      await sut.recordFile({
        id: sidecarId,
        importId: row.id,
        sourceId: account.id,
        entryName: 'photo_49213456789.json',
        relativePath: 'photo_49213456789.json',
        folder: '',
        name: 'photo_49213456789.json',
        kind: 'sidecar',
        path: `/staging/${sidecarId}`,
        size: 10,
        checksum: randomBytes(32),
        legacyChecksum: randomBytes(20),
        modifiedAt: new Date(0),
        metadata: { title: 'Sunset', flickr: { photoId: '49213456789', albums: [], albumIds: [] } } as never,
      });

      expect((await sut.get(user.id, row.id))?.options).toMatchObject({ format: 'flickr' });
      const files = await sut.flickrJoinFiles(row.id);
      expect(files.map((file) => file.name).toSorted()).toEqual(['photo_49213456789.json', 'sunset_49213456789_o.jpg']);
      expect(files.find((file) => file.kind === 'sidecar')?.metadata).toMatchObject({
        flickr: { photoId: '49213456789' },
      });
    });

    it('marks private photos for Locked only when asked, and withholds them from then on', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { row, photos } = await seedFlickrImport(sut, user.id);
      const open = await seedFlickr(sut, row.id, photos.id, 'public_1_o.jpg');
      const secret = await seedFlickr(sut, row.id, photos.id, 'private_2_o.jpg', { metadata: { private: true } });
      // Its chosen details are public, but details it could still take are private: it stays private either way.
      const disputed = await seedFlickr(sut, row.id, photos.id, 'disputed_3_o.jpg', {
        candidates: [
          { id: randomUUID(), path: 'photo_3.json', metadata: { title: 'A' } },
          { id: randomUUID(), path: 'photo_3.json', metadata: { title: 'B', private: true } },
        ],
      });
      const done = await seedFlickr(sut, row.id, photos.id, 'done_4_o.jpg', { metadata: { private: true } });
      await sut.itemDone(done, 'imported');

      // Nothing is Locked until the owner asks.
      expect((await sut.counts(row.id)).hiddenLocked).toBe(0);
      expect((await sut.items(row.id, { offset: 0, limit: 100, includeLocked: false })).total).toBe(4);

      await sut.withImport(user.id, row.id, (tx) => sut.lockPrivate(tx, row.id));

      await expect(sut.getItem(row.id, open)).resolves.toMatchObject({ locked: false, withheld: false });
      await expect(sut.getItem(row.id, secret)).resolves.toMatchObject({
        locked: true,
        withheld: true,
        warnings: ['locked'],
      });
      await expect(sut.getItem(row.id, disputed)).resolves.toMatchObject({ locked: true });
      // A photo already brought in as a normal photo is not changed behind the owner's back.
      await expect(sut.getItem(row.id, done)).resolves.toMatchObject({ locked: false });
      expect((await sut.counts(row.id)).hiddenLocked).toBe(2);
      const listed = await sut.items(row.id, { offset: 0, limit: 100, includeLocked: false });
      expect(listed.items.map((item) => item.id).toSorted()).toEqual([open, done].toSorted());

      // Asking twice changes nothing more.
      await sut.withImport(user.id, row.id, (tx) => sut.lockPrivate(tx, row.id));
      await expect(sut.getItem(row.id, secret)).resolves.toMatchObject({ warnings: ['locked'] });
    });

    it('marks a photo without readable details for Locked too, when asked to fail closed', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { row, photos } = await seedFlickrImport(sut, user.id);
      const open = await seedFlickr(sut, row.id, photos.id, 'public_1_o.jpg');
      const bare = await seedFlickr(sut, row.id, photos.id, 'bare_2_o.jpg', { warnings: ['no_sidecar'] });

      await sut.withImport(user.id, row.id, (tx) => sut.lockPrivate(tx, row.id));
      await expect(sut.getItem(row.id, bare)).resolves.toMatchObject({ locked: false });

      await sut.withImport(user.id, row.id, (tx) => sut.lockPrivate(tx, row.id, true));
      await expect(sut.getItem(row.id, bare)).resolves.toMatchObject({
        locked: true,
        withheld: true,
        warnings: ['no_sidecar', 'locked'],
      });
      await expect(sut.getItem(row.id, open)).resolves.toMatchObject({ locked: false });
    });

    it('lists the albums the export names with their counts, leaving Locked items out for a locked session', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { row, photos } = await seedFlickrImport(sut, user.id);
      await seedFlickr(sut, row.id, photos.id, 'a_1_o.jpg', { albums: ['Trips', '2019'] });
      await seedFlickr(sut, row.id, photos.id, 'b_2_o.jpg', { albums: ['Trips'] });
      await seedFlickr(sut, row.id, photos.id, 'c_3_o.jpg', {
        albums: ['Trips', 'Private'],
        metadata: { private: true },
      });
      await seedFlickr(sut, row.id, photos.id, 'd_4_o.jpg');

      await expect(sut.itemAlbums(row.id, false)).resolves.toEqual([
        { folder: '2019', count: 1 },
        { folder: 'Private', count: 1 },
        { folder: 'Trips', count: 3 },
      ]);
      // A flat export has no folders, so the folder listing has nothing to say.
      await expect(sut.albums(row.id, true)).resolves.toEqual([]);

      await sut.withImport(user.id, row.id, (tx) => sut.lockPrivate(tx, row.id));
      await expect(sut.itemAlbums(row.id, false)).resolves.toEqual([
        { folder: '2019', count: 1 },
        { folder: 'Trips', count: 2 },
      ]);
      await expect(sut.itemAlbums(row.id, true)).resolves.toEqual([
        { folder: '2019', count: 1 },
        { folder: 'Private', count: 1 },
        { folder: 'Trips', count: 3 },
      ]);
    });

    it('counts the photos imported without their details', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { row, photos } = await seedFlickrImport(sut, user.id);
      await seedFlickr(sut, row.id, photos.id, 'a_1_o.jpg');
      await seedFlickr(sut, row.id, photos.id, 'b_2_o.jpg', { warnings: ['no_sidecar'] });
      const imported = await seedFlickr(sut, row.id, photos.id, 'c_3_o.jpg', { warnings: ['no_sidecar'] });
      await sut.itemDone(imported, 'imported');

      await expect(sut.report(row.id)).resolves.toEqual({ missingMetadata: 2 });
    });

    it('takes albums a later scan learned of for items still waiting, never for one already imported', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { row, photos } = await seedFlickrImport(sut, user.id);
      const waiting = await seedFlickr(sut, row.id, photos.id, 'a_1_o.jpg', { albums: ['Trips'] });
      const imported = await seedFlickr(sut, row.id, photos.id, 'b_2_o.jpg', { albums: ['Trips'] });
      await sut.itemDone(imported, 'imported');

      // `albums.json` arrived in a part added after the first scan.
      for (const id of [waiting, imported]) {
        await sut.recordItem({
          id,
          importId: row.id,
          state: 'ready',
          metadata: { title: 'x' },
          sidecarId: null,
          candidates: [],
          albums: ['Trips', 'Favourites'],
          warnings: [],
          locked: false,
          refreshAlbums: true,
        });
      }

      await expect(sut.getItem(row.id, waiting)).resolves.toMatchObject({ albums: ['Trips', 'Favourites'] });
      await expect(sut.getItem(row.id, imported)).resolves.toMatchObject({ albums: ['Trips'], state: 'imported' });
    });

    it('keeps a Flickr album apart from a Google Photos folder of the same name', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { album: google } = await ctx.newAlbum({ ownerId: user.id, albumName: 'Trips' });
      const { album: flickr } = await ctx.newAlbum({ ownerId: user.id, albumName: 'Trips' });

      await expect(sut.setAlbumFor(user.id, '', 'Trips', google.id)).resolves.toBe(google.id);
      await expect(sut.setAlbumFor(user.id, 'flickr', 'Trips', flickr.id)).resolves.toBe(flickr.id);
      await expect(sut.getAlbumFor(user.id, '', 'Trips')).resolves.toBe(google.id);
      await expect(sut.getAlbumFor(user.id, 'flickr', 'Trips')).resolves.toBe(flickr.id);
    });
  });

  it('reads a chat export’s files across folders and sums what its chats leave out (FL-1048)', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { row, source } = await seedImport(sut, user.id);
    const photo = await seedItem(sut, row.id, source.id, { name: 'IMG-20240102-WA0001.jpg', folder: 'Media' });
    const chats = [
      { stickers: 2, voiceNotes: 1, audio: 0, documents: 3, other: 0, notIncluded: 4 },
      { stickers: 1, voiceNotes: 0, audio: 5, documents: 0, other: 6, notIncluded: 0 },
    ];
    for (const [index, skipped] of chats.entries()) {
      const name = `chat-${index}.txt`;
      const id = takeoutStableId(`${source.id}:${name}`);
      await sut.recordFile({
        id,
        importId: row.id,
        sourceId: source.id,
        entryName: name,
        relativePath: name,
        folder: '',
        name,
        kind: 'sidecar',
        path: `/staging/${id}`,
        size: 10,
        checksum: randomBytes(32),
        legacyChecksum: randomBytes(20),
        modifiedAt: new Date(0),
        metadata: { chat: { skipped } } as never,
      });
    }

    const files = await sut.files(row.id);
    expect(files).toHaveLength(3);
    expect(files.find(({ id }) => id === photo)).toMatchObject({ folder: 'Media', path: `/staging/${photo}` });
    await expect(sut.chatSkipped(row.id)).resolves.toEqual({
      skippedStickers: 3,
      skippedVoiceNotes: 1,
      skippedAudio: 5,
      skippedDocuments: 3,
      skippedOther: 6,
      notIncluded: 4,
    });
  });

  it('finds only photos that still carry exactly what an import up to 1.3.12 wrote (FL-2092)', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const takenAt = '2025-08-18T01:45:00.000Z';
    const seed = async (
      exif: { dateTimeOriginal?: Date; timeZone?: string; lockedProperties?: ('dateTimeOriginal' | 'timeZone')[] } = {},
      { resultKind = 'created' as const, format }: { resultKind?: 'created' | 'matched'; format?: string } = {},
    ) => {
      const { row, source } = await seedImport(sut, user.id);
      const itemId = await seedItem(sut, row.id, source.id);
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({
        assetId: asset.id,
        dateTimeOriginal: new Date(takenAt),
        timeZone: 'UTC',
        lockedProperties: ['dateTimeOriginal', 'timeZone'],
        ...exif,
      });
      await sut.itemAsset(itemId, asset.id, resultKind);
      await defaultDatabase
        .updateTable('takeout_item')
        .set({ metadata: { title: 'IMG_1.jpg', takenAt } })
        .where('id', '=', itemId)
        .execute();
      if (format) {
        await defaultDatabase
          .updateTable('takeout_import')
          .set({ options: { ...TAKEOUT_DEFAULT_OPTIONS, format } })
          .where('id', '=', row.id)
          .execute();
      }
      return asset.id;
    };

    const left = await seed();
    await seed({ timeZone: 'America/Edmonton' }); // the owner chose a zone
    await seed({ dateTimeOriginal: new Date('2025-08-18T02:45:00.000Z') }); // the owner moved the date
    await seed({ lockedProperties: ['dateTimeOriginal'] }); // already corrected
    await seed({}, { resultKind: 'matched' }); // in the library before the import
    await seed({}, { format: 'flickr' }); // a clock time, kept as Flickr shows it

    await expect(sut.assetsLeftInUtc()).resolves.toEqual([left]);
  });
});
