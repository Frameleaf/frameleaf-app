import { describe, expect, it } from 'vitest';
import { SPECIES_LABELS } from 'src/constants/species-labels.js';
import { WildlifeVocabulary, closestSpecies, findSpecies, nameSpecies } from 'src/utils/wildlife.js';

// unit vectors along one axis each: 0 bird gate, 1 mammal gate, 2 pet, 3 cardinal, 4 blue jay, 5 red fox
const axis = (index: number) => {
  const vector = new Float32Array(8);
  vector[index] = 1;
  return vector;
};
const mix = (...parts: [number, number][]) => {
  const vector = new Float32Array(8);
  for (const [index, weight] of parts) {
    vector[index] = weight;
  }
  return vector;
};

const vocabulary: WildlifeVocabulary = {
  gates: [
    { group: 'Birds', embedding: axis(0) },
    { group: 'Mammals', embedding: axis(1) },
  ],
  pets: [axis(2)],
  species: [
    { name: 'Northern cardinal', group: 'Birds', embedding: axis(3) },
    { name: 'Blue jay', group: 'Birds', embedding: axis(4) },
    { name: 'Red fox', group: 'Mammals', embedding: axis(5) },
  ],
};
const options = { minSimilarity: 0.3, scope: 'all' as const };

describe('nameSpecies', () => {
  it('names a bird whose group is clearly there', () => {
    expect(nameSpecies(mix([0, 0.6], [3, 0.7], [4, 0.2]), vocabulary, options)).toMatchObject({
      name: 'Northern cardinal',
      group: 'Birds',
    });
  });

  it('names nothing when no group passes', () => {
    expect(nameSpecies(mix([0, 0.1], [3, 0.9]), vocabulary, options)).toBeNull();
  });

  it('leaves pets to Pets', () => {
    expect(nameSpecies(mix([0, 0.4], [2, 0.8], [3, 0.4]), vocabulary, options)).toBeNull();
  });

  it('opens only a group whose own gate beats the pets', () => {
    // the bird gate is clear but a pet scores higher; the mammal gate beats the pet
    const photo = mix([0, 0.4], [1, 0.7], [2, 0.5], [3, 0.6], [5, 0.3]);
    expect(nameSpecies(photo, vocabulary, options)).toMatchObject({ name: 'Red fox' });
  });

  it('names nothing when two species are too close to call', () => {
    expect(nameSpecies(mix([0, 0.6], [3, 0.5], [4, 0.5]), vocabulary, options)).toBeNull();
  });

  it('only looks at species of the groups that passed', () => {
    expect(nameSpecies(mix([0, 0.6], [5, 0.9], [4, 0.3]), vocabulary, options)).toMatchObject({ name: 'Blue jay' });
  });

  it('names only birds when the scope is birds', () => {
    expect(nameSpecies(mix([1, 0.6], [5, 0.7]), vocabulary, { ...options, scope: 'birds' })).toBeNull();
  });
});

describe('closestSpecies', () => {
  it('lists the closest names first', () => {
    expect(closestSpecies(mix([4, 0.9], [3, 0.3]), vocabulary, 2)).toEqual([
      { name: 'Blue jay', group: 'Birds' },
      { name: 'Northern cardinal', group: 'Birds' },
    ]);
  });
});

describe('species vocabulary', () => {
  it('has no duplicate names', () => {
    const names = SPECIES_LABELS.map(({ name }) => name.toLowerCase());
    expect(new Set(names).size).toBe(names.length);
  });

  it('finds a name whatever its case', () => {
    expect(findSpecies('  northern CARDINAL ')).toMatchObject({ name: 'Northern cardinal', group: 'Birds' });
    expect(findSpecies('Dragon')).toBeUndefined();
  });
});
