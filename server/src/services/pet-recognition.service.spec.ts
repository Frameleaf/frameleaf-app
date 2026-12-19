import type { QueueExecution } from 'src/queue/types.js';
import type { Mock } from 'vitest';
import { defaults } from 'src/dtos/config.dto.js';
import {
  AssetVisibility,
  JobName,
  JobStatus,
  MlAdmissionRefusal,
  MlDestinationHealth,
  MlDestinationKind,
  MlWorkload,
  PetRecognitionRunStatus,
  PetRecognitionUnavailableReason,
  PetSpecies,
} from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { PetRepository } from 'src/repositories/pet.repository.js';
import {
  PetRecognitionService,
  asUnavailableReason,
  clearPetPromptCache,
  clearPetReferenceAnimals,
} from 'src/services/pet-recognition.service.js';
import { clearConfigCache } from 'src/utils/config.js';
import { PET_NEGATIVE_PROMPTS, PET_SPECIES_PROMPTS, petRecognitionRun } from 'src/utils/pets.js';
import { mlDestinationStub } from 'test/fixtures/ml-destination.stub.js';
import { ServiceMocks, getMocks } from 'test/utils.js';

type AnyMock = Mock<(...args: any[]) => any>;

const ownerId = 'owner-1';
const assetId = 'asset-1';
const catId = 'pet-cat';
const dogId = 'pet-dog';
const runId = 'run-1';
const DIMENSIONS = 16;
const clipModel = defaults.machineLearning.clip.modelName;

/** A fake CLIP space: each prompt owns one axis, and axis 15 is what photos of the same animal share. */
const axis = (index: number) => Array.from({ length: DIMENSIONS }, (_, i) => (i === index ? 1 : 0));
const mix = (...vectors: number[][]) => {
  const sum = Array.from({ length: DIMENSIONS }, () => 0);
  for (const vector of vectors) {
    for (const [i, value] of vector.entries()) {
      sum[i] += value;
    }
  }
  const norm = Math.hypot(...sum);
  return sum.map((value) => value / norm);
};
const asText = (vector: number[]) => `[${vector.join(',')}]`;
const prompts = [...PET_SPECIES_PROMPTS.map(({ prompt }) => prompt), ...PET_NEGATIVE_PROMPTS];
const promptAxis = (text: string) => prompts.indexOf(text);

const catPhoto = asText(mix(axis(0), axis(15)));
const landscapePhoto = asText(mix(axis(PET_SPECIES_PROMPTS.length + 2), axis(15)));

const localWithPets = {
  ...mlDestinationStub.local,
  workloads: [...mlDestinationStub.local.workloads, MlWorkload.PetRecognition],
  lastProbeWorkloads: [...(mlDestinationStub.local.lastProbeWorkloads ?? []), MlWorkload.PetRecognition],
};

const recognitionAsset = (overrides: Record<string, unknown> = {}) => ({
  id: assetId,
  ownerId,
  visibility: AssetVisibility.Timeline,
  deletedAt: null,
  width: 4000,
  height: 3000,
  exifImageWidth: null,
  exifImageHeight: null,
  embedding: catPhoto,
  updatedAt: new Date('2026-11-01'),
  ...overrides,
});

describe(PetRecognitionService.name, () => {
  let sut: PetRecognitionService;
  let mocks: ServiceMocks;
  let pets: Record<string, AnyMock>;

  beforeEach(() => {
    clearConfigCache();
    clearPetPromptCache();
    clearPetReferenceAnimals();
    mocks = getMocks();
    mocks.job.prepareCheckpoint.mockImplementation(async (_key, prepare) => prepare());
    mocks.job.collectFollowups.mockImplementation(async (collect) => {
      await collect();
    });
    mocks.mlDestination.getById.mockResolvedValue(localWithPets);
    mocks.machineLearning.probe.mockResolvedValue({
      reachable: true,
      workloads: localWithPets.lastProbeWorkloads,
      hardware: null,
      latencyMs: 5,
      probedAt: new Date(),
      error: null,
    });
    mocks.machineLearning.selectV3DesktopPool.mockImplementation((selection) => Promise.resolve(selection));
    mocks.machineLearning.encodeText.mockImplementation((_selection, text: string) =>
      Promise.resolve(asText(axis(promptAxis(text)))),
    );
    pets = {
      linkRun: vi.fn(),
      getRun: vi.fn().mockResolvedValue(undefined),
      hasConfirmedObservations: vi.fn().mockResolvedValue(true),
      getRecognitionAsset: vi.fn().mockResolvedValue(recognitionAsset()),
      getRecognitionReferences: vi.fn().mockResolvedValue([
        {
          petId: catId,
          species: PetSpecies.Cat,
          embedding: catPhoto,
          assetId: 'cat-reference',
          assetUpdatedAt: new Date(0),
        },
        {
          petId: dogId,
          species: PetSpecies.Dog,
          embedding: catPhoto,
          assetId: 'dog-reference',
          assetUpdatedAt: new Date(0),
        },
      ]),
      getAnimalPreviewPath: vi.fn().mockImplementation((id: string) => Promise.resolve(`/previews/${id}.jpg`)),
      getStoredAnimals: vi.fn().mockResolvedValue([]),
      insertDetectionEmbeddings: vi.fn(),
      getDetectionsForAsset: vi.fn().mockResolvedValue([]),
      replaceDetections: vi
        .fn()
        .mockImplementation((_asset, _ids, rows: unknown[]) =>
          Promise.resolve(rows.map((row, index) => ({ ...(row as object), id: `detection-${index}` }))),
        ),
      upsertCandidates: vi.fn(),
      getDecisionsForAsset: vi.fn().mockResolvedValue([]),
      upsertObservation: vi.fn(),
      deleteObservation: vi.fn(),
      isRunActive: vi.fn().mockResolvedValue(true),
      recordRunProgress: vi.fn(),
      failRun: vi.fn(),
      startRun: vi.fn().mockResolvedValue({ id: runId, ownerId, status: PetRecognitionRunStatus.Queued }),
      setRunAssets: vi.fn(),
      setSelectedRunAssets: vi.fn(),
      selectionForPetRecognition: vi.fn().mockReturnValue({ selected: true }),
      cancelRun: vi.fn(),
      getRecognizableAssetIds: vi.fn().mockResolvedValue(['a', 'b']),
      getOwnersWithConfirmedPets: vi.fn().mockResolvedValue([ownerId]),
      getNearestAssetIds: vi.fn().mockResolvedValue(['near-1', 'near-2']),
      getByIds: vi.fn().mockResolvedValue([{ id: catId }]),
      flagStaleRegions: vi.fn().mockResolvedValue(1),
    };

    sut = new PetRecognitionService(
      mocks.logger as never,
      pets as unknown as PetRepository,
      mocks.mlDestination as never,
      mocks.machineLearning as never,
      mocks.job as never,
      mocks.config as never,
      mocks.systemMetadata as never,
    );
  });

  it('has a Pets page reason for every destination refusal', () => {
    expect(asUnavailableReason(MlAdmissionRefusal.DisclosurePending)).toBe(
      PetRecognitionUnavailableReason.WorkloadNotAllowed,
    );
    for (const refusal of Object.values(MlAdmissionRefusal)) {
      expect(Object.values(PetRecognitionUnavailableReason)).toContain(asUnavailableReason(refusal));
    }
  });

  it('publishes nothing for an owner with no pet when the photo has no detection to clear', async () => {
    pets.getRecognitionReferences.mockResolvedValue([]);
    const execution = {
      claim: { id: 'fixture', name: JobName.PetRecognition },
      signal: new AbortController().signal,
      progress: vi.fn(),
      progressUnits: 0,
      adoptions: [],
      followups: [],
      buffering: false,
    } as unknown as QueueExecution;
    await expect(queueExecution.run(execution, () => sut.handleRecognize({ id: assetId }))).resolves.toBe(
      JobStatus.Skipped,
    );
    expect(pets.replaceDetections).not.toHaveBeenCalled();
  });

  it('fails the no-pet skip when the CLIP index changes before the claim is adopted, so it is tried again', async () => {
    pets.getRecognitionReferences.mockResolvedValue([]);
    mocks.machineLearning.captureClipRead.mockResolvedValue({
      assertCurrent: () => Promise.resolve(),
      publish: () => Promise.reject(new Error('desktop_clip_index_changed')),
    });
    await expect(sut.handleRecognize({ id: assetId })).rejects.toThrow('desktop_clip_index_changed');
    expect(pets.replaceDetections).not.toHaveBeenCalled();
  });

  it('re-reads owner answers at accepted publication and never overwrites observations', async () => {
    const execution: QueueExecution = {
      claim: {
        id: 'fixture',
        queue: 'fixture',
        name: JobName.PetRecognition,
        data: {},
        token: 'fixture',
        workerId: 'fixture',
        attempt: 1,
        runId: null,
        itemKey: null,
        deadlineMs: 600_000,
        startedAt: new Date(),
      },
      signal: new AbortController().signal,
      progress: vi.fn(),
      progressUnits: 0,
      adoptions: [],
      followups: [],
      buffering: false,
    };
    await queueExecution.run(execution, () => sut.handleRecognize({ id: assetId }));
    expect(pets.replaceDetections).not.toHaveBeenCalled();
    pets.getDecisionsForAsset.mockResolvedValue([{ petId: catId }, { petId: dogId }]);
    await execution.adoptions[0]({} as never);
    expect(pets.replaceDetections).toHaveBeenCalledOnce();
    expect(pets.upsertCandidates).not.toHaveBeenCalled();
    expect(pets.upsertObservation).not.toHaveBeenCalled();
    expect(pets.deleteObservation).not.toHaveBeenCalled();
  });

  describe('getStatus', () => {
    it('names the routed local destination when it serves pet recognition', async () => {
      await expect(sut.getStatus(ownerId)).resolves.toMatchObject({
        available: true,
        reason: null,
        destination: { kind: MlDestinationKind.Local, name: 'This server' },
      });
      // the status never contacts a worker
      expect(mocks.machineLearning.probe).not.toHaveBeenCalled();
    });

    it('says no destination is routed instead of falling back to another one', async () => {
      mocks.mlDestination.getRoute.mockResolvedValue(undefined);

      await expect(sut.getStatus(ownerId)).resolves.toMatchObject({
        available: false,
        reason: PetRecognitionUnavailableReason.WorkloadNotRouted,
        destination: null,
      });
    });

    it('refuses Frameleaf Cloud, which never runs pet recognition (FL-159)', async () => {
      mocks.mlDestination.getById.mockResolvedValue({
        ...mlDestinationStub.frameleafCloud,
        workloads: [MlWorkload.PetRecognition],
      });

      await expect(sut.getStatus(ownerId)).resolves.toMatchObject({
        available: false,
        reason: PetRecognitionUnavailableReason.WorkloadNotAllowed,
        destination: { kind: MlDestinationKind.FrameleafCloud },
      });
    });

    it('reports an unavailable worker with its reason', async () => {
      mocks.mlDestination.getById.mockResolvedValue({
        ...localWithPets,
        lastProbeHealth: MlDestinationHealth.Unhealthy,
        lastProbeSummary: 'Unreachable: fetch failed',
      });

      await expect(sut.getStatus(ownerId)).resolves.toMatchObject({
        available: false,
        reason: PetRecognitionUnavailableReason.DestinationUnhealthy,
      });
    });

    it('reports a worker whose GPU memory is too small', async () => {
      mocks.mlDestination.getById.mockResolvedValue({
        ...localWithPets,
        lastProbeHardware: {
          preferredAcceleration: null,
          providers: [],
          cudaDeviceCount: 1,
          gpus: [{ name: 'Tiny', memoryTotalBytes: 256 * 1024 ** 2 }],
        },
      });

      await expect(sut.getStatus(ownerId)).resolves.toMatchObject({
        available: false,
        reason: PetRecognitionUnavailableReason.InsufficientMemory,
      });
    });

    it('says smart search is off before looking at destinations', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { clip: { enabled: false } } });

      await expect(sut.getStatus(ownerId)).resolves.toMatchObject({
        reason: PetRecognitionUnavailableReason.SmartSearchDisabled,
      });
      expect(mocks.mlDestination.getRoute).not.toHaveBeenCalled();
    });
  });

  describe('handleRecognize', () => {
    it('proposes a compatible pet for review and never confirms it, however confident', async () => {
      await expect(sut.handleRecognize({ id: assetId })).resolves.toBe(JobStatus.Success);

      expect(pets.replaceDetections).toHaveBeenCalledWith(
        assetId,
        [],
        [
          expect.objectContaining({
            boundingBoxX1: 0,
            boundingBoxY1: 0,
            boundingBoxX2: 4000,
            boundingBoxY2: 3000,
            species: PetSpecies.Cat,
            ...petRecognitionRun(clipModel),
          }),
        ],
      );
      // the dog looks the same in this fake space but is the wrong species
      expect(pets.upsertCandidates).toHaveBeenCalledWith([
        { detectionId: 'detection-0', petId: catId, score: expect.closeTo(1, 5) },
      ]);
      expect(pets.upsertObservation).not.toHaveBeenCalled();
    });

    it('routes the prompts through the admitted destination only', async () => {
      await sut.handleRecognize({ id: assetId });

      expect(mocks.machineLearning.encodeText).toHaveBeenCalledWith(
        expect.objectContaining({ destinationId: localWithPets.id, workload: MlWorkload.PetRecognition }),
        expect.any(String),
        { modelName: clipModel },
      );
    });

    it('keeps an ignored pairing out after a rerun', async () => {
      pets.getDecisionsForAsset.mockResolvedValue([{ petId: catId, state: 'rejected' }]);

      await sut.handleRecognize({ id: assetId });

      expect(pets.upsertCandidates).not.toHaveBeenCalled();
    });

    it('asks about no other pet in a photo the owner already matched to a pet', async () => {
      pets.getDecisionsForAsset.mockResolvedValue([{ petId: 'another-pet', state: 'confirmed' }]);

      await sut.handleRecognize({ id: assetId });

      expect(pets.replaceDetections).toHaveBeenCalledOnce();
      expect(pets.upsertCandidates).not.toHaveBeenCalled();
    });

    it('replaces the detections of an older model revision and nothing durable', async () => {
      pets.getDetectionsForAsset.mockResolvedValue([
        { id: 'old-detection', modelName: clipModel, modelRevision: `clip-knn-0:${clipModel}` },
      ]);

      await sut.handleRecognize({ id: assetId });

      expect(pets.replaceDetections).toHaveBeenCalledWith(assetId, ['old-detection'], expect.any(Array));
      expect(pets.upsertObservation).not.toHaveBeenCalled();
      expect(pets.deleteObservation).not.toHaveBeenCalled();
    });

    it('records no detection for a photo that does not read as an animal', async () => {
      pets.getRecognitionAsset.mockResolvedValue(recognitionAsset({ embedding: landscapePhoto }));

      await sut.handleRecognize({ id: assetId });

      expect(pets.replaceDetections).toHaveBeenCalledWith(assetId, [], []);
      expect(pets.upsertCandidates).not.toHaveBeenCalled();
    });

    describe('per animal (FL-1880)', () => {
      /** A fake identity space: axis 0 is the owner's cat, axis 1 their dog, axis 2 an animal nobody named. */
      const animal = (species: string, identity: number, x1: number, x2: number) => ({
        boundingBox: { x1, y1: 100, x2, y2: 700 },
        species,
        score: 0.9,
        embedding: asText(axis(identity)),
      });
      const stored = (asset: string, species: string, identity: number) => ({
        id: `${asset}-animal`,
        assetId: asset,
        species,
        boundingBoxX1: 100,
        boundingBoxY1: 100,
        boundingBoxX2: 700,
        boundingBoxY2: 700,
        imageWidth: 1440,
        imageHeight: 1080,
        score: 0.9,
        createdAt: new Date('2026-11-02'),
        embedding: axis(identity),
      });
      const seen = (...pets: ReturnType<typeof animal>[]) => ({ pets, imageWidth: 1440, imageHeight: 1080 });

      beforeEach(() => {
        mocks.machineLearning.canDetectPets.mockReturnValue(true);
        pets.getStoredAnimals.mockImplementation((ids: string[]) =>
          Promise.resolve(
            [stored('cat-reference', 'cat', 0), stored('dog-reference', 'dog', 1)].filter((row) =>
              ids.includes(row.assetId),
            ),
          ),
        );
        mocks.machineLearning.detectPets.mockResolvedValue(
          seen(animal('cat', 0, 100, 600), animal('dog', 1, 800, 1400)),
        );
      });

      it('proposes each pet for its own animal when two share a photo', async () => {
        await expect(sut.handleRecognize({ id: assetId })).resolves.toBe(JobStatus.Success);

        expect(mocks.machineLearning.detectPets).toHaveBeenCalledWith(
          expect.objectContaining({ destinationId: localWithPets.id }),
          `/previews/${assetId}.jpg`,
          { detectorModel: 'dfine-s-coco', identityModel: 'dinov2-s-reg4', minScore: 0.4 },
        );
        expect(pets.replaceDetections).toHaveBeenCalledWith(
          assetId,
          [],
          [
            {
              boundingBoxX1: 100,
              boundingBoxY1: 100,
              boundingBoxX2: 600,
              boundingBoxY2: 700,
              imageWidth: 1440,
              imageHeight: 1080,
              species: PetSpecies.Cat,
              score: 0.9,
              ...petRecognitionRun(clipModel),
            },
            expect.objectContaining({ boundingBoxX1: 800, species: PetSpecies.Dog }),
          ],
        );
        expect(pets.insertDetectionEmbeddings).toHaveBeenCalledWith([
          { detectionId: 'detection-0', embedding: axis(0) },
          { detectionId: 'detection-1', embedding: axis(1) },
        ]);
        expect(pets.upsertCandidates).toHaveBeenCalledWith([
          { detectionId: 'detection-0', petId: catId, score: expect.closeTo(1, 5) },
          { detectionId: 'detection-1', petId: dogId, score: expect.closeTo(1, 5) },
        ]);
        expect(pets.upsertObservation).not.toHaveBeenCalled();
      });

      it('still asks about the second animal in a photo the owner named one pet in', async () => {
        // a second cat that looks just like the first: only the name already given keeps it off that animal
        const lookalike = 'pet-cat-2';
        pets.getRecognitionReferences.mockResolvedValue([
          {
            petId: catId,
            species: PetSpecies.Cat,
            embedding: catPhoto,
            assetId: 'cat-reference',
            assetUpdatedAt: new Date(0),
          },
          {
            petId: dogId,
            species: PetSpecies.Dog,
            embedding: catPhoto,
            assetId: 'dog-reference',
            assetUpdatedAt: new Date(0),
          },
          {
            petId: lookalike,
            species: PetSpecies.Cat,
            embedding: catPhoto,
            assetId: 'cat-reference',
            assetUpdatedAt: new Date(0),
          },
        ]);
        // the cat was named by accepting its proposal, so the confirmation carries the cat's box
        pets.getDecisionsForAsset.mockResolvedValue([
          {
            petId: catId,
            state: 'confirmed',
            species: PetSpecies.Cat,
            boundingBoxX1: 100,
            boundingBoxY1: 100,
            boundingBoxX2: 600,
            boundingBoxY2: 700,
            imageWidth: 1440,
            imageHeight: 1080,
          },
        ]);

        await sut.handleRecognize({ id: assetId });

        expect(pets.upsertCandidates).toHaveBeenCalledWith([
          { detectionId: 'detection-1', petId: dogId, score: expect.closeTo(1, 5) },
        ]);
      });

      it('proposes nobody for an animal that is none of the owner’s pets', async () => {
        mocks.machineLearning.detectPets.mockResolvedValue(seen(animal('cat', 2, 100, 600)));

        await sut.handleRecognize({ id: assetId });

        expect(pets.replaceDetections).toHaveBeenCalledWith(assetId, [], [expect.objectContaining({ species: 'cat' })]);
        expect(pets.upsertCandidates).toHaveBeenCalledWith([]);
      });

      it('reads a confirmed photo this run has not stored yet once, not once per photo', async () => {
        pets.getStoredAnimals.mockImplementation((ids: string[]) =>
          Promise.resolve(ids.includes('dog-reference') ? [stored('dog-reference', 'dog', 1)] : []),
        );
        mocks.machineLearning.detectPets.mockImplementation((_selection, path: string) =>
          Promise.resolve(
            path.includes('cat-reference') ? seen(animal('cat', 0, 0, 900)) : seen(animal('cat', 0, 100, 600)),
          ),
        );

        await sut.handleRecognize({ id: assetId });
        await sut.handleRecognize({ id: assetId });

        expect(pets.upsertCandidates).toHaveBeenLastCalledWith([
          { detectionId: 'detection-0', petId: catId, score: expect.closeTo(1, 5) },
        ]);
        const paths = mocks.machineLearning.detectPets.mock.calls.map(([, path]) => path);
        expect(paths.filter((path) => path.includes('cat-reference'))).toHaveLength(1);
      });

      it('asks again later about a confirmed photo nobody could look at', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout'] });
        pets.getStoredAnimals.mockImplementation((ids: string[]) =>
          Promise.resolve(ids.includes('dog-reference') ? [stored('dog-reference', 'dog', 1)] : []),
        );
        const references = () =>
          mocks.machineLearning.detectPets.mock.calls.filter(([, path]) => path.includes('cat-reference')).length;
        mocks.machineLearning.detectPets.mockImplementation((_selection, path: string) =>
          path.includes('cat-reference')
            ? Promise.reject(new Error('the models are still downloading'))
            : Promise.resolve(seen(animal('cat', 0, 100, 600))),
        );

        await sut.handleRecognize({ id: assetId });
        await sut.handleRecognize({ id: assetId });
        expect(references()).toBe(1);
        expect(pets.upsertCandidates).toHaveBeenLastCalledWith([]);

        mocks.machineLearning.detectPets.mockImplementation(() => Promise.resolve(seen(animal('cat', 0, 100, 600))));
        vi.advanceTimersByTime(5 * 60_000);
        vi.useRealTimers();
        await sut.handleRecognize({ id: assetId });

        expect(references()).toBe(2);
        expect(pets.upsertCandidates).toHaveBeenLastCalledWith([
          { detectionId: 'detection-0', petId: catId, score: expect.closeTo(1, 5) },
        ]);
      });

      it('keeps the whole-photo reading when one of a photo’s animals comes back unreadable', async () => {
        mocks.machineLearning.detectPets.mockResolvedValue(
          seen(animal('cat', 0, 100, 600), { ...animal('cat', 0, 800, 1400), embedding: '[null]' }),
        );

        await sut.handleRecognize({ id: assetId });

        expect(pets.replaceDetections).toHaveBeenCalledWith(
          assetId,
          [],
          [expect.objectContaining({ boundingBoxX1: 0, boundingBoxX2: 4000 })],
        );
        expect(pets.insertDetectionEmbeddings).not.toHaveBeenCalled();
      });

      it('keeps the whole-photo reading for an animal the detector does not know', async () => {
        mocks.machineLearning.detectPets.mockResolvedValue(seen());

        await sut.handleRecognize({ id: assetId });

        expect(pets.replaceDetections).toHaveBeenCalledWith(
          assetId,
          [],
          [expect.objectContaining({ boundingBoxX1: 0, boundingBoxX2: 4000, species: PetSpecies.Cat })],
        );
        expect(pets.insertDetectionEmbeddings).not.toHaveBeenCalled();
        expect(pets.upsertCandidates).toHaveBeenCalledWith([
          { detectionId: 'detection-0', petId: catId, score: expect.closeTo(1, 5) },
        ]);
      });

      it('uses the animals this run already stored for an unchanged photo instead of asking the worker again', async () => {
        pets.getStoredAnimals.mockImplementation((ids: string[]) =>
          Promise.resolve(
            [stored(assetId, 'cat', 0), stored('cat-reference', 'cat', 0), stored('dog-reference', 'dog', 1)].filter(
              (row) => ids.includes(row.assetId),
            ),
          ),
        );

        await sut.handleRecognize({ id: assetId });

        expect(mocks.machineLearning.detectPets).not.toHaveBeenCalled();
        expect(pets.upsertCandidates).toHaveBeenCalledWith([
          { detectionId: 'detection-0', petId: catId, score: expect.closeTo(1, 5) },
        ]);

        // the original was replaced after that reading: the worker looks again
        pets.getRecognitionAsset.mockResolvedValue(recognitionAsset({ updatedAt: new Date('2026-11-03') }));
        await sut.handleRecognize({ id: assetId });
        expect(mocks.machineLearning.detectPets).toHaveBeenCalledOnce();
      });

      it('keeps the whole-photo reading when the worker cannot do the task', async () => {
        mocks.machineLearning.detectPets.mockRejectedValue(new Error('failed with status 422'));

        await expect(sut.handleRecognize({ id: assetId })).resolves.toBe(JobStatus.Success);

        expect(pets.replaceDetections).toHaveBeenCalledWith(
          assetId,
          [],
          [expect.objectContaining({ boundingBoxX1: 0 })],
        );
      });

      it('sends no photo to a destination that takes none for this task', async () => {
        mocks.machineLearning.canDetectPets.mockReturnValue(false);

        await sut.handleRecognize({ id: assetId });

        expect(mocks.machineLearning.detectPets).not.toHaveBeenCalled();
        expect(pets.replaceDetections).toHaveBeenCalledWith(
          assetId,
          [],
          [expect.objectContaining({ boundingBoxX1: 0 })],
        );
      });

      it('does not look for animals in a photo with no sign of one', async () => {
        pets.getRecognitionAsset.mockResolvedValue(recognitionAsset({ embedding: landscapePhoto }));

        await sut.handleRecognize({ id: assetId });

        expect(mocks.machineLearning.detectPets).not.toHaveBeenCalled();
      });
    });

    it('sends nothing anywhere while no pet is confirmed in any photo', async () => {
      pets.getRecognitionReferences.mockResolvedValue([]);

      await expect(sut.handleRecognize({ id: assetId })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.machineLearning.encodeText).not.toHaveBeenCalled();
      expect(mocks.machineLearning.probe).not.toHaveBeenCalled();
    });

    it('fails the run with the refusal when routed to Frameleaf Cloud, sending nothing (FL-159)', async () => {
      mocks.mlDestination.getById.mockResolvedValue({
        ...mlDestinationStub.frameleafCloud,
        workloads: [MlWorkload.PetRecognition],
      });

      await expect(sut.handleRecognize({ id: assetId, runId })).resolves.toBe(JobStatus.Failed);
      expect(pets.failRun).toHaveBeenCalledWith(runId, expect.stringContaining('workload-not-allowed'));
      expect(mocks.machineLearning.encodeText).not.toHaveBeenCalled();
      expect(pets.recordRunProgress).not.toHaveBeenCalled();
    });

    it('stops a job whose run the owner cancelled', async () => {
      pets.isRunActive.mockResolvedValue(false);

      await expect(sut.handleRecognize({ id: assetId, runId })).resolves.toBe(JobStatus.Skipped);
      expect(pets.getRecognitionAsset).not.toHaveBeenCalled();
    });

    it('counts the run’s progress and proposals', async () => {
      await sut.handleRecognize({ id: assetId, runId });

      expect(pets.recordRunProgress).toHaveBeenCalledWith(runId, 1);
    });

    it('leaves hidden live-photo parts and trashed photos alone', async () => {
      pets.getRecognitionAsset.mockResolvedValue(recognitionAsset({ visibility: AssetVisibility.Hidden }));
      await expect(sut.handleRecognize({ id: assetId })).resolves.toBe(JobStatus.Skipped);

      pets.getRecognitionAsset.mockResolvedValue(recognitionAsset({ deletedAt: new Date() }));
      await expect(sut.handleRecognize({ id: assetId })).resolves.toBe(JobStatus.Skipped);
      expect(pets.replaceDetections).not.toHaveBeenCalled();
    });
  });

  describe('runs', () => {
    it('admits an explicit run inside the domain transaction with its canonical identity', async () => {
      const tx = {} as never;
      pets.startRun.mockImplementation(async (_owner, _destination, enqueue) => {
        await enqueue(tx, runId);
        return { id: runId, ownerId, status: PetRecognitionRunStatus.Queued };
      });
      await sut.startRun(ownerId, MlDestinationKind.Local);
      expect(mocks.job.queueInTransaction).toHaveBeenCalledWith(
        tx,
        { name: JobName.PetRecognitionQueueAll, data: { userId: ownerId } },
        runId,
      );
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('links checkpoint setup to the canonical run before freezing its selection', async () => {
      mocks.job.ensureProducerRun.mockResolvedValue('canonical-run');
      pets.getRun.mockResolvedValue({ id: runId, ownerId, status: PetRecognitionRunStatus.Queued });
      await sut.handleQueueAll({ userId: ownerId });
      expect(pets.getRun).toHaveBeenCalledWith(ownerId, 'canonical-run');
      expect(pets.linkRun).toHaveBeenCalledWith(runId, 'canonical-run');
      expect(pets.linkRun.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.job.queueSelection.mock.invocationCallOrder[0],
      );
    });

    it('queues the owner’s photos with the run id', async () => {
      pets.getRun.mockResolvedValue({ id: runId, ownerId, status: PetRecognitionRunStatus.Queued });

      await sut.handleQueueAll({ userId: ownerId });

      expect(pets.selectionForPetRecognition).toHaveBeenCalledWith([{ ownerId, id: runId }]);
      expect(mocks.job.queueSelection).toHaveBeenCalledWith(JobName.PetRecognition, { selected: true });
      expect(pets.getRecognizableAssetIds).not.toHaveBeenCalled();
    });

    it('excludes a run cancelled before it started from the queued selection', async () => {
      pets.getRun.mockResolvedValue({ id: runId, ownerId, status: PetRecognitionRunStatus.Cancelled });
      pets.isRunActive.mockResolvedValue(false);

      await sut.handleQueueAll({ userId: ownerId });

      expect(pets.selectionForPetRecognition).toHaveBeenCalledExactlyOnceWith([]);
      expect(mocks.job.queueSelection).toHaveBeenCalledExactlyOnceWith(JobName.PetRecognition, { selected: true });
    });

    it('fails producer setup atomically when its canonical run cannot be read', async () => {
      pets.getRun.mockRejectedValue(new Error('connection lost'));
      await expect(sut.handleQueueAll({ userId: ownerId })).rejects.toThrow('connection lost');
      expect(mocks.job.queueSelection).not.toHaveBeenCalled();
    });

    it('starts a run for every owner with a confirmed pet from the Job manager', async () => {
      await sut.handleQueueAll({});

      expect(pets.startRun).toHaveBeenCalledWith(ownerId, null);
      expect(mocks.job.queueSelection).toHaveBeenCalled();
    });

    it('does not enqueue nearest-photo work prepared across admission', async () => {
      pets.getRecognitionAsset.mockResolvedValue(recognitionAsset());
      mocks.machineLearning.captureClipRead.mockResolvedValue({
        assertCurrent: () => Promise.resolve(),
        publish: () => Promise.reject(new Error('desktop_clip_index_changed')),
      });
      await expect(sut.handleNearest({ petId: catId, assetId })).rejects.toThrow('desktop_clip_index_changed');
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
    });
    it('looks again at the owner’s most similar photos after a confirmation', async () => {
      pets.getRecognitionAsset.mockResolvedValue(recognitionAsset());

      await sut.handleNearest({ petId: catId, assetId });

      expect(pets.getNearestAssetIds).toHaveBeenCalledWith(ownerId, assetId, 200);
      // the confirmed photo itself is read again first: that stores the animal the pet was named as
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.PetRecognition, data: { id: assetId } },
        { name: JobName.PetRecognition, data: { id: 'near-1' } },
        { name: JobName.PetRecognition, data: { id: 'near-2' } },
      ]);
    });
  });

  describe('source replacement', () => {
    it('flags drawn regions on a replaced original for review', async () => {
      await sut.onAssetMetadataExtracted({ assetId, userId: ownerId });

      expect(pets.flagStaleRegions).toHaveBeenCalledWith(assetId);
    });
  });

  describe('queued prompt cache', () => {
    it('reuses resolved CLIP prompt vectors across queued jobs on the same destination and model', async () => {
      const makeExecution = (id: string): QueueExecution => ({
        claim: {
          id,
          queue: 'fixture',
          name: JobName.PetRecognition,
          data: {},
          token: `token-${id}`,
          workerId: 'fixture',
          attempt: 1,
          runId: null,
          itemKey: null,
          deadlineMs: 600_000,
          startedAt: new Date(),
        },
        signal: new AbortController().signal,
        progress: vi.fn(),
        progressUnits: 0,
        adoptions: [],
        followups: [],
        buffering: false,
      });

      await queueExecution.run(makeExecution('job-1'), () => sut.handleRecognize({ id: assetId }));
      const firstCallCount = mocks.machineLearning.encodeText.mock.calls.length;
      expect(firstCallCount).toBeGreaterThan(0);

      await queueExecution.run(makeExecution('job-2'), () => sut.handleRecognize({ id: assetId }));
      expect(mocks.machineLearning.encodeText).toHaveBeenCalledTimes(firstCallCount);

      clearPetPromptCache();
      await queueExecution.run(makeExecution('job-3'), () => sut.handleRecognize({ id: assetId }));
      expect(mocks.machineLearning.encodeText).toHaveBeenCalledTimes(firstCallCount * 2);
    });
  });
});
