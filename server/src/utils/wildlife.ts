import { SPECIES_LABELS, SpeciesGroup } from 'src/constants/species-labels.js';
import { dot, l2Normalize } from 'src/utils/embedding.js';

/** FL-1002: the wildlife name on a photo, kept as its own field (`asset_metadata`, a free-string key). */
export const WILDLIFE_KEY = 'frameleaf.wildlife';

/**
 * `source` auto: named by Frameleaf. user: the owner chose the name. none: the owner said it isn't wildlife,
 * so it is never named again. `auto*` keeps what Frameleaf found, so a correction can be undone.
 */
export type WildlifeRecord = {
  name: string | null;
  group: SpeciesGroup | null;
  source: 'auto' | 'user' | 'none';
  autoName: string | null;
  autoGroup: SpeciesGroup | null;
};

/** The general labels that open each group: a species is only looked for once its group is clearly there. */
export const WILDLIFE_GATES: Record<SpeciesGroup, string[]> = {
  Birds: ['bird', 'eagle', 'owl', 'parrot', 'penguin', 'flamingo', 'peacock', 'swan', 'duck', 'goose'],
  Mammals: [
    'lion',
    'tiger',
    'bear',
    'wolf',
    'fox',
    'deer',
    'elk',
    'moose',
    'elephant',
    'giraffe',
    'zebra',
    'kangaroo',
    'koala',
    'monkey',
    'gorilla',
    'panda',
    'squirrel',
  ],
  Reptiles: ['turtle', 'lizard', 'snake', 'crocodile'],
  Amphibians: ['frog', 'toad', 'salamander'],
  Insects: ['butterfly', 'bee', 'beetle', 'dragonfly', 'moth'],
};

/** Pets and farm animals keep their own names (Pets): a photo that looks more like one of these is not named. */
export const PET_LABELS = ['dog', 'cat', 'horse', 'cow', 'sheep', 'goat', 'pig', 'chicken', 'rabbit', 'hamster'];

const NOUN: Record<SpeciesGroup, string> = {
  Birds: 'bird',
  Mammals: 'wild animal',
  Reptiles: 'reptile',
  Amphibians: 'amphibian',
  Insects: 'insect',
};

/** The setting; off when a config file approved before it existed leaves it out (`ADDED_CONFIG_PATHS`). */
export const wildlifeSetting = (clip: {
  wildlife?: { enabled: boolean; scope: 'all' | 'birds' };
}): { enabled: boolean; scope: 'all' | 'birds' } => clip.wildlife ?? { enabled: false, scope: 'all' };

export const speciesPrompt = (name: string, group: SpeciesGroup) => `a photo of a ${name}, a type of ${NOUN[group]}`;

export type WildlifeVocabulary = {
  gates: { group: SpeciesGroup; embedding: Float32Array }[];
  pets: Float32Array[];
  species: { name: string; group: SpeciesGroup; embedding: Float32Array }[];
};

// ponytail: uncalibrated. The top name must beat the runner-up by this much, or the photo stays unnamed
// (look-alike species). Measure on a labelled bird set and adjust.
export const SPECIES_MARGIN = 0.01;

/**
 * The species a photo shows, or null: its group must score at least `minSimilarity` (and above any pet or farm
 * animal), then the best species of the open groups must beat the runner-up by `SPECIES_MARGIN`.
 */
export const nameSpecies = (
  embedding: Float32Array,
  vocabulary: WildlifeVocabulary,
  options: { minSimilarity: number; scope: 'all' | 'birds' },
): { name: string; group: SpeciesGroup; score: number } | null => {
  const vector = l2Normalize(embedding);
  const petBest = Math.max(-1, ...vocabulary.pets.map((pet) => dot(vector, pet)));
  // a group opens only when its own gate is clear and beats every pet and farm animal
  const open = new Set<SpeciesGroup>();
  for (const { group, embedding: gate } of vocabulary.gates) {
    if (options.scope === 'birds' && group !== 'Birds') {
      continue;
    }
    const score = dot(vector, gate);
    if (score >= options.minSimilarity && score > petBest) {
      open.add(group);
    }
  }
  if (open.size === 0) {
    return null;
  }

  const scored = vocabulary.species
    .filter(({ group }) => open.has(group))
    .map(({ name, group, embedding: species }) => ({ name, group, score: dot(vector, species) }))
    .toSorted((a, b) => b.score - a.score);
  const [best, next] = scored;
  if (!best || (next && best.score - next.score < SPECIES_MARGIN)) {
    return null;
  }
  return best;
};

/** The closest names for a photo, best first: the "Not right?" picker's suggestions. */
export const closestSpecies = (embedding: Float32Array, vocabulary: WildlifeVocabulary, limit = 5) => {
  const vector = l2Normalize(embedding);
  return vocabulary.species
    .map(({ name, group, embedding: species }) => ({ name, group, score: dot(vector, species) }))
    .toSorted((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ name, group }) => ({ name, group }));
};

const BY_NAME = new Map(SPECIES_LABELS.map((species) => [species.name.toLowerCase(), species]));
export const findSpecies = (name: string) => BY_NAME.get(name.trim().toLowerCase());

export { CLIP_ZERO_SHOT_PROMPT as gatePrompt } from 'src/constants/clip-zero-shot-labels.js';
