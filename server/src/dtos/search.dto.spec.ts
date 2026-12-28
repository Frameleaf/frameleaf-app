import z from 'zod';
import {
  LargeAssetSearchDto,
  MetadataSearchDto,
  SearchDescriptionStatus,
  SearchSensitivity,
  SmartSearchDto,
  StatisticsSearchDto,
} from 'src/dtos/search.dto.js';
import { AssetOrder, AssetType, ImageEnrichmentFilter, SearchOrderField } from 'src/enum.js';

describe('search request shapes', () => {
  it('retains structured filters, sort and cursor with fork enrichment options', () => {
    const request = {
      filter: { type: { eq: AssetType.Video } },
      orderBy: { field: SearchOrderField.FileSizeInBytes, direction: AssetOrder.Asc },
      cursor: 'cursor',
      size: 1,
      imageEnrichment: ImageEnrichmentFilter.Nsfw,
      suppressedOnly: true,
    };
    expect(MetadataSearchDto.schema.parse(request)).toEqual(request);
    expect(StatisticsSearchDto.schema.parse({ filter: request.filter })).toEqual({ filter: request.filter });
    expect(SmartSearchDto.schema.parse({ filter: request.filter, query: 'video' })).toEqual({
      filter: request.filter,
      query: 'video',
    });
  });

  it('takes each description and sensitivity state at most once over (FL-2484)', () => {
    const accepts = (filter: object) => StatisticsSearchDto.schema.safeParse({ filter }).success;
    for (const [field, states] of [
      ['descriptionStatus', Object.values(SearchDescriptionStatus)],
      ['sensitivity', Object.values(SearchSensitivity)],
    ] as const) {
      expect(accepts({ [field]: { any: states, none: states } })).toBe(true);
      expect(accepts({ [field]: { any: [...states, states[0]] } })).toBe(false);
      expect(accepts({ [field]: { none: [...states, states[0]] } })).toBe(false);
    }
  });

  it('accepts pet ids as a structured filter condition and as the flat field, like person ids', () => {
    const petId = '00000000-0000-4000-8000-00000000000a';
    const filter = { petIds: { all: [petId] }, or: [{ petIds: { none: [petId] } }] };
    expect(MetadataSearchDto.schema.parse({ filter })).toEqual({ filter });
    expect(StatisticsSearchDto.schema.parse({ filter })).toEqual({ filter });
    expect(MetadataSearchDto.schema.parse({ petIds: [petId] })).toEqual({ petIds: [petId] });
    expect(SmartSearchDto.schema.parse({ petIds: [petId], query: 'dog' })).toEqual({ petIds: [petId], query: 'dog' });
  });

  it('rejects the flat pet ids next to a structured filter, like every other flat field', () => {
    const petId = '00000000-0000-4000-8000-00000000000a';
    const result = MetadataSearchDto.schema.safeParse({ petIds: [petId], filter: { isFavorite: { eq: true } } });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path)).toEqual([['petIds']]);
  });

  it('rejects a pet id that is not a uuid', () => {
    expect(MetadataSearchDto.schema.safeParse({ filter: { petIds: { any: ['biscuit'] } } }).success).toBe(false);
  });
});

describe('large-asset search query', () => {
  it('reads its boolean filters from query strings (the Tools page sent withExif=true and got a 400)', () => {
    expect(
      LargeAssetSearchDto.schema.parse({ minFileSize: '0', size: '1', withExif: 'true', isFavorite: 'false' }),
    ).toEqual({ minFileSize: 0, size: 1, withExif: true, isFavorite: false });
  });

  it('still rejects a boolean filter that is not "true" or "false"', () => {
    expect(LargeAssetSearchDto.schema.safeParse({ withExif: 'yes' }).success).toBe(false);
  });

  it('keeps each boolean filter documented as a boolean, with its description and history', () => {
    const field = (key: 'withExif' | 'isFavorite') =>
      z.toJSONSchema(LargeAssetSearchDto.schema.shape[key], { io: 'input', unrepresentable: 'any' });
    expect(field('withExif')).toMatchObject({ type: 'boolean', description: 'Include EXIF data in response' });
    expect(field('isFavorite')).toMatchObject({
      type: 'boolean',
      description: 'Filter by favorite status',
      deprecated: true,
    });
  });
});

describe('shared designer search predicates', () => {
  it('accepts and normalizes color, subtree and transparency in the ordinary structured filter', () => {
    const id = '00000000-0000-4000-8000-00000000000a';
    const result = MetadataSearchDto.schema.parse({
      filter: {
        libraryScope: 'design',
        color: { hex: '#A0B0C0' },
        albumSubtreeIds: { any: [id] },
        hasTransparency: { eq: true },
      },
    });
    expect(result.filter).toEqual({
      libraryScope: 'design',
      color: { hex: '#a0b0c0', tolerance: 'normal', minWeight: 0.05 },
      albumSubtreeIds: { any: [id] },
      hasTransparency: { eq: true },
    });
  });
  it.each([
    { hex: 'red' },
    { hex: '#abcd' },
    { hex: '#000000', tolerance: 'unlimited' },
    { hex: '#000000', minWeight: -0.1 },
    { hex: '#000000', minWeight: Infinity },
  ])('rejects invalid color predicates %j', (color) => {
    expect(MetadataSearchDto.schema.safeParse({ filter: { color } }).success).toBe(false);
  });
});

it('preserves dimension, aspect ratio and millisecond duration predicates in the shared filter', () => {
  const filter = {
    width: { gte: 1920 },
    height: { gte: 1080 },
    aspectRatio: { gte: 1.7, lte: 1.8 },
    durationMs: { lte: 30_000 },
  };
  expect(MetadataSearchDto.schema.parse({ filter }).filter).toEqual(filter);
});

it('accepts a shared mixed-item text predicate without converting bookmark searches into filename searches', () => {
  expect(MetadataSearchDto.schema.parse({ filter: { text: { contains: 'packaging' } } }).filter).toEqual({
    text: { contains: 'packaging' },
  });
});

describe('album count filter (FL-976)', () => {
  it('accepts a number range on its own, next to other conditions and inside or branches', () => {
    const filter = {
      albumCount: { gt: 1 },
      isFavorite: { eq: true },
      or: [{ albumCount: { eq: 0 } }, { albumCount: { gte: 2, lte: 5 }, city: { eq: 'Paris' } }],
    };
    expect(MetadataSearchDto.schema.parse({ filter }).filter).toEqual(filter);
    expect(StatisticsSearchDto.schema.parse({ filter })).toEqual({ filter });
  });

  it.each([{}, { gt: '1' }, { between: 1 }, true, 2])('rejects an invalid album count %j', (albumCount) => {
    expect(MetadataSearchDto.schema.safeParse({ filter: { albumCount } }).success).toBe(false);
  });
});

describe('person category filter (FL-874)', () => {
  it('accepts any, all and none on its own, next to other conditions and inside or branches', () => {
    const family = '00000000-0000-4000-8000-0000000000f1';
    const work = '00000000-0000-4000-8000-0000000000f2';
    const filter = {
      personCategoryIds: { any: [family] },
      isFavorite: { eq: true },
      or: [
        { personCategoryIds: { all: [family, work] } },
        { personCategoryIds: { none: [work] }, city: { eq: 'Paris' } },
      ],
    };
    expect(MetadataSearchDto.schema.parse({ filter }).filter).toEqual(filter);
    expect(StatisticsSearchDto.schema.parse({ filter })).toEqual({ filter });
  });

  it.each([{}, { any: [] }, { any: ['family'] }, ['00000000-0000-4000-8000-0000000000f1']])(
    'rejects an invalid category filter %j',
    (personCategoryIds) => {
      expect(MetadataSearchDto.schema.safeParse({ filter: { personCategoryIds } }).success).toBe(false);
    },
  );
});

describe('decade filter (FL-936)', () => {
  it('takes the first year of a decade, on its own, next to other conditions and inside or branches', () => {
    for (const filter of [
      { takenDecade: { eq: 1970 } },
      { takenDecade: { eq: 1800 }, isFavorite: { eq: true } },
      { or: [{ takenDecade: { eq: 1970 } }, { takenDecade: { eq: 1980 } }] },
    ]) {
      expect(MetadataSearchDto.schema.safeParse({ filter }).success).toBe(true);
      expect(SmartSearchDto.schema.safeParse({ filter, query: 'beach' }).success).toBe(true);
      expect(StatisticsSearchDto.schema.safeParse({ filter }).success).toBe(true);
    }
  });

  it.each([1975, 1790, 1970.5, '1970'])('refuses %s', (eq) => {
    expect(MetadataSearchDto.schema.safeParse({ filter: { takenDecade: { eq } } }).success).toBe(false);
  });
});
