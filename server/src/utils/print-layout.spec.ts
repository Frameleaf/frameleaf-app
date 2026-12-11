import { describe, expect, it } from 'vitest';
import { BOOK_SIZES } from 'src/utils/print-catalogue.js';
import {
  type LayoutPhoto,
  autoLayout,
  bookWarnings,
  calendarMonths,
  distinctPhotos,
  monthGrid,
} from 'src/utils/print-layout.js';

/** Fixture photos: one a day through 2026 at noon, scores cycling 40..99, 4000×3000 unless set. */
const photo = (index: number, extra: Partial<LayoutPhoto> = {}): LayoutPhoto => ({
  id: `p${String(index).padStart(3, '0')}`,
  date: new Date(Date.UTC(2026, 0, 1 + index * 3, 12)).toISOString(),
  score: 40 + ((index * 37) % 60),
  width: 4000,
  height: 3000,
  isVideo: false,
  stackId: null,
  checksum: `c${index}`,
  title: `Photo ${index}`,
  ...extra,
});
const fixture = Array.from({ length: 60 }, (_, index) => photo(index));

describe('autoLayout', () => {
  it('is deterministic whatever order the photos come in', () => {
    const a = autoLayout(fixture, { pages: 24 });
    const b = autoLayout(fixture.toReversed(), { pages: 24 });
    expect(b).toEqual(a);
  });

  it('fills the book: one spread per two pages, 2 to 4 photos or a hero', () => {
    const { spreads, left } = autoLayout(fixture, { pages: 24 });
    expect(spreads).toHaveLength(12);
    for (const spread of spreads) {
      expect(spread.layout === 'hero' ? [1] : [2, 3, 4]).toContain(spread.photoIds.length);
    }
    const placed = spreads.flatMap((spread) => spread.photoIds);
    expect(new Set(placed).size).toBe(placed.length);
    expect(placed.length + left).toBe(60);
  });

  it('gives photos scoring 93 or more a spread to themselves', () => {
    const { spreads } = autoLayout(fixture, { pages: 24 });
    const heroes = fixture.filter((entry) => entry.score >= 93).map((entry) => entry.id);
    for (const id of heroes) {
      expect(spreads.find((spread) => spread.photoIds.includes(id))?.layout).toBe('hero');
    }
  });

  it('keeps spreads in date order and puts the best of each group in the largest place', () => {
    const { spreads } = autoLayout(fixture, { pages: 24 });
    const byId = new Map(fixture.map((entry) => [entry.id, entry]));
    const firstDates = spreads.map((spread) => spread.photoIds.map((id) => byId.get(id)!.date).toSorted()[0]);
    expect(firstDates).toEqual(firstDates.toSorted());
    for (const spread of spreads) {
      const scores = spread.photoIds.map((id) => byId.get(id)!.score);
      expect(scores[0]).toBe(Math.max(...scores));
    }
  });

  it('makes the best photo the cover and leaves out videos and tiny photos', () => {
    const list = [
      ...fixture.slice(0, 10),
      photo(70, { score: 100, isVideo: true }),
      photo(71, { score: 100, width: 600, height: 400 }),
    ];
    const { coverId, spreads } = autoLayout(list, { pages: 24 });
    const best = fixture.slice(0, 10).toSorted((a, b) => b.score - a.score)[0];
    expect(coverId).toBe(best.id);
    const placed = spreads.flatMap((spread) => spread.photoIds);
    expect(placed).not.toContain('p070');
    expect(placed).not.toContain('p071');
  });
});

describe('distinctPhotos', () => {
  it('keeps the best of a stack, a repeated file and a burst', () => {
    const base = Date.UTC(2026, 5, 1, 12);
    const at = (ms: number) => new Date(base + ms).toISOString();
    const list = [
      photo(1, { stackId: 's', score: 50 }),
      photo(2, { stackId: 's', score: 80 }),
      photo(3, { checksum: 'same', score: 70 }),
      photo(4, { checksum: 'same', score: 60 }),
      photo(5, { date: at(0), score: 90 }),
      photo(6, { date: at(1500), score: 95 }),
      photo(7, { date: at(1500), score: 10, width: 3000, height: 4000 }),
    ];
    expect(
      distinctPhotos(list)
        .map((entry) => entry.id)
        .toSorted(),
    ).toEqual(['p002', 'p003', 'p006', 'p007']);
  });
});

describe('bookWarnings', () => {
  it('warns about a book with no photos placed', () => {
    const warnings = bookWarnings({ pages: 24, spreads: [] }, BOOK_SIZES[0], new Map());
    expect(warnings.length).toBeGreaterThan(0);
  });
});

describe('calendarMonths', () => {
  it('picks the best photo of each month from the start month, borrowing when a month has none', () => {
    const list = [
      photo(1, { date: '2026-03-05T12:00:00.000Z', score: 60 }),
      photo(2, { date: '2026-03-09T12:00:00.000Z', score: 90 }),
      photo(3, { date: '2026-07-01T12:00:00.000Z', score: 70 }),
    ];
    const months = calendarMonths(list, { year: 2027, start: 2 });
    expect(months).toHaveLength(12);
    expect(months[0]).toEqual({ month: 2, year: 2027, photoId: 'p002', borrowed: false });
    expect(months[4]).toEqual({ month: 6, year: 2027, photoId: 'p003', borrowed: false });
    expect(months[1]).toMatchObject({ month: 3, photoId: 'p001', borrowed: true });
    expect(months[11]).toMatchObject({ month: 1, year: 2028, photoId: null, borrowed: true });
  });
});

describe('monthGrid', () => {
  it('lays February 2027 out from Sunday or Monday', () => {
    expect(monthGrid(2027, 1, 0)[0]).toEqual([null, 1, 2, 3, 4, 5, 6]);
    expect(monthGrid(2027, 1, 1)[0]).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });
});
