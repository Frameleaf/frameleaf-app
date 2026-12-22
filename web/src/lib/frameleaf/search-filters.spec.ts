import { AssetTypeEnum, ImageEnrichmentFilter } from '@frameleaf/sdk';
import { IntlMessageFormat } from 'intl-messageformat';
import type { MessageFormatter } from 'svelte-i18n';
import { emptyDiscoveryQuery, type DiscoveryQuery } from '$lib/components/discovery/query';
import { describeFilterChips } from '$lib/frameleaf/search-filter-chips';
import {
  albumCountAtLeast,
  albumCountConditionForValue,
  captureDateControlValue,
  captureDateHasCustomCondition,
  CUSTOM_CONDITION,
  ENRICHMENT_OPTIONS,
  ENRICHMENT_QUICK_FILTERS,
  equalityControlValue,
  flagToggleActive,
  isEnrichmentFilter,
  moveSetGroup,
  ratingConditionForValue,
  ratingControlValue,
  toggleFlagCondition,
  updateCaptureDate,
  updateSetGroup,
  withFilterCondition,
} from '$lib/frameleaf/search-filters';
import en from '../../../../i18n/en.json';

/** The chip labels are assembled from keys, so a key-echoing formatter is enough to assert shape. */
const $t = ((key: string, options?: { values?: Record<string, unknown> }) => {
  const values = options?.values;
  return values ? `${key}(${Object.values(values).join(',')})` : key;
}) as unknown as MessageFormatter;

const query = (filter: Record<string, unknown>): DiscoveryQuery =>
  ({ ...emptyDiscoveryQuery(), filter }) as DiscoveryQuery;

describe('updateSetGroup', () => {
  it('edits one group and leaves the others untouched', () => {
    const condition = { any: ['a'], none: ['z'] };
    expect(updateSetGroup(condition, 'any', ['a', 'b'])).toEqual({ any: ['a', 'b'], none: ['z'] });
  });

  it('removes an emptied group and the whole condition when nothing is left', () => {
    expect(updateSetGroup({ any: ['a'], none: ['z'] }, 'any', [])).toEqual({ none: ['z'] });
    expect(updateSetGroup({ any: ['a'] }, 'any', [])).toBeNull();
  });

  it('de-duplicates and ignores an unknown group', () => {
    expect(updateSetGroup(null, 'any', ['a', 'a'])).toEqual({ any: ['a'] });
    expect(updateSetGroup({ any: ['a'] }, 'wrong', ['b'])).toEqual({ any: ['a'] });
  });
});

describe('moveSetGroup', () => {
  it('merges into the target rather than replacing it', () => {
    expect(moveSetGroup({ any: ['a'], all: ['b'] }, 'any', 'all')).toEqual({ all: ['b', 'a'] });
  });

  it('is a no-op for the same group or an unknown one', () => {
    expect(moveSetGroup({ any: ['a'] }, 'any', 'any')).toEqual({ any: ['a'] });
    expect(moveSetGroup({ any: ['a'] }, 'any', 'nope')).toEqual({ any: ['a'] });
  });

  it('returns null once the condition is empty', () => {
    expect(moveSetGroup({ any: [] }, 'any', 'all')).toBeNull();
  });
});

describe('equalityControlValue', () => {
  it('reads a plain equality and reports anything richer as a custom condition', () => {
    expect(equalityControlValue(undefined)).toBe('');
    expect(equalityControlValue({})).toBe('');
    expect(equalityControlValue({ eq: 'Banff' })).toBe('Banff');
    expect(equalityControlValue({ ne: 'Banff' })).toBe(CUSTOM_CONDITION);
    expect(equalityControlValue({ eq: 'Banff', ne: 'Jasper' })).toBe(CUSTOM_CONDITION);
  });

  it('applies the acceptance test the caller supplies', () => {
    const isType = (value: unknown) => value === AssetTypeEnum.Image || value === AssetTypeEnum.Video;
    expect(equalityControlValue({ eq: AssetTypeEnum.Image }, isType)).toBe(AssetTypeEnum.Image);
    expect(equalityControlValue({ eq: 'OTHER' }, isType)).toBe(CUSTOM_CONDITION);
  });
});

describe('rating', () => {
  it('reads every shape the select offers', () => {
    expect(ratingControlValue(undefined)).toBe('');
    expect(ratingControlValue({ eq: null })).toBe('null');
    expect(ratingControlValue({ eq: 0 })).toBe('0');
    expect(ratingControlValue({ eq: -1 })).toBe('-1');
    expect(ratingControlValue({ gte: 3 })).toBe('min3');
    expect(ratingControlValue({ gte: 9 })).toBe(CUSTOM_CONDITION);
    // "0 stars or more" is no longer a choice; an old link keeps it as a custom condition
    expect(ratingControlValue({ gte: 0 })).toBe(CUSTOM_CONDITION);
    expect(ratingControlValue({ lte: 3 })).toBe(CUSTOM_CONDITION);
  });

  it('maps a control value back to a condition, refusing what it cannot express', () => {
    expect(ratingConditionForValue('')).toBeNull();
    expect(ratingConditionForValue('null')).toEqual({ eq: null });
    expect(ratingConditionForValue('4')).toEqual({ eq: 4 });
    expect(ratingConditionForValue('min2')).toEqual({ gte: 2 });
    // `undefined` is the signal to leave the stored condition alone.
    expect(ratingConditionForValue(CUSTOM_CONDITION)).toBeUndefined();
  });
});

describe('capture date', () => {
  it('reads each boundary as a calendar day', () => {
    expect(captureDateControlValue({ gte: '2026-08-01' }, 'gte')).toBe('2026-08-01');
    expect(captureDateControlValue({ lte: '2026-08-31' }, 'lte')).toBe('2026-08-31');
    expect(captureDateControlValue(undefined, 'gte')).toBe('');
  });

  it('shows an exclusive upper bound on its own calendar day', () => {
    expect(captureDateControlValue({ lt: '2026-09-01T00:00:00.000Z' }, 'lte')).toBe('2026-08-31');
  });

  it('replaces only the edited endpoint, including its strict variant', () => {
    expect(updateCaptureDate({ gte: '2026-01-01', lt: '2026-02-01' }, 'gte', '2026-03-01')).toEqual({
      gte: '2026-03-01',
      lt: '2026-02-01',
    });
    expect(updateCaptureDate({ gte: '2026-01-01', lt: '2026-02-01' }, 'lte', '2026-04-01')).toEqual({
      gte: '2026-01-01',
      lte: '2026-04-01',
    });
  });

  it('clears an endpoint and the whole condition', () => {
    expect(updateCaptureDate({ gte: '2026-01-01' }, 'gte', '')).toBeNull();
  });

  it('refuses a value the date input could not have produced', () => {
    const condition = { gte: '2026-01-01' };
    expect(updateCaptureDate(condition, 'gte', 'not-a-date')).toEqual(condition);
  });

  it('flags conditions the two date inputs cannot represent', () => {
    expect(captureDateHasCustomCondition({ gte: '2026-01-01', lte: '2026-02-01' })).toBe(false);
    expect(captureDateHasCustomCondition({ lt: '2026-02-01', lte: '2026-02-01' })).toBe(true);
    expect(captureDateHasCustomCondition({ ne: '2026-02-01' })).toBe(true);
    expect(captureDateHasCustomCondition({ gte: '2026-01-01T09:30:00.000Z' })).toBe(true);
  });
});

describe('boolean quick toggles', () => {
  it('toggles "Not in any album" and "Untagged" on a real SearchFilter field', () => {
    expect(flagToggleActive(undefined, false)).toBe(false);
    expect(flagToggleActive({ eq: false }, false)).toBe(true);
    expect(flagToggleActive({ eq: true }, false)).toBe(false);
    expect(toggleFlagCondition(undefined, false)).toEqual({ eq: false });
    expect(toggleFlagCondition({ eq: false }, false)).toBeNull();
    // A richer condition is not a toggle state, so pressing the button sets the toggle.
    expect(toggleFlagCondition({ eq: true }, false)).toEqual({ eq: false });
  });
});

describe('enrichment options', () => {
  it('offers only values the server enum defines', () => {
    const allowed = new Set<string>(Object.values(ImageEnrichmentFilter));
    for (const option of [...ENRICHMENT_OPTIONS, ...ENRICHMENT_QUICK_FILTERS]) {
      expect(allowed.has(option.value)).toBe(true);
    }
    expect(ENRICHMENT_OPTIONS).toHaveLength(Object.values(ImageEnrichmentFilter).length);
  });

  it('recognises a stored enrichment value', () => {
    expect(isEnrichmentFilter(ImageEnrichmentFilter.NsfwReview)).toBe(true);
    expect(isEnrichmentFilter('needs-review')).toBe(false);
    expect(isEnrichmentFilter(undefined)).toBe(false);
  });
});

describe('withFilterCondition', () => {
  it('sets, replaces and removes a field without touching the rest', () => {
    const start = query({ city: { eq: 'Banff' } });
    expect(withFilterCondition(start, 'rating', { gte: 3 }).filter).toEqual({
      city: { eq: 'Banff' },
      rating: { gte: 3 },
    });
    expect(withFilterCondition(start, 'city', null).filter).toEqual({});
    expect(withFilterCondition(start, 'city', {}).filter).toEqual({});
    // The input is never mutated.
    expect(start.filter).toEqual({ city: { eq: 'Banff' } });
  });
});

describe('album count (FL-976)', () => {
  it('reads only a plain "at least" condition', () => {
    expect(albumCountAtLeast({ gte: 3 })).toBe(3);
    expect(albumCountAtLeast({ gte: 0 })).toBeNull();
    expect(albumCountAtLeast({ gte: 2, lte: 4 })).toBeNull();
    expect(albumCountAtLeast({ eq: 2 })).toBeNull();
    expect(albumCountAtLeast(undefined)).toBeNull();
  });

  it('clears on empty or below one and stops at 50', () => {
    expect(albumCountConditionForValue('')).toBeNull();
    expect(albumCountConditionForValue('0')).toBeNull();
    expect(albumCountConditionForValue('4')).toEqual({ gte: 4 });
    expect(albumCountConditionForValue('99')).toEqual({ gte: 50 });
  });

  it('names the chip in plain language', () => {
    expect(describeFilterChips($t, query({ albumCount: { gte: 2 } }))[0].label).toBe(
      'frameleaf_search_in_more_than_one_album',
    );
    expect(describeFilterChips($t, query({ albumCount: { gte: 3 } }))[0].label).toContain(
      'frameleaf_search_in_albums_at_least',
    );
  });
});

describe('describeFilterChips', () => {
  // the words themselves are what a person reads, so these use the English catalogue
  const english = ((key: keyof typeof en, options?: { values?: Record<string, unknown> }) =>
    String(en[key] ?? key).replaceAll(/{(\w+)}/g, (_, name: string) =>
      String(options?.values?.[name]),
    )) as unknown as MessageFormatter;
  const reads = (filter: Record<string, unknown>) =>
    describeFilterChips(english, query(filter), { locale: 'en' }).map(({ label }) => label);

  // FL-2295: an Explore colour card's chip read "color: #16a34a; broad"
  it('names a colour filter in words, as the colour picker does', () => {
    const icu = ((key: keyof typeof en, options?: { values?: Record<string, string> }) =>
      new IntlMessageFormat(String(en[key] ?? key), 'en').format(options?.values)) as unknown as MessageFormatter;
    const chip = (color: Record<string, unknown>) =>
      describeFilterChips(icu, query({ color }), { locale: 'en' }).map(({ label }) => label);
    expect(chip({ hex: '#16a34a', tolerance: 'broad' })).toEqual(['Color: Green · loose']);
    expect(chip({ hex: '#0284c7', tolerance: 'broad' })).toEqual(['Color: Blue · loose']);
    expect(chip({ hex: '#3f8f8a', tolerance: 'tight' })).toEqual(['Color: Teal · exact']);
    expect(chip({ hex: '#ec4899' })).toEqual(['Color: Pink · close']);
  });

  it('reads a left-out word as left out (FL-2282)', () => {
    expect(reads({ description: { notLike: 'lake' } })).toEqual(['Description: not lake']);
  });

  it('writes out size conditions as sentences, with their unit (FL-2119)', () => {
    expect(reads({ height: { lt: 400 } })).toEqual(['Height is less than 400 px']);
    expect(reads({ width: { gte: 3840, lte: 7680 } })).toEqual([
      'Width is at least 3,840 px; Width is at most 7,680 px',
    ]);
    expect(reads({ durationMs: { gt: 300_000 } })).toEqual(['Duration is more than 5 min']);
    expect(reads({ durationMs: { lt: 3000 } })).toEqual(['Duration is less than 3 sec']);
    expect(reads({ fileSizeInBytes: { gt: 1024 ** 3 } })).toEqual(['File size is more than 1.1 GB']);
    expect(reads({ aspectRatio: { gte: 0.95, lte: 1.05 } })).toEqual([
      'Aspect ratio is at least 0.95; Aspect ratio is at most 1.05',
    ]);
    expect(reads({ rating: { lt: 3 } })).toEqual(['Star rating is less than 3']);
    expect(reads({ rating: { gte: 4 } })).toEqual(['Star rating: 4 or more']);
  });

  it('names media types and every visibility in words, never as the API enum (FL-2254)', () => {
    expect(reads({ type: { eq: 'IMAGE' } })).toEqual(['Media type: Image']);
    expect(reads({ type: { eq: 'VIDEO' } })).toEqual(['Media type: Video']);
    expect(reads({ visibility: { eq: 'hidden' } })).toEqual(['Visibility: Hidden']);
    expect(reads({ visibility: { eq: 'locked' } })).toEqual(['Visibility: Locked']);
    expect(reads({ visibility: { eq: 'constructor' } })).toEqual(['Visibility: constructor']);
  });

  it('writes out empty conditions in words, never as null (FL-2119)', () => {
    expect(reads({ trashedAt: { eq: null } })).toEqual(['Not in the trash']);
    expect(reads({ trashedAt: { ne: null } })).toEqual(['In trash']);
    expect(reads({ city: { eq: null } })).toEqual(['City: Not set']);
    expect(reads({ city: { ne: null } })).toEqual(['City: Has a value']);
    expect(reads({ height: { eq: null } })).toEqual(['Height: Not set']);
    expect(reads({ rating: { eq: null } })).toEqual(['Star rating: Unrated']);
  });

  it('reads a boolean field in plain language rather than as "field: false"', () => {
    expect(describeFilterChips($t, query({ hasAlbums: { eq: false } }))[0].label).toBe('not_in_any_album');
    expect(describeFilterChips($t, query({ hasTags: { eq: false } }))[0].label).toBe('untagged');
    expect(describeFilterChips($t, query({ hasTags: { eq: true } }))[0].label).toBe('frameleaf_search_tagged');
  });

  it('names the field and its operator for everything else', () => {
    const [chip] = describeFilterChips($t, query({ takenAt: { gte: '2026-08-01' } }));
    expect(chip.field).toBe('takenAt');
    expect(chip.label).toContain('frameleaf_search_field_taken_at');
    expect(chip.label).toContain('frameleaf_search_op_from');
  });

  it('resolves ids through the caller and carries the person ids for avatars', () => {
    const [chip] = describeFilterChips($t, query({ personIds: { any: ['p1', 'p2'] } }), {
      nameFor: (field, id) => (field === 'personIds' && id === 'p1' ? 'Ada' : undefined),
    });
    expect(chip.personIds).toEqual(['p1', 'p2']);
    expect(chip.label).toContain('Ada');
    // An unresolved id still appears, so the chip can always be removed.
    expect(chip.label).toContain('p2');
  });

  it('names pets through the caller and draws no person avatars for them (FL-58)', () => {
    const [chip] = describeFilterChips($t, query({ petIds: { none: ['pet-1'] } }), {
      nameFor: (field, id) => (field === 'petIds' && id === 'pet-1' ? 'Biscuit' : undefined),
    });
    expect(chip.field).toBe('petIds');
    expect(chip.personIds).toEqual([]);
    expect(chip.label).toBe('frameleaf_pets_title: frameleaf_search_op_without(Biscuit)');
  });

  it('describes the enrichment facet even though it lives outside the filter', () => {
    const withEnrichment: DiscoveryQuery = {
      ...emptyDiscoveryQuery(),
      imageEnrichment: ImageEnrichmentFilter.NsfwReview,
    };
    const [chip] = describeFilterChips($t, withEnrichment);
    expect(chip.field).toBe('imageEnrichment');
    expect(chip.label).toContain('image_enrichment');
    expect(chip.label).toContain('image_enrichment_filter_nsfw_review');
  });

  it('describes only the fields the query reports as active', () => {
    // An empty or malformed condition is not an active filter, so it produces no chip.
    expect(describeFilterChips($t, query({ city: {} }))).toEqual([]);
    expect(describeFilterChips($t, emptyDiscoveryQuery())).toEqual([]);
  });

  it('names a decade (FL-936)', () => {
    const [chip] = describeFilterChips($t, query({ takenDecade: { eq: 1970 } }));
    expect(chip.label).toContain('frameleaf_date_precision_decade');
    expect(chip.label).toContain('1970');
  });
});
