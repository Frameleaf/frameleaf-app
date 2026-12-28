import { groupTripStops, groupVisits, isHomeName, metersToPlace, simplifyRing } from 'src/utils/places.js';

describe('places', () => {
  it.each(['Home', ' home ', 'HOME', 'Zuhause', 'дом', 'EV', '自宅'])('takes %s for home', (name) => {
    expect(isHomeName(name)).toBe(true);
  });

  it.each(['Home office', 'Cabin', ''])('does not take %s for home', (name) => {
    expect(isHomeName(name)).toBe(false);
  });

  it('leaves out ring points that do not show, and keeps the corners and the closing point', () => {
    const ring: [number, number][] = [
      [0, 0],
      [5, 0.01],
      [10, 0],
      [10, 10],
      [0, 10],
      [0, 0],
    ];
    expect(simplifyRing(ring, 0.1)).toEqual([
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
      [0, 0],
    ]);
    expect(simplifyRing(ring, 0.001)).toEqual(ring);
    expect(simplifyRing(ring, 100)).toHaveLength(2);
  });

  it('measures to the nearest edge, also across 180 degrees', () => {
    const square = (west: number, east: number): [number, number][] => [
      [west, -1],
      [east, -1],
      [east, 1],
      [west, 1],
      [west, -1],
    ];
    const place = { latitude: 0, longitude: 1.5, radiusM: 1 };
    expect(metersToPlace({ latitude: 0, longitude: 0 }, { ...place, areas: [square(1, 2)] })).toBeCloseTo(111_320, -1);
    expect(metersToPlace({ latitude: 0, longitude: 179.5 }, { ...place, areas: [square(-179.5, -178)] })).toBeCloseTo(
      111_320,
      -1,
    );
    expect(
      metersToPlace({ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 1, radiusM: 1000, areas: [] }),
    ).toBeCloseTo(110_319, -2);
  });

  it('joins days at most two apart into one visit, newest first', () => {
    const day = (day: string, count: number, ...assetIds: string[]) => ({ day, count, assetIds });
    expect(
      groupVisits([day('2020-02-28', 5, 'a', 'b'), day('2020-03-01', 1, 'c'), day('2020-03-04', 2, 'd')], 2),
    ).toEqual([
      { startDate: '2020-03-04', endDate: '2020-03-04', assetCount: 2, assetIds: ['d'] },
      { startDate: '2020-02-28', endDate: '2020-03-01', assetCount: 6, assetIds: ['a', 'b'] },
    ]);
  });

  it('follows a trip from place to place and back', () => {
    const photo = (id: string, city: string, minute: number) => ({
      id,
      city,
      state: null,
      country: null,
      latitude: 0,
      longitude: 0,
      score: null,
      localDateTime: new Date(Date.UTC(2020, 0, 1, 0, minute)),
    });
    const stops = groupTripStops([
      photo('1', 'Banff', 1),
      photo('2', 'Jasper', 2),
      photo('3', 'Banff', 2),
      photo('4', 'Jasper', 3),
      photo('5', 'Banff', 4),
    ]);
    expect(stops.map((stop) => stop.map(({ id }) => id))).toEqual([['1', '3'], ['2', '4'], ['5']]);
  });
});
