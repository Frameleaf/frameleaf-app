import type { PetResponseDto } from '@frameleaf/sdk';
import { leadRows, personRow, petRow, pickRows, sortRows, type PeopleRow } from '$lib/frameleaf/people-rows';
import { peopleListItemFactory } from '@test-data/factories/person-factory';

const person = (id: string, change: object = {}) =>
  personRow(
    peopleListItemFactory.build({ id, name: id, isHidden: false, isFavorite: false, categoryIds: [], ...change }),
  );
const pet = (id: string, change: object = {}) =>
  petRow({ id, name: id, assetCount: 1, isHidden: false, isFavorite: false, ...change } as PetResponseDto);
const ids = (rows: PeopleRow[]) => rows.map(({ id }) => id);

describe('people and pets as rows', () => {
  it('keeps a pet and a person with the same id apart', () => {
    expect(ids([person('a'), pet('a')])).toEqual(['a', 'pet:a']);
  });

  it('sorts people and pets together, whoever has no name last', () => {
    const rows = [
      person('none', { name: '', assetCount: 9, lastSeenAt: null }),
      person('Zoe', { assetCount: 2, lastSeenAt: '2026-03-01T00:00:00.000Z' }),
      pet('Biscuit', { assetCount: 5, lastSeenAt: '2026-01-01T00:00:00.000Z' }),
    ];
    expect(ids(sortRows(rows, 'name'))).toEqual(['pet:Biscuit', 'Zoe', 'none']);
    expect(ids(sortRows(rows, 'name', 'desc'))).toEqual(['Zoe', 'pet:Biscuit', 'none']);
    expect(ids(sortRows(rows, 'count'))).toEqual(['none', 'pet:Biscuit', 'Zoe']);
    expect(ids(sortRows(rows, 'recent'))).toEqual(['Zoe', 'pet:Biscuit', 'none']);
  });

  it('narrows by tab, category and search', () => {
    const rows = [person('Ada', { categoryIds: ['family'] }), person('Bo', { isHidden: true }), pet('Rex')];
    const pick = (change: object) =>
      ids(pickRows(rows, { show: 'all', categoryIds: [], search: '', asking: new Set(['pet:Rex']), ...change }));
    expect(pick({ show: 'hidden' })).toEqual(['Bo']);
    expect(pick({ show: 'pets' })).toEqual(['pet:Rex']);
    expect(pick({ show: 'look' })).toEqual(['pet:Rex']);
    expect(pick({ categoryIds: ['family'] })).toEqual(['Ada']);
    expect(pick({ search: 'b' })).toEqual(['Bo']);
  });

  it('leads with favorites, filled up to four, and never with somebody who has no photos', () => {
    const rows = [
      person('empty', { assetCount: 0, isFavorite: true }),
      person('fav', { assetCount: 1, isFavorite: true }),
      ...[2, 3, 4, 5].map((assetCount) => person(`p${assetCount}`, { assetCount })),
    ];
    expect([...leadRows(rows)]).toEqual(['fav', 'p5', 'p4', 'p3']);
  });
});
