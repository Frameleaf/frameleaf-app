import { StorageCore } from 'src/cores/storage.core.js';
import { MediaOperationStatus } from 'src/enum.js';
import { TakeoutImport, TakeoutOperation } from 'src/repositories/takeout.repository.js';
import { TakeoutService } from 'src/services/takeout.service.js';
import { TAKEOUT_DEFAULT_OPTIONS, TakeoutPhase } from 'src/utils/takeout.js';
import { authStub } from 'test/fixtures/auth.stub.js';

/** FL-1045: the `format` and `lockPrivate` choices on the request side of an import. */

const importId = '0195e2a0-0000-7000-8000-000000000001';

const rowOf = (phase: TakeoutPhase, options: Record<string, unknown> = {}): TakeoutImport => ({
  id: importId,
  ownerId: authStub.user1.user.id,
  name: 'Flickr import',
  phase,
  options: { ...TAKEOUT_DEFAULT_OPTIONS, ...options },
  runOperationId: null,
  connectionId: null,
  createdAt: new Date('2026-12-10T10:00:00.000Z'),
  updatedAt: new Date('2026-12-10T10:00:00.000Z'),
});

const scanned: TakeoutOperation = {
  id: '0195e2a0-0000-7000-8000-0000000000aa',
  status: MediaOperationStatus.Completed,
  snapshot: { importId, action: 'scan' },
  processedUnits: 3,
  totalUnits: 3,
  error: null,
  errorCode: null,
};

const counts = {
  ready: 3,
  review: 0,
  importing: 0,
  imported: 0,
  matched: 0,
  skipped: 0,
  failed: 0,
  files: 6,
  items: 3,
  suggestedPairs: 0,
  unresolvedPairs: 0,
  hiddenLocked: 0,
  rejected: 0,
};

describe(`${TakeoutService.name} (Flickr export, FL-1045)`, () => {
  let sut: TakeoutService;
  let row: TakeoutImport;
  let repository: Record<string, any>;
  const tx = {};

  beforeEach(() => {
    StorageCore.setMediaLocation('/data');
    row = rowOf('review', { format: 'flickr' });
    repository = {
      get: vi.fn(() => Promise.resolve(row)),
      create: vi.fn(() => Promise.resolve(row)),
      withImport: vi.fn((_owner: string, _id: string, fn: (...args: unknown[]) => unknown) =>
        fn(tx, row, scanned, { quotaSizeInBytes: null, quotaUsageInBytes: 0 }),
      ),
      latestOperations: vi.fn(() => Promise.resolve([{ importId, operation: scanned }])),
      sources: vi.fn().mockResolvedValue([]),
      setPhase: vi.fn(),
      setOptions: vi.fn(),
      releaseReview: vi.fn(),
      includeTrashed: vi.fn(),
      lockPrivate: vi.fn(),
      counts: vi.fn().mockResolvedValue({ ...counts }),
      albums: vi.fn().mockResolvedValue([{ folder: 'Photos from 2019', count: 2 }]),
      itemAlbums: vi.fn().mockResolvedValue([
        { folder: '2019', count: 2 },
        { folder: 'Locked Folder', count: 1 },
        { folder: 'Trips / Summer', count: 1 },
      ]),
      report: vi.fn().mockResolvedValue({ missingMetadata: 1 }),
      matchSummary: vi.fn().mockResolvedValue({ newAssets: 3, matchedOriginals: 0, inTrash: 0 }),
      insertOperation: vi.fn((_tx: unknown, values: Record<string, unknown>) =>
        Promise.resolve({ id: '0195e2a0-0000-7000-8000-0000000000bb', ...values }),
      ),
    };
    const logger = { setContext: vi.fn(), log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    sut = new TakeoutService(
      logger as never,
      repository as never,
      { prepare: vi.fn().mockResolvedValue('/data/takeout/user/import') } as never,
      {} as never,
      {} as never,
      { getEnv: () => ({ storage: { importRoots: [] } }) } as never,
      {} as never,
    );
  });

  describe('create', () => {
    it('keeps the format with the import, where the scan reads it', async () => {
      await sut.create(authStub.user1, { name: 'Flickr import', format: 'flickr' });

      expect(repository.create).toHaveBeenCalledWith(
        authStub.user1.user.id,
        'Flickr import',
        { ...TAKEOUT_DEFAULT_OPTIONS, format: 'flickr' },
        undefined,
      );
    });

    it.each([undefined, 'google' as const])(
      'creates a Google Photos import exactly as before when the format is %s',
      async (format) => {
        await sut.create(authStub.user1, { name: 'Import', ...(format && { format }) });

        expect(repository.create).toHaveBeenCalledWith(
          authStub.user1.user.id,
          'Import',
          { ...TAKEOUT_DEFAULT_OPTIONS },
          undefined,
        );
      },
    );
  });

  describe('startImport', () => {
    it('keeps the format the import was created with when the choices are saved', async () => {
      await sut.startImport(authStub.user1, importId, { ...TAKEOUT_DEFAULT_OPTIONS, albums: false });

      expect(repository.setOptions).toHaveBeenCalledWith(tx, importId, {
        ...TAKEOUT_DEFAULT_OPTIONS,
        albums: false,
        format: 'flickr',
      });
      expect(repository.lockPrivate).not.toHaveBeenCalled();
      expect(repository.setPhase).toHaveBeenCalledWith(tx, importId, 'importing');
    });

    it('marks private photos for Locked before the job is queued, when the owner asks', async () => {
      await sut.startImport(authStub.user1, importId, { ...TAKEOUT_DEFAULT_OPTIONS, lockPrivate: true });

      expect(repository.setOptions).toHaveBeenCalledWith(tx, importId, {
        ...TAKEOUT_DEFAULT_OPTIONS,
        format: 'flickr',
        lockPrivate: true,
      });
      // A Flickr photo without readable details goes into Locked as well: nothing shows it was public.
      expect(repository.lockPrivate).toHaveBeenCalledWith(tx, importId, true);
      expect(repository.lockPrivate.mock.invocationCallOrder[0]).toBeLessThan(
        repository.insertOperation.mock.invocationCallOrder[0],
      );
    });

    it('never takes a format from the choices: a Google Photos import stays one', async () => {
      row = rowOf('review');

      await sut.startImport(authStub.user1, importId, { ...TAKEOUT_DEFAULT_OPTIONS, format: 'flickr' } as never);

      expect(repository.setOptions).toHaveBeenCalledWith(tx, importId, { ...TAKEOUT_DEFAULT_OPTIONS });
    });
  });

  describe('get', () => {
    it('lists the albums the export names, by title, and reports what had no details', async () => {
      const response = await sut.get(authStub.user1, importId);

      expect(repository.itemAlbums).toHaveBeenCalledWith(importId, false);
      expect(repository.albums).not.toHaveBeenCalled();
      // Titles are albums as they are: no year folders, no Locked Folder, no path to shorten.
      expect(response.albums).toEqual([
        { folder: '2019', name: '2019', count: 2, selected: true, year: false },
        { folder: 'Locked Folder', name: 'Locked Folder', count: 1, selected: true, year: false },
        { folder: 'Trips / Summer', name: 'Trips / Summer', count: 1, selected: true, year: false },
      ]);
      expect(response.options).toEqual({ ...TAKEOUT_DEFAULT_OPTIONS, format: 'flickr' });
      expect(response.report).toEqual({ missingMetadata: 1 });
    });

    it('shows the albums the owner chose and the Locked choice', async () => {
      row = rowOf('review', { format: 'flickr', lockPrivate: true, selectedAlbums: ['2019'] });

      const response = await sut.get(authStub.user1, importId);

      expect(response.albums.map(({ folder, selected }) => [folder, selected])).toEqual([
        ['2019', true],
        ['Locked Folder', false],
        ['Trips / Summer', false],
      ]);
      expect(response.options.lockPrivate).toBe(true);
    });

    it('answers for a Google Photos import exactly as before: folders, no format, no report', async () => {
      row = rowOf('review');

      const response = await sut.get(authStub.user1, importId);

      expect(repository.albums).toHaveBeenCalledWith(importId, false);
      expect(repository.itemAlbums).not.toHaveBeenCalled();
      expect(repository.report).not.toHaveBeenCalled();
      expect(response.albums).toEqual([
        { folder: 'Photos from 2019', name: 'Photos from 2019', count: 2, selected: false, year: true },
      ]);
      expect(response.options).toEqual({ ...TAKEOUT_DEFAULT_OPTIONS });
      expect(response).not.toHaveProperty('report');
    });
  });
});
