import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import { StorageCore } from 'src/cores/storage.core.js';
import { AssetType, AssetVisibility, MediaOperationKind, MediaOperationStatus } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { StudioEditorImportRepository } from 'src/repositories/studio-editor-import.repository.js';
import { StudioProjectRepository } from 'src/repositories/studio-project.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { StudioEditorImportService } from 'src/services/studio-editor-import.service.js';
import { MAX_DOCUMENT_BYTES } from 'src/utils/studio-interchange/readers/zip-limits.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

// FL-1542 / FL-1543: the editor import job against Postgres: queueing, claiming, retrying,
// idempotent builds, refusing hostile files, and never offering a Locked, hidden or trashed item.
const fixtures = fileURLToPath(new URL('../../../fixtures/studio-interchange/', import.meta.url));
const fcpxml = readFileSync(join(fixtures, 'lake-day.fcpxml'));

let db: Kysely<DB>;
let operations: MediaOperationRepository;
let projects: StudioProjectRepository;
let repository: StudioEditorImportRepository;
let directory: string;

beforeAll(async () => {
  db = await getKyselyDB();
  operations = new MediaOperationRepository(db);
  projects = new StudioProjectRepository(db);
  repository = new StudioEditorImportRepository(db);
  directory = await mkdtemp(join(tmpdir(), 'editor-import-medium-'));
  // Keeping the project file builds its staging path under the media folder.
  StorageCore.setMediaLocation(directory);
});
afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
  await db?.destroy();
});
afterEach(async () => {
  await db.deleteFrom('media_operation').where('kind', '=', MediaOperationKind.StudioEditorImport).execute();
});

/** A ZIP with one deflated entry. */
const deflatedZip = (name: string, data: Buffer) => {
  const payload = deflateRawSync(data, { level: 9 });
  const fileName = Buffer.from(name, 'utf8');
  const local = Buffer.alloc(30 + fileName.length);
  local.writeUInt32LE(0x04_03_4b_50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc32(data), 14);
  local.writeUInt32LE(payload.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(fileName.length, 26);
  fileName.copy(local, 30);
  const central = Buffer.alloc(46 + fileName.length);
  central.writeUInt32LE(0x02_01_4b_50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(crc32(data), 16);
  central.writeUInt32LE(payload.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(fileName.length, 28);
  fileName.copy(central, 46);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06_05_4b_50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(local.length + payload.length, 16);
  return Buffer.concat([local, payload, central, end]);
};

const setup = async () => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const { user } = await ctx.newUser();
  const auth = factory.auth({ user: { id: user.id } });
  const logger = { setContext: vi.fn(), warn: vi.fn(), log: vi.fn() };
  const storage = new StorageRepository(logger as never);
  // Keeping the project file stages a copy in the media folder; the import service itself is mocked.
  vi.spyOn(storage, 'mkdirSync').mockReturnValue(undefined);
  vi.spyOn(storage, 'copyFile').mockResolvedValue(undefined);
  const keepEditorOriginal = vi.fn().mockResolvedValue({});
  const sut = new StudioEditorImportService(
    logger as never,
    operations,
    projects,
    repository,
    { abortUpload: vi.fn().mockResolvedValue(undefined) } as never,
    { getMediaFacts: vi.fn().mockRejectedValue(new Error('not probed')) } as never,
    { uploadAsset: vi.fn() } as never,
    { create: vi.fn().mockResolvedValue({ id: randomUUID() }) } as never,
    { get: vi.fn().mockResolvedValue({ ...user, quotaSizeInBytes: null, quotaUsageInBytes: 0 }) } as never,
    storage,
    { isVideoLookAlikeEnabled: vi.fn().mockResolvedValue(false), findVideoLookAlikes: vi.fn() } as never,
    { keepEditorOriginal, getEditorOriginal: vi.fn().mockResolvedValue(undefined) } as never,
    { compare: vi.fn() } as never,
  );

  /** Store a project file the way the upload route does: reserve, write, register. */
  const uploadFile = async (fileName: string, write: (path: string) => Promise<number>) => {
    const path = join(directory, `${randomUUID()}.upload`);
    const size = await write(path);
    const reservation = await projects.createUpload({
      ownerId: user.id,
      path,
      sizeBytes: size,
      digest: '',
      originalFileName: '',
      manifest: {},
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    return sut.registerUpload(auth, { path, size, originalname: fileName } as Express.Multer.File, reservation.id);
  };
  const upload = (fileName: string, bytes: Buffer) =>
    uploadFile(fileName, async (path) => {
      await writeFile(path, bytes);
      return bytes.length;
    });
  const row = (id: string) =>
    db.selectFrom('media_operation').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  return { ctx, user, auth, sut, storage, upload, uploadFile, row, keepEditorOriginal, logger };
};

describe('Studio editor import job (FL-1542)', () => {
  it('checks a project, then builds it once however often its build runs', async () => {
    const { ctx, user, auth, sut, upload, row, keepEditorOriginal, logger } = await setup();
    const { asset } = await ctx.newAsset({
      ownerId: user.id,
      originalFileName: 'Lake morning.mov',
      type: AssetType.Video,
    });
    const file = await upload('Lake day.fcpxml', fcpxml);

    const queued = await sut.create(auth, { uploadId: file.id });
    await sut.drain();
    const checked = await sut.get(auth, queued.id);
    expect(checked).toMatchObject({ status: MediaOperationStatus.Completed, stage: 'check', step: 'done' });
    expect(checked.check!.timelines).toEqual([expect.objectContaining({ index: 0, name: 'Lake day' })]);
    expect(checked.check!.media.find((item) => item.name === 'Lake morning.mov')).toMatchObject({
      assetId: asset.id,
    });

    const { jobs } = await sut.start(auth, queued.id, {
      timelines: [0],
      media: [{ key: checked.check!.media.find((item) => item.assetId === asset.id)!.key, assetId: asset.id }],
    });
    expect(jobs).toHaveLength(1);
    await sut.drain();
    const built = await sut.get(auth, jobs[0].id);
    // Any failure says why here, before the status does.
    expect(logger.warn.mock.calls).toEqual([]);
    expect(built).toMatchObject({ status: MediaOperationStatus.Completed, stage: 'build' });
    const { found, matched, added, placeholders, total } = built.build!.media;
    expect(found + matched + added + placeholders).toBe(total);

    // The job runs again from the start, as after a worker lost its claim: still one project.
    await db
      .updateTable('media_operation')
      .set({ status: MediaOperationStatus.Queued, result: null, progress: 0, claimToken: null, claimedBy: null })
      .where('id', '=', jobs[0].id)
      .execute();
    await sut.drain();
    expect((await sut.get(auth, jobs[0].id)).build!.projectId).toBe(built.build!.projectId);
    const saved = await db
      .selectFrom('studio_project')
      .select(['id', 'importedFromDigest'])
      .where('importOperationId', '=', jobs[0].id)
      .execute();
    expect(saved).toEqual([
      { id: built.build!.projectId, importedFromDigest: expect.stringMatching(/^editor:finalcut:/) },
    ]);
    expect(keepEditorOriginal).toHaveBeenCalledWith(expect.anything(), built.build!.projectId, jobs[0].id, {
      path: expect.any(String),
      size: fcpxml.length,
      fileName: 'Lake day.fcpxml',
    });
    expect((await row(jobs[0].id)).ownerId).toBe(user.id);
  });

  it('keeps a comparison’s copy off every shelf, and removes one its import left behind (FL-2043)', async () => {
    const { user, auth, sut, upload } = await setup();
    const queued = await sut.create(auth, { uploadId: (await upload('Lake day.fcpxml', fcpxml)).id });
    const requestKey = `editor-import-match:${queued.id}`;
    const { project } = await projects.createWithRevision({
      ownerId: user.id,
      name: 'Lake day',
      creation: { requestKey, digest: 'digest' },
      revision: {
        authorId: user.id,
        envelope: {},
        digest: 'digest',
        graphBytes: 2,
        summary: { counts: {}, total: 1 },
        requestKey,
      },
    });
    for (const state of ['active', 'archived'] as const) {
      expect((await projects.listVisible(user.id, { state, take: 10, skip: 0 })).total).toBe(0);
    }
    // Its import is still to run, so the copy may be in use.
    await sut.releaseFinishedMovies();
    expect(await projects.getById(project.id)).toBeDefined();

    await sut.drain();
    await sut.releaseFinishedMovies();
    expect(await projects.getById(project.id)).toBeUndefined();
  });

  it('retries a failure that is not the file’s fault, then finishes', async () => {
    const { auth, sut, storage, upload, row } = await setup();
    const file = await upload('Lake day.fcpxml', fcpxml);
    const queued = await sut.create(auth, { uploadId: file.id });
    const open = vi.spyOn(storage, 'openForRandomRead').mockRejectedValueOnce(new Error('EIO: i/o error'));

    await sut.drain();
    expect(await row(queued.id)).toMatchObject({
      status: MediaOperationStatus.Queued,
      autoRetries: 1,
      errorCode: 'studio_editor_import_failed',
    });

    await db.updateTable('media_operation').set({ retryAt: null }).where('id', '=', queued.id).execute();
    await sut.drain();
    expect(open).toHaveBeenCalledTimes(2);
    expect(await row(queued.id)).toMatchObject({ status: MediaOperationStatus.Completed, attempt: 2 });
  });

  it.each([
    ['a malformed project', 'Broken.fcpxml', () => Buffer.from('<fcpxml version="1.11"><resources>')],
    [
      'an entity expansion bomb',
      'Lolz.fcpxml',
      () =>
        Buffer.from(
          '<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;">]><fcpxml version="1.11">&lol2;</fcpxml>',
        ),
    ],
    [
      'an archive whose project inflates past the limit',
      'Bomb.otioz',
      () => deflatedZip('content.otio', Buffer.alloc(MAX_DOCUMENT_BYTES + 1, 0x20)),
    ],
  ])('refuses %s without retrying', async (_name, fileName, bytes) => {
    const { auth, sut, upload, row } = await setup();
    const file = await upload(fileName, bytes());
    const queued = await sut.create(auth, { uploadId: file.id });
    await sut.drain();
    expect(await row(queued.id)).toMatchObject({
      status: MediaOperationStatus.Failed,
      errorCode: 'studio_editor_import_refused',
      autoRetries: 0,
      attempt: 1,
    });
    await expect(projects.getUpload(file.id, auth.user.id)).resolves.toBeDefined();
  });

  it('refuses a project file too large to read without reading it', async () => {
    const { auth, sut, storage, uploadFile, row } = await setup();
    const file = await uploadFile('Huge.fcpxml', async (path) => {
      await writeFile(path, '');
      await truncate(path, MAX_DOCUMENT_BYTES + 1);
      return MAX_DOCUMENT_BYTES + 1;
    });
    const queued = await sut.create(auth, { uploadId: file.id });
    const open = vi.spyOn(storage, 'openForRandomRead');
    await sut.drain();
    expect(open).toHaveBeenCalledTimes(1);
    expect(await row(queued.id)).toMatchObject({
      status: MediaOperationStatus.Failed,
      errorCode: 'studio_editor_import_refused',
      error: 'The project file is too large to read',
      autoRetries: 0,
    });
  });
});

describe('Studio editor import media matching (FL-1543)', () => {
  it('never offers a Locked, hidden, trashed or someone else’s item', async () => {
    const { ctx, user } = await setup();
    const { user: other } = await ctx.newUser();
    const kayak = { originalFileName: 'Kayak.mov', type: AssetType.Video };
    const { asset: own } = await ctx.newAsset({ ...kayak, ownerId: user.id });
    const { asset: archived } = await ctx.newAsset({ ...kayak, ownerId: user.id, visibility: AssetVisibility.Archive });
    const { asset: locked } = await ctx.newAsset({ ...kayak, ownerId: user.id, visibility: AssetVisibility.Locked });
    const { asset: hidden } = await ctx.newAsset({ ...kayak, ownerId: user.id, visibility: AssetVisibility.Hidden });
    const { asset: trashed } = await ctx.newAsset({ ...kayak, ownerId: user.id, deletedAt: new Date() });
    const { asset: theirs } = await ctx.newAsset({ ...kayak, ownerId: other.id });

    const offered = (await repository.getCandidates(user.id, ['Kayak.mp4'])).map((item) => item.id).toSorted();
    expect(offered).toEqual([own.id, archived.id].toSorted());

    const byBytes = await repository.getByChecksums(
      user.id,
      [own, locked, hidden, trashed, theirs].map((asset) => asset.checksum as Buffer),
    );
    expect(byBytes.values().toArray()).toEqual([own.id]);

    const usable = await repository.getUsable(user.id, [own.id, locked.id, hidden.id, trashed.id, theirs.id]);
    expect([...usable]).toEqual([own.id]);
  });
});
