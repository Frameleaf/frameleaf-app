import { Injectable } from '@nestjs/common';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { JobOf } from 'src/types.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import {
  AssetVisibility,
  FrameleafWorker,
  JobName,
  JobStatus,
  MlAdmissionRefusal,
  MlDestinationKind,
  MlWorkload,
  PetObservationState,
  PetRecognitionUnavailableReason,
  QueueName,
} from 'src/enum.js';
import { deferJobAdoption, publishJobDiagnostic, publishJobResult, queueExecution } from 'src/queue/context.js';
import { deferJobUntilDependency } from 'src/queue/dependency.js';
import { publicationTransaction } from 'src/queue/transaction.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import {
  MachineLearningRepository,
  MachineLearningTransportError,
  MlSelection,
} from 'src/repositories/machine-learning.repository.js';
import { MlDestinationRepository } from 'src/repositories/ml-destination.repository.js';
import { PetRecognitionRun, PetRepository } from 'src/repositories/pet.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { getConfig } from 'src/utils/config.js';
import { l2Normalize, parseEmbedding } from 'src/utils/embedding.js';
import { isMachineLearningEnabled, isSmartSearchEnabled } from 'src/utils/misc.js';
import {
  ML_BUDGET_WINDOW_DAYS,
  MlDestinationNotFoundError,
  MlDestinationRefusedError,
  evaluateAdmission,
  resolveEndpoint,
  routedMlDestinationId,
  selectMlDestination,
  storedProbe,
} from 'src/utils/ml-destination.js';
import {
  DetectedAnimal,
  ModelRevision,
  PET_ANIMAL_THRESHOLDS,
  PET_DETECTOR_MODEL,
  PET_DETECTOR_SPECIES,
  PET_IDENTITY_MODEL,
  PET_NEGATIVE_PROMPTS,
  PET_RECOGNITION_THRESHOLDS,
  PET_SPECIES_PROMPTS,
  PetReference,
  asKnownSpecies,
  detectionsToReplace,
  matchAnimals,
  matchPets,
  observedAnimal,
  petRecognitionRun,
  readSpecies,
} from 'src/utils/pets.js';

/** How many of an owner's most similar photos a newly confirmed pet photo sends through recognition. */
export const PET_NEAREST_ASSET_LIMIT = 200;

type PromptEmbeddings = {
  species: Array<{ species: (typeof PET_SPECIES_PROMPTS)[number]['species']; embedding: Float32Array }>;
  negatives: Float32Array[];
};

/** One cache entry per CLIP model: the prompts are the same text for every photo and every owner. */
const PROMPT_CACHE = new Map<string, Promise<PromptEmbeddings>>();
/** Resolved prompt embeddings for queued jobs, keyed by destination + model + producer (no shared in-flight request). */
const QUEUE_PROMPT_CACHE = new Map<string, PromptEmbeddings>();

export const clearPetPromptCache = () => {
  PROMPT_CACHE.clear();
  QUEUE_PROMPT_CACHE.clear();
};

type ScoredAnimal = DetectedAnimal & { score: number };
type ReferenceRows = Awaited<ReturnType<PetRepository['getRecognitionReferences']>>;
type StoredAnimal = Awaited<ReturnType<PetRepository['getStoredAnimals']>>[number];

const asAnimal = (animal: StoredAnimal, index: number): ScoredAnimal => ({
  id: String(index),
  boundingBoxX1: animal.boundingBoxX1,
  boundingBoxY1: animal.boundingBoxY1,
  boundingBoxX2: animal.boundingBoxX2,
  boundingBoxY2: animal.boundingBoxY2,
  imageWidth: animal.imageWidth,
  imageHeight: animal.imageHeight,
  species: asKnownSpecies(animal.species),
  score: Number(animal.score),
  embedding: Float32Array.from(animal.embedding),
});

/**
 * FL-1880: the animals in photos a pet was confirmed in, for the photos this run's models have not
 * stored yet (confirmed before the models changed, or holding nothing the detector knows), by run and
 * photo. Without it every photo of a run would send those few photos to the worker again.
 * ponytail: per process and emptied when full; a photo's own recognition stores its animals for good.
 */
const REFERENCE_ANIMALS = new Map<string, Promise<ScoredAnimal[]>>();
const REFERENCE_ANIMALS_LIMIT = 2000;
/** How long a photo nobody could look at (no preview yet, a worker that failed) waits before it is tried again. */
const REFERENCE_ANIMALS_RETRY_MS = 5 * 60_000;

export const clearPetReferenceAnimals = () => REFERENCE_ANIMALS.clear();

/** Where pet recognition stands for one owner, without contacting any worker. */
export type PetRecognitionStatus = {
  available: boolean;
  reason: PetRecognitionUnavailableReason | null;
  detail: string | null;
  destination: { kind: MlDestinationKind; name: string } | null;
  hasConfirmedPhotos: boolean;
  run: PetRecognitionRun | null;
};

/**
 * Pet recognition (FL-58), per animal since FL-1880.
 *
 * Everything runs on the destination the administrator routed `pet-recognition` to (FL-110). It
 * never picks another destination: an unrouted, disabled, unconsented or unhealthy destination is
 * a refusal with a reason the Pets page shows.
 *
 * 1. Species gate: zero-shot CLIP on the embedding smart search stored ("a photo of a cat", "a photo
 *    of a dog", … against people, landscapes, food, documents). A photo with no sign of an animal is
 *    not looked at further.
 * 2. Animals: the worker's detector places each cat, dog, bird and horse in the photo's preview and
 *    its identity model embeds each crop. Every animal becomes its own `pet_detection`.
 * 3. Identity: each animal against the animals the owner confirmed each of their pets as, compatible
 *    species only. Two pets in one photo each get their own proposal.
 *
 * A photo whose animal the detector does not know (a rabbit, a fish), or whose destination takes no
 * photos for this task (Frameleaf Cloud, a Frameleaf Desktop helper), keeps the reading FL-58 made:
 * one whole-photo `pet_detection` matched by the photo's CLIP embedding against the photos each pet
 * was confirmed in.
 *
 * Only the replaceable side is written: `pet` and `pet_observation` are never touched,
 * pairs the owner answered are never proposed again, and nothing is ever confirmed without the
 * owner, however confident the match.
 */
@Injectable()
export class PetRecognitionService {
  constructor(
    private logger: LoggingRepository,
    private petRepository: PetRepository,
    private mlDestinationRepository: MlDestinationRepository,
    private machineLearningRepository: MachineLearningRepository,
    private jobRepository: JobRepository,
    private configRepository: ConfigRepository,
    private systemMetadataRepository: SystemMetadataRepository,
  ) {
    this.logger.setContext(PetRecognitionService.name);
  }

  // ------------------------------------------------------------------------------ status

  /**
   * Whether recognition can run for this owner, from configuration and the destination's stored
   * check only. The reason is the same admission refusal the job would meet, so the Pets page never
   * promises what the job would refuse.
   */
  async getStatus(ownerId: string): Promise<PetRecognitionStatus> {
    const [config, run, hasConfirmedPhotos] = await Promise.all([
      this.config(),
      this.petRepository.getRun(ownerId),
      this.petRepository.hasConfirmedObservations(ownerId),
    ]);
    const base = { hasConfirmedPhotos, run: run ?? null };
    const refuse = (
      reason: PetRecognitionUnavailableReason,
      detail: string,
      destination: PetRecognitionStatus['destination'] = null,
    ): PetRecognitionStatus => ({ ...base, available: false, reason, detail, destination });

    if (!isMachineLearningEnabled(config.machineLearning)) {
      return refuse(PetRecognitionUnavailableReason.MachineLearningDisabled, 'machine learning is turned off');
    }
    if (!isSmartSearchEnabled(config.machineLearning)) {
      return refuse(PetRecognitionUnavailableReason.SmartSearchDisabled, 'smart search is turned off');
    }

    const route = await this.mlDestinationRepository.getRoute(MlWorkload.PetRecognition);
    if (!route) {
      return refuse(
        PetRecognitionUnavailableReason.WorkloadNotRouted,
        `no destination is routed for ${MlWorkload.PetRecognition}`,
      );
    }

    const destination = await this.mlDestinationRepository.getById(route.destinationId);
    const endpoint = destination ? resolveEndpoint(destination) : null;
    const spentUsd =
      destination && destination.budgetLimitUsd !== null
        ? await this.mlDestinationRepository.getSpend(
            destination.id,
            new Date(Date.now() - ML_BUDGET_WINDOW_DAYS * 24 * 60 * 60 * 1000),
          )
        : 0;
    const verdict = evaluateAdmission({
      destination,
      workload: MlWorkload.PetRecognition,
      endpoint,
      probe: destination ? storedProbe(destination) : null,
      spentUsd,
    });
    const named = destination ? { kind: destination.kind, name: destination.name } : null;
    if (!verdict.admitted) {
      return refuse(asUnavailableReason(verdict.refusal), verdict.detail, named);
    }
    return { ...base, available: true, reason: null, detail: null, destination: named };
  }

  // ------------------------------------------------------------------------------- runs

  /** The owner asked to look through their library again. A running run is replaced. */
  async startRun(ownerId: string, destinationKind: MlDestinationKind | null): Promise<PetRecognitionRun> {
    return this.petRepository.startRun(ownerId, destinationKind, (tx, runId) =>
      this.jobRepository.queueInTransaction(
        tx,
        { name: JobName.PetRecognitionQueueAll, data: { userId: ownerId } },
        runId,
      ),
    );
  }

  cancelRun(ownerId: string): Promise<PetRecognitionRun | undefined> {
    return this.petRepository.cancelRun(ownerId);
  }

  @OnJob({ name: JobName.PetRecognitionQueueAll, queue: QueueName.PetRecognition })
  async handleQueueAll({ userId }: JobOf<JobName.PetRecognitionQueueAll>): Promise<JobStatus> {
    const queueRunId = await this.jobRepository.ensureProducerRun();
    const { machineLearning } = await this.config(false);
    if (!isSmartSearchEnabled(machineLearning)) {
      deferJobUntilDependency('workload-disabled');
      return JobStatus.Skipped;
    }

    const runs = await this.jobRepository.prepareCheckpoint('pet-runs', async () => {
      const owners = userId ? [userId] : await this.petRepository.getOwnersWithConfirmedPets();
      const prepared: Array<{ ownerId: string; id: string }> = [];
      for (const ownerId of owners) {
        const run = userId
          ? await this.petRepository.getRun(ownerId, queueRunId)
          : await this.petRepository.startRun(ownerId, null);
        if (run && (await this.petRepository.isRunActive(run.id))) {
          if (queueRunId) await this.petRepository.linkRun(run.id, queueRunId);
          prepared.push({ ownerId, id: run.id });
        }
      }
      return prepared;
    });
    await this.jobRepository.queueSelection(
      JobName.PetRecognition,
      this.petRepository.selectionForPetRecognition(runs),
    );
    if (queueRunId)
      await publishJobResult(async () => {
        for (const run of runs) await this.petRepository.setSelectedRunAssets(run.id, queueRunId);
      });

    return JobStatus.Success;
  }

  /** A pet was confirmed in a photo: look again at the owner's photos most like it (bounded). */
  @OnJob({ name: JobName.PetRecognitionNearest, queue: QueueName.PetRecognition })
  async handleNearest({ petId, assetId }: JobOf<JobName.PetRecognitionNearest>): Promise<JobStatus> {
    const read = await this.machineLearningRepository.captureClipRead();
    const asset = await this.petRepository.getRecognitionAsset(assetId);
    const [pet] = asset ? await this.petRepository.getByIds(asset.ownerId, [petId]) : [];
    if (!asset || !pet) {
      return JobStatus.Skipped;
    }

    // The confirmed photo first: its own reading stores the animal the pet was just named as, and drops
    // the proposals the answer settled.
    const ids = [
      assetId,
      ...(await this.petRepository.getNearestAssetIds(asset.ownerId, assetId, PET_NEAREST_ASSET_LIMIT)),
    ];
    const enqueue = () =>
      this.jobRepository.collectFollowups(() =>
        this.jobRepository.queueAll(ids.map((id) => ({ name: JobName.PetRecognition, data: { id } }))),
      );
    if (deferJobAdoption(() => read.publish(() => Promise.resolve()))) await enqueue();
    else await read.publish(enqueue);
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.PetRecognition, queue: QueueName.PetRecognition })
  async handleRecognize({ id, runId }: JobOf<JobName.PetRecognition>): Promise<JobStatus> {
    if (runId && !(await this.petRepository.isRunActive(runId))) {
      return JobStatus.Skipped;
    }

    const result = await this.recognize(id, runId ?? null);
    const { status } = result;
    if (runId && status !== JobStatus.Failed) {
      await publishJobResult(async () => {
        await this.petRepository.recordRunProgress(runId, result.proposals);
      });
    }
    return status;
  }

  private async recognize(assetId: string, runId: string | null): Promise<{ status: JobStatus; proposals: number }> {
    const done = (status: JobStatus, proposals = 0) => ({ status, proposals });
    const { machineLearning } = await this.config();
    if (!isSmartSearchEnabled(machineLearning)) {
      deferJobUntilDependency('workload-disabled');
      return done(JobStatus.Skipped);
    }

    const read = await this.machineLearningRepository.captureClipRead();
    await this.jobRepository.guardAssetSource(assetId);
    const asset = await this.petRepository.getRecognitionAsset(assetId);
    if (!asset || asset.deletedAt || asset.visibility === AssetVisibility.Hidden) {
      return done(JobStatus.Skipped);
    }

    const referenceRows = await this.getReferenceRows(asset.ownerId, asset.id);
    const references = clipReferences(referenceRows);
    const run = petRecognitionRun(machineLearning.clip.modelName);
    const publish = async (write: (allIds: string[]) => Promise<number>, status = JobStatus.Success) => {
      const result = done(status);
      await publishJobResult(() =>
        read.publish(async () => {
          const tx = publicationTransaction.getStore();
          if (tx) {
            await tx.selectFrom('asset').select('id').where('id', '=', asset.id).forUpdate().execute();
            await tx.selectFrom('pet_detection').select('id').where('assetId', '=', asset.id).forUpdate().execute();
          }
          const current = await this.petRepository.getRecognitionAsset(asset.id);
          if (!current || current.embedding !== asset.embedding)
            throw new Error('Pet embedding changed before publication');
          if (runId && !(await this.petRepository.isRunActive(runId)))
            throw new Error('Pet recognition run was cancelled');
          const { allIds } = detectionsToReplace(await this.petRepository.getDetectionsForAsset(asset.id), run);
          result.proposals = await write(allIds);
        }),
      );
      return result;
    };
    if (references.length === 0) {
      // An owner with no pet yet is most photos of an import: with no detection to clear there is nothing to
      // publish, so the photo's rows are not locked and its embedding not read a second time.
      if (detectionsToReplace(await this.petRepository.getDetectionsForAsset(asset.id), run).allIds.length === 0) {
        // published with no write, so a CLIP index that changed since the references were read, up to the claim's
        // adoption, still fails the job and it is tried again; no detection row is locked
        await publishJobResult(() => read.publish(() => Promise.resolve()));
        return done(JobStatus.Skipped);
      }
      return publish(async (allIds) => {
        if (allIds.length > 0) await this.petRepository.replaceDetections(asset.id, allIds, []);
        return 0;
      }, JobStatus.Skipped);
    }

    const vector = parseEmbedding(asset.embedding);
    if (!vector) {
      return done(JobStatus.Skipped);
    }
    const embedding = l2Normalize(vector);

    let selection: MlSelection;
    try {
      const destinationId = await this.jobRepository.pinDestination(
        MlWorkload.PetRecognition,
        await routedMlDestinationId(this.mlDestinationRepository, MlWorkload.PetRecognition),
      );
      selection = await selectMlDestination(
        {
          mlDestinationRepository: this.mlDestinationRepository,
          machineLearningRepository: this.machineLearningRepository,
        },
        { workload: MlWorkload.PetRecognition, destinationId, jobId: asset.id, jobName: JobName.PetRecognition },
      );
      if (typeof this.machineLearningRepository.selectV3DesktopPool === 'function') {
        selection = await this.machineLearningRepository.selectV3DesktopPool(selection, {
          workloadKey: 'animal-embed',
          modelName: PET_IDENTITY_MODEL,
          jobId: asset.id,
          requireReady: true,
        });
      }
    } catch (error) {
      if (error instanceof MlDestinationRefusedError || error instanceof MlDestinationNotFoundError) {
        this.logger.warn(`Pet recognition for ${asset.id} refused: ${error.message}`);
        if (runId) {
          const execution = queueExecution.getStore();
          await publishJobDiagnostic(async () => {
            if (execution) {
              const tx = publicationTransaction.getStore()!;
              const job = await tx
                .selectFrom('job')
                .select(['attempt', 'retryBaseAttempt', 'safeToRetry'])
                .where('id', '=', execution.claim.id)
                .executeTakeFirstOrThrow();
              if (job.safeToRetry && job.attempt < job.retryBaseAttempt + 2) return;
            }
            await this.petRepository.failRun(runId, error.message);
          });
        }
        return done(JobStatus.Failed);
      }
      throw error;
    }

    const prompts = await this.getPromptEmbeddings(selection, machineLearning.clip.modelName, embedding.length);
    const reading = readSpecies(embedding, prompts.species, prompts.negatives);

    // A photo the owner named a pet in is looked at whatever the gate reads: they said an animal is there.
    const named = (await this.petRepository.getDecisionsForAsset(asset.ownerId, asset.id)).some(
      ({ state }) => state === PetObservationState.Confirmed,
    );
    // The detector knows four species. A photo that reads as another (a rabbit, a fish) keeps the
    // whole-photo reading: the detector would at best call the rabbit a cat.
    const animals =
      this.machineLearningRepository.canDetectPets(selection) &&
      (reading.species === null || PET_DETECTOR_SPECIES.has(reading.species)) &&
      (named || reading.animalProbability >= PET_ANIMAL_THRESHOLDS.detectorGate)
        ? await this.animalsOf(selection, run, asset)
        : [];
    if (animals.length > 0) {
      const animalReferences = await this.getAnimalReferences(selection, run, referenceRows);
      return publish(async (allIds) => {
        // A pet deleted, hidden or un-confirmed while the worker was looking is not proposed.
        const current = new Set((await this.getReferenceRows(asset.ownerId, asset.id)).map(({ petId }) => petId));
        const references = animalReferences.filter(({ petId }) => current.has(petId));
        const decisions = await this.petRepository.getDecisionsForAsset(asset.ownerId, asset.id);
        const answered = new Set(decisions.map(({ petId }) => petId));
        // An animal the owner already named is settled; the other animals in the photo stay open.
        const settled = new Set<string>();
        for (const decision of decisions) {
          const animal =
            decision.state === PetObservationState.Confirmed
              ? observedAnimal(decision, decision.species, animals)
              : null;
          if (animal) settled.add(animal.id);
        }
        const matches = matchAnimals(animals, references, answered, settled, PET_ANIMAL_THRESHOLDS);
        // `animals[n].id` is n, and the rows come back in the order they were given.
        const stored = await this.petRepository.replaceDetections(
          asset.id,
          allIds,
          animals.map(({ id: _, embedding: __, ...animal }) => ({ ...animal, ...run })),
        );
        await this.petRepository.insertDetectionEmbeddings(
          stored.map(({ id }, index) => ({ detectionId: id, embedding: [...animals[index].embedding] })),
        );
        await this.petRepository.upsertCandidates(
          matches.map(({ detectionId, petId, score }) => ({
            detectionId: stored[Number(detectionId)].id,
            petId,
            score,
          })),
        );
        return matches.length;
      });
    }

    return publish(async (allIds) => {
      if (reading.species === null) {
        await this.petRepository.replaceDetections(asset.id, allIds, []);
        return 0;
      }

      const decisions = await this.petRepository.getDecisionsForAsset(asset.ownerId, asset.id);
      const answered = new Set(decisions.map(({ petId }) => petId));
      // A photo the owner already matched to a pet is settled: a new pet is never asked about it.
      const settled = decisions.some(({ state }) => state === PetObservationState.Confirmed);
      const matches = settled
        ? []
        : matchPets(embedding, reading, clipReferences(await this.getReferenceRows(asset.ownerId, asset.id)), answered);
      const width = asset.width ?? asset.exifImageWidth ?? 0;
      const height = asset.height ?? asset.exifImageHeight ?? 0;
      const [detection] = await this.petRepository.replaceDetections(asset.id, allIds, [
        {
          // CLIP reads the whole photo; it cannot place the animal.
          boundingBoxX1: 0,
          boundingBoxY1: 0,
          boundingBoxX2: width,
          boundingBoxY2: height,
          imageWidth: width,
          imageHeight: height,
          species: reading.species,
          score: reading.animalProbability,
          modelName: run.modelName,
          modelRevision: run.modelRevision,
        },
      ]);

      if (detection && matches.length > 0) {
        await this.petRepository.upsertCandidates(
          matches.map(({ petId, score }) => ({ detectionId: detection.id, petId, score })),
        );
      }
      return matches.length;
    });
  }

  // ---------------------------------------------------------------------------- events

  /**
   * An original was replaced or changed (FL-58 source checksums): drawn regions made on the old one
   * are flagged for review. The model side is replaced when smart search re-encodes the photo.
   */
  @OnEvent({ name: 'AssetMetadataExtracted', workers: [FrameleafWorker.Microservices] })
  async onAssetMetadataExtracted({ assetId }: ArgOf<'AssetMetadataExtracted'>) {
    const flagged = await this.petRepository.flagStaleRegions(assetId);
    if (flagged > 0) {
      this.logger.log(`Asset ${assetId} changed; ${flagged} pet region(s) flagged for review`);
    }
  }

  // --------------------------------------------------------------------------- helpers

  /** The photos each of the owner's pets was confirmed in, newest first, without the photo being read. */
  private getReferenceRows(ownerId: string, assetId: string): Promise<ReferenceRows> {
    return this.petRepository.getRecognitionReferences(ownerId, assetId, PET_RECOGNITION_THRESHOLDS.referencesPerPet);
  }

  /**
   * The animals in the photo being read. Those this run already stored are used again while the photo
   * has not changed since (answering one proposal sends hundreds of photos back through here); else
   * the worker looks.
   */
  private async animalsOf(
    selection: MlSelection,
    run: ModelRevision,
    asset: { id: string; updatedAt: Date },
  ): Promise<ScoredAnimal[]> {
    const stored = await this.petRepository.getStoredAnimals([asset.id], run);
    return stored.length > 0 && stored.every(({ createdAt }) => createdAt > asset.updatedAt)
      ? stored.map((animal, index) => asAnimal(animal, index))
      : ((await this.detectAnimals(selection, asset.id)) ?? []);
  }

  /**
   * Each animal the worker places in a photo's preview, most certain first. Undefined when nobody looked:
   * a photo it may not read, a worker that cannot do the task (an older worker, models it cannot fetch)
   * or an answer it cannot use. The photo then keeps its whole-photo reading, as before FL-1880.
   */
  private async detectAnimals(selection: MlSelection, assetId: string): Promise<ScoredAnimal[] | undefined> {
    const path = await this.petRepository.getAnimalPreviewPath(assetId);
    if (!path) {
      return;
    }
    let found: Awaited<ReturnType<MachineLearningRepository['detectPets']>>;
    try {
      found = await this.machineLearningRepository.detectPets(selection, path, {
        detectorModel: PET_DETECTOR_MODEL,
        identityModel: PET_IDENTITY_MODEL,
        minScore: PET_ANIMAL_THRESHOLDS.detectorScore,
      });
    } catch (error) {
      // A lost connection waits and tries again with the job; anything else is a worker that cannot look.
      if (error instanceof MachineLearningTransportError) {
        throw error;
      }
      this.logger.warn(`Pets could not be looked for in ${assetId}: ${error instanceof Error ? error.message : error}`);
      return;
    }
    const { pets, imageWidth, imageHeight } = found;
    const animals: ScoredAnimal[] = [];
    for (const { boundingBox, species, score, embedding } of pets) {
      const vector = parseEmbedding(embedding);
      if (!vector) {
        // Half a photo's animals would make "the only dog here" true of the wrong dog.
        this.logger.warn(`Pets in ${assetId} came back with an embedding that cannot be read`);
        return;
      }
      animals.push({
        id: String(animals.length),
        boundingBoxX1: Math.round(boundingBox.x1),
        boundingBoxY1: Math.round(boundingBox.y1),
        boundingBoxX2: Math.round(boundingBox.x2),
        boundingBoxY2: Math.round(boundingBox.y2),
        imageWidth,
        imageHeight,
        species: asKnownSpecies(species),
        score,
        embedding: l2Normalize(vector),
      });
    }
    return animals;
  }

  /**
   * Each pet as the animals it was confirmed as: for every photo the owner confirmed it in, the animal
   * that confirmation is about (`observedAnimal`). The photo's animals come from what this run stored,
   * else from the worker, once per process.
   */
  private async getAnimalReferences(
    selection: MlSelection,
    run: ModelRevision,
    rows: ReferenceRows,
  ): Promise<PetReference[]> {
    const stored = Map.groupBy(
      await this.petRepository.getStoredAnimals([...new Set(rows.map(({ assetId }) => assetId))], run),
      ({ assetId }) => assetId,
    );
    const byPet = new Map<string, PetReference>();
    for (const row of rows) {
      const animals =
        stored.get(row.assetId)?.map((animal, index) => asAnimal(animal, index)) ??
        (await this.referenceAnimals(selection, run, row.assetId, row.assetUpdatedAt));
      const animal = observedAnimal(row, row.species, animals);
      if (animal) {
        const entry = byPet.get(row.petId) ?? { petId: row.petId, species: row.species, embeddings: [] };
        entry.embeddings.push(animal.embedding);
        byPet.set(row.petId, entry);
      }
    }
    return byPet.values().toArray();
  }

  private referenceAnimals(
    selection: MlSelection,
    run: ModelRevision,
    assetId: string,
    updatedAt: Date,
  ): Promise<ScoredAnimal[]> {
    // The photo's last change is part of the key: a replaced original is another picture.
    const key = `${run.modelRevision}/${assetId}/${updatedAt.getTime()}`;
    let animals = REFERENCE_ANIMALS.get(key);
    if (!animals) {
      if (REFERENCE_ANIMALS.size >= REFERENCE_ANIMALS_LIMIT) {
        REFERENCE_ANIMALS.clear();
      }
      animals = this.detectAnimals(selection, assetId)
        .then((found) => {
          if (!found) {
            // Nobody looked: ask again later rather than remember "no animals" for the life of the process.
            setTimeout(() => REFERENCE_ANIMALS.delete(key), REFERENCE_ANIMALS_RETRY_MS).unref();
          }
          return found ?? [];
        })
        .catch((error) => {
          REFERENCE_ANIMALS.delete(key);
          throw error;
        });
      REFERENCE_ANIMALS.set(key, animals);
    }
    return animals;
  }

  private async getPromptEmbeddings(
    selection: MlSelection,
    modelName: string,
    expectedDimensions?: number,
  ): Promise<PromptEmbeddings> {
    const producer = await this.machineLearningRepository.clipCacheKey(modelName);
    // Queue requests retain their own destination and cancellation ownership; cache only resolved vectors.
    if (queueExecution.getStore()) {
      const key = `${selection.destinationId}/${modelName}/${producer}/${expectedDimensions ?? ''}`;
      const ready = QUEUE_PROMPT_CACHE.get(key);
      if (ready) {
        QUEUE_PROMPT_CACHE.delete(key);
        QUEUE_PROMPT_CACHE.set(key, ready);
        return ready;
      }
      const encoded = await this.encodePrompts(selection, modelName, expectedDimensions);
      if (QUEUE_PROMPT_CACHE.size >= 16) {
        const oldest = QUEUE_PROMPT_CACHE.keys().next().value;
        if (oldest !== undefined) QUEUE_PROMPT_CACHE.delete(oldest);
      }
      QUEUE_PROMPT_CACHE.set(key, encoded);
      return encoded;
    }
    const key = `${modelName}/${producer}/${expectedDimensions ?? ''}`;
    const cached = PROMPT_CACHE.get(key);
    if (cached) {
      return cached;
    }
    const promise = this.encodePrompts(selection, modelName, expectedDimensions).catch((error) => {
      PROMPT_CACHE.delete(key);
      throw error;
    });
    PROMPT_CACHE.set(key, promise);
    return promise;
  }

  private async encodePrompts(
    selection: MlSelection,
    modelName: string,
    expectedDimensions?: number,
  ): Promise<PromptEmbeddings> {
    const encode = async (text: string) => {
      const vector = parseEmbedding(await this.machineLearningRepository.encodeText(selection, text, { modelName }));
      if (!vector) {
        throw new Error(`The CLIP model ${modelName} returned no embedding for "${text}"`);
      }
      if (expectedDimensions !== undefined && vector.length !== expectedDimensions) {
        throw new Error(
          `The CLIP model ${modelName} returned ${vector.length} dimensions for "${text}" (expected ${expectedDimensions})`,
        );
      }
      return l2Normalize(vector);
    };
    const species = [];
    for (const { species: name, prompt } of PET_SPECIES_PROMPTS) {
      species.push({ species: name, embedding: await encode(prompt) });
    }
    const negatives = [];
    for (const prompt of PET_NEGATIVE_PROMPTS) {
      negatives.push(await encode(prompt));
    }
    return { species, negatives };
  }

  private config(withCache = true) {
    return getConfig(
      { configRepo: this.configRepository, metadataRepo: this.systemMetadataRepository, logger: this.logger },
      { withCache },
    );
  }
}

/** Each pet as the CLIP embeddings of the photos it was confirmed in: the whole-photo reading's references. */
const clipReferences = (rows: ReferenceRows): PetReference[] => {
  const byPet = new Map<string, PetReference>();
  for (const row of rows) {
    const vector = parseEmbedding(row.embedding);
    if (!vector) {
      continue;
    }
    const entry = byPet.get(row.petId) ?? { petId: row.petId, species: row.species, embeddings: [] };
    entry.embeddings.push(l2Normalize(vector));
    byPet.set(row.petId, entry);
  }
  return byPet.values().toArray();
};

/** FL-110 refusals are pet recognition's destination reasons, value for value. */
export const asUnavailableReason = (refusal: MlAdmissionRefusal): PetRecognitionUnavailableReason =>
  // This refusal is exclusive to Cloud restoration, never an available Pets workload.
  refusal === MlAdmissionRefusal.DisclosurePending
    ? PetRecognitionUnavailableReason.WorkloadNotAllowed
    : (refusal as unknown as PetRecognitionUnavailableReason);
