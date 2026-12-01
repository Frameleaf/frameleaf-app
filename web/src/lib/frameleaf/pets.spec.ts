import {
  AssetVisibility,
  MlDestinationKind,
  PetObservationSource,
  PetObservationState,
  PetRecognitionRunStatus,
  PetRecognitionUnavailableReason,
  PetSpecies,
  type PetCandidateResponseDto,
  type PetObservationResponseDto,
  type PetResponseDto,
} from '@frameleaf/sdk';
import type { MessageFormatter } from 'svelte-i18n';
import { describe, expect, it } from 'vitest';
import {
  confidencePercent,
  confirmedObservations,
  isRecognitionRunActive,
  isStaleObservation,
  petThumbnailFocus,
  observationToCreate,
  recognitionDestinationKey,
  recognitionReasonKey,
  recognitionRunProgress,
  regionFromBox,
  filterPetsByName,
  findPet,
  groupCandidatesByAsset,
  isUnnamedPet,
  petAgeInYears,
  petPhotosFilter,
  petSpeciesOptions,
  petsSummary,
  reviewEmptyState,
  sortPets,
  speciesLabelKey,
} from '$lib/frameleaf/pets';
import en from '../../../../i18n/en.json';
import { animalCrop, animalOutline, candidatePlacesAnimal } from './pet-review-region';

const pet = (overrides: Partial<PetResponseDto> = {}): PetResponseDto =>
  ({
    id: 'pet-1',
    name: 'Biscuit',
    species: PetSpecies.Cat,
    birthDate: null,
    featuredAssetId: null,
    isHidden: false,
    isFavorite: false,
    assetCount: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }) as PetResponseDto;

const candidate = (overrides: Partial<PetCandidateResponseDto> = {}): PetCandidateResponseDto =>
  ({
    id: 'candidate-1',
    petId: 'pet-1',
    assetId: 'asset-1',
    score: 0.5,
    detectedSpecies: 'cat',
    modelName: 'pet-v1',
    modelRevision: 'r1',
    boundingBoxX1: 0,
    boundingBoxY1: 0,
    boundingBoxX2: 10,
    boundingBoxY2: 10,
    imageWidth: 100,
    imageHeight: 100,
    ...overrides,
  }) as PetCandidateResponseDto;

describe('pet names', () => {
  it('treats a blank name as not named yet', () => {
    expect(isUnnamedPet(pet({ name: '' }))).toBe(true);
    expect(isUnnamedPet(pet({ name: ' '.repeat(3) }))).toBe(true);
    expect(isUnnamedPet(pet({ name: 'Biscuit' }))).toBe(false);
  });

  it('filters case-insensitively and keeps everything for an empty query', () => {
    const pets = [pet({ id: 'a', name: 'Biscuit' }), pet({ id: 'b', name: 'Rufus' })];

    expect(filterPetsByName(pets, 'bisc').map(({ id }) => id)).toEqual(['a']);
    expect(filterPetsByName(pets, '  ').map(({ id }) => id)).toEqual(['a', 'b']);
  });

  it('sorts favorites first, then named alphabetically, then the unnamed', () => {
    const pets = [
      pet({ id: 'unnamed', name: '' }),
      pet({ id: 'rufus', name: 'Rufus' }),
      pet({ id: 'fav', name: 'Zebedee', isFavorite: true }),
      pet({ id: 'biscuit', name: 'Biscuit' }),
    ];

    expect(sortPets(pets).map(({ id }) => id)).toEqual(['fav', 'biscuit', 'rufus', 'unnamed']);
  });

  it('does not mutate the input', () => {
    const pets = [pet({ id: 'b', name: 'B' }), pet({ id: 'a', name: 'A' })];
    sortPets(pets);
    expect(pets.map(({ id }) => id)).toEqual(['b', 'a']);
  });
});

// DISCOVERY-P8: the People summary line, for pets.
describe('petsSummary', () => {
  const $t = ((key: string, options?: { values?: Record<string, unknown> }) =>
    `${key}(${Object.values(options?.values ?? {}).join(',')})`) as unknown as MessageFormatter;
  const pets = [
    pet({ id: 'a', assetCount: 3 }),
    pet({ id: 'b', assetCount: 11 }),
    pet({ id: 'c', isHidden: true, assetCount: 5 }),
  ];

  it('counts the shown pets and their photos, and says how many are hidden', () => {
    expect(petsSummary(pets, false, $t)).toBe(
      'frameleaf_pets_count(2) · frameleaf_people_photos_count(14) · frameleaf_pets_hidden_count(1)',
    );
  });

  it('counts hidden pets in while they are shown', () => {
    expect(petsSummary(pets, true, $t)).toBe('frameleaf_pets_count(3) · frameleaf_people_photos_count(19)');
  });

  it('says only the count when there are no pets', () => {
    expect(petsSummary([], false, $t)).toBe('frameleaf_pets_count(0)');
  });
});

describe('species', () => {
  it('produces a translation key rather than a raw enum value', () => {
    expect(speciesLabelKey(PetSpecies.SmallMammal)).toBe('frameleaf_pets_species_small_mammal');
  });

  it('offers every species the contract allows', () => {
    expect([...petSpeciesOptions()].sort()).toEqual(Object.values(PetSpecies).sort());
  });
});

describe('petAgeInYears', () => {
  const today = new Date('2026-09-22T00:00:00.000Z');

  it('counts whole years', () => {
    expect(petAgeInYears('2020-09-22', today)).toBe(6);
    expect(petAgeInYears('2020-09-23', today)).toBe(5);
  });

  it('returns nothing for a missing, unparseable or future birthday', () => {
    expect(petAgeInYears(null, today)).toBeNull();
    expect(petAgeInYears('not a date', today)).toBeNull();
    expect(petAgeInYears('2030-01-01', today)).toBeNull();
  });
});

describe('confidencePercent', () => {
  it('clamps and rounds', () => {
    expect(confidencePercent(0.614)).toBe(61);
    expect(confidencePercent(-3)).toBe(0);
    expect(confidencePercent(4)).toBe(100);
  });
});

describe('groupCandidatesByAsset', () => {
  it('shows one photo at a time with every pet proposed for it', () => {
    const groups = groupCandidatesByAsset([
      candidate({ id: 'c1', assetId: 'asset-1', petId: 'pet-1' }),
      candidate({ id: 'c2', assetId: 'asset-2', petId: 'pet-1' }),
      candidate({ id: 'c3', assetId: 'asset-1', petId: 'pet-2' }),
    ]);

    expect(groups).toHaveLength(2);
    expect(groups[0].assetId).toBe('asset-1');
    expect(groups[0].candidates.map(({ id }) => id)).toEqual(['c1', 'c3']);
    expect(groups[1].candidates.map(({ id }) => id)).toEqual(['c2']);
  });

  it('returns nothing for an empty queue', () => {
    expect(groupCandidatesByAsset([])).toEqual([]);
  });
});

describe('reviewEmptyState', () => {
  it('distinguishes "nothing can propose anything" from "nothing left to review"', () => {
    expect(reviewEmptyState({ candidateCount: 0, recognitionAvailable: false })).toBe('unavailable');
    expect(reviewEmptyState({ candidateCount: 0, recognitionAvailable: true })).toBe('reviewed');
    expect(reviewEmptyState({ candidateCount: 3, recognitionAvailable: true })).toBe('none');
    expect(reviewEmptyState({ candidateCount: 3, recognitionAvailable: false })).toBe('none');
  });
});

describe('findPet', () => {
  it('finds by id and returns nothing for an unknown one', () => {
    const pets = [pet({ id: 'a' }), pet({ id: 'b' })];
    expect(findPet(pets, 'b')?.id).toBe('b');
    expect(findPet(pets, 'c')).toBeUndefined();
  });
});

describe(petPhotosFilter.name, () => {
  it('narrows to the pet and keeps to what the library timeline shows', () => {
    expect(petPhotosFilter('pet-1')).toEqual({
      petIds: { any: ['pet-1'] },
      visibility: { in: [AssetVisibility.Timeline, AssetVisibility.Archive] },
      trashedAt: { eq: null },
    });
  });

  it('never asks for Locked or hidden media, so no elevated session is needed', () => {
    const { visibility } = petPhotosFilter('pet-1');
    expect(visibility?.in).not.toContain(AssetVisibility.Locked);
    expect(visibility?.in).not.toContain(AssetVisibility.Hidden);
  });

  it('returns a fresh filter each time, so a caller cannot mutate the next page', () => {
    expect(petPhotosFilter('pet-1')).not.toBe(petPhotosFilter('pet-1'));
  });
});

describe('pet recognition status (FL-58)', () => {
  it('names a LAN worker by its name and never says recognition runs on Frameleaf Cloud', () => {
    expect(recognitionDestinationKey(MlDestinationKind.FrameleafCloud)).toBeUndefined();
    expect(JSON.stringify(en)).not.toMatch(/Recognition runs on Frameleaf Cloud/);
    expect(en[recognitionDestinationKey(MlDestinationKind.Lan) as keyof typeof en]).toContain('{name}');
    expect(en[recognitionDestinationKey(MlDestinationKind.Local) as keyof typeof en]).toContain('this server');
  });

  it('has an actionable sentence for every reason the server can give', () => {
    for (const reason of Object.values(PetRecognitionUnavailableReason)) {
      expect(en[recognitionReasonKey(reason) as keyof typeof en], reason).toEqual(expect.any(String));
    }
  });

  it('follows a queued or running run only', () => {
    expect(isRecognitionRunActive({ status: PetRecognitionRunStatus.Queued })).toBe(true);
    expect(isRecognitionRunActive({ status: PetRecognitionRunStatus.Running })).toBe(true);
    expect(isRecognitionRunActive({ status: PetRecognitionRunStatus.Cancelled })).toBe(false);
    expect(isRecognitionRunActive(null)).toBe(false);
  });

  it('reads progress without dividing by zero', () => {
    expect(recognitionRunProgress({ assetCount: 0, processedCount: 0 })).toBe(0);
    expect(recognitionRunProgress({ assetCount: 4, processedCount: 1 })).toBe(0.25);
    expect(recognitionRunProgress({ assetCount: 4, processedCount: 9 })).toBe(1);
  });
});

describe('pet observations (FL-58)', () => {
  const observation = (overrides: Partial<PetObservationResponseDto> = {}): PetObservationResponseDto => ({
    id: 'o1',
    petId: 'p1',
    assetId: 'a1',
    state: PetObservationState.Confirmed,
    source: PetObservationSource.Manual,
    boundingBoxX1: null,
    boundingBoxY1: null,
    boundingBoxX2: null,
    boundingBoxY2: null,
    imageWidth: null,
    imageHeight: null,
    sourceChecksum: null,
    staleAt: null,
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
    ...overrides,
  });

  it('lists confirmed pets with regions to check first', () => {
    const list = confirmedObservations([
      observation({ id: 'fresh' }),
      observation({ id: 'rejected', state: PetObservationState.Rejected }),
      observation({ id: 'stale', staleAt: '2026-09-02T00:00:00.000Z' }),
    ]);

    expect(list.map(({ id }) => id)).toEqual(['stale', 'fresh']);
    expect(isStaleObservation(list[0])).toBe(true);
  });

  it('turns a drawn fraction box into the pixel region the API stores', () => {
    expect(regionFromBox({ x: 0.1, y: 0.2, width: 0.5, height: 0.25 }, { width: 1000, height: 800 })).toEqual({
      boundingBoxX1: 100,
      boundingBoxY1: 160,
      boundingBoxX2: 600,
      boundingBoxY2: 360,
      imageWidth: 1000,
      imageHeight: 800,
    });
  });

  it('writes a removed decision back as it was, naming the photo on screen', () => {
    expect(observationToCreate(observation(), 'sum')).toEqual({ assetId: 'a1', expectedChecksum: 'sum' });
    expect(
      observationToCreate(
        observation({
          boundingBoxX1: 1,
          boundingBoxY1: 2,
          boundingBoxX2: 3,
          boundingBoxY2: 4,
          imageWidth: 10,
          imageHeight: 10,
        }),
      ),
    ).toEqual({
      assetId: 'a1',
      boundingBoxX1: 1,
      boundingBoxY1: 2,
      boundingBoxX2: 3,
      boundingBoxY2: 4,
      imageWidth: 10,
      imageHeight: 10,
    });
  });
});

describe('petThumbnailFocus', () => {
  it('crops dogs and cats high, towards the head', () => {
    expect(petThumbnailFocus(PetSpecies.Dog)).toBe('50% 20%');
    expect(petThumbnailFocus(PetSpecies.Cat)).toBe('50% 20%');
  });

  it('keeps the centre crop for other species and an unknown one', () => {
    expect(petThumbnailFocus(PetSpecies.Fish)).toBe('50% 50%');
    expect(petThumbnailFocus(null)).toBe('50% 50%');
  });
});

describe('a proposal about one animal (FL-1880)', () => {
  const region = { boundingBoxX1: 400, boundingBoxY1: 100, boundingBoxX2: 800, boundingBoxY2: 700 };
  const dog = candidate({ ...region, imageWidth: 1200, imageHeight: 800 });
  const whole = candidate({
    boundingBoxX1: 0,
    boundingBoxY1: 0,
    boundingBoxX2: 1200,
    boundingBoxY2: 800,
    imageWidth: 1200,
    imageHeight: 800,
  });

  it('tells an animal from a whole-photo reading', () => {
    expect(candidatePlacesAnimal(dog)).toBe(true);
    expect(candidatePlacesAnimal(whole)).toBe(false);
    expect(candidatePlacesAnimal(candidate({ ...region, imageWidth: 0, imageHeight: 0 }))).toBe(false);
    // the server's rule: a box over 95% of the photo is a whole-photo reading, and is answered as one
    expect(
      candidatePlacesAnimal(
        candidate({
          ...region,
          boundingBoxX1: 0,
          boundingBoxY1: 0,
          boundingBoxX2: 1180,
          boundingBoxY2: 800,
          imageWidth: 1200,
          imageHeight: 800,
        }),
      ),
    ).toBe(false);
  });

  it('outlines the animal on its photo', () => {
    expect(animalOutline(dog)).toEqual({ left: '33.33%', top: '12.5%', width: '33.33%', height: '75%' });
  });

  it('cuts a square from the region, towards the head for a dog', () => {
    // A 400 x 600 region in a 64 px tile: 400 px of photo across, so the photo is drawn at 0.16.
    expect(animalCrop(dog, 64, 'dog')).toEqual({ backgroundSize: '192px 128px', backgroundPosition: '-64px -22.4px' });
    expect(animalCrop(dog, 64, 'horse').backgroundPosition).toBe('-64px -32px');
  });
});
