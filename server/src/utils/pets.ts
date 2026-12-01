import { PetObservationState, PetSpecies } from 'src/enum.js';

/**
 * Pet identity rules (FL-58), as pure functions so the invariants can be tested without
 * a database.
 *
 * The one rule everything else follows from: a durable record (`pet`, `pet_observation`)
 * is the owner's, and a replaceable record (`pet_detection`, `pet_candidate`) is the
 * model's. Reprocessing rewrites the model's side; it never reads or writes the owner's.
 */

export const PET_NAME_MAX_LENGTH = 100;

/** A durable decision, reduced to what the review rules need. */
export interface DurableDecision extends StoredRegion {
  /** Set when the region was drawn on an original that was since replaced: it no longer says where. */
  staleAt?: Date | null;
  assetId: string;
  petId: string;
  state: PetObservationState;
}

/** A proposal from the model, reduced to what the review rules need. */
export interface ProposedCandidate {
  id: string;
  assetId: string;
  petId: string;
  score: number;
}

/**
 * A pet's name, as stored. Production treats a blank name as "not named yet" for people,
 * and pets follow that, so trimming to `''` is a real value rather than an error.
 */
export const normalizePetName = (name: string): string => name.trim().slice(0, PET_NAME_MAX_LENGTH);

export const isNamedPet = (pet: { name: string }): boolean => normalizePetName(pet.name).length > 0;

/**
 * A detector's species guess is advisory. It is recorded on the detection and shown in
 * review, but it never becomes `pet.species`, which is the owner's statement.
 */
export const asKnownSpecies = (value: string | null | undefined): PetSpecies | null => {
  if (!value) {
    return null;
  }
  const match = Object.values(PetSpecies).find((species) => species === value.toLowerCase());
  return match ?? null;
};

const decisionKey = (assetId: string, petId: string) => `${assetId}:${petId}`;

/**
 * Proposals the owner has already answered for this asset and pet, in either direction.
 *
 * This is what makes a review decision survive reprocessing. A rejection is stored as a
 * durable `rejected` observation rather than as the absence of a candidate, so when a
 * new model revision proposes the same pairing again it is filtered out here instead of
 * reappearing in the queue. A photo the owner already confirmed a pet in is settled, so no
 * other pet is asked about it either; a second pet in the same photo is added from the viewer.
 */
export const filterReviewedCandidates = <T extends ProposedCandidate & StoredRegion>(
  candidates: T[],
  decisions: DurableDecision[],
): T[] => {
  const answered = new Set(decisions.map(({ assetId, petId }) => decisionKey(assetId, petId)));
  const confirmed = Map.groupBy(
    decisions.filter(({ state }) => state === PetObservationState.Confirmed),
    ({ assetId }) => assetId,
  );
  // A proposal for one placed animal stays open when another animal in the photo was named (FL-1880),
  // and goes once that animal itself was. A whole-photo proposal cannot tell the animals apart, so a
  // named photo settles it.
  const settled = (candidate: T) => {
    const named = confirmed.get(candidate.assetId) ?? [];
    return placesAnimal(candidate)
      ? named.some((decision) => !decision.staleAt && placesAnimal(decision) && isSameAnimal(decision, candidate))
      : named.length > 0;
  };
  return candidates.filter(
    (candidate) => !settled(candidate) && !answered.has(decisionKey(candidate.assetId, candidate.petId)),
  );
};

/**
 * Review order: the least certain proposals first, because those are the ones a person
 * has to look at. Ties break on candidate id so paging is stable.
 */
export const sortCandidatesForReview = <T extends ProposedCandidate>(candidates: T[]): T[] =>
  [...candidates].sort((a, b) => a.score - b.score || a.id.localeCompare(b.id));

/**
 * Merging pet `sourceId` into pet `targetId`: which durable observations the target ends
 * up with.
 *
 * A merge must not quietly drop a decision. Where both pets carry a decision about the
 * same asset, `confirmed` wins over `rejected`: the owner said the animal, which is now
 * one animal, is in that photo. Observations the target does not already have move
 * across; the rest are dropped with the source row.
 */
export interface MergePlan {
  /** Source observation ids to repoint at the target pet. */
  reassign: string[];
  /** Source observation ids the target already answers more strongly; deleted with the source. */
  discard: string[];
  /** Target observation ids to promote from `rejected` to `confirmed`. */
  promote: string[];
}

export const planObservationMerge = (
  source: Array<DurableDecision & { id: string }>,
  target: Array<DurableDecision & { id: string }>,
): MergePlan => {
  const byAsset = new Map(target.map((observation) => [observation.assetId, observation]));
  const plan: MergePlan = { reassign: [], discard: [], promote: [] };

  for (const observation of source) {
    const existing = byAsset.get(observation.assetId);
    if (!existing) {
      plan.reassign.push(observation.id);
      continue;
    }

    plan.discard.push(observation.id);
    if (existing.state === PetObservationState.Rejected && observation.state === PetObservationState.Confirmed) {
      plan.promote.push(existing.id);
    }
  }

  return plan;
};

export interface ModelRevision {
  modelName: string;
  modelRevision: string;
}

/** A detection produced by a model other than the one a run is using. */
export const isStaleDetection = (detection: ModelRevision, run: ModelRevision): boolean =>
  detection.modelName !== run.modelName || detection.modelRevision !== run.modelRevision;

/**
 * Which detections a recognition run replaces for one asset: all of them, its own
 * revision's included, because a rerun is a fresh reading of the same photo.
 *
 * Every id this returns belongs to `pet_detection`, so deleting them cascades only into
 * `pet_candidate`. No durable id can appear here, which is the whole point of naming the
 * set explicitly instead of letting a job issue a broad delete.
 */
export const detectionsToReplace = <T extends ModelRevision & { id: string }>(
  stored: T[],
  run: ModelRevision,
): { staleIds: string[]; currentIds: string[]; allIds: string[] } => {
  const staleIds: string[] = [];
  const currentIds: string[] = [];

  for (const detection of stored) {
    (isStaleDetection(detection, run) ? staleIds : currentIds).push(detection.id);
  }

  return { staleIds, currentIds, allIds: [...staleIds, ...currentIds] };
};

/* -------------------------------------------------------------------------------------------- */
/* Recognition with the configured CLIP model (FL-58)                                           */
/* -------------------------------------------------------------------------------------------- */

/**
 * The pinned revision of the matcher below. It is part of every detection's `modelRevision`, with
 * the detector, identity and CLIP model names, so changing the rules here or any of the models makes
 * every stored detection stale and a rerun replaces them (`detectionsToReplace`). Bump it when a
 * threshold, prompt or scoring rule changes.
 */
export const PET_MATCHER_REVISION = 'animal-knn-1';

/** FL-1880: the models the worker serves for the `pet-recognition` task (huggingface.co/frameleaf/<name>). */
export const PET_DETECTOR_MODEL = 'dfine-s-coco';
/** The species that detector was taught. A photo that reads as any other keeps the whole-photo reading. */
export const PET_DETECTOR_SPECIES: ReadonlySet<PetSpecies> = new Set([
  PetSpecies.Cat,
  PetSpecies.Dog,
  PetSpecies.Bird,
  PetSpecies.Horse,
]);
export const PET_IDENTITY_MODEL = 'dinov2-s-reg4';

export const petRecognitionRun = (clipModelName: string): ModelRevision => ({
  modelName: PET_IDENTITY_MODEL,
  modelRevision: `${PET_MATCHER_REVISION}:${PET_DETECTOR_MODEL}:${PET_IDENTITY_MODEL}:${clipModelName}`,
});

/** Zero-shot prompts for the species the owner can pick. `Other` has no prompt of its own. */
export const PET_SPECIES_PROMPTS: ReadonlyArray<{ species: PetSpecies; prompt: string }> = [
  { species: PetSpecies.Cat, prompt: 'a photo of a cat' },
  { species: PetSpecies.Dog, prompt: 'a photo of a dog' },
  { species: PetSpecies.Bird, prompt: 'a photo of a pet bird' },
  { species: PetSpecies.Rabbit, prompt: 'a photo of a rabbit' },
  { species: PetSpecies.Horse, prompt: 'a photo of a horse' },
  { species: PetSpecies.Reptile, prompt: 'a photo of a pet lizard, snake or turtle' },
  { species: PetSpecies.Fish, prompt: 'a photo of an aquarium fish' },
  { species: PetSpecies.SmallMammal, prompt: 'a photo of a hamster or guinea pig' },
];

/** What the photo may be instead of an animal. The gate asks whether an animal wins against these. */
export const PET_NEGATIVE_PROMPTS: readonly string[] = [
  'a photo of a person',
  'a photo of a group of people',
  'a photo of a landscape',
  'a photo of food',
  'a photo of a building',
  'a screenshot or a document',
  'a photo of an everyday object',
];

/** CLIP's logit scale: zero-shot probabilities are a softmax over 100 x cosine. */
const CLIP_LOGIT_SCALE = 100;

export const PET_RECOGNITION_THRESHOLDS = {
  /** The animal prompts together must take at least this share for the photo to count as a pet photo. */
  animalProbability: 0.5,
  /** A pet is proposed at or above this mean similarity to its confirmed photos. */
  candidateSimilarity: 0.7,
  /** At or above this a proposal is a confident match. It is still only a proposal (never confirmed). */
  confidentSimilarity: 0.85,
  /** How many of a pet's closest confirmed photos the similarity averages. */
  neighbours: 3,
  /** The most confirmed photos per pet the matcher compares against, newest first. */
  referencesPerPet: 50,
} as const;

/**
 * Per animal (FL-1880). Similarities are between DINOv2 embeddings of animal crops, calibrated on 150
 * cats and 592 dogs with three confirmed photos each in a five-pet household: at 0.7, 96% of a known
 * cat's photos and 72% of a known dog's are proposed, and 20% of strange cats and 1% of strange dogs
 * get a proposal. ponytail: one bar for every species; split it per species if review fills with strangers.
 */
export const PET_ANIMAL_THRESHOLDS = {
  /** The detector must be at least this sure a box holds a pet. */
  detectorScore: 0.4,
  /**
   * The detector looks at a photo whose animal prompts take at least this share, far below
   * `animalProbability`, so a pet that is small in the scene is still found.
   */
  detectorGate: 0.1,
  candidateSimilarity: 0.7,
  confidentSimilarity: 0.8,
  neighbours: 3,
} as const;

export interface SpeciesReading {
  /** The species prompt that won among the animals, or null when the photo is not a pet photo. */
  species: PetSpecies | null;
  /** The share the animal prompts took together, 0 to 1. */
  animalProbability: number;
  /** Per species share, 0 to 1. */
  probabilities: Partial<Record<PetSpecies, number>>;
}

/**
 * Zero-shot species gate: the asset's CLIP image embedding against the text embeddings of the
 * species and non-animal prompts, as CLIP itself classifies (softmax over scaled cosines). All
 * vectors must be unit length.
 */
export const readSpecies = (
  asset: Float32Array,
  species: ReadonlyArray<{ species: PetSpecies; embedding: Float32Array }>,
  negatives: readonly Float32Array[],
): SpeciesReading => {
  const logits = [...species.map(({ embedding }) => embedding), ...negatives].map(
    (embedding) => CLIP_LOGIT_SCALE * cosine(asset, embedding),
  );
  if (logits.length === 0 || species.length === 0) {
    return { species: null, animalProbability: 0, probabilities: {} };
  }
  const max = Math.max(...logits);
  const exps = logits.map((logit) => Math.exp(logit - max));
  const total = exps.reduce((sum, value) => sum + value, 0);
  const probabilities: Partial<Record<PetSpecies, number>> = {};
  let animalProbability = 0;
  let best: { species: PetSpecies; probability: number } | null = null;
  for (const [index, entry] of species.entries()) {
    const probability = exps[index] / total;
    probabilities[entry.species] = probability;
    animalProbability += probability;
    if (!best || probability > best.probability) {
      best = { species: entry.species, probability };
    }
  }
  return {
    species: animalProbability >= PET_RECOGNITION_THRESHOLDS.animalProbability ? (best?.species ?? null) : null,
    animalProbability,
    probabilities,
  };
};

const cosine = (a: Float32Array, b: Float32Array): number => {
  if (a.length !== b.length) {
    return 0;
  }
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    sum += a[i] * b[i];
  }
  return sum;
};

/** A pet as the matcher sees it: its owner-stated species and unit embeddings of its confirmed photos. */
export interface PetReference {
  petId: string;
  species: PetSpecies;
  embeddings: Float32Array[];
}

/**
 * Whether a pet may be proposed for a photo whose animal reads as `detected`. A pet the owner
 * called `Other` may be anything; otherwise the detected species must be the pet's.
 */
export const isSpeciesCompatible = (pet: PetSpecies, detected: PetSpecies | null): boolean =>
  detected !== null && (pet === PetSpecies.Other || pet === detected);

/**
 * Identity by nearest neighbours: the mean cosine similarity of the photo to the pet's
 * `neighbours` closest confirmed photos. One close photo is not enough on its own when the pet has
 * more, which keeps a single look-alike photo from carrying a proposal.
 */
export const neighbourSimilarity = (asset: Float32Array, references: Float32Array[], neighbours: number): number => {
  if (references.length === 0) {
    return 0;
  }
  const similarities = references.map((reference) => cosine(asset, reference)).sort((a, b) => b - a);
  const top = similarities.slice(0, Math.max(1, neighbours));
  return top.reduce((sum, value) => sum + value, 0) / top.length;
};

export interface PetMatch {
  petId: string;
  score: number;
  confident: boolean;
}

/**
 * Which pets to propose for one photo, best first.
 *
 * Pets the owner already answered for this photo (confirmed or rejected) are never proposed: a
 * rejection stays a rejection whatever the model revision. Nothing here confirms anything; every
 * match, confident or not, is a proposal for review.
 */
export const matchPets = (
  asset: Float32Array,
  reading: SpeciesReading,
  references: PetReference[],
  answeredPetIds: ReadonlySet<string>,
): PetMatch[] => {
  const matches: PetMatch[] = [];
  for (const pet of references) {
    if (answeredPetIds.has(pet.petId) || !isSpeciesCompatible(pet.species, reading.species)) {
      continue;
    }
    const score = neighbourSimilarity(asset, pet.embeddings, PET_RECOGNITION_THRESHOLDS.neighbours);
    if (score >= PET_RECOGNITION_THRESHOLDS.candidateSimilarity) {
      matches.push({
        petId: pet.petId,
        score: Math.min(1, score),
        confident: score >= PET_RECOGNITION_THRESHOLDS.confidentSimilarity,
      });
    }
  }
  return matches.sort((a, b) => b.score - a.score || a.petId.localeCompare(b.petId));
};

/**
 * A region drawn on an original that has since been replaced may no longer point at the animal.
 * A whole-photo observation has no region to go wrong, and an observation made before checksums
 * were recorded has nothing to compare, so neither is flagged.
 */
export const isStaleRegion = (
  observation: { boundingBoxX1: number | null; sourceChecksum: Buffer | null },
  currentChecksum: Buffer,
): boolean =>
  observation.boundingBoxX1 !== null &&
  observation.sourceChecksum !== null &&
  !observation.sourceChecksum.equals(currentChecksum);

/* -------------------------------------------------------------------------------------------- */
/* Recognition per animal: a detector places each animal, an identity model embeds it           */
/* -------------------------------------------------------------------------------------------- */

/** A region in the pixel space of the image it was measured on. */
export interface PetRegion {
  boundingBoxX1: number;
  boundingBoxY1: number;
  boundingBoxX2: number;
  boundingBoxY2: number;
  imageWidth: number;
  imageHeight: number;
}

/** A region as a row stores it: every part may be missing (a whole-photo answer, a rejection). */
export type StoredRegion = { [K in keyof PetRegion]?: number | null };

/** One animal the detector placed in a photo, with the identity model's unit embedding of its crop. */
export interface DetectedAnimal extends PetRegion {
  id: string;
  species: PetSpecies | null;
  embedding: Float32Array;
}

const REGION_THRESHOLDS = {
  /** A region covering this share of the photo is a whole-photo answer: it places no animal. */
  wholePhotoArea: 0.95,
  /** A drawn or accepted region points at the detection it overlaps at least this much. */
  sameAnimalOverlap: 0.3,
} as const;

/** Fractions of the image, so regions measured on a preview and on the original compare. */
const asFractions = (region: PetRegion) => ({
  x1: region.boundingBoxX1 / region.imageWidth,
  y1: region.boundingBoxY1 / region.imageHeight,
  x2: region.boundingBoxX2 / region.imageWidth,
  y2: region.boundingBoxY2 / region.imageHeight,
});

const hasArea = (region: StoredRegion | null | undefined): region is PetRegion =>
  !!region &&
  [region.boundingBoxX1, region.boundingBoxY1, region.boundingBoxX2, region.boundingBoxY2].every(
    (value) => typeof value === 'number',
  ) &&
  (region.imageWidth ?? 0) > 0 &&
  (region.imageHeight ?? 0) > 0;

/** Whether a region says where the animal is. Null, empty and whole-photo regions do not. */
export const placesAnimal = (region: StoredRegion | null | undefined): region is PetRegion => {
  if (!hasArea(region)) {
    return false;
  }
  const { x1, y1, x2, y2 } = asFractions(region);
  const area = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return area > 0 && area < REGION_THRESHOLDS.wholePhotoArea;
};

/** Intersection over union of two regions, each relative to its own image. */
export const regionOverlap = (a: PetRegion, b: PetRegion): number => {
  const [p, q] = [asFractions(a), asFractions(b)];
  const width = Math.min(p.x2, q.x2) - Math.max(p.x1, q.x1);
  const height = Math.min(p.y2, q.y2) - Math.max(p.y1, q.y1);
  if (width <= 0 || height <= 0) {
    return 0;
  }
  const intersection = width * height;
  const union = (p.x2 - p.x1) * (p.y2 - p.y1) + (q.x2 - q.x1) * (q.y2 - q.y1) - intersection;
  return union > 0 ? intersection / union : 0;
};

/** Whether two regions of one photo are about the same animal. */
export const isSameAnimal = (a: PetRegion, b: PetRegion): boolean =>
  regionOverlap(a, b) >= REGION_THRESHOLDS.sameAnimalOverlap;

/**
 * Which detected animal a confirmed observation is about.
 *
 * A region that places the animal names the detection it overlaps most. A whole-photo
 * confirmation ("this pet is in this photo") only names an animal when the photo has exactly one
 * the pet could be; with two dogs in the frame it does not say which, so it teaches nothing.
 * A region drawn on an original that was since replaced (`staleAt`) is read the same way: the pet is
 * still in the photo, but the box is about the old picture.
 * ponytail: ambiguous whole-photo confirmations are skipped; pick by agreement with the pet's
 * other references if too many confirmations go unused.
 */
export const observedAnimal = <T extends DetectedAnimal>(
  observation: StoredRegion & { staleAt?: Date | null },
  petSpecies: PetSpecies,
  detections: T[],
): T | null => {
  if (!observation.staleAt && placesAnimal(observation)) {
    let best: { detection: T; overlap: number } | null = null;
    for (const detection of detections) {
      const overlap = regionOverlap(observation, detection);
      if (overlap >= REGION_THRESHOLDS.sameAnimalOverlap && (!best || overlap > best.overlap)) {
        best = { detection, overlap };
      }
    }
    return best?.detection ?? null;
  }
  const compatible = detections.filter(({ species }) => isSpeciesCompatible(petSpecies, species));
  return compatible.length === 1 ? compatible[0] : null;
};

export interface AnimalMatchThresholds {
  /** A pet is proposed for an animal at or above this similarity to its confirmed animals. */
  candidateSimilarity: number;
  /** At or above this a proposal is a confident match. Still only a proposal. */
  confidentSimilarity: number;
  /** How many of a pet's closest confirmed animals the similarity averages. */
  neighbours: number;
}

export interface AnimalMatch extends PetMatch {
  detectionId: string;
}

/**
 * Which pet to propose for which animal in one photo.
 *
 * Each animal is compared on its own, so two pets in one photo each get their proposal. A pet is
 * one animal: it is proposed for the animal it matches best and no other. An animal the owner
 * already named (`settledDetectionIds`) gets no proposal, and a pet the owner already answered
 * for this photo, either way, is never proposed. Nothing here confirms anything.
 */
export const matchAnimals = (
  detections: DetectedAnimal[],
  references: PetReference[],
  answeredPetIds: ReadonlySet<string>,
  settledDetectionIds: ReadonlySet<string>,
  thresholds: AnimalMatchThresholds,
): AnimalMatch[] => {
  const scored: AnimalMatch[] = [];
  for (const detection of detections) {
    if (settledDetectionIds.has(detection.id)) {
      continue;
    }
    for (const pet of references) {
      if (answeredPetIds.has(pet.petId) || !isSpeciesCompatible(pet.species, detection.species)) {
        continue;
      }
      const score = neighbourSimilarity(detection.embedding, pet.embeddings, thresholds.neighbours);
      if (score >= thresholds.candidateSimilarity) {
        scored.push({
          detectionId: detection.id,
          petId: pet.petId,
          score: Math.min(1, score),
          confident: score >= thresholds.confidentSimilarity,
        });
      }
    }
  }
  scored.sort(
    (a, b) => b.score - a.score || a.petId.localeCompare(b.petId) || a.detectionId.localeCompare(b.detectionId),
  );
  const proposed = new Set<string>();
  return scored.filter(({ petId }) => !proposed.has(petId) && !!proposed.add(petId));
};
