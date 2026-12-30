import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { DummyDriver, Kysely, PostgresDialect, Transaction } from 'kysely';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { CloudMlJobEstimateRequestDto } from 'src/dtos/cloud-ml-job.dto.js';
import type { MediaOperation } from 'src/repositories/media-operation.repository.js';
import type { DB } from 'src/schema/index.js';
import type { CloudCatalogEntry, CloudJobView, CloudUploadTarget } from 'src/utils/frameleaf-cloud.js';
import { defaults } from 'src/config.js';
import {
  AssetType,
  JobName,
  MediaOperationStatus,
  MlWorkload,
  NotificationLevel,
  SystemMetadataKey,
} from 'src/enum.js';
import { AssetRestorationRepository } from 'src/repositories/asset-restoration.repository.js';
import { CloudCreateService } from 'src/services/cloud-create.service.js';
import { CloudMlJobService } from 'src/services/cloud-ml-job.service.js';
import { cloudCreateFileName, cloudCreateLabel } from 'src/utils/cloud-create.js';
import { CloudMlJobPhase, CloudMlJobResult, cloudMlJobActivity, cloudMlJobSpentUsd } from 'src/utils/cloud-ml-job.js';
import {
  catalogSchema,
  estimateRequestSchema,
  estimateResponseSchema,
  jobAdmittedSchema,
  jobCreateRequestSchema,
  jobViewSchema,
} from 'src/utils/frameleaf-cloud.js';
import { cloudContractFixture } from 'test/fixtures/frameleaf-cloud-contracts.js';
import { mlDestinationStub, mlProbeStub } from 'test/fixtures/ml-destination.stub.js';
import { ServiceMocks, getMocks } from 'test/utils.js';

/**
 * FL-1080: Animate and Restyle as Frameleaf Cloud jobs, against fake Cloud answers shaped by the contract
 * (`animate-restyle-contract.md`): a fixed price per result, nothing held, results added beside their originals.
 */

const identitySigner = {
  kid: 'kid-1',
  publicJwk: { kty: 'OKP' as const, crv: 'Ed25519' as const, x: 'x' },
  sign: () => 'header.payload.signature',
};
const restorationCatalog = catalogSchema.parse(cloudContractFixture('ml/catalog-restoration.json'));
const ANIMATE = 'ms_AN1MATE5';
const RESTYLE = 'ms_RESTY1E6';
const REV = 'mr_4H8QZ2N7C1TX';
const model = (sku: string, workload: string): CloudCatalogEntry => ({
  ...restorationCatalog.models[0],
  sku,
  rev: REV,
  workload,
  mode: null,
  label: workload === 'animate' ? 'Clip model' : 'Style model',
  default: true,
});
const catalog = { ...restorationCatalog, models: [model(ANIMATE, 'animate'), model(RESTYLE, 'restyle')] };
const baseSealed = estimateResponseSchema.parse(cloudContractFixture('ml/estimate-response.json'));
const fixedSealed = (sku: string, unitUsd: number, items: number) => ({
  ...baseSealed,
  routing: undefined,
  modelSku: sku,
  modelRev: REV,
  cost: { p50: unitUsd * items, p90: unitUsd * items, startup: 0, hold: 0, minimum: 0 },
  perResult: { unitUsd, items, totalUsd: unitUsd * items, sample: true },
});
const admitted = {
  ...jobAdmittedSchema.parse(cloudContractFixture('ml/job-admitted.json')),
  modelSku: ANIMATE,
  modelRev: REV,
  hold: { amountUsd: 0, ceilingUsd: 0, minimumUsd: 0 },
};
const JOB_ID = admitted.jobId;
const now = new Date('2026-09-26T04:05:00.000Z');
const ESTIMATE_ID = '5f0c6f8e-2b1a-4c3d-9e8f-1a2b3c4d5e6f';
const OPERATION_ID = '0195e2a0-0000-7000-8000-00000000c162';
const RESULT_ID = '7a0c6f8e-2b1a-4c3d-9e8f-1a2b3c4d5e70';
const SHA = 'ab'.repeat(32);
const BYTES = 9000;

const workloads = [MlWorkload.RestorationFaithful, MlWorkload.RestorationCreative, MlWorkload.Interpolation];
const facts = { ...mlDestinationStub.frameleafCloudConsented.lastProbeCloud! };
const cloud = {
  ...mlDestinationStub.frameleafCloudConsented,
  budgetLimitUsd: null,
  workloads,
  lastProbeWorkloads: workloads,
  lastProbeCloud: facts,
};

const owner = { user: { id: 'owner-1', isAdmin: true }, session: undefined } as unknown as AuthDto;
const photo = (id: string, name: string) => ({
  id,
  ownerId: 'owner-1',
  type: AssetType.Image,
  visibility: 'timeline',
  originalFileName: name,
  originalPath: `/library/owner-1/${name}`,
  checksum: Buffer.alloc(20, 7),
  exifInfo: { exifImageWidth: 4000, exifImageHeight: 3000, orientation: null },
  files: [],
});
const creek = photo('asset-1', 'Glacier creek.jpg');
const lake = photo('asset-2', 'Lake reflection.jpg');

const animate = (overrides: Partial<CloudMlJobEstimateRequestDto> = {}): CloudMlJobEstimateRequestDto => ({
  assetId: creek.id,
  purpose: 'restoration',
  stage: 'full',
  destinationId: cloud.id,
  create: { kind: 'animate', movement: 'natural', lengthSeconds: 5, hint: 'water runs over the stones' },
  ...overrides,
});
const restyle = (assetIds = [creek.id, lake.id]): CloudMlJobEstimateRequestDto => ({
  assetId: creek.id,
  purpose: 'restoration',
  stage: 'full',
  destinationId: cloud.id,
  create: { kind: 'restyle', style: 'watercolour', strength: 0.7, assetIds },
});

const target = (inputId: string, contentType: string): CloudUploadTarget =>
  ({
    inputId,
    bytes: BYTES,
    contentType,
    sha256: SHA,
    method: 'put',
    headers: {},
    inline: null,
    multipart: null,
    put: { url: `https://storage.eu.cloud.test/in/${inputId}` },
    uploaded: false,
    expiresAt: '2026-09-26T04:20:00.000Z',
  }) as unknown as CloudUploadTarget;

const view = (name: string, overrides: Partial<CloudJobView> = {}): CloudJobView => ({
  ...jobViewSchema.parse(cloudContractFixture(`ml/${name}`)),
  jobId: JOB_ID,
  modelSku: ANIMATE,
  modelRev: REV,
  ...overrides,
});
const completed = (sku: string, outputs: Array<{ outputId: string; contentType: string }>) =>
  view('job-completed.json', {
    modelSku: sku,
    result: {
      outputs: outputs.map((entry) => ({
        outputId: entry.outputId,
        url: `https://storage.eu.cloud.test/out/${entry.outputId}`,
        sha256: SHA,
        bytes: BYTES,
        contentType: entry.contentType,
      })),
      headers: {},
      expiresAt: '2026-09-26T04:30:00.000Z',
      modelSku: sku,
      modelRev: REV,
    },
  });

const wallet = (balanceUsd: number) => ({
  balanceUsd,
  heldUsd: 0,
  dailyCapUsd: 20,
  spentTodayUsd: 0,
  topUpUrl: null,
  autoTopUp: false,
  settingsUrl: null,
});

const dialect = new PostgresDialect({ pool: {} as never });
dialect.createDriver = () => new DummyDriver();
const TRX = new Kysely<DB>({ dialect });

describe('Create (FL-1080)', () => {
  let sut: CloudMlJobService;
  let mocks: ServiceMocks;
  let metadata: Map<string, unknown>;
  let created: MediaOperation | undefined;
  let createRepository: Record<string, ReturnType<typeof vi.fn<(...args: any[]) => any>>>;
  let createService: CloudCreateService;
  let document: unknown;

  const confirmed = (): CloudMlJobResult => created!.result as unknown as CloudMlJobResult;
  const claimed = (result: Partial<CloudMlJobResult> = {}): MediaOperation =>
    ({
      ...created!,
      id: OPERATION_ID,
      status: MediaOperationStatus.Preparing,
      result: { ...confirmed(), ...result },
      remoteJobId: null,
      claimToken: 'claim',
      cancelRequestedAt: null,
      pauseRequestedAt: null,
    }) as unknown as MediaOperation;
  const following = () =>
    claimed({
      phase: CloudMlJobPhase.Started,
      job: {
        jobId: JOB_ID,
        status: 'running',
        holdUsd: 0,
        ceilingUsd: 0,
        meteredUsd: 0,
        meteredSeconds: 0,
        workers: 1,
        startFees: 0,
        progress: null,
        etag: null,
        admittedAt: now.toISOString(),
        startedAt: now.toISOString(),
        error: null,
      },
    });
  const confirm = async (request: CloudMlJobEstimateRequestDto) => {
    const estimate = await sut.estimate(owner, request, now);
    const response = await sut.create(
      owner,
      { estimateId: estimate.estimateId, consentVersion: estimate.consent.version, acknowledgeDataLeaves: true },
      now,
    );
    return { estimate, response };
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    mocks = getMocks();
    vi.spyOn(TRX.getExecutor(), 'executeQuery').mockResolvedValue({ rows: [] });
    metadata = new Map();
    created = undefined;
    document = null;
    metadata.set(SystemMetadataKey.FrameleafCloudLink, {
      status: 'linked',
      cloudUrl: 'https://cloud.test',
      instanceId: 'instance-1',
      dataRegion: 'eu',
    });
    mocks.systemMetadata.get.mockImplementation((key) =>
      Promise.resolve(
        (key === SystemMetadataKey.SystemConfig
          ? {
              frameleafCloud: {
                cloudMl: {
                  ...defaults.frameleafCloud.cloudMl,
                  enabled: true,
                  routing: { ...defaults.frameleafCloud.cloudMl.routing, restoration: 'both' },
                },
              },
            }
          : (metadata.get(key) ?? null)) as never,
      ),
    );
    mocks.systemMetadata.set.mockImplementation((key, value) => {
      metadata.set(key, value);
      return Promise.resolve();
    });
    mocks.config.getEnv.mockReturnValue({
      ...mocks.config.getEnv(),
      frameleafCloud: { ...mocks.config.getEnv().frameleafCloud, url: 'https://cloud.test', identityDir: '/tmp/id' },
    });
    mocks.database.withLock.mockImplementation((_lock, callback) => callback() as never);
    mocks.instanceIdentity.loadOrCreate.mockResolvedValue({
      instanceId: 'instance-1',
      kid: 'kid-1',
      publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'x' },
      keyFile: '/tmp/id/instance-key.pem',
      createdAt: '2026-09-25T00:00:00.000Z',
    });
    mocks.instanceIdentity.currentSigner.mockReturnValue(identitySigner);
    mocks.frameleafCloud.discovery.mockResolvedValue({
      version: 1,
      validFor: 3600,
      issuer: 'https://id.cloud.test',
      api: 'https://api.cloud.test',
      ml: { eu: 'https://ml.eu.cloud.test' },
    });
    mocks.frameleafCloud.accessToken.mockResolvedValue({ accessToken: 'ml-token', signer: identitySigner });

    mocks.frameleafCloudMl.getCatalog.mockResolvedValue(catalog);
    mocks.frameleafCloudMl.createEstimate.mockImplementation((_gateway, body) =>
      Promise.resolve(
        body.workload === 'animate'
          ? fixedSealed(ANIMATE, 0.4, 1)
          : fixedSealed(RESTYLE, 0.1, (body.request as { items: unknown[] }).items.length),
      ),
    );
    mocks.frameleafCloudMl.createJob.mockResolvedValue(admitted);
    mocks.frameleafCloudMl.getWallet.mockResolvedValue(wallet(12.4));
    mocks.frameleafCloudMl.getConsent.mockResolvedValue({
      requiredVersion: '2026-09-26.1',
      recordedVersion: '2026-09-26.1',
      recordedAt: '2026-09-26T00:00:00.000Z',
      features: { identityNames: false, medicalSignals: false, ocrAddon: false },
      summary: 'Photos leave this server; metadata is removed; nothing is kept after the job.',
      textSha256: 'cd'.repeat(32),
      documentUrl: null,
    });
    mocks.frameleafCloudMl.getUploads.mockResolvedValue([target('p1', 'image/jpeg'), target('h1', 'text/plain')]);
    mocks.frameleafCloudMl.uploadInput.mockResolvedValue();
    mocks.frameleafCloudMl.startJob.mockResolvedValue(view('job-queued.json'));
    mocks.frameleafCloudMl.downloadOutput.mockResolvedValue();
    mocks.frameleafCloudMl.cancelJob.mockResolvedValue();
    mocks.frameleafCloudMl.deleteJob.mockResolvedValue();

    mocks.mlDestination.getAll.mockResolvedValue([cloud]);
    mocks.mlDestination.getById.mockResolvedValue(cloud);
    mocks.mlDestination.getSpend.mockResolvedValue(0);
    mocks.mlDestination.getCloudModelChoice.mockResolvedValue(null);
    mocks.mlDestination.applySettlements.mockResolvedValue(1);
    mocks.mlDestination.recordCloudJobAccounting.mockResolvedValue(true);
    mocks.machineLearning.probe.mockResolvedValue({ ...mlProbeStub.frameleafCloud, workloads, cloud: facts });

    mocks.access.asset.checkOwnerAccess.mockImplementation((_userId, ids) => Promise.resolve(new Set(ids)));
    mocks.assetJob.getForGenerateThumbnailJob.mockImplementation((id) =>
      Promise.resolve((id === lake.id ? lake : creek) as never),
    );
    mocks.media.decodeImage.mockResolvedValue({
      data: Buffer.alloc(4),
      info: { width: 4000, height: 3000, channels: 3 },
    } as never);
    mocks.media.encodeDevelopOutput.mockResolvedValue(undefined);
    mocks.media.getImageMetadata.mockResolvedValue({ width: 4000, height: 3000 } as never);
    mocks.media.probe.mockResolvedValue({
      format: { formatName: 'mp4', formatLongName: 'mp4', duration: 5, bitrate: 0 },
      videoStreams: [{ width: 1280, height: 960, codecName: 'h264', frameCount: 120, frameRate: 24 }],
      audioStreams: [],
    } as never);
    mocks.crypto.hashFileDigests.mockResolvedValue({
      sha1: Buffer.alloc(20),
      sha256: Buffer.from(SHA, 'hex'),
      sizeInBytes: BYTES,
    });
    mocks.crypto.randomUUID.mockReturnValueOnce(ESTIMATE_ID).mockReturnValue(RESULT_ID);
    mocks.storage.stat.mockResolvedValue({ size: BYTES } as never);
    mocks.storage.checkFileExists.mockResolvedValue(true);
    mocks.storage.createFile.mockResolvedValue();
    mocks.storage.rename.mockResolvedValue();
    mocks.storage.readFile.mockImplementation(() => Promise.resolve(Buffer.from(JSON.stringify(document))));

    mocks.mediaOperation.create.mockImplementation((row) => {
      created = { ...row, id: OPERATION_ID, status: MediaOperationStatus.Queued } as unknown as MediaOperation;
      return Promise.resolve(created);
    });
    mocks.mediaOperation.getLatestBySubject.mockResolvedValue([]);
    mocks.mediaOperation.listCloudMlJobSpend.mockResolvedValue([]);
    mocks.mediaOperation.listCreateJobsAwaitingPostPublish.mockResolvedValue([]);
    mocks.mediaOperation.listUnfinishedCloudMlJobSnapshots.mockResolvedValue([]);
    mocks.mediaOperation.getForWorker.mockImplementation(() => Promise.resolve(created));
    mocks.mediaOperation.setBulkResult.mockResolvedValue({
      status: MediaOperationStatus.Preparing,
      cancelRequestedAt: null,
      pauseRequestedAt: null,
    });
    mocks.mediaOperation.setRemoteJobId.mockResolvedValue(true);
    mocks.mediaOperation.requeue.mockResolvedValue(true);
    mocks.mediaOperation.fail.mockResolvedValue('failed');
    mocks.mediaOperation.reportProgress.mockResolvedValue(true);
    mocks.mediaOperation.heartbeat.mockResolvedValue(true);
    mocks.mediaOperation.beginValidation.mockResolvedValue(true);
    mocks.mediaOperation.markRemoteReleased.mockResolvedValue();
    mocks.mediaOperation.setFinishedResult.mockResolvedValue(true);
    mocks.mediaOperation.publishValidated.mockImplementation(async (_id, _token, publish) =>
      (await publish(TRX as Transaction<DB>)) ? 'completed' : 'rejected',
    );

    createRepository = {
      publish: vi
        .fn()
        .mockImplementation((_tx, _ownerId, results: unknown[]) =>
          Promise.resolve({ added: results, locked: false, overQuota: false }),
        ),
      getAssets: vi
        .fn()
        .mockImplementation((ids: string[]) =>
          Promise.resolve(
            new Map(
              ids.map((id) => [
                id,
                { id, ownerId: 'owner-1', originalFileName: `${id}.jpg`, locked: false, trashed: false },
              ]),
            ),
          ),
        ),
      getForAsset: vi.fn().mockResolvedValue([]),
      getForOwner: vi.fn().mockResolvedValue([]),
      getOne: vi.fn(),
    };
    createService = new CloudCreateService(
      mocks.logger as never,
      mocks.access as never,
      mocks.asset as never,
      { recordAssetChecksums: vi.fn().mockResolvedValue(undefined) } as never,
      mocks.event as never,
      mocks.job as never,
      mocks.notification as never,
      { ensureOriginalPhysicalFile: vi.fn().mockResolvedValue(undefined) } as never,
      createRepository as never,
      mocks.trash as never,
    );
    mocks.notification.create.mockResolvedValue({} as never);
    mocks.asset.getLockedEncryptionItems.mockResolvedValue([]);

    sut = new CloudMlJobService(
      mocks.logger as never,
      mocks.access as never,
      mocks.assetJob as never,
      mocks.config as never,
      mocks.crypto as never,
      mocks.database as never,
      mocks.event as never,
      mocks.frameleafCloud as never,
      mocks.frameleafCloudMl as never,
      mocks.instanceIdentity as never,
      mocks.job as never,
      mocks.machineLearning as never,
      mocks.mediaOperation as never,
      mocks.media as never,
      mocks.mlDestination as never,
      {} as unknown as AssetRestorationRepository,
      mocks.storage as never,
      mocks.systemMetadata as never,
      undefined,
      undefined,
      createService,
    );
  });

  describe('estimate', () => {
    it('quotes a fixed price per result and holds nothing, sealed for the photo and its hint', async () => {
      const estimate = await sut.estimate(owner, animate(), now);

      expect(mocks.frameleafCloudMl.getCatalog).toHaveBeenCalledWith(expect.anything(), ['animate']);
      const body = mocks.frameleafCloudMl.createEstimate.mock.calls[0][1];
      expect(estimateRequestSchema.safeParse(body).success).toBe(true);
      expect(body).toMatchObject({
        workload: 'animate',
        modelSku: ANIMATE,
        inputs: [
          { inputId: 'p1', contentType: 'image/jpeg' },
          { inputId: 'h1', contentType: 'text/plain' },
        ],
        request: {
          items: [{ photo: 'p1', width: 4000, height: 3000, movement: 'natural', lengthSeconds: 5, hint: 'h1' }],
        },
      });
      expect(mocks.storage.createFile).toHaveBeenCalledWith(
        expect.stringContaining('hint.txt'),
        Buffer.from('water runs over the stones'),
      );
      expect(estimate).toMatchObject({
        holdUsd: 0,
        refusal: null,
        perResult: { unitUsd: 0.4, items: 1, totalUsd: 0.4, sample: true },
      });
      expect(mocks.frameleafCloudMl.createJob).not.toHaveBeenCalled();
    });

    it('prices every photo of a restyle, at most 20, and refuses videos', async () => {
      const estimate = await sut.estimate(owner, restyle(), now);
      expect(estimate.perResult).toEqual({ unitUsd: 0.1, items: 2, totalUsd: 0.2, sample: true });
      expect(mocks.frameleafCloudMl.createEstimate.mock.calls[0][1]).toMatchObject({
        workload: 'restyle',
        request: {
          items: [
            { photo: 'p1', style: 'watercolour', strength: 0.7 },
            { photo: 'p2', style: 'watercolour', strength: 0.7 },
          ],
        },
      });

      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({ ...creek, type: AssetType.Video } as never);
      await expect(sut.estimate(owner, restyle([creek.id]), now)).rejects.toThrow(BadRequestException);
    });

    it('works only on the requester’s own photos: a partner’s photo is refused, or left out of a batch', async () => {
      const partners = (ids: string[]) =>
        createRepository.getAssets.mockImplementation((asked: string[]) =>
          Promise.resolve(
            new Map(
              asked.map((id) => [
                id,
                {
                  id,
                  ownerId: ids.includes(id) ? 'partner-1' : 'owner-1',
                  originalFileName: `${id}.jpg`,
                  locked: false,
                  trashed: false,
                },
              ]),
            ),
          ),
        );

      partners([creek.id]);
      await expect(sut.estimate(owner, animate(), now)).rejects.toThrow(ForbiddenException);

      partners([lake.id]);
      const estimate = await sut.estimate(owner, restyle(), now);
      expect(estimate.perResult).toMatchObject({ items: 1 });
      expect(mocks.frameleafCloudMl.createEstimate.mock.calls.at(-1)![1]).toMatchObject({
        request: { items: [{ photo: 'p1' }] },
      });
    });

    it('says when the AI Wallet is short of the total, before anything is sent', async () => {
      mocks.frameleafCloudMl.getWallet.mockResolvedValue(wallet(0.12));

      const estimate = await sut.estimate(owner, animate(), now);

      expect(estimate.refusal).toMatchObject({ code: 'insufficient-credits' });
    });

    it('refuses an estimate that has no price per result', async () => {
      mocks.frameleafCloudMl.createEstimate.mockResolvedValue({
        ...fixedSealed(ANIMATE, 0.4, 1),
        perResult: undefined,
      });

      await expect(sut.estimate(owner, animate(), now)).rejects.toThrow(BadRequestException);
    });

    it('refuses results that would not fit in the storage quota, at estimate and at confirm', async () => {
      const full = { ...owner, user: { ...owner.user, quotaSizeInBytes: 1_000_000, quotaUsageInBytes: 900_000 } };
      await expect(sut.estimate(full as AuthDto, animate(), now)).rejects.toThrow('Quota has been exceeded!');

      const estimate = await sut.estimate(owner, animate(), now);
      await expect(
        sut.create(
          full as AuthDto,
          { estimateId: estimate.estimateId, consentVersion: estimate.consent.version, acknowledgeDataLeaves: true },
          now,
        ),
      ).rejects.toThrow('Quota has been exceeded!');
      expect(created).toBeUndefined();
    });

    it('refuses an animate without a movement, and settings of the other kind', async () => {
      await expect(
        sut.estimate(owner, animate({ create: { kind: 'animate', lengthSeconds: 5 } }), now),
      ).rejects.toThrow(BadRequestException);
      await expect(
        sut.estimate(owner, animate({ create: { kind: 'restyle', style: 'film', movement: 'zoom' } }), now),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('confirm and run', () => {
    it('confirms a job that carries the create settings, with no restoration row', async () => {
      const { response } = await confirm(animate());

      expect(response).toMatchObject({
        operationId: OPERATION_ID,
        stage: 'full',
        create: { kind: 'animate', items: 1 },
      });
      const snapshot = created!.snapshot as { create?: { items: unknown[]; unitUsd: number }; purpose: string };
      expect(snapshot.purpose).toBe('create');
      expect(snapshot.create).toMatchObject({ unitUsd: 0.4, items: [{ assetId: creek.id, inputId: 'p1' }] });
      // Activity shows it as before: no new value reaches the native apps' strict enums
      expect(cloudMlJobActivity(created!)?.purpose).toBe('restoration');
    });

    it('submits the animate job as the contract asks', async () => {
      await confirm(animate());
      await sut.step(claimed(), 'claim', now);

      const job = mocks.frameleafCloudMl.createJob.mock.calls[0][1];
      expect(jobCreateRequestSchema.safeParse(job).success).toBe(true);
      expect(job).toMatchObject({ workload: 'animate', modelSku: ANIMATE });
    });

    it('adds each result made beside its original and tells its owner', async () => {
      await confirm(animate());
      document = {
        schema: 'frameleaf.animate/v1',
        model: { sku: ANIMATE, rev: REV },
        items: [{ photo: 'p1', status: 'done', output: 'p1', width: 1280, height: 960, durationSec: 5 }],
      };
      mocks.frameleafCloudMl.getJobView.mockResolvedValue({
        notModified: false,
        data: completed(ANIMATE, [
          { outputId: 'p1', contentType: 'video/mp4' },
          { outputId: 'result', contentType: 'application/json' },
        ]),
        etag: '"e2"',
        retryAfterSeconds: null,
      });

      await sut.step(following(), 'claim', now);

      expect(createRepository.publish).toHaveBeenCalledWith(
        expect.anything(),
        'owner-1',
        [
          expect.objectContaining({
            sourceAssetId: creek.id,
            width: 1280,
            height: 960,
            asset: expect.objectContaining({
              id: RESULT_ID,
              type: AssetType.Video,
              originalFileName: 'Glacier creek (Natural clip).mp4',
            }),
          }),
        ],
        { nsfwHiding: expect.any(Boolean) },
      );
      expect(mocks.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'owner-1', level: NotificationLevel.Success, title: 'Your clip is ready' }),
      );
      expect(mocks.mediaOperation.fail).not.toHaveBeenCalled();
      expect(mocks.frameleafCloudMl.deleteJob).toHaveBeenCalledWith(expect.anything(), JOB_ID);
    });

    const restyledBoth = async () => {
      mocks.frameleafCloudMl.getUploads.mockResolvedValue([target('p1', 'image/jpeg'), target('p2', 'image/jpeg')]);
      await confirm(restyle());
      document = {
        schema: 'frameleaf.restyle/v1',
        model: { sku: RESTYLE, rev: REV },
        items: [
          { photo: 'p1', status: 'done', output: 'p1', width: 4000, height: 3000 },
          { photo: 'p2', status: 'done', output: 'p2', width: 4000, height: 3000 },
        ],
      };
      mocks.frameleafCloudMl.getJobView.mockResolvedValue({
        notModified: false,
        data: completed(RESTYLE, [
          { outputId: 'p1', contentType: 'image/jpeg' },
          { outputId: 'p2', contentType: 'image/jpeg' },
          { outputId: 'result', contentType: 'application/json' },
        ]),
        etag: '"e2"',
        retryAfterSeconds: null,
      });
    };

    it('still adds the results whose original is left when another original went to the trash', async () => {
      await restyledBoth();
      createRepository.publish.mockImplementation((_tx, _ownerId, results: Array<{ sourceAssetId: string }>) =>
        Promise.resolve({ added: results.filter((result) => result.sourceAssetId === lake.id), locked: false }),
      );

      await sut.step(following(), 'claim', now);

      expect(createRepository.publish).toHaveBeenCalledWith(expect.anything(), 'owner-1', expect.any(Array), {
        nsfwHiding: expect.any(Boolean),
      });
      expect(mocks.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Your new photo is ready' }),
      );
      expect(mocks.mediaOperation.fail).not.toHaveBeenCalled();
      // the original's file is moved for the added result only
      expect(mocks.storage.rename).toHaveBeenCalledTimes(1);
    });

    it('never acknowledges a completed job whose results were not saved, from the step or the sweep', async () => {
      await restyledBoth();
      createRepository.publish.mockRejectedValue(new Error('could not write'));

      await sut.step(following(), 'claim', now);

      // the job stops, and the sweep over stopped jobs picks it up
      const stopped = {
        ...claimed(mocks.mediaOperation.setBulkResult.mock.calls.at(-1)![2].result as Record<string, unknown>),
        status: MediaOperationStatus.Failed,
        claimToken: null,
        remoteJobId: JOB_ID,
      };
      mocks.mediaOperation.getUnreleasedRemoteOperations.mockResolvedValue([stopped]);
      await sut.releaseUnwatched();

      // the cloud keeps the paid results: nothing was saved, so it is never told this server is done with them
      expect(mocks.frameleafCloudMl.deleteJob).not.toHaveBeenCalled();
      expect(createRepository.publish).toHaveBeenCalled();
    });

    it('keeps paid results and flags overQuota when saving them exceeds storage quota', async () => {
      await restyledBoth();
      createRepository.publish.mockImplementation((_tx, _ownerId, results: unknown[]) =>
        Promise.resolve({ added: results, locked: false, overQuota: true }),
      );

      await sut.step(following(), 'claim', now);

      expect(mocks.mediaOperation.fail).not.toHaveBeenCalled();
      expect(mocks.storage.rename).toHaveBeenCalledTimes(2);
      expect(mocks.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Your 2 new photos are ready',
          description: expect.stringContaining('storage is now full'),
          data: expect.objectContaining({ overQuota: true }),
        }),
      );
      const finished = mocks.mediaOperation.setFinishedResult.mock.calls.at(-1)?.[1] as {
        create?: { overQuota?: boolean; postPublishDone?: boolean };
      };
      expect(finished.create?.overQuota).toBe(true);
      expect(finished.create?.postPublishDone).toBe(true);
    });

    it('re-runs post-publish steps on cleanup after a crash right after publication commits', async () => {
      await restyledBoth();
      const sha1Hex = 'a'.repeat(40);
      const sha256Hex = 'b'.repeat(64);
      const crashed = {
        ...claimed({
          ...confirmed(),
          phase: CloudMlJobPhase.Finished,
          create: {
            items: [
              {
                inputId: 'p1',
                status: 'done',
                resultAssetId: 'result-1',
                refusal: null,
                sha1: sha1Hex,
                sha256: sha256Hex,
                sizeInBytes: 1234,
                path: '/upload/owner-1/result-1.jpg',
              },
            ],
            locked: true,
            overQuota: true,
            postPublishDone: false,
          },
        }),
        status: MediaOperationStatus.Completed,
        claimToken: null,
      };
      mocks.mediaOperation.listCreateJobsAwaitingPostPublish.mockResolvedValue([crashed]);
      mocks.mediaOperation.getForWorker.mockResolvedValue(crashed);

      await sut.finishPublishedCreates();

      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.AssetExtractMetadata,
        data: { id: 'result-1', source: 'upload' },
      });
      expect(mocks.asset.getLockedEncryptionItems).toHaveBeenCalledWith(['result-1']);
      expect(mocks.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'owner-1',
          title: 'Your new photo is ready',
          data: expect.objectContaining({ assetId: 'result-1', overQuota: true }),
        }),
      );
      expect(mocks.mediaOperation.setFinishedResult).toHaveBeenCalledWith(
        OPERATION_ID,
        expect.objectContaining({
          create: expect.objectContaining({ postPublishDone: true }),
        }),
      );
    });

    it('leaves postPublishDone false when a post-publish step fails so the next sweep retries', async () => {
      await restyledBoth();
      mocks.notification.create.mockRejectedValueOnce(new Error('db busy'));

      await sut.step(following(), 'claim', now);

      const saved = mocks.mediaOperation.setFinishedResult.mock.calls.at(-1)?.[1] as
        { create?: { postPublishDone?: boolean } } | undefined;
      expect(saved?.create?.postPublishDone).toBe(false);
    });

    it('a cancel during the download, then a download error, still adds the charged results', async () => {
      await restyledBoth();
      // as the repository: a save that records the completed job drops the cancel (dropCancel); any other sees it
      mocks.mediaOperation.setBulkResult.mockImplementation((_id, _token, patch) =>
        Promise.resolve(
          patch.dropCancel
            ? { status: MediaOperationStatus.Rendering, cancelRequestedAt: null, pauseRequestedAt: null }
            : { status: MediaOperationStatus.Cancelling, cancelRequestedAt: now, pauseRequestedAt: null },
        ),
      );
      mocks.frameleafCloudMl.downloadOutput.mockRejectedValueOnce(new Error('connection reset'));

      await sut.step(following(), 'claim', now);

      // the error only retries: nothing is cancelled at the cloud, acknowledged or failed
      expect(mocks.mediaOperation.requeue).toHaveBeenCalled();
      expect(mocks.frameleafCloudMl.cancelJob).not.toHaveBeenCalled();
      expect(mocks.frameleafCloudMl.deleteJob).not.toHaveBeenCalled();
      expect(mocks.mediaOperation.fail).not.toHaveBeenCalled();
      expect(createRepository.publish).not.toHaveBeenCalled();
      const saved = mocks.mediaOperation.setBulkResult.mock.calls.at(-1)!;
      expect(saved[2]).toMatchObject({ dropCancel: true });

      // the retry picks the job up where it was saved and adds the results
      const retried = claimed(saved[2].result as Record<string, unknown>);
      await sut.step(retried, 'claim', now);

      expect(createRepository.publish).toHaveBeenCalled();
      expect(mocks.notification.create).toHaveBeenCalled();
      expect(mocks.frameleafCloudMl.cancelJob).not.toHaveBeenCalled();
    });

    it('adds nothing and ends declined when every photo is refused', async () => {
      mocks.frameleafCloudMl.getUploads.mockResolvedValue([target('p1', 'image/jpeg'), target('p2', 'image/jpeg')]);
      await confirm(restyle());
      document = {
        schema: 'frameleaf.restyle/v1',
        model: { sku: RESTYLE, rev: REV },
        items: [
          { photo: 'p1', status: 'refused', refusal: { reason: 'content-policy', message: 'Not allowed' } },
          { photo: 'p2', status: 'refused', refusal: { reason: 'content-policy', message: 'Not allowed' } },
        ],
      };
      mocks.frameleafCloudMl.getJobView.mockResolvedValue({
        notModified: false,
        data: completed(RESTYLE, [{ outputId: 'result', contentType: 'application/json' }]),
        etag: '"e2"',
        retryAfterSeconds: null,
      });

      await sut.step(following(), 'claim', now);

      expect(createRepository.publish).not.toHaveBeenCalled();
      expect(mocks.mediaOperation.fail).toHaveBeenCalledWith(
        OPERATION_ID,
        'claim',
        expect.objectContaining({ errorCode: 'cloud_create_refused', error: expect.stringContaining('No money') }),
        { retry: false },
      );
    });
  });

  it('reserves a running Create job’s whole confirmed total toward the monthly cap', () => {
    const running = {
      status: MediaOperationStatus.Rendering,
      remoteJobId: JOB_ID,
      result: {},
      holdUsd: 0,
      createTotalUsd: 2,
      settledUsd: null,
    };
    expect(cloudMlJobSpentUsd([running, running, running])).toBe(6);
    expect(cloudMlJobSpentUsd([{ ...running, settledUsd: 0.4 }])).toBe(0.4);
  });

  it('names results after their original', () => {
    expect(cloudCreateLabel({ kind: 'restyle', style: 'watercolour' })).toBe('Watercolour');
    expect(cloudCreateFileName('Glacier creek.jpg', { kind: 'restyle', style: 'watercolour' })).toBe(
      'Glacier creek (Watercolour).jpg',
    );
    expect(cloudCreateFileName('Glacier creek.heic', { kind: 'animate', movement: 'gentle' })).toBe(
      'Glacier creek (Gentle clip).mp4',
    );
  });

  describe(CloudCreateService.name, () => {
    const row = (overrides: Record<string, unknown> = {}) => ({
      id: OPERATION_ID,
      ownerId: 'owner-1',
      status: 'completed',
      progress: 100,
      createdAt: now,
      error: null,
      errorCode: null,
      snapshot: {},
      result: {},
      ...overrides,
    });

    it('never lists a result the caller cannot see', async () => {
      await confirm(restyle());
      const snapshot = created!.snapshot;
      const result = {
        ...confirmed(),
        phase: 'finished',
        create: {
          items: [
            { inputId: 'p1', status: 'done', resultAssetId: 'result-1', refusal: null },
            { inputId: 'p2', status: 'done', resultAssetId: 'result-2', refusal: null },
          ],
        },
      };
      createRepository.getForAsset.mockResolvedValue([row({ snapshot, result })]);
      mocks.access.asset.checkOwnerAccess.mockImplementation((_userId, ids) =>
        Promise.resolve(new Set([...ids].filter((id) => id !== 'result-2'))),
      );

      const creations = await createService.getForAsset(owner, creek.id);

      expect(creations.madeFrom).toBeNull();
      expect(creations.results).toEqual([
        expect.objectContaining({ assetId: 'result-1', sourceAssetId: creek.id, label: 'Watercolour' }),
      ]);
    });

    const listed = async (overrides: { locked?: string[]; hidden?: string[] }) => {
      await confirm(restyle());
      const result = {
        ...confirmed(),
        phase: 'finished',
        cost: {
          outcome: 'charged',
          totalUsd: 0.2,
          heldUsd: 0,
          releasedUsd: 0,
          note: 'Results delivered',
          settledAt: now.toISOString(),
          lines: [],
        },
        create: {
          items: [
            { inputId: 'p1', status: 'done', resultAssetId: 'result-1', refusal: null },
            { inputId: 'p2', status: 'done', resultAssetId: 'result-2', refusal: null },
          ],
        },
      };
      createRepository.getForAsset.mockResolvedValue([row({ snapshot: created!.snapshot, result })]);
      createRepository.getAssets.mockImplementation((ids: string[]) =>
        Promise.resolve(
          new Map(
            ids.map((id) => [
              id,
              {
                id,
                ownerId: 'owner-1',
                originalFileName: `${id}.jpg`,
                locked: overrides.locked?.includes(id) ?? false,
                trashed: false,
              },
            ]),
          ),
        ),
      );
      mocks.access.asset.checkOwnerAccess.mockImplementation((_userId, ids) =>
        Promise.resolve(new Set([...ids].filter((id) => !overrides.hidden?.includes(id)))),
      );
    };

    it('lists a Locked result only in its owner’s unlocked session', async () => {
      await listed({ locked: ['result-2'] });

      expect((await createService.getForAsset(owner, lake.id)).results).toEqual([]);
      const unlocked = { ...owner, session: { hasElevatedPermission: true } } as unknown as AuthDto;
      expect((await createService.getForAsset(unlocked, lake.id)).results).toEqual([
        expect.objectContaining({ assetId: 'result-2' }),
      ]);
    });

    it('names no Locked original in an ordinary session', async () => {
      await listed({ locked: [creek.id] });

      const made = await createService.getForAsset(owner, 'result-1');

      expect(made.madeFrom).toMatchObject({ assetId: 'result-1', sourceAssetId: null, chargedUsd: null });
      expect(made.madeFrom).not.toHaveProperty('sourceFileName');
    });

    it('gives the original and the price of a result only to a caller who can see the original', async () => {
      await listed({ hidden: [creek.id] });

      const made = await createService.getForAsset(owner, 'result-1');

      expect(made.madeFrom).toMatchObject({ sourceAssetId: null, chargedUsd: null });
    });

    it('gives the requester the original and the price of a result', async () => {
      await listed({});
      expect((await createService.getForAsset(owner, 'result-1')).madeFrom).toMatchObject({
        sourceAssetId: creek.id,
        chargedUsd: 0.1,
      });
    });

    it('shows a job’s Locked original and result only in the owner’s unlocked session', async () => {
      await listed({ locked: [creek.id, 'result-1'] });
      createRepository.getOne.mockImplementation(async () => (await createRepository.getForAsset(creek.id, []))[0]);

      const job = await createService.getJob(owner, OPERATION_ID);

      expect(job.sourceAssetIds).toEqual([lake.id]);
      expect(job.items).toEqual([
        expect.objectContaining({ sourceAssetId: null, resultAssetId: null }),
        expect.objectContaining({ sourceAssetId: lake.id, resultAssetId: 'result-2' }),
      ]);
      expect(job).not.toHaveProperty('sourceFileName');
      const unlocked = { ...owner, session: { hasElevatedPermission: true } } as unknown as AuthDto;
      expect((await createService.getJob(unlocked, OPERATION_ID)).items).toEqual([
        expect.objectContaining({ sourceAssetId: creek.id, resultAssetId: 'result-1' }),
        expect.objectContaining({ sourceAssetId: lake.id, resultAssetId: 'result-2' }),
      ]);
    });

    it('reads the caller’s, owner’s and partner-shared Create jobs', async () => {
      await listed({});
      await createService.getForAsset(owner, creek.id);
      expect(createRepository.getForAsset).toHaveBeenCalledWith(creek.id, ['owner-1', 'owner-1'], 'owner-1');
    });

    it('discards only a result made with Create, into the trash', async () => {
      createRepository.getForAsset.mockResolvedValue([]);
      await expect(createService.discard(owner, 'other')).rejects.toThrow(BadRequestException);
      expect(mocks.trash.applyReviewed).not.toHaveBeenCalled();
    });
  });
});
