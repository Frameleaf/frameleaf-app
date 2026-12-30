import { createHash } from 'node:crypto';
import type { Mock } from 'vitest';
import { StorageCore } from 'src/cores/storage.core.js';
import { AssetMediaStatus } from 'src/dtos/asset-media-response.dto.js';
import {
  AssetVisibility,
  ChecksumAlgorithm,
  LibraryScope,
  MediaOperationKind,
  MediaOperationStatus,
} from 'src/enum.js';
import { MediaOperation } from 'src/repositories/media-operation.repository.js';
import {
  PreservationItem,
  PreservationPackage,
  PreservationRestore,
  PreservationRestoreItem,
} from 'src/repositories/preservation.repository.js';
import {
  PRESERVATION_LEASE_MS,
  PRESERVATION_TICK_MS,
  PreservationWorkerService,
  preservationPerson,
} from 'src/services/preservation-worker.service.js';
import { executionSignal } from 'src/utils/execution-signal.js';
import { libraryAssetFromFile } from 'src/utils/library-scan.js';
import { leaseMargin } from 'src/utils/operation-execution.js';
import {
  PRESERVATION_FORMAT,
  PRESERVATION_SCHEMA_VERSION,
  PreservationAlbumsSchema,
  PreservationEntry,
  PreservationPackageError,
  PreservationPeopleSchema,
  PreservationSidecar,
  preservationJson,
} from 'src/utils/preservation.js';
import { newUuid, newUuidV7 } from 'test/small.factory.js';
import { getMocks } from 'test/utils.js';

type Mocked = Record<string, Mock<(...args: any[]) => any>>;

const sha1 = 'a'.repeat(40);
const sha256 = 'b'.repeat(64);

describe(PreservationWorkerService.name, () => {
  let sut: PreservationWorkerService;
  let repository: Mocked;
  let files: Mocked;
  let operations: Mocked;
  let users: Mocked;
  let assetMedia: Mocked;
  let assets: Mocked;
  let albums: Mocked;
  let stacks: Mocked;
  let tags: Mocked;
  let albumRepository: Mocked;
  const ownerId = newUuid();

  /** Private steps are exercised directly: they are where the invariants live. */
  const worker = () => sut as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const commit = (write: (repository: Mocked) => Promise<unknown>) => write(repository);

  const packageOf = (overrides: Partial<PreservationPackage> = {}): PreservationPackage =>
    ({
      id: newUuidV7(),
      ownerId,
      origin: 'export',
      name: 'Italy 2024',
      status: 'building',
      format: 'directory',
      path: '/media/exports/owner/preservation/package',
      includeLocked: false,
      includeMetadata: true,
      scope: { description: 'Whole library' },
      manifest: null,
      removedAt: null,
      ...overrides,
    }) as unknown as PreservationPackage;

  const sidecarOf = (sourceAssetId: string, overrides: Partial<PreservationSidecar> = {}): PreservationSidecar => ({
    schemaVersion: PRESERVATION_SCHEMA_VERSION,
    libraryScope: LibraryScope.Personal,
    sources: [],
    sourceAssetId,
    originalFileName: 'lake.jpg',
    type: 'IMAGE',
    checksum: { sha1, sha256 },
    dates: {
      fileCreatedAt: '2024-06-01T10:00:00.000Z',
      fileModifiedAt: '2024-06-01T10:00:00.000Z',
      localDateTime: null,
      dateTimeOriginal: '2024-06-01T10:00:00.000Z',
      timeZone: 'Europe/Rome',
    },
    isFavorite: false,
    visibility: 'timeline',
    lock: null,
    location: null,
    description: { text: 'Our first trip', source: 'manual', model: null },
    rating: null,
    camera: null,
    tags: [],
    albums: [],
    faces: [],
    livePhotoVideoId: null,
    stack: null,
    edits: { isEdited: false, recipe: [] },
    documents: [],
    moments: { manual: [], generated: [] },
    provenance: { generatedDescriptions: ['A lake'] },
    ...overrides,
  });

  const restoreItemOf = (overrides: Partial<PreservationRestoreItem> = {}): PreservationRestoreItem => {
    const sourceAssetId = newUuid();
    return {
      id: newUuidV7(),
      restoreId: newUuidV7(),
      sourceAssetId,
      state: 'ready',
      match: 'new',
      assetId: null,
      locked: false,
      entry: {
        sourceAssetId,
        originalFileName: 'lake.jpg',
        type: 'IMAGE',
        locked: false,
        original: { path: `originals/${sourceAssetId}.jpg`, sha1, sha256, bytes: 5 },
        metadata: { path: `metadata/${sourceAssetId}.json`, sha256, bytes: 5 },
      },
      sidecar: sidecarOf(sourceAssetId) as unknown as Record<string, unknown>,
      conflicts: [],
      decisions: null,
      findings: null,
      reasonKey: null,
      error: null,
      attempts: 0,
      creatingAt: null,
      appliedAt: null,
      ...overrides,
    } as unknown as PreservationRestoreItem;
  };

  const contextOf = (overrides: Record<string, unknown> = {}) => ({
    auth: { user: { id: ownerId }, session: { id: newUuid(), hasElevatedPermission: true } },
    ownerId,
    restore: { id: newUuidV7(), ownerId } as unknown as PreservationRestore,
    source: {},
    albums: new Map<string, string>(),
    people: new Map<string, string>(),
    restoreEditRecipes: true,
    conflictDefault: 'keep',
    ...overrides,
  });

  const library = (overrides: Record<string, unknown> = {}) => ({
    dateTimeOriginal: null,
    description: null,
    latitude: null,
    longitude: null,
    rating: null,
    isFavorite: false,
    visibility: 'timeline',
    locked: false,
    editRecipe: [],
    ...overrides,
  });

  beforeEach(() => {
    StorageCore.setMediaLocation('/media');
    repository = {
      beginItemAttempt: vi.fn(),
      finishItem: vi.fn(),
      getExportAsset: vi.fn(),
      getAssetSources: vi.fn().mockResolvedValue([]),
      appendRestoredSources: vi.fn(),
      getRestoreById: vi.fn(),
      restoreBookmark: vi.fn().mockResolvedValue(undefined),
      findByChecksum: vi.fn().mockResolvedValue([]),
      updateRestoreItem: vi.fn(),
      getLibraryState: vi.fn().mockResolvedValue(library()),
      getLock: vi.fn(),
      retainedRestoreItemIds: vi.fn().mockResolvedValue([]),
      publishRestoreAsset: vi.fn(),
      getEditRecipe: vi.fn().mockResolvedValue([]),
      setLockReason: vi.fn(),
      getFaces: vi.fn().mockResolvedValue([]),
      addFace: vi.fn(),
      nameFace: vi.fn(),
      addDocumentEdit: vi.fn().mockResolvedValue(true),
      addManualMoment: vi.fn().mockResolvedValue(true),
      getOwnedAlbum: vi.fn().mockResolvedValue(undefined),
      getRestoredAlbumId: vi.fn().mockResolvedValue(undefined),
      setRestoredAlbumId: vi.fn().mockResolvedValue(undefined),
      albumExists: vi.fn().mockResolvedValue(false),
      findOwnedAlbumsByName: vi.fn().mockResolvedValue([]),
      getOwnedPerson: vi.fn().mockResolvedValue(undefined),
      findPeopleByName: vi.fn().mockResolvedValue([]),
      createPerson: vi.fn(),
      otherClaimedOperation: vi.fn().mockResolvedValue(false),
      withExportClaim: vi
        .fn()
        .mockImplementation((_id: string, _token: string, write: (repository: Mocked) => Promise<unknown>) =>
          commit(write),
        ),
    };
    files = {
      copyOriginal: vi.fn(),
      removeFile: vi.fn(),
      writeDocument: vi.fn().mockResolvedValue({ sha256, bytes: 5 }),
      extractVerified: vi.fn(),
    };
    operations = {
      requeue: vi.fn().mockResolvedValue(true),
      heartbeat: vi.fn().mockResolvedValue(true),
      getOfKind: vi.fn().mockResolvedValue(undefined),
      acknowledgeCancel: vi.fn(),
      fail: vi.fn().mockResolvedValue('retrying'),
    };
    users = { get: vi.fn().mockResolvedValue({ id: ownerId }) };
    assetMedia = {
      uploadAsset: vi.fn(),
      needsOriginal: vi.fn().mockResolvedValue(false),
      restoreFromCopy: vi.fn().mockResolvedValue(undefined),
      repairedPhotoFor: vi.fn().mockResolvedValue(undefined),
    };
    assets = { update: vi.fn(), editAsset: vi.fn() };
    albums = { addAssets: vi.fn() };
    stacks = { create: vi.fn() };
    tags = { upsertValue: vi.fn(), upsertAssetIds: vi.fn() };
    albumRepository = { create: vi.fn() };

    sut = new PreservationWorkerService(
      getMocks().logger as never,
      operations as never,
      repository as never,
      files as never,
      users as never,
      albumRepository as never,
      tags as never,
      assetMedia as never,
      assets as never,
      albums as never,
      stacks as never,
    );
  });

  describe('export', () => {
    const itemOf = (): PreservationItem =>
      ({ id: newUuidV7(), sourceAssetId: newUuid(), state: 'pending', attempts: 0 }) as unknown as PreservationItem;

    it('skips an item that became Locked when the package was asked for without Locked items', async () => {
      const item = itemOf();
      repository.getExportAsset.mockResolvedValue({
        id: item.sourceAssetId,
        ownerId,
        deletedAt: null,
        status: 'active',
        isLocked: true,
      });

      const outcome = await worker().exportItem(packageOf({ includeLocked: false }), item, commit);

      expect(outcome).toBe('skipped');
      expect(files.copyOriginal).not.toHaveBeenCalled();
      expect(repository.finishItem).toHaveBeenCalledWith(item.id, {
        state: 'skipped',
        reasonKey: 'locked_excluded',
        locked: true,
      });
    });

    it('skips an item that is not the owner’s or has left the library', async () => {
      const item = itemOf();
      repository.getExportAsset.mockResolvedValue({ id: item.sourceAssetId, ownerId: newUuid(), status: 'active' });
      expect(await worker().exportItem(packageOf(), item, commit)).toBe('skipped');
      repository.getExportAsset.mockResolvedValue(undefined);
      expect(await worker().exportItem(packageOf(), item, commit)).toBe('skipped');
      expect(files.copyOriginal).not.toHaveBeenCalled();
    });

    it('exports a path-hashed external library original with measured content digests', async () => {
      const item = itemOf();
      const external = libraryAssetFromFile(
        { path: '/external/portrait.png', mtime: new Date() },
        { ownerId, libraryId: newUuid() },
        (value) => createHash('sha1').update(value).digest(),
        false,
      );
      repository.getExportAsset.mockResolvedValue({ ...external, id: item.sourceAssetId, status: 'active' });
      files.copyOriginal.mockResolvedValue({ sha1, sha256, bytes: 5 });

      expect(await worker().exportItem(packageOf({ includeMetadata: false }), item, commit)).toBe('copied');

      expect(files.copyOriginal).toHaveBeenCalledWith(
        external.originalPath,
        expect.any(String),
        expect.any(Function),
        undefined,
      );
      expect(repository.finishItem).toHaveBeenCalledWith(
        item.id,
        expect.objectContaining({
          state: 'copied',
          entry: expect.objectContaining({
            originalFileName: 'portrait.png',
            original: expect.objectContaining({ sha1, sha256, bytes: 5 }),
          }),
        }),
      );
      expect(files.removeFile).not.toHaveBeenCalled();
    });

    it.each([
      [ChecksumAlgorithm.sha1File, sha1],
      [ChecksumAlgorithm.sha256File, sha256],
    ])('exports verified %s content and rejects changed content', async (checksumAlgorithm, expected) => {
      const item = itemOf();
      repository.getExportAsset.mockResolvedValue({
        id: item.sourceAssetId,
        ownerId,
        status: 'active',
        originalFileName: 'lake.jpg',
        originalPath: '/library/lake.jpg',
        checksum: Buffer.from(expected, 'hex'),
        checksumAlgorithm,
      });
      files.copyOriginal.mockResolvedValue({ sha1, sha256, bytes: 5 });
      expect(await worker().exportItem(packageOf({ includeMetadata: false }), item, commit)).toBe('copied');
      expect(files.copyOriginal).toHaveBeenLastCalledWith(
        '/library/lake.jpg',
        expect.any(String),
        expect.any(Function),
        Buffer.from(expected, 'hex'),
      );

      files.copyOriginal.mockResolvedValue({ sha1: 'c'.repeat(40), sha256: 'd'.repeat(64), bytes: 5 });
      expect(await worker().exportItem(packageOf({ includeMetadata: false }), item, commit)).toBe('failed');
      expect(repository.finishItem).toHaveBeenLastCalledWith(
        item.id,
        expect.objectContaining({ reasonKey: 'checksum_mismatch' }),
      );
      expect(files.removeFile).toHaveBeenCalled();
    });

    it.each([
      [ChecksumAlgorithm.sha256File, sha1],
      [undefined, sha256],
    ])('does not infer content algorithm %s from checksum length', async (checksumAlgorithm, expected) => {
      const item = itemOf();
      repository.getExportAsset.mockResolvedValue({
        id: item.sourceAssetId,
        ownerId,
        status: 'active',
        originalFileName: 'lake.jpg',
        originalPath: '/library/lake.jpg',
        checksum: Buffer.from(expected, 'hex'),
        checksumAlgorithm,
      });
      files.copyOriginal.mockResolvedValue({ sha1, sha256, bytes: 5 });

      expect(await worker().exportItem(packageOf({ includeMetadata: false }), item, commit)).toBe('failed');
      expect(repository.finishItem).toHaveBeenLastCalledWith(
        item.id,
        expect.objectContaining({ reasonKey: 'checksum_mismatch' }),
      );
    });

    it('refuses a copy that does not match the library checksum and removes it', async () => {
      const item = itemOf();
      repository.getExportAsset.mockResolvedValue({
        id: item.sourceAssetId,
        ownerId,
        deletedAt: null,
        status: 'active',
        isLocked: false,
        isOffline: false,
        originalFileName: 'lake.jpg',
        originalPath: '/library/lake.jpg',
        checksum: Buffer.from('c'.repeat(64), 'hex'),
        checksumAlgorithm: ChecksumAlgorithm.sha256File,
      });
      files.copyOriginal.mockResolvedValue({ sha1, sha256, bytes: 5 });

      const outcome = await worker().exportItem(packageOf(), item, commit);

      expect(outcome).toBe('failed');
      expect(files.removeFile).toHaveBeenCalledWith(expect.stringContaining(`originals/${item.sourceAssetId}.jpg`));
      expect(repository.finishItem).toHaveBeenCalledWith(
        item.id,
        expect.objectContaining({ reasonKey: 'checksum_mismatch' }),
      );
    });

    describe('publishing', () => {
      const found = packageOf({ includeMetadata: false });
      const publish = async (counts: { states: Record<string, number>; unavailable: number }) => {
        repository.listedItems = vi.fn().mockResolvedValue([]);
        repository.countItems = vi.fn().mockResolvedValue(new Map([[found.id, { locked: 0, bytes: 0, ...counts }]]));
        repository.updatePackage = vi.fn();
        files.writeLines = vi.fn(async (_path: string, lines: AsyncIterable<string[]>) => {
          for await (const _page of lines) {
            // drained
          }
          return { sha256, bytes: 0 };
        });
        files.openPackage = vi.fn().mockResolvedValue({ listEntries: vi.fn().mockResolvedValue([]), close: vi.fn() });
        await worker().publishPackage(found, commit);
        const manifest = JSON.parse(String(vi.mocked(files.writeDocument).mock.calls.at(-1)![1]));
        return { manifest, update: vi.mocked(repository.updatePackage).mock.calls[0][1] };
      };

      it('does not call a package complete when an original was skipped as unavailable (FL-74)', async () => {
        const { manifest, update } = await publish({ states: { copied: 2, skipped: 1 }, unavailable: 1 });

        expect(manifest).toMatchObject({ complete: false, counts: expect.objectContaining({ skipped: 1, failed: 0 }) });
        expect(update).toMatchObject({ status: 'incomplete', manifest: expect.objectContaining({ complete: false }) });
      });

      it('still calls a package complete when the only skips are Locked items it was asked to leave out', async () => {
        const { manifest, update } = await publish({ states: { copied: 2, skipped: 1 }, unavailable: 0 });

        expect(manifest).toMatchObject({ complete: true });
        expect(update).toMatchObject({ status: 'ready' });
      });
    });

    describe('hidden text evidence (FL-74)', () => {
      const region = (left: number, top: number) => ({
        x1: left,
        y1: top,
        x2: left + 0.2,
        y2: top,
        x3: left + 0.2,
        y3: top + 0.1,
        x4: left,
        y4: top + 0.1,
      });
      const noRegion = { x1: null, y1: null, x2: null, y2: null, x3: null, y3: null, x4: null, y4: null };
      const exportAsset = (overrides: Record<string, unknown> = {}) => ({
        id: newUuid(),
        ownerId,
        type: 'IMAGE',
        originalFileName: 'receipt.jpg',
        fileCreatedAt: new Date('2024-06-01T10:00:00.000Z'),
        fileModifiedAt: new Date('2024-06-01T10:00:00.000Z'),
        localDateTime: new Date('2024-06-01T10:00:00.000Z'),
        dateTimeOriginal: null,
        timeZone: null,
        isFavorite: false,
        visibility: AssetVisibility.Timeline,
        livePhotoVideoId: null,
        stackId: null,
        isEdited: true,
        isLocked: false,
        width: 1000,
        height: 1000,
        exifImageWidth: 1000,
        exifImageHeight: 1000,
        latitude: null,
        longitude: null,
        description: null,
        rating: null,
        ...overrides,
      });
      const documents = [
        { key: 'total', action: 'correct', value: '12.50', ...region(0.1, 0.1) },
        { key: 'address', action: 'correct', value: '1 Cropped Street', ...region(0.7, 0.8) },
        { key: 'kind', action: 'confirm', value: null, ...noRegion },
      ];

      beforeEach(() => {
        Object.assign(repository, {
          getLock: vi.fn(),
          getTagValues: vi.fn().mockResolvedValue([]),
          getOwnedAlbumIds: vi.fn().mockResolvedValue([]),
          getNamedFaces: vi.fn().mockResolvedValue([]),
          // Cropped to the top-left quarter: the address was cut out of the picture.
          getEditRecipe: vi
            .fn()
            .mockResolvedValue([{ action: 'crop', parameters: { x: 0, y: 0, width: 500, height: 500 } }]),
          getDocumentEdits: vi.fn().mockResolvedValue(documents),
          getMoments: vi.fn().mockResolvedValue([]),
          getStackPrimary: vi.fn(),
          getEnrichmentMetadata: vi.fn().mockResolvedValue(undefined),
        });
      });

      it('leaves out a document decision whose text was cropped away, and never copies recognized text', async () => {
        const sidecar = (await worker().buildSidecar(ownerId, exportAsset(), { sha1, sha256 })) as PreservationSidecar;

        expect(sidecar.documents.map((document) => document.key)).toEqual(['total', 'kind']);
        const written = JSON.stringify(sidecar);
        expect(written).not.toContain('Cropped Street');
        // Only the owner's own decisions travel: no recognized-text lines, boxes or scores.
        expect(sidecar).not.toHaveProperty('ocr');
        expect(written).not.toMatch(/"(boxScore|textScore|ocr)"/);
      });

      it('exports workspace and credential-free capture attribution', async () => {
        repository.getAssetSources.mockResolvedValue([
          {
            captureId: newUuid(),
            pageUrl: 'https://example.com/art?token=private#fragment',
            title: 'Artwork',
            capturedAt: new Date('2026-01-01'),
          },
        ]);
        const sidecar = (await worker().buildSidecar(ownerId, exportAsset({ libraryScope: 'design' }), {
          sha1,
          sha256,
        })) as PreservationSidecar;
        expect(sidecar.libraryScope).toBe('design');
        expect(sidecar.sources).toEqual([expect.objectContaining({ pageUrl: 'https://example.com/art' })]);
        expect(JSON.stringify(sidecar)).not.toContain('token=');
      });

      it('keeps every located decision out when a crop meets unknown image geometry', async () => {
        const asset = exportAsset({ width: null, height: null, exifImageWidth: null, exifImageHeight: null });

        const sidecar = (await worker().buildSidecar(ownerId, asset, { sha1, sha256 })) as PreservationSidecar;

        expect(sidecar.documents.map((document) => document.key)).toEqual(['kind']);
      });
    });

    it('stops the whole job when the disk is full, after recording the item', async () => {
      const item = itemOf();
      repository.getExportAsset.mockResolvedValue({
        id: item.sourceAssetId,
        ownerId,
        deletedAt: null,
        status: 'active',
        isLocked: false,
        isOffline: false,
        originalFileName: 'lake.jpg',
        originalPath: '/library/lake.jpg',
        checksum: Buffer.from(sha256, 'hex'),
        checksumAlgorithm: ChecksumAlgorithm.sha256File,
      });
      files.copyOriginal.mockRejectedValue(Object.assign(new Error('no space'), { code: 'ENOSPC' }));

      await expect(worker().exportItem(packageOf(), item, commit)).rejects.toThrow('no space');
      expect(repository.finishItem).toHaveBeenCalledWith(
        item.id,
        expect.objectContaining({ reasonKey: 'package_no_space' }),
      );
    });

    describe('execution lifetime', () => {
      const digests = { sha1, sha256, bytes: 5 };

      beforeEach(() => vi.useFakeTimers());
      afterEach(() => vi.useRealTimers());

      const exportJob = (items = [itemOf()]) => {
        items.sort((left, right) => left.id.localeCompare(right.id));
        const found = packageOf({ includeMetadata: false });
        const claimToken = newUuid();
        const operation = {
          id: newUuidV7(),
          ownerId,
          kind: MediaOperationKind.PreservationExport,
          status: MediaOperationStatus.Rendering,
          snapshot: { packageId: found.id },
          result: null,
          claimToken,
        } as unknown as MediaOperation;
        const work = () =>
          items.filter((item) => item.state === 'pending' || (item.state === 'failed' && item.attempts < 2));
        repository.getPackageById = vi.fn().mockResolvedValue(found);
        repository.countExportWork = vi.fn().mockImplementation(() => Promise.resolve(work().length));
        repository.exportWork = vi
          .fn()
          .mockImplementation((_packageId: string, after: string | null) =>
            Promise.resolve(work().filter((item) => !after || item.id > after)),
          );
        repository.beginItemAttempt.mockImplementation((id: string) => {
          items.find((item) => item.id === id)!.attempts++;
          return Promise.resolve();
        });
        repository.finishItem.mockImplementation((id: string, patch: Record<string, unknown>) => {
          Object.assign(
            items.find((item) => item.id === id)!,
            patch,
          );
          return Promise.resolve();
        });
        repository.getExportAsset.mockImplementation((id: string) =>
          Promise.resolve({
            id,
            ownerId,
            type: 'IMAGE',
            deletedAt: null,
            status: 'active',
            isLocked: false,
            isOffline: false,
            originalFileName: 'lake.jpg',
            originalPath: `/library/${id}.jpg`,
            checksum: Buffer.from(sha256, 'hex'),
            checksumAlgorithm: ChecksumAlgorithm.sha256File,
          }),
        );
        repository.listedItems = vi
          .fn()
          .mockImplementation((_packageId: string, after: string | null) =>
            Promise.resolve(
              items
                .filter((item) => item.state === 'copied' && (!after || item.sourceAssetId > after))
                .sort((left, right) => left.sourceAssetId.localeCompare(right.sourceAssetId)),
            ),
          );
        repository.countItems = vi.fn().mockImplementation(() =>
          Promise.resolve(
            new Map([
              [
                found.id,
                {
                  states: { copied: items.filter((item) => item.state === 'copied').length },
                  unavailable: 0,
                },
              ],
            ]),
          ),
        );
        repository.updatePackage = vi.fn();
        repository.listExpiredUploads = vi.fn().mockResolvedValue([]);
        files.copyOriginal.mockResolvedValue(digests);
        files.writeLines = vi.fn(async (_path: string, pages: AsyncIterable<string[]>) => {
          let lines = 0;
          for await (const page of pages) lines += page.length;
          return { sha256, bytes: lines, lines };
        });
        files.openPackage = vi.fn().mockResolvedValue({ listEntries: vi.fn().mockResolvedValue([]), close: vi.fn() });
        operations.setBulkResult = vi.fn().mockResolvedValue(operation);
        operations.getOfKind.mockResolvedValue(operation);
        operations.beginValidation = vi.fn().mockResolvedValue(true);
        operations.complete = vi.fn().mockResolvedValue(true);
        operations.settlePause = vi.fn().mockResolvedValue(true);
        return { job: { operation, claimToken }, found, items };
      };

      const holdCopy = (waitForAbort = false) => {
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let signal!: AbortSignal;
        files.copyOriginal.mockImplementationOnce(async () => {
          signal = executionSignal()!;
          started.resolve();
          if (waitForAbort) {
            await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
          }
          await release.promise;
          if (waitForAbort) throw signal.reason;
          return digests;
        });
        return {
          started: started.promise,
          release: release.resolve,
          get signal() {
            return signal;
          },
        };
      };

      it('renews the claim throughout a copy longer than its lease, then writes the original once', async () => {
        const { job, items } = exportJob();
        const copy = holdCopy();
        const task = sut.run(job);
        await copy.started;
        await vi.advanceTimersByTimeAsync(PRESERVATION_LEASE_MS + PRESERVATION_TICK_MS);

        expect(operations.heartbeat).toHaveBeenCalledWith(job.operation.id, job.claimToken, PRESERVATION_LEASE_MS, {
          requireActiveClaim: true,
        });
        expect(operations.heartbeat.mock.calls.length).toBeGreaterThan(1);
        expect(copy.signal.aborted).toBe(false);
        expect(files.copyOriginal).toHaveBeenCalledTimes(1);
        expect(repository.finishItem).not.toHaveBeenCalled();
        expect(operations.complete).not.toHaveBeenCalled();

        copy.release();
        await task;
        expect(repository.finishItem).toHaveBeenCalledWith(items[0].id, expect.objectContaining({ state: 'copied' }));
        expect(files.copyOriginal).toHaveBeenCalledTimes(1);
        expect(operations.complete).toHaveBeenCalledTimes(1);
        expect(operations.fail).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      });

      it('renews the claim throughout index publication longer than its lease', async () => {
        const { job } = exportJob([]);
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        files.writeLines.mockImplementationOnce(async () => {
          started.resolve();
          await release.promise;
          return { sha256, bytes: 0, lines: 0 };
        });
        const task = sut.run(job);
        await started.promise;
        await vi.advanceTimersByTimeAsync(PRESERVATION_LEASE_MS + PRESERVATION_TICK_MS);
        expect(operations.heartbeat.mock.calls.length).toBeGreaterThan(1);
        expect(repository.updatePackage).not.toHaveBeenCalled();
        expect(operations.complete).not.toHaveBeenCalled();

        release.resolve();
        await task;
        expect(files.writeLines).toHaveBeenCalledTimes(1);
        expect(repository.updatePackage).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ status: 'ready' }),
        );
        expect(operations.complete).toHaveBeenCalledTimes(1);
        expect(operations.fail).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      });

      it('a replaced claim cannot publish a late index or remove package files', async () => {
        const { job } = exportJob([]);
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        operations.heartbeat.mockResolvedValue(false);
        operations.getOfKind.mockResolvedValue({ ...job.operation, claimToken: newUuid() });
        files.writeLines.mockImplementationOnce(async () => {
          started.resolve();
          await release.promise;
          return { sha256, bytes: 0, lines: 0 };
        });
        const task = sut.run(job);
        await started.promise;
        await vi.advanceTimersByTimeAsync(PRESERVATION_TICK_MS);
        release.resolve();
        await task;
        expect(files.writeDocument).not.toHaveBeenCalled();
        expect(files.removeFile).not.toHaveBeenCalled();
        expect(repository.updatePackage).not.toHaveBeenCalled();
        expect(operations.complete).not.toHaveBeenCalled();
        expect(operations.fail).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      });

      it.each(['refused', 'rejected'])(
        'rejects late copy success after renewal was %s and the claim replaced',
        async (renewal) => {
          const { job } = exportJob();
          operations.getOfKind.mockResolvedValue({ ...job.operation, claimToken: newUuid() });
          if (renewal === 'refused') operations.heartbeat.mockResolvedValue(false);
          else operations.heartbeat.mockRejectedValue(new Error('database unavailable'));
          const copy = holdCopy();
          let returned = false;
          const task = sut.run(job).finally(() => {
            returned = true;
          });
          await copy.started;
          await vi.advanceTimersByTimeAsync(PRESERVATION_TICK_MS);
          // one failed renewal proves nothing: the copy goes on until the lease is nearly over
          expect(copy.signal.aborted).toBe(renewal === 'refused');
          await vi.advanceTimersByTimeAsync(PRESERVATION_LEASE_MS - leaseMargin(PRESERVATION_LEASE_MS));
          expect(copy.signal.aborted).toBe(true);
          expect(returned).toBe(false);

          copy.release();
          await task;
          expect(repository.finishItem).not.toHaveBeenCalled();
          expect(files.writeDocument).not.toHaveBeenCalled();
          expect(files.writeLines).not.toHaveBeenCalled();
          expect(repository.updatePackage).not.toHaveBeenCalled();
          expect(operations.complete).not.toHaveBeenCalled();
          expect(operations.fail).not.toHaveBeenCalled();
          expect(operations.requeue).not.toHaveBeenCalled();
          expect(vi.getTimerCount()).toBe(0);
        },
      );

      it.each(['cancel', 'pause'])('settles an owner %s only after the copy has unwound', async (request) => {
        const { job } = exportJob();
        operations.acknowledgeCancel.mockResolvedValue(true);
        operations.heartbeat.mockResolvedValue(false);
        operations.getOfKind.mockResolvedValue({
          ...job.operation,
          ...(request === 'cancel' ? { cancelRequestedAt: new Date() } : { pauseRequestedAt: new Date() }),
        });
        const copy = holdCopy(true);
        const task = sut.run(job);
        await copy.started;
        await vi.advanceTimersByTimeAsync(PRESERVATION_TICK_MS);
        expect(copy.signal.aborted).toBe(true);
        expect(operations.acknowledgeCancel).not.toHaveBeenCalled();
        expect(operations.settlePause).not.toHaveBeenCalled();

        copy.release();
        await task;
        const settled = request === 'cancel' ? operations.acknowledgeCancel : operations.settlePause;
        const other = request === 'cancel' ? operations.settlePause : operations.acknowledgeCancel;
        expect(settled).toHaveBeenCalledTimes(1);
        expect(other).not.toHaveBeenCalled();
        expect(repository.finishItem).not.toHaveBeenCalled();
        expect(repository.updatePackage).not.toHaveBeenCalled();
        expect(operations.complete).not.toHaveBeenCalled();
        expect(operations.fail).not.toHaveBeenCalled();
        expect(operations.requeue).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      });

      it('an uncertain item commit cannot record a second outcome or attempt', async () => {
        const { job } = exportJob();
        repository.finishItem.mockRejectedValueOnce(new Error('commit acknowledgement lost'));
        await sut.run(job);
        expect(repository.beginItemAttempt).toHaveBeenCalledOnce();
        expect(repository.finishItem).toHaveBeenCalledOnce();
        expect(operations.fail).toHaveBeenCalledOnce();
        expect(repository.updatePackage).not.toHaveBeenCalled();
        expect(operations.complete).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      });

      it('pause does not spend the remaining retry of a failed item', async () => {
        const item = { ...itemOf(), state: 'failed', attempts: 1 };
        const { job } = exportJob([item]);
        operations.heartbeat.mockResolvedValue(false);
        operations.getOfKind.mockResolvedValue({ ...job.operation, pauseRequestedAt: new Date() });
        const copy = holdCopy(true);
        const paused = sut.run(job);
        await copy.started;
        await vi.advanceTimersByTimeAsync(PRESERVATION_TICK_MS);
        copy.release();
        await paused;
        expect(item).toMatchObject({ state: 'failed', attempts: 1 });
        expect(repository.beginItemAttempt).not.toHaveBeenCalled();
        expect(operations.settlePause).toHaveBeenCalledOnce();

        operations.heartbeat.mockResolvedValue(true);
        await sut.run({ ...job, claimToken: newUuid() });
        expect(item).toMatchObject({ state: 'copied', attempts: 2 });
        expect(repository.beginItemAttempt).toHaveBeenCalledOnce();
        expect(files.copyOriginal).toHaveBeenCalledTimes(2);
        expect(operations.complete).toHaveBeenCalledOnce();
        expect(operations.fail).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      });

      it('shutdown waits for copy cleanup and returns the claim without taking another item or job', async () => {
        const { job } = exportJob([itemOf(), itemOf()]);
        operations.claimNext = vi.fn().mockResolvedValueOnce(job).mockResolvedValue(undefined);
        const copy = holdCopy(true);
        sut.tick();
        await copy.started;
        let returned = false;
        const shutdown = sut.onShutdown().finally(() => {
          returned = true;
        });
        await vi.advanceTimersByTimeAsync(PRESERVATION_TICK_MS);
        expect(copy.signal.aborted).toBe(true);
        expect(returned).toBe(false);
        expect(operations.requeue).not.toHaveBeenCalled();

        copy.release();
        await shutdown;
        expect(operations.claimNext).toHaveBeenCalledTimes(1);
        expect(files.copyOriginal).toHaveBeenCalledTimes(1);
        expect(repository.finishItem).not.toHaveBeenCalled();
        expect(operations.requeue).toHaveBeenCalledWith(job.operation.id, job.claimToken, {
          delayMs: PRESERVATION_TICK_MS,
          returnAttempt: true,
        });
        expect(operations.fail).not.toHaveBeenCalled();
        expect(operations.complete).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      });

      it('a replacement claim resumes remaining work without recopying a completed original', async () => {
        const { job, items } = exportJob([itemOf(), itemOf()]);
        const replacementToken = newUuid();
        operations.getOfKind.mockResolvedValue({ ...job.operation, claimToken: replacementToken });
        operations.heartbeat.mockResolvedValue(false);
        files.copyOriginal.mockResolvedValueOnce(digests);
        const copy = holdCopy();
        const task = sut.run(job);
        await copy.started;
        await vi.advanceTimersByTimeAsync(PRESERVATION_TICK_MS);
        copy.release();
        await task;
        expect(items.map((item) => item.state)).toEqual(['copied', 'pending']);

        operations.heartbeat.mockResolvedValue(true);
        await sut.run({ ...job, claimToken: replacementToken });
        const copiedFirst = files.copyOriginal.mock.calls.filter(
          ([source]) => source === `/library/${items[0].sourceAssetId}.jpg`,
        );
        expect(copiedFirst).toHaveLength(1);
        expect(items.map((item) => item.state)).toEqual(['copied', 'copied']);
        expect(items.map((item) => item.attempts)).toEqual([1, 1]);
        expect(repository.withExportClaim).toHaveBeenCalledWith(
          job.operation.id,
          replacementToken,
          expect.any(Function),
        );
        expect(operations.complete).toHaveBeenCalledTimes(1);
        expect(operations.fail).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      });
    });
  });

  describe('restore', () => {
    it('matches an original the library already holds and never uploads a second copy', async () => {
      const existing = newUuid();
      repository.findByChecksum.mockResolvedValue([
        { id: existing, deletedAt: null, createdAt: new Date('2020-01-01') },
      ]);
      const item = restoreItemOf();

      const outcome = await worker().restoreItem(contextOf(), item);

      expect(outcome).toBe('matched');
      expect(assetMedia.uploadAsset).not.toHaveBeenCalled();
      expect(files.extractVerified).not.toHaveBeenCalled();
      expect(repository.updateRestoreItem).toHaveBeenCalledWith(item.id, { assetId: existing, match: 'existing' });
    });

    it('puts the archived original back under a photo whose own is lost or damaged (FL-1472)', async () => {
      const existing = newUuid();
      repository.findByChecksum.mockResolvedValue([
        { id: existing, deletedAt: null, createdAt: new Date('2020-01-01') },
      ]);
      assetMedia.needsOriginal.mockResolvedValue(true);
      assetMedia.restoreFromCopy.mockResolvedValue({ id: existing, visible: true, fileUsed: true });
      const item = restoreItemOf();

      const outcome = await worker().restoreItem(contextOf(), item);

      expect(outcome).toBe('matched');
      expect(files.extractVerified).toHaveBeenCalledTimes(1);
      expect(assetMedia.restoreFromCopy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ filename: expect.any(String) }),
        expect.objectContaining({ originalPath: expect.any(String) }),
      );
      expect(assetMedia.uploadAsset).not.toHaveBeenCalled();
      expect(repository.updateRestoreItem).toHaveBeenCalledWith(item.id, { assetId: existing, match: 'existing' });
    });

    it('puts the archived original back in a repaired photo’s place, never as a second photo (FL-1472)', async () => {
      // a repaired photo has the repair's bytes as its checksum: nothing matches the archive's original
      repository.findByChecksum.mockResolvedValue([]);
      const repaired = newUuid();
      assetMedia.needsOriginal.mockResolvedValue(true);
      assetMedia.restoreFromCopy.mockResolvedValue({ id: repaired, visible: true, fileUsed: true });
      const item = restoreItemOf();

      expect(await worker().restoreItem(contextOf(), item)).toBe('matched');
      expect(assetMedia.uploadAsset).not.toHaveBeenCalled();
      expect(repository.updateRestoreItem).toHaveBeenCalledWith(item.id, { assetId: repaired, match: 'existing' });
    });

    it('fails, never matches, an item whose photo could not be put back (FL-1472)', async () => {
      repository.findByChecksum.mockResolvedValue([
        { id: newUuid(), deletedAt: null, createdAt: new Date('2020-01-01') },
      ]);
      assetMedia.needsOriginal.mockResolvedValue(true);
      assetMedia.restoreFromCopy.mockResolvedValue(undefined);
      const item = restoreItemOf();

      expect(await worker().restoreItem(contextOf(), item)).toBe('failed');
      expect(repository.updateRestoreItem).toHaveBeenCalledWith(
        item.id,
        expect.objectContaining({ state: 'failed', reasonKey: 'restore_failed' }),
      );
    });

    it('refuses an original the library holds in the trash rather than adding it again', async () => {
      repository.findByChecksum.mockResolvedValue([{ id: newUuid(), deletedAt: new Date(), createdAt: new Date() }]);
      const item = restoreItemOf();

      expect(await worker().restoreItem(contextOf(), item)).toBe('failed');
      expect(assetMedia.uploadAsset).not.toHaveBeenCalled();
      expect(repository.updateRestoreItem).toHaveBeenCalledWith(
        item.id,
        expect.objectContaining({ state: 'failed', reasonKey: 'asset_in_trash' }),
      );
    });

    it('adds a new original through the upload path, Locked from the start when the package says so', async () => {
      const created = newUuid();
      assetMedia.uploadAsset.mockResolvedValue({ id: created, status: AssetMediaStatus.CREATED });
      const item = restoreItemOf();
      const sidecar = sidecarOf(item.sourceAssetId, { lock: { reason: 'detected', lockedAt: null } });
      item.sidecar = sidecar as unknown as Record<string, unknown>;
      repository.getLibraryState.mockResolvedValue(library({ locked: true }));

      const outcome = await worker().restoreItem(contextOf(), item);

      expect(outcome).toBe('restored');
      // The intent is recorded before the upload, so a retry after a crash knows the asset is its own.
      const calls = repository.updateRestoreItem.mock.calls.map(([, patch]) => patch);
      expect(calls.findIndex((patch) => patch.state === 'creating')).toBeLessThan(
        calls.findIndex((patch) => patch.assetId === created),
      );
      expect(files.extractVerified).toHaveBeenCalledWith(
        expect.anything(),
        `originals/${item.sourceAssetId}.jpg`,
        expect.any(String),
        { sha1, sha256, bytes: 5 },
      );
      expect(assetMedia.uploadAsset).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ visibility: AssetVisibility.Locked, filename: 'lake.jpg' }),
        expect.objectContaining({ checksum: Buffer.from(sha256, 'hex'), legacyChecksum: Buffer.from(sha1, 'hex') }),
        undefined,
        expect.any(Function),
      );
      expect(repository.setLockReason).toHaveBeenCalledWith(created, 'detected');
      // The owner's description is restored; the generated one stays provenance.
      expect(assets.update).toHaveBeenCalledWith(
        expect.anything(),
        created,
        // FL-2092: in the zone the package names, not in UTC
        expect.objectContaining({ description: 'Our first trip', dateTimeOriginal: '2024-06-01T12:00:00.000+02:00' }),
        { timeZone: 'Europe/Rome' },
      );
      expect(repository.updateRestoreItem).toHaveBeenLastCalledWith(
        item.id,
        expect.objectContaining({
          state: 'restored',
          findings: expect.arrayContaining(['generated_description_provenance']),
        }),
      );
    });

    it('recognizes the asset an interrupted attempt added instead of calling it the owner’s', async () => {
      const creatingAt = new Date('2026-09-23T10:00:00.000Z');
      const added = newUuid();
      repository.findByChecksum.mockResolvedValue([
        { id: added, deletedAt: null, createdAt: new Date('2026-09-23T10:00:02.000Z') },
      ]);
      const item = restoreItemOf({ state: 'failed', creatingAt });

      expect(await worker().restoreItem(contextOf(), item)).toBe('restored');
      expect(assetMedia.uploadAsset).not.toHaveBeenCalled();
    });

    it('does not claim to have started adding an original it could not copy out of the package', async () => {
      files.extractVerified.mockRejectedValue(new Error('drive went away'));
      const item = restoreItemOf();

      expect(await worker().restoreItem(contextOf(), item)).toBe('failed');

      expect(repository.updateRestoreItem).not.toHaveBeenCalledWith(
        item.id,
        expect.objectContaining({ creatingAt: expect.any(Date) }),
      );
    });

    it('restores the date in the original’s named time zone, not as its offset', async () => {
      const created = newUuid();
      assetMedia.uploadAsset.mockResolvedValue({ id: created, status: AssetMediaStatus.CREATED });
      const item = restoreItemOf();
      item.sidecar = sidecarOf(item.sourceAssetId, {
        dates: {
          fileCreatedAt: '2025-07-01T23:20:00.000Z',
          fileModifiedAt: '2025-07-01T23:20:00.000Z',
          localDateTime: null,
          dateTimeOriginal: '2025-07-01T23:20:00.000Z',
          timeZone: 'America/Vancouver',
        },
      }) as unknown as Record<string, unknown>;

      expect(await worker().restoreItem(contextOf(), item)).toBe('restored');
      expect(assets.update).toHaveBeenCalledWith(
        expect.anything(),
        created,
        expect.objectContaining({ dateTimeOriginal: '2025-07-01T16:20:00.000-07:00' }),
        { timeZone: 'America/Vancouver' },
      );
    });

    it('restores the date without a zone the package names wrongly', async () => {
      const created = newUuid();
      assetMedia.uploadAsset.mockResolvedValue({ id: created, status: AssetMediaStatus.CREATED });
      const item = restoreItemOf();
      const sidecar = sidecarOf(item.sourceAssetId);
      item.sidecar = { ...sidecar, dates: { ...sidecar.dates, timeZone: 'Not/AZone' } } as unknown as Record<
        string,
        unknown
      >;

      expect(await worker().restoreItem(contextOf(), item)).toBe('restored');
      expect(assets.update).toHaveBeenCalledWith(
        expect.anything(),
        created,
        expect.objectContaining({ dateTimeOriginal: '2024-06-01T10:00:00.000Z' }),
      );
    });

    it('keeps the library’s values where they differ unless the owner chose the package’s', async () => {
      const existing = newUuid();
      repository.findByChecksum.mockResolvedValue([
        { id: existing, deletedAt: null, createdAt: new Date('2020-01-01') },
      ]);
      repository.getLibraryState.mockResolvedValue(
        library({ description: 'Mine now', dateTimeOriginal: '2024-06-01T10:00:00.000Z' }),
      );

      await worker().restoreItem(contextOf(), restoreItemOf());
      expect(assets.update).not.toHaveBeenCalled();

      await worker().restoreItem(contextOf(), restoreItemOf({ decisions: { description: 'replace' } }));
      expect(assets.update).toHaveBeenCalledWith(expect.anything(), existing, { description: 'Our first trip' });
    });

    it('applies a choice made before a failed attempt when the item is retried (FL-74)', async () => {
      const existing = newUuid();
      repository.findByChecksum.mockResolvedValue([
        { id: existing, deletedAt: null, createdAt: new Date('2020-01-01') },
      ]);
      repository.getLibraryState.mockResolvedValue(library({ description: 'Mine now' }));
      // A failed item handed back by the retry: attempts reset, the owner's choice still on the row.
      const retried = restoreItemOf({
        state: 'failed',
        attempts: 0,
        error: 'The server restarted',
        decisions: { description: 'replace' },
      });

      expect(await worker().restoreItem(contextOf({ conflictDefault: 'keep' }), retried)).toBe('matched');

      expect(assets.update).toHaveBeenCalledWith(
        expect.anything(),
        existing,
        expect.objectContaining({ description: 'Our first trip' }),
        { timeZone: 'Europe/Rome' },
      );
      for (const [, patch] of repository.updateRestoreItem.mock.calls) {
        expect(patch).not.toHaveProperty('decisions');
      }
    });

    it.each([true, false])(
      'locks an existing original for retained privacy (entry locked: %s)',
      async (entryLocked) => {
        const existing = newUuid();
        repository.findByChecksum.mockResolvedValue([
          { id: existing, deletedAt: null, createdAt: new Date('2020-01-01') },
        ]);
        const item = restoreItemOf({ locked: true });
        repository.retainedRestoreItemIds.mockResolvedValue([item.id]);
        item.entry = { ...item.entry, locked: entryLocked };
        item.sidecar = sidecarOf(item.sourceAssetId, { description: null, lock: null }) as unknown as Record<
          string,
          unknown
        >;

        expect(await worker().restoreItem(contextOf(), item)).toBe('matched');
        expect(assetMedia.uploadAsset).not.toHaveBeenCalled();
        expect(assets.update).toHaveBeenCalledWith(expect.anything(), existing, { visibility: AssetVisibility.Locked });

        // An existing explicit lock keeps its reason when the source only had a rule.
        assets.update.mockClear();
        repository.getLock.mockResolvedValue({ reason: 'detected', lockedAt: new Date() });
        repository.getLibraryState.mockResolvedValue(library({ locked: true }));
        expect(await worker().restoreItem(contextOf(), item)).toBe('matched');
        expect(assets.update).not.toHaveBeenCalledWith(
          expect.anything(),
          existing,
          expect.objectContaining({ visibility: expect.anything() }),
        );
        expect(repository.setLockReason).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['live', false],
      ['live', true],
      ['duplicate', false],
      ['duplicate', true],
    ] as const)(
      'keeps a %s source rule reversible unless archive privacy was retained (%s)',
      async (match, retained) => {
        const item = restoreItemOf({ locked: true });
        const existing = item.sourceAssetId;
        repository.retainedRestoreItemIds.mockImplementation((_restoreId, _ids, matchedAssetId) =>
          Promise.resolve(matchedAssetId && !retained ? [] : [item.id]),
        );
        if (match === 'live') {
          repository.findByChecksum.mockResolvedValue([
            { id: existing, deletedAt: null, createdAt: new Date('2020-01-01') },
          ]);
        } else {
          assetMedia.uploadAsset.mockResolvedValue({ id: existing, status: AssetMediaStatus.DUPLICATE });
        }

        expect(await worker().restoreItem(contextOf(), item)).toBe('matched');

        expect(repository.retainedRestoreItemIds).toHaveBeenCalledWith(expect.any(String), [item.id], existing);
        const lockCall = [expect.anything(), existing, { visibility: AssetVisibility.Locked }];
        if (retained) expect(assets.update).toHaveBeenCalledWith(...lockCall);
        else expect(assets.update).not.toHaveBeenCalledWith(...lockCall);
        expect(repository.setLockReason).not.toHaveBeenCalled();
      },
    );

    it('rechecks retained privacy before recreating an original from a stale work page', async () => {
      const created = newUuid();
      const item = restoreItemOf();
      repository.retainedRestoreItemIds.mockResolvedValue([item.id]);
      assetMedia.uploadAsset.mockResolvedValue({ id: created, status: AssetMediaStatus.CREATED });

      expect(await worker().restoreItem(contextOf(), item)).toBe('restored');
      expect(assetMedia.uploadAsset).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ visibility: AssetVisibility.Locked }),
        expect.anything(),
        undefined,
        expect.any(Function),
      );
      expect(repository.retainedRestoreItemIds).toHaveBeenCalledWith(expect.any(String), [item.id]);
    });

    it.each(['extraction', 'upload'] as const)('guards publication after privacy changes during %s', async (phase) => {
      const created = newUuid();
      const item = restoreItemOf();
      files.extractVerified.mockImplementation(() => {
        if (phase === 'extraction') repository.retainedRestoreItemIds.mockResolvedValue([item.id]);
        return Promise.resolve();
      });
      const create = vi.fn().mockResolvedValue({ id: created });
      repository.publishRestoreAsset.mockImplementation((_restoreId, _itemId, _ownerId, _locked, publish) =>
        publish({}, true),
      );
      assetMedia.uploadAsset.mockImplementation(async (_auth, _dto, _file, _sidecar, publish) => {
        repository.retainedRestoreItemIds.mockResolvedValue([item.id]);
        await publish(create);
        return { id: created, status: AssetMediaStatus.CREATED };
      });

      expect(await worker().restoreItem(contextOf(), item)).toBe('restored');
      expect(assetMedia.uploadAsset).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          visibility: phase === 'extraction' ? AssetVisibility.Locked : AssetVisibility.Timeline,
        }),
        expect.anything(),
        undefined,
        expect.any(Function),
      );
      expect(repository.publishRestoreAsset).toHaveBeenCalledWith(
        expect.any(String),
        item.id,
        ownerId,
        phase === 'extraction',
        create,
      );
      expect(create).toHaveBeenCalledWith({}, true);
      expect(assets.update).toHaveBeenCalledWith(expect.anything(), created, { visibility: AssetVisibility.Locked });
    });

    it('locks a matched original the package says is Locked, and never unlocks one', async () => {
      const existing = newUuid();
      repository.findByChecksum.mockResolvedValue([
        { id: existing, deletedAt: null, createdAt: new Date('2020-01-01') },
      ]);
      const item = restoreItemOf();
      item.sidecar = sidecarOf(item.sourceAssetId, {
        description: null,
        lock: { reason: 'marked', lockedAt: null },
      }) as unknown as Record<string, unknown>;

      await worker().restoreItem(contextOf(), item);
      expect(assets.update).toHaveBeenCalledWith(expect.anything(), existing, { visibility: AssetVisibility.Locked });

      assets.update.mockClear();
      repository.getLibraryState.mockResolvedValue(library({ locked: true }));
      const unlockedInPackage = restoreItemOf();
      const withoutDescription = sidecarOf(unlockedInPackage.sourceAssetId, { description: null });
      unlockedInPackage.sidecar = withoutDescription as unknown as Record<string, unknown>;
      await worker().restoreItem(contextOf(), unlockedInPackage);
      expect(assets.update).not.toHaveBeenCalledWith(
        expect.anything(),
        existing,
        expect.objectContaining({ visibility: expect.anything() }),
      );
    });
  });

  describe('Pro workspace metadata', () => {
    it('uploads a Design original in its workspace before publication', async () => {
      const created = newUuid();
      const item = restoreItemOf();
      item.sidecar = { ...item.sidecar, schemaVersion: 2, libraryScope: 'design', sources: [] };
      assetMedia.uploadAsset.mockResolvedValue({ id: created, status: AssetMediaStatus.CREATED });
      await worker().restoreItem(contextOf(), item);
      expect(assetMedia.uploadAsset).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ libraryScope: 'design' }),
        expect.anything(),
        undefined,
        expect.any(Function),
      );
    });

    it('appends source records through the owner-checked repository on restore', async () => {
      const item = restoreItemOf();
      const assetId = newUuid();
      const source = {
        captureId: newUuid(),
        pageUrl: 'https://example.com/art',
        title: 'Artwork',
        capturedAt: '2026-01-01T00:00:00.000Z',
      };
      await worker().applyMetadata(contextOf(), item, assetId, false, {
        ...sidecarOf(item.sourceAssetId),
        sources: [source],
      });
      expect(repository.appendRestoredSources).toHaveBeenCalledWith(ownerId, assetId, [source]);
    });

    it('keeps an existing workspace by default and restores it only when replacement was chosen', async () => {
      const item = restoreItemOf();
      const sidecar = { ...sidecarOf(item.sourceAssetId), schemaVersion: 2, libraryScope: 'design', sources: [] };
      repository.getLibraryState.mockResolvedValue(library({ libraryScope: 'personal' }));
      const patches = () => assets.update.mock.calls.map((call) => call[2]);
      await worker().applyMetadata(contextOf(), item, newUuid(), false, sidecar);
      expect(patches()).not.toContainEqual(expect.objectContaining({ libraryScope: 'design' }));
      await worker().applyMetadata(contextOf({ conflictDefault: 'replace' }), item, newUuid(), false, sidecar);
      expect(patches()).toContainEqual(expect.objectContaining({ libraryScope: 'design' }));
    });
  });

  describe('bookmark restoration checkpoints', () => {
    it('checks the replay cursor once and stops at a bounded cancellation checkpoint', async () => {
      const bookmarks = Array.from({ length: 51 }, () => ({
        id: newUuid(),
        url: 'https://example.com/art',
        title: 'Art',
        note: null,
        rating: null,
        libraryScope: LibraryScope.Design,
        isArchived: false,
        isLocked: false,
        previewAssetId: null,
        albumIds: [],
        tags: [],
        source: null,
        createdAt: '2026-01-01T00:00:00.000Z',
      }));
      repository.getRestoreById.mockResolvedValue({ ownerId, summary: null });
      const checkpoint = vi.fn().mockResolvedValue(false);
      const context = contextOf();
      const identity = newUuid();
      await expect(worker().restoreBookmarks(context, identity, bookmarks, checkpoint)).resolves.toBe(false);
      expect(repository.restoreBookmark).toHaveBeenCalledTimes(50);
      expect(repository.getRestoreById).toHaveBeenCalledTimes(1);
      repository.restoreBookmark.mockClear();
      checkpoint.mockResolvedValue(true);
      repository.getRestoreById.mockResolvedValue({
        ownerId,
        summary: { bookmarkAfter: bookmarks.toSorted((a, b) => a.id.localeCompare(b.id))[49].id },
      });
      await expect(worker().restoreBookmarks(context, identity, bookmarks, checkpoint)).resolves.toBe(true);
      expect(repository.restoreBookmark).toHaveBeenCalledTimes(1);
    });
  });

  describe('a person profile (FL-1643)', () => {
    const row = {
      personGroupId: newUuid(),
      name: 'Nana',
      birthDate: new Date('1931-01-01T00:00:00.000Z'),
      isHidden: false,
      isFavorite: true,
      color: null,
      deathDate: new Date('2019-03-01T00:00:00.000Z'),
      notes: 'Loved the lake house.',
      birthDatePrecision: 'year',
      deathDatePrecision: 'month',
    };
    const profile = {
      deathDate: '2019-03-01',
      notes: 'Loved the lake house.',
      birthDatePrecision: 'year',
      deathDatePrecision: 'month',
    };
    const written = { name: 'Nana', birthDate: '1931-01-01', isHidden: false, isFavorite: true, color: null };
    /** people.json as a restoration reads it back. */
    const exported = () =>
      PreservationPeopleSchema.parse(JSON.parse(preservationJson([preservationPerson(row)]).toString()));

    it('goes into people.json with the person, and a person without one is written as before', () => {
      expect(preservationPerson(row)).toEqual({ id: row.personGroupId, ...written, profile });
      expect(
        preservationPerson({
          ...row,
          deathDate: null,
          notes: null,
          birthDatePrecision: null,
          deathDatePrecision: null,
        }),
      ).toEqual({ id: row.personGroupId, ...written });
    });

    it('comes back with a person the restoration makes again', async () => {
      repository.getOwnedPerson
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined)
        .mockResolvedValue({ personGroupId: 'made', name: 'Nana' });

      const mapped = (await worker().ensurePeople(ownerId, newUuidV7(), exported())) as Map<string, string>;

      expect(mapped.get(row.personGroupId)).toEqual(expect.any(String));
      expect(repository.createPerson).toHaveBeenCalledExactlyOnceWith(ownerId, mapped.get(row.personGroupId), {
        ...written,
        profile,
      });
    });

    it('leaves a person the library already has as they are', async () => {
      repository.getOwnedPerson.mockResolvedValue({ personGroupId: row.personGroupId, name: 'Nana' });

      const mapped = (await worker().ensurePeople(ownerId, newUuidV7(), exported())) as Map<string, string>;

      expect(mapped.get(row.personGroupId)).toBe(row.personGroupId);
      expect(repository.createPerson).not.toHaveBeenCalled();
    });
  });

  describe('restore relationships', () => {
    it('creates nested albums and collections under the mapped parent, in parent-first order', async () => {
      const root = newUuid();
      const middle = newUuid();
      const leaf = newUuid();
      const source = (id: string, parentId: string | null, kind: 'album' | 'collection') => ({
        id,
        parentId,
        kind,
        name: id,
        description: '',
        icon: null,
        order: null,
      });
      const mapped = (await worker().ensureAlbums(ownerId, newUuidV7(), [
        source(leaf, middle, 'collection'),
        source(middle, root, 'album'),
        source(root, null, 'collection'),
      ])) as Map<string, string>;
      expect(albumRepository.create.mock.calls.map(([album]) => [album.id, album.parentId])).toEqual([
        [mapped.get(root), null],
        [mapped.get(middle), mapped.get(root)],
        [mapped.get(leaf), mapped.get(middle)],
      ]);
    });

    it('does not flatten a child when its parent could not be restored', async () => {
      const root = newUuid();
      const child = newUuid();
      repository.albumExists.mockResolvedValueOnce(true).mockResolvedValue(false);
      const mapped = (await worker().ensureAlbums(ownerId, newUuidV7(), [
        { id: root, parentId: null, kind: 'collection', name: 'Root', description: '', icon: null, order: null },
        { id: child, parentId: root, kind: 'album', name: 'Child', description: '', icon: null, order: null },
      ])) as Map<string, string>;
      expect(mapped.size).toBe(0);
      expect(albumRepository.create).not.toHaveBeenCalled();
    });

    it('refuses an overdeep package before creating any albums', async () => {
      const albums = Array.from({ length: 33 }, (_, index) => ({
        id: String(index),
        parentId: index === 0 ? null : String(index - 1),
        kind: 'album',
        name: String(index),
        description: '',
        icon: null,
        order: null,
      }));
      await expect(worker().ensureAlbums(ownerId, newUuidV7(), albums)).rejects.toThrow('32 levels');
      expect(repository.getOwnedAlbum).not.toHaveBeenCalled();
      expect(albumRepository.create).not.toHaveBeenCalled();
    });

    it('finds an album from an earlier restore of the same package instead of creating another', async () => {
      const albumId = newUuid();
      repository.getOwnedAlbum.mockImplementation((_owner: string, id: string) =>
        Promise.resolve(id === albumId ? undefined : { id, kind: 'album', parentId: null }),
      );

      const mapped = (await worker().ensureAlbums(ownerId, newUuidV7(), [
        { id: albumId, name: 'Italy', description: '', kind: 'album', parentId: null, icon: null, order: null },
      ])) as Map<string, string>;

      expect(mapped.get(albumId)).toBeDefined();
      expect(mapped.get(albumId)).not.toBe(albumId);
      expect(albumRepository.create).not.toHaveBeenCalled();
    });

    it('goes to the album an earlier restore recorded, such as the one it was merged into (FL-1840)', async () => {
      const albumId = newUuid();
      const identity = newUuidV7();
      const merged = newUuid();
      repository.getRestoredAlbumId.mockResolvedValue(merged);
      repository.getOwnedAlbum.mockImplementation((_owner: string, id: string) =>
        Promise.resolve(id === merged ? { id, kind: 'album', parentId: null } : undefined),
      );

      const mapped = (await worker().ensureAlbums(ownerId, identity, [
        { id: albumId, name: 'Italy', description: '', kind: 'album', parentId: null, icon: null, order: null },
      ])) as Map<string, string>;

      expect(repository.getRestoredAlbumId).toHaveBeenCalledWith(ownerId, identity, albumId);
      expect(mapped.get(albumId)).toBe(merged);
      expect(albumRepository.create).not.toHaveBeenCalled();
      expect(repository.setRestoredAlbumId).toHaveBeenCalledWith(ownerId, identity, albumId, merged);
    });

    it('creates a missing album once, with an id derived from the package', async () => {
      const albumId = newUuid();
      const identity = newUuidV7();
      const created = new Set<string>();
      albumRepository.create.mockImplementation((album: { id: string }) => {
        created.add(album.id);
        return Promise.resolve(album);
      });
      repository.getOwnedAlbum.mockImplementation((_owner: string, id: string) =>
        Promise.resolve(created.has(id) ? { id, kind: 'album', parentId: null } : undefined),
      );
      const first = (await worker().ensureAlbums(ownerId, identity, [
        { id: albumId, name: 'Italy', description: '', kind: 'album', parentId: null, icon: null, order: null },
      ])) as Map<string, string>;
      const second = (await worker().ensureAlbums(ownerId, identity, [
        { id: albumId, name: 'Italy', description: '', kind: 'album', parentId: null, icon: null, order: null },
      ])) as Map<string, string>;

      expect(first.get(albumId)).toBe(second.get(albumId));
      expect(albumRepository.create).toHaveBeenCalledTimes(1);
      expect(albumRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ id: first.get(albumId), albumName: 'Italy' }),
        [],
        [{ userId: ownerId, role: 'owner' }],
        ownerId,
      );
    });

    it('never writes to an album id somebody else holds', async () => {
      repository.albumExists.mockResolvedValue(true);
      const albumId = newUuid();
      const mapped = (await worker().ensureAlbums(ownerId, newUuidV7(), [
        { id: albumId, name: 'Italy', description: '', kind: 'album', parentId: null, icon: null, order: null },
      ])) as Map<string, string>;
      expect(mapped.has(albumId)).toBe(false);
      expect(albumRepository.create).not.toHaveBeenCalled();
    });
  });

  describe('run', () => {
    it('waits its turn when another job holds the same package', async () => {
      repository.otherClaimedOperation.mockResolvedValue(true);
      const operation = {
        id: newUuidV7(),
        ownerId,
        kind: MediaOperationKind.PreservationVerify,
        status: MediaOperationStatus.Preparing,
        snapshot: { packageId: newUuidV7() },
        result: null,
      } as unknown as MediaOperation;

      await sut.run({ operation, claimToken: newUuid() });

      expect(operations.requeue).toHaveBeenCalled();
      expect(operations.fail).not.toHaveBeenCalled();
    });

    it('reports a package that is gone through the one automatic retry', async () => {
      repository.getPackageById = vi.fn().mockResolvedValue(undefined);
      const operation = {
        id: newUuidV7(),
        ownerId,
        kind: MediaOperationKind.PreservationExport,
        status: MediaOperationStatus.Preparing,
        snapshot: { packageId: newUuidV7() },
        result: null,
      } as unknown as MediaOperation;

      await sut.run({ operation, claimToken: newUuid() });

      expect(operations.fail).toHaveBeenCalledWith(operation.id, expect.any(String), {
        error: 'The package is gone',
        errorCode: 'package_unavailable',
      });
    });
  });

  /**
   * Reading packages back (FL-74 acceptance: tampered manifests, partial packages, wrong owners).
   * The package lives in memory; everything the worker believes comes from its own checks.
   */
  describe('reading a package', () => {
    const hash = (bytes: Buffer) => ({
      sha1: createHash('sha1').update(bytes).digest('hex'),
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length,
    });

    const memorySource = (entries: Map<string, Buffer>) => ({
      format: 'directory' as const,
      listEntries: vi.fn(() => Promise.resolve(entries.keys().toArray())),
      has: vi.fn((name: string) => Promise.resolve(entries.has(name))),
      readDocument: vi.fn((name: string, maxBytes: number) => {
        const bytes = entries.get(name);
        if (!bytes) {
          return Promise.reject(new PreservationPackageError('package_entry_missing', `${name} is not in the package`));
        }
        if (bytes.length > maxBytes) {
          return Promise.reject(new PreservationPackageError('package_too_large', `${name} is too large`));
        }
        return Promise.resolve(bytes);
      }),
      stream: vi.fn((name: string) => {
        const bytes = entries.get(name);
        return bytes
          ? Promise.resolve(hash(bytes))
          : Promise.reject(new PreservationPackageError('package_entry_missing', `${name} is not in the package`));
      }),
      close: vi.fn(),
    });

    /** A well-formed package of `count` originals with their sidecars, index and manifest. */
    const buildPackage = (count: number) => {
      const entries = new Map<string, Buffer>();
      const index: PreservationEntry[] = [];
      for (let i = 0; i < count; i++) {
        const sourceAssetId = newUuid();
        const original = Buffer.from(`original ${i}`);
        const digests = hash(original);
        const sidecar = preservationJson(
          sidecarOf(sourceAssetId, { checksum: { sha1: digests.sha1, sha256: digests.sha256 } }),
        );
        const entry: PreservationEntry = {
          sourceAssetId,
          originalFileName: 'lake.jpg',
          type: 'IMAGE',
          locked: false,
          original: { path: `originals/${sourceAssetId}.jpg`, ...digests },
          metadata: { path: `metadata/${sourceAssetId}.json`, sha256: hash(sidecar).sha256, bytes: sidecar.length },
        };
        entries.set(entry.original.path, original);
        entries.set(entry.metadata!.path, sidecar);
        index.push(entry);
      }
      const indexBytes = Buffer.from(index.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
      entries.set('assets.jsonl', indexBytes);
      const manifest = {
        format: PRESERVATION_FORMAT,
        schemaVersion: PRESERVATION_SCHEMA_VERSION,
        packageId: newUuid(),
        name: 'Italy 2024',
        createdAt: '2026-09-23T10:00:00.000Z',
        producer: { product: 'frameleaf', version: '3.0.0' },
        scope: { description: 'Whole library', includeLocked: false, includeMetadata: true },
        counts: { selected: count, exported: count, failed: 0, skipped: 0, locked: 0, bytes: 1 },
        complete: true,
        files: { 'assets.jsonl': { sha256: hash(indexBytes).sha256, bytes: indexBytes.length } },
        support: {},
      };
      entries.set('manifest.json', preservationJson(manifest));
      return { entries, index, manifest };
    };

    it('requires album workspace metadata to agree with the package version', async () => {
      const album = {
        id: newUuid(),
        name: 'Design',
        description: '',
        kind: 'album',
        parentId: null,
        icon: null,
        order: null,
      };
      const read = (schemaVersion: number, scope?: string) => {
        const bytes = preservationJson([{ ...album, ...(scope ? { libraryScope: scope } : {}) }]);
        const source = memorySource(new Map([['albums.json', bytes]]));
        const manifest = {
          ...buildPackage(0).manifest,
          schemaVersion,
          files: { 'albums.json': { sha256: hash(bytes).sha256, bytes: bytes.length } },
        };
        return worker().readCollection(source, manifest, 'albums.json', PreservationAlbumsSchema);
      };
      await expect(read(1)).resolves.toHaveLength(1);
      await expect(read(2, 'design')).resolves.toHaveLength(1);
      await expect(read(3, 'design')).resolves.toHaveLength(1);
      await expect(read(2)).rejects.toThrow('version');
      await expect(read(3)).rejects.toThrow('version');
      await expect(read(1, 'design')).rejects.toThrow('version');
    });

    it('refuses a newer preservation package schema version with a clear error code and message (FL-2014)', async () => {
      const future = {
        ...buildPackage(0).manifest,
        schemaVersion: PRESERVATION_SCHEMA_VERSION + 1,
      };
      const source = memorySource(new Map([['manifest.json', preservationJson(future)]]));

      await expect(worker().readManifest(source)).rejects.toMatchObject({
        code: 'package_version_unsupported',
        message: expect.stringContaining(`version ${PRESERVATION_SCHEMA_VERSION + 1}`),
      });
    });

    it('validates digested bookmark organization and lock declarations before restoration', async () => {
      const bookmark = {
        id: newUuid(),
        url: 'https://example.com/art',
        title: 'Reference',
        note: null,
        rating: null,
        libraryScope: LibraryScope.Design,
        isArchived: false,
        isLocked: false,
        previewAssetId: null,
        albumIds: [],
        tags: [],
        source: null,
        createdAt: '2026-01-01T00:00:00.000Z',
      };
      const read = (overrides: Record<string, unknown> = {}, count = 1) => {
        const bytes = preservationJson([{ ...bookmark, ...overrides }]);
        const base = buildPackage(0).manifest;
        const manifest = {
          ...base,
          counts: { ...base.counts, bookmarks: count },
          files: { ...base.files, 'bookmarks.json': { sha256: hash(bytes).sha256, bytes: bytes.length } },
        };
        return worker().readBookmarks(memorySource(new Map([['bookmarks.json', bytes]])), manifest, [], []);
      };
      await expect(read()).resolves.toHaveLength(1);
      await expect(read({ albumIds: [newUuid()] })).rejects.toThrow('album');
      await expect(read({ tags: ['Unknown'] })).rejects.toThrow('tag');
      await expect(read({ isLocked: true })).rejects.toThrow('Locked');
      await expect(read({}, 2)).rejects.toThrow('count');
    });

    const operationOf = (kind: MediaOperationKind, snapshot: Record<string, unknown>, owner = ownerId) =>
      ({
        id: newUuidV7(),
        ownerId: owner,
        kind,
        status: MediaOperationStatus.Preparing,
        snapshot,
        result: null,
      }) as unknown as MediaOperation;

    let source: ReturnType<typeof memorySource>;

    const useSource = (entries: Map<string, Buffer>) => {
      source = memorySource(entries);
      files.openPackage = vi.fn().mockResolvedValue(source);
    };

    beforeEach(() => {
      files.readLines = vi.fn(
        async (
          from: ReturnType<typeof memorySource>,
          name: string,
          _max: number,
          onLine: (line: string) => Promise<void>,
        ) => {
          const bytes = await from.readDocument(name, Number.MAX_SAFE_INTEGER);
          for (const line of bytes.toString('utf8').split('\n')) {
            await onLine(line);
          }
          return { sha256: hash(bytes).sha256, bytes: bytes.length };
        },
      );
      operations.setBulkResult = vi.fn().mockResolvedValue({
        status: MediaOperationStatus.Rendering,
        cancelRequestedAt: null,
        pauseRequestedAt: null,
      });
      operations.beginValidation = vi.fn().mockResolvedValue(true);
      operations.complete = vi.fn();
      operations.reportProgress = vi.fn();
      Object.assign(repository, {
        getPackageById: vi.fn(),
        updatePackage: vi.fn(),
        resetVerification: vi.fn(),
        upsertListedItems: vi.fn(),
        itemIdsBySource: vi.fn().mockResolvedValue(new Map()),
        countVerified: vi.fn().mockResolvedValue({}),
        verificationWork: vi.fn().mockResolvedValue([]),
        setVerifyState: vi.fn(),
        getRestoreById: vi.fn(),
        updateRestore: vi.fn(),
        addRestoreItems: vi.fn(),
        countRestoreItems: vi.fn().mockResolvedValue({ total: 0, pending: 0 }),
        reviewWork: vi.fn().mockResolvedValue([]),
      });
    });

    describe('verify', () => {
      it.each(['cancelled', 'claim-lost', 'resumed'])(
        'rechecks authority after a failed pause before reading a package: %s',
        async (state) => {
          const built = buildPackage(0);
          useSource(built.entries);
          const found = packageOf({ origin: 'upload' });
          repository.getPackageById.mockResolvedValue(found);
          operations.setBulkResult.mockResolvedValueOnce({
            status: MediaOperationStatus.Rendering,
            cancelRequestedAt: null,
            pauseRequestedAt: new Date(),
          });
          operations.settlePause = vi.fn().mockResolvedValue(false);
          operations.heartbeat.mockResolvedValue(state === 'resumed');
          operations.acknowledgeCancel.mockResolvedValue(state === 'cancelled');
          const operation = operationOf(MediaOperationKind.PreservationVerify, { packageId: found.id });
          const claimToken = newUuid();

          await sut.run({ operation, claimToken });

          expect(operations.heartbeat).toHaveBeenCalledWith(operation.id, claimToken, PRESERVATION_LEASE_MS, {
            requireActiveClaim: true,
          });
          if (state === 'resumed') {
            expect(source.readDocument).toHaveBeenCalled();
            expect(operations.complete).toHaveBeenCalled();
          } else {
            expect(source.readDocument).not.toHaveBeenCalled();
            expect(operations.acknowledgeCancel).toHaveBeenCalledWith(operation.id, claimToken, { released: false });
            expect(operations.complete).not.toHaveBeenCalled();
          }
          expect(source.close).toHaveBeenCalledOnce();
        },
      );

      it('stops before reading a package when entering the rendering state is refused', async () => {
        const built = buildPackage(0);
        useSource(built.entries);
        const found = packageOf({ origin: 'upload' });
        repository.getPackageById.mockResolvedValue(found);
        operations.setBulkResult.mockResolvedValueOnce({
          status: MediaOperationStatus.Preparing,
          cancelRequestedAt: null,
          pauseRequestedAt: null,
        });
        operations.reportProgress.mockResolvedValue(false);
        const operation = operationOf(MediaOperationKind.PreservationVerify, { packageId: found.id });
        const claimToken = newUuid();

        await sut.run({ operation, claimToken });

        expect(source.readDocument).not.toHaveBeenCalled();
        expect(operations.acknowledgeCancel).toHaveBeenCalledWith(operation.id, claimToken, { released: false });
        expect(operations.complete).not.toHaveBeenCalled();
        expect(source.close).toHaveBeenCalledOnce();
      });

      it('renews the claim while one verify step runs longer than its lease', async () => {
        vi.useFakeTimers();
        try {
          const built = buildPackage(1);
          useSource(built.entries);
          const found = packageOf({ origin: 'upload' });
          repository.getPackageById.mockResolvedValue(found);
          const started = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          const read = source.readDocument.getMockImplementation()!;
          source.readDocument.mockImplementationOnce(async (name: string, maxBytes: number) => {
            started.resolve();
            await release.promise;
            return read(name, maxBytes);
          });
          const operation = operationOf(MediaOperationKind.PreservationVerify, { packageId: found.id });
          const claimToken = newUuid();

          const task = sut.run({ operation, claimToken });
          await started.promise;
          await vi.advanceTimersByTimeAsync(PRESERVATION_LEASE_MS + PRESERVATION_TICK_MS);
          expect(operations.heartbeat).toHaveBeenCalledWith(operation.id, claimToken, PRESERVATION_LEASE_MS);
          expect(operations.heartbeat.mock.calls.length).toBeGreaterThan(1);

          release.resolve();
          await task;
          expect(operations.complete).toHaveBeenCalled();
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          vi.useRealTimers();
        }
      });

      it('calls a package whose manifest was rewritten after this server wrote it unreadable', async () => {
        const built = buildPackage(1);
        useSource(built.entries);
        // What this server recorded when it published the package: a different index digest.
        const found = packageOf({
          status: 'ready',
          manifest: { files: { 'assets.jsonl': { sha256: 'c'.repeat(64), bytes: 1 } } } as never,
        });
        repository.getPackageById.mockResolvedValue(found);

        const operation = operationOf(MediaOperationKind.PreservationVerify, { packageId: found.id });
        await sut.run({ operation, claimToken: newUuid() });

        expect(repository.updatePackage).toHaveBeenCalledWith(
          found.id,
          expect.objectContaining({
            verification: expect.objectContaining({ status: 'unreadable', reasonKey: 'package_manifest_changed' }),
          }),
        );
        expect(repository.setVerifyState).not.toHaveBeenCalled();
        expect(operations.complete).toHaveBeenCalled();
        expect(operations.fail).not.toHaveBeenCalled();
      });

      it('calls a package that no longer opens unreadable, whatever an earlier check said', async () => {
        const found = packageOf({ status: 'ready', format: 'zip' });
        repository.getPackageById.mockResolvedValue(found);
        files.openPackage = vi.fn().mockRejectedValue(new PreservationPackageError('package_zip_invalid', 'cut off'));

        const operation = operationOf(MediaOperationKind.PreservationVerify, { packageId: found.id });
        await sut.run({ operation, claimToken: newUuid() });

        expect(repository.updatePackage).toHaveBeenCalledWith(
          found.id,
          expect.objectContaining({
            verification: expect.objectContaining({ status: 'unreadable', reasonKey: 'package_zip_invalid' }),
          }),
        );
        expect(operations.fail).not.toHaveBeenCalled();
      });

      it('refuses an index that does not list what the manifest counts', async () => {
        const built = buildPackage(2);
        const manifest = { ...built.manifest, counts: { ...built.manifest.counts, selected: 3, exported: 3 } };
        built.entries.set('manifest.json', preservationJson(manifest));
        useSource(built.entries);
        const found = packageOf({ origin: 'upload', format: 'zip', status: 'building' });
        repository.getPackageById.mockResolvedValue(found);

        await sut.run({
          operation: operationOf(MediaOperationKind.PreservationVerify, { packageId: found.id }),
          claimToken: newUuid(),
        });

        expect(repository.updatePackage).toHaveBeenCalledWith(
          found.id,
          expect.objectContaining({
            status: 'unreadable',
            verification: expect.objectContaining({ status: 'unreadable', reasonKey: 'package_counts_changed' }),
          }),
        );
      });

      it('refuses an index changed after the manifest digested it', async () => {
        const built = buildPackage(1);
        built.entries.set('assets.jsonl', Buffer.concat([built.entries.get('assets.jsonl')!, Buffer.from('\n')]));
        useSource(built.entries);
        const found = packageOf({ origin: 'upload', format: 'zip' });
        repository.getPackageById.mockResolvedValue(found);

        await sut.run({
          operation: operationOf(MediaOperationKind.PreservationVerify, { packageId: found.id }),
          claimToken: newUuid(),
        });

        expect(repository.updatePackage).toHaveBeenCalledWith(
          found.id,
          expect.objectContaining({
            verification: expect.objectContaining({ status: 'unreadable', reasonKey: 'package_index_changed' }),
          }),
        );
      });

      it('reports changed saved-link metadata even when a package has no originals', async () => {
        const built = buildPackage(0);
        const bytes = preservationJson([]);
        built.entries.set('bookmarks.json', Buffer.from('changed'));
        built.entries.set(
          'manifest.json',
          preservationJson({
            ...built.manifest,
            schemaVersion: 2,
            counts: { ...built.manifest.counts, bookmarks: 0 },
            files: { ...built.manifest.files, 'bookmarks.json': { sha256: hash(bytes).sha256, bytes: bytes.length } },
          }),
        );
        useSource(built.entries);
        const found = packageOf({ origin: 'upload' });
        repository.getPackageById.mockResolvedValue(found);
        await sut.run({
          operation: operationOf(MediaOperationKind.PreservationVerify, { packageId: found.id }),
          claimToken: newUuid(),
        });
        expect(repository.updatePackage).toHaveBeenCalledWith(
          found.id,
          expect.objectContaining({
            verification: expect.objectContaining({ status: 'problems', documentsChanged: ['bookmarks.json'] }),
          }),
        );
      });

      it('reports the missing and changed files of a partial package, item by item', async () => {
        const built = buildPackage(3);
        const [kept, lost, altered] = built.index;
        built.entries.delete(lost.original.path);
        built.entries.set(altered.original.path, Buffer.from('not the original'));
        built.entries.set('stray.txt', Buffer.from('left behind'));
        useSource(built.entries);
        const found = packageOf({ origin: 'upload', format: 'zip' });
        repository.getPackageById.mockResolvedValue(found);
        const rows = built.index.map((entry) => ({
          id: newUuidV7(),
          packageId: found.id,
          sourceAssetId: entry.sourceAssetId,
          state: 'listed',
          entry,
          verifyState: null,
        }));
        repository.verificationWork.mockResolvedValueOnce(rows).mockResolvedValue([]);
        repository.countVerified
          .mockResolvedValueOnce({ unchecked: 3 })
          .mockResolvedValue({ ok: 1, missing: 1, changed: 1 });

        await sut.run({
          operation: operationOf(MediaOperationKind.PreservationVerify, { packageId: found.id }),
          claimToken: newUuid(),
        });

        expect(repository.upsertListedItems).toHaveBeenCalledWith(
          found.id,
          expect.arrayContaining([expect.objectContaining({ sourceAssetId: kept.sourceAssetId })]),
        );
        expect(repository.setVerifyState).toHaveBeenCalledWith(rows[0].id, 'ok', null);
        expect(repository.setVerifyState).toHaveBeenCalledWith(rows[1].id, 'missing', 'package_entry_missing');
        expect(repository.setVerifyState).toHaveBeenCalledWith(rows[2].id, 'changed', 'package_entry_changed');
        expect(repository.updatePackage).toHaveBeenCalledWith(
          found.id,
          expect.objectContaining({
            status: 'ready',
            verification: expect.objectContaining({ status: 'problems', missing: 1, changed: 1, unexpected: 1 }),
          }),
        );
      });

      it('never reads a package for a job of another account', async () => {
        const found = packageOf({ ownerId: newUuid() });
        repository.getPackageById.mockResolvedValue(found);
        files.openPackage = vi.fn();

        const operation = operationOf(MediaOperationKind.PreservationVerify, { packageId: found.id });
        await sut.run({ operation, claimToken: newUuid() });

        expect(files.openPackage).not.toHaveBeenCalled();
        expect(operations.fail).toHaveBeenCalledWith(operation.id, expect.any(String), {
          error: 'The package is gone',
          errorCode: 'package_unavailable',
        });
      });
    });

    describe('review', () => {
      const restoreFor = (found: PreservationPackage, overrides: Partial<PreservationRestore> = {}) =>
        ({
          id: newUuidV7(),
          ownerId,
          packageId: found.id,
          name: 'Italy 2024',
          status: 'reviewing',
          packageIdentity: null,
          options: { restoreEditRecipes: true, conflictDefault: 'keep' },
          summary: null,
          ...overrides,
        }) as unknown as PreservationRestore;

      it('marks a changed original and a sidecar that names other bytes as failed, and matches the rest', async () => {
        const built = buildPackage(3);
        const [good, altered, lying] = built.index;
        built.entries.set(altered.original.path, Buffer.from('not the original'));
        // A sidecar rewritten to name other bytes, with its digest in the index updated to match.
        const forged = preservationJson(sidecarOf(lying.sourceAssetId));
        built.entries.set(lying.metadata!.path, forged);
        lying.metadata = { path: lying.metadata!.path, sha256: hash(forged).sha256, bytes: forged.length };
        useSource(built.entries);

        const found = packageOf({ origin: 'upload', format: 'zip', status: 'ready' });
        const restore = restoreFor(found);
        repository.getRestoreById.mockResolvedValue(restore);
        repository.getPackageById.mockResolvedValue(found);
        const items = built.index.map((entry) =>
          restoreItemOf({
            restoreId: restore.id,
            sourceAssetId: entry.sourceAssetId,
            state: 'pending',
            entry,
          } as never),
        );
        repository.reviewWork.mockResolvedValueOnce(items).mockResolvedValue([]);
        repository.countRestoreItems.mockResolvedValue({ total: 3, pending: 3 });

        await sut.run({
          operation: operationOf(MediaOperationKind.PreservationReview, { packageId: found.id, restoreId: restore.id }),
          claimToken: newUuid(),
        });

        expect(repository.updateRestoreItem).toHaveBeenCalledWith(
          items[0].id,
          expect.objectContaining({ state: 'ready', match: 'new' }),
        );
        expect(repository.updateRestoreItem).toHaveBeenCalledWith(items[1].id, {
          state: 'failed',
          reasonKey: 'original_changed',
        });
        expect(repository.updateRestoreItem).toHaveBeenCalledWith(items[2].id, {
          state: 'failed',
          reasonKey: 'metadata_invalid',
        });
        expect(repository.findByChecksum).toHaveBeenCalledTimes(1);
        expect(repository.findByChecksum).toHaveBeenCalledWith(ownerId, good.original.sha256, good.original.sha1);
        expect(repository.updateRestore).toHaveBeenCalledWith(restore.id, { status: 'ready' });
        expect(assetMedia.uploadAsset).not.toHaveBeenCalled();
      });

      it('matches an original to the photo Library care repaired, with its conflicts (FL-1472)', async () => {
        const built = buildPackage(1);
        useSource(built.entries);
        const found = packageOf({ origin: 'upload', format: 'zip', status: 'ready' });
        const restore = restoreFor(found);
        repository.getRestoreById.mockResolvedValue(restore);
        repository.getPackageById.mockResolvedValue(found);
        const [entry] = built.index;
        const items = [
          restoreItemOf({
            restoreId: restore.id,
            sourceAssetId: entry.sourceAssetId,
            state: 'pending',
            entry,
          } as never),
        ];
        repository.reviewWork.mockResolvedValueOnce(items).mockResolvedValue([]);
        repository.countRestoreItems.mockResolvedValue({ total: 1, pending: 1 });
        // the repair gave the photo bytes of its own: no checksum matches the archive's original
        repository.findByChecksum.mockResolvedValue([]);
        const repaired = newUuid();
        assetMedia.repairedPhotoFor.mockResolvedValue({ id: repaired });
        // the repaired photo's own details differ from the archive's: a conflict for the owner to decide
        repository.getLibraryState.mockResolvedValue(library({ description: 'Mine now' }));

        await sut.run({
          operation: operationOf(MediaOperationKind.PreservationReview, { packageId: found.id, restoreId: restore.id }),
          claimToken: newUuid(),
        });

        expect(assetMedia.repairedPhotoFor).toHaveBeenCalledWith(ownerId, [
          Buffer.from(entry.original.sha256, 'hex'),
          Buffer.from(entry.original.sha1, 'hex'),
        ]);
        expect(repository.getLibraryState).toHaveBeenCalledWith(repaired);
        expect(repository.updateRestoreItem).toHaveBeenCalledWith(
          items[0].id,
          expect.objectContaining({
            state: 'ready',
            match: 'existing',
            assetId: repaired,
            conflicts: expect.arrayContaining([expect.anything()]),
          }),
        );
      });

      it('calls a restoration of a package that does not open unreadable', async () => {
        const found = packageOf({ origin: 'upload', format: 'zip', status: 'ready' });
        const restore = restoreFor(found);
        repository.getRestoreById.mockResolvedValue(restore);
        repository.getPackageById.mockResolvedValue(found);
        files.openPackage = vi.fn().mockRejectedValue(new PreservationPackageError('package_zip_invalid', 'cut off'));

        await sut.run({
          operation: operationOf(MediaOperationKind.PreservationReview, { packageId: found.id, restoreId: restore.id }),
          claimToken: newUuid(),
        });

        expect(repository.updateRestore).toHaveBeenCalledWith(
          restore.id,
          expect.objectContaining({
            status: 'unreadable',
            summary: expect.objectContaining({ reasonKey: 'package_zip_invalid' }),
          }),
        );
        expect(operations.fail).not.toHaveBeenCalled();
      });

      it('calls a restoration of a tampered manifest unreadable and writes nothing to the library', async () => {
        const built = buildPackage(1);
        const manifest = { ...built.manifest, complete: false };
        built.entries.set('manifest.json', preservationJson(manifest));
        useSource(built.entries);
        const found = packageOf({ origin: 'upload', format: 'zip', status: 'ready' });
        const restore = restoreFor(found);
        repository.getRestoreById.mockResolvedValue(restore);
        repository.getPackageById.mockResolvedValue(found);

        await sut.run({
          operation: operationOf(MediaOperationKind.PreservationReview, { packageId: found.id, restoreId: restore.id }),
          claimToken: newUuid(),
        });

        expect(repository.updateRestore).toHaveBeenCalledWith(
          restore.id,
          expect.objectContaining({
            status: 'unreadable',
            summary: expect.objectContaining({ reasonKey: 'package_manifest_invalid' }),
          }),
        );
        expect(repository.addRestoreItems).not.toHaveBeenCalled();
        expect(assetMedia.uploadAsset).not.toHaveBeenCalled();
      });

      it('records the document digests it reviewed on the restoration (FL-74)', async () => {
        const built = buildPackage(1);
        useSource(built.entries);
        const found = packageOf({ origin: 'server-folder', format: 'directory', status: 'ready' });
        const restore = restoreFor(found);
        repository.getRestoreById.mockResolvedValue(restore);
        repository.getPackageById.mockResolvedValue(found);

        await sut.run({
          operation: operationOf(MediaOperationKind.PreservationReview, { packageId: found.id, restoreId: restore.id }),
          claimToken: newUuid(),
        });

        expect(repository.updateRestore).toHaveBeenCalledWith(
          restore.id,
          expect.objectContaining({
            packageIdentity: built.manifest.packageId,
            summary: expect.objectContaining({ reviewedDocuments: built.manifest.files }),
          }),
        );
      });

      describe('applying a reviewed restoration (FL-74)', () => {
        const reviewed = (found: PreservationPackage, files: unknown, identity: string) =>
          restoreFor(found, {
            status: 'ready',
            packageIdentity: identity,
            summary: { albums: 0, people: 0, reviewedDocuments: files } as never,
          });

        const apply = async (restore: PreservationRestore, found: PreservationPackage) => {
          repository.getRestoreById.mockResolvedValue(restore);
          repository.getPackageById.mockResolvedValue(found);
          const operation = operationOf(MediaOperationKind.PreservationRestore, {
            packageId: found.id,
            restoreId: restore.id,
          });
          await sut.run({ operation, claimToken: newUuid() });
          return operation;
        };

        beforeEach(() => {
          Object.assign(repository, {
            countRestoreWork: vi.fn().mockResolvedValue(0),
            restoreWork: vi.fn().mockResolvedValue([]),
          });
        });

        it('refuses a package whose index was rewritten in place after the review', async () => {
          const built = buildPackage(2);
          const found = packageOf({ origin: 'server-folder', format: 'directory', status: 'ready' });
          const restore = reviewed(found, built.manifest.files, built.manifest.packageId);
          // Rewritten between review and apply: one item dropped and the manifest re-digested to match.
          const rewritten = Buffer.from(`${JSON.stringify(built.index[0])}\n`);
          built.entries.set('assets.jsonl', rewritten);
          built.entries.set(
            'manifest.json',
            preservationJson({
              ...built.manifest,
              files: { 'assets.jsonl': { sha256: hash(rewritten).sha256, bytes: rewritten.length } },
            }),
          );
          useSource(built.entries);

          const operation = await apply(restore, found);

          expect(repository.updateRestore).toHaveBeenLastCalledWith(restore.id, {
            status: 'unreadable',
            summary: expect.objectContaining({ reasonKey: 'package_changed_since_review' }),
          });
          expect(repository.restoreWork).not.toHaveBeenCalled();
          expect(albumRepository.create).not.toHaveBeenCalled();
          expect(assetMedia.uploadAsset).not.toHaveBeenCalled();
          expect(operations.fail).not.toHaveBeenCalled();
          expect(operations.complete).toHaveBeenCalledWith(operation.id, expect.any(String), { resultAssetId: null });
        });

        it('refuses album or people lists added after the review', async () => {
          const built = buildPackage(1);
          const found = packageOf({ origin: 'server-folder', format: 'directory', status: 'ready' });
          const restore = reviewed(found, built.manifest.files, built.manifest.packageId);
          const albums = preservationJson([]);
          built.entries.set('albums.json', albums);
          built.entries.set(
            'manifest.json',
            preservationJson({
              ...built.manifest,
              files: { ...built.manifest.files, 'albums.json': { sha256: hash(albums).sha256, bytes: albums.length } },
            }),
          );
          useSource(built.entries);

          await apply(restore, found);

          expect(repository.updateRestore).toHaveBeenLastCalledWith(restore.id, {
            status: 'unreadable',
            summary: expect.objectContaining({ reasonKey: 'package_changed_since_review' }),
          });
          expect(repository.restoreWork).not.toHaveBeenCalled();
        });

        it('carries on a restoration reviewed before digests were recorded', async () => {
          const built = buildPackage(1);
          useSource(built.entries);
          const found = packageOf({ origin: 'server-folder', format: 'directory', status: 'ready' });
          const restore = restoreFor(found, {
            status: 'restoring',
            packageIdentity: built.manifest.packageId,
            summary: { albums: 0, people: 0 } as never,
          });

          await apply(restore, found);

          expect(repository.updateRestore).not.toHaveBeenCalledWith(
            restore.id,
            expect.objectContaining({ status: 'unreadable' }),
          );
          expect(repository.restoreWork).toHaveBeenCalled();
        });

        it('compares a legacy restoration with the digests stored on the package', async () => {
          const built = buildPackage(1);
          useSource(built.entries);
          const found = packageOf({
            origin: 'server-folder',
            format: 'directory',
            status: 'ready',
            manifest: { files: { 'assets.jsonl': { sha256: 'c'.repeat(64), bytes: 1 } } } as never,
          });
          const restore = restoreFor(found, {
            status: 'restoring',
            packageIdentity: built.manifest.packageId,
            summary: { albums: 0, people: 0 } as never,
          });

          await apply(restore, found);

          expect(repository.updateRestore).toHaveBeenLastCalledWith(restore.id, {
            status: 'unreadable',
            summary: expect.objectContaining({ reasonKey: 'package_changed_since_review' }),
          });
          expect(repository.restoreWork).not.toHaveBeenCalled();
        });

        it('applies a legacy restoration whose package still matches its stored digests', async () => {
          const built = buildPackage(1);
          useSource(built.entries);
          const found = packageOf({
            origin: 'server-folder',
            format: 'directory',
            status: 'ready',
            manifest: { files: built.manifest.files } as never,
          });

          await apply(reviewed(found, undefined, built.manifest.packageId), found);

          expect(repository.restoreWork).toHaveBeenCalled();
        });

        it('applies a package that is byte-for-byte what was reviewed', async () => {
          const built = buildPackage(1);
          useSource(built.entries);
          const found = packageOf({ origin: 'server-folder', format: 'directory', status: 'ready' });
          const restore = reviewed(found, built.manifest.files, built.manifest.packageId);

          await apply(restore, found);

          expect(repository.updateRestore).not.toHaveBeenCalledWith(
            restore.id,
            expect.objectContaining({ status: 'unreadable' }),
          );
          expect(repository.restoreWork).toHaveBeenCalled();
        });
      });

      it('never reviews or restores another account’s restoration', async () => {
        const found = packageOf();
        const restore = restoreFor(found, { ownerId: newUuid() });
        repository.getRestoreById.mockResolvedValue(restore);
        repository.getPackageById.mockResolvedValue(found);
        files.openPackage = vi.fn();

        for (const kind of [MediaOperationKind.PreservationReview, MediaOperationKind.PreservationRestore]) {
          const operation = operationOf(kind, { packageId: found.id, restoreId: restore.id });
          await sut.run({ operation, claimToken: newUuid() });
          expect(operations.fail).toHaveBeenCalledWith(operation.id, expect.any(String), {
            error: 'The restoration is gone',
            errorCode: 'restore_unavailable',
          });
        }
        expect(files.openPackage).not.toHaveBeenCalled();
      });
    });
  });

  it('uses a stable error type for package problems', () => {
    expect(new PreservationPackageError('package_index_invalid', 'x').code).toBe('package_index_invalid');
  });
});
