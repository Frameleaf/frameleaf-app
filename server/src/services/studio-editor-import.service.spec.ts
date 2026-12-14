import { BadRequestException, NotFoundException } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import { StorageCore } from 'src/cores/storage.core.js';
import { MediaOperationKind, MediaOperationStatus } from 'src/enum.js';
import { MediaOperation } from 'src/repositories/media-operation.repository.js';
import { StudioEditorImportService, studioEditorImportStep } from 'src/services/studio-editor-import.service.js';
import { InterchangeCandidate } from 'src/utils/studio-interchange/media.js';
import { INTERCHANGE_EXTENSIONS, INTERCHANGE_SIDECAR_EXTENSIONS } from 'src/utils/studio-interchange/readers/index.js';
import { authStub } from 'test/fixtures/auth.stub.js';

const fixtures = fileURLToPath(new URL('../../test/fixtures/studio-interchange/', import.meta.url));
const fcpxml = readFileSync(join(fixtures, 'lake-day.fcpxml'));

/** A ZIP of stored (uncompressed) entries. */
const storedZip = (entries: Array<{ name: string; data: Buffer }>) => {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const { name: raw, data } of entries) {
    const name = Buffer.from(raw, 'utf8');
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04_03_4b_50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02_01_4b_50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    locals.push(local, data);
    centrals.push(central);
    offset += local.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06_05_4b_50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
};

const operationId = '0195e2a0-0000-7000-8000-000000000012';
const claimToken = '0195e2a0-0000-7000-8000-000000000013';
const uploadId = '0195e2a0-0000-4000-8000-000000000040';
const projectId = '0195e2a0-0000-7000-8000-000000000010';
const owner = { ...authStub.user1, user: { ...authStub.user1.user, id: '0195e2a0-0000-7000-8000-000000000014' } };
const ids = {
  lake: '0195e2a0-0000-4000-8000-000000000101',
  kayak: '0195e2a0-0000-4000-8000-000000000102',
  sent: '0195e2a0-0000-4000-8000-000000000103',
};
const candidates: InterchangeCandidate[] = [
  { id: ids.lake, name: 'Lake morning.mov', kind: 'video', durationSeconds: 60, width: 3840, height: 2160 },
  { id: ids.kayak, name: 'Kayak.mov', kind: 'video', durationSeconds: 31, width: 1920, height: 1080 },
  { id: ids.sent, name: 'Campfire.wav', kind: 'audio', durationSeconds: 120, width: null, height: null },
];

const upload = {
  id: uploadId,
  ownerId: owner.user.id,
  path: '/data/exports/uploads/lake-day.fcpxml.zip',
  sizeBytes: String(fcpxml.length),
  digest: 'ab'.repeat(32),
  originalFileName: 'Lake day.fcpxml',
  manifest: { kind: 'studio-editor-import' },
  expiresAt: new Date(Date.now() + 3_600_000),
};

const setup = (snapshot: Record<string, unknown>, extra: Partial<MediaOperation> = {}) => {
  StorageCore.setMediaLocation('/data');
  const operation = {
    id: operationId,
    ownerId: owner.user.id,
    claimToken,
    kind: MediaOperationKind.StudioEditorImport,
    status: MediaOperationStatus.Rendering,
    progress: 0,
    error: null,
    result: null,
    snapshot,
    ...extra,
  } as unknown as MediaOperation;
  let created = 0;
  const operations = {
    create: vi
      .fn()
      .mockImplementation((value) =>
        Promise.resolve({ ...value, id: `0195e2a0-0000-7000-8000-00000000020${created++}`, status: 'queued' }),
      ),
    getForOwner: vi
      .fn()
      .mockImplementation((id: string, ownerId: string) =>
        Promise.resolve(id === operationId && ownerId === owner.user.id ? operation : undefined),
      ),
    getForWorker: vi.fn().mockResolvedValue(operation),
    heartbeat: vi.fn().mockResolvedValue(true),
    reportProgress: vi.fn().mockResolvedValue(true),
    beginValidation: vi.fn().mockResolvedValue(true),
    complete: vi.fn().mockResolvedValue(true),
    fail: vi.fn().mockResolvedValue('failed'),
    acknowledgeCancel: vi.fn(),
  };
  const projects = {
    getUpload: vi.fn().mockImplementation((id: string) => Promise.resolve(id === uploadId ? upload : undefined)),
    finalizeUpload: vi.fn().mockImplementation((id: string, value) => Promise.resolve({ ...upload, ...value, id })),
    createWithRevision: vi.fn().mockResolvedValue({ project: { id: projectId }, created: true }),
    getById: vi.fn().mockResolvedValue({ id: projectId, ownerId: owner.user.id, importOperationId: operationId }),
  };
  const repository = {
    getFinishedMovieUploads: vi.fn().mockResolvedValue([]),
    getAbandonedMatchProjects: vi.fn().mockResolvedValue([]),
    getByChecksums: vi.fn().mockResolvedValue(new Map()),
    getCandidates: vi.fn().mockResolvedValue(candidates),
    getUsable: vi
      .fn()
      .mockImplementation((_owner, wanted: string[]) =>
        Promise.resolve(new Set(wanted.filter((id) => candidates.some((item) => item.id === id)))),
      ),
    getUsableFacts: vi
      .fn()
      .mockImplementation((_owner, wanted: string[]) =>
        Promise.resolve(new Map(candidates.filter((item) => wanted.includes(item.id)).map((item) => [item.id, item]))),
      ),
  };
  const bundles = {
    abortUpload: vi.fn().mockResolvedValue(undefined),
    reserveUpload: vi.fn().mockResolvedValue({ ...upload, id: uploadId, digest: '', originalFileName: '' }),
  };
  const kept = {
    id: '0195e2a0-0000-7000-8000-000000000041',
    path: '/data/exports/studio-imports/project/original.fcpxml',
    sizeBytes: fcpxml.length,
    checksum: 'cd'.repeat(32),
    fileName: 'Lake day.fcpxml',
  };
  const projectImports = {
    keepEditorOriginal: vi.fn().mockResolvedValue(kept),
    getEditorOriginal: vi.fn().mockResolvedValue(kept),
  };
  const catalog = { getMediaFacts: vi.fn().mockRejectedValue(new Error('not probed')) };
  const assetMedia = { uploadAsset: vi.fn() };
  const albums = { create: vi.fn().mockResolvedValue({ id: 'album' }) };
  const users = { get: vi.fn().mockResolvedValue(owner.user) };
  const media = {
    isVideoLookAlikeEnabled: vi.fn().mockResolvedValue(true),
    findVideoLookAlikes: vi.fn().mockResolvedValue([]),
  };
  const storage = {
    mkdirSync: vi.fn(),
    readdir: vi.fn().mockResolvedValue([]),
    stat: vi.fn(),
    unlinkDir: vi.fn().mockResolvedValue(undefined),
    createWriteStream: vi.fn().mockImplementation(
      () =>
        new Writable({
          write(_chunk, _encoding, callback) {
            callback();
          },
        }),
    ),
    copyFile: vi.fn().mockResolvedValue(undefined),
    createOrOverwriteFile: vi.fn().mockResolvedValue(undefined),
    unlink: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn(),
    openForRandomRead: vi.fn().mockResolvedValue({
      size: fcpxml.length,
      read: (position: number, length: number) => Promise.resolve(fcpxml.subarray(position, position + length)),
      close: vi.fn().mockResolvedValue(undefined),
    }),
  };
  const matches = { compare: vi.fn() };
  const logger = { setContext: vi.fn(), warn: vi.fn(), log: vi.fn() };
  const sut = new StudioEditorImportService(
    logger as never,
    operations as never,
    projects as never,
    repository as never,
    bundles as never,
    catalog as never,
    assetMedia as never,
    albums as never,
    users as never,
    storage as never,
    media as never,
    projectImports as never,
    matches as never,
  );
  return {
    sut,
    matches,
    operation,
    operations,
    projects,
    repository,
    bundles,
    albums,
    media,
    projectImports,
    storage,
    kept,
  };
};

const checkSnapshot = {
  kind: 'studio-editor-import',
  stage: 'check',
  uploadId,
  sidecarUploadIds: [],
  fileName: 'Lake day.fcpxml',
  frameRate: null,
};

describe(StudioEditorImportService.name, () => {
  it('names the step from the progress', () => {
    expect(studioEditorImportStep(MediaOperationStatus.Rendering, 0)).toBe('reading');
    expect(studioEditorImportStep(MediaOperationStatus.Rendering, 30)).toBe('media');
    expect(studioEditorImportStep(MediaOperationStatus.Rendering, 60)).toBe('building');
    expect(studioEditorImportStep(MediaOperationStatus.Rendering, 90)).toBe('checking');
    expect(studioEditorImportStep(MediaOperationStatus.Rendering, 92)).toBe('comparing');
    expect(studioEditorImportStep(MediaOperationStatus.Completed, 100)).toBe('done');
  });

  it('refuses a file that is not a project, CDL or LUT and removes it', async () => {
    const { sut, bundles } = setup(checkSnapshot);
    const file = { path: upload.path, size: 10, originalname: 'notes.pdf' } as Express.Multer.File;
    await expect(sut.registerUpload(owner, file, uploadId)).rejects.toThrow(BadRequestException);
    expect(bundles.abortUpload).toHaveBeenCalledWith(owner, uploadId, true);
  });

  it('keeps a movie of the original, which is not a project to check (FL-2042)', async () => {
    const { sut, bundles, projects } = setup(checkSnapshot);
    const path = join(fixtures, 'lake-day.fcpxml');
    projects.getUpload.mockResolvedValue({ ...upload, path, originalFileName: 'Lake day.mov' });
    const file = { path, size: fcpxml.length, originalname: 'Lake day.mov' } as Express.Multer.File;
    await expect(sut.registerUpload(owner, file, uploadId)).resolves.toMatchObject({ fileName: 'Lake day.mov' });
    expect(bundles.abortUpload).not.toHaveBeenCalled();
    await expect(sut.create(owner, { uploadId })).rejects.toThrow(/no longer here/);
  });

  it('removes the movies of imports that are over, and only those (FL-2042)', async () => {
    const movieId = '0195e2a0-0000-7000-8000-000000000051';
    const { sut, repository, bundles } = setup(checkSnapshot);
    repository.getFinishedMovieUploads.mockResolvedValue([{ id: movieId, ownerId: owner.user.id }]);
    await sut.releaseFinishedMovies();
    expect(bundles.abortUpload).toHaveBeenCalledTimes(1);
    expect(bundles.abortUpload).toHaveBeenCalledWith(expect.anything(), movieId, true);
  });

  it.each(['Lake day.drp', 'Lake day.DRT', 'Lake day.aaf'])('keeps %s as a project to import', async (originalname) => {
    const { sut, bundles, projects } = setup(checkSnapshot);
    const path = join(fixtures, 'lake-day.fcpxml');
    projects.getUpload.mockResolvedValue({ ...upload, path, originalFileName: originalname });
    const file = { path, size: fcpxml.length, originalname } as Express.Multer.File;
    await expect(sut.registerUpload(owner, file, uploadId)).resolves.toMatchObject({ fileName: originalname });
    await expect(sut.create(owner, { uploadId })).resolves.toMatchObject({ status: 'queued' });
    expect(bundles.abortUpload).not.toHaveBeenCalled();
  });

  it('accepts every file the web picker offers', () => {
    const web = readFileSync(
      fileURLToPath(new URL('../../../web/src/lib/frameleaf/studio/editor-import.ts', import.meta.url)),
      'utf8',
    );
    const list = (name: string) =>
      new RegExp(String.raw`${name} = \[([^\]]+)\]`)
        .exec(web)![1]
        .matchAll(/'(\w+)'/g)
        .map((match) => match[1])
        .toArray();
    const projects = list('EDITOR_IMPORT_PROJECT_EXTENSIONS');
    expect(projects).toEqual(expect.arrayContaining(['drp', 'drt', 'prproj']));
    expect(INTERCHANGE_EXTENSIONS).toEqual(expect.arrayContaining(projects));
    expect(list('EDITOR_IMPORT_SIDECAR_EXTENSIONS')).toEqual([...INTERCHANGE_SIDECAR_EXTENSIONS]);
  });

  it('queues a check of an uploaded project and refuses one that is not an import upload', async () => {
    const { sut, operations } = setup(checkSnapshot);
    await expect(sut.create(owner, { uploadId })).resolves.toMatchObject({ status: 'queued' });
    expect(operations.create).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: MediaOperationKind.StudioEditorImport,
        snapshot: expect.objectContaining({ stage: 'check' }),
      }),
    );
    await expect(sut.create(owner, { uploadId: '0195e2a0-0000-4000-8000-000000000099' })).rejects.toThrow(
      /no longer here/,
    );
  });

  it('checks the project: timelines, notes, and each file found, to confirm, or missing', async () => {
    const { sut, operations } = setup(checkSnapshot);
    await sut.run({ operation: (await operations.getForWorker()) as MediaOperation, claimToken });
    expect(operations.fail).not.toHaveBeenCalled();
    const { result } = operations.complete.mock.calls[0][2];
    expect(result.source).toBe('finalcut');
    expect(result.timelines).toEqual([expect.objectContaining({ index: 0, name: 'Lake day', durationSeconds: 18 })]);
    expect(result.timelines[0].notes.map((note: { code: string }) => note.code)).toEqual(
      expect.arrayContaining(['effect-dropped']),
    );
    const byName = Object.fromEntries(result.media.map((file: { name: string }) => [file.name, file]));
    expect(byName['Lake morning.mov']).toMatchObject({
      match: 'found',
      assetId: ids.lake,
      assetName: 'Lake morning.mov',
      carried: false,
    });
    expect(byName['Kayak.mp4']).toMatchObject({ match: 'likely', assetId: ids.kayak });
    expect(byName['Ridge.jpg']).toMatchObject({ match: 'missing', assetId: null });
    expect(result.notices).toEqual([expect.objectContaining({ code: 'clips-disabled', subject: '1' })]);
  });

  it('finds a carried video in the library by its pictures, renamed and re-encoded, and never a Locked one', async () => {
    const paddle = '0195e2a0-0000-4000-8000-000000000104';
    const locked = '0195e2a0-0000-4000-8000-000000000105';
    const archive = storedZip([
      { name: 'Lake day/content.otio', data: readFileSync(join(fixtures, 'lake-day.otio')) },
      { name: 'Lake day/media/Kayak.mp4', data: Buffer.from('kayak footage') },
    ]);
    const { sut, operations, projects, repository, media, storage } = setup({
      ...checkSnapshot,
      fileName: 'Lake day.otioz',
    });
    projects.getUpload.mockResolvedValue({ ...upload, originalFileName: 'Lake day.otioz' });
    storage.openForRandomRead.mockResolvedValue({
      size: archive.length,
      read: (position: number, length: number) => Promise.resolve(archive.subarray(position, position + length)),
      close: vi.fn().mockResolvedValue(undefined),
    });
    repository.getCandidates.mockResolvedValue([]);
    media.findVideoLookAlikes.mockResolvedValue([
      { assetId: locked, matchFraction: 1 },
      { assetId: paddle, matchFraction: 0.95 },
    ]);
    repository.getUsableFacts.mockImplementation((_owner: string, wanted: string[]) =>
      Promise.resolve(
        new Map(
          wanted
            .filter((id) => id === paddle)
            .map((id) => [
              id,
              { id, name: 'Paddle export.mov', kind: 'video', durationSeconds: 31, width: 1920, height: 1080 },
            ]),
        ),
      ),
    );

    await sut.run({ operation: (await operations.getForWorker()) as MediaOperation, claimToken });

    expect(operations.fail).not.toHaveBeenCalled();
    expect(media.findVideoLookAlikes).toHaveBeenCalledTimes(1);
    expect(media.findVideoLookAlikes).toHaveBeenCalledWith(
      owner.user.id,
      expect.stringMatching(/media\.mp4$/),
      expect.any(String),
    );
    const { result } = operations.complete.mock.calls[0][2];
    const kayak = result.media.find((file: { name: string }) => file.name === 'Kayak.mp4');
    expect(kayak).toMatchObject({
      match: 'very-likely',
      assetId: paddle,
      assetName: 'Paddle export.mov',
      carried: true,
    });
    expect(JSON.stringify(result)).not.toContain(locked);
    // The scratch copy is always removed.
    expect(storage.unlinkDir).toHaveBeenCalledWith(expect.stringContaining('.studio-editor-import-work'), {
      recursive: true,
      force: true,
    });
  });

  describe('a carried video compared by its pictures', () => {
    const carriedSetup = () => {
      const archive = storedZip([
        { name: 'Lake day/content.otio', data: readFileSync(join(fixtures, 'lake-day.otio')) },
        { name: 'Lake day/media/Kayak.mp4', data: Buffer.from('kayak footage') },
      ]);
      const context = setup({ ...checkSnapshot, fileName: 'Lake day.otioz' });
      context.projects.getUpload.mockResolvedValue({ ...upload, originalFileName: 'Lake day.otioz' });
      context.storage.openForRandomRead.mockResolvedValue({
        size: archive.length,
        read: (position: number, length: number) => Promise.resolve(archive.subarray(position, position + length)),
        close: vi.fn().mockResolvedValue(undefined),
      });
      context.repository.getCandidates.mockResolvedValue([]);
      return context;
    };

    it('copies nothing when look-alike matching is off', async () => {
      const { sut, operations, media, storage } = carriedSetup();
      media.isVideoLookAlikeEnabled.mockResolvedValue(false);
      await sut.run({ operation: (await operations.getForWorker()) as MediaOperation, claimToken });
      expect(operations.complete).toHaveBeenCalled();
      expect(storage.createWriteStream).not.toHaveBeenCalled();
      expect(media.findVideoLookAlikes).not.toHaveBeenCalled();
    });

    it('still checks the project when a clip cannot be compared, and removes the copy', async () => {
      const { sut, operations, media, storage } = carriedSetup();
      media.findVideoLookAlikes.mockRejectedValue(new Error('ffmpeg exited with code 1'));
      await sut.run({ operation: (await operations.getForWorker()) as MediaOperation, claimToken });
      expect(operations.fail).not.toHaveBeenCalled();
      const { result } = operations.complete.mock.calls[0][2];
      expect(result.media.find((file: { name: string }) => file.name === 'Kayak.mp4')).toMatchObject({
        match: 'missing',
        carried: true,
      });
      const copy = storage.mkdirSync.mock.calls[0][0];
      expect(storage.unlinkDir).toHaveBeenCalledWith(copy, { recursive: true, force: true });
    });

    it('removes scratch copies a stopped worker left behind, and no live one', async () => {
      const { sut, operations, storage } = carriedSetup();
      storage.readdir.mockResolvedValue(['old', 'recent']);
      storage.stat.mockImplementation((path: string) =>
        Promise.resolve({ mtimeMs: path.endsWith('old') ? Date.now() - 2 * 86_400_000 : Date.now() }),
      );
      await sut.run({ operation: (await operations.getForWorker()) as MediaOperation, claimToken });
      const removed = storage.unlinkDir.mock.calls.map((call) => call[0] as string);
      expect(removed).toContainEqual(expect.stringMatching(/\.studio-editor-import-work\/old$/));
      expect(removed).not.toContainEqual(expect.stringMatching(/recent$/));
    });
  });

  it('refuses a malformed project without retrying', async () => {
    const { sut, operations } = setup({ ...checkSnapshot, fileName: 'Broken.otio' });
    await sut.run({ operation: (await operations.getForWorker()) as MediaOperation, claimToken });
    expect(operations.fail).toHaveBeenCalledWith(
      operationId,
      claimToken,
      expect.objectContaining({ errorCode: 'studio_editor_import_refused' }),
      { retry: false, resumable: true },
    );
  });

  describe('start', () => {
    const checked = {
      fileName: 'Lake day.fcpxml',
      source: 'finalcut',
      sourceVersion: '1.10',
      notices: [],
      timelines: [
        {
          index: 0,
          name: 'Lake day',
          durationSeconds: 18,
          clips: 4,
          transitions: 1,
          titles: 1,
          sound: 1,
          markers: 1,
          notes: [],
        },
      ],
      media: [
        {
          key: 'lake',
          name: 'Lake morning.mov',
          kind: 'video',
          clips: 1,
          match: 'found',
          confidence: 1,
          assetId: ids.lake,
          assetName: 'Lake morning.mov',
          carried: false,
        },
        {
          key: 'kayak',
          name: 'Kayak.mp4',
          kind: 'video',
          clips: 1,
          match: 'possible',
          confidence: 0.4,
          assetId: ids.kayak,
          assetName: 'Kayak.mov',
          carried: false,
        },
      ],
    };

    it('queues one build per timeline with what the person chose', async () => {
      const { sut, operations } = setup(checkSnapshot, { status: MediaOperationStatus.Completed, result: checked });
      const started = await sut.start(owner, operationId, { timelines: [0], media: [{ key: 'kayak', assetId: null }] });
      expect(started.jobs).toEqual([expect.objectContaining({ timeline: 0, status: 'queued' })]);
      expect(operations.create).toHaveBeenCalledWith(
        expect.objectContaining({
          label: 'Lake day',
          snapshot: expect.objectContaining({
            stage: 'build',
            timeline: 0,
            media: [
              { key: 'lake', assetId: ids.lake, how: 'found' },
              // A declined match leaves a placeholder.
              { key: 'kayak', assetId: null, how: 'none' },
            ],
          }),
        }),
      );
    });

    it('keeps a movie of the original with each build, and refuses one that is not a movie (FL-2042)', async () => {
      const movieId = '0195e2a0-0000-7000-8000-000000000051';
      const { sut, operations, projects } = setup(checkSnapshot, {
        status: MediaOperationStatus.Completed,
        result: checked,
      });
      const movie = { ...upload, id: movieId, originalFileName: 'Lake day.mov' };
      projects.getUpload.mockImplementation((id: string) =>
        Promise.resolve(id === uploadId ? upload : id === movieId ? movie : undefined),
      );
      await sut.start(owner, operationId, { timelines: [0], media: [], movieUploadId: movieId });
      expect(operations.create).toHaveBeenCalledWith(
        expect.objectContaining({ snapshot: expect.objectContaining({ stage: 'build', movieUploadId: movieId }) }),
      );
      await expect(
        sut.start(owner, operationId, { timelines: [0], media: [], movieUploadId: uploadId }),
      ).rejects.toThrow(/movie of the original/);
    });

    it('refuses a timeline that is not in the project and an item that is not usable', async () => {
      const { sut } = setup(checkSnapshot, { status: MediaOperationStatus.Completed, result: checked });
      await expect(sut.start(owner, operationId, { timelines: [3], media: [] })).rejects.toThrow(/Pick timelines/);
      await expect(
        sut.start(owner, operationId, {
          timelines: [0],
          media: [{ key: 'kayak', assetId: '0195e2a0-0000-4000-8000-000000000999' }],
        }),
      ).rejects.toThrow(/not in your library/);
    });

    it('is the owner’s alone', async () => {
      const { sut } = setup(checkSnapshot, { status: MediaOperationStatus.Completed, result: checked });
      await expect(sut.get(authStub.admin, operationId)).rejects.toThrow(NotFoundException);
    });
  });

  it('builds a project idempotently on its job, totals reconciling, sent files in an album', async () => {
    const lakeKey = 'file:///Volumes/Jamie/Rockies/Lake%20morning.mov';
    const kayakKey = 'file:///Volumes/Jamie/Rockies/Kayak.mp4';
    const campfireKey = 'file:///Volumes/Jamie/Music/Campfire.wav';
    const { sut, operations, projects, albums, projectImports, storage } = setup({
      ...checkSnapshot,
      stage: 'build',
      timeline: 0,
      media: [
        { key: lakeKey, assetId: ids.lake, how: 'found' },
        { key: kayakKey, assetId: ids.kayak, how: 'matched' },
        { key: campfireKey, assetId: ids.sent, how: 'added' },
      ],
    });
    await sut.run({ operation: (await operations.getForWorker()) as MediaOperation, claimToken });
    expect(operations.fail).not.toHaveBeenCalled();
    expect(projects.createWithRevision).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Lake day',
        importOperationId: operationId,
        importedFromDigest: `editor:finalcut:${upload.digest}`,
        revision: expect.objectContaining({ requestKey: `editor-import:${operationId}` }),
      }),
    );
    const { result } = operations.complete.mock.calls[0][2];
    expect(result).toMatchObject({
      projectId,
      timeline: 0,
      media: { found: 1, matched: 1, added: 1, placeholders: 1, total: 4 },
    });
    const { found, matched, added, placeholders, total } = result.media;
    expect(found + matched + added + placeholders).toBe(total);
    expect(albums.create).toHaveBeenCalledWith(expect.anything(), {
      albumName: 'Lake day (from Final Cut Pro)',
      assetIds: [ids.sent],
    });
    const graph = projects.createWithRevision.mock.calls[0][0].revision.envelope.graph;
    expect(JSON.stringify(graph)).toContain(ids.lake);
    expect(JSON.stringify(graph)).not.toContain('/Volumes');
    // The project file is kept with the project, on the job's id so a retry keeps it once.
    const staged = storage.copyFile.mock.calls[0][1];
    expect(storage.copyFile).toHaveBeenCalledWith(upload.path, expect.stringMatching(/\.upload$/));
    expect(projectImports.keepEditorOriginal).toHaveBeenCalledWith(expect.anything(), projectId, operationId, {
      path: staged,
      size: fcpxml.length,
      fileName: 'Lake day.fcpxml',
    });
  });

  describe('with a movie of the original (FL-2043)', () => {
    const movieUploadId = '0195e2a0-0000-7000-8000-000000000051';
    const movie = { ...upload, id: movieUploadId, path: '/data/uploads/movie.mov', originalFileName: 'Lake day.mov' };
    const build = { ...checkSnapshot, stage: 'build', timeline: 0, media: [], movieUploadId };
    const score = {
      compared: true,
      reason: null,
      movie: 'Lake day.mov',
      clips: 5,
      close: 4,
      low: [{ clip: 'Kayak', atSeconds: 6, score: 71 }],
    };
    const withMovie = () => {
      const mocks = setup(build);
      mocks.projects.getUpload.mockImplementation((id: string) =>
        Promise.resolve(id === uploadId ? upload : id === movieUploadId ? movie : undefined),
      );
      return mocks;
    };

    it('compares the saved project with the movie and keeps the score in the report', async () => {
      const { sut, operations, projects, matches } = withMovie();
      matches.compare.mockResolvedValue(score);
      await sut.run({ operation: (await operations.getForWorker()) as MediaOperation, claimToken });
      expect(operations.fail).not.toHaveBeenCalled();
      expect(operations.complete.mock.calls[0][2].result).toMatchObject({ projectId, match: score });
      expect(matches.compare).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          operationId,
          envelope: projects.createWithRevision.mock.calls[0][0].revision.envelope,
          movie: { path: movie.path, name: 'Lake day.mov' },
        }),
      );
      const steps = operations.reportProgress.mock.calls.map((call) => call[2].progress);
      expect(steps.at(-1)).toBe(92);
    });

    it('still imports when the movie is gone, and compares nothing without one', async () => {
      const gone = setup(build);
      await gone.sut.run({ operation: (await gone.operations.getForWorker()) as MediaOperation, claimToken });
      expect(gone.matches.compare).not.toHaveBeenCalled();
      expect(gone.operations.complete.mock.calls[0][2].result.match).toMatchObject({
        compared: false,
        reason: 'movie-unreadable',
      });

      const plain = setup({ ...build, movieUploadId: undefined });
      await plain.sut.run({ operation: (await plain.operations.getForWorker()) as MediaOperation, claimToken });
      expect(plain.matches.compare).not.toHaveBeenCalled();
      expect(plain.operations.complete.mock.calls[0][2].result.match).toBeUndefined();
    });

    it('keeps the import when its comparison was cut short, without importing twice', async () => {
      const { sut, operations, projects, matches } = withMovie();
      matches.compare.mockResolvedValue(score);
      const operation = (await operations.getForWorker()) as MediaOperation;
      await sut.run({ operation, claimToken });
      // What the job had recorded when it began to compare is what a retry is given.
      const recorded = operations.reportProgress.mock.calls.find((call) => call[2].result)![2].result;
      projects.createWithRevision.mockClear();
      matches.compare.mockClear();

      await sut.run({ operation: { ...operation, result: recorded }, claimToken });
      expect(projects.createWithRevision).not.toHaveBeenCalled();
      expect(matches.compare).not.toHaveBeenCalled();
      expect(operations.complete.mock.lastCall![2].result).toMatchObject({
        projectId,
        match: { compared: false, reason: 'render-failed' },
      });
    });

    it('goes on comparing when the database is away for a moment, and stops once the claim is lost', async () => {
      const { sut, operations, matches } = withMovie();
      const operation = (await operations.getForWorker()) as MediaOperation;
      matches.compare.mockImplementation(
        async (_auth: unknown, { step }: { step: (value: number) => Promise<void> }) => {
          operations.heartbeat.mockRejectedValueOnce(new Error('Connection terminated'));
          await step(0.5);
          operations.heartbeat.mockResolvedValueOnce(false);
          await expect(step(0.6)).rejects.toThrow('Claim lost');
          return score;
        },
      );
      await sut.run({ operation, claimToken });
      expect(operations.complete.mock.lastCall![2].result.match).toEqual(score);
    });

    it('starts the next import while one waits for its comparison', async () => {
      const { sut, operation, operations, matches } = withMovie();
      const jobs = [{ operation, claimToken }];
      const claimNext = vi.fn().mockImplementation(() => Promise.resolve(jobs.shift()));
      Object.assign(operations, { claimNext });
      const comparison = Promise.withResolvers<typeof score>();
      matches.compare.mockReturnValue(comparison.promise);
      await sut.drain();
      expect(claimNext).toHaveBeenCalledTimes(2);
      expect(operations.complete).not.toHaveBeenCalled();
      comparison.resolve(score);
      await sut.onShutdown();
      expect(operations.complete).toHaveBeenCalledOnce();
    });
  });

  it('still imports a project whose file could not be kept with it', async () => {
    const { sut, operations, projectImports, storage } = setup({
      ...checkSnapshot,
      stage: 'build',
      timeline: 0,
      media: [],
    });
    projectImports.keepEditorOriginal.mockRejectedValue(new Error('This file would take you over your storage quota'));
    await sut.run({ operation: (await operations.getForWorker()) as MediaOperation, claimToken });
    expect(operations.fail).not.toHaveBeenCalled();
    expect(operations.complete).toHaveBeenCalled();
    // Once handed over, the staged copy is the import service's to keep or remove.
    expect(storage.unlink).not.toHaveBeenCalled();
  });

  it('keeps only the project document of a bundle, not the media it carried', async () => {
    const otio = readFileSync(join(fixtures, 'lake-day.otio'));
    const archive = storedZip([
      { name: 'Lake day/content.otio', data: otio },
      { name: 'Lake day/media/Kayak.mp4', data: Buffer.from('kayak footage') },
    ]);
    const { sut, operations, projects, projectImports, storage } = setup({
      ...checkSnapshot,
      fileName: 'Lake day.otioz',
      stage: 'build',
      timeline: 0,
      media: [],
    });
    projects.getUpload.mockResolvedValue({ ...upload, originalFileName: 'Lake day.otioz' });
    storage.openForRandomRead.mockResolvedValue({
      size: archive.length,
      read: (position: number, length: number) => Promise.resolve(archive.subarray(position, position + length)),
      close: vi.fn().mockResolvedValue(undefined),
    });
    await sut.run({ operation: (await operations.getForWorker()) as MediaOperation, claimToken });
    expect(operations.fail).not.toHaveBeenCalled();
    expect(storage.copyFile).not.toHaveBeenCalled();
    const [staged, bytes] = storage.createOrOverwriteFile.mock.calls[0];
    expect(Buffer.compare(bytes, otio)).toBe(0);
    expect(projectImports.keepEditorOriginal).toHaveBeenCalledWith(expect.anything(), projectId, operationId, {
      path: staged,
      size: otio.length,
      fileName: 'Lake day.otio',
    });
  });

  it('checks a project again from the file kept with it', async () => {
    const { sut, operations, projects, bundles, projectImports, storage, kept } = setup(checkSnapshot);
    await expect(sut.checkAgain(owner, projectId)).resolves.toMatchObject({ status: 'queued' });
    expect(projectImports.getEditorOriginal).toHaveBeenCalledWith(owner, projectId);
    expect(bundles.reserveUpload).toHaveBeenCalledWith(owner, fcpxml.length);
    expect(storage.copyFile).toHaveBeenCalledWith(kept.path, upload.path);
    expect(projects.finalizeUpload).toHaveBeenCalledWith(
      uploadId,
      expect.objectContaining({
        digest: kept.checksum,
        originalFileName: 'Lake day.fcpxml',
        manifest: { kind: 'studio-editor-import' },
      }),
    );
    expect(operations.create).toHaveBeenCalledWith(
      expect.objectContaining({ snapshot: expect.objectContaining({ stage: 'check', uploadId }) }),
    );

    projectImports.getEditorOriginal.mockResolvedValue(undefined);
    await expect(sut.checkAgain(owner, projectId)).rejects.toThrow(NotFoundException);
    await expect(sut.checkAgain({ ...owner, sharedLink: {} } as never, projectId)).rejects.toThrow(NotFoundException);
  });

  it('gives up the fresh upload when the kept file cannot be copied', async () => {
    const { sut, bundles, storage, operations } = setup(checkSnapshot);
    storage.copyFile.mockRejectedValue(new Error('ENOSPC'));
    await expect(sut.checkAgain(owner, projectId)).rejects.toThrow('ENOSPC');
    expect(bundles.abortUpload).toHaveBeenCalledWith(owner, uploadId, true);
    expect(operations.create).not.toHaveBeenCalled();
  });

  it('checks an edit decision list again at the frame rate the person picks', async () => {
    const { sut, operations } = setup(checkSnapshot);
    await sut.checkAgain(owner, projectId, { frameRate: 25 });
    expect(operations.create).toHaveBeenCalledWith(
      expect.objectContaining({ snapshot: expect.objectContaining({ uploadId, frameRate: 25 }) }),
    );
  });

  it('gives up the fresh upload when its check cannot be queued', async () => {
    const { sut, bundles, operations } = setup(checkSnapshot);
    operations.create.mockRejectedValue(new Error('connection reset'));
    await expect(sut.checkAgain(owner, projectId)).rejects.toThrow('connection reset');
    expect(bundles.abortUpload).toHaveBeenCalledWith(owner, uploadId, true);
  });

  it('gives the editor a built project’s notes, and nobody else', async () => {
    const built = {
      projectId,
      name: 'Lake day',
      source: 'finalcut',
      fileName: 'Lake day.fcpxml',
      timeline: 0,
      notes: [{ code: 'effect-dropped', clip: 'Kayak.mp4', what: 'Film Glow', became: 'Left out', atSeconds: 6 }],
      notices: [],
      media: { found: 1, matched: 0, added: 0, placeholders: 0, total: 1 },
    };
    const { sut } = setup(
      { ...checkSnapshot, stage: 'build', timeline: 0, media: [] },
      {
        status: MediaOperationStatus.Completed,
        result: built,
      },
    );
    await expect(sut.getProjectNotes(owner, projectId)).resolves.toEqual({
      source: 'finalcut',
      fileName: 'Lake day.fcpxml',
      notes: built.notes,
      notices: [],
      original: { id: '0195e2a0-0000-7000-8000-000000000041', fileName: 'Lake day.fcpxml', sizeBytes: fcpxml.length },
    });
    await expect(sut.getProjectNotes(authStub.admin, projectId)).rejects.toThrow(NotFoundException);
  });

  it('still offers the kept project file of a project Buddy restored without its job', async () => {
    const { sut, projects, projectImports } = setup(checkSnapshot);
    projects.getById.mockResolvedValue({
      id: projectId,
      ownerId: owner.user.id,
      importOperationId: null,
      importedFromDigest: `editor:finalcut:${'a'.repeat(64)}`,
    });
    await expect(sut.getProjectNotes(owner, projectId)).resolves.toEqual({
      source: 'finalcut',
      fileName: 'Lake day.fcpxml',
      notes: [],
      notices: [],
      original: { id: '0195e2a0-0000-7000-8000-000000000041', fileName: 'Lake day.fcpxml', sizeBytes: fcpxml.length },
    });

    projectImports.getEditorOriginal.mockResolvedValue(undefined);
    await expect(sut.getProjectNotes(owner, projectId)).rejects.toThrow(NotFoundException);
  });
});
