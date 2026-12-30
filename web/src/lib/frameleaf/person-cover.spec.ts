import { AssetVisibility } from '@frameleaf/sdk';
import { describe, expect, it } from 'vitest';
import { personCover, type CoverMonth } from '$lib/frameleaf/person-cover';
import { timelineAssetFactory } from '@test-data/factories/asset-factory';

const photo = (id: string, values: object = {}) =>
  timelineAssetFactory.build({
    id,
    visibility: AssetVisibility.Timeline,
    isTrashed: false,
    isVideo: false,
    ratio: 1.5,
    rating: null,
    ...values,
  });
const month = (viewId: string, photos: ReturnType<typeof photo>[], isLoaded = true): CoverMonth => ({
  viewId,
  isLoaded,
  timelineDays: [{ viewerAssets: photos.map((asset) => ({ asset })) }],
});

describe('personCover (FL-2499)', () => {
  it('takes the featured photo when it is wide, or else the best rated wide one', () => {
    const july = month('july', [photo('good', { rating: 5 }), photo('featured')]);
    expect(personCover([july], 'featured', null)?.id).toBe('featured');
    expect(personCover([july], undefined, null)?.id).toBe('good');
    const tall = month('july', [photo('featured', { ratio: 0.7 }), photo('wide')]);
    expect(personCover([tall], 'featured', null)?.id).toBe('wide');
  });

  it('waits for the months in turn, and shows a tall photo only until a wide one is there', () => {
    const july = month('july', [photo('tall', { ratio: 0.7 })]);
    const june = (loaded: boolean) => month('june', loaded ? [photo('wide')] : [], loaded);
    const first = personCover([july, june(false), month('may', [photo('later')])], undefined, null);
    expect(first).toEqual({ id: 'tall', month: 'july', wide: false });
    expect(personCover([july, june(true)], undefined, first)?.id).toBe('wide');
  });

  it('keeps its photo while it is on the page, also when its month was let go of, and no longer', () => {
    const cover = { id: 'a', month: 'july', wide: true };
    expect(personCover([month('july', [photo('b', { rating: 5 }), photo('a')])], undefined, cover)).toBe(cover);
    expect(personCover([month('july', [], false)], undefined, cover)).toBe(cover);
    expect(personCover([month('july', [photo('b')])], undefined, cover)?.id).toBe('b');
    expect(personCover([], undefined, cover)).toBeNull();
  });

  it('is never a photo that is Locked or that a Locked rule hides, whatever the PIN shows', () => {
    const locked = photo('locked', { rating: 5, visibility: AssetVisibility.Locked });
    const ruled = photo('ruled', { rating: 5, hiddenByRules: true });
    expect(personCover([month('july', [locked, ruled])], 'ruled', null)).toBeNull();
    expect(personCover([month('july', [locked, ruled, photo('open')])], 'ruled', null)?.id).toBe('open');
    // and one that a rule hides from now on is let go of
    expect(personCover([month('july', [ruled])], null, { id: 'ruled', month: 'july', wide: true })).toBeNull();
  });
});
