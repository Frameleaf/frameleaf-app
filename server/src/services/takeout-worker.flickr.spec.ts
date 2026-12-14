import { ExifDateTime } from 'exiftool-vendored';
import { StorageCore } from 'src/cores/storage.core.js';
import { AssetMediaStatus } from 'src/dtos/asset-media-response.dto.js';
import { AssetVisibility, MediaOperationKind, MediaOperationStatus } from 'src/enum.js';
import { MediaOperation } from 'src/repositories/media-operation.repository.js';
import { TakeoutFile, TakeoutImport, TakeoutItem, TakeoutSource } from 'src/repositories/takeout.repository.js';
import { TakeoutWorkerService } from 'src/services/takeout-worker.service.js';
import { TAKEOUT_DEFAULT_OPTIONS, TakeoutPhase, takeoutStableId } from 'src/utils/takeout.js';
import { authStub } from 'test/fixtures/auth.stub.js';

/**
 * FL-1045: a Flickr account export through the import worker, staging to matching to import. Every
 * fixture is synthetic: made-up ids, titles and JSON built here, no real export and no media bytes.
 */

const ownerId = authStub.user1.user.id;
const importId = '0195e2a0-0000-7000-8000-000000000001';
const operationId = '0195e2a0-0000-7000-8000-0000000000aa';
const claimToken = 'claim-token';
const assetId = '6f1c1a0e-4444-4444-8444-444444444444';
const stagingDirectory = '/data/takeout/owner/import';

const operationOf = (action: 'scan' | 'import'): MediaOperation =>
  ({
    id: operationId,
    ownerId,
    kind: MediaOperationKind.TakeoutImport,
    status: MediaOperationStatus.Preparing,
    snapshot: { importId, action },
    result: null,
    processedUnits: '0',
    totalUnits: null,
  }) as unknown as MediaOperation;

const rowOf = (phase: TakeoutPhase, options: Record<string, unknown> = {}): TakeoutImport => ({
  id: importId,
  ownerId,
  name: 'Flickr import',
  phase,
  options: { ...TAKEOUT_DEFAULT_OPTIONS, format: 'flickr', ...options },
  runOperationId: null,
  connectionId: null,
  createdAt: new Date(),
  updatedAt: new Date(),
});

const itemOf = (overrides: Partial<TakeoutItem> = {}): TakeoutItem => ({
  id: '6f1c1a0e-1111-4111-8111-111111111111',
  importId,
  state: 'ready',
  metadata: {
    title: 'Sunset over the bay',
    description: 'From the pier.',
    takenAt: '2019-05-04T13:22:10.000Z',
    latitude: 37.774929,
    longitude: -122.419416,
    tags: ['sunset', 'bay'],
  },
  sidecarId: '6f1c1a0e-2222-4222-8222-222222222222',
  candidates: [],
  albums: ['Favourites', '2019'],
  warnings: [],
  locked: false,
  assetId: null,
  resultKind: null,
  createPath: null,
  withheld: false,
  error: null,
  relativePath: 'sunset-over-the-bay_49213456789_o.jpg',
  folder: '',
  name: 'sunset-over-the-bay_49213456789_o.jpg',
  kind: 'image',
  path: '/data/takeout/staged/1',
  size: 10,
  checksum: Buffer.alloc(32, 1),
  legacyChecksum: Buffer.alloc(20, 1),
  modifiedAt: new Date(0),
  sourceName: 'data-download-1.zip',
  ...overrides,
});

const assetState = (overrides: Record<string, unknown> = {}) => ({
  id: assetId,
  ownerId,
  deletedAt: null,
  description: null,
  latitude: null,
  longitude: null,
  isFavorite: false,
  visibility: AssetVisibility.Timeline,
  livePhotoVideoId: null,
  originalPath: '/data/upload/user-id/6f/1c/6f1c1a0e.jpg',
  locked: false,
  ...overrides,
});

const photoJson = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  name: `Photo ${id}`,
  description: '',
  date_taken: '2019-05-04 13:22:10',
  photopage: `https://example.invalid/photos/someone/${id}/`,
  geo: [],
  albums: [],
  tags: [],
  privacy: 'public',
  ...overrides,
});

describe(`${TakeoutWorkerService.name} (Flickr export, FL-1045)`, () => {
  let sut: TakeoutWorkerService;
  let operations: Record<string, any>;
  let repository: Record<string, any>;
  let staging: Record<string, any>;
  let assetMedia: Record<string, any>;
  let assets: Record<string, any>;
  let albums: Record<string, any>;
  let tags: Record<string, any>;
  let metadata: Record<string, any>;
  let pending: TakeoutItem[][];
  let recorded: TakeoutFile[];

  beforeEach(() => {
    StorageCore.setMediaLocation('/data');
    pending = [];
    recorded = [];
    const working = { status: MediaOperationStatus.Rendering, cancelRequestedAt: null, pauseRequestedAt: null };
    operations = {
      claimNext: vi.fn().mockResolvedValue(undefined),
      reportProgress: vi.fn().mockResolvedValue(true),
      setBulkResult: vi.fn().mockResolvedValue(working),
      heartbeat: vi.fn().mockResolvedValue(true),
      beginValidation: vi.fn().mockResolvedValue(true),
      complete: vi.fn().mockResolvedValue(true),
      fail: vi.fn().mockResolvedValue('retrying'),
      requeue: vi.fn().mockResolvedValue(true),
      acknowledgeCancel: vi.fn().mockResolvedValue(true),
      settlePause: vi.fn().mockResolvedValue(true),
    };
    repository = {
      getById: vi.fn().mockResolvedValue(rowOf('importing')),
      claimRun: vi.fn().mockResolvedValue(true),
      advancePhase: vi.fn().mockResolvedValue(true),
      sources: vi.fn().mockResolvedValue([]),
      counts: vi.fn().mockResolvedValue({ files: 0 }),
      isOriginalPath: vi.fn().mockResolvedValue(false),
      hasFile: vi.fn((id: string) => Promise.resolve(recorded.some((file) => file.id === id))),
      recordFile: vi.fn((file: TakeoutFile) => {
        recorded.push(file);
        return Promise.resolve();
      }),
      flickrJoinFiles: vi.fn(() => Promise.resolve(recorded)),
      markSourceScanned: vi.fn(),
      folders: vi.fn().mockResolvedValue([]),
      folderFiles: vi.fn().mockResolvedValue([]),
      stagedSidecarPaths: vi.fn(() =>
        Promise.resolve(recorded.filter((file) => file.kind === 'sidecar').map((file) => file.path)),
      ),
      recordItem: vi.fn(),
      recordPair: vi.fn(),
      pendingPhotos: vi.fn().mockResolvedValue({ total: 1, alreadyIn: [] }),
      pendingItems: vi.fn(() => Promise.resolve(pending.shift() ?? [])),
      approvedPairs: vi.fn().mockResolvedValue([]),
      pairDone: vi.fn(),
      itemCreating: vi.fn(),
      itemAsset: vi.fn(),
      itemDone: vi.fn(),
      retryFailed: vi.fn().mockResolvedValue(0),
      retryFailedPairs: vi.fn().mockResolvedValue(0),
      getAssetState: vi.fn().mockResolvedValue(assetState()),
      getAlbumFor: vi.fn().mockResolvedValue(undefined),
      isFolderAlbumRemoved: vi.fn().mockResolvedValue(false),
      setAlbumFor: vi.fn((_owner: string, _source: string, _folder: string, id: string) => Promise.resolve(id)),
    };
    staging = {
      sweep: vi.fn().mockResolvedValue({ imports: 0, parts: 0 }),
      prepare: vi.fn().mockResolvedValue(stagingDirectory),
      freeBytes: vi.fn().mockResolvedValue(10 * 1024 ** 4),
      openArchive: vi.fn(),
      readArchiveDirectory: vi.fn(),
      stageArchiveEntry: vi.fn(),
      readSidecar: vi.fn(),
      remove: vi.fn(),
      copyToLibrary: vi.fn(
        async (
          _staged: string,
          _size: number,
          _destination: string,
          _signal: AbortSignal,
          onCreated: () => Promise<void>,
        ) => {
          await onCreated();
          return { size: 10, checksum: Buffer.alloc(32, 1), legacyChecksum: Buffer.alloc(20, 1) };
        },
      ),
    };
    assetMedia = {
      bulkUploadCheck: vi.fn().mockResolvedValue({ results: [{ id: 'sha256' }, { id: 'sha1' }] }),
      uploadAsset: vi.fn().mockResolvedValue({ id: assetId, status: AssetMediaStatus.CREATED }),
      needsOriginal: vi.fn().mockResolvedValue(false),
    };
    assets = { lock: vi.fn(), update: vi.fn(), fillMissingMetadata: vi.fn().mockResolvedValue(true) };
    let albumCount = 0;
    albums = {
      create: vi.fn(() => Promise.resolve({ id: `album-${++albumCount}` })),
      addAssets: vi.fn().mockResolvedValue([{ id: assetId, success: true }]),
      delete: vi.fn(),
    };
    tags = {
      upsert: vi.fn((_auth: unknown, dto: { tags: string[] }) =>
        Promise.resolve(dto.tags.map((value) => ({ id: `tag-${value}`, value, name: value }))),
      ),
      bulkTagAssets: vi.fn().mockResolvedValue({ count: 1 }),
    };
    // No date in the file unless a test says otherwise.
    metadata = { readTags: vi.fn().mockResolvedValue({}) };
    const logger = { setContext: vi.fn(), log: vi.fn(), warn: vi.fn(), error: vi.fn() };

    sut = new TakeoutWorkerService(
      logger as never,
      operations as never,
      repository as never,
      staging as never,
      { get: vi.fn().mockResolvedValue({ ...authStub.user1.user }) } as never,
      assetMedia as never,
      assets as never,
      albums as never,
      { relinkOne: vi.fn() } as never,
      { getEnv: () => ({ storage: { importRoots: [] } }) } as never,
      {} as never,
      tags as never,
      metadata as never,
      {} as never,
    );
  });

  describe('scan', () => {
    const sourceOf = (index: number, name: string): TakeoutSource => ({
      id: `0195e2a0-0000-7000-8000-0000000000c${index}`,
      importId,
      name,
      kind: 'zip',
      path: `${stagingDirectory}/part-${index}.zip`,
      size: 100,
      received: 100,
      rejected: 0,
      scanned: false,
    });
    /** Three parts: two of photos, one of JSON, and one photo's JSON sitting in the other photo part. */
    const parts: Array<{ source: TakeoutSource; entries: Record<string, unknown> }> = [
      {
        source: sourceOf(1, 'data-download-1.zip'),
        entries: {
          'sunset_49213456789_o.jpg': null,
          'my_trip_2019_49213456790_o.jpg': null,
        },
      },
      {
        source: sourceOf(2, 'data-download-2.zip'),
        entries: {
          'beach-clip_49213456791.mp4': null,
          'no-details_49213456799_o.jpg': null,
          'photo_49213456789.json': photoJson('49213456789', { name: 'Sunset', tags: [{ tag: 'sky' }] }),
        },
      },
      {
        source: sourceOf(3, 'account-data.zip'),
        entries: {
          'account_profile.json': { real_name: 'Someone' },
          'photo_49213456790.json': photoJson('49213456790', {
            name: 'My trip 2019',
            privacy: 'private',
            geo: [{ latitude: '48858370', longitude: '2294481' }],
          }),
          'photo_49213456791.json': photoJson('49213456791', { name: 'Beach clip' }),
          'albums.json': {
            albums: [
              { id: '1', title: 'Favourites', photos: ['49213456789', '49213456790'] },
              { id: '2', title: '2019', photos: ['49213456790'] },
            ],
          },
        },
      },
    ];
    const fileId = (part: number, entry: string) => takeoutStableId(`${parts[part].source.id}:${entry}`);

    const scan = async (order: number[]) => {
      const sidecars = new Map<string, unknown>();
      repository.getById.mockResolvedValue(rowOf('scanning'));
      repository.sources.mockResolvedValue(order.map((index) => parts[index].source));
      for (const index of order) {
        const { source, entries } = parts[index];
        staging.openArchive.mockResolvedValueOnce({ source: { size: 100, read: vi.fn() }, close: vi.fn() });
        staging.readArchiveDirectory.mockResolvedValueOnce(
          Object.keys(entries).map((name) => ({ name, uncompressedSize: 10, modifiedAt: new Date(0) })),
        );
        for (const [name, content] of Object.entries(entries)) {
          if (content !== null) {
            sidecars.set(`${stagingDirectory}/${takeoutStableId(`${source.id}:${name}`)}`, content);
          }
        }
      }
      staging.stageArchiveEntry.mockResolvedValue({
        size: 10,
        checksum: Buffer.alloc(32, 2),
        legacyChecksum: Buffer.alloc(20, 2),
      });
      staging.readSidecar.mockImplementation((staged: string) => Promise.resolve(sidecars.get(staged)));

      await sut.run(operationOf('scan'), claimToken);

      return new Map(
        (repository.recordItem.mock.calls as Array<[Record<string, any>]>).map(([item]) => [item.id as string, item]),
      );
    };

    it('joins each photo to JSON and albums that arrived in other parts', async () => {
      const items = await scan([0, 1, 2]);

      // Every photo, video and JSON file is staged; nothing in the export is skipped for its place.
      expect(recorded.map((file) => file.name).toSorted()).toEqual(
        parts.flatMap(({ entries }) => Object.keys(entries)).toSorted(),
      );
      expect(recorded.find((file) => file.name === 'albums.json')?.metadata).toMatchObject({
        flickr: { albumIndex: [{ title: 'Favourites' }, { title: '2019' }] },
      });
      // The export's other JSON is kept as a file that says nothing.
      expect(recorded.find((file) => file.name === 'account_profile.json')?.metadata).toBeNull();

      expect(items.size).toBe(4);
      expect(items.get(fileId(0, 'sunset_49213456789_o.jpg'))).toEqual({
        id: fileId(0, 'sunset_49213456789_o.jpg'),
        importId,
        state: 'ready',
        metadata: { title: 'Sunset', description: 'Sunset', takenAt: '2019-05-04T13:22:10.000Z', tags: ['sky'] },
        sidecarId: fileId(1, 'photo_49213456789.json'),
        candidates: [
          {
            id: fileId(1, 'photo_49213456789.json'),
            path: 'photo_49213456789.json',
            metadata: { title: 'Sunset', description: 'Sunset', takenAt: '2019-05-04T13:22:10.000Z', tags: ['sky'] },
          },
        ],
        albums: ['Favourites'],
        warnings: [],
        locked: false,
        refreshAlbums: true,
      });
      const trip = items.get(fileId(0, 'my_trip_2019_49213456790_o.jpg'))!;
      expect(trip.metadata).toEqual({
        title: 'My trip 2019',
        description: 'My trip 2019',
        takenAt: '2019-05-04T13:22:10.000Z',
        latitude: 48.85837,
        longitude: 2.294481,
        private: true,
      });
      expect(trip.albums.toSorted()).toEqual(['2019', 'Favourites']);
      // Private at Flickr is not Locked here unless the owner asks for it when the import starts.
      expect(trip.locked).toBe(false);
      expect(trip.warnings).toEqual([]);
      expect(items.get(fileId(1, 'beach-clip_49213456791.mp4'))!.metadata.title).toBe('Beach clip');

      // Flickr's flat export is not read folder by folder, and has no Live Photos to pair.
      expect(repository.folders).not.toHaveBeenCalled();
      expect(repository.recordPair).not.toHaveBeenCalled();
      // The staged JSON has done its work once it is matched; the uploaded parts are only the staged copies.
      expect(staging.remove).toHaveBeenCalledWith(`${stagingDirectory}/${fileId(2, 'albums.json')}`);
      expect(repository.advancePhase).toHaveBeenCalledWith(importId, 'scanning', 'review');
      expect(operations.complete).toHaveBeenCalled();
    });

    it('imports a photo whose JSON is missing and notes it', async () => {
      const items = await scan([0, 1, 2]);

      expect(items.get(fileId(1, 'no-details_49213456799_o.jpg'))).toMatchObject({
        state: 'ready',
        metadata: { title: 'no-details_49213456799_o.jpg' },
        sidecarId: null,
        candidates: [],
        albums: [],
        warnings: ['no_sidecar'],
        locked: false,
      });
    });

    it('reads a photo JSON over the Google sidecar size, and counts one too large to read as refused', async () => {
      const sizes: Record<string, number> = {
        // Larger than a Google Photos sidecar may be, well within what a Flickr photo's JSON may be.
        'photo_49213456789.json': 5 * 1024 * 1024,
        // Too large even for Flickr: the photo is imported without its details.
        'photo_49213456791.json': 65 * 1024 * 1024,
        'account_profile.json': 5 * 1024 * 1024,
      };
      const sidecars = new Map<string, unknown>();
      repository.getById.mockResolvedValue(rowOf('scanning'));
      repository.sources.mockResolvedValue([parts[1].source, parts[2].source]);
      for (const index of [1, 2]) {
        const { source, entries } = parts[index];
        staging.openArchive.mockResolvedValueOnce({ source: { size: 100, read: vi.fn() }, close: vi.fn() });
        staging.readArchiveDirectory.mockResolvedValueOnce(
          Object.keys(entries).map((name) => ({ name, uncompressedSize: sizes[name] ?? 10, modifiedAt: new Date(0) })),
        );
        for (const [name, content] of Object.entries(entries)) {
          if (content !== null) {
            sidecars.set(`${stagingDirectory}/${takeoutStableId(`${source.id}:${name}`)}`, content);
          }
        }
      }
      staging.stageArchiveEntry.mockResolvedValue({
        size: 10,
        checksum: Buffer.alloc(32, 2),
        legacyChecksum: Buffer.alloc(20, 2),
      });
      staging.readSidecar.mockImplementation((staged: string) => Promise.resolve(sidecars.get(staged)));

      await sut.run(operationOf('scan'), claimToken);

      const names = recorded.map((file) => file.name);
      expect(names).toContain('photo_49213456789.json');
      expect(names).not.toContain('photo_49213456791.json');
      // The export's other JSON keeps the usual limit and is left out quietly; it is never read.
      expect(names).not.toContain('account_profile.json');
      expect(staging.readSidecar).toHaveBeenCalledWith(
        `${stagingDirectory}/${fileId(1, 'photo_49213456789.json')}`,
        64 * 1024 * 1024,
      );
      expect(repository.markSourceScanned).toHaveBeenCalledWith(parts[1].source.id, 0);
      expect(repository.markSourceScanned).toHaveBeenCalledWith(parts[2].source.id, 1);
      const items = new Map(
        (repository.recordItem.mock.calls as Array<[Record<string, any>]>).map(([item]) => [item.id as string, item]),
      );
      expect(items.get(fileId(1, 'beach-clip_49213456791.mp4'))).toMatchObject({
        candidates: [],
        warnings: ['no_sidecar'],
      });
    });

    it('gives the same items whatever order the parts are scanned in', async () => {
      const first = await scan([0, 1, 2]);
      repository.recordItem.mockClear();
      recorded = [];
      const second = await scan([2, 1, 0]);

      const comparable = (items: Map<string, Record<string, any>>) =>
        items
          .values()
          .map((item): Record<string, any> => ({ ...item, albums: (item.albums as string[]).toSorted() }))
          .toArray()
          .toSorted((a, b) => (a.id as string).localeCompare(b.id as string));
      expect(comparable(second)).toEqual(comparable(first));
    });

    it('stages nothing twice when the same parts are scanned again', async () => {
      await scan([0, 1, 2]);
      const staged = staging.stageArchiveEntry.mock.calls.length;

      await scan([0, 1, 2]);

      expect(staging.stageArchiveEntry).toHaveBeenCalledTimes(staged);
      expect(recorded).toHaveLength(staged);
    });

    it('reads an import without a format as Google Photos, never as Flickr', async () => {
      repository.getById.mockResolvedValue({ ...rowOf('scanning'), options: { ...TAKEOUT_DEFAULT_OPTIONS } });
      repository.sources.mockResolvedValue([parts[1].source]);
      staging.openArchive.mockResolvedValueOnce({ source: { size: 100, read: vi.fn() }, close: vi.fn() });
      staging.readArchiveDirectory.mockResolvedValueOnce([
        { name: 'photo_49213456789.json', uncompressedSize: 10, modifiedAt: new Date(0) },
      ]);
      staging.stageArchiveEntry.mockResolvedValue({
        size: 10,
        checksum: Buffer.alloc(32, 2),
        legacyChecksum: Buffer.alloc(20, 2),
      });
      staging.readSidecar.mockResolvedValue(photoJson('49213456789'));

      await sut.run(operationOf('scan'), claimToken);

      // Not a Google Photos sidecar, so it says nothing; and the folders are matched the Google way.
      expect(recorded[0].metadata).toBeNull();
      expect(repository.flickrJoinFiles).not.toHaveBeenCalled();
      expect(repository.folders).toHaveBeenCalledWith(importId);
    });
  });

  describe('import', () => {
    it('brings over the description, place, tags and albums, and the date for a file that has none', async () => {
      pending = [[itemOf()]];

      await sut.run(operationOf('import'), claimToken);

      expect(assetMedia.uploadAsset).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          filename: 'sunset-over-the-bay_49213456789_o.jpg',
          fileCreatedAt: new Date('2019-05-04T13:22:10.000Z'),
          visibility: undefined,
        }),
        expect.objectContaining({ originalName: 'sunset-over-the-bay_49213456789_o.jpg' }),
        undefined,
        undefined,
        // Activity says these came from Flickr.
        { origin: 'import', label: 'Flickr' },
      );
      expect(metadata.readTags).toHaveBeenCalledWith('/data/takeout/staged/1');
      expect(assets.update).toHaveBeenCalledWith(expect.anything(), assetId, {
        description: 'From the pier.',
        dateTimeOriginal: '2019-05-04T13:22:10.000Z',
        latitude: 37.774929,
        longitude: -122.419416,
      });
      expect(tags.upsert).toHaveBeenCalledWith(expect.anything(), { tags: ['sunset', 'bay'] });
      expect(tags.bulkTagAssets).toHaveBeenCalledWith(expect.anything(), {
        tagIds: ['tag-sunset', 'tag-bay'],
        assetIds: [assetId],
      });
      // An album titled "2019" is an album at Flickr, not one of Google's year folders; and a Flickr
      // album is kept apart from a Google Photos folder of the same name.
      expect(repository.getAlbumFor).toHaveBeenCalledWith(ownerId, 'flickr', 'Favourites');
      expect(repository.getAlbumFor).toHaveBeenCalledWith(ownerId, 'flickr', '2019');
      expect(albums.create).toHaveBeenCalledWith(expect.anything(), { albumName: 'Favourites' });
      expect(albums.create).toHaveBeenCalledWith(expect.anything(), { albumName: '2019' });
      expect(albums.addAssets).toHaveBeenCalledTimes(2);
      expect(repository.itemDone).toHaveBeenCalledWith(itemOf().id, 'imported');
      expect(operations.complete).toHaveBeenCalled();
    });

    it('leaves the date of a file that carries its own', async () => {
      metadata.readTags.mockResolvedValue({ DateTimeOriginal: ExifDateTime.fromISO('2015-01-01T10:00:00Z') });
      pending = [[itemOf()]];

      await sut.run(operationOf('import'), claimToken);

      expect(assets.update).toHaveBeenCalledWith(expect.anything(), assetId, {
        description: 'From the pier.',
        latitude: 37.774929,
        longitude: -122.419416,
      });
    });

    it('never replaces the date of a file it could not read', async () => {
      metadata.readTags.mockRejectedValue(new Error('unreadable'));
      pending = [[itemOf()]];

      await sut.run(operationOf('import'), claimToken);

      expect(assets.update).toHaveBeenCalledWith(
        expect.anything(),
        assetId,
        expect.not.objectContaining({ dateTimeOriginal: expect.anything() }),
      );
      expect(repository.itemDone).toHaveBeenCalledWith(itemOf().id, 'imported');
    });

    it('does not read the file or write a date when the owner left dates out', async () => {
      repository.getById.mockResolvedValue(rowOf('importing', { dates: false }));
      pending = [[itemOf()]];

      await sut.run(operationOf('import'), claimToken);

      expect(metadata.readTags).not.toHaveBeenCalled();
      expect(assets.update).toHaveBeenCalledWith(
        expect.anything(),
        assetId,
        expect.not.objectContaining({ dateTimeOriginal: expect.anything() }),
      );
    });

    it('imports a private photo as a normal photo unless the owner asked for Locked', async () => {
      pending = [[itemOf({ metadata: { ...itemOf().metadata, private: true } })]];

      await sut.run(operationOf('import'), claimToken);

      expect(assetMedia.uploadAsset).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ visibility: undefined }),
        expect.anything(),
        undefined,
        undefined,
        expect.anything(),
      );
      expect(assets.lock).not.toHaveBeenCalled();
      expect(albums.addAssets).toHaveBeenCalledTimes(2);
    });

    it('creates a private photo locked when the owner asked, and keeps it out of albums', async () => {
      // `lockPrivate` marked the item for Locked when the import was started (`TakeoutService.startImport`).
      repository.getById.mockResolvedValue(rowOf('importing', { lockPrivate: true }));
      pending = [[itemOf({ locked: true, metadata: { ...itemOf().metadata, private: true } })]];

      await sut.run(operationOf('import'), claimToken);

      expect(assetMedia.uploadAsset).toHaveBeenCalledWith(
        expect.anything(),
        // A lock record written with the asset, never a stored visibility.
        expect.objectContaining({ visibility: AssetVisibility.Locked }),
        expect.anything(),
        undefined,
        undefined,
        expect.anything(),
      );
      expect(assets.lock).toHaveBeenCalledWith(expect.anything(), { ids: [assetId] });
      expect(assets.lock.mock.invocationCallOrder[0]).toBeLessThan(assets.update.mock.invocationCallOrder[0]);
      expect(albums.create).not.toHaveBeenCalled();
      expect(albums.addAssets).not.toHaveBeenCalled();
      // A tag would show it outside Locked, so it takes none.
      expect(tags.upsert).not.toHaveBeenCalled();
      expect(tags.bulkTagAssets).not.toHaveBeenCalled();
    });

    it('never tags a matched photo this run puts into Locked', async () => {
      repository.getById.mockResolvedValue(rowOf('importing', { lockPrivate: true, updateMatchedMetadata: true }));
      assetMedia.bulkUploadCheck.mockResolvedValue({ results: [{ id: 'sha256', assetId }, { id: 'sha1' }] });
      pending = [[itemOf({ locked: true, metadata: { ...itemOf().metadata, private: true } })]];

      await sut.run(operationOf('import'), claimToken);

      expect(assets.lock).toHaveBeenCalledWith(expect.anything(), { ids: [assetId] });
      expect(tags.bulkTagAssets).not.toHaveBeenCalled();
      expect(albums.addAssets).not.toHaveBeenCalled();
    });

    it('imports a photo whose JSON was missing with what the file itself holds', async () => {
      const name = 'no-details_49213456799_o.jpg';
      pending = [
        [itemOf({ name, relativePath: name, metadata: { title: name }, albums: [], warnings: ['no_sidecar'] })],
      ];

      await sut.run(operationOf('import'), claimToken);

      expect(assetMedia.uploadAsset).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ filename: name, fileCreatedAt: new Date(0) }),
        expect.anything(),
        undefined,
        undefined,
        expect.anything(),
      );
      expect(assets.update).not.toHaveBeenCalled();
      expect(tags.upsert).not.toHaveBeenCalled();
      expect(albums.create).not.toHaveBeenCalled();
      expect(repository.itemDone).toHaveBeenCalledWith(itemOf().id, 'imported');
    });

    it('creates no duplicate when the same parts are uploaded again: the photo is matched', async () => {
      assetMedia.bulkUploadCheck.mockResolvedValue({ results: [{ id: 'sha256', assetId }, { id: 'sha1' }] });
      pending = [[itemOf()]];

      await sut.run(operationOf('import'), claimToken);

      expect(assetMedia.bulkUploadCheck).toHaveBeenCalledWith(expect.anything(), {
        assets: [
          { id: 'sha256', checksum: Buffer.alloc(32, 1).toString('hex') },
          { id: 'sha1', checksum: Buffer.alloc(20, 1).toString('hex') },
        ],
      });
      expect(staging.copyToLibrary).not.toHaveBeenCalled();
      expect(assetMedia.uploadAsset).not.toHaveBeenCalled();
      expect(repository.itemAsset).toHaveBeenCalledWith(itemOf().id, assetId, 'matched');
      // What the library holds is left as it is: no details, no date, no tags.
      expect(assets.update).not.toHaveBeenCalled();
      expect(assets.fillMissingMetadata).not.toHaveBeenCalled();
      expect(metadata.readTags).not.toHaveBeenCalled();
      expect(tags.bulkTagAssets).not.toHaveBeenCalled();
      // Its albums are still restored, which adding twice does not duplicate.
      expect(albums.addAssets).toHaveBeenCalledTimes(2);
      expect(repository.itemDone).toHaveBeenCalledWith(itemOf().id, 'matched');
    });

    it('fills a matched photo’s missing details and tags only when asked, never its date', async () => {
      repository.getById.mockResolvedValue(rowOf('importing', { updateMatchedMetadata: true }));
      assetMedia.bulkUploadCheck.mockResolvedValue({ results: [{ id: 'sha256', assetId }, { id: 'sha1' }] });
      pending = [[itemOf()]];

      await sut.run(operationOf('import'), claimToken);

      expect(assets.fillMissingMetadata).toHaveBeenCalledWith(expect.anything(), assetId, {
        description: 'From the pier.',
        latitude: 37.774929,
        longitude: -122.419416,
      });
      expect(tags.bulkTagAssets).toHaveBeenCalledWith(expect.anything(), {
        tagIds: ['tag-sunset', 'tag-bay'],
        assetIds: [assetId],
      });
    });

    it('never tags a matched photo that is Locked in the library', async () => {
      repository.getById.mockResolvedValue(rowOf('importing', { updateMatchedMetadata: true }));
      repository.getAssetState.mockResolvedValue(assetState({ locked: true }));
      assetMedia.bulkUploadCheck.mockResolvedValue({ results: [{ id: 'sha256', assetId }, { id: 'sha1' }] });
      pending = [[itemOf()]];

      await sut.run(operationOf('import'), claimToken);

      expect(tags.bulkTagAssets).not.toHaveBeenCalled();
      expect(albums.addAssets).not.toHaveBeenCalled();
    });

    it('looks a tag up once a run and reuses it for the next photo', async () => {
      const second = '6f1c1a0e-1111-4111-8111-111111111112';
      pending = [
        [
          itemOf({ albums: [] }),
          itemOf({
            id: second,
            albums: [],
            checksum: Buffer.alloc(32, 3),
            metadata: { title: 'Another', tags: ['bay', 'boats'] },
          }),
        ],
      ];
      // Both items stage at the same path in this fixture; answer each with its own digest in turn.
      let copies = 0;
      staging.copyToLibrary.mockImplementation(
        async (_staged: string, _size: number, _to: string, _signal: AbortSignal, onCreated: () => Promise<void>) => {
          await onCreated();
          return { size: 10, checksum: Buffer.alloc(32, copies++ === 0 ? 1 : 3), legacyChecksum: Buffer.alloc(20, 1) };
        },
      );

      await sut.run(operationOf('import'), claimToken);

      expect(tags.upsert).toHaveBeenNthCalledWith(1, expect.anything(), { tags: ['sunset', 'bay'] });
      expect(tags.upsert).toHaveBeenNthCalledWith(2, expect.anything(), { tags: ['boats'] });
      expect(tags.bulkTagAssets).toHaveBeenNthCalledWith(2, expect.anything(), {
        tagIds: ['tag-bay', 'tag-boats'],
        assetIds: [assetId],
      });
    });

    it('treats a connection’s run as its own source, whatever its options hold', async () => {
      repository.getById.mockResolvedValue({ ...rowOf('importing'), connectionId: 'connection-1', name: 'My Dropbox' });
      const connectors = {
        pendingCount: vi.fn().mockResolvedValue(0),
        stage: vi.fn().mockResolvedValue(0),
        retryFailed: vi.fn().mockResolvedValue(0),
      };
      (sut as unknown as { connectors: unknown }).connectors = connectors;
      pending = [[itemOf({ albums: ['Trips/Summer'] })]];

      await sut.run(operationOf('import'), claimToken);

      expect(repository.getAlbumFor).toHaveBeenCalledWith(ownerId, 'connection-1', 'Trips/Summer');
      expect(albums.create).toHaveBeenCalledWith(expect.anything(), { albumName: 'Summer' });
    });
  });
});
