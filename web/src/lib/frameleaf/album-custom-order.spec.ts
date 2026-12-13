import type { AlbumTextCardResponseDto } from '@frameleaf/sdk';
import { describe, expect, it } from 'vitest';
import {
  applyPlacement,
  inOrder,
  mergeOrder,
  orderSections,
  photoSeams,
  placementAt,
  placementStep,
  type OrderedEntry,
} from '$lib/frameleaf/album-custom-order';

const card = (id: string, position: number, heading = id): AlbumTextCardResponseDto => ({
  id,
  albumId: 'album',
  heading,
  body: '',
  position,
  afterAssetId: null,
  createdById: null,
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
});
const photo = (id: string, position: number | null) => ({ asset: { id }, position });
const ids = (entries: OrderedEntry<{ id: string }>[]) => entries.map(({ id }) => id);

describe('album custom order (FL-869, FL-881)', () => {
  const entries = mergeOrder(
    [photo('a', 1), photo('b', 2), photo('c', 3), photo('d', 4)],
    [card('x', 2.5), card('first', 0.5)],
  );

  it('puts each card before the first photo placed after it', () => {
    expect(ids(entries)).toEqual(['first', 'a', 'b', 'x', 'c', 'd']);
  });

  it('keeps a photo without a position after the photo before it', () => {
    expect(ids(mergeOrder([photo('a', 1), photo('new', null)], [card('end', 5)]))).toEqual(['a', 'new', 'end']);
  });

  it('starts a new run of photos at each card, with no empty run before the first card', () => {
    const sections = orderSections(entries);
    expect(sections.map(({ card, assets }) => [card?.id ?? null, assets.map(({ id }) => id)])).toEqual([
      ['first', ['a', 'b']],
      ['x', ['c', 'd']],
    ]);
    expect(orderSections(mergeOrder([photo('a', 1)], []))).toEqual([{ card: null, assets: [{ id: 'a' }] }]);
    expect(orderSections([])).toEqual([{ card: null, assets: [] }]);
  });

  it('places a dropped block before or after the photo it lands on', () => {
    expect(placementAt(entries, ['d'], 'a', 'before')).toEqual({ afterTextCardId: 'first' });
    expect(placementAt(entries, ['d'], 'first', 'before')).toEqual({ afterAssetId: null });
    expect(placementAt(entries, ['a', 'b'], 'c', 'after')).toEqual({ afterAssetId: 'c' });
    expect(placementAt(entries, ['a', 'b'], 'c', 'before')).toEqual({ afterTextCardId: 'x' });
    expect(placementAt(entries, ['a'], 'a', 'before')).toBeNull();
    expect(placementAt(entries, ['a'], 'missing', 'before')).toBeNull();
  });

  it('moves one place earlier or later, and not past either end', () => {
    expect(placementStep(entries, ['c'], 'earlier')).toEqual({ afterAssetId: 'b' });
    expect(ids(applyPlacement(entries, ['c'], placementStep(entries, ['c'], 'earlier')!))).toEqual([
      'first',
      'a',
      'b',
      'c',
      'x',
      'd',
    ]);
    expect(placementStep(entries, ['c'], 'later')).toEqual({ afterAssetId: 'd' });
    expect(placementStep(entries, ['d'], 'later')).toBeNull();
    expect(placementStep(entries, ['first'], 'earlier')).toBeNull();
    expect(placementStep(entries, ['first'], 'later')).toEqual({ afterAssetId: 'a' });
  });

  it('gathers a scattered selection into one block where its first item is', () => {
    const placement = placementStep(entries, ['a', 'c'], 'later');
    expect(ids(applyPlacement(entries, ['c', 'a'], placement!))).toEqual(['first', 'a', 'c', 'b', 'x', 'd']);
  });

  it('keeps the moving items in the album order', () => {
    expect(ids(inOrder(entries, ['d', 'a']))).toEqual(['a', 'd']);
    expect(ids(applyPlacement(entries, ['d', 'a'], { afterAssetId: null }))).toEqual([
      'a',
      'd',
      'first',
      'b',
      'x',
      'c',
    ]);
  });

  it('leaves the order alone when the place to go is not in the album', () => {
    expect(applyPlacement(entries, ['a'], { afterAssetId: 'gone' })).toBe(entries);
  });

  it('moves 500 photos in one placement', () => {
    const many = mergeOrder(
      Array.from({ length: 600 }, (_, index) => photo(`p${index}`, index)),
      [],
    );
    const moving = many.slice(50, 550).map(({ id }) => id);
    const placement = placementAt(many, moving, 'p0', 'before');
    expect(placement).toEqual({ afterAssetId: null });
    const moved = applyPlacement(many, moving, placement!);
    expect(ids(moved).slice(0, 3)).toEqual(['p50', 'p51', 'p52']);
    expect(moved).toHaveLength(600);
  });

  it('puts an Add text seam only between two photos (FL-1936)', () => {
    // first (card), a, b, x (card), c, d: no seam before the first photo of the album or of a run after a card
    expect([...photoSeams(entries)]).toEqual([
      ['b', 'a'],
      ['d', 'c'],
    ]);
    expect(photoSeams([]).size).toBe(0);
  });
});
