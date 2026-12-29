import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { join, resolve } from 'node:path';
import { AssetType, AssetVisibility, FrameleafEnvironment, JobName, JobStatus, SystemMetadataKey } from 'src/enum.js';
import {
  AssetContentCredentialRow,
  ContentCredentialRepository,
} from 'src/repositories/content-credential.repository.js';
import { AssetService } from 'src/services/asset.service.js';
import { MetadataService } from 'src/services/metadata.service.js';
import { CONTENT_CREDENTIALS_READ_VERSION, readContentCredentials } from 'src/utils/content-credentials.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { getForAsset } from 'test/mappers.js';
import { mockEnvData } from 'test/repositories/config.repository.mock.js';
import { newTestService } from 'test/utils.js';

const FIXTURES_DIR = resolve(import.meta.dirname, '../../test/fixtures/c2pa');
const fixture = (name: string) => join(FIXTURES_DIR, name);

const makeRow = (overrides: Partial<AssetContentCredentialRow> = {}): AssetContentCredentialRow => ({
  assetId: 'asset-1',
  activeManifest: {
    label: 'urn:c2pa:test-1',
    title: 'summit.jpg',
    format: 'image/jpeg',
    claimGenerator: 'Example Enhance 3.1',
    signer: 'Example Photo Studio',
    signedAt: '2026-11-03T20:40:00.000Z',
    validationState: 'valid',
    validationErrors: [],
    aiDescription: 'Made larger and sharper with AI',
    actions: [
      {
        action: 'c2pa.edited',
        digitalSourceType: 'https://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia',
        softwareAgent: 'Example Enhance 3.1',
        when: '2026-11-03T20:40:00.000Z',
        description: 'Made larger and sharper with AI',
      },
    ],
    ingredients: [
      {
        title: 'valid-camera.jpg',
        format: 'image/jpeg',
        relationship: 'parentOf',
        signer: 'Test Camera Corp',
        signedAt: '2026-08-14T09:14:00.000Z',
        claimGenerator: 'Test Camera 1.0',
        isAiGenerated: false,
        isAiEdited: false,
        actions: [],
        ingredients: [],
      },
    ],
    history: [
      { kind: 'capture', label: 'Test Camera 1.0', when: '2026-08-14T09:14:00.000Z', detail: null },
      {
        kind: 'ai',
        label: 'Made larger and sharper with AI',
        when: '2026-11-03T20:40:00.000Z',
        detail: 'Example Enhance 3.1',
      },
    ],
  },
  signer: 'Example Photo Studio',
  signedAt: new Date('2026-11-03T20:40:00.000Z'),
  claimGenerator: 'Example Enhance 3.1',
  isAiGenerated: false,
  isAiEdited: true,
  validationOk: true,
  validationErrors: null,
  readVersion: CONTENT_CREDENTIALS_READ_VERSION,
  ...overrides,
});

describe('Content credentials service integration (FL-804)', () => {
  describe('AssetService', () => {
    const setup = () => {
      const { sut, mocks } = newTestService(AssetService);
      const contentCredentialRepo = {
        getByAssetId: vi.fn<ContentCredentialRepository['getByAssetId']>(),
        upsert: vi.fn<ContentCredentialRepository['upsert']>().mockResolvedValue(true),
        deleteByAssetId: vi.fn<ContentCredentialRepository['deleteByAssetId']>().mockResolvedValue(true),
        getBackfillSlice: vi.fn<ContentCredentialRepository['getBackfillSlice']>(),
        keepForRetry: vi.fn<ContentCredentialRepository['keepForRetry']>(),
        keepPassedOver: vi.fn<ContentCredentialRepository['keepPassedOver']>(),
        stopRetry: vi.fn<ContentCredentialRepository['stopRetry']>(),
        hasRetries: vi.fn<ContentCredentialRepository['hasRetries']>().mockResolvedValue(false),
      };
      Object.assign(sut, { contentCredentialRepository: contentCredentialRepo });
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));
      mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set(['asset-1']));
      mocks.partnerOrigin.getOriginLabels.mockResolvedValue(new Map());
      mocks.asset.getSharedFavoriteIds.mockResolvedValue(new Set());
      return { sut, mocks, contentCredentialRepo };
    };

    it('includes contentCredentials summary in GET /assets/{id} when present', async () => {
      const { sut, mocks, contentCredentialRepo } = setup();
      const asset = getForAsset(AssetFactory.create({ id: 'asset-1', ownerId: authStub.admin.user.id }));
      mocks.asset.getById.mockResolvedValue(asset);
      contentCredentialRepo.getByAssetId.mockResolvedValue(makeRow());

      const response = await sut.get(authStub.admin, 'asset-1');

      expect(response).toMatchObject({
        id: 'asset-1',
        contentCredentials: {
          signer: 'Example Photo Studio',
          signedAt: '2026-11-03T20:40:00.000Z',
          claimGenerator: 'Example Enhance 3.1',
          isAiGenerated: false,
          isAiEdited: true,
          isValid: true,
          hasIngredients: true,
        },
      });
    });

    it('omits contentCredentials on shared links that hide metadata', async () => {
      const { sut, mocks, contentCredentialRepo } = setup();
      const asset = getForAsset(AssetFactory.create({ id: 'asset-1', ownerId: authStub.admin.user.id }));
      mocks.asset.getById.mockResolvedValue(asset);
      contentCredentialRepo.getByAssetId.mockResolvedValue(makeRow());

      const sharedLinkNoMeta = {
        ...authStub.adminSharedLink,
        sharedLink: { ...authStub.adminSharedLink.sharedLink, showExif: false },
      };

      const response = await sut.get(sharedLinkNoMeta, 'asset-1');

      expect('contentCredentials' in response).toBe(false);
      expect(contentCredentialRepo.getByAssetId).not.toHaveBeenCalled();
    });

    it('returns detailed manifest and ingredient tree from getContentCredentials', async () => {
      const { sut, mocks, contentCredentialRepo } = setup();
      const asset = getForAsset(AssetFactory.create({ id: 'asset-1', ownerId: authStub.admin.user.id }));
      mocks.asset.getById.mockResolvedValue(asset);
      contentCredentialRepo.getByAssetId.mockResolvedValue(makeRow());

      const detail = await sut.getContentCredentials(authStub.admin, 'asset-1');

      expect(detail).toMatchObject({
        signer: 'Example Photo Studio',
        claimGenerator: 'Example Enhance 3.1',
        isAiGenerated: false,
        isAiEdited: true,
        isValid: true,
        validationState: 'valid',
        validationErrors: [],
        aiDescription: 'Made larger and sharper with AI',
        hasIngredients: true,
        originalPreservesCredentials: true,
      });
      expect(detail.ingredients).toHaveLength(1);
      expect(detail.history).toHaveLength(2);
      expect(detail.activeManifest).not.toBeNull();
    });

    it('allows shared links with showExif: true to read content credentials and blocks showExif: false', async () => {
      const { sut, mocks, contentCredentialRepo } = setup();
      const asset = getForAsset(AssetFactory.create({ id: 'asset-1', ownerId: authStub.admin.user.id }));
      mocks.asset.getById.mockResolvedValue(asset);
      contentCredentialRepo.getByAssetId.mockResolvedValue(makeRow());

      const sharedAllowed = {
        ...authStub.adminSharedLink,
        sharedLink: { ...authStub.adminSharedLink.sharedLink, showExif: true },
      };
      await expect(sut.getContentCredentials(sharedAllowed, 'asset-1')).resolves.toMatchObject({
        signer: 'Example Photo Studio',
        isValid: true,
      });

      const sharedHidden = {
        ...authStub.adminSharedLink,
        sharedLink: { ...authStub.adminSharedLink.sharedLink, showExif: false },
      };
      await expect(sut.getContentCredentials(sharedHidden, 'asset-1')).rejects.toThrow(ForbiddenException);
    });

    it('rejects locked assets when session is not unlocked and throws 404 when no credentials exist', async () => {
      const { sut, mocks, contentCredentialRepo } = setup();
      const lockedAsset = getForAsset(
        AssetFactory.create({
          id: 'asset-1',
          ownerId: authStub.admin.user.id,
          visibility: AssetVisibility.Locked,
        }),
      );
      mocks.asset.getById.mockResolvedValue(lockedAsset);
      await expect(sut.getContentCredentials(authStub.admin, 'asset-1')).rejects.toThrow(ForbiddenException);

      const normalAsset = getForAsset(
        AssetFactory.create({
          id: 'asset-1',
          ownerId: authStub.admin.user.id,
          type: AssetType.Image,
          visibility: AssetVisibility.Timeline,
        }),
      );
      mocks.asset.getById.mockResolvedValue(normalAsset);
      contentCredentialRepo.getByAssetId.mockResolvedValue(null);
      await expect(sut.getContentCredentials(authStub.admin, 'asset-1')).rejects.toThrow(NotFoundException);
    });
  });

  describe('MetadataService backfill and quiet hours', () => {
    const setup = () => {
      const { sut, mocks } = newTestService(MetadataService);
      const contentCredentialRepo = {
        getByAssetId: vi.fn<ContentCredentialRepository['getByAssetId']>(),
        upsert: vi.fn<ContentCredentialRepository['upsert']>().mockResolvedValue(true),
        deleteByAssetId: vi.fn<ContentCredentialRepository['deleteByAssetId']>().mockResolvedValue(true),
        getBackfillSlice: vi.fn<ContentCredentialRepository['getBackfillSlice']>(),
        keepForRetry: vi.fn<ContentCredentialRepository['keepForRetry']>(),
        keepPassedOver: vi.fn<ContentCredentialRepository['keepPassedOver']>(),
        stopRetry: vi.fn<ContentCredentialRepository['stopRetry']>(),
        hasRetries: vi.fn<ContentCredentialRepository['hasRetries']>().mockResolvedValue(false),
      };
      Object.assign(sut, { contentCredentialRepository: contentCredentialRepo });
      mocks.config.getEnv.mockReturnValue(mockEnvData({ environment: FrameleafEnvironment.Testing }));
      return { sut, mocks, contentCredentialRepo };
    };

    it('backfills slices, upserts files with credentials, clears files without, and persists cursor', async () => {
      const { sut, mocks, contentCredentialRepo } = setup();
      mocks.systemMetadata.get.mockResolvedValue(null);
      const checksum1 = Buffer.from('checksum-1');
      const checksum2 = Buffer.from('checksum-2');
      contentCredentialRepo.getBackfillSlice.mockResolvedValueOnce([]).mockResolvedValueOnce([
        {
          id: '00000000-0000-0000-0000-000000000001',
          originalPath: fixture('ai-generated.jpg'),
          originalFileName: 'ai-generated.jpg',
          checksum: checksum1,
        },
        {
          id: '00000000-0000-0000-0000-000000000002',
          originalPath: fixture('no-credentials.jpg'),
          originalFileName: 'no-credentials.jpg',
          checksum: checksum2,
        },
      ]);

      const status = await sut.handleContentCredentialsBackfill();

      expect(status).toBe(JobStatus.Success);
      expect(contentCredentialRepo.upsert).toHaveBeenCalledTimes(1);
      expect(contentCredentialRepo.upsert).toHaveBeenCalledWith(
        '00000000-0000-0000-0000-000000000001',
        expect.objectContaining({
          isAiGenerated: true,
          validationOk: true,
          readVersion: CONTENT_CREDENTIALS_READ_VERSION,
        }),
        { checksum: checksum1, originalPath: fixture('ai-generated.jpg') },
      );
      expect(contentCredentialRepo.deleteByAssetId).toHaveBeenCalledWith('00000000-0000-0000-0000-000000000002', {
        checksum: checksum2,
        originalPath: fixture('no-credentials.jpg'),
      });
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.ContentCredentialsBackfill, {
        readVersion: CONTENT_CREDENTIALS_READ_VERSION,
        afterId: '00000000-0000-0000-0000-000000000002',
        done: true,
        keepsPassedOver: true,
      });
      expect(contentCredentialRepo.keepForRetry).not.toHaveBeenCalled();
    });

    it('keeps a file for another try when its original moved while it was read (FL-2192)', async () => {
      const { sut, mocks, contentCredentialRepo } = setup();
      mocks.systemMetadata.get.mockResolvedValue(null);
      const file = (id: string, name: string) => ({
        id,
        originalPath: fixture(name),
        originalFileName: name,
        checksum: Buffer.from(id),
      });
      const retried = file('00000000-0000-0000-0000-000000000001', 'no-credentials.jpg');
      const found = file('00000000-0000-0000-0000-000000000002', 'ai-generated.jpg');
      const none = file('00000000-0000-0000-0000-000000000003', 'no-credentials.jpg');
      contentCredentialRepo.getBackfillSlice.mockResolvedValueOnce([retried]).mockResolvedValueOnce([found, none]);
      contentCredentialRepo.upsert.mockResolvedValue(false);
      contentCredentialRepo.deleteByAssetId.mockResolvedValue(false);

      await sut.handleContentCredentialsBackfill();

      expect(contentCredentialRepo.stopRetry).not.toHaveBeenCalled();
      expect(contentCredentialRepo.keepForRetry.mock.calls).toEqual([[[found.id]], [[none.id]]]);
      expect(contentCredentialRepo.keepPassedOver).toHaveBeenCalledWith(
        expect.objectContaining({ sliceIds: [found.id, none.id] }),
      );
    });

    it('preserves rows on read failure and retains failed IDs for retry without marking done', async () => {
      const { sut, mocks, contentCredentialRepo } = setup();
      mocks.systemMetadata.get.mockResolvedValue(null);
      contentCredentialRepo.getBackfillSlice.mockResolvedValueOnce([]).mockResolvedValueOnce([
        {
          id: '00000000-0000-0000-0000-000000000003',
          originalPath: fixture('does-not-exist.jpg'),
          originalFileName: 'does-not-exist.jpg',
          checksum: Buffer.from('checksum-3'),
        },
      ]);

      contentCredentialRepo.hasRetries.mockResolvedValue(true);

      const status = await sut.handleContentCredentialsBackfill();

      expect(status).toBe(JobStatus.Success);
      expect(contentCredentialRepo.deleteByAssetId).not.toHaveBeenCalled();
      expect(contentCredentialRepo.keepForRetry).toHaveBeenCalledWith(['00000000-0000-0000-0000-000000000003']);
      // the cursor stays, so the next night does not read the library again (FL-2192)
      expect(mocks.systemMetadata.set).toHaveBeenLastCalledWith(SystemMetadataKey.ContentCredentialsBackfill, {
        readVersion: CONTENT_CREDENTIALS_READ_VERSION,
        afterId: '00000000-0000-0000-0000-000000000003',
        done: false,
        keepsPassedOver: true,
      });
    });

    it('does not mark backfill done when offline candidates remain', async () => {
      const { sut, mocks, contentCredentialRepo } = setup();
      const afterId = '00000000-0000-0000-0000-000000000009';
      mocks.systemMetadata.get.mockResolvedValue({
        readVersion: CONTENT_CREDENTIALS_READ_VERSION,
        afterId,
        done: false,
        keepsPassedOver: true,
      });
      contentCredentialRepo.getBackfillSlice.mockResolvedValue([]);
      contentCredentialRepo.hasRetries.mockResolvedValueOnce(true);

      const status = await sut.handleContentCredentialsBackfill();

      expect(status).toBe(JobStatus.Success);
      expect(contentCredentialRepo.keepPassedOver).toHaveBeenCalledWith(
        expect.objectContaining({ afterId, lastId: null }),
      );
      expect(mocks.systemMetadata.set).toHaveBeenLastCalledWith(SystemMetadataKey.ContentCredentialsBackfill, {
        readVersion: CONTENT_CREDENTIALS_READ_VERSION,
        afterId,
        done: false,
        keepsPassedOver: true,
      });
    });

    it.each([
      ['starts again a scan an older version left unfinished', false, null],
      ['reads what is still kept after an older version called the scan done', true, 'last'],
    ])('%s (FL-2192)', async (_name, done, afterId) => {
      const { sut, mocks, contentCredentialRepo } = setup();
      mocks.systemMetadata.get.mockResolvedValue({
        readVersion: CONTENT_CREDENTIALS_READ_VERSION,
        afterId: 'last',
        done,
      });
      contentCredentialRepo.getBackfillSlice.mockResolvedValue([]);
      contentCredentialRepo.hasRetries.mockResolvedValue(true);

      expect(await sut.handleContentCredentialsBackfill()).toBe(JobStatus.Success);

      expect(contentCredentialRepo.getBackfillSlice).toHaveBeenLastCalledWith(
        expect.objectContaining({ afterId, retries: false }),
      );
    });

    it('skips immediately when backfill already completed for current readVersion', async () => {
      const { sut, mocks, contentCredentialRepo } = setup();
      mocks.systemMetadata.get.mockResolvedValue({
        readVersion: CONTENT_CREDENTIALS_READ_VERSION,
        afterId: '00000000-0000-0000-0000-000000000099',
        done: true,
      });

      const status = await sut.handleContentCredentialsBackfill();

      expect(status).toBe(JobStatus.Skipped);
      expect(contentCredentialRepo.getBackfillSlice).not.toHaveBeenCalled();
    });

    it('defers backfill during quiet hours outside the overnight window', async () => {
      const { sut, mocks, contentCredentialRepo } = setup();
      mocks.config.getEnv.mockReturnValue(mockEnvData({ environment: FrameleafEnvironment.Production }));
      mocks.systemMetadata.get.mockImplementation((key) => {
        if (key === SystemMetadataKey.SystemConfig) {
          return Promise.resolve({
            server: { timeZone: 'UTC' },
            nightlyTasks: {
              quietHours: true,
              startTime: '02:00',
              stopTime: '05:00',
              days: [0, 1, 2, 3, 4, 5, 6],
            },
          } as never);
        }
        return Promise.resolve(null);
      });

      vi.useFakeTimers();
      try {
        // 14:00 UTC is outside the 02:00–05:00 overnight window.
        vi.setSystemTime(new Date('2026-11-10T14:00:00.000Z'));

        const status = await sut.handleContentCredentialsBackfill();

        expect(status).toBe(JobStatus.Skipped);
        expect(contentCredentialRepo.getBackfillSlice).not.toHaveBeenCalled();
        expect(mocks.job.queue).toHaveBeenCalledWith({
          name: JobName.ContentCredentialsBackfill,
          data: { delay: expect.any(Number) },
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      ['waits outside the overnight window', '2026-11-10T14:00:00.000Z', 12 * 3_600_000],
      ['reads inside it', '2026-11-10T03:00:00.000Z', null],
    ])('fills in camera details in quiet hours: %s (FL-2502)', async (_name, now, delay) => {
      const { sut, mocks, contentCredentialRepo } = setup();
      mocks.config.getEnv.mockReturnValue(mockEnvData({ environment: FrameleafEnvironment.Production }));
      mocks.systemMetadata.get.mockResolvedValue({
        server: { timeZone: 'UTC' },
        nightlyTasks: { quietHours: true, startTime: '02:00', stopTime: '05:00', days: [0, 1, 2, 3, 4, 5, 6] },
      } as never);
      mocks.assetJob.getCameraDetailsPass.mockResolvedValue({ since: '2026-11-01', afterId: null, done: false });
      mocks.assetJob.getCameraDetailsSlice.mockImplementation(({ retries }) =>
        Promise.resolve(
          retries
            ? []
            : [
                {
                  id: 'asset-1',
                  originalPath: fixture('no-credentials.jpg'),
                  checksum: Buffer.from('1'),
                  scannedAt: '2026-10-01',
                  sidecarPath: null,
                  attempts: 0,
                  isAway: false,
                },
              ],
        ),
      );
      // paused as well: a paused server is not woken by day
      mocks.job.isPaused.mockResolvedValue(delay !== null);
      mocks.assetJob.saveCameraDetails.mockResolvedValue();
      mocks.metadata.readTags.mockResolvedValue({ Flash: 'Fired' });
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date(now));

        const status = await sut.handleContentCredentialsBackfill({ cameraDetails: true });

        expect(status).toBe(delay === null ? JobStatus.Success : JobStatus.Skipped);
        expect(mocks.metadata.readTags).toHaveBeenCalledTimes(delay === null ? 1 : 0);
        expect(mocks.job.queue.mock.calls).toEqual(
          delay === null ? [] : [[{ name: JobName.ContentCredentialsBackfill, data: { cameraDetails: true, delay } }]],
        );
        expect(contentCredentialRepo.getBackfillSlice).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('reads tampered fixture cleanly without failing backfill', async () => {
      const extracted = await readContentCredentials(fixture('tampered.jpg'));
      expect(extracted?.validationOk).toBe(false);
    });
  });
});
