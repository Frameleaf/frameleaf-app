import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defaults } from 'src/config.js';
import {
  FrameleafWorker,
  MediaOperationKind,
  MediaOperationStatus,
  MlAdmissionRefusal,
  MlDestinationKind,
  MlWorkload,
  NotificationLevel,
  NotificationType,
  SystemMetadataKey,
  UserMetadataKey,
} from 'src/enum.js';
import { CloudMlService, WALLET_STEP_UP_MESSAGE } from 'src/services/cloud-ml.service.js';
import { localPinnedIdentity } from 'src/utils/cloud-model-identity.js';
import {
  FrameleafCloudError,
  capabilitiesSchema,
  catalogSchema,
  consentCurrentSchema,
  errorEnvelopeSchema,
  usageSchema,
} from 'src/utils/frameleaf-cloud.js';
import { NOTIFICATION_CATALOGS, type NotificationCatalogs } from 'src/utils/notification-locale.js';
import { cloudContractFixture } from 'test/fixtures/frameleaf-cloud-contracts.js';
import { mlDestinationStub } from 'test/fixtures/ml-destination.stub.js';
import localeFixtures from 'test/fixtures/system-notification-locale.json' with { type: 'json' };
import { ServiceMocks, newTestService } from 'test/utils.js';

/** The identity key's signer (FL-178): the key the ML token is bound to and every proof is signed with. */
const identitySigner = {
  kid: 'kid-1',
  publicJwk: { kty: 'OKP' as const, crv: 'Ed25519' as const, x: 'x' },
  sign: () => 'header.payload.signature',
};

/**
 * FL-183: the gateway's own capabilities.json, with a wallet and two workload IDs this server never
 * serves (a local-only one and an unknown one) so the probe is seen to drop them.
 */
const capabilities = capabilitiesSchema.parse({
  ...cloudContractFixture<Record<string, unknown>>('ml/capabilities.json'),
  workloads: ['descriptions', 'restoration', 'face', 'teleportation'],
  wallet: { balanceUsd: 12, heldUsd: 2, dailyCapUsd: null, spentTodayUsd: 0 },
});

type CatalogFixture = { etag: string | null; models: Array<Record<string, unknown>> };
const catalogFixture = cloudContractFixture<CatalogFixture>('ml/catalog.json');
const restorationFixture = cloudContractFixture<CatalogFixture>('ml/catalog-restoration.json');

/**
 * The gateway's catalog.json plus the faithful restoration model of catalog-restoration.json (FL-181
 * P1: this catalogue confirms a faithful restoration model, but no creative one), Qwen2.5-VL-3B (local
 * only until FL-451, now offered like any other model) and an entry the contract refuses.
 */
const catalog = catalogSchema.parse({
  ...catalogFixture,
  models: [
    ...catalogFixture.models,
    { ...catalogFixture.models[0], sku: 'ms_ZZZZZZZZ', display: { model: 'Qwen2.5-VL-3B-Instruct', gpu: 'Any' } },
    restorationFixture.models.find((model) => model.mode === 'faithful'),
    cloudContractFixture('ml/rejected/catalog-entry-model-id.json'),
  ],
});

const consentCurrent = consentCurrentSchema.parse({
  ...cloudContractFixture<Record<string, unknown>>('ml/consent-current.json'),
  requiredVersion: '2026-10-01.1',
  recordedVersion: '2026-09-25',
  summary: 'Media is processed in the EU region.',
});

describe(CloudMlService.name, () => {
  let sut: CloudMlService;
  let mocks: ServiceMocks;
  let metadata: Map<string, unknown>;

  const allBoth = { descriptions: 'both', upscale: 'both', restoration: 'both', studio: 'both', interpolation: 'both' };
  const configure = ({
    cloudMlEnabled = true,
    url = 'https://cloud.test' as string | null,
    routing = allBoth as Record<string, string>,
    clipModel = undefined as string | undefined,
  } = {}) => {
    mocks.config.getEnv.mockReturnValue({
      ...mocks.config.getEnv(),
      frameleafCloud: { ...mocks.config.getEnv().frameleafCloud, url, identityDir: '/tmp/identity' },
    });
    mocks.systemMetadata.get.mockImplementation((key) =>
      Promise.resolve(
        (key === SystemMetadataKey.SystemConfig
          ? {
              frameleafCloud: { cloudMl: { ...defaults.frameleafCloud.cloudMl, enabled: cloudMlEnabled, routing } },
              ...(clipModel ? { machineLearning: { clip: { modelName: clipModel } } } : {}),
            }
          : (metadata.get(key) ?? null)) as never,
      ),
    );
  };

  const link = () =>
    metadata.set(SystemMetadataKey.FrameleafCloudLink, {
      status: 'linked',
      cloudUrl: 'https://cloud.test',
      instanceId: 'instance-1',
      dataRegion: 'eu',
    });

  beforeEach(() => {
    ({ sut, mocks } = newTestService(CloudMlService));
    metadata = new Map();
    mocks.assetJob.countPhotosWithoutDescription.mockResolvedValue(0);
    mocks.mediaOperation.getOpenCloudDescriptionAssetIds.mockResolvedValue(new Set());
    mocks.systemMetadata.set.mockImplementation((key, value) => {
      metadata.set(key, value);
      return Promise.resolve();
    });
    mocks.systemMetadata.delete.mockImplementation((key) => {
      metadata.delete(key);
      return Promise.resolve();
    });
    mocks.database.withLock.mockImplementation((_lock, callback) => callback() as never);
    mocks.instanceIdentity.loadOrCreate.mockResolvedValue({
      instanceId: 'instance-1',
      kid: 'kid-1',
      publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'x' },
      keyFile: '/tmp/identity/instance-key.pem',
      createdAt: '2026-09-25T00:00:00.000Z',
    });
    mocks.frameleafCloud.discovery.mockResolvedValue({
      version: 1,
      validFor: 3600,
      issuer: 'https://id.cloud.test',
      api: 'https://api.cloud.test',
      ml: { eu: 'https://ml.eu.cloud.test' },
    });
    mocks.instanceIdentity.currentSigner.mockReturnValue(identitySigner);
    mocks.frameleafCloud.accessToken.mockResolvedValue({ accessToken: 'ml-token', signer: identitySigner });
    mocks.frameleafCloudMl.ping.mockResolvedValue();
    mocks.frameleafCloudMl.getCapabilities.mockResolvedValue(capabilities);
    mocks.frameleafCloudMl.getHardware.mockResolvedValue({
      providers: ['CUDAExecutionProvider'],
      cudaDeviceCount: 1,
      preferredAcceleration: 'cuda',
    });
    mocks.frameleafCloudMl.getCatalog.mockResolvedValue(catalog);
    mocks.frameleafCloudMl.getWallet.mockResolvedValue({
      balanceUsd: 12,
      heldUsd: 2,
      dailyCapUsd: null,
      spentTodayUsd: 0,
      topUpUrl: 'https://account.cloud.test/wallet',
      autoTopUp: false,
      settingsUrl: null,
    });
    mocks.frameleafCloudMl.getConsent.mockResolvedValue(consentCurrent);
    mocks.frameleafCloudMl.getUsage.mockResolvedValue({ items: [], refused: 0 });
    mocks.mlDestination.getAll.mockResolvedValue([mlDestinationStub.local]);
    mocks.mlDestination.getSpend.mockResolvedValue(0);
    mocks.mlDestination.applySettlements.mockResolvedValue(0);
    mocks.mlDestination.create.mockImplementation((row) =>
      Promise.resolve({ ...mlDestinationStub.frameleafCloud, ...row, id: 'created' } as never),
    );
    configure();
  });

  describe('probe', () => {
    it('refuses without contacting anything while Frameleaf Cloud processing is turned off', async () => {
      configure({ cloudMlEnabled: false });
      link();

      const probe = await sut.probe();

      expect(probe.reachable).toBe(false);
      expect(probe.cloud?.refusal?.refusal).toBe(MlAdmissionRefusal.CloudUnavailable);
      expect(mocks.frameleafCloud.discovery).not.toHaveBeenCalled();
    });

    it('checks an admission with two gateway requests, leaving the hardware report out (FL-2414)', async () => {
      link();

      const probe = await sut.probe(0, false);

      expect(probe).toMatchObject({ reachable: true, error: null, hardware: { cudaDeviceCount: 1 } });
      expect(mocks.frameleafCloudMl.getCapabilities).toHaveBeenCalledTimes(1);
      expect(mocks.frameleafCloudMl.getCatalog).toHaveBeenCalledTimes(1);
      expect(mocks.frameleafCloudMl.getHardware).not.toHaveBeenCalled();
    });

    it.each(['getCapabilities', 'getCatalog'] as const)('keeps the rate limit %s answered (FL-2414)', async (call) => {
      link();
      const error = new FrameleafCloudError(
        MlAdmissionRefusal.QuotaExceeded,
        429,
        'Too many requests',
        errorEnvelopeSchema.parse({ code: 'rate-limited', retryable: true }),
        null,
        37,
      );
      mocks.frameleafCloudMl[call].mockRejectedValue(error);

      const probe = await sut.probe();

      expect(probe.cloudError).toBe(error);
      expect(probe.cloud?.refusal?.refusal).toBe(MlAdmissionRefusal.QuotaExceeded);
    });

    it('refuses without contacting anything while the server is not linked', async () => {
      const probe = await sut.probe();

      expect(probe).toMatchObject({ reachable: false, error: 'This server is not linked to a Frameleaf account' });
      expect(probe.cloud?.refusal?.refusal).toBe(MlAdmissionRefusal.CloudUnavailable);
      expect(mocks.frameleafCloud.discovery).not.toHaveBeenCalled();
    });

    it('reports what the gateway offers, never unknown work, with the facts admission needs', async () => {
      link();

      const probe = await sut.probe();

      expect(probe.reachable).toBe(true);
      // The catalogue confirms a faithful restoration model but no creative one (FL-181 P1): a
      // restoration mode is only offered once the catalogue names a usable model for it, never on
      // the capability alone.
      expect(probe.workloads).toEqual([MlWorkload.Enrichment, MlWorkload.RestorationFaithful]);
      expect(probe.hardware).toMatchObject({ cudaDeviceCount: 1, torchCudaAvailable: true });
      // FL-183: the catalogue's model identity is the SKU; the entry the contract refuses is never
      // offered, and Qwen2.5-VL-3B is offered like any other model (FL-451)
      expect(probe.cloud).toMatchObject({
        region: 'eu',
        entitled: true,
        consentRequiredVersion: '2026-09-26.1',
        balanceUsd: 12,
        heldUsd: 2,
        limits: { maxInputBytes: 2_147_483_648, maxInputs: 1000, concurrentTimePriced: 2 },
        modelIds: ['ms_K6WT70CS', 'ms_M7QG26PT', 'ms_54S55W7C', 'ms_ZZZZZZZZ', 'ms_YS60DAXB'],
        modelWorkloads: {
          ms_K6WT70CS: MlWorkload.Enrichment,
          ms_M7QG26PT: MlWorkload.Enrichment,
          ms_54S55W7C: MlWorkload.Upscale,
          ms_ZZZZZZZZ: MlWorkload.Enrichment,
          ms_YS60DAXB: MlWorkload.RestorationFaithful,
        },
        refusal: null,
      });
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/catalogue has 1 problem this server does not accept/),
      );
      expect(metadata.get(SystemMetadataKey.FrameleafMlWallet)).toMatchObject({ balanceUsd: 12, heldUsd: 2 });
      expect(mocks.frameleafCloudMl.getCapabilities).toHaveBeenCalledWith({
        url: 'https://ml.eu.cloud.test',
        token: { accessToken: 'ml-token', signer: identitySigner },
        onCloneSuspected: expect.any(Function),
        onRegionMismatch: expect.any(Function),
        onRegionMismatchUnresolved: expect.any(Function),
      });
    });

    it("offers smart search and faces only with a catalogue model that is exactly this server's model (FL-455)", async () => {
      link();
      configure({ clipModel: 'ViT-B-16-SigLIP-384__webli' });
      const [descriptions] = catalogFixture.models;
      const clipIdentity = localPinnedIdentity(MlWorkload.Clip, 'ViT-B-16-SigLIP-384__webli')!;
      const faceIdentity = localPinnedIdentity(MlWorkload.Face, 'buffalo_l')!;
      mocks.frameleafCloudMl.getCapabilities.mockResolvedValue({
        ...capabilities,
        workloads: [...capabilities.workloads, 'clip', 'face'],
      });
      mocks.frameleafCloudMl.getCatalog.mockResolvedValue(
        catalogSchema.parse({
          etag: catalogFixture.etag,
          models: [
            descriptions,
            { ...descriptions, sku: 'ms_C11P0000', workload: 'clip', default: true, identity: clipIdentity },
            // another revision of the face model is never matched
            {
              ...descriptions,
              sku: 'ms_FACE0001',
              workload: 'face',
              default: true,
              identity: { ...faceIdentity, revision: 'e'.repeat(40) },
            },
          ],
        }),
      );

      const probe = await sut.probe();

      expect(probe.workloads).toContain(MlWorkload.Clip);
      expect(probe.workloads).not.toContain(MlWorkload.Face);
      expect(probe.cloud?.localModels).toEqual({ [MlWorkload.Clip]: 'ms_C11P0000' });
    });

    it('does not offer smart search for the default search model, which the release does not pin yet (FL-2376)', async () => {
      link();
      const [descriptions] = catalogFixture.models;
      mocks.frameleafCloudMl.getCapabilities.mockResolvedValue({
        ...capabilities,
        workloads: [...capabilities.workloads, 'clip'],
      });
      mocks.frameleafCloudMl.getCatalog.mockResolvedValue(
        catalogSchema.parse({
          etag: catalogFixture.etag,
          models: [
            descriptions,
            {
              ...descriptions,
              sku: 'ms_C11P0000',
              workload: 'clip',
              default: true,
              identity: localPinnedIdentity(MlWorkload.Clip, 'ViT-B-16-SigLIP-384__webli')!,
            },
          ],
        }),
      );

      const probe = await sut.probe();

      expect(defaults.machineLearning.clip.modelName).toBe('ViT-B-16-SigLIP2__webli');
      expect(localPinnedIdentity(MlWorkload.Clip, defaults.machineLearning.clip.modelName)).toBeNull();
      expect(probe.workloads).not.toContain(MlWorkload.Clip);
      expect(probe.cloud?.localModels).toEqual({});
    });

    it('offers neither while the catalogue lists no smart search or face model, as today (FL-455)', async () => {
      link();
      mocks.frameleafCloudMl.getCapabilities.mockResolvedValue({
        ...capabilities,
        workloads: [...capabilities.workloads, 'clip', 'face'],
      });

      const probe = await sut.probe();

      expect(probe.workloads).not.toContain(MlWorkload.Clip);
      expect(probe.workloads).not.toContain(MlWorkload.Face);
      expect(probe.cloud?.localModels).toEqual({});
    });

    it('serves only the work set to Both or Cloud only in Where each job runs', async () => {
      link();
      configure({ routing: { ...allBoth, restoration: 'local' } });

      const probe = await sut.probe();

      expect(probe.workloads).toEqual([MlWorkload.Enrichment]);
    });

    it("records the catalogue's default per group, and none for a group marking two (FL-183, FC-34)", async () => {
      link();
      const [descriptions, best, upscale] = catalogFixture.models;
      const [faithful, creative] = restorationFixture.models;
      mocks.frameleafCloudMl.getCatalog.mockResolvedValue(
        catalogSchema.parse({
          etag: catalogFixture.etag,
          models: [
            { ...descriptions, default: true },
            best,
            { ...upscale, default: false },
            { ...faithful, default: true },
            { ...creative, default: true },
            { ...creative, sku: 'ms_CRE8TVE2', rev: 'mr_CRE8TVE2CRE8', default: true },
          ],
        }),
      );

      const probe = await sut.probe();

      expect(probe.cloud?.defaultModels).toEqual({
        descriptions: 'ms_K6WT70CS',
        'restoration-faithful': 'ms_YS60DAXB',
      });
      expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringMatching(/catalogue has 1 problem/));
    });

    it('offers both restoration modes once the catalogue confirms a usable model for each (FL-181 P1)', async () => {
      link();
      mocks.frameleafCloudMl.getCatalog.mockResolvedValue(catalogSchema.parse(restorationFixture));

      const probe = await sut.probe();

      expect(probe.workloads).toEqual([
        MlWorkload.Enrichment,
        MlWorkload.RestorationFaithful,
        MlWorkload.RestorationCreative,
      ]);
      expect(probe.cloud?.modelWorkloads).toEqual({
        ms_YS60DAXB: MlWorkload.RestorationFaithful,
        ms_F1SSRED6: MlWorkload.RestorationCreative,
      });
    });

    it('keeps the largest video each restoration model makes, from its catalogue limits (FL-2419)', async () => {
      link();
      const restoration = catalogSchema.parse(restorationFixture);
      mocks.frameleafCloudMl.getCatalog.mockResolvedValue({
        ...restoration,
        models: restoration.models.map((model) =>
          model.mode === 'creative'
            ? { ...model, limits: { ...model.limits, maxOutputWidth: 1920, maxOutputHeight: 1080 } }
            : { ...model, limits: { ...model.limits, maxOutputWidth: 3840, maxOutputHeight: 2160 } },
        ),
      });

      const probe = await sut.probe();

      expect(probe.cloud?.restorationOutputs).toEqual({
        ms_YS60DAXB: { width: 3840, height: 2160 },
        ms_F1SSRED6: { width: 1920, height: 1080 },
      });
    });

    it('never offers a restoration mode the catalogue does not confirm, even if capabilities offers restoration (FL-181 P1)', async () => {
      link();
      const restoration = catalogSchema.parse(restorationFixture);
      mocks.frameleafCloudMl.getCatalog.mockResolvedValue({
        ...restoration,
        models: restoration.models.filter((model) => model.mode !== 'creative'),
      });

      const probe = await sut.probe();

      expect(probe.workloads).toContain(MlWorkload.RestorationFaithful);
      expect(probe.workloads).not.toContain(MlWorkload.RestorationCreative);
    });

    it('offers a restoration mode whose only model has a non-commercial licence (FL-451)', async () => {
      link();
      mocks.frameleafCloudMl.getCatalog.mockResolvedValue(
        catalogSchema.parse({
          ...restorationFixture,
          models: [
            ...restorationFixture.models.filter((model) => model.mode !== 'creative'),
            cloudContractFixture('ml/rejected/catalog-entry-non-commercial-licence.json'),
          ],
        }),
      );

      const probe = await sut.probe();

      expect(probe.workloads).toEqual([
        MlWorkload.Enrichment,
        MlWorkload.RestorationFaithful,
        MlWorkload.RestorationCreative,
      ]);
      expect(probe.cloud?.modelIds).toEqual(['ms_YS60DAXB', 'ms_F1SSRED6']);
    });

    it('reads an expired entitlement as not entitled, so admission refuses it (FL-183)', async () => {
      link();
      mocks.frameleafCloudMl.getCapabilities.mockResolvedValue({
        ...capabilities,
        entitlement: { active: false, state: 'expired', graceUntil: null },
      });

      const probe = await sut.probe();

      expect(probe.cloud?.entitled).toBe(false);
    });

    it('stays entitled during the grace period (capabilities-not-ready.json)', async () => {
      link();
      mocks.frameleafCloudMl.getCapabilities.mockResolvedValue(
        capabilitiesSchema.parse(cloudContractFixture('ml/capabilities-not-ready.json')),
      );

      const probe = await sut.probe();

      expect(probe.cloud).toMatchObject({ entitled: true, consentRecordedVersion: '2026-01-15.1' });
      // an empty capabilities list offers nothing, whatever the catalogue lists
      expect(probe.workloads).toEqual([]);
    });

    it('admits neither restoration mode when the catalogue could not be read (FL-181 P1: never over-admit)', async () => {
      link();
      mocks.frameleafCloudMl.getCatalog.mockRejectedValue(new Error('catalog unavailable'));

      const probe = await sut.probe();

      expect(probe.reachable).toBe(true);
      expect(probe.workloads).toEqual([MlWorkload.Enrichment]);
      expect(probe.cloud?.modelIds).toEqual([]);
    });

    it('keeps the refusal when the gateway answers but refuses (402)', async () => {
      link();
      mocks.frameleafCloudMl.getCapabilities.mockRejectedValue(
        new FrameleafCloudError(MlAdmissionRefusal.WalletInsufficient, 402, 'The AI Wallet is empty'),
      );

      const probe = await sut.probe();

      expect(probe).toMatchObject({ reachable: true, workloads: [], error: 'The AI Wallet is empty' });
      expect(probe.cloud?.refusal).toEqual({
        refusal: MlAdmissionRefusal.WalletInsufficient,
        detail: 'The AI Wallet is empty',
      });
    });

    it('reports an unreachable gateway as unavailable', async () => {
      link();
      mocks.frameleafCloudMl.ping.mockRejectedValue(
        new FrameleafCloudError(MlAdmissionRefusal.CloudUnavailable, null, 'Frameleaf Cloud did not answer'),
      );

      const probe = await sut.probe();

      expect(probe.reachable).toBe(false);
      expect(probe.cloud?.refusal?.refusal).toBe(MlAdmissionRefusal.CloudUnavailable);
    });

    it('reuses a fresh result instead of calling the cloud again', async () => {
      link();
      await sut.probe(10_000);
      await sut.probe(10_000);
      expect(mocks.frameleafCloudMl.getCapabilities).toHaveBeenCalledTimes(1);
    });
  });

  describe('createDestination', () => {
    it('creates the destination with no URL or token, the account region and no consent', async () => {
      link();

      const result = await sut.createDestination({
        name: 'Frameleaf Cloud',
        workloads: [MlWorkload.Enrichment, MlWorkload.RestorationCreative, MlWorkload.Enrichment],
        budgetLimitUsd: 30,
      });

      expect(mocks.mlDestination.create).toHaveBeenCalledWith({
        kind: MlDestinationKind.FrameleafCloud,
        name: 'Frameleaf Cloud',
        url: null,
        authToken: null,
        enabled: true,
        workloads: [MlWorkload.Enrichment, MlWorkload.RestorationCreative],
        budgetLimitUsd: 30,
        maxRuntimeMinutes: null,
        maxUploadBytes: null,
        sharesLibraryHardware: false,
        region: 'eu',
      });
      expect(result).toMatchObject({ url: null, authTokenConfigured: false, consent: { required: true } });
      // Never routed automatically.
      expect(mocks.mlDestination.setRoute).not.toHaveBeenCalled();
    });

    it('refuses local-only work by policy', async () => {
      link();
      await expect(sut.createDestination({ name: 'Cloud', workloads: [MlWorkload.Ocr] })).rejects.toThrow(
        /stays on this network/,
      );
      expect(mocks.mlDestination.create).not.toHaveBeenCalled();
    });

    it('refuses before the server is configured and linked, and refuses a second destination', async () => {
      configure({ url: null });
      await expect(sut.createDestination({ name: 'Cloud', workloads: [MlWorkload.Enrichment] })).rejects.toThrow(
        /not configured/,
      );
      configure();
      await expect(sut.createDestination({ name: 'Cloud', workloads: [MlWorkload.Enrichment] })).rejects.toThrow(
        /not linked/,
      );
      link();
      mocks.mlDestination.getAll.mockResolvedValue([mlDestinationStub.frameleafCloud]);
      await expect(sut.createDestination({ name: 'Cloud', workloads: [MlWorkload.Enrichment] })).rejects.toThrow(
        /already added/,
      );
      expect(mocks.mlDestination.create).not.toHaveBeenCalled();
    });
  });

  describe('getStatus', () => {
    it('says Frameleaf Cloud is not configured without contacting anything', async () => {
      configure({ url: null });

      await expect(sut.getStatus()).resolves.toMatchObject({
        connection: 'not-configured',
        enabled: true,
        destination: null,
        consent: null,
        wallet: null,
      });
      expect(mocks.frameleafCloud.discovery).not.toHaveBeenCalled();
    });

    it('reports the required consent version, flags an outdated consent and reads the wallet', async () => {
      link();
      mocks.mlDestination.getAll.mockResolvedValue([mlDestinationStub.frameleafCloudConsented]);

      const status = await sut.getStatus();

      expect(status).toMatchObject({
        connection: 'ready',
        region: 'eu',
        entitled: true,
        destination: { id: mlDestinationStub.frameleafCloudConsented.id, url: null },
        consent: { requiredVersion: '2026-10-01.1', acceptedVersion: '2026-09-25', outdated: true },
        wallet: { balanceUsd: 12, heldUsd: 2, availableUsd: 10, topUpUrl: 'https://account.cloud.test/wallet' },
      });
      // A read never writes: settlements are applied by the explicit usage refresh only.
      expect(mocks.frameleafCloudMl.getUsage).not.toHaveBeenCalled();
      expect(mocks.mlDestination.applySettlements).not.toHaveBeenCalled();
    });

    describe('waiting work', () => {
      const queue = (items: Array<{ workload: 'clip' | 'face'; ownerId?: string; queuedAt?: string }>) => {
        const list = items.map((item, index) => ({
          assetId: `asset-${index}`,
          ownerId: item.ownerId ?? 'owner',
          workload: item.workload,
          queuedAt: item.queuedAt ?? new Date().toISOString(),
        }));
        const original = mocks.systemMetadata.get.getMockImplementation()!;
        mocks.systemMetadata.get.mockImplementation((key) =>
          key === SystemMetadataKey.FrameleafCloudLibraryQueue
            ? (Promise.resolve({ items: list }) as never)
            : original(key),
        );
      };
      const routedToCloud = (localModels: Record<string, string> | undefined) => {
        const destination = {
          ...mlDestinationStub.frameleafCloudConsented,
          lastProbeCloud: { ...mlDestinationStub.frameleafCloudConsented.lastProbeCloud, localModels },
        };
        mocks.mlDestination.getRoute.mockResolvedValue({ destinationId: destination.id } as never);
        mocks.mlDestination.getById.mockResolvedValue(destination as never);
      };

      it('says when the next batch goes, from the oldest photo waiting for it', async () => {
        link();
        const queuedAt = new Date(Date.now() - 4 * 60 * 1000).toISOString();
        queue([{ workload: 'clip', queuedAt }, { workload: 'clip' }]);
        routedToCloud({ clip: 'sku-clip', face: 'sku-face' });

        const { waiting } = await sut.getStatus();

        expect(waiting.smartSearch.photos).toBe(2);
        expect(waiting.smartSearch.noMatchingModel).toBe(0);
        expect(Date.parse(waiting.smartSearch.nextBatchAt!)).toBe(Date.parse(queuedAt) + 10 * 60 * 1000);
        expect(waiting.faces).toEqual({ photos: 0, nextBatchAt: null, noMatchingModel: 0 });
      });

      it('sends a batch of 50 at the next pass, however new the photos are', async () => {
        link();
        queue(Array.from({ length: 50 }, () => ({ workload: 'face' as const })));
        routedToCloud({ face: 'sku-face' });
        const before = Date.now();

        const { waiting } = await sut.getStatus();

        expect(waiting.faces.photos).toBe(50);
        expect(Date.parse(waiting.faces.nextBatchAt!)).toBeLessThanOrEqual(before + 2000);
      });

      it('separates work Frameleaf Cloud has no matching model for', async () => {
        link();
        queue([{ workload: 'clip' }, { workload: 'face' }]);
        routedToCloud({ clip: 'sku-clip' });

        const { waiting } = await sut.getStatus();

        expect(waiting.smartSearch.photos).toBe(1);
        expect(waiting.faces).toEqual({ photos: 0, nextBatchAt: null, noMatchingModel: 1 });
      });

      it('counts everything queued as held while processing is turned off', async () => {
        configure({ cloudMlEnabled: false });
        queue([{ workload: 'clip' }, { workload: 'face' }, { workload: 'face' }]);

        const { waiting } = await sut.getStatus();

        expect(waiting.queuedWhileOff).toBe(3);
        expect(waiting.smartSearch.photos).toBe(0);
        expect(mocks.mlDestination.getRoute).not.toHaveBeenCalled();
      });

      it('does not count photos that go back to their own jobs because the work moved', async () => {
        link();
        queue([{ workload: 'clip' }]);
        mocks.mlDestination.getRoute.mockResolvedValue(undefined as never);

        expect((await sut.getStatus()).waiting.smartSearch).toEqual({
          photos: 0,
          nextBatchAt: null,
          noMatchingModel: 0,
        });
      });

      it('counts descriptions waiting for a backfill only when automatic descriptions are off', async () => {
        link();
        mocks.mlDestination.getAll.mockResolvedValue([mlDestinationStub.frameleafCloudConsented]);
        mocks.assetJob.countPhotosWithoutDescription.mockResolvedValue(340);
        mocks.mediaOperation.getOpenCloudDescriptionAssetIds.mockResolvedValue(new Set(['in-a-batch']));

        expect((await sut.getStatus()).waiting.descriptionsForBackfill).toBe(339);
        expect(mocks.assetJob.countPhotosWithoutDescription).toHaveBeenCalledWith(5000);
      });
    });

    it('never flags a consent accepted at or above the required version as outdated (FC-62)', async () => {
      link();
      mocks.mlDestination.getAll.mockResolvedValue([
        { ...mlDestinationStub.frameleafCloudConsented, consentVersion: '2026-10-02.1' },
      ]);
      await expect(sut.getStatus()).resolves.toMatchObject({ consent: { outdated: false } });
    });

    it('reads the consent terms for the chosen features from Frameleaf Cloud each time (FC-62)', async () => {
      link();
      await expect(sut.getConsentTerms({ identityNames: true })).resolves.toEqual({
        requiredVersion: consentCurrent.requiredVersion,
        recordedVersion: consentCurrent.recordedVersion,
        summary: consentCurrent.summary,
        textSha256: consentCurrent.textSha256,
        documentUrl: consentCurrent.documentUrl,
      });
      await sut.getConsentTerms({});
      expect(mocks.frameleafCloudMl.getConsent.mock.calls.map(([, features]) => features)).toEqual([
        { identityNames: true, medicalSignals: false },
        { identityNames: false, medicalSignals: false },
      ]);
    });

    it('shows the top-up link only when the cloud returned one', async () => {
      link();
      mocks.frameleafCloudMl.getWallet.mockResolvedValue({
        balanceUsd: 1,
        heldUsd: 0,
        dailyCapUsd: null,
        spentTodayUsd: 0,
        topUpUrl: null,
        settingsUrl: null,
        autoTopUp: false,
      });

      await expect(sut.getStatus()).resolves.toMatchObject({ wallet: { topUpUrl: null } });
    });
  });

  describe('catalogue, wallet and usage', () => {
    it('lists the models the cloud offers by SKU and revision (never the refused ones)', async () => {
      link();
      const result = await sut.getCatalog();

      // FL-183: `id` is the model SKU, `fingerprint` its revision, `name` the label; prices are per second
      expect(result.models.map((model) => model.id)).toEqual([
        'ms_K6WT70CS',
        'ms_M7QG26PT',
        'ms_54S55W7C',
        'ms_ZZZZZZZZ',
        'ms_YS60DAXB',
      ]);
      expect(result.models[1]).toEqual({
        id: 'ms_M7QG26PT',
        workload: MlWorkload.Enrichment,
        group: 'descriptions',
        name: 'Descriptions · Best (fallback)',
        modelName: 'Qwen2.5-VL-72B AWQ',
        localModel: null,
        description: 'Qwen2.5-VL-72B AWQ, H200-class, 141 GB. Start fee 0.1 USD per worker. Built with Qwen',
        fingerprint: 'mr_68JDMAM8444M',
        pricingUnit: 'second',
        priceUsd: 0.004583,
        rank: 5,
        isDefault: false,
      });
      expect(result.models[3]).toMatchObject({ id: 'ms_ZZZZZZZZ', workload: MlWorkload.Enrichment });
      expect(result.models[4]).toMatchObject({
        id: 'ms_YS60DAXB',
        workload: MlWorkload.RestorationFaithful,
        description: 'RealBasicVSR, L40S-class, 48 GB. Start fee 0.1 USD per worker',
        fingerprint: 'mr_4H8QZ2N7C1TX',
      });
    });

    it("names a search or faces entry's own model, and no local model for other work", async () => {
      link();
      const clipIdentity = localPinnedIdentity(MlWorkload.Clip, 'ViT-B-16-SigLIP-384__webli')!;
      const [descriptions] = catalogFixture.models;
      mocks.frameleafCloudMl.getCatalog.mockResolvedValue(
        catalogSchema.parse({
          ...catalogFixture,
          models: [descriptions, { ...descriptions, sku: 'ms_C11P0000', workload: 'clip', identity: clipIdentity }],
        }),
      );

      const result = await sut.getCatalog();

      const { model } = descriptions.display as { model: string };
      expect(result.models.map(({ modelName, localModel }) => [modelName, localModel])).toEqual([
        [model, null],
        [model, 'ViT-B-16-SigLIP-384__webli'],
      ]);
    });

    it("marks the catalogue's default per group, and never lists a voice-over model Studio can't run (FL-186, FL-2358)", async () => {
      link();
      mocks.frameleafCloudMl.getCatalog.mockResolvedValue(
        catalogSchema.parse({
          ...catalogFixture,
          models: [
            { ...catalogFixture.models[0], default: true },
            catalogFixture.models[1],
            { ...catalogFixture.models[2], sku: 'ms_TTS00001', workload: 'tts', default: true },
          ],
        }),
      );

      const result = await sut.getCatalog();

      expect(result.models.map((model) => [model.id, model.workload, model.group, model.isDefault])).toEqual([
        ['ms_K6WT70CS', MlWorkload.Enrichment, 'descriptions', true],
        ['ms_M7QG26PT', MlWorkload.Enrichment, 'descriptions', false],
      ]);
    });

    it('lists the chosen model of every group, null where the catalogue default is used (FL-186)', async () => {
      mocks.mlDestination.getCloudModelChoices.mockResolvedValue([
        { modelGroup: 'transcription', modelId: 'ms_STT00001', updatedAt: new Date() },
        // FL-2358: a voice-over choice stored earlier is no longer listed: voice-over never runs on the cloud
        { modelGroup: 'tts', modelId: 'ms_TTS00001', updatedAt: new Date() },
      ]);

      await expect(sut.getModelChoices()).resolves.toEqual({
        choices: [
          { group: 'descriptions', modelId: null },
          { group: 'upscale', modelId: null },
          { group: 'restoration-faithful', modelId: null },
          { group: 'restoration-creative', modelId: null },
          { group: 'interpolation', modelId: null },
          { group: 'transcription', modelId: 'ms_STT00001' },
        ],
      });
    });

    it('chooses a model only for exactly its catalogue group, and clears a choice with null (FL-186)', async () => {
      link();
      mocks.frameleafCloudMl.getCatalog.mockResolvedValue(
        catalogSchema.parse({
          ...catalogFixture,
          models: [
            ...restorationFixture.models,
            { ...catalogFixture.models[2], sku: 'ms_TTS00001', workload: 'tts' },
            { ...catalogFixture.models[2], sku: 'ms_STT00001', workload: 'transcription' },
          ],
        }),
      );
      mocks.mlDestination.getCloudModelChoices.mockResolvedValue([]);
      mocks.mlDestination.setCloudModelChoice.mockResolvedValue();
      mocks.mlDestination.clearCloudModelChoice.mockResolvedValue();

      await sut.setModelChoice('restoration-creative', { modelId: 'ms_F1SSRED6' });
      expect(mocks.mlDestination.setCloudModelChoice).toHaveBeenCalledWith('restoration-creative', 'ms_F1SSRED6');
      await sut.setModelChoice('transcription', { modelId: 'ms_STT00001' });
      expect(mocks.mlDestination.setCloudModelChoice).toHaveBeenLastCalledWith('transcription', 'ms_STT00001');

      // the other restoration mode, and a restoration model for transcription, are refused
      await expect(sut.setModelChoice('restoration-creative', { modelId: 'ms_YS60DAXB' })).rejects.toThrow(
        'The model ms_YS60DAXB does not run restoration-creative in the Frameleaf Cloud catalogue',
      );
      await expect(sut.setModelChoice('transcription', { modelId: 'ms_YS60DAXB' })).rejects.toThrow(
        'The model ms_YS60DAXB does not run transcription in the Frameleaf Cloud catalogue',
      );
      // FL-2358: a voice-over model is never offered, so it can't be chosen for any group
      await expect(sut.setModelChoice('tts', { modelId: 'ms_TTS00001' })).rejects.toThrow(
        /not in the Frameleaf Cloud catalogue/,
      );
      await expect(sut.setModelChoice('descriptions', { modelId: 'ms_GONE0001' })).rejects.toThrow(
        /not in the Frameleaf Cloud catalogue/,
      );
      expect(mocks.mlDestination.setCloudModelChoice).toHaveBeenCalledTimes(2);

      await sut.setModelChoice('transcription', { modelId: null });
      expect(mocks.mlDestination.clearCloudModelChoice).toHaveBeenCalledWith('transcription');
    });

    it('stores each model group of the catalogue with the check, for admission (FL-186)', async () => {
      link();
      mocks.frameleafCloudMl.getCatalog.mockResolvedValue(catalogSchema.parse(restorationFixture));

      const probe = await sut.probe();

      expect(probe.cloud?.modelGroups).toEqual({
        ms_YS60DAXB: 'restoration-faithful',
        ms_F1SSRED6: 'restoration-creative',
      });
    });

    it('assigns each restoration model of catalog-restoration.json to the app workload its own mode names (FL-181)', async () => {
      link();
      mocks.frameleafCloudMl.getCatalog.mockResolvedValue(
        catalogSchema.parse({
          ...restorationFixture,
          // the cloud never publishes a restoration model without a mode; the contract refuses one
          models: [
            ...restorationFixture.models,
            cloudContractFixture('ml/rejected/catalog-entry-restoration-without-mode.json'),
          ],
        }),
      );

      const result = await sut.getCatalog();

      expect(result.models.map((model) => [model.id, model.workload])).toEqual([
        ['ms_YS60DAXB', MlWorkload.RestorationFaithful],
        ['ms_F1SSRED6', MlWorkload.RestorationCreative],
      ]);
    });

    it('refuses the wallet while the server is not linked', async () => {
      await expect(sut.getWallet()).rejects.toBeInstanceOf(BadRequestException);
    });

    it('applies the settlements of usage.json to the accounting rows of their jobs', async () => {
      link();
      mocks.frameleafCloudMl.getUsage.mockResolvedValue(usageSchema.parse(cloudContractFixture('ml/usage.json')));
      mocks.mlDestination.applySettlements.mockResolvedValue(1);

      await expect(sut.reconcileUsage()).resolves.toEqual({ settled: 1 });
      expect(mocks.mlDestination.applySettlements).toHaveBeenCalledWith([
        { cloudJobId: '0192f1b0-1a2b-7c3d-8e4f-5a6b7c8d9e0f', costUsd: 0.0244, credits: null },
      ]);
    });

    it('applies every good settlement when one usage item is refused, and logs the refused one (FL-183)', async () => {
      link();
      const [item] = cloudContractFixture<{ items: Array<Record<string, unknown>> }>('ml/usage.json').items;
      const second = { ...item, jobId: '0192f1b0-1a2b-7c3d-8e4f-5a6b7c8d9e10', clientRef: null, settledUsd: 1.5 };
      const [leaky] = cloudContractFixture<{ items: unknown[] }>('ml/rejected/usage-model-id.json').items;
      mocks.frameleafCloudMl.getUsage.mockResolvedValue(usageSchema.parse({ items: [item, leaky, second] }));
      mocks.mlDestination.applySettlements.mockResolvedValue(2);

      await expect(sut.reconcileUsage()).resolves.toEqual({ settled: 2 });
      expect(mocks.mlDestination.applySettlements).toHaveBeenCalledWith([
        { cloudJobId: '0192f1b0-1a2b-7c3d-8e4f-5a6b7c8d9e0f', costUsd: 0.0244, credits: null },
        { cloudJobId: '0192f1b0-1a2b-7c3d-8e4f-5a6b7c8d9e10', costUsd: 1.5, credits: null },
      ]);
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/reported 1 usage item this server does not/),
      );
    });

    it('applies nothing when the cloud refuses to answer the usage report as the contract says', async () => {
      link();
      mocks.frameleafCloudMl.getUsage.mockRejectedValue(
        new FrameleafCloudError(
          MlAdmissionRefusal.CloudUnavailable,
          200,
          'Frameleaf Cloud sent a response this server does not understand',
        ),
      );

      await expect(sut.reconcileUsage()).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.mlDestination.applySettlements).not.toHaveBeenCalled();
    });
  });

  describe('updateWallet', () => {
    it('changes the daily cap and automatic top-up on the account and caches the answer', async () => {
      link();
      mocks.frameleafCloudMl.updateWallet.mockResolvedValue({
        balanceUsd: 12,
        heldUsd: 2,
        dailyCapUsd: 40,
        spentTodayUsd: 0,
        topUpUrl: null,
        autoTopUp: true,
        settingsUrl: null,
      });

      await expect(sut.updateWallet({ dailyCapUsd: 40, autoTopUp: true })).resolves.toMatchObject({
        dailyCapUsd: 40,
        autoTopUp: true,
        availableUsd: 10,
      });
      expect(mocks.frameleafCloudMl.updateWallet).toHaveBeenCalledWith(expect.anything(), {
        dailyCapUsd: 40,
        autoTopUp: true,
      });
      expect(metadata.get(SystemMetadataKey.FrameleafMlWallet)).toMatchObject({ dailyCapUsd: 40, autoTopUp: true });
    });

    it('refuses an empty change and refuses while the server is not linked', async () => {
      link();
      await expect(sut.updateWallet({})).rejects.toBeInstanceOf(BadRequestException);
      metadata.clear();
      await expect(sut.updateWallet({ autoTopUp: true })).rejects.toBeInstanceOf(BadRequestException);
    });

    describe('an increase the account owner has to confirm (FL-177, as-built decision #22)', () => {
      const stepUp = (url: string) =>
        new FrameleafCloudError(MlAdmissionRefusal.ConsentMissing, 403, 'Confirm this in your account.', {
          code: 'step-up-required',
          message: 'Confirm this in your account.',
          retryable: false,
          refusal: null,
          detail: null,
          data: { url },
          requestId: 'req_01J8ZK3M4N5P6Q7R',
        });

      it('answers 403 and keeps the account-app page the cloud named for the wallet links', async () => {
        link();
        await sut.getWallet();
        mocks.frameleafCloudMl.updateWallet.mockRejectedValue(stepUp('https://account.cloud.test/wallet/settings'));

        await expect(sut.updateWallet({ dailyCapUsd: 200 })).rejects.toBeInstanceOf(ForbiddenException);
        await expect(sut.updateWallet({ autoTopUp: true })).rejects.toThrow(WALLET_STEP_UP_MESSAGE);
        await expect(sut.updateWallet({ autoTopUp: true })).rejects.toMatchObject({
          response: { code: 'step-up-required', statusCode: 403 },
        });
        expect(metadata.get(SystemMetadataKey.FrameleafMlWallet)).toMatchObject({
          settingsUrl: 'https://account.cloud.test/wallet/settings',
        });
        // a later read without the address keeps it
        await expect(sut.getWallet()).resolves.toMatchObject({
          settingsUrl: 'https://account.cloud.test/wallet/settings',
        });
      });

      it('never keeps an account address outside the configured cloud', async () => {
        link();
        await sut.getWallet();
        mocks.frameleafCloudMl.updateWallet.mockRejectedValue(stepUp('https://account.attacker.example/wallet'));
        await expect(sut.updateWallet({ dailyCapUsd: 200 })).rejects.toBeInstanceOf(ForbiddenException);
        expect(metadata.get(SystemMetadataKey.FrameleafMlWallet)).toMatchObject({ settingsUrl: null });

        mocks.frameleafCloudMl.getWallet.mockResolvedValue({
          balanceUsd: 12,
          heldUsd: 2,
          dailyCapUsd: null,
          spentTodayUsd: 0,
          topUpUrl: null,
          autoTopUp: false,
          settingsUrl: 'https://account.attacker.example/wallet',
        });
        await expect(sut.getWallet()).resolves.toMatchObject({ settingsUrl: null });
      });

      it('reads the account-app page from the wallet when the cloud names it there', async () => {
        link();
        mocks.frameleafCloudMl.getWallet.mockResolvedValue({
          balanceUsd: 12,
          heldUsd: 2,
          dailyCapUsd: 20,
          spentTodayUsd: 0,
          topUpUrl: null,
          autoTopUp: false,
          settingsUrl: 'https://account.cloud.test/wallet/settings',
        });
        await expect(sut.getWallet()).resolves.toMatchObject({
          settingsUrl: 'https://account.cloud.test/wallet/settings',
        });
      });

      it('passes any other refusal on as before', async () => {
        link();
        mocks.frameleafCloudMl.updateWallet.mockRejectedValue(
          new FrameleafCloudError(MlAdmissionRefusal.CloudUnavailable, 503, 'Frameleaf Cloud did not answer'),
        );
        await expect(sut.updateWallet({ dailyCapUsd: 5 })).rejects.toBeInstanceOf(BadRequestException);
      });
    });
  });

  describe('getSettlements', () => {
    it('lists nothing before the destination is added', async () => {
      await expect(sut.getSettlements()).resolves.toEqual({ items: [] });
      expect(mocks.mlDestination.getSettlements).not.toHaveBeenCalled();
    });

    it("lists the destination's settled charges without contacting the cloud", async () => {
      mocks.mlDestination.getAll.mockResolvedValue([mlDestinationStub.local, mlDestinationStub.frameleafCloud]);
      mocks.mediaOperation.listRecentCloudMlJobs.mockResolvedValue([]);
      mocks.mlDestination.getSettlements.mockResolvedValue([
        {
          cloudJobId: 'job-1',
          workload: MlWorkload.Enrichment,
          jobName: 'ImageDescription',
          outcome: 'success',
          costUsd: 0.42,
          credits: 42,
          startedAt: new Date('2026-09-25T09:59:00Z'),
          finishedAt: new Date('2026-09-25T10:00:00Z'),
        },
      ] as never);

      await expect(sut.getSettlements()).resolves.toEqual({
        items: [
          {
            cloudJobId: 'job-1',
            workload: MlWorkload.Enrichment,
            jobName: 'ImageDescription',
            succeeded: true,
            outcome: 'succeeded',
            settled: true,
            costUsd: 0.42,
            credits: 42,
            finishedAt: '2026-09-25T10:00:00.000Z',
            modelSku: null,
            modelName: null,
            computeSku: null,
            gpuSeconds: null,
            workers: null,
            estimateUsd: null,
          },
        ],
      });
      expect(mocks.mlDestination.getSettlements).toHaveBeenCalledWith(mlDestinationStub.frameleafCloud.id, 50);
      // Not linked: the local rows stand on their own and nothing is asked of the cloud.
      expect(mocks.frameleafCloudMl.getUsage).not.toHaveBeenCalled();

      link();
      mocks.frameleafCloudMl.getUsage.mockResolvedValue({
        items: [
          {
            jobId: 'job-1',
            clientRef: null,
            settledUsd: 0.42,
            credits: 42,
            settledAt: '2026-09-25T10:00:00Z',
            modelSku: 'ms_01J8ZK3M4N5P6Q7R',
            computeSku: 'cs_01J8ZK3M4N5P6Q7R',
            gpuSeconds: 312,
            workers: 1,
            estimateUsd: 0.5,
          },
        ],
        refused: 0,
      });
      await expect(sut.getSettlements()).resolves.toMatchObject({
        items: [
          {
            cloudJobId: 'job-1',
            modelSku: 'ms_01J8ZK3M4N5P6Q7R',
            computeSku: 'cs_01J8ZK3M4N5P6Q7R',
            gpuSeconds: 312,
            workers: 1,
            estimateUsd: 0.5,
          },
        ],
      });
    });
    describe('a cloud job this server sent (FL-2360)', () => {
      const snapshot = {
        version: 1,
        purpose: 'restoration',
        stage: 'preview',
        restorationId: 'restoration-1',
        assetId: 'asset-1',
        ownerId: 'owner-1',
        sourceChecksumHex: 'a'.repeat(64),
        sourceType: 'image',
        destinationId: mlDestinationStub.frameleafCloud.id,
        workload: 'upscale',
        appWorkload: MlWorkload.Upscale,
        model: { sku: 'ms_enhance_standard', rev: '1', label: 'Enhance · Standard' },
        request: {},
        inputs: [{ inputId: 'source', contentType: 'image/jpeg', bytes: 1, sha256: 'b'.repeat(64), path: '/tmp/in' }],
        workDir: '/tmp/work',
        beforePath: null,
        output: { width: 10, height: 10 },
        durationSeconds: null,
        approved: {
          estimateId: 'estimate-1',
          p50Usd: 0.12,
          p90Usd: 0.2,
          holdUsd: 0.3,
          startupUsd: 0,
          minimumUsd: 0,
          startFeeUsd: 0,
          perSecondUsd: 0,
          plannedWorkers: 1,
          coldStartSeconds: 0,
          runSeconds: 1,
          basis: 'modelled',
        },
        consent: {
          version: '2026-09-26.1',
          textSha256: null,
          acknowledgeDataLeaves: true,
          acceptedBy: 'owner-1',
          acceptedAt: '2026-12-22T00:00:00.000Z',
        },
      };
      const job = (id: string, status: MediaOperationStatus, finishedAt: string | null) =>
        ({
          id,
          kind: MediaOperationKind.CloudMlJob,
          status,
          snapshot,
          result: {},
          remoteJobId: `cloud-${id}`,
          createdAt: new Date('2026-12-23T03:00:11Z'),
          finishedAt: finishedAt ? new Date(finishedAt) : null,
        }) as never;

      it('says how each job ended and when, with its model and estimate, cancelled ones included', async () => {
        mocks.mlDestination.getAll.mockResolvedValue([mlDestinationStub.frameleafCloud]);
        mocks.mediaOperation.listRecentCloudMlJobs.mockResolvedValue([
          job('enhance', MediaOperationStatus.Cancelled, '2026-12-23T03:29:00Z'),
          job('restore', MediaOperationStatus.Cancelled, '2026-12-23T03:36:00Z'),
          job('running', MediaOperationStatus.Rendering, null),
        ]);
        // the accounting row of the first is written when Cloud admits it, and settled at nothing
        mocks.mlDestination.getSettlements.mockResolvedValue([
          {
            cloudJobId: 'cloud-enhance',
            workload: MlWorkload.Upscale,
            jobName: MediaOperationKind.CloudMlJob,
            outcome: 'success',
            costUsd: 0,
            credits: null,
            startedAt: new Date('2026-12-23T03:00:16Z'),
            finishedAt: new Date('2026-12-23T03:00:16Z'),
          },
          // a job still running is not listed as a $0 success when Frameleaf Cloud reports it early
          {
            cloudJobId: 'cloud-running',
            workload: MlWorkload.Upscale,
            jobName: MediaOperationKind.CloudMlJob,
            outcome: 'success',
            costUsd: 0,
            credits: null,
            startedAt: new Date('2026-12-23T03:39:00Z'),
            finishedAt: new Date('2026-12-23T03:39:00Z'),
          },
        ] as never);

        const { items } = await sut.getSettlements();

        expect(items).toHaveLength(2);
        expect(items[0]).toMatchObject({
          cloudJobId: 'cloud-restore',
          outcome: 'cancelled',
          succeeded: false,
          settled: false,
          finishedAt: '2026-12-23T03:36:00.000Z',
        });
        expect(items[1]).toMatchObject({
          cloudJobId: 'cloud-enhance',
          workload: MlWorkload.Upscale,
          outcome: 'cancelled',
          succeeded: false,
          settled: true,
          costUsd: 0,
          finishedAt: '2026-12-23T03:29:00.000Z',
          modelSku: 'ms_enhance_standard',
          modelName: 'Enhance · Standard',
          estimateUsd: 0.12,
        });
      });
    });
  });

  describe('turning cloud processing off (FL-168)', () => {
    const config = (enabled: boolean) =>
      ({
        ...defaults,
        frameleafCloud: { ...defaults.frameleafCloud, cloudMl: { ...defaults.frameleafCloud.cloudMl, enabled } },
      }) as typeof defaults;

    it('cancels every unfinished cloud job, description batch and library batch, once each', async () => {
      mocks.mediaOperation.listUnfinishedOfKinds.mockResolvedValue([
        {
          id: 'job-queued',
          ownerId: 'user-1',
          kind: MediaOperationKind.CloudMlJob,
          status: MediaOperationStatus.Queued,
        },
        {
          id: 'batch-running',
          ownerId: 'admin-1',
          kind: MediaOperationKind.CloudDescriptionBatch,
          status: MediaOperationStatus.Preparing,
        },
        {
          id: 'job-cancelling',
          ownerId: 'user-2',
          kind: MediaOperationKind.CloudMlJob,
          status: MediaOperationStatus.Cancelling,
        },
      ]);
      mocks.mediaOperation.requestCancel.mockResolvedValue({ id: 'x' } as never);

      await sut.onConfigUpdate({ oldConfig: config(true), newConfig: config(false) });

      expect(mocks.mediaOperation.listUnfinishedOfKinds).toHaveBeenCalledWith([
        MediaOperationKind.CloudMlJob,
        MediaOperationKind.CloudDescriptionBatch,
        MediaOperationKind.CloudLibraryBatch,
      ]);
      expect(mocks.mediaOperation.requestCancel).toHaveBeenCalledTimes(2);
      expect(mocks.mediaOperation.requestCancel).toHaveBeenCalledWith('job-queued', 'user-1');
      expect(mocks.mediaOperation.requestCancel).toHaveBeenCalledWith('batch-running', 'admin-1');
    });

    it('does nothing when processing stays on, stays off or is turned on', async () => {
      await sut.onConfigUpdate({ oldConfig: config(true), newConfig: config(true) });
      await sut.onConfigUpdate({ oldConfig: config(false), newConfig: config(false) });
      await sut.onConfigUpdate({ oldConfig: config(false), newConfig: config(true) });
      expect(mocks.mediaOperation.listUnfinishedOfKinds).not.toHaveBeenCalled();
      expect(mocks.mediaOperation.requestCancel).not.toHaveBeenCalled();
    });
  });

  describe('bootstrap', () => {
    it('registers the cloud check and tells every administrator once about removed destinations', async () => {
      (mocks.config.getWorker as ReturnType<typeof vi.fn>).mockReturnValue(FrameleafWorker.Api);
      metadata.set(SystemMetadataKey.FrameleafCloudMigrationNotice, {
        removedDestinations: [{ name: 'Cloud GPU', workloads: ['enrichment'] }],
        cancelledOperations: 2,
        revokedRenderWorkers: 1,
        createdAt: '2026-09-25T00:00:00.000Z',
      });
      mocks.user.getList.mockResolvedValue([
        { id: 'admin-1', isAdmin: true, deletedAt: null },
        { id: 'user-1', isAdmin: false, deletedAt: null },
        { id: 'admin-2', isAdmin: true, deletedAt: null },
      ] as never);
      mocks.notification.create.mockResolvedValue({} as never);

      await sut.onBootstrap();

      expect(mocks.machineLearning.setCloudProber).toHaveBeenCalledWith(expect.any(Function));
      expect(mocks.notification.create).toHaveBeenCalledTimes(2);
      const [notice] = mocks.notification.create.mock.calls[0];
      expect(notice).toMatchObject({
        userId: 'admin-1',
        type: NotificationType.SystemMessage,
        level: NotificationLevel.Warning,
        title: 'Cloud processing moved to Frameleaf Cloud',
      });
      expect(notice.description).toContain('Cloud GPU was removed');
      expect(notice.description).toContain('not sent anywhere else');
      expect(notice.description).toContain('2 unfinished jobs stopped');
      expect(notice.description).not.toMatch(/runpod/i);
      expect(metadata.has(SystemMetadataKey.FrameleafCloudMigrationNotice)).toBe(false);
    });

    it('renders the notice in each administrator’s language, sentence by sentence (FL-406)', async () => {
      (mocks.config.getWorker as ReturnType<typeof vi.fn>).mockReturnValue(FrameleafWorker.Api);
      metadata.set(SystemMetadataKey.FrameleafCloudMigrationNotice, {
        removedDestinations: [
          { name: 'Cloud GPU', workloads: ['enrichment'] },
          { name: 'Lab', workloads: ['smartSearch'] },
        ],
        cancelledOperations: 1,
        revokedRenderWorkers: 3,
        createdAt: '2026-09-25T00:00:00.000Z',
      });
      mocks.user.getList.mockResolvedValue([
        { id: 'admin-1', isAdmin: true, deletedAt: null },
        { id: 'admin-2', isAdmin: true, deletedAt: null },
      ] as never);
      mocks.user.getMetadata.mockImplementation((userId: string) =>
        Promise.resolve(
          userId === 'admin-1'
            ? [{ key: UserMetadataKey.Preferences, value: { notifications: { locale: 'en-XA' } } }]
            : [],
        ),
      );
      mocks.notification.create.mockResolvedValue({} as never);
      NOTIFICATION_CATALOGS['en-XA'] = (localeFixtures.catalogs as NotificationCatalogs)['en-XA'];
      try {
        await sut.onBootstrap();
      } finally {
        delete NOTIFICATION_CATALOGS['en-XA'];
      }

      const [[translated], [english]] = mocks.notification.create.mock.calls;
      expect(translated).toMatchObject({
        userId: 'admin-1',
        title: '[Fixture Cloud processing moved to Frameleaf Cloud]',
        description:
          '[Fixture The cloud processing destinations Cloud GPU, Lab were removed: Frameleaf Cloud replaces the previous cloud processing service. The work that used it is not sent anywhere else. Choose a new place for it in Where work runs, or add Frameleaf Cloud.] [Fixture 1 unfinished job stopped and can be started again.] [Fixture 3 render workers were signed out.]',
      });
      expect(english).toMatchObject({
        userId: 'admin-2',
        title: 'Cloud processing moved to Frameleaf Cloud',
        description:
          'The cloud processing destinations Cloud GPU, Lab were removed: Frameleaf Cloud replaces the previous cloud processing service. The work that used it is not sent anywhere else. Choose a new place for it in Where work runs, or add Frameleaf Cloud. 1 unfinished job stopped and can be started again. 3 render workers were signed out.',
      });
    });

    it('sends nothing when there is no notice or on another worker', async () => {
      (mocks.config.getWorker as ReturnType<typeof vi.fn>).mockReturnValue(FrameleafWorker.Microservices);
      metadata.set(SystemMetadataKey.FrameleafCloudMigrationNotice, {
        removedDestinations: [],
        cancelledOperations: 1,
        createdAt: '2026-09-25T00:00:00.000Z',
      });
      await sut.onBootstrap();
      (mocks.config.getWorker as ReturnType<typeof vi.fn>).mockReturnValue(FrameleafWorker.Api);
      metadata.delete(SystemMetadataKey.FrameleafCloudMigrationNotice);
      await sut.onBootstrap();

      expect(mocks.notification.create).not.toHaveBeenCalled();
    });
  });
});
