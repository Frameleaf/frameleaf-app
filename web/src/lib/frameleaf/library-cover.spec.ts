import { AssetVisibility } from '@frameleaf/sdk';
import { describe, expect, it } from 'vitest';
import { libraryCover } from '$lib/frameleaf/library-cover';
import { timelineAssetFactory } from '@test-data/factories/asset-factory';

const photo = (values: object) =>
  timelineAssetFactory.build({
    visibility: AssetVisibility.Timeline,
    isTrashed: false,
    isVideo: false,
    ratio: 1.5,
    rating: null,
    people: [],
    city: null,
    ...values,
  });

describe('libraryCover (FL-2482)', () => {
  it('takes the best rated wide photo, and says who and where most of the day was', () => {
    const cover = libraryCover([
      photo({ id: 'tall', ratio: 0.7, rating: 5 }),
      photo({ id: 'plain', people: ['Ana'], city: 'Banff' }),
      photo({ id: 'best', rating: 4, people: ['Ben', 'Ana'], city: 'Banff' }),
      photo({ id: 'clip', isVideo: true, rating: 5, people: ['Cy', 'Di'], city: 'Calgary' }),
    ]);
    expect(cover?.asset.id).toBe('best');
    expect(cover?.people).toEqual(['Ana', 'Ben', 'Cy']);
    expect(cover?.place).toBe('Banff');
  });

  it.each([
    ['a Locked photo', { visibility: AssetVisibility.Locked }],
    ['a photo hidden by a Locked rule', { hiddenByRules: true }],
  ])('never shows, names or places %s', (_, hidden) => {
    const locked = photo({ rating: 5, people: ['Secret'], city: 'Hidden', ...hidden });
    expect(libraryCover([locked])).toBeNull();
    expect(libraryCover([locked, photo({ id: 'open' })])).toMatchObject({
      asset: { id: 'open' },
      people: [],
      place: null,
    });
  });
});
