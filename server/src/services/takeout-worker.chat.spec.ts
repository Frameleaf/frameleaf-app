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
 * FL-1048: WhatsApp and Telegram chat exports through the import worker, staging to matching to
 * import. Every fixture is synthetic: made-up chats and names built here, no real export, no media.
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

const rowOf = (
  phase: TakeoutPhase,
  format: 'whatsapp' | 'telegram',
  options: Record<string, unknown> = {},
): TakeoutImport => ({
  id: importId,
  ownerId,
  name: 'Chats',
  phase,
  options: { ...TAKEOUT_DEFAULT_OPTIONS, format, ...options },
  runOperationId: null,
  connectionId: null,
  createdAt: new Date(),
  updatedAt: new Date(),
});

const itemOf = (overrides: Partial<TakeoutItem> = {}): TakeoutItem => ({
  id: '6f1c1a0e-1111-4111-8111-111111111111',
  importId,
  state: 'ready',
  metadata: { title: 'IMG-20240131-WA0001.jpg', takenAt: '2024-01-31T21:05:00.000Z', sender: 'Anna' },
  sidecarId: '6f1c1a0e-2222-4222-8222-222222222222',
  candidates: [],
  albums: ['Book Club'],
  warnings: [],
  locked: false,
  assetId: null,
  resultKind: null,
  createPath: null,
  withheld: false,
  error: null,
  relativePath: 'IMG-20240131-WA0001.jpg',
  folder: '',
  name: 'IMG-20240131-WA0001.jpg',
  kind: 'image',
  path: '/data/takeout/staged/1',
  size: 10,
  checksum: Buffer.alloc(32, 1),
  legacyChecksum: Buffer.alloc(20, 1),
  modifiedAt: new Date(0),
  sourceName: 'WhatsApp Chat - Book Club.zip',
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

describe(`${TakeoutWorkerService.name} (chat exports, FL-1048)`, () => {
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
      getById: vi.fn().mockResolvedValue(rowOf('importing', 'whatsapp')),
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
      files: vi.fn(() => Promise.resolve(recorded)),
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
      readStagedText: vi.fn(),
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
    tags = { upsert: vi.fn(), bulkTagAssets: vi.fn() };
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
    type Part = { source: TakeoutSource; entries: Record<string, string | null> };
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
    const fileId = (part: Part, entry: string) => takeoutStableId(`${part.source.id}:${entry}`);

    /** Scan the parts; an entry with text is a chat's own file, any other entry is a file of the export. */
    const scan = async (
      format: 'whatsapp' | 'telegram',
      parts: Part[],
      sizeOf: (name: string) => number = () => 10,
    ) => {
      const texts = new Map<string, string>();
      repository.getById.mockResolvedValue(rowOf('scanning', format));
      repository.sources.mockResolvedValue(parts.map((part) => part.source));
      for (const part of parts) {
        staging.openArchive.mockResolvedValueOnce({ source: { size: 100, read: vi.fn() }, close: vi.fn() });
        staging.readArchiveDirectory.mockResolvedValueOnce(
          Object.keys(part.entries).map((name) => ({ name, uncompressedSize: sizeOf(name), modifiedAt: new Date(0) })),
        );
        for (const [name, content] of Object.entries(part.entries)) {
          if (content !== null) {
            texts.set(`${stagingDirectory}/${fileId(part, name)}`, content);
          }
        }
      }
      // Each staged file has bytes of its own unless a test says two are the same.
      let staged = 0;
      staging.stageArchiveEntry.mockImplementation(() =>
        Promise.resolve({
          size: 10,
          checksum: Buffer.alloc(32, ++staged),
          legacyChecksum: Buffer.alloc(20, staged),
        }),
      );
      staging.readStagedText.mockImplementation((path: string) => Promise.resolve(texts.get(path)));

      await sut.run(operationOf('scan'), claimToken);

      return new Map(
        (repository.recordItem.mock.calls as Array<[Record<string, any>]>).map(([item]) => [item.id as string, item]),
      );
    };

    describe('WhatsApp', () => {
      const bookClub: Part = {
        source: sourceOf(1, 'WhatsApp Chat - Book Club.zip'),
        entries: {
          'WhatsApp Chat with Book Club.txt': [
            '31/01/2024, 21:04 - Ben: a private message',
            '31/01/2024, 21:05 - Anna: IMG-20240131-WA0001.jpg (file attached)',
            'look at this',
            '31/01/2024, 21:06 - Mum: Home: VID-20240131-WA0002.mp4 (file attached)',
            '31/01/2024, 21:07 - Mum: Home: PTT-20240131-WA0003.opus (file attached)',
            '31/01/2024, 21:08 - Anna: STK-20240131-WA0004.webp (file attached)',
            '31/01/2024, 21:09 - Anna: DOC-20240131-WA0005.pdf (file attached)',
            '31/01/2024, 21:10 - Anna: <Media omitted>',
          ].join('\n'),
          'IMG-20240131-WA0001.jpg': null,
          'VID-20240131-WA0002.mp4': null,
          'PTT-20240131-WA0003.opus': null,
          'STK-20240131-WA0004.webp': null,
          'DOC-20240131-WA0005.pdf': null,
          // In the archive, but no message names it.
          'IMG-20240202-WA0009.jpg': null,
        },
      };
      const anna: Part = {
        source: sourceOf(2, 'WhatsApp Chat - Anna.zip'),
        entries: {
          '_chat.txt': '[2024-02-03, 9:15:00\u{202F}AM] Anna: ‎<attached: 00000007-PHOTO-2024-02-03-09-15-00.jpg>',
          '00000007-PHOTO-2024-02-03-09-15-00.jpg': null,
          '00000008-STICKER-2024-02-03-09-16-00.webp': null,
        },
      };

      it('stages only the chat’s own file and its photos and videos', async () => {
        await scan('whatsapp', [bookClub, anna]);

        expect(recorded.map((file) => [file.name, file.kind])).toEqual([
          ['WhatsApp Chat with Book Club.txt', 'sidecar'],
          ['IMG-20240131-WA0001.jpg', 'image'],
          ['VID-20240131-WA0002.mp4', 'video'],
          ['IMG-20240202-WA0009.jpg', 'image'],
          ['_chat.txt', 'sidecar'],
          ['00000007-PHOTO-2024-02-03-09-15-00.jpg', 'image'],
        ]);
        // The chat's own file is read with its own, larger ceiling, not as Google's JSON.
        expect(staging.readSidecar).not.toHaveBeenCalled();
        expect(staging.readStagedText).toHaveBeenCalledWith(
          `${stagingDirectory}/${fileId(bookClub, 'WhatsApp Chat with Book Club.txt')}`,
          64 * 1024 * 1024,
        );
      });

      it('keeps the counts of what was left out on the chat file, and only the photos’ captions', async () => {
        await scan('whatsapp', [bookClub]);

        expect(recorded[0].metadata).toEqual({
          chat: {
            format: 'whatsapp',
            chats: [
              {
                name: 'Book Club',
                media: {
                  'IMG-20240131-WA0001.jpg': {
                    takenAt: '2024-01-31T21:05:00.000Z',
                    sender: 'Anna',
                    caption: 'look at this',
                  },
                  'VID-20240131-WA0002.mp4': { takenAt: '2024-01-31T21:06:00.000Z', sender: 'Mum: Home' },
                },
              },
            ],
            skipped: {
              stickers: 1,
              voiceNotes: 1,
              audio: 0,
              documents: 1,
              other: 0,
              notIncluded: 1,
            },
          },
        });
        expect(JSON.stringify(recorded)).not.toContain('private message');
      });

      it('gives each photo its message’s time, sender and caption, and its chat as its album', async () => {
        const items = await scan('whatsapp', [bookClub, anna]);
        // The text sent with the photo is its description.
        const captioned = {
          title: 'IMG-20240131-WA0001.jpg',
          description: 'look at this',
          takenAt: '2024-01-31T21:05:00.000Z',
          sender: 'Anna',
        };
        const chatId = fileId(bookClub, 'WhatsApp Chat with Book Club.txt');

        expect(items.size).toBe(4);
        expect(items.get(fileId(bookClub, 'IMG-20240131-WA0001.jpg'))).toEqual({
          id: fileId(bookClub, 'IMG-20240131-WA0001.jpg'),
          importId,
          state: 'ready',
          metadata: captioned,
          sidecarId: chatId,
          candidates: [{ id: chatId, path: 'WhatsApp Chat with Book Club.txt', metadata: captioned }],
          albums: ['Book Club'],
          warnings: [],
          locked: false,
          refreshAlbums: true,
        });
        expect(items.get(fileId(bookClub, 'VID-20240131-WA0002.mp4'))).toMatchObject({
          metadata: { takenAt: '2024-01-31T21:06:00.000Z', sender: 'Mum: Home' },
          albums: ['Book Club'],
        });
        // `_chat.txt` has no name in it: the chat is named after its archive.
        expect(items.get(fileId(anna, '00000007-PHOTO-2024-02-03-09-15-00.jpg'))).toMatchObject({
          metadata: { takenAt: '2024-02-03T09:15:00.000Z', sender: 'Anna' },
          albums: ['Anna'],
        });
        expect(repository.advancePhase).toHaveBeenCalledWith(importId, 'scanning', 'review');
        expect(operations.complete).toHaveBeenCalled();
      });

      it('still imports a photo no message names, dated by its file name, and notes it', async () => {
        const items = await scan('whatsapp', [bookClub]);

        expect(items.get(fileId(bookClub, 'IMG-20240202-WA0009.jpg'))).toMatchObject({
          state: 'ready',
          metadata: { title: 'IMG-20240202-WA0009.jpg', takenAt: '2024-02-02T12:00:00.000Z' },
          sidecarId: null,
          candidates: [],
          albums: ['Book Club'],
          warnings: ['no_sidecar'],
        });
      });

      it('counts a chat file too large to read as refused, and still imports its photos', async () => {
        const part: Part = {
          source: sourceOf(3, 'WhatsApp Chat - Anna.zip'),
          entries: { '_chat.txt': '', 'IMG-20240131-WA0001.jpg': null },
        };
        const items = await scan('whatsapp', [part], (name) => (name === '_chat.txt' ? 64 * 1024 * 1024 + 1 : 10));

        expect(recorded.map((file) => file.name)).toEqual(['IMG-20240131-WA0001.jpg']);
        expect(items.size).toBe(1);
        expect(repository.markSourceScanned).toHaveBeenCalledWith(part.source.id, 1);
      });

      it('imports the photos of an archive whose chat file is not a chat', async () => {
        const items = await scan('whatsapp', [
          {
            source: sourceOf(3, 'WhatsApp Chat - Trip.zip'),
            entries: { '_chat.txt': 'not a chat at all', 'IMG-20240131-WA0001.jpg': null },
          },
        ]);

        expect(recorded[0].metadata).toBeNull();
        expect(items.values().toArray()).toMatchObject([
          { albums: ['Trip'], warnings: ['no_sidecar'], metadata: { takenAt: '2024-01-31T12:00:00.000Z' } },
        ]);
      });

      it('never touches the uploaded archive’s origin: only staged copies are removed', async () => {
        await scan('whatsapp', [bookClub]);

        for (const [removed] of staging.remove.mock.calls as Array<[string]>) {
          expect(removed.startsWith(`${stagingDirectory}/`)).toBe(true);
        }
      });
    });

    describe('Telegram', () => {
      const notIncluded = '(File not included. Change data exporting settings to download.)';
      const message = (fields: Record<string, unknown>) => ({
        type: 'message',
        date: '2024-01-31T21:05:12',
        date_unixtime: '1706735112',
        from: 'Anna',
        text: '',
        ...fields,
      });
      const family: Part = {
        source: sourceOf(1, 'ChatExport_2024-01-31.zip'),
        entries: {
          'ChatExport_2024-01-31/result.json': JSON.stringify({
            name: 'Family',
            messages: [
              message({ text: 'a private message' }),
              message({ photo: 'photos/photo_1.jpg', text: 'the pier' }),
              // Forwarded on: Telegram exported the same picture a second time.
              message({ from: 'Ben', forwarded_from: 'Anna', photo: 'photos/photo_2.jpg' }),
              message({ file: 'video_files/clip.mp4', media_type: 'video_file', mime_type: 'video/mp4' }),
              message({ file: 'video_files/funny.mp4', media_type: 'animation', mime_type: 'video/mp4' }),
              message({ file: 'stickers/sticker.webp', media_type: 'sticker', mime_type: 'image/webp' }),
              message({ file: 'voice_messages/audio_1.ogg', media_type: 'voice_message' }),
              message({ file: 'files/minutes.pdf', mime_type: 'application/pdf' }),
              message({ photo: notIncluded }),
              message({ file: notIncluded, media_type: 'video_file' }),
            ],
          }),
          'ChatExport_2024-01-31/photos/photo_1.jpg': null,
          'ChatExport_2024-01-31/photos/photo_2.jpg': null,
          'ChatExport_2024-01-31/video_files/clip.mp4': null,
          'ChatExport_2024-01-31/video_files/clip.mp4_thumb.jpg': null,
          'ChatExport_2024-01-31/video_files/funny.mp4': null,
          'ChatExport_2024-01-31/stickers/sticker.webp': null,
          'ChatExport_2024-01-31/voice_messages/audio_1.ogg': null,
          'ChatExport_2024-01-31/files/minutes.pdf': null,
          'ChatExport_2024-01-31/css/style.css': null,
          'ChatExport_2024-01-31/images/back.png': null,
        },
      };

      it('stages the export’s list and its photos and videos, never stickers or thumbnails', async () => {
        await scan('telegram', [family]);

        expect(recorded.map((file) => [file.relativePath, file.kind])).toEqual([
          ['ChatExport_2024-01-31/result.json', 'sidecar'],
          ['ChatExport_2024-01-31/photos/photo_1.jpg', 'image'],
          ['ChatExport_2024-01-31/photos/photo_2.jpg', 'image'],
          ['ChatExport_2024-01-31/video_files/clip.mp4', 'video'],
          ['ChatExport_2024-01-31/video_files/funny.mp4', 'video'],
        ]);
      });

      it('skips and counts stickers, voice messages, documents and files left out', async () => {
        const items = await scan('telegram', [family]);

        expect(recorded[0].metadata).toMatchObject({
          chat: {
            format: 'telegram',
            skipped: {
              stickers: 1,
              voiceNotes: 1,
              audio: 0,
              documents: 1,
              other: 0,
              notIncluded: 2,
            },
          },
        });
        expect(JSON.stringify(recorded)).not.toContain('private message');
        // A GIF comes in as the short video it is.
        expect(items.has(fileId(family, 'ChatExport_2024-01-31/video_files/funny.mp4'))).toBe(true);
      });

      it('gives each photo and video its message’s time, sender and caption, and the chat as its album', async () => {
        const items = await scan('telegram', [family]);

        expect(items.size).toBe(4);
        expect(items.get(fileId(family, 'ChatExport_2024-01-31/photos/photo_1.jpg'))).toMatchObject({
          state: 'ready',
          metadata: {
            title: 'photo_1.jpg',
            description: 'the pier',
            takenAt: '2024-01-31T21:05:12.000Z',
            sender: 'Anna',
          },
          sidecarId: fileId(family, 'ChatExport_2024-01-31/result.json'),
          albums: ['Family'],
          warnings: [],
        });
        expect(items.get(fileId(family, 'ChatExport_2024-01-31/photos/photo_2.jpg'))).toMatchObject({
          metadata: { sender: 'Ben' },
          albums: ['Family'],
        });
        expect(items.get(fileId(family, 'ChatExport_2024-01-31/video_files/clip.mp4'))).toMatchObject({
          albums: ['Family'],
        });
      });

      it('imports the photos of an export whose result.json is missing, named after its folder', async () => {
        const items = await scan('telegram', [
          {
            source: sourceOf(2, 'export.zip'),
            entries: {
              'Holiday group/photos/photo_1.jpg': null,
              'Holiday group/video_files/clip.mp4_thumb.jpg': null,
              'Holiday group/files/scan.jpg': null,
            },
          },
        ]);

        expect(items.values().toArray()).toMatchObject([
          { albums: ['Holiday group'], warnings: ['no_sidecar'], sidecarId: null },
        ]);
      });

      it('reads a result.json that is not JSON as nothing, and does not fail', async () => {
        await scan('telegram', [
          { source: sourceOf(3, 'export.zip'), entries: { 'result.json': '{ not json', 'photos/photo_1.jpg': null } },
        ]);

        expect(recorded[0].metadata).toBeNull();
        expect(operations.complete).toHaveBeenCalled();
      });
    });
  });

  describe('import', () => {
    it('dates a photo by its message when the file has no date, and adds it to the chat’s album', async () => {
      pending = [[itemOf()]];

      await sut.run(operationOf('import'), claimToken);

      expect(assetMedia.uploadAsset).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ filename: 'IMG-20240131-WA0001.jpg', visibility: undefined }),
        expect.objectContaining({ originalName: 'IMG-20240131-WA0001.jpg' }),
        undefined,
        undefined,
        { origin: 'import', label: 'WhatsApp' },
      );
      expect(metadata.readTags).toHaveBeenCalledWith('/data/takeout/staged/1');
      // The sender is not written unless asked for, and the message's text was never read.
      expect(assets.update).toHaveBeenCalledWith(expect.anything(), assetId, {
        dateTimeOriginal: '2024-01-31T21:05:00.000Z',
      });
      // A chat's album is kept apart from a Google Photos folder or a Flickr album of the same name.
      expect(repository.getAlbumFor).toHaveBeenCalledWith(ownerId, 'whatsapp', 'Book Club');
      expect(albums.create).toHaveBeenCalledWith(expect.anything(), { albumName: 'Book Club' });
      expect(albums.addAssets).toHaveBeenCalledWith(expect.anything(), 'album-1', { ids: [assetId] });
      expect(tags.upsert).not.toHaveBeenCalled();
      expect(assets.lock).not.toHaveBeenCalled();
      expect(repository.itemDone).toHaveBeenCalledWith(itemOf().id, 'imported');
    });

    it('leaves the date of a file that carries its own', async () => {
      metadata.readTags.mockResolvedValue({ DateTimeOriginal: ExifDateTime.fromISO('2015-01-01T10:00:00Z') });
      pending = [[itemOf()]];

      await sut.run(operationOf('import'), claimToken);

      expect(assets.update).not.toHaveBeenCalled();
      expect(repository.itemDone).toHaveBeenCalledWith(itemOf().id, 'imported');
    });

    it('writes who sent it to the description only when the owner asked', async () => {
      repository.getById.mockResolvedValue(rowOf('importing', 'whatsapp', { senderInDescription: true }));
      pending = [[itemOf()]];

      await sut.run(operationOf('import'), claimToken);

      expect(assets.update).toHaveBeenCalledWith(expect.anything(), assetId, {
        description: 'Sent by Anna',
        dateTimeOriginal: '2024-01-31T21:05:00.000Z',
      });
    });

    const captioned = () => itemOf({ metadata: { ...itemOf().metadata, description: 'look at this' } });

    it('writes a photo’s caption to its description', async () => {
      pending = [[captioned()]];

      await sut.run(operationOf('import'), claimToken);

      expect(assets.update).toHaveBeenCalledWith(expect.anything(), assetId, {
        description: 'look at this',
        dateTimeOriginal: '2024-01-31T21:05:00.000Z',
      });
    });

    it('writes the sender in front of the caption when the owner asked', async () => {
      repository.getById.mockResolvedValue(rowOf('importing', 'whatsapp', { senderInDescription: true }));
      pending = [[captioned()]];

      await sut.run(operationOf('import'), claimToken);

      expect(assets.update).toHaveBeenCalledWith(expect.anything(), assetId, {
        description: 'Sent by Anna: look at this',
        dateTimeOriginal: '2024-01-31T21:05:00.000Z',
      });
    });

    it('makes no album when albums per chat are turned off', async () => {
      repository.getById.mockResolvedValue(rowOf('importing', 'whatsapp', { albumPerChat: false }));
      pending = [[itemOf()]];

      await sut.run(operationOf('import'), claimToken);

      expect(albums.create).not.toHaveBeenCalled();
      expect(albums.addAssets).not.toHaveBeenCalled();
      expect(repository.itemDone).toHaveBeenCalledWith(itemOf().id, 'imported');
    });

    it('imports the same picture from two chats once, and adds it to both chats’ albums', async () => {
      // Same bytes, so the same digests: once the first is in, the library answers for the second.
      const first = itemOf();
      const second = itemOf({
        id: '6f1c1a0e-1111-4111-8111-222222222222',
        albums: ['Family'],
        metadata: { title: 'IMG-20240131-WA0007.jpg', takenAt: '2024-02-10T08:00:00.000Z', sender: 'Ben' },
        name: 'IMG-20240131-WA0007.jpg',
        path: '/data/takeout/staged/2',
      });
      pending = [[first, second]];
      repository.pendingPhotos.mockResolvedValue({ total: 1, alreadyIn: [] });
      assetMedia.bulkUploadCheck
        .mockResolvedValueOnce({ results: [{ id: 'sha256' }, { id: 'sha1' }] })
        .mockResolvedValueOnce({ results: [{ id: 'sha256', assetId }, { id: 'sha1' }] });

      await sut.run(operationOf('import'), claimToken);

      expect(assetMedia.uploadAsset).toHaveBeenCalledTimes(1);
      expect(staging.copyToLibrary).toHaveBeenCalledTimes(1);
      expect(repository.itemDone).toHaveBeenCalledWith(first.id, 'imported');
      expect(repository.itemDone).toHaveBeenCalledWith(second.id, 'matched');
      expect(albums.create).toHaveBeenCalledWith(expect.anything(), { albumName: 'Book Club' });
      expect(albums.create).toHaveBeenCalledWith(expect.anything(), { albumName: 'Family' });
      expect(albums.addAssets).toHaveBeenCalledWith(expect.anything(), 'album-1', { ids: [assetId] });
      expect(albums.addAssets).toHaveBeenCalledWith(expect.anything(), 'album-2', { ids: [assetId] });
      // The second copy changes nothing about the photo: its date stays the first message's.
      expect(assets.update).toHaveBeenCalledTimes(1);
    });

    it('imports a forwarded duplicate in one Telegram chat once', async () => {
      repository.getById.mockResolvedValue(rowOf('importing', 'telegram'));
      const first = itemOf({ albums: ['Family'], name: 'photo_1.jpg', metadata: { title: 'photo_1.jpg' } });
      const second = itemOf({
        id: '6f1c1a0e-1111-4111-8111-222222222222',
        albums: ['Family'],
        name: 'photo_2.jpg',
        metadata: { title: 'photo_2.jpg' },
        path: '/data/takeout/staged/2',
      });
      pending = [[first, second]];
      assetMedia.bulkUploadCheck
        .mockResolvedValueOnce({ results: [{ id: 'sha256' }, { id: 'sha1' }] })
        .mockResolvedValueOnce({ results: [{ id: 'sha256', assetId }, { id: 'sha1' }] });
      albums.addAssets
        .mockResolvedValueOnce([{ id: assetId, success: true }])
        .mockResolvedValueOnce([{ id: assetId, success: false, error: 'duplicate' }]);

      await sut.run(operationOf('import'), claimToken);

      expect(assetMedia.uploadAsset).toHaveBeenCalledTimes(1);
      expect(assetMedia.uploadAsset.mock.calls[0][5]).toEqual({ origin: 'import', label: 'Telegram' });
      expect(repository.getAlbumFor).toHaveBeenCalledWith(ownerId, 'telegram', 'Family');
      // One album for the chat, and the duplicate already being in it is not an error.
      expect(albums.create).toHaveBeenCalledTimes(1);
      expect(repository.itemDone).toHaveBeenCalledWith(first.id, 'imported');
      expect(repository.itemDone).toHaveBeenCalledWith(second.id, 'matched');
    });

    it('creates no duplicate when the same export is uploaded again', async () => {
      assetMedia.bulkUploadCheck.mockResolvedValue({ results: [{ id: 'sha256', assetId }, { id: 'sha1' }] });
      pending = [[itemOf()]];

      await sut.run(operationOf('import'), claimToken);

      expect(assetMedia.uploadAsset).not.toHaveBeenCalled();
      expect(repository.itemDone).toHaveBeenCalledWith(itemOf().id, 'matched');
    });
  });
});
