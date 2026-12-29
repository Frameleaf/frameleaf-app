import {
  atlasBounds,
  daysWords,
  distanceWords,
  findAtlas,
  groupAtlas,
  landmarkItem,
  sortAtlas,
  spotOf,
  townItem,
} from '$lib/frameleaf/atlas';

const town = (city: string, assetCount: number, extra = {}) =>
  townItem({
    city,
    state: 'Alberta',
    country: 'Canada',
    assetCount,
    coverAssetId: `${city}-cover`,
    community: null,
    latitude: 51,
    longitude: -114,
    lastTakenAt: '2024-06-01T23:30:00.000Z',
    ...extra,
  });
const labels = { unknownCountry: 'Unknown', unknownState: 'Other' };

describe('atlas', () => {
  it('names a town and a community in it, and searches for exactly that place', () => {
    const calgary = town('Calgary', 9, {
      placeNamesLocalized: { city: 'Calgarie', state: 'Alberta', country: 'Kanada' },
    });
    expect(calgary).toMatchObject({ kind: 'city', name: 'Calgarie', where: 'Alberta, Kanada', lastDay: '2024-06-01' });
    const inglewood = town('Calgary', 4, { community: 'Inglewood' });
    expect(inglewood).toMatchObject({
      kind: 'community',
      name: 'Inglewood',
      where: 'Calgary',
      filter: { city: { eq: 'Calgary' }, community: { eq: 'Inglewood' } },
    });
    expect(inglewood.id).not.toBe(calgary.id);
    // two towns of one name are two places
    expect(town('Calgary', 1, { state: null }).id).not.toBe(calgary.id);
  });

  it('files places under their country and region, and counts each photo once', () => {
    const park = landmarkItem({
      id: 'Q1',
      name: 'Banff National Park',
      kind: 'national_park',
      assetCount: 5,
      coverAssetId: 'x',
      state: 'Alberta',
      country: 'Canada',
    });
    const [canada, ...others] = groupAtlas(
      [park, town('Banff', 5), town('Calgary', 9), town('Calgary', 4, { community: 'Inglewood' })],
      labels,
    );
    expect(others).toEqual([]);
    expect(canada).toMatchObject({ name: 'Canada', count: 14 });
    expect(canada.regions).toHaveLength(1);
    expect(canada.regions[0].items).toHaveLength(4);
    expect(groupAtlas([town('Nowhere', 1, { state: null, country: null })], labels)[0].name).toBe('Unknown');
  });

  it('finds by name first letters, region and country', () => {
    const list = [town('Calgary', 9), town('Banff', 5)];
    expect(findAtlas(list, 'ban').map(({ name }) => name)).toEqual(['Banff']);
    expect(findAtlas(list, 'canada')).toHaveLength(2);
    expect(findAtlas(list, ' ')).toHaveLength(2);
  });

  it('sorts either way, by name when level', () => {
    const list = [town('B', 1), town('A', 1), town('C', 3)];
    expect(sortAtlas(list, 'items', false).map(({ name }) => name)).toEqual(['C', 'A', 'B']);
    expect(sortAtlas(list, 'name', true).map(({ name }) => name)).toEqual(['A', 'B', 'C']);
  });

  it('covers places on both sides of the date line the short way', () => {
    const fiji = { latitude: -17, longitude: 178 };
    const samoa = { latitude: -14, longitude: -172 };
    expect(atlasBounds([fiji, samoa])).toEqual({ west: 178, east: 188, south: -17, north: -14 });
    expect(spotOf([fiji, samoa])!.longitude).toBeCloseTo(-177);
    expect(spotOf([{ latitude: null, longitude: null }])).toBeNull();
  });

  it('looks at stops within one city from closer than at a country', () => {
    const paris = [
      { latitude: 48.876, longitude: 2.359 },
      { latitude: 48.833, longitude: 2.355 },
    ];
    expect(spotOf(paris)!.zoom).toBe(11);
    expect(spotOf(paris, 14)!.zoom).toBeGreaterThan(11);
    expect(
      spotOf(
        [
          { latitude: 48, longitude: 2 },
          { latitude: 43, longitude: 5 },
        ],
        14,
      )!.zoom,
    ).toBeLessThan(10);
  });

  it('writes distances and days', () => {
    expect(distanceWords(850, 'en')).toBe('850 m');
    expect(distanceWords(4200, 'en')).toBe('4.2 km');
    expect(distanceWords(1_240_000, 'en')).toBe('1,240 km');
    expect(daysWords('2024-06-01', '2024-06-04', 'en')).toMatch(/June 1\s–\s4, 2024/);
    expect(daysWords('2024-06-01', '2024-06-01', 'en')).toBe('June 1, 2024');
  });
});
