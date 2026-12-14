import { describe, expect, it } from 'vitest';
import {
  AskWords,
  describeSearch,
  takeAskDates,
  takeAskFavorite,
  takeAskRating,
  takeAskType,
} from 'src/utils/ask-search.js';

const now = new Date('2026-12-14T12:00:00.000Z');
const dates = (query: string, at = now) => {
  const words = new AskWords(query);
  const range = takeAskDates(words, at);
  return [range?.after?.toISOString().slice(0, 10), range?.before?.toISOString().slice(0, 10), words.phrase];
};

describe('FL-2113 Ask Search rules', () => {
  it.each([
    ['lake last summer', '2026-06-01', '2026-08-31', 'lake'],
    ['last winter', '2025-12-01', '2026-02-28', ''],
    ['this winter', '2026-12-01', '2027-02-28', ''],
    ['summer 2024', '2024-06-01', '2024-08-31', ''],
    ['photos from Banff in July 2026', '2026-07-01', '2026-07-31', 'Banff'],
    ['skiing in March', '2026-03-01', '2026-03-31', 'skiing'],
    ['beach in July?', '2026-07-01', '2026-07-31', 'beach'],
    ['cats 2019', '2019-01-01', '2019-12-31', 'cats'],
    ['videos since 2020', '2020-01-01', undefined, 'videos'],
    ['before April 2024', undefined, '2024-04-01', ''],
    ['last week', '2026-12-06', '2026-12-12', ''],
    ['last month', '2026-11-01', '2026-11-30', ''],
    ['last year', '2025-01-01', '2025-12-31', ''],
    ['may we march together', undefined, undefined, 'may we march together'],
  ])('reads the dates of "%s"', (query, after, before, rest) => {
    expect(dates(query)).toEqual([after, before, rest]);
  });

  it('means the summer that ended, or last year’s month when this year’s is still to come', () => {
    expect(dates('last summer', new Date('2026-05-15T00:00:00Z')).slice(0, 2)).toEqual(['2025-06-01', '2025-08-31']);
    expect(dates('last summer', new Date('2026-07-15T00:00:00Z')).slice(0, 2)).toEqual(['2025-06-01', '2025-08-31']);
    expect(dates('in October', new Date('2026-05-15T00:00:00Z')).slice(0, 2)).toEqual(['2025-10-01', '2025-10-31']);
    expect(dates('last winter', new Date('2026-01-15T00:00:00Z')).slice(0, 2)).toEqual(['2024-12-01', '2025-02-28']);
    expect(dates('this winter', new Date('2026-01-15T00:00:00Z')).slice(0, 2)).toEqual(['2025-12-01', '2026-02-28']);
    expect(dates('last month', new Date('2026-01-15T00:00:00Z')).slice(0, 2)).toEqual(['2025-12-01', '2025-12-31']);
  });

  it.each([
    ['5 star', 5],
    ['5-star photos', 5],
    ['three stars', 3],
    ['rated 4', 4],
    ['★★', 2],
    ['star trails', undefined],
    ['15 stars', undefined],
  ])('reads the rating of "%s"', (query, rating) => {
    expect(takeAskRating(new AskWords(query))).toBe(rating);
  });

  it('reads both spellings of favourite, and photos or videos', () => {
    for (const word of ['favorite', 'favourite', 'Favourites', 'starred']) {
      expect(takeAskFavorite(new AskWords(`${word} photos`))).toBe(true);
    }
    expect(takeAskType(new AskWords('favourite videos'))).toBe('VIDEO');
    expect(takeAskType(new AskWords('Emma’s pictures'))).toBe('IMAGE');
    expect(takeAskType(new AskWords('photos and videos'))).toBeUndefined();
  });

  it('takes out whole names only, whatever their accents, and leaves the words that say something', () => {
    const words = new AskWords('Zoë’s dog by the red barn, with Anne-Marie');
    expect(words.takeName('Zo')).toBe(false);
    expect(words.takeName('Zoe')).toBe(true);
    expect(words.takeName('anne-marie')).toBe(true);
    expect(words.phrase).toBe('dog by the red barn');
    expect(new AskWords('show me all of my photos').phrase).toBe('');
  });

  it('describes a search without field names', () => {
    expect(
      describeSearch({ type: 'IMAGE', favorite: true, rating: 5, people: ['Emma'], city: 'Banff', visual: 'lake' }),
    ).toBe('Favorite photos rated 5 stars of Emma in Banff that look like “lake”');
  });
});
