import { groupTripStops, groupVisits, isHomeName, simplifyRing } from 'src/utils/places.js';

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

  it('groups a trip of 20,000 photos in one pass', () => {
    const photos = Array.from({ length: 20_000 }, (_, index) => ({
      id: String(index),
      localDateTime: new Date(index * 1000),
      latitude: 51,
      longitude: -114,
      city: index % 2 ? 'Banff' : 'Canmore',
      state: null,
      country: 'Canada',
      score: null,
    }));
    const started = performance.now();
    expect(groupTripStops(photos)).toHaveLength(20_000);
    // took 6 s when each change of place looked through the rest of the trip
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('splits photos without a place name by distance', () => {
    const at = (id: string, minute: number, latitude: number, longitude: number) => ({
      id,
      localDateTime: new Date(Date.UTC(2020, 0, 1, 0, minute)),
      latitude,
      longitude,
      city: null,
      state: null,
      country: null,
      score: null,
    });
    const stops = groupTripStops([at('1', 0, 51, -114), at('2', 1, 51.1, -114), at('3', 2, -33.9, 151.2)]);
    expect(stops.map((stop) => stop.map(({ id }) => id))).toEqual([['1', '2'], ['3']]);
  });
});
