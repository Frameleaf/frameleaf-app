import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedRenderWorker } from 'src/repositories/render-worker.repository.js';
import { defaults } from 'src/config.js';
import { AssetRestorationMode } from 'src/dtos/asset-restoration.dto.js';
import { MlCapabilitiesResponseDto } from 'src/dtos/ml-destination.dto.js';
import {
  RESTORATION_PROTOCOL,
  RestorationDynamicRange,
  RestorationModelState,
} from 'src/dtos/restoration-inference.dto.js';
import {
  DEFAULT_ML_PROCESSING_ORDER,
  FrameleafWorker,
  MediaOperationDestination,
  MediaOperationKind,
  MlAdmissionRefusal,
  MlDestinationHealth,
  MlDestinationKind,
  MlProcessingSource,
  MlProcessingSourceState,
  MlWorkload,
  RenderWorkerStatus,
  SystemMetadataKey,
} from 'src/enum.js';
import { FRAMELEAF_CLOUD_ENDPOINT } from 'src/repositories/machine-learning.repository.js';
import { ML_URL_REMOVED_SUMMARY, MlDestinationService } from 'src/services/ml-destination.service.js';
import { BUNDLED_RENDER_WORKER_APPROVAL, pairedDesktopRenderWorkerApproval } from 'src/utils/bundled-render-worker.js';
import { clearConfigCache } from 'src/utils/config.js';
import { FrameleafCloudError, errorEnvelopeSchema } from 'src/utils/frameleaf-cloud.js';
import { MlDestinationRefusedError } from 'src/utils/ml-destination.js';
import { STUDIO_ENGINE_REVISION, STUDIO_ENGINE_SOURCE } from 'src/utils/studio-commands.generated.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { cloudContractFixture } from 'test/fixtures/frameleaf-cloud-contracts.js';
import { withSyntheticGpuBudget } from 'test/fixtures/gpu-working-budget.stub.js';
import { mlDestinationStub, mlProbeStub } from 'test/fixtures/ml-destination.stub.js';
import { previewWorkerCapabilities, previewWorkerStub } from 'test/fixtures/studio-preview-worker.stub.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

/** The identity key's signer (FL-178): the key the ML token is bound to and every proof is signed with. */
const identitySigner = {
  kid: 'kid-1',
  publicJwk: { kty: 'OKP' as const, crv: 'Ed25519' as const, x: 'x' },
  sign: () => 'header.payload.signature',
};

describe(MlDestinationService.name, () => {
  let sut: MlDestinationService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(MlDestinationService));
    mocks.mlDestination.getAll.mockResolvedValue([mlDestinationStub.local, mlDestinationStub.frameleafCloud]);
    mocks.mlDestination.getRoutes.mockResolvedValue([
      { workload: MlWorkload.Face, destinationId: mlDestinationStub.local.id, modelId: null, updatedAt: new Date() },
    ]);
    mocks.mlDestination.getThroughput.mockResolvedValue({ sampleCount: 0, bytesSent: 0, durationMs: 0, spentUsd: 0 });
    // Like the database, an update leaves a column alone when the patch leaves it undefined.
    mocks.mlDestination.update.mockImplementation((id, patch) =>
      Promise.resolve({
        ...(id === mlDestinationStub.frameleafCloud.id ? mlDestinationStub.frameleafCloud : mlDestinationStub.local),
        ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)),
      } as never),
    );
    mocks.mlDestination.setRoute.mockResolvedValue();
    mocks.mlDestination.setDefaultRoute.mockResolvedValue(true);
    mocks.mlDestination.getRouteStates.mockResolvedValue([
      { workload: MlWorkload.Face, destinationId: mlDestinationStub.local.id, origin: 'legacy', revisionId: null },
    ]);
    mocks.mlDestination.clearRoute.mockResolvedValue();
    mocks.mlDestination.setCloudMlSettings.mockReturnValue();
    mocks.mlDestination.getProcessingOrder.mockResolvedValue({
      order: [...DEFAULT_ML_PROCESSING_ORDER],
      overrides: {},
    });
    mocks.mlDestination.setProcessingOrder.mockResolvedValue();
    mocks.mlDestination.restoreDefaultRoute.mockResolvedValue();
    mocks.mlDestination.getDesktopCounts.mockResolvedValue({ approved: 0, ready: 0 });
    mocks.mlDestination.getCloudModelChoices.mockResolvedValue([]);
    mocks.mlDestination.create.mockImplementation((row) =>
      Promise.resolve({ ...mlDestinationStub.local, ...row, id: 'created' } as never),
    );
    mocks.renderWorker.listLiveSessions.mockResolvedValue([]);
  });

  describe('bootstrap', () => {
    beforeEach(() => {
      mocks.mlDestination.getRouteStates.mockResolvedValue([]);
    });
    it('creates a local destination for each configured ML URL and routes unrouted library workloads to the first', async () => {
      mocks.mlDestination.getByUrl.mockResolvedValue(undefined);
      mocks.mlDestination.getAll.mockResolvedValue([]);
      mocks.mlDestination.getStoredRoute.mockResolvedValue(undefined);
      (mocks.config.getWorker as ReturnType<typeof vi.fn>).mockReturnValue(FrameleafWorker.Microservices);

      await sut.onConfigInit({
        newConfig: {
          ...defaults,
          machineLearning: {
            ...defaults.machineLearning,
            urls: ['http://frameleaf-machine-learning:3003'],
            availabilityChecks: { ...defaults.machineLearning.availabilityChecks, enabled: false },
          },
        },
      } as never);

      expect(mocks.mlDestination.create).toHaveBeenCalledTimes(1);
      expect(mocks.mlDestination.create).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: MlDestinationKind.Local,
          url: 'http://frameleaf-machine-learning:3003',
          workloads: [
            MlWorkload.Face,
            MlWorkload.Clip,
            MlWorkload.Ocr,
            MlWorkload.Enrichment,
            MlWorkload.PetRecognition,
          ],
        }),
      );
      expect(mocks.mlDestination.setDefaultRoute).toHaveBeenCalledTimes(5);
      for (const workload of [
        MlWorkload.Face,
        MlWorkload.Clip,
        MlWorkload.Ocr,
        MlWorkload.Enrichment,
        MlWorkload.PetRecognition,
      ]) {
        expect(mocks.mlDestination.setDefaultRoute).toHaveBeenCalledWith(workload, 'created');
      }
    });

    it('allows pet recognition on this server’s existing local destination as it routes it there (FL-58)', async () => {
      mocks.mlDestination.getByUrl.mockResolvedValue(mlDestinationStub.local);
      mocks.mlDestination.getStoredRoute.mockImplementation((workload) =>
        Promise.resolve(
          workload === MlWorkload.PetRecognition
            ? undefined
            : { workload, destinationId: mlDestinationStub.local.id, modelId: null, updatedAt: new Date() },
        ),
      );
      (mocks.config.getWorker as ReturnType<typeof vi.fn>).mockReturnValue(FrameleafWorker.Microservices);

      await sut.onConfigInit({
        newConfig: {
          ...defaults,
          machineLearning: {
            ...defaults.machineLearning,
            availabilityChecks: { ...defaults.machineLearning.availabilityChecks, enabled: false },
          },
        },
      } as never);

      expect(mocks.mlDestination.update).toHaveBeenCalledWith(mlDestinationStub.local.id, {
        workloads: [...mlDestinationStub.local.workloads, MlWorkload.PetRecognition],
      });
      expect(mocks.mlDestination.setDefaultRoute).toHaveBeenCalledTimes(1);
      expect(mocks.mlDestination.setDefaultRoute).toHaveBeenCalledWith(
        MlWorkload.PetRecognition,
        mlDestinationStub.local.id,
      );
    });

    it('keeps an explicit unrouted choice without expanding the local workload allow-list', async () => {
      mocks.mlDestination.getByUrl.mockResolvedValue(mlDestinationStub.local);
      mocks.mlDestination.getStoredRoute.mockImplementation((workload) =>
        Promise.resolve(
          workload === MlWorkload.PetRecognition
            ? undefined
            : { workload, destinationId: mlDestinationStub.local.id, modelId: null, updatedAt: new Date() },
        ),
      );
      mocks.mlDestination.getRouteStates.mockResolvedValue([
        { workload: MlWorkload.PetRecognition, destinationId: null, origin: 'pinned', revisionId: 'fixture-revision' },
      ]);
      (mocks.config.getWorker as ReturnType<typeof vi.fn>).mockReturnValue(FrameleafWorker.Microservices);
      await sut.onConfigInit({
        newConfig: {
          ...defaults,
          machineLearning: {
            ...defaults.machineLearning,
            availabilityChecks: { ...defaults.machineLearning.availabilityChecks, enabled: false },
          },
        },
      } as never);
      expect(mocks.mlDestination.update).not.toHaveBeenCalled();
      expect(mocks.mlDestination.setDefaultRoute).not.toHaveBeenCalled();
      expect(mocks.mlDestination.setRoute).not.toHaveBeenCalled();
    });

    it('never creates a cloud destination or routes restoration and Studio work on its own', async () => {
      mocks.mlDestination.getByUrl.mockResolvedValue(mlDestinationStub.local);
      mocks.mlDestination.getStoredRoute.mockResolvedValue(undefined);
      (mocks.config.getWorker as ReturnType<typeof vi.fn>).mockReturnValue(FrameleafWorker.Microservices);

      await sut.onConfigInit({
        newConfig: {
          ...defaults,
          machineLearning: {
            ...defaults.machineLearning,
            availabilityChecks: { ...defaults.machineLearning.availabilityChecks, enabled: false },
          },
        },
      } as never);

      expect(mocks.mlDestination.create).not.toHaveBeenCalled();
      const routed = mocks.mlDestination.setDefaultRoute.mock.calls.map(([workload]) => workload);
      expect(routed).not.toContain(MlWorkload.RestorationFaithful);
      expect(routed).not.toContain(MlWorkload.RestorationCreative);
      expect(routed).not.toContain(MlWorkload.StudioAi);
    });

    const bootWith = (urls: string[]) =>
      sut.onConfigInit({
        newConfig: {
          ...defaults,
          machineLearning: {
            ...defaults.machineLearning,
            urls,
            availabilityChecks: { ...defaults.machineLearning.availabilityChecks, enabled: false },
          },
        },
      } as never);

    it('turns off the local destination whose URL left the list, keeping its routes so work is refused (FL-72)', async () => {
      const second = { ...mlDestinationStub.local, id: 'ml-destination-second', url: 'http://second:3003' };
      mocks.mlDestination.getAll.mockResolvedValue([mlDestinationStub.local, second, mlDestinationStub.lan]);
      mocks.mlDestination.getByUrl.mockResolvedValue(mlDestinationStub.local);
      mocks.mlDestination.getStoredRoute.mockResolvedValue({
        workload: MlWorkload.Face,
        destinationId: second.id,
        modelId: null,
        updatedAt: new Date(),
      });
      (mocks.config.getWorker as ReturnType<typeof vi.fn>).mockReturnValue(FrameleafWorker.Microservices);

      await bootWith(['http://frameleaf-machine-learning:3003']);

      expect(mocks.mlDestination.update).toHaveBeenCalledTimes(1);
      expect(mocks.mlDestination.update).toHaveBeenCalledWith(second.id, { enabled: false });
      expect(mocks.mlDestination.recordProbe).toHaveBeenCalledWith(
        second.id,
        expect.objectContaining({ summary: ML_URL_REMOVED_SUMMARY, health: MlDestinationHealth.Unhealthy }),
      );
      // Routes are never rewritten to another endpoint.
      expect(mocks.mlDestination.setDefaultRoute).not.toHaveBeenCalled();
      expect(mocks.mlDestination.setRoute).not.toHaveBeenCalled();
      expect(mocks.mlDestination.clearRoute).not.toHaveBeenCalled();
    });

    it('turns a destination back on when its URL returns, but not one an administrator turned off', async () => {
      const removed = { ...mlDestinationStub.local, enabled: false, lastProbeSummary: ML_URL_REMOVED_SUMMARY };
      mocks.mlDestination.getAll.mockResolvedValue([removed]);
      mocks.mlDestination.getByUrl.mockResolvedValue(removed);
      mocks.mlDestination.getStoredRoute.mockResolvedValue({
        workload: MlWorkload.Face,
        destinationId: removed.id,
        modelId: null,
        updatedAt: new Date(),
      });
      (mocks.config.getWorker as ReturnType<typeof vi.fn>).mockReturnValue(FrameleafWorker.Microservices);

      await bootWith(['http://frameleaf-machine-learning:3003']);
      expect(mocks.mlDestination.update).toHaveBeenCalledWith(removed.id, { enabled: true });

      vi.clearAllMocks();
      const adminOff = { ...mlDestinationStub.local, enabled: false, lastProbeSummary: 'Serves face' };
      mocks.mlDestination.getAll.mockResolvedValue([adminOff]);
      mocks.mlDestination.getByUrl.mockResolvedValue(adminOff);
      mocks.mlDestination.getStoredRoute.mockResolvedValue({
        workload: MlWorkload.Face,
        destinationId: adminOff.id,
        modelId: null,
        updatedAt: new Date(),
      });

      await bootWith(['http://frameleaf-machine-learning:3003']);
      expect(mocks.mlDestination.update).not.toHaveBeenCalled();
    });

    it('keeps a removed destination off when an administrator turned it off before its URL returned', async () => {
      const removed = { ...mlDestinationStub.local, enabled: false, lastProbeSummary: ML_URL_REMOVED_SUMMARY };
      mocks.mlDestination.getById.mockResolvedValue(removed);
      mocks.mlDestination.update.mockResolvedValue(removed);

      await sut.update(removed.id, { enabled: false });

      expect(mocks.mlDestination.recordProbe).toHaveBeenCalledWith(
        removed.id,
        expect.objectContaining({ summary: null, health: MlDestinationHealth.Unknown }),
      );

      vi.clearAllMocks();
      const adminOff = { ...removed, lastProbeSummary: null };
      mocks.mlDestination.getAll.mockResolvedValue([adminOff]);
      mocks.mlDestination.getByUrl.mockResolvedValue(adminOff);
      mocks.mlDestination.getStoredRoute.mockResolvedValue({
        workload: MlWorkload.Face,
        destinationId: adminOff.id,
        modelId: null,
        updatedAt: new Date(),
      });
      (mocks.config.getWorker as ReturnType<typeof vi.fn>).mockReturnValue(FrameleafWorker.Microservices);

      await bootWith(['http://frameleaf-machine-learning:3003']);
      expect(mocks.mlDestination.update).not.toHaveBeenCalled();
    });

    it('turns the same destination back on when its URL returns spelled differently', async () => {
      const removed = { ...mlDestinationStub.local, enabled: false, lastProbeSummary: ML_URL_REMOVED_SUMMARY };
      mocks.mlDestination.getAll.mockResolvedValue([removed]);
      mocks.mlDestination.getByUrl.mockResolvedValue(undefined);
      mocks.mlDestination.update.mockResolvedValue({ ...removed, enabled: true });
      mocks.mlDestination.getStoredRoute.mockResolvedValue({
        workload: MlWorkload.Face,
        destinationId: removed.id,
        modelId: null,
        updatedAt: new Date(),
      });
      (mocks.config.getWorker as ReturnType<typeof vi.fn>).mockReturnValue(FrameleafWorker.Microservices);

      await bootWith(['http://Frameleaf-Machine-Learning:3003/']);

      expect(mocks.mlDestination.update).toHaveBeenCalledWith(removed.id, { enabled: true });
      expect(mocks.mlDestination.create).not.toHaveBeenCalled();
    });

    it('leaves existing routes alone', async () => {
      mocks.mlDestination.getByUrl.mockResolvedValue(mlDestinationStub.local);
      mocks.mlDestination.getStoredRoute.mockResolvedValue({
        workload: MlWorkload.Face,
        destinationId: 'ml-destination-lan',
        modelId: null,
        updatedAt: new Date(),
      });
      (mocks.config.getWorker as ReturnType<typeof vi.fn>).mockReturnValue(FrameleafWorker.Microservices);

      await sut.onConfigInit({
        newConfig: {
          ...defaults,
          machineLearning: {
            ...defaults.machineLearning,
            availabilityChecks: { ...defaults.machineLearning.availabilityChecks, enabled: false },
          },
        },
      } as never);

      expect(mocks.mlDestination.setDefaultRoute).not.toHaveBeenCalled();
      expect(mocks.mlDestination.setRoute).not.toHaveBeenCalled();
    });
  });

  describe('create', () => {
    it('never creates Frameleaf Cloud here: only its own endpoint does (FL-159)', async () => {
      await expect(
        sut.create({
          kind: MlDestinationKind.FrameleafCloud,
          name: 'Frameleaf Cloud',
          workloads: [MlWorkload.Enrichment],
          enabled: true,
        }),
      ).rejects.toThrow(/its own settings section/);
      expect(mocks.mlDestination.create).not.toHaveBeenCalled();
    });

    it('refuses a URL or token on Frameleaf Cloud (FL-159)', async () => {
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.frameleafCloud);
      await expect(
        sut.update(mlDestinationStub.frameleafCloud.id, { url: 'https://elsewhere.example', authToken: 'x' }),
      ).rejects.toThrow(/takes no URL or credential/);
    });

    it('requires a URL for a LAN destination', async () => {
      await expect(
        sut.create({ kind: MlDestinationKind.Lan, name: 'Workshop', workloads: [], enabled: true }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('creates a LAN destination without consent fields and never returns the token', async () => {
      mocks.mlDestination.create.mockResolvedValue({ ...mlDestinationStub.lan, id: 'created' });

      const result = await sut.create({
        kind: MlDestinationKind.Lan,
        name: 'Workshop GPU',
        url: 'https://workshop.lan:3003',
        authToken: 'lan-token',
        workloads: [MlWorkload.Face, MlWorkload.Face],
        enabled: true,
      });

      expect(mocks.mlDestination.create).toHaveBeenCalledWith(
        expect.objectContaining({ authToken: 'lan-token', workloads: [MlWorkload.Face] }),
      );
      expect(result.authTokenConfigured).toBe(true);
      expect(JSON.stringify(result)).not.toContain('lan-token');
      expect(result.consent.required).toBe(false);
    });
  });

  describe('consent', () => {
    const linkCloud = () => {
      mocks.config.getEnv.mockReturnValue({
        ...mocks.config.getEnv(),
        frameleafCloud: {
          ...mocks.config.getEnv().frameleafCloud,
          url: 'https://cloud.test',
          identityDir: '/tmp/identity',
        },
      });
      mocks.systemMetadata.get.mockImplementation((key) =>
        Promise.resolve(
          (key === SystemMetadataKey.FrameleafCloudLink
            ? { status: 'linked', cloudUrl: 'https://cloud.test', instanceId: 'instance-1', dataRegion: 'eu' }
            : null) as never,
        ),
      );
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
        validFor: 86_400,
        issuer: 'https://id.cloud.test',
        api: 'https://api.cloud.test',
        ml: { eu: 'https://ml.eu.cloud.test' },
      });
      mocks.instanceIdentity.currentSigner.mockReturnValue(identitySigner);
      mocks.frameleafCloud.accessToken.mockResolvedValue({ accessToken: 'instance-token', signer: identitySigner });
      mocks.frameleafCloudMl.getConsent.mockResolvedValue({
        requiredVersion: '2026-09-25',
        recordedVersion: null,
        recordedAt: null,
        features: { identityNames: false, medicalSignals: false, ocrAddon: false },
        summary: '',
        textSha256: null,
        documentUrl: null,
      });
      mocks.frameleafCloudMl.recordConsent.mockResolvedValue({
        recordedVersion: '2026-09-25',
        recordedAt: '2026-09-25T04:00:00.000Z',
        features: { identityNames: false, medicalSignals: false, ocrAddon: false },
      });
      mocks.frameleafConsent.record.mockResolvedValue({} as never);
    };

    it('records versioned Frameleaf Cloud consent with Frameleaf Cloud, the fork table and the destination (FL-159)', async () => {
      linkCloud();
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.frameleafCloud);

      const result = await sut.grantConsent(authStub.admin, mlDestinationStub.frameleafCloud.id, {
        acknowledgeMediaLeavesNetwork: true,
        version: '2026-09-25',
        features: {
          identityNames: false,
          medicalSignals: true,
          ocrAddon: false,
          smartSearch: false,
          faceRecognition: false,
        },
      });

      const gateway = {
        url: 'https://ml.eu.cloud.test',
        token: { accessToken: 'instance-token', signer: identitySigner },
        onCloneSuspected: expect.any(Function),
        onRegionMismatch: expect.any(Function),
        onRegionMismatchUnresolved: expect.any(Function),
      };
      expect(mocks.frameleafCloud.accessToken).toHaveBeenCalledWith(
        expect.objectContaining({ issuer: 'https://id.cloud.test' }),
        'instance-1',
        'https://ml.eu.cloud.test',
        identitySigner,
      );
      expect(mocks.frameleafCloudMl.recordConsent).toHaveBeenCalledWith(gateway, {
        version: '2026-09-25',
        features: { identityNames: false, medicalSignals: true, ocrAddon: false },
      });
      expect(mocks.frameleafConsent.record).toHaveBeenCalledWith({
        destinationId: mlDestinationStub.frameleafCloud.id,
        version: '2026-09-25',
        features: { identityNames: false, medicalSignals: true, ocrAddon: false },
        acceptedBy: authStub.admin.user.id,
        cloudRecordedVersion: '2026-09-25',
      });
      expect(mocks.mlDestination.update).toHaveBeenCalledWith(mlDestinationStub.frameleafCloud.id, {
        consentAcknowledgedAt: expect.any(Date),
        consentAcknowledgedBy: authStub.admin.user.id,
        consentVersion: '2026-09-25',
      });
      expect(result.consent.acknowledgedBy).toBe(authStub.admin.user.id);
    });

    it('lets smart search and faces go to Frameleaf Cloud once their own consent is recorded (FL-2356)', async () => {
      linkCloud();
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.frameleafCloud);
      expect(mlDestinationStub.frameleafCloud.workloads).not.toContain(MlWorkload.Clip);

      await sut.grantConsent(authStub.admin, mlDestinationStub.frameleafCloud.id, {
        acknowledgeMediaLeavesNetwork: true,
        version: '2026-09-25',
        features: {
          identityNames: false,
          medicalSignals: false,
          ocrAddon: false,
          smartSearch: true,
          faceRecognition: false,
        },
      });

      expect(mocks.mlDestination.update).toHaveBeenCalledWith(
        mlDestinationStub.frameleafCloud.id,
        expect.objectContaining({ workloads: [...mlDestinationStub.frameleafCloud.workloads, MlWorkload.Clip] }),
      );

      // already listed: the destination's work stays as it is
      mocks.mlDestination.update.mockClear();
      mocks.mlDestination.getById.mockResolvedValue({
        ...mlDestinationStub.frameleafCloud,
        workloads: [...mlDestinationStub.frameleafCloud.workloads, MlWorkload.Clip, MlWorkload.Face],
      });
      await sut.grantConsent(authStub.admin, mlDestinationStub.frameleafCloud.id, {
        acknowledgeMediaLeavesNetwork: true,
        version: '2026-09-25',
        features: {
          identityNames: false,
          medicalSignals: false,
          ocrAddon: false,
          smartSearch: false,
          faceRecognition: true,
        },
      });
      expect(mocks.mlDestination.update).toHaveBeenCalledWith(
        mlDestinationStub.frameleafCloud.id,
        expect.not.objectContaining({ workloads: expect.anything() }),
      );
    });

    it('refuses Frameleaf Cloud consent to an outdated version and records nothing (FL-159)', async () => {
      linkCloud();
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.frameleafCloud);

      await expect(
        sut.grantConsent(authStub.admin, mlDestinationStub.frameleafCloud.id, {
          acknowledgeMediaLeavesNetwork: true,
          version: '2026-01-01',
        }),
      ).rejects.toThrow(/now asks for consent version 2026-09-25/);
      expect(mocks.frameleafCloudMl.recordConsent).not.toHaveBeenCalled();
      expect(mocks.frameleafConsent.record).not.toHaveBeenCalled();
      expect(mocks.mlDestination.update).not.toHaveBeenCalled();
    });

    it('names the version now required when the disclosure changed before the cloud recorded it, and records nothing (FL-183)', async () => {
      linkCloud();
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.frameleafCloud);
      const envelope = errorEnvelopeSchema.parse(cloudContractFixture('errors/consent-version-outdated.json'));
      mocks.frameleafCloudMl.recordConsent.mockRejectedValue(
        new FrameleafCloudError(MlAdmissionRefusal.ConsentVersionOutdated, 403, envelope.message, envelope),
      );

      await expect(
        sut.grantConsent(authStub.admin, mlDestinationStub.frameleafCloud.id, {
          acknowledgeMediaLeavesNetwork: true,
          version: '2026-09-25',
        }),
      ).rejects.toThrow('Frameleaf Cloud now asks for consent version 2026-09-26.1; review it and accept again');
      expect(mocks.frameleafConsent.record).not.toHaveBeenCalled();
      expect(mocks.mlDestination.update).not.toHaveBeenCalled();
    });

    it('reads the terms for the chosen features and records only the text shown, never an older version (FC-62)', async () => {
      linkCloud();
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.frameleafCloud);
      const shown = 'a'.repeat(64);
      mocks.frameleafCloudMl.getConsent.mockResolvedValue({
        requiredVersion: '2026-10-01.2',
        recordedVersion: '2026-09-26.1',
        recordedAt: null,
        features: { identityNames: false, medicalSignals: false, ocrAddon: false },
        summary: '',
        textSha256: 'b'.repeat(64),
        documentUrl: null,
      });
      const features = { identityNames: false, medicalSignals: true, ocrAddon: false };

      // other terms than the ones shown: 409 consent-version-outdated, nothing recorded
      const changed = await sut
        .grantConsent(authStub.admin, mlDestinationStub.frameleafCloud.id, {
          acknowledgeMediaLeavesNetwork: true,
          version: '2026-10-01.2',
          textSha256: shown,
          features: { ...features, smartSearch: false, faceRecognition: false },
        })
        .catch((error: unknown) => error);
      expect(changed).toBeInstanceOf(ConflictException);
      expect((changed as ConflictException).getResponse()).toMatchObject({
        code: 'consent-version-outdated',
        requiredVersion: '2026-10-01.2',
      });
      expect(mocks.frameleafCloudMl.getConsent).toHaveBeenCalledWith(expect.anything(), features);
      expect(mocks.frameleafCloudMl.recordConsent).not.toHaveBeenCalled();

      // a cloud naming a version below the one it has on record is never followed
      mocks.frameleafCloudMl.getConsent.mockResolvedValue({
        requiredVersion: '2026-09-25.1',
        recordedVersion: '2026-09-26.1',
        recordedAt: null,
        features: { identityNames: false, medicalSignals: false, ocrAddon: false },
        summary: '',
        textSha256: null,
        documentUrl: null,
      });
      await expect(
        sut.grantConsent(authStub.admin, mlDestinationStub.frameleafCloud.id, {
          acknowledgeMediaLeavesNetwork: true,
          version: '2026-09-25.1',
          features: { ...features, smartSearch: false, faceRecognition: false },
        }),
      ).rejects.toBeInstanceOf(ConflictException);

      // nor below the version this server already accepted
      mocks.mlDestination.getById.mockResolvedValue({
        ...mlDestinationStub.frameleafCloud,
        consentVersion: '2026-10-01.1',
      });
      await expect(
        sut.grantConsent(authStub.admin, mlDestinationStub.frameleafCloud.id, {
          acknowledgeMediaLeavesNetwork: true,
          version: '2026-09-30.4',
          features: { ...features, smartSearch: false, faceRecognition: false },
        }),
      ).rejects.toThrow(/2026-10-01.1/);
      expect(mocks.frameleafCloudMl.recordConsent).not.toHaveBeenCalled();
      expect(mocks.frameleafConsent.record).not.toHaveBeenCalled();
    });

    it('refuses Frameleaf Cloud consent without a version, or while the server is not linked (FL-159)', async () => {
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.frameleafCloud);
      await expect(
        sut.grantConsent(authStub.admin, mlDestinationStub.frameleafCloud.id, { acknowledgeMediaLeavesNetwork: true }),
      ).rejects.toThrow(/names the version/);
      await expect(
        sut.grantConsent(authStub.admin, mlDestinationStub.frameleafCloud.id, {
          acknowledgeMediaLeavesNetwork: true,
          version: '2026-09-25',
        }),
      ).rejects.toThrow(/not configured/);
      expect(mocks.frameleafCloud.discovery).not.toHaveBeenCalled();
      expect(mocks.mlDestination.update).not.toHaveBeenCalled();
    });

    it('refuses consent on a destination that keeps media on the network', async () => {
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.local);
      await expect(
        sut.grantConsent(authStub.admin, mlDestinationStub.local.id, { acknowledgeMediaLeavesNetwork: true }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses a consent body that is not the literal acknowledgement', async () => {
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.frameleafCloud);
      await expect(
        sut.grantConsent(authStub.admin, mlDestinationStub.frameleafCloud.id, {
          acknowledgeMediaLeavesNetwork: false,
        } as never),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.mlDestination.update).not.toHaveBeenCalled();
    });

    it('withdraws Frameleaf Cloud consent here in one step, then with the cloud (FL-159)', async () => {
      linkCloud();
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.frameleafCloudConsented);
      await sut.revokeConsent(mlDestinationStub.frameleafCloudConsented.id);
      // The consent records and the destination are cleared together by the repository, first.
      expect(mocks.frameleafConsent.revoke).toHaveBeenCalledWith(mlDestinationStub.frameleafCloudConsented.id);
      expect(mocks.frameleafConsent.revoke.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.frameleafCloudMl.revokeConsent.mock.invocationCallOrder[0],
      );
      expect(mocks.frameleafCloudMl.revokeConsent).toHaveBeenCalledWith({
        url: 'https://ml.eu.cloud.test',
        token: { accessToken: 'instance-token', signer: identitySigner },
        onCloneSuspected: expect.any(Function),
        onRegionMismatch: expect.any(Function),
        onRegionMismatchUnresolved: expect.any(Function),
      });
      expect(mocks.mlDestination.update).not.toHaveBeenCalled();
    });

    it('keeps the withdrawal when Frameleaf Cloud does not answer, and logs it (FL-159)', async () => {
      linkCloud();
      mocks.frameleafCloudMl.revokeConsent.mockRejectedValue(
        new FrameleafCloudError(MlAdmissionRefusal.CloudUnavailable, null, 'offline'),
      );
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.frameleafCloudConsented);
      await expect(sut.revokeConsent(mlDestinationStub.frameleafCloudConsented.id)).resolves.toBeDefined();
      expect(mocks.frameleafConsent.revoke).toHaveBeenCalledWith(mlDestinationStub.frameleafCloudConsented.id);
      expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining('was withdrawn on this server only'));
    });

    it('keeps the withdrawal when reaching Frameleaf Cloud fails in any other way (FL-159)', async () => {
      linkCloud();
      mocks.frameleafCloud.discovery.mockRejectedValue(new TypeError('socket hang up'));
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.frameleafCloudConsented);
      await expect(sut.revokeConsent(mlDestinationStub.frameleafCloudConsented.id)).resolves.toBeDefined();
      expect(mocks.frameleafConsent.revoke).toHaveBeenCalledWith(mlDestinationStub.frameleafCloudConsented.id);
      expect(mocks.frameleafCloudMl.revokeConsent).not.toHaveBeenCalled();
    });

    it('propagates a local consent conflict before contacting Frameleaf Cloud (FL-159)', async () => {
      linkCloud();
      mocks.frameleafConsent.revoke.mockRejectedValue(new ConflictException('Local consent update conflict'));
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.frameleafCloudConsented);
      await expect(sut.revokeConsent(mlDestinationStub.frameleafCloudConsented.id)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(mocks.frameleafCloudMl.revokeConsent).not.toHaveBeenCalled();
    });
  });

  describe('setRoute', () => {
    it('refuses routing to a cloud destination without consent', async () => {
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.frameleafCloud);
      await expect(
        sut.setRoute(MlWorkload.Enrichment, { destinationId: mlDestinationStub.frameleafCloud.id }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.mlDestination.setRoute).not.toHaveBeenCalled();
    });

    it('refuses routing a workload the destination does not allow', async () => {
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.local);
      await expect(
        sut.setRoute(MlWorkload.RestorationFaithful, { destinationId: mlDestinationStub.local.id }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('routes to a consented cloud destination and removes a route with null', async () => {
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.frameleafCloudConsented);
      await sut.setRoute(MlWorkload.Enrichment, { destinationId: mlDestinationStub.frameleafCloudConsented.id });
      expect(mocks.mlDestination.setRoute).toHaveBeenCalledWith(
        MlWorkload.Enrichment,
        mlDestinationStub.frameleafCloudConsented.id,
      );

      // FL-456: one place, alone, is the workload's own processing order
      expect(mocks.mlDestination.setProcessingOrder).toHaveBeenCalledWith(MlWorkload.Enrichment, [
        MlProcessingSource.Cloud,
      ]);

      await sut.setRoute(MlWorkload.Enrichment, { destinationId: null });
      expect(mocks.mlDestination.clearRoute).toHaveBeenCalledWith(MlWorkload.Enrichment);
      // nowhere: an empty list keeps the workload off
      expect(mocks.mlDestination.setProcessingOrder).toHaveBeenLastCalledWith(MlWorkload.Enrichment, []);
    });

    it('pins a computer added by address as "your computers" (FL-456)', async () => {
      mocks.mlDestination.getById.mockResolvedValue({ ...mlDestinationStub.lan, workloads: [MlWorkload.Ocr] });
      await sut.setRoute(MlWorkload.Ocr, { destinationId: mlDestinationStub.lan.id });
      expect(mocks.mlDestination.setProcessingOrder).toHaveBeenCalledWith(MlWorkload.Ocr, [
        MlProcessingSource.Desktops,
      ]);
    });

    it("keeps what to do when a computer at home isn't answering with the processing order", async () => {
      mocks.systemMetadata.get.mockResolvedValue(null);
      expect((await sut.getProcessingOrder()).whenUnavailable).toBe('wait');
      await sut.setProcessingOrder({ order: [...DEFAULT_ML_PROCESSING_ORDER], whenUnavailable: 'stop' });
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.MlUnavailableBehaviour, {
        whenUnavailable: 'stop',
      });
    });

    it('says which workloads follow the main processing order (FL-456)', async () => {
      mocks.mlDestination.getProcessingOrder.mockResolvedValue({
        order: [...DEFAULT_ML_PROCESSING_ORDER],
        overrides: { [MlWorkload.Enrichment]: [MlProcessingSource.Cloud] },
      });
      const { routes } = await sut.getRoutes();
      expect(routes.find((route) => route.workload === MlWorkload.Face)?.followsOrder).toBe(true);
      expect(routes.find((route) => route.workload === MlWorkload.Enrichment)?.followsOrder).toBe(false);
    });

    it('moves a route without touching the chosen Frameleaf Cloud model (FL-186)', async () => {
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.frameleafCloudConsented);
      await sut.setRoute(MlWorkload.Enrichment, { destinationId: mlDestinationStub.frameleafCloudConsented.id });
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.local);
      await sut.setRoute(MlWorkload.Enrichment, { destinationId: mlDestinationStub.local.id });

      expect(mocks.mlDestination.setRoute).toHaveBeenLastCalledWith(MlWorkload.Enrichment, mlDestinationStub.local.id);
      // the model choice lives apart from the route: moving the route never reads, sets or clears it
      expect(mocks.mlDestination.getCloudModelChoice).not.toHaveBeenCalled();
      expect(mocks.mlDestination.setCloudModelChoice).not.toHaveBeenCalled();
      expect(mocks.mlDestination.clearCloudModelChoice).not.toHaveBeenCalled();
    });

    it('lists every workload, unrouted ones with a null destination', async () => {
      const { routes } = await sut.getRoutes();
      expect(routes).toHaveLength(Object.values(MlWorkload).length);
      expect(routes.find((route) => route.workload === MlWorkload.Face)?.destinationId).toBe(
        mlDestinationStub.local.id,
      );
      expect(routes.find((route) => route.workload === MlWorkload.StudioAi)?.destinationId).toBeNull();
    });
  });

  describe('processing order (FL-456)', () => {
    it('reads the order, the workloads with their own list and what each place can do now', async () => {
      mocks.mlDestination.getProcessingOrder.mockResolvedValue({
        order: [MlProcessingSource.Local, MlProcessingSource.Desktops, MlProcessingSource.Cloud],
        overrides: { [MlWorkload.Clip]: [MlProcessingSource.Cloud] },
      });
      mocks.mlDestination.getAll.mockResolvedValue([
        { ...mlDestinationStub.local, lastProbeHealth: MlDestinationHealth.Healthy },
        mlDestinationStub.frameleafCloud,
      ]);
      mocks.mlDestination.getDesktopCounts.mockResolvedValue({ approved: 2, ready: 1 });

      const result = await sut.getProcessingOrder();

      expect(result.order).toEqual([MlProcessingSource.Local, MlProcessingSource.Desktops, MlProcessingSource.Cloud]);
      expect(result.workloads).toEqual([{ workload: MlWorkload.Clip, sources: [MlProcessingSource.Cloud] }]);
      expect(result.sources).toEqual([
        { source: MlProcessingSource.Local, state: MlProcessingSourceState.Ready, ready: 1, total: 1 },
        { source: MlProcessingSource.Desktops, state: MlProcessingSourceState.Ready, ready: 1, total: 2 },
        // Frameleaf Cloud processing is off in the default settings
        { source: MlProcessingSource.Cloud, state: MlProcessingSourceState.TurnedOff, ready: 0, total: 1 },
      ]);
    });

    it('saves the main order', async () => {
      const order = [MlProcessingSource.Cloud, MlProcessingSource.Local, MlProcessingSource.Desktops];
      await sut.setProcessingOrder({ order });
      expect(mocks.mlDestination.setProcessingOrder).toHaveBeenCalledWith('default', order);
    });

    it('gives a workload its own list without touching the route this server made', async () => {
      await sut.setWorkloadProcessingOrder(MlWorkload.Enrichment, { sources: [MlProcessingSource.Desktops] });
      expect(mocks.mlDestination.setProcessingOrder).toHaveBeenCalledWith(MlWorkload.Enrichment, [
        MlProcessingSource.Desktops,
      ]);
      expect(mocks.mlDestination.restoreDefaultRoute).not.toHaveBeenCalled();
    });

    it('lets a workload follow the main order again, restoring the route the desktop helpers use', async () => {
      await sut.setWorkloadProcessingOrder(MlWorkload.Face, { sources: null });
      expect(mocks.mlDestination.setProcessingOrder).toHaveBeenCalledWith(MlWorkload.Face, null);
      expect(mocks.mlDestination.restoreDefaultRoute).toHaveBeenCalledWith(MlWorkload.Face);
    });

    it('returns work set to run only on a removed computer to the main order (OPS-06)', async () => {
      mocks.mlDestination.getById.mockResolvedValue({ ...mlDestinationStub.local, id: 'lan' });
      mocks.mlDestination.getRouteStates.mockResolvedValue([
        { workload: MlWorkload.Face, destinationId: 'lan', origin: 'pinned', revisionId: 'r1' },
        { workload: MlWorkload.Clip, destinationId: mlDestinationStub.local.id, origin: 'pinned', revisionId: 'r2' },
        { workload: MlWorkload.Ocr, destinationId: 'lan', origin: 'legacy', revisionId: null },
      ]);
      mocks.mlDestination.delete.mockResolvedValue();

      await sut.delete('lan');

      expect(mocks.mlDestination.delete).toHaveBeenCalledWith('lan');
      expect(mocks.mlDestination.setProcessingOrder).toHaveBeenCalledTimes(1);
      expect(mocks.mlDestination.setProcessingOrder).toHaveBeenCalledWith(MlWorkload.Face, null);
      expect(mocks.mlDestination.restoreDefaultRoute).toHaveBeenCalledTimes(1);
      expect(mocks.mlDestination.restoreDefaultRoute).toHaveBeenCalledWith(MlWorkload.Face);
    });

    it('keeps routing current with the Frameleaf Cloud processing settings', async () => {
      (mocks.config.getWorker as ReturnType<typeof vi.fn>).mockReturnValue(FrameleafWorker.Microservices);
      mocks.mlDestination.getByUrl.mockResolvedValue(mlDestinationStub.local);
      mocks.mlDestination.getRouteStates.mockResolvedValue([]);
      mocks.mlDestination.getStoredRoute.mockResolvedValue(undefined);
      await sut.onConfigUpdate({ newConfig: defaults, oldConfig: defaults } as never);
      expect(mocks.mlDestination.setCloudMlSettings).toHaveBeenCalledWith(defaults.frameleafCloud.cloudMl);
    });
  });

  describe('probe', () => {
    it('records an unresolved local destination as unhealthy without touching the network', async () => {
      mocks.mlDestination.getById.mockResolvedValue({ ...mlDestinationStub.lan, url: null });

      const result = await sut.probe(mlDestinationStub.lan.id);

      expect(result.status).toBe(MlDestinationHealth.Unhealthy);
      expect(mocks.machineLearning.probe).not.toHaveBeenCalled();
      expect(mocks.mlDestination.recordProbe).toHaveBeenCalledWith(
        mlDestinationStub.lan.id,
        expect.objectContaining({ health: MlDestinationHealth.Unhealthy, workloads: null }),
      );
    });

    it('checks Frameleaf Cloud through its delegated check and keeps the cloud facts (FL-159)', async () => {
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.frameleafCloudConsented);
      mocks.machineLearning.probe.mockResolvedValue(mlProbeStub.frameleafCloud);

      const result = await sut.probe(mlDestinationStub.frameleafCloudConsented.id);

      expect(result.status).toBe(MlDestinationHealth.Healthy);
      expect(mocks.machineLearning.probe).toHaveBeenCalledWith(FRAMELEAF_CLOUD_ENDPOINT);
      expect(mocks.machineLearning.getRestorationModels).not.toHaveBeenCalled();
      expect(mocks.mlDestination.recordProbe).toHaveBeenCalledWith(
        mlDestinationStub.frameleafCloudConsented.id,
        expect.objectContaining({ cloud: mlProbeStub.frameleafCloud.cloud }),
        mlDestinationStub.frameleafCloudConsented,
      );
    });

    it('probes a LAN destination with its token and persists the served workloads', async () => {
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.lan);
      mocks.machineLearning.probe.mockResolvedValue(mlProbeStub.restoration);
      mocks.machineLearning.getRestorationModels.mockRejectedValue(new Error('offline'));

      const result = await sut.probe(mlDestinationStub.lan.id);

      expect(mocks.machineLearning.probe).toHaveBeenCalledWith({
        url: mlDestinationStub.lan.url,
        authToken: 'lan-token',
      });
      expect(result.servedWorkloads).toEqual([
        MlWorkload.RestorationFaithful,
        MlWorkload.RestorationCreative,
        MlWorkload.Interpolation,
      ]);
      expect(result.status).toBe(MlDestinationHealth.Healthy);
    });

    it('keeps the acceleration and GPU memory a restoration worker reported (FL-72)', async () => {
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.lan);
      mocks.machineLearning.probe.mockResolvedValue({
        ...mlProbeStub.restoration,
        hardware: {
          providers: [],
          openvinoDeviceIds: [],
          torchCudaAvailable: false,
          cudaDeviceCount: 1,
          preferredAcceleration: 'cuda' as never,
        },
      });
      mocks.machineLearning.getRestorationModels.mockResolvedValue({
        protocol: RESTORATION_PROTOCOL,
        workloads: [MlWorkload.RestorationFaithful],
        models: [],
        gpus: [{ name: 'NVIDIA RTX 4070 Ti SUPER', memoryTotalBytes: 17_171_480_576, driverVersion: '550.54.14' }],
        configurationProblems: [],
        checkedAt: '2026-09-22T12:00:00.000Z',
      });

      await sut.probe(mlDestinationStub.lan.id);

      expect(mocks.mlDestination.recordProbe).toHaveBeenCalledWith(
        mlDestinationStub.lan.id,
        expect.objectContaining({
          latencyMs: 40,
          hardware: {
            preferredAcceleration: 'cuda',
            providers: [],
            cudaDeviceCount: 1,
            gpus: [{ name: 'NVIDIA RTX 4070 Ti SUPER', memoryTotalBytes: 17_171_480_576 }],
          },
        }),
        mlDestinationStub.lan,
      );
    });

    it('keeps the restoration models the worker reported, for the editor to offer (FL-423)', async () => {
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.lan);
      mocks.machineLearning.probe.mockResolvedValue(mlProbeStub.restoration);
      const model = {
        id: 'realbasicvsr-x4',
        family: 'realbasicvsr',
        mode: AssetRestorationMode.Faithful,
        displayName: 'RealBasicVSR x4',
        revision: 'r',
        fingerprint: 'a'.repeat(64),
        state: RestorationModelState.Available,
        reasons: [],
        nativeScale: 4,
        maxInputLongEdge: 1280,
        maxFrames: 300,
        dynamicRanges: [],
        measured: [],
        qualificationId: 'q-1',
      };
      mocks.machineLearning.getRestorationModels.mockResolvedValue({
        protocol: RESTORATION_PROTOCOL,
        workloads: [MlWorkload.RestorationFaithful],
        models: [
          model,
          {
            ...model,
            id: 'seedvr2-3b',
            family: 'seedvr2',
            mode: AssetRestorationMode.Creative,
            displayName: 'SeedVR2 3B',
            state: RestorationModelState.InsufficientVram,
          },
        ],
        gpus: [{ name: 'NVIDIA RTX 4070 Ti SUPER', memoryTotalBytes: 17_171_480_576, driverVersion: '550.54.14' }],
        configurationProblems: [],
        checkedAt: '2026-09-22T12:00:00.000Z',
      });

      await sut.probe(mlDestinationStub.lan.id);

      expect(mocks.mlDestination.recordProbe).toHaveBeenCalledWith(
        mlDestinationStub.lan.id,
        expect.objectContaining({
          hardware: expect.objectContaining({
            restorationModels: [
              {
                id: 'realbasicvsr-x4',
                family: 'realbasicvsr',
                mode: 'faithful',
                name: 'RealBasicVSR x4',
                available: true,
              },
              { id: 'seedvr2-3b', family: 'seedvr2', mode: 'creative', name: 'SeedVR2 3B', available: false },
            ],
          }),
        }),
        mlDestinationStub.lan,
      );
    });

    it('asks only restoration workers for GPUs', async () => {
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.local);
      mocks.machineLearning.probe.mockResolvedValue(mlProbeStub.healthy);

      await sut.probe(mlDestinationStub.local.id);

      expect(mocks.machineLearning.getRestorationModels).not.toHaveBeenCalled();
      expect(mocks.mlDestination.recordProbe).toHaveBeenCalledWith(
        mlDestinationStub.local.id,
        expect.objectContaining({ hardware: null, latencyMs: 12 }),
        mlDestinationStub.local,
      );
    });
  });

  describe('admit', () => {
    it('admits the named destination and returns a measured estimate or null', async () => {
      mocks.mlDestination.getThroughput.mockResolvedValue({
        sampleCount: 3,
        bytesSent: 3000,
        durationMs: 1500,
        spentUsd: 0,
      });

      const result = await sut.admit(mlDestinationStub.local.id, { workload: MlWorkload.Face, jobId: 'job-1' });

      expect(result.destinationId).toBe(mlDestinationStub.local.id);
      expect(result.kind).toBe(MlDestinationKind.Local);
      expect(result.estimate).toEqual({ sampleCount: 3, bytesPerSecond: 2000, windowDays: 30 });
    });

    it('reports no estimate rather than a constant when nothing was measured', async () => {
      const result = await sut.admit(mlDestinationStub.local.id, { workload: MlWorkload.Face });
      expect(result.estimate.bytesPerSecond).toBeNull();
      expect(result.estimate.sampleCount).toBe(0);
    });

    it('refuses instead of answering with another destination', async () => {
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.frameleafCloud);

      const error = await sut
        .admit(mlDestinationStub.frameleafCloud.id, { workload: MlWorkload.Enrichment })
        .catch((error_) => error_);

      expect(error).toBeInstanceOf(MlDestinationRefusedError);
      expect((error as MlDestinationRefusedError).refusal).toBe(MlAdmissionRefusal.ConsentMissing);
    });

    it('returns 404 for an unknown destination', async () => {
      mocks.mlDestination.getById.mockResolvedValue(undefined);
      await expect(sut.admit('missing', { workload: MlWorkload.Face })).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('separate library-analysis and restoration workers (FL-72)', () => {
    it('refuses a destination that would run library analysis and restoration together', async () => {
      await expect(
        sut.create({
          kind: MlDestinationKind.Lan,
          name: 'Everything box',
          url: 'https://gpu.lan:3003',
          workloads: [MlWorkload.Face, MlWorkload.RestorationFaithful],
          enabled: true,
        }),
      ).rejects.toThrow(/not both/);
      expect(mocks.mlDestination.create).not.toHaveBeenCalled();
    });

    it('marks only a restoration worker as sharing hardware with library analysis', async () => {
      await expect(
        sut.create({
          kind: MlDestinationKind.Lan,
          name: 'Study PC',
          url: 'https://study.lan:3003',
          workloads: [MlWorkload.Face],
          enabled: true,
          sharesLibraryHardware: true,
        }),
      ).rejects.toThrow(/Only a restoration worker/);
    });

    it('never marks Frameleaf Cloud as sharing a GPU on this network', async () => {
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.frameleafCloud);
      await expect(sut.update(mlDestinationStub.frameleafCloud.id, { sharesLibraryHardware: true })).rejects.toThrow(
        /cloud worker cannot share/,
      );
    });

    it('still lets an administrator rename or disable a row saved before the rule', async () => {
      const mixed = { ...mlDestinationStub.lan, workloads: [MlWorkload.Face, MlWorkload.RestorationFaithful] };
      mocks.mlDestination.getById.mockResolvedValue(mixed);

      await sut.update(mixed.id, { enabled: false });
      expect(mocks.mlDestination.update).toHaveBeenCalledWith(mixed.id, expect.objectContaining({ enabled: false }));

      await expect(sut.update(mixed.id, { workloads: mixed.workloads })).rejects.toThrow(/not both/);
    });

    it('refuses a restoration route on an endpoint library analysis is routed to', async () => {
      const sameUrl = { ...mlDestinationStub.lan, url: mlDestinationStub.local.url };
      mocks.mlDestination.getById.mockImplementation((id: string) =>
        Promise.resolve(
          id === sameUrl.id ? sameUrl : id === mlDestinationStub.local.id ? mlDestinationStub.local : undefined,
        ),
      );

      await expect(sut.setRoute(MlWorkload.RestorationFaithful, { destinationId: sameUrl.id })).rejects.toThrow(
        /restoration runs only on a separate worker/,
      );
      expect(mocks.mlDestination.setRoute).not.toHaveBeenCalled();
    });

    it('routes restoration to its own worker', async () => {
      mocks.mlDestination.getById.mockImplementation((id: string) =>
        Promise.resolve(id === mlDestinationStub.lan.id ? mlDestinationStub.lan : mlDestinationStub.local),
      );

      await sut.setRoute(MlWorkload.RestorationFaithful, { destinationId: mlDestinationStub.lan.id });

      expect(mocks.mlDestination.setRoute).toHaveBeenCalledWith(
        MlWorkload.RestorationFaithful,
        mlDestinationStub.lan.id,
      );
    });
  });

  describe('getCapabilities', () => {
    beforeEach(() => {
      // Checks made just now: a check older than the freshness window is stale evidence (FL-42).
      vi.useFakeTimers({ now: new Date('2026-09-22T12:05:00.000Z'), toFake: ['Date'] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('says which work is set to Frameleaf Cloud only, and only while Cloud is on', async () => {
      mocks.mlDestination.getAll.mockResolvedValue([mlDestinationStub.local]);
      const cloudOnlyWhen = async (enabled: boolean) => {
        clearConfigCache();
        mocks.systemMetadata.get.mockResolvedValue({
          frameleafCloud: { cloudMl: { enabled, routing: { interpolation: 'cloud' } } },
        } as never);
        return (await sut.getCapabilities()).workloads.find((entry) => entry.workload === MlWorkload.Interpolation)
          ?.cloudOnly;
      };

      await expect(cloudOnlyWhen(true)).resolves.toBe(true);
      await expect(cloudOnlyWhen(false)).resolves.toBe(false);
      clearConfigCache();
    });

    it('does not offer ML work based on a future-dated probe', async () => {
      mocks.mlDestination.getAll.mockResolvedValue([
        { ...mlDestinationStub.local, lastProbeAt: new Date(Date.now() + 1000) },
      ]);

      const result = await sut.getCapabilities();
      const face = result.workloads.find((entry) => entry.workload === MlWorkload.Face)!;

      expect(face.available).toBe(false);
      expect(face.destinations[0]).toMatchObject({ stale: true, available: false });
    });

    it('never counts a stale check as evidence and reports per-destination detail (FL-42)', async () => {
      const lanChecked = {
        ...mlDestinationStub.lan,
        lastProbeHardware: {
          preferredAcceleration: 'cuda',
          providers: [],
          cudaDeviceCount: 1,
          gpus: [{ name: 'RTX', memoryTotalBytes: 12e9 }],
        },
      };
      mocks.mlDestination.getAll.mockResolvedValue([
        { ...lanChecked, lastProbeAt: new Date('2026-09-22T11:00:00.000Z') },
      ]);

      let result = await sut.getCapabilities();
      let faithful = result.workloads.find((entry) => entry.workload === MlWorkload.RestorationFaithful)!;
      expect(faithful.available).toBe(false);
      expect(faithful.destinations[0]).toMatchObject({ stale: true, available: false });

      mocks.mlDestination.getAll.mockResolvedValue([lanChecked]);
      result = await sut.getCapabilities();
      faithful = result.workloads.find((entry) => entry.workload === MlWorkload.RestorationFaithful)!;
      expect(faithful.available).toBe(true);
      expect(faithful.destinations[0]).toMatchObject({
        stale: false,
        leavesNetwork: false,
        acceleration: 'gpu',
        gpuMemoryBytes: 12e9,
        servedWorkloads: [MlWorkload.RestorationFaithful],
        checkedAt: '2026-09-22T12:00:00.000Z',
      });
    });

    it('marks a workload available only when a destination is enabled, consented, allowed, healthy and serving it', async () => {
      mocks.mlDestination.getAll.mockResolvedValue([
        mlDestinationStub.local,
        { ...mlDestinationStub.lan, consentAcknowledgedAt: null },
        mlDestinationStub.frameleafCloud,
      ]);

      const result = await sut.getCapabilities();

      const face = result.workloads.find((entry) => entry.workload === MlWorkload.Face)!;
      expect(face.available).toBe(true);
      expect(face.routedDestinationId).toBe(mlDestinationStub.local.id);
      expect(face.destinations.find((d) => d.id === mlDestinationStub.local.id)?.available).toBe(true);
      // Frameleaf Cloud is not allowed faces here, offers no matching face model and has never been checked healthy.
      expect(face.destinations.find((d) => d.id === mlDestinationStub.frameleafCloud.id)?.available).toBe(false);

      const restoration = result.workloads.find((entry) => entry.workload === MlWorkload.RestorationFaithful)!;
      // The LAN worker allows restoration and its last probe reported it.
      expect(restoration.available).toBe(true);
      expect(restoration.routedDestinationId).toBeNull();
    });

    it('counts Frameleaf Cloud for Studio AI once its speech to text model is chosen, with no voice-over model (FL-186, FL-2358)', async () => {
      const facts = mlDestinationStub.frameleafCloudConsented.lastProbeCloud!;
      const workloads = [MlWorkload.Enrichment, MlWorkload.StudioAi];
      const cloud = {
        ...mlDestinationStub.frameleafCloudConsented,
        workloads,
        lastProbeWorkloads: workloads,
        lastProbeCloud: {
          ...facts,
          defaultModels: {},
          modelIds: [...facts.modelIds, 'studio-words', 'studio-voice'],
          modelGroups: { ...facts.modelGroups, 'studio-words': 'transcription', 'studio-voice': 'tts' },
        },
      };
      mocks.mlDestination.getAll.mockResolvedValue([cloud]);
      mocks.mlDestination.getSpend.mockResolvedValue(0);
      const studioOn = async () => (await sut.getCapabilities()).studio.transcriptionWorker;
      const enrichmentOn = async () =>
        (await sut.getCapabilities()).workloads.find((entry) => entry.workload === MlWorkload.Enrichment)!.available;

      mocks.mlDestination.getCloudModelChoices.mockResolvedValue([
        { modelGroup: 'tts', modelId: 'studio-voice', updatedAt: new Date() },
      ]);
      expect(await studioOn()).toBe(false);
      // no default for descriptions and none chosen: nothing to send
      expect(await enrichmentOn()).toBe(false);

      // FL-2358: voice-over never runs on Frameleaf Cloud, so speech to text alone turns Studio AI on
      mocks.mlDestination.getCloudModelChoices.mockResolvedValue([
        { modelGroup: 'transcription', modelId: 'studio-words', updatedAt: new Date() },
        { modelGroup: 'descriptions', modelId: 'describe-large', updatedAt: new Date() },
      ]);
      expect(await studioOn()).toBe(true);
      expect(await enrichmentOn()).toBe(true);
    });

    it('keeps Frameleaf Cloud unavailable on a check from before model groups until the next check (FL-186)', async () => {
      const workloads = [MlWorkload.Enrichment, MlWorkload.StudioAi];
      const cloud = {
        ...mlDestinationStub.frameleafCloudConsented,
        workloads,
        lastProbeWorkloads: workloads,
        lastProbeCloud: { ...mlDestinationStub.frameleafCloudConsented.lastProbeCloud!, modelGroups: undefined },
      };
      mocks.mlDestination.getAll.mockResolvedValue([cloud]);
      mocks.mlDestination.getCloudModelChoices.mockResolvedValue([
        { modelGroup: 'transcription', modelId: 'studio-words', updatedAt: new Date() },
        { modelGroup: 'tts', modelId: 'studio-voice', updatedAt: new Date() },
      ]);

      const result = await sut.getCapabilities();

      expect(result.studio.transcriptionWorker).toBe(false);
      expect(result.workloads.find((entry) => entry.workload === MlWorkload.Enrichment)!.available).toBe(false);
    });

    describe('render worker (FL-42)', () => {
      const hour = 60 * 60 * 1000;
      const liveSession = (
        worker: Record<string, unknown> = {},
        session: Record<string, unknown> = {},
      ): AuthenticatedRenderWorker => {
        const caps = {
          codecs: (session.codecs ?? ['webcodecs-avc']) as string[],
          formats: (session.formats ?? ['mp4']) as string[],
        };
        return withSyntheticGpuBudget(
          {
            worker: {
              id: '0195e2a0-0000-7000-8000-00000000aaa1',
              name: 'Studio GPU',
              status: RenderWorkerStatus.Active,
              kinds: [
                MediaOperationKind.StudioExport,
                MediaOperationKind.StudioPreview,
                MediaOperationKind.Restoration,
              ],
              gpuMemoryBytes: null,
              maxConcurrentOperations: 1,
              engineDigest: 'sha256:engine',
              conformanceMaxAgeMs: 24 * hour,
              ...worker,
            },
            session: {
              id: 'session-1',
              workerId: '0195e2a0-0000-7000-8000-00000000aaa1',
              scopes: [MediaOperationKind.StudioExport],
              engineDigest: 'sha256:engine',
              conformanceReportedAt: new Date(Date.now() - hour),
              expiresAt: new Date(Date.now() + hour),
              revokedAt: null,
              gpuMemoryBytes: '2147483648',
              codecs: caps.codecs,
              colorPrecision: null,
              ...session,
            },
          } as never,
          caps,
        );
      };
      beforeEach(() =>
        mocks.renderWorker.getSessionCapabilities.mockResolvedValue({ codecs: ['webcodecs-avc'], formats: ['mp4'] }),
      );

      it.each([
        ['older code without a graphics card', { softwareRenderer: true, engineSource: null }, true],
        ['other code, which may be newer', { softwareRenderer: true, engineSource: 'f'.repeat(64) }, undefined],
        ['older code on a graphics card', { softwareRenderer: false, engineSource: null }, undefined],
        [
          'this release without a graphics card',
          { softwareRenderer: true, engineSource: STUDIO_ENGINE_SOURCE },
          undefined,
        ],
      ])('says when a worker cannot draw effects: %s (FL-2511)', async (_, admission, limited) => {
        const entry = liveSession({}, { lastUsedAt: new Date() });
        entry.worker.gpuWorkingBudgetApproval = BUNDLED_RENDER_WORKER_APPROVAL;
        mocks.renderWorker.listLiveSessions.mockResolvedValue([entry]);
        mocks.renderWorker.getLastAdmission.mockResolvedValue(admission);
        const { studio } = await sut.getCapabilities();
        expect(studio.render[0].candidates![0].limitedDrawing).toBe(limited);
        // And, whatever its age, that it has no graphics card: HDR takes long there.
        expect(studio.render[0].candidates![0].softwareRenderer).toBe(admission.softwareRenderer || undefined);
      });

      const studioOf = async (...sessions: AuthenticatedRenderWorker[]) => {
        mocks.renderWorker.listLiveSessions.mockResolvedValue(sessions);
        const { studio } = await sut.getCapabilities();
        return { gpuWorker: studio.gpuWorker, renderWorker: studio.renderWorker };
      };

      it.each([
        [
          MediaOperationKind.StudioExport,
          MediaOperationKind.StudioExport,
          MediaOperationDestination.Local,
          false,
          false,
        ],
        [
          MediaOperationKind.StudioPreview,
          MediaOperationKind.StudioPreview,
          MediaOperationDestination.Local,
          true,
          false,
        ],
        [
          MediaOperationKind.StudioPreviewStream,
          MediaOperationKind.StudioPreviewStream,
          MediaOperationDestination.Local,
          false,
          true,
        ],
        [
          MediaOperationKind.StudioExport,
          MediaOperationKind.StudioPreview,
          MediaOperationDestination.Local,
          false,
          false,
        ],
        [
          MediaOperationKind.StudioPreview,
          MediaOperationKind.StudioExport,
          MediaOperationDestination.Local,
          false,
          false,
        ],
        [
          MediaOperationKind.StudioPreview,
          MediaOperationKind.StudioPreview,
          MediaOperationDestination.Lan,
          false,
          false,
        ],
      ])(
        'reports preview scopes independently for CPU sessions (%s, %s, %s)',
        async (kind, scope, destination, previewWorker, previewStreamWorker) => {
          const entry = previewWorkerStub();
          entry.worker.kinds = [kind];
          entry.worker.destination = destination;
          entry.session.scopes = [scope];
          mocks.renderWorker.listLiveSessions.mockResolvedValue([entry]);
          mocks.renderWorker.getSessionCapabilities.mockResolvedValue(previewWorkerCapabilities);
          const { studio } = await sut.getCapabilities();
          expect(studio).toMatchObject({ previewWorker, previewStreamWorker });
          if (kind === scope) expect(studio.renderWorker).toBe(true);
        },
      );

      it('projects Sidecar only from one fresh engine-bound session, preserving ordinary output proof', async () => {
        const profile = 'mp4-h264+srt-sidecar-v1';
        mocks.renderWorker.listLiveSessions.mockResolvedValue([
          liveSession({}, { id: 'paired', formats: ['mp4', profile] }),
          liveSession({}, { id: 'media' }),
          liveSession({}, { id: 'marker', formats: [profile] }),
          liveSession({ engineDigest: null }, { id: 'unbound' }),
          liveSession({}, { id: 'near', formats: ['mp4', `${profile}-extra`] }),
          liveSession({}, { id: 'expired', expiresAt: new Date(Date.now() - hour) }),
          liveSession({}, { id: 'revoked', revokedAt: new Date() }),
          liveSession({}, { id: 'stale', conformanceReportedAt: new Date(Date.now() - 25 * hour) }),
          liveSession({}, { id: 'wrong-engine', engineDigest: 'other' }),
          liveSession({}, { id: 'wrong-scope', scopes: [MediaOperationKind.Restoration] }),
        ]);
        mocks.renderWorker.getSessionCapabilities.mockImplementation((id) =>
          Promise.resolve({
            codecs: ['webcodecs-avc'],
            formats:
              id === 'media'
                ? ['mp4']
                : id === 'marker'
                  ? [profile]
                  : id === 'near'
                    ? ['mp4', `${profile}-extra`]
                    : ['mp4', profile],
          }),
        );
        const response = await sut.getCapabilities();
        const { studio } = response;
        const candidatesSchema = MlCapabilitiesResponseDto.schema.shape.studio.shape.render.element.shape.candidates;
        expect(candidatesSchema.parse(studio.render[0].candidates)).toEqual(studio.render[0].candidates);
        const malformed = structuredClone(studio.render[0].candidates!);
        malformed[0].sidecarOutputFormats = ['unknown' as never];
        expect(candidatesSchema.safeParse(malformed).success).toBe(false);
        malformed[0].sidecarOutputFormats = ['mp4-h264', 'mp4-h264'];
        expect(candidatesSchema.safeParse(malformed).success).toBe(false);
        expect(studio.render[0].candidates).toEqual([
          expect.objectContaining({ outputFormats: ['mp4-h264'], sidecarOutputFormats: ['mp4-h264'] }),
          expect.objectContaining({ outputFormats: ['mp4-h264'] }),
          expect.objectContaining({ outputFormats: [] }),
          expect.objectContaining({ outputFormats: ['mp4-h264'] }),
        ]);
        for (const candidate of studio.render[0].candidates!.slice(1))
          expect(candidate).not.toHaveProperty('sidecarOutputFormats');
        expect(mocks.renderWorker.getSessionCapabilities.mock.calls.map(([id]) => id)).toEqual([
          'paired',
          'media',
          'marker',
          'unbound',
          'near',
          'expired',
          'revoked',
          'stale',
          'wrong-engine',
          'wrong-scope',
        ]);
        expect(JSON.stringify(studio)).not.toContain(profile);
        expect(JSON.stringify(studio)).not.toContain('sha256:engine');
      });

      it('publishes the FL-105 matrix a worker advertised, with captions per container', async () => {
        const capabilities = {
          codecs: ['webcodecs-avc', 'aac', 'libvpx-vp9', 'prores_ks', 'pcm_s16le', 'libopus', 'mov_text', 'webvtt'],
          formats: [
            'mp4',
            'mov',
            'webm',
            'wav',
            'mp4-h264',
            'mov-h264',
            'mov-prores-422',
            'webm-vp9',
            'audio-wav',
            'srt-sidecar-v2',
            'embedded-text-v2',
          ],
        };
        mocks.renderWorker.listLiveSessions.mockResolvedValue([liveSession({}, { id: 'bundled', ...capabilities })]);
        mocks.renderWorker.getSessionCapabilities.mockResolvedValue(capabilities);
        const { studio } = await sut.getCapabilities();
        const [candidate] = studio.render[0].candidates!;
        // ProRes 422 HQ is listed by its original evidence rule; the 8-bit colour precision then refuses it.
        expect(candidate.outputFormats).toEqual([
          'mp4-h264',
          'prores-422-hq',
          'mov-h264',
          'mov-prores-422',
          'webm-vp9',
          'audio-wav',
        ]);
        expect(candidate.maxBitDepth).toBe(8);
        expect(candidate.sidecarOutputFormats).toEqual(['mp4-h264', 'mov-h264', 'mov-prores-422', 'webm-vp9']);
        // No subrip writer: MKV would need it, and no MKV format was advertised anyway.
        expect(candidate.embeddedOutputFormats).toEqual(['mp4-h264', 'mov-h264', 'mov-prores-422', 'webm-vp9']);
        const candidatesSchema = MlCapabilitiesResponseDto.schema.shape.studio.shape.render.element.shape.candidates;
        expect(candidatesSchema.parse(studio.render[0].candidates)).toEqual(studio.render[0].candidates);
      });

      it('publishes same-session export proof without combining different workers (FL-342)', async () => {
        const gib = 1024 ** 3;
        mocks.renderWorker.listLiveSessions.mockResolvedValue([
          liveSession(
            { destination: MediaOperationDestination.Lan },
            {
              id: 'h264',
              gpuMemoryBytes: String(2 * gib),
              codecs: ['h264_nvenc'],
              colorPrecision: { maxBitDepth: 8, hdr10: false, dolbyVision: false },
            },
          ),
          liveSession(
            { destination: MediaOperationDestination.Lan },
            {
              id: 'hevc',
              gpuMemoryBytes: String(2 * gib),
              codecs: ['hevc_nvenc'],
              colorPrecision: { maxBitDepth: 10, hdr10: true, dolbyVision: false },
            },
          ),
        ]);
        mocks.renderWorker.getSessionCapabilities.mockImplementation((id) =>
          Promise.resolve({
            codecs: [id === 'h264' ? 'h264_nvenc' : 'hevc_nvenc'],
            formats: ['mp4'],
          }),
        );
        const { studio } = await sut.getCapabilities();
        expect(studio.render).toEqual([
          expect.objectContaining({
            destination: MediaOperationDestination.Lan,
            sessions: 2,
            gpuMemoryBytes: 2 * gib,
            hdr10: true,
            candidates: [
              {
                gpuMemoryBytes: 2 * gib,
                outputFormats: ['mp4-h264'],
                maxBitDepth: 8,
                hdr10: false,
                dolbyVision: false,
              },
              {
                gpuMemoryBytes: 2 * gib,
                outputFormats: ['mp4-hevc-main10'],
                maxBitDepth: 10,
                hdr10: true,
                dolbyVision: false,
              },
            ],
          }),
        ]);
      });

      it('publishes what a paired desktop can render as what this server can render (FL-2197)', async () => {
        const entry = liveSession(
          { destination: MediaOperationDestination.Lan, engineDigest: STUDIO_ENGINE_REVISION },
          { engineDigest: STUDIO_ENGINE_REVISION, gpuMemoryBytes: String(8 * 1024 ** 3), lastUsedAt: new Date() },
        );
        entry.worker.gpuWorkingBudgetApproval = pairedDesktopRenderWorkerApproval(
          '11111111-1111-4111-8111-111111111111',
        );
        mocks.renderWorker.listLiveSessions.mockResolvedValue([entry]);
        const { studio } = await sut.getCapabilities();
        expect(studio.render).toEqual([
          expect.objectContaining({
            destination: MediaOperationDestination.Local,
            candidates: [expect.objectContaining({ gpuMemoryBytes: 8 * 1024 ** 3, outputFormats: ['mp4-h264'] })],
          }),
        ]);
      });

      it('does not publish output proof from decoder-only, missing-container or mismatched capability records', async () => {
        for (const capabilities of [
          { codecs: ['hevc_cuvid'], formats: ['mp4'] },
          { codecs: ['hevc_nvenc'], formats: [] },
          { codecs: ['hevc_nvenc'], formats: ['webm'] },
        ]) {
          mocks.renderWorker.listLiveSessions.mockResolvedValue([
            liveSession({ destination: MediaOperationDestination.Local }, capabilities),
          ]);
          mocks.renderWorker.getSessionCapabilities.mockResolvedValue(capabilities);
          const { studio } = await sut.getCapabilities();
          expect(studio.render[0].candidates).toEqual([expect.objectContaining({ outputFormats: [] })]);
        }
        mocks.renderWorker.listLiveSessions.mockResolvedValue([
          liveSession({ destination: MediaOperationDestination.Local }),
        ]);
        mocks.renderWorker.getSessionCapabilities.mockResolvedValue(undefined);
        expect((await sut.getCapabilities()).studio.render).toEqual([]);
        mocks.renderWorker.getSessionCapabilities.mockResolvedValue({ codecs: ['hevc_nvenc'], formats: ['mp4'] });
        expect((await sut.getCapabilities()).studio.render).toEqual([]);
      });

      it('uses the same exact writer/container proof as API admission for every output family', async () => {
        mocks.renderWorker.listLiveSessions.mockResolvedValue([
          liveSession({ destination: MediaOperationDestination.Local }),
        ]);
        for (const [codec, container, outputFormat] of [
          ['webcodecs-avc', 'mp4', 'mp4-h264'],
          ['hevc_nvenc', 'mp4', 'mp4-hevc-main10'],
          ['libaom-av1', 'webm', 'webm-av1'],
          ['prores_ks', 'mov', 'prores-422-hq'],
        ]) {
          mocks.renderWorker.listLiveSessions.mockResolvedValue([
            liveSession({ destination: MediaOperationDestination.Local }, { codecs: [codec], formats: [container] }),
          ]);
          mocks.renderWorker.getSessionCapabilities.mockResolvedValue({ codecs: [codec], formats: [container] });
          const { studio } = await sut.getCapabilities();
          expect(studio.render[0].candidates?.[0].outputFormats).toEqual([outputFormat]);
        }
      });

      it('says which sessions write their 10-bit formats for an SDR picture (FL-674)', async () => {
        const masters = { codecs: ['hevc_nvenc'], formats: ['mp4', 'mp4-hevc-main10+pq'] };
        mocks.renderWorker.listLiveSessions.mockResolvedValue([
          liveSession({ destination: MediaOperationDestination.Local }, masters),
        ]);
        mocks.renderWorker.getSessionCapabilities.mockResolvedValue(masters);
        expect((await sut.getCapabilities()).studio.render[0].candidates?.[0]).not.toHaveProperty('sdrTenBit');
        const sdrTenBit = { ...masters, formats: [...masters.formats, 'sdr-10bit-v1'] };
        mocks.renderWorker.listLiveSessions.mockResolvedValue([
          liveSession({ destination: MediaOperationDestination.Local }, sdrTenBit),
        ]);
        mocks.renderWorker.getSessionCapabilities.mockResolvedValue(sdrTenBit);
        expect((await sut.getCapabilities()).studio.render[0].candidates?.[0]).toMatchObject({ sdrTenBit: true });
      });

      it('names the formats a session writes in HDR, when it says which (FL-2511)', async () => {
        const candidateOf = async (formats: string[]) => {
          const evidence = { codecs: ['libx265', 'prores_ks'], formats: ['mp4', 'mov', ...formats] };
          mocks.renderWorker.listLiveSessions.mockResolvedValue([
            liveSession({ destination: MediaOperationDestination.Local }, evidence),
          ]);
          mocks.renderWorker.getSessionCapabilities.mockResolvedValue(evidence);
          return (await sut.getCapabilities()).studio.render[0].candidates![0];
        };
        const named = await candidateOf(['mp4-hevc-main10+pq', 'mp4-hevc-main10+hlg']);
        expect(named.outputFormats).toContain('prores-422-hq');
        expect(named.hdrOutputFormats).toEqual(['mp4-hevc-main10']);
        expect(await candidateOf([])).not.toHaveProperty('hdrOutputFormats');
      });

      it('publishes export candidates only for live, unrevoked, fresh StudioExport scopes', async () => {
        mocks.renderWorker.listLiveSessions.mockResolvedValue([
          liveSession(
            { destination: MediaOperationDestination.Local },
            { id: 'live', codecs: ['HEVC_NVENC'], formats: ['MP4'] },
          ),
          liveSession(
            { destination: MediaOperationDestination.Local },
            { id: 'expired', expiresAt: new Date(Date.now() - 1000) },
          ),
          liveSession({ destination: MediaOperationDestination.Local }, { id: 'revoked', revokedAt: new Date() }),
          liveSession(
            { destination: MediaOperationDestination.Local, status: RenderWorkerStatus.Revoked },
            { id: 'worker-revoked' },
          ),
          liveSession(
            { destination: MediaOperationDestination.Local },
            { id: 'stale', conformanceReportedAt: new Date(Date.now() - 48 * hour) },
          ),
          liveSession(
            { destination: MediaOperationDestination.Local },
            { id: 'other-scope', scopes: [MediaOperationKind.StudioPreview] },
          ),
        ]);
        mocks.renderWorker.getSessionCapabilities.mockResolvedValue({ codecs: ['HEVC_NVENC'], formats: ['MP4'] });
        const { studio } = await sut.getCapabilities();
        expect(studio.render[0].candidates).toEqual([expect.objectContaining({ outputFormats: ['mp4-hevc-main10'] })]);
        expect(mocks.renderWorker.getSessionCapabilities.mock.calls.map(([id]) => id)).toEqual([
          'live',
          'expired',
          'revoked',
          'worker-revoked',
          'stale',
          'other-scope',
        ]);
      });

      it.each(['legacy', 'policy', 'expired', 'caps', 'budget'])('does not advertise %s evidence', async (mode) => {
        const value = liveSession();
        switch (mode) {
          case 'legacy': {
            value.session.gpuWorkingBudgetEvidence = null;
            break;
          }
          case 'policy': {
            value.worker.gpuWorkingBudgetApproval = null;
            break;
          }
          case 'expired': {
            value.session.gpuWorkingBudgetEvidence!.validUntil = new Date(Date.now() - 1).toISOString();
            break;
          }
          case 'budget': {
            value.session.gpuMemoryBytes = null;
            break;
          }
          case 'caps': {
            mocks.renderWorker.getSessionCapabilities.mockResolvedValue({ codecs: ['av1'], formats: ['webm'] });
            // No default
            break;
          }
        }
        mocks.renderWorker.listLiveSessions.mockResolvedValue([value]);
        const result = await sut.getCapabilities();
        expect(result.studio).toMatchObject({ gpuWorker: false, renderWorker: false, render: [] });
      });

      it('never offers Studio export candidates after the current worker loses that scope', async () => {
        const value = liveSession(
          { kinds: [MediaOperationKind.StudioPreview] },
          { scopes: [MediaOperationKind.StudioExport, MediaOperationKind.StudioPreview] },
        );
        mocks.renderWorker.listLiveSessions.mockResolvedValue([value]);
        expect((await sut.getCapabilities()).studio.render[0].candidates).toEqual([]);
      });

      it('reports a GPU render worker while a qualified session is admitted', async () => {
        await expect(studioOf(liveSession())).resolves.toEqual({ gpuWorker: true, renderWorker: true });
      });

      it('refuses a worker that is not pinned to an engine digest', async () => {
        await expect(studioOf(liveSession({ engineDigest: null }))).resolves.toEqual({
          gpuWorker: false,
          renderWorker: false,
        });
      });

      it('does not count an expired session', async () => {
        await expect(studioOf(liveSession({}, { expiresAt: new Date(Date.now() - 1000) }))).resolves.toEqual({
          gpuWorker: false,
          renderWorker: false,
        });
      });

      it('does not count a revoked session or a revoked worker', async () => {
        await expect(
          studioOf(
            liveSession({}, { revokedAt: new Date() }),
            liveSession({ status: RenderWorkerStatus.Revoked, revokedAt: new Date() }),
          ),
        ).resolves.toEqual({ gpuWorker: false, renderWorker: false });
      });

      it('does not count a session whose conformance evidence is stale or from the future', async () => {
        await expect(
          studioOf(
            liveSession({ conformanceMaxAgeMs: hour }, { conformanceReportedAt: new Date(Date.now() - 2 * hour) }),
            liveSession({}, { conformanceReportedAt: new Date(Date.now() + 2 * hour) }),
          ),
        ).resolves.toEqual({ gpuWorker: false, renderWorker: false });
      });

      it('does not count a session admitted on another engine than the worker is qualified with', async () => {
        await expect(
          studioOf(liveSession({ engineDigest: 'sha256:requalified' }), liveSession({}, { engineDigest: null })),
        ).resolves.toEqual({ gpuWorker: false, renderWorker: false });
      });

      it('does not count a session that may claim no render work', async () => {
        await expect(studioOf(liveSession({}, { scopes: [] }))).resolves.toEqual({
          gpuWorker: false,
          renderWorker: false,
        });
      });

      it('counts one qualified session among unqualified ones', async () => {
        await expect(
          studioOf(liveSession({}, { revokedAt: new Date() }), liveSession({}, { id: 'session-2' })),
        ).resolves.toEqual({ gpuWorker: true, renderWorker: true });
      });
    });

    it('never claims a render or GPU worker without an admitted session and derives the Studio row from workloads', async () => {
      mocks.mlDestination.getAll.mockResolvedValue([mlDestinationStub.local]);

      const result = await sut.getCapabilities();

      expect(result.studio).toEqual({
        gpuWorker: false,
        renderWorker: false,
        previewWorker: false,
        previewStreamWorker: false,
        restorationWorker: false,
        transcriptionWorker: false,
        generationWorker: false,
        render: [],
      });
    });

    it('offers music for a movie only from this server or a home-network worker that serves Studio AI (FL-561)', async () => {
      const serving = {
        lastProbeHealth: MlDestinationHealth.Healthy,
        lastProbeAt: new Date(),
        workloads: [MlWorkload.StudioAi],
        lastProbeWorkloads: [MlWorkload.StudioAi],
      };
      mocks.mlDestination.getAll.mockResolvedValue([{ ...mlDestinationStub.lan, ...serving }]);
      await expect(sut.getCapabilities()).resolves.toMatchObject({
        studio: { transcriptionWorker: true, generationWorker: true },
      });

      mocks.mlDestination.getAll.mockResolvedValue([{ ...mlDestinationStub.frameleafCloud, ...serving }]);
      const cloudOnly = await sut.getCapabilities();
      expect(cloudOnly.studio.generationWorker).toBe(false);
    });

    it('does not count an unconsented cloud destination even when it is healthy and serves the workload', async () => {
      mocks.mlDestination.getAll.mockResolvedValue([
        {
          ...mlDestinationStub.frameleafCloud,
          lastProbeHealth: MlDestinationHealth.Healthy,
          lastProbeWorkloads: [MlWorkload.RestorationFaithful],
        },
      ]);

      const result = await sut.getCapabilities();

      expect(result.workloads.find((entry) => entry.workload === MlWorkload.RestorationFaithful)?.available).toBe(
        false,
      );
      expect(result.studio.restorationWorker).toBe(false);
    });
  });

  describe('getRestorationModels', () => {
    it('reports the models a LAN worker verified, including why they are unavailable', async () => {
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.lan);
      const models = [
        {
          id: 'realbasicvsr-x4',
          family: 'realbasicvsr',
          mode: AssetRestorationMode.Faithful,
          displayName: 'RealBasicVSR x4',
          revision: 'REPLACE',
          fingerprint: null,
          state: RestorationModelState.NotPinned,
          reasons: ["revision 'REPLACE' is not an exact 40-character commit"],
          nativeScale: 4,
          maxInputLongEdge: 1280,
          maxFrames: 300,
          dynamicRanges: [RestorationDynamicRange.Sdr],
          measured: [],
          qualificationId: null,
        },
      ];
      mocks.machineLearning.getRestorationModels.mockResolvedValue({
        protocol: RESTORATION_PROTOCOL,
        workloads: [],
        models,
        gpus: [],
        configurationProblems: [],
        checkedAt: '2026-09-22T12:00:00.000Z',
      });

      const result = await sut.getRestorationModels(mlDestinationStub.lan.id);

      expect(mocks.machineLearning.getRestorationModels).toHaveBeenCalledWith({
        url: mlDestinationStub.lan.url,
        authToken: 'lan-token',
      });
      expect(result).toEqual({
        destinationId: mlDestinationStub.lan.id,
        reachable: true,
        error: null,
        workloads: [],
        models,
        gpus: [],
        configurationProblems: [],
        checkedAt: '2026-09-22T12:00:00.000Z',
      });
    });

    it('reports an unreachable worker instead of failing', async () => {
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.local);
      mocks.machineLearning.getRestorationModels.mockRejectedValue(
        new Error('the destination does not run the restoration worker'),
      );

      const result = await sut.getRestorationModels(mlDestinationStub.local.id);

      expect(result).toMatchObject({
        reachable: false,
        error: 'the destination does not run the restoration worker',
        workloads: [],
        models: [],
      });
    });

    it('points to the catalogue for Frameleaf Cloud models instead of asking a worker (FL-159)', async () => {
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.frameleafCloudConsented);

      const result = await sut.getRestorationModels(mlDestinationStub.frameleafCloudConsented.id);

      expect(result).toMatchObject({ reachable: false, error: expect.stringContaining('catalogue') });
      expect(mocks.machineLearning.getRestorationModels).not.toHaveBeenCalled();
    });

    it('throws for an unknown destination', async () => {
      mocks.mlDestination.getById.mockResolvedValue(undefined);

      await expect(sut.getRestorationModels('missing')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('list', () => {
    it('maps rows to DTOs without exposing tokens, and Frameleaf Cloud without any URL (FL-159)', async () => {
      mocks.mlDestination.getAll.mockResolvedValue([mlDestinationStub.lan, mlDestinationStub.frameleafCloudConsented]);
      mocks.mlDestination.getSpend.mockResolvedValue(4.25);

      const [lan, cloud] = await sut.list();

      expect(lan.authTokenConfigured).toBe(true);
      expect(lan.cloud).toBeNull();
      expect(JSON.stringify(lan)).not.toContain('lan-token');
      expect(cloud.url).toBeNull();
      expect(cloud.authTokenConfigured).toBe(false);
      expect(cloud.consent).toEqual({
        required: true,
        acknowledgedAt: expect.any(String),
        acknowledgedBy: 'admin-id',
        version: '2026-09-25',
        requiredVersion: '2026-09-25',
      });
      expect(cloud.cloud).toMatchObject({ region: 'eu', entitled: true, balanceUsd: 40, heldUsd: 5, refusal: null });
      expect(cloud.costControls).toMatchObject({ budgetLimitUsd: 25, spentUsd: 4.25, budgetWindowDays: 30 });
    });

    it('rejects cloud metadata and non-http URLs when creating or updating a LAN destination', async () => {
      for (const badUrl of [
        'http://169.254.169.254/latest/meta-data/',
        'http://metadata.google.internal/computeMetadata/v1/',
        'http://[fd00:ec2::254]/latest/meta-data/',
        'http://127.0.0.1:3003',
        'file:///etc/passwd',
      ]) {
        await expect(
          sut.create({
            kind: MlDestinationKind.Lan,
            name: 'Unsafe LAN',
            url: badUrl,
            workloads: [MlWorkload.Face],
            enabled: true,
          }),
        ).rejects.toThrow();
      }
      expect(mocks.mlDestination.create).not.toHaveBeenCalled();
    });
  });

  describe('probeAll', () => {
    it('continues probing remaining enabled destinations when one throws', async () => {
      const quarantined = { ...mlDestinationStub.local, id: 'dest-quarantined', name: 'Quarantined' };
      const healthy = { ...mlDestinationStub.lan, id: 'dest-healthy', name: 'Healthy LAN', enabled: true };
      mocks.mlDestination.getAll.mockResolvedValue([quarantined, healthy]);
      mocks.mlDestination.assertRecoveryAuthority
        .mockRejectedValueOnce(new Error('destination is quarantined'))
        .mockResolvedValueOnce(undefined);
      mocks.machineLearning.probe.mockResolvedValue(mlProbeStub.healthy);
      mocks.mlDestination.recordProbe.mockResolvedValue(undefined);

      await (sut as unknown as { probeAll: () => Promise<void> }).probeAll();

      expect(mocks.mlDestination.assertRecoveryAuthority).toHaveBeenCalledTimes(2);
      expect(mocks.machineLearning.probe).toHaveBeenCalledTimes(1);
      expect(mocks.mlDestination.recordProbe).toHaveBeenCalledWith(
        healthy.id,
        expect.objectContaining({ health: MlDestinationHealth.Healthy }),
        healthy,
      );
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Could not probe machine-learning destination Quarantined'),
      );
    });
  });
});
