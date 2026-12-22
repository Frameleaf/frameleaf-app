import {
  AssetTypeEnum,
  AssetVisibility,
  ImageEnrichmentFilter,
  MediaKind,
  SearchFacetField,
  LibraryViewScope,
  ColorTolerance,
} from '@frameleaf/sdk';
import { describe, expect, it } from 'vitest';
import { emptyDiscoveryQuery, isDiscoveryFilter, type DiscoveryQuery } from '$lib/components/discovery/query';
import { emptyFilterPanelOptions } from '$lib/frameleaf/search-options';
import {
  allTextBranches,
  availablePaletteModes,
  availableSearchOperators,
  bucketsByYear,
  buildPaletteCatalog,
  commitCompletedTokens,
  compilePaletteQuery,
  emptyPaletteCatalog,
  facetsByField,
  formatScopeCount,
  fromSavedSearch,
  histogramBars,
  histogramUnitFor,
  narrowToBar,
  paletteSearchLabel,
  paletteSideAnswers,
  smartAlbumCriteria,
  typedTokensFromQuery,
  paletteScopeOf,
  paletteSearchBody,
  paletteStatisticsBody,
  parseSearchInput,
  readAllText,
  ratingAtLeastFacets,
  readPaletteState,
  rememberRecentSearch,
  removeSearchToken,
  suggestSearchTokens,
  tokenLabel,
  toSavedSearch,
  upsertSavedSearch,
  withAllText,
  withArchivePreference,
  withoutPaletteScope,
  withoutTokensForFields,
  withPaletteScope,
  type PaletteCatalog,
} from '$lib/frameleaf/search-palette';

const JAMIE = '00000000-0000-4000-8000-000000000001';
const ROBIN = '00000000-0000-4000-8000-000000000002';
const UNNAMED = '00000000-0000-4000-8000-000000000003';
const WATER = '00000000-0000-4000-8000-000000000010';
const ALBUM = '00000000-0000-4000-8000-000000000020';
const OTHER_ALBUM = '00000000-0000-4000-8000-000000000021';

const catalog: PaletteCatalog = {
  people: [
    { id: JAMIE, name: 'Jamie', count: 40 },
    { id: ROBIN, name: 'Robin Lee', count: 12 },
    { id: UNNAMED, name: '', count: 99 },
  ],
  tags: [{ id: WATER, label: 'water', count: 7 }],
  places: [
    { value: 'Banff', count: 30 },
    { value: 'Lake Louise', count: 9 },
  ],
  landmarks: [],
  makes: [{ value: 'Sony', count: 50 }, { value: 'Canon' }],
  models: [{ value: 'ILCE-7M4' }, { value: 'EOS R5' }],
  lenses: [{ value: 'FE 24-70mm F2.8 GM' }, { value: 'RF 15-35mm' }],
  years: [
    { value: '2026', count: 80 },
    { value: '2025', count: 20 },
  ],
  typeCounts: { [AssetTypeEnum.Image]: 90, [AssetTypeEnum.Video]: 10 },
  favoriteCount: 5,
};

const translate = ((key: string, options?: { values?: Record<string, unknown> }) =>
  options?.values ? `${key}(${JSON.stringify(options.values)})` : key) as never;

describe('parseSearchInput', () => {
  it('reads is: capture kinds into the mediaKinds filter (FL-1284)', () => {
    const { text, filter } = parseSearchInput('beach is:slomo is:Panorama -is:screenshot is:360', catalog);
    expect(text).toBe('beach');
    expect(filter).toEqual({
      mediaKinds: {
        any: [MediaKind.SlowMotion, MediaKind.Panorama, MediaKind.Spherical],
        none: [MediaKind.Screenshot],
      },
    });
    expect(parseSearchInput('is:time-lapse', catalog).filter).toEqual({
      mediaKinds: { any: [MediaKind.TimeLapse] },
    });
    expect(parseSearchInput('is:nonsense', catalog).filter).toEqual({});
  });

  it('reads is:video and is:photo as their type, and labels them so (FL-2114)', () => {
    const { text, filter, tokens } = parseSearchInput('lake is:video', catalog);
    expect({ text, filter }).toEqual({ text: 'lake', filter: { type: { eq: AssetTypeEnum.Video } } });
    expect(tokenLabel(((key: string) => key) as never, tokens[0])).toBe('videos');
    expect(parseSearchInput('-is:photo', catalog).filter).toEqual({ type: { ne: AssetTypeEnum.Image } });
    // the chip is the one the side panel's Videos toggle adds and takes off
    expect(commitCompletedTokens('is:videos ', catalog).tokens).toEqual(['type:video']);
    expect(commitCompletedTokens('is:"video" ', catalog).tokens).toEqual(['type:video']);
  });

  it('compiles every operator to the structured search filter', () => {
    const { text, filter, tokens } = parseSearchInput(
      'hiking person:Jamie -person:"Robin Lee" tag:water place:Banff type:video camera:sony lens:24-70 ' +
        'rating:4 is:favorite year:2026 file:IMG_ text:"lake agnes" path:2026/',
      catalog,
    );
    expect(text).toBe('hiking');
    expect(filter).toEqual({
      personIds: { all: [JAMIE], none: [ROBIN] },
      tagIds: { all: [WATER] },
      city: { eq: 'Banff' },
      type: { eq: AssetTypeEnum.Video },
      make: { eq: 'Sony' },
      lensModel: { like: '24-70' },
      rating: { gte: 4 },
      isFavorite: { eq: true },
      localDateTime: { gte: '2026-01-01T00:00:00.000Z', lt: '2027-01-01T00:00:00.000Z' },
      originalFileName: { like: 'IMG_' },
      ocr: { matches: 'lake agnes' },
      originalPath: { like: '2026/' },
    });
    expect(tokens.map((token) => token.key)).toEqual([
      'person',
      'person',
      'tag',
      'place',
      'type',
      'camera',
      'lens',
      'rating',
      'is',
      'year',
      'file',
      'text',
      'path',
    ]);
    // Everything the palette compiles is a filter the server accepts
    expect(isDiscoveryFilter(filter)).toBe(true);
  });

  it('excludes with a leading minus using ne, notIn, none and notLike', () => {
    const { filter } = parseSearchInput(
      '-place:Banff -place:"Lake Louise" -type:photo -camera:canon -lens:RF -tag:water -file:tmp -path:cache -is:fav',
      catalog,
    );
    expect(filter).toEqual({
      city: { notIn: ['Banff', 'Lake Louise'] },
      type: { ne: AssetTypeEnum.Image },
      make: { notLike: 'Canon' },
      lensModel: { notLike: 'RF' },
      tagIds: { none: [WATER] },
      originalFileName: { notLike: 'tmp' },
      originalPath: { notLike: 'cache' },
      isFavorite: { eq: false },
    });
    expect(isDiscoveryFilter(filter)).toBe(true);
  });

  it('excludes a camera by "does not contain", which keeps photos without one, as the prototype does', () => {
    expect(parseSearchInput('-camera:sony', catalog).filter).toEqual({ make: { notLike: 'Sony' } });
  });

  it('matches cameras and lenses by "contains", as the prototype does', () => {
    // An exact make, else a model containing it, else a make containing it
    expect(parseSearchInput('camera:canon', catalog).filter).toEqual({ make: { eq: 'Canon' } });
    expect(parseSearchInput('camera:EOS', catalog).filter).toEqual({ model: { like: 'EOS' } });
    expect(parseSearchInput('camera:Nikon lens:85mm', catalog).filter).toEqual({
      make: { like: 'Nikon' },
      lensModel: { like: '85mm' },
    });
    expect(parseSearchInput('-camera:Nikon', catalog).filter).toEqual({ make: { notLike: 'Nikon' } });
    expect(isDiscoveryFilter(parseSearchInput('camera:Nikon -lens:85mm', catalog).filter)).toBe(true);
  });

  it('leaves unresolvable and unsupported operators in the text', () => {
    const result = parseSearchInput(
      'person:Nobody person:unnamed -rating:3 rating:9 -text:menu month:2026-13 after:2026-02-30 is:archived foo:bar',
      catalog,
    );
    expect(result.filter).toEqual({});
    expect(result.tokens).toEqual([]);
    expect(result.text).toBe(
      'person:Nobody person:unnamed -rating:3 rating:9 -text:menu month:2026-13 after:2026-02-30 is:archived foo:bar',
    );
  });

  it('narrows capture dates to the tightest range and brackets after/before as the prototype does', () => {
    expect(parseSearchInput('month:2026-08 after:2026-08-12 before:2026-08-15', catalog).filter).toEqual({
      localDateTime: { gte: '2026-08-13T00:00:00.000Z', lt: '2026-08-15T00:00:00.000Z' },
    });
  });

  it('reads two places or types as either one', () => {
    expect(parseSearchInput('place:Banff place:"Lake Louise"', catalog).filter).toEqual({
      city: { in: ['Banff', 'Lake Louise'] },
    });
  });

  it('labels chips in plain language', () => {
    const { tokens } = parseSearchInput('-person:Jamie camera:Sony rating:4 type:video', catalog);
    expect(tokens.map((token) => tokenLabel(translate, token))).toEqual([
      'frameleaf_search_token_not({"label":"Jamie"})',
      'frameleaf_search_token_camera({"value":"Sony"})',
      'frameleaf_search_token_rating({"count":4})',
      'videos',
    ]);
  });
});

describe('category: operator (FL-874)', () => {
  const catalog = { ...emptyPaletteCatalog(), categories: [{ id: 'c-family', name: 'Family' }] };

  it('matches anyone in the category, and excluded, nobody from it', () => {
    expect(parseSearchInput('category:family lake', catalog).filter).toEqual({
      personCategoryIds: { any: ['c-family'] },
    });
    expect(parseSearchInput('-category:Family', catalog).filter).toEqual({
      personCategoryIds: { none: ['c-family'] },
    });
  });

  it('stays as text for a category the person does not have', () => {
    expect(parseSearchInput('category:Work', catalog)).toMatchObject({ text: 'category:Work', filter: {} });
  });

  it('reads back from a query as the same chip, and the filter accepts the field', () => {
    const query = { ...emptyDiscoveryQuery(), filter: { personCategoryIds: { any: ['c-family'] } } };
    expect(isDiscoveryFilter(query.filter)).toBe(true);
    expect(typedTokensFromQuery(query, catalog).tokens).toEqual(['category:Family']);
  });
});

describe('albums: operator (FL-976)', () => {
  it('becomes an at-least album count', () => {
    expect(parseSearchInput('albums:2 lake').filter).toEqual({ albumCount: { gte: 2 } });
    expect(parseSearchInput('albums:3+').filter).toEqual({ albumCount: { gte: 3 } });
  });

  it('keeps the highest minimum when repeated', () => {
    expect(parseSearchInput('albums:5 albums:2').filter).toEqual({ albumCount: { gte: 5 } });
  });

  it('stays as text when it cannot be a count or is excluded', () => {
    for (const input of ['albums:0', 'albums:many', 'albums:100', '-albums:2']) {
      expect(parseSearchInput(input)).toMatchObject({ text: input, filter: {} });
    }
  });

  it('reads back from a query as the same chip', () => {
    const query = { ...emptyDiscoveryQuery(), filter: { albumCount: { gte: 2 } } };
    expect(typedTokensFromQuery(query, emptyPaletteCatalog()).tokens).toEqual(['albums:2']);
  });

  it('leaves a range it cannot type in the filter', () => {
    const query = { ...emptyDiscoveryQuery(), filter: { albumCount: { gte: 2, lte: 4 } } };
    const { tokens, base } = typedTokensFromQuery(query, emptyPaletteCatalog());
    expect(tokens).toEqual([]);
    expect(base.filter.albumCount).toEqual({ gte: 2, lte: 4 });
  });

  it('is accepted by the query validator', () => {
    expect(isDiscoveryFilter({ albumCount: { gte: 2 } })).toBe(true);
    expect(isDiscoveryFilter({ albumCount: { like: 'x' } })).toBe(false);
  });
});

describe('token editing', () => {
  it('removes one token by its raw text', () => {
    expect(removeSearchToken('beach person:Jamie sunset', 'person:Jamie')).toBe('beach sunset');
  });

  it('commits completed operators to chips and leaves the one being typed', () => {
    expect(commitCompletedTokens('person:Jamie beach type:vid', catalog)).toEqual({
      tokens: ['person:Jamie'],
      rest: 'beach type:vid',
    });
    expect(commitCompletedTokens('person:Nobody person:Jamie ', catalog)).toEqual({
      tokens: ['person:Jamie'],
      rest: 'person:Nobody ',
    });
  });

  it('keeps a quoted value whole while it is typed or pasted', () => {
    // Typing: the quote is still open, so nothing becomes a chip yet
    expect(commitCompletedTokens('place:"Lake Louise', catalog)).toEqual({ tokens: [], rest: 'place:"Lake Louise' });
    expect(commitCompletedTokens('place:"Lake ', catalog)).toEqual({ tokens: [], rest: 'place:"Lake ' });
    // Pasted with no space after it: it stays editable, never split into `"Lake` and `Louise"`
    expect(commitCompletedTokens('place:"Lake Louise"', catalog)).toEqual({ tokens: [], rest: 'place:"Lake Louise"' });
    expect(commitCompletedTokens('place:"Lake Louise" ', catalog)).toEqual({
      tokens: ['place:"Lake Louise"'],
      rest: '',
    });
    expect(commitCompletedTokens('-person:"Robin Lee" beach', catalog)).toEqual({
      tokens: ['-person:"Robin Lee"'],
      rest: 'beach',
    });
  });

  it('replaces a typed chip when a graphical pick sets the same field', () => {
    const tokens = ['person:Jamie', 'place:Banff', 'year:2026', 'after:2026-01-02'];
    expect(withoutTokensForFields(tokens, ['personIds'], catalog)).toEqual([
      'place:Banff',
      'year:2026',
      'after:2026-01-02',
    ]);
    expect(withoutTokensForFields(tokens, new Set(['localDateTime', 'city']), catalog)).toEqual(['person:Jamie']);
  });
});

describe('suggestSearchTokens', () => {
  it('completes a bare word into operator tokens with counts, busiest first', () => {
    const suggestions = suggestSearchTokens('beach ba', catalog);
    expect(suggestions[0]).toMatchObject({
      kind: 'place',
      label: 'Banff',
      detail: 'place:Banff',
      count: 30,
      insert: 'beach place:Banff ',
    });
  });

  it('skips unnamed people and carries the person id for the face photo', () => {
    const people = suggestSearchTokens('person:', catalog);
    expect(people.map((item) => item.label)).toEqual(['Jamie', 'Robin Lee']);
    expect(people[0].personId).toBe(JAMIE);
    expect(people[1].insert).toBe('person:"Robin Lee" ');
  });

  it('keeps the exclusion and offers operators for a typed key', () => {
    expect(suggestSearchTokens('-ja', catalog)[0].insert).toBe('-person:Jamie ');
    const operators = suggestSearchTokens('ca', catalog).filter((item) => item.kind === 'operator');
    expect(operators.map((item) => item.insert)).toEqual(['camera:', 'category:']);
  });

  it('suggests nothing for an empty word', () => {
    expect(suggestSearchTokens('beach ', catalog)).toEqual([]);
  });

  it('offers only the operators it is given, so one the server cannot answer is not suggested', () => {
    const offered = (operators?: ReturnType<typeof availableSearchOperators>) =>
      suggestSearchTokens('te', catalog, 8, operators)
        .filter((item) => item.kind === 'operator')
        .map((item) => item.insert);
    expect(offered()).toEqual(['text:']);
    expect(offered(availableSearchOperators({ smartSearch: true, ocr: true }))).toEqual(['text:']);
    expect(offered(availableSearchOperators({ smartSearch: true, ocr: false }))).toEqual([]);
  });
});

describe('what the server can answer', () => {
  const values = (capabilities: { smartSearch: boolean; ocr: boolean }) =>
    availablePaletteModes(capabilities).map((entry) => entry.value);
  const keys = (capabilities: { smartSearch: boolean; ocr: boolean }) =>
    availableSearchOperators(capabilities).map((operator) => operator.key);

  it('offers every mode and operator when smart search and text recognition are on', () => {
    expect(values({ smartSearch: true, ocr: true })).toEqual([
      'smart',
      'all',
      'originalFileName',
      'description',
      'ocr',
      'originalPath',
    ]);
    expect(keys({ smartSearch: true, ocr: true })).toContain('text');
  });

  it('leaves out "Text in photos" and the text: operator when text recognition is off', () => {
    expect(values({ smartSearch: true, ocr: false })).toEqual([
      'smart',
      'all',
      'originalFileName',
      'description',
      'originalPath',
    ]);
    expect(keys({ smartSearch: true, ocr: false })).not.toContain('text');
    expect(keys({ smartSearch: true, ocr: false })).toContain('file');
  });

  it('leaves out smart search when it is off, and both when neither is on', () => {
    expect(values({ smartSearch: false, ocr: true })).toEqual([
      'all',
      'originalFileName',
      'description',
      'ocr',
      'originalPath',
    ]);
    expect(values({ smartSearch: false, ocr: false })).toEqual([
      'all',
      'originalFileName',
      'description',
      'originalPath',
    ]);
  });
});

describe('date histogram', () => {
  it('chooses days, months or years from the span', () => {
    expect(histogramUnitFor([{ date: '2026-08-01' }, { date: '2026-09-01' }])).toBe('day');
    expect(histogramUnitFor([{ date: '2024-01-01' }, { date: '2026-08-01' }])).toBe('month');
    expect(histogramUnitFor([{ date: '2019-01-01' }, { date: '2026-08-01' }])).toBe('year');
  });

  it('folds months into years and fills the gaps', () => {
    const years = bucketsByYear([
      { date: '2019-03-01', count: 2 },
      { date: '2019-07-01', count: 3 },
      { date: '2021-01-01', count: 1 },
    ]);
    expect(years).toEqual([
      { date: '2019-01-01', count: 5 },
      { date: '2021-01-01', count: 1 },
    ]);
    expect(histogramBars(years, 'year')).toEqual([
      { start: '2019-01-01', end: '2020-01-01', count: 5 },
      { start: '2020-01-01', end: '2021-01-01', count: 0 },
      { start: '2021-01-01', end: '2022-01-01', count: 1 },
    ]);
  });

  it('narrows to a clicked bar, replacing typed date chips', () => {
    const [bar] = histogramBars([{ date: '2026-08-01', count: 4 }], 'month');
    const tokens = narrowToBar(['person:Jamie', 'year:2026', 'before:2026-12-01'], bar);
    expect(tokens).toEqual(['person:Jamie', 'after:2026-07-31', 'before:2026-09-01']);
    // The chips select exactly the bar's range
    expect(parseSearchInput(tokens.join(' '), catalog).filter.localDateTime).toEqual({
      gte: '2026-08-01T00:00:00.000Z',
      lt: '2026-09-01T00:00:00.000Z',
    });
  });
});

describe('compiling the palette', () => {
  const base = (): DiscoveryQuery => ({ ...emptyDiscoveryQuery(), filter: { albumIds: { any: [ALBUM] } } });

  it('puts typed filters over the base and the text in the mode field', () => {
    const parsed = parseSearchInput('beach person:Jamie', catalog);
    expect(compilePaletteQuery(base(), parsed, 'smart')).toMatchObject({
      mode: 'smart',
      text: 'beach',
      filter: { albumIds: { any: [ALBUM] }, personIds: { all: [JAMIE] } },
    });
    const description = compilePaletteQuery(base(), parsed, 'description')!;
    expect(description).toMatchObject({ mode: 'text', text: 'beach', textField: 'description' });
    expect(compilePaletteQuery(base(), parsed, 'originalFileName')!.textField).toBeUndefined();
  });

  it('searches every text field for "All text" and reads it back', () => {
    const query = compilePaletteQuery(base(), parseSearchInput('agnes', catalog), 'all')!;
    expect(query.text).toBe('');
    expect(query.filter.or).toEqual(allTextBranches('agnes'));
    expect(isDiscoveryFilter(query.filter)).toBe(true);
    expect(readAllText(query.filter)).toBe('agnes');
    expect(readPaletteState(query)).toMatchObject({ input: 'agnes', mode: 'all' });
    expect(readPaletteState(query).base.filter.or).toBeUndefined();
  });

  it('keeps mixed Design text in one shared predicate without changing other conditions', () => {
    const design = { ...base(), filter: { libraryScope: LibraryViewScope.Design, or: [{ hasTags: { eq: false } }] } };
    const query = compilePaletteQuery(design, parseSearchInput('packaging', catalog), 'all')!;
    expect(query.filter).toEqual({ ...design.filter, text: { contains: 'packaging' } });
    expect(isDiscoveryFilter(query.filter)).toBe(true);
    expect(readPaletteState(query)).toMatchObject({ input: 'packaging', mode: 'all', base: design });
    expect(readPaletteState(design).mode).toBe('all');
  });

  it('keeps a Boards file-name search on the file name, where no field reads as All text', () => {
    const design = { ...emptyDiscoveryQuery(), filter: { libraryScope: LibraryViewScope.Design } };
    const query = compilePaletteQuery(design, parseSearchInput('IMG', catalog), 'originalFileName')!;
    expect(query.textField).toBe('originalFileName');
    expect(readPaletteState(query)).toMatchObject({ input: 'IMG', mode: 'originalFileName' });
  });

  it('distributes "All text" into an existing or, within the branch limit', () => {
    const filter = withAllText({ or: [{ city: { eq: 'Banff' } }, { originalFileName: { like: 'x' } }] }, 'lake');
    expect(filter?.or).toHaveLength(7);
    expect(
      withAllText({ or: Array.from({ length: 20 }, () => ({ isFavorite: { eq: true } })) }, 'lake'),
    ).toBeUndefined();
  });

  it('opens a query in its mode with its text', () => {
    expect(readPaletteState({ ...emptyDiscoveryQuery(), text: 'IMG', textField: 'originalPath' })).toMatchObject({
      input: 'IMG',
      mode: 'originalPath',
      base: { text: '' },
    });
    expect(readPaletteState({ ...emptyDiscoveryQuery(), text: 'dogs', mode: 'smart' }).mode).toBe('smart');
  });

  it('sends the results page body, and only filter and enrichment to the count endpoints', () => {
    const query: DiscoveryQuery = {
      ...emptyDiscoveryQuery(),
      text: 'IMG',
      imageEnrichment: ImageEnrichmentFilter.NsfwReview,
    };
    const body = paletteSearchBody(query);
    expect(body.filter?.originalFileName).toEqual({ like: 'IMG' });
    expect(body.filter?.visibility).toEqual({ eq: 'timeline' });
    expect(paletteStatisticsBody(body)).toEqual({ filter: body.filter, imageEnrichment: 'nsfw-review' });
  });
});

// FL-2329: the side column never promises more than the search has.
describe('side column answers (FL-2329)', () => {
  const answers = () => ({
    facets: { [SearchFacetField.Type]: [{ value: AssetTypeEnum.Image, count: 85 }] },
    histogram: { unit: 'month' as const, buckets: [{ start: '2025-01-01', end: '2025-02-01', count: 85 }] },
    enrichmentCounts: { [ImageEnrichmentFilter.MissingImageDescription]: 85 },
  });

  it('offers no refinements for a search with no matches', () => {
    for (const smart of [true, false]) {
      expect(paletteSideAnswers(answers(), { smart, total: 0 })).toMatchObject({
        facets: {},
        histogram: { buckets: [] },
        enrichmentCounts: {},
      });
    }
  });

  it('shows no library-wide numbers beside smart matches, and no histogram made of them', () => {
    const side = paletteSideAnswers(answers(), { smart: true, total: 15 });
    expect(side.showCounts).toBe(false);
    expect(side.histogram.buckets).toEqual([]);
    expect(side.facets).toEqual(answers().facets);
  });

  it('keeps the counts of a text search, which are its own', () => {
    expect(paletteSideAnswers(answers(), { smart: false, total: 85 })).toEqual({ ...answers(), showCounts: true });
    expect(paletteSideAnswers(answers(), { smart: false, total: null }).showCounts).toBe(true);
  });
});

// FL-2282: the syntax help's "-word" leaves items out in every mode instead of being searched for.
describe('excluding a word (FL-2282)', () => {
  const left = (word: string) => ({ notLike: word });

  it('takes a bare or quoted -word out of the text, leaving dashes inside words and lone dashes', () => {
    expect(parseSearchInput('campfire -lake', catalog)).toMatchObject({ text: 'campfire', excludedWords: ['lake'] });
    expect(parseSearchInput('-"old town" well-known - x', catalog)).toMatchObject({
      text: 'well-known - x',
      excludedWords: ['old town'],
    });
    expect(parseSearchInput('-rating:5', catalog).text).toBe('-rating:5');
    expect(parseSearchInput('campfire', catalog).excludedWords).toBeUndefined();
  });

  it('leaves the word out of the file name, description and folder in smart search', () => {
    const query = compilePaletteQuery(emptyDiscoveryQuery(), parseSearchInput('campfire -lake', catalog), 'smart')!;
    expect(query.text).toBe('campfire');
    expect(query.filter).toEqual({ description: left('lake'), originalPath: left('lake') });
    const body = paletteSearchBody(query);
    expect(body.query).toBe('campfire');
    expect(body.filter).toMatchObject({ description: left('lake'), originalPath: left('lake') });
  });

  it('matches the rest literally in a text mode, never the minus sign', () => {
    const query = compilePaletteQuery(
      emptyDiscoveryQuery(),
      parseSearchInput('jpg -1157395', catalog),
      'originalFileName',
    )!;
    expect(query.text).toBe('jpg');
    expect(paletteSearchBody(query).filter).toMatchObject({
      originalFileName: { like: 'jpg' },
      originalPath: left('1157395'),
      description: left('1157395'),
    });
    const alone = compilePaletteQuery(emptyDiscoveryQuery(), parseSearchInput('-campfire', catalog), 'originalPath')!;
    expect(alone.text).toBe('');
    expect(alone.filter).toEqual({ description: left('campfire'), originalPath: left('campfire') });
  });

  it('carries a second word in every "All text" branch, and reads both back as typed', () => {
    const query = compilePaletteQuery(emptyDiscoveryQuery(), parseSearchInput('agnes -lake -dock', catalog), 'all')!;
    expect(isDiscoveryFilter(query.filter)).toBe(true);
    expect(query.filter.originalPath).toEqual(left('lake'));
    expect(query.filter.or).toHaveLength(4);
    for (const branch of query.filter.or ?? []) {
      expect(branch).toMatchObject({ description: { notLike: 'dock' }, originalPath: { notLike: 'dock' } });
    }
    expect(readPaletteState(query)).toMatchObject({ input: 'agnes -lake -dock', mode: 'all' });
    expect(readPaletteState(query).base.filter).toEqual({});
  });

  it('keeps a word it has no room for in the text rather than dropping it', () => {
    const query = compilePaletteQuery(emptyDiscoveryQuery(), parseSearchInput('-a -b -"c d"', catalog), 'smart')!;
    expect(query.text).toBe('-"c d"');
    expect(readPaletteState(query).input).toBe('-"c d" -a -b');
  });
});

// ACCOUNT-P3: Search › "Include archived items".
describe('withArchivePreference', () => {
  const both = { in: ['timeline', 'archive'] };

  it('widens a search that names no visibility to the timeline and the archive, and only when asked', () => {
    const query: DiscoveryQuery = { ...emptyDiscoveryQuery(), text: 'IMG' };
    expect(paletteSearchBody(query, true).filter?.visibility).toEqual(both);
    expect(paletteSearchBody(query, false).filter?.visibility).toEqual({ eq: 'timeline' });
    // the default the library's Filter panel and every other caller gets
    expect(paletteSearchBody(query).filter?.visibility).toEqual({ eq: 'timeline' });
  });

  it('leaves a search that already names a visibility, at the top or in a branch, as it is', () => {
    const archived = { filter: { visibility: { eq: AssetVisibility.Archive } } };
    expect(withArchivePreference(archived, true)).toBe(archived);
    const branch = { filter: { or: [{ visibility: { eq: AssetVisibility.Archive } }, { isFavorite: { eq: true } }] } };
    expect(withArchivePreference(branch, true)).toBe(branch);
  });
});

describe('scope', () => {
  it('reads the collection a page stands for and searches the library without it', () => {
    const query: DiscoveryQuery = {
      ...emptyDiscoveryQuery(),
      filter: { albumIds: { any: [ALBUM] }, isFavorite: { eq: true } },
    };
    const scope = paletteScopeOf(query);
    expect(scope).toEqual({ kind: 'album', id: ALBUM });
    expect(withoutPaletteScope(query, scope).filter).toEqual({ isFavorite: { eq: true } });
    expect(paletteScopeOf({ ...emptyDiscoveryQuery(), spaceId: ALBUM })).toEqual({ kind: 'space', id: ALBUM });
    expect(
      withoutPaletteScope({ ...emptyDiscoveryQuery(), spaceId: ALBUM }, { kind: 'space', id: ALBUM }).spaceId,
    ).toBe(undefined);
  });

  it('requires the scope again without widening it', () => {
    const scope = { kind: 'album' as const, id: ALBUM };
    expect(withPaletteScope(emptyDiscoveryQuery(), scope).filter).toEqual({ albumIds: { any: [ALBUM] } });
    const picked: DiscoveryQuery = { ...emptyDiscoveryQuery(), filter: { albumIds: { any: [OTHER_ALBUM] } } };
    expect(withPaletteScope(picked, scope).filter.albumIds).toEqual({ any: [OTHER_ALBUM], all: [ALBUM] });
  });

  it('shows a capped smart count as "1,000+"', () => {
    expect(formatScopeCount({ total: 1000, capped: true }, 'en')).toBe('1,000+');
    expect(formatScopeCount({ total: 1204, capped: false }, 'en')).toBe('1,204');
    expect(formatScopeCount(null)).toBe('…');
  });
});

describe('catalog and facets', () => {
  it('attaches facet counts to the vocabularies and keeps values only facets know', () => {
    const facets = facetsByField({
      total: 100,
      facets: [
        { fieldName: SearchFacetField.People, counts: [{ value: JAMIE, label: 'Jamie', count: 40 }] },
        { fieldName: SearchFacetField.City, counts: [{ value: 'Oslo', count: 3 }] },
        {
          fieldName: SearchFacetField.Type,
          counts: [
            { value: 'IMAGE', count: 90 },
            { value: 'VIDEO', count: 10 },
          ],
        },
        { fieldName: SearchFacetField.IsFavorite, counts: [{ value: 'true', count: 5 }] },
      ],
    });
    const options = {
      ...emptyFilterPanelOptions(),
      people: [{ id: JAMIE, name: 'Jamie' }] as never,
      cities: ['Banff'],
    };
    const built = buildPaletteCatalog(options, facets, [{ date: '2026-01-01', count: 80 }]);
    expect(built.people).toEqual([{ id: JAMIE, name: 'Jamie', count: 40 }]);
    expect(built.places).toEqual([
      { value: 'Banff', count: undefined },
      { value: 'Oslo', count: 3 },
    ]);
    expect(built.typeCounts).toEqual({ IMAGE: 90, VIDEO: 10 });
    expect(built.favoriteCount).toBe(5);
    expect(built.years).toEqual([{ value: '2026', count: 80 }]);
  });
});

describe('star-rating facet (FL-2248)', () => {
  it('counts N stars or more, the same set rating:N returns', () => {
    const buckets = [
      { value: '5', count: 10 },
      { value: '4', count: 6 },
      { value: '3', count: 2 },
      { value: '1', count: 1 },
      { value: '-1', count: 3 },
    ];
    expect(ratingAtLeastFacets(buckets)).toEqual([
      { value: '5', count: 10 },
      { value: '4', count: 16 },
      { value: '3', count: 18 },
    ]);
    expect(parseSearchInput('rating:4').filter.rating).toEqual({ gte: 4 });
  });

  it('never shows a lower level with fewer photos than a higher one', () => {
    const rows = ratingAtLeastFacets([{ value: '5', count: 4 }]);
    expect(rows.map((row) => row.count)).toEqual([4, 4, 4]);
    expect(ratingAtLeastFacets(undefined).every((row) => row.count === 0)).toBe(true);
  });
});

describe('recent and saved searches', () => {
  const compiled = (input: string, mode: 'smart' | 'all' = 'smart') =>
    compilePaletteQuery(emptyDiscoveryQuery(), parseSearchInput(input, catalog), mode)!;

  it('keeps five recent searches, one per compiled query', () => {
    let recent = rememberRecentSearch([], { query: compiled('person:Jamie beach') });
    recent = rememberRecentSearch(recent, { query: compiled('beach', 'all') });
    recent = rememberRecentSearch(recent, { query: compiled('person:Jamie beach') });
    expect(recent).toHaveLength(2);
    for (let index = 0; index < 10; index++) {
      recent = rememberRecentSearch(recent, { query: compiled(`term ${index}`) });
    }
    expect(recent).toHaveLength(5);
    expect(rememberRecentSearch(recent, { query: emptyDiscoveryQuery() })).toBe(recent);
  });

  it('stores the compiled query with resolved ids and no typed names', () => {
    const query = compiled('person:Jamie -tag:water beach');
    const saved = toSavedSearch('  Jamie at the beach  ', query);
    expect(saved.name).toBe('Jamie at the beach');
    expect(saved.query).toMatchObject({ filter: { personIds: { all: [JAMIE] }, tagIds: { none: [WATER] } } });
    // The server withholds a search naming a Locked id by looking for the id; no name is stored to leak
    const stored = JSON.stringify(saved.query);
    expect(stored).toContain(JAMIE);
    expect(stored).not.toContain('Jamie');
    expect(stored).not.toContain('water');
    expect(fromSavedSearch(saved)).toEqual(query);
    expect(fromSavedSearch({ name: 'broken', query: { version: 99 } })).toBeUndefined();
    const list = upsertSavedSearch([toSavedSearch('Other', query), saved], toSavedSearch('jamie AT the beach', query));
    expect(list.map((item) => item.name)).toEqual(['jamie AT the beach', 'Other']);
  });

  it('shows a saved search from the ids it can still resolve', () => {
    const query = compiled('person:Jamie -tag:water year:2026 beach');
    expect(paletteSearchLabel(query, catalog)).toBe('person:Jamie -tag:water year:2026 beach');
    // Once Jamie cannot be resolved (hidden, or Locked), no name is shown and the condition stays a filter
    const withoutJamie = { ...catalog, people: [] };
    expect(paletteSearchLabel(query, withoutJamie)).toBe('-tag:water year:2026 beach');
    expect(typedTokensFromQuery(readPaletteState(query).base, withoutJamie).base.filter.personIds).toEqual({
      all: [JAMIE],
    });
  });
});

describe('typed chips from a query (FL-48 round trip)', () => {
  it('reads every condition an operator can say back as its chips, exactly', () => {
    const input =
      'person:Jamie -person:"Robin Lee" tag:water place:Banff -type:photo camera:Canon lens:24-70 rating:4 ' +
      'is:favorite month:2026-08 file:IMG_ text:"lake agnes" -path:cache';
    const query = compilePaletteQuery(emptyDiscoveryQuery(), parseSearchInput(input, catalog), 'smart')!;
    const { tokens, base } = typedTokensFromQuery(query, catalog);
    expect(base.filter).toEqual({});
    const again = compilePaletteQuery(base, parseSearchInput(tokens.join(' '), catalog), 'smart')!;
    expect(paletteSearchBody(again)).toEqual(paletteSearchBody(query));
    expect(tokens).toContain('month:2026-08');
    expect(tokens).toContain('-person:"Robin Lee"');
  });

  it('keeps in the base what no operator can say', () => {
    const query: DiscoveryQuery = {
      ...emptyDiscoveryQuery(),
      filter: {
        albumIds: { any: [ALBUM] },
        personIds: { any: [JAMIE, ROBIN] },
        localDateTime: { gte: '2026-08-01T10:00:00.000Z' },
        rating: { eq: 3 },
        city: { eq: 'Banff' },
      },
    };
    const { tokens, base } = typedTokensFromQuery(query, catalog);
    expect(tokens).toEqual(['place:Banff']);
    expect(Object.keys(base.filter).sort()).toEqual(['albumIds', 'localDateTime', 'personIds', 'rating']);
  });

  it('reads after/before days back from a date range', () => {
    const query: DiscoveryQuery = {
      ...emptyDiscoveryQuery(),
      filter: { localDateTime: { gte: '2026-08-13T00:00:00.000Z', lt: '2026-08-15T00:00:00.000Z' } },
    };
    expect(typedTokensFromQuery(query, catalog).tokens).toEqual(['after:2026-08-12', 'before:2026-08-15']);
  });
});

describe('saving as a smart album', () => {
  it('keeps the shared design/color/subtree/dimension predicates and semantic phrases', () => {
    const filter = {
      libraryScope: LibraryViewScope.Design,
      color: { hex: '#609060', tolerance: ColorTolerance.Normal, minWeight: 0.05 },
      albumSubtreeIds: { any: [JAMIE] },
      width: { gte: 1920 },
      tagIds: { all: [WATER] },
    };
    expect(smartAlbumCriteria({ ...emptyDiscoveryQuery(), mode: 'smart', text: 'packaging', filter })).toEqual({
      ok: true,
      criteria: {
        visualQueries: ['packaging'],
        filter: { ...filter, visibility: { eq: AssetVisibility.Timeline }, trashedAt: { eq: null } },
      },
    });
  });
  it('keeps exclusions, exact date bounds and text fields in the shared rule filter', () => {
    const query = {
      ...emptyDiscoveryQuery(),
      text: 'reference',
      filter: { personIds: { none: [JAMIE] }, localDateTime: { gte: '2026-08-01T10:00:00.000Z' } },
    };
    expect(smartAlbumCriteria(query)).toEqual({
      ok: true,
      criteria: {
        filter: {
          ...query.filter,
          originalFileName: { like: 'reference' },
          visibility: { eq: AssetVisibility.Timeline },
          trashedAt: { eq: null },
        },
      },
    });
  });
  it('refuses unsupported non-filter context and an empty rule', () => {
    expect(smartAlbumCriteria({ ...emptyDiscoveryQuery(), queryAssetId: JAMIE })).toEqual({
      ok: false,
      fields: ['queryAssetId'],
    });
    expect(
      smartAlbumCriteria({ ...emptyDiscoveryQuery(), imageEnrichment: ImageEnrichmentFilter.MissingImageDescription }),
    ).toEqual({ ok: false, fields: ['imageEnrichment'] });
    expect(smartAlbumCriteria(emptyDiscoveryQuery())).toEqual({ ok: false, fields: [] });
  });
});

describe('landmarks under place: (FL-354)', () => {
  const PARK = 'Q181185';
  const withLandmarks: PaletteCatalog = {
    ...catalog,
    landmarks: [
      { id: PARK, name: 'Disneyland Park', count: 84 },
      { id: 'Q40', name: 'Banff', count: 2 },
    ],
  };

  it('finds a landmark by name or id, and two mean either one', () => {
    const parsed = parseSearchInput('place:"disneyland park"', withLandmarks);
    expect(parsed.filter).toEqual({ landmarkIds: { any: [PARK] } });
    expect(parsed.tokens[0]).toMatchObject({ display: 'Disneyland Park', fields: ['landmarkIds'], id: PARK });
    expect(parseSearchInput(`place:${PARK} place:Q40 -place:Oslo`, withLandmarks).filter).toEqual({
      landmarkIds: { any: [PARK, 'Q40'] },
      city: { ne: 'Oslo' },
    });
    expect(parseSearchInput('-place:"Disneyland Park"', withLandmarks).filter).toEqual({
      landmarkIds: { none: [PARK] },
    });
  });

  it('lets a town win a name it shares with a landmark', () => {
    expect(parseSearchInput('place:Banff', withLandmarks).filter).toEqual({ city: { eq: 'Banff' } });
  });

  it('reads a landmark back as its place: chip, unless a town would take the name', () => {
    const query = (ids: string[]) => ({ ...emptyDiscoveryQuery(), filter: { landmarkIds: { any: ids } } });
    expect(typedTokensFromQuery(query([PARK]), withLandmarks).tokens).toEqual(['place:"Disneyland Park"']);
    for (const ids of [['Q40'], ['Q999']]) {
      const { tokens, base } = typedTokensFromQuery(query(ids), withLandmarks);
      expect(tokens).toEqual([]);
      expect(base.filter).toEqual({ landmarkIds: { any: ids } });
    }
  });

  it('suggests a landmark as a place', () => {
    expect(suggestSearchTokens('disn', withLandmarks)[0]).toMatchObject({
      kind: 'place',
      label: 'Disneyland Park',
      detail: 'place:"Disneyland Park"',
      count: 84,
    });
  });
});

describe('decade: (FL-936)', () => {
  it('reads as the decade, and any year of it as that decade', () => {
    expect(parseSearchInput('decade:1970', catalog).filter).toEqual({ takenDecade: { eq: 1970 } });
    expect(parseSearchInput('decade:1975', catalog).filter).toEqual({ takenDecade: { eq: 1970 } });
  });

  it('leaves an out-of-range or excluded decade in the free text', () => {
    for (const input of ['decade:1700', 'decade:abc', '-decade:1970']) {
      const { filter, text } = parseSearchInput(input, catalog);
      expect(filter).toEqual({});
      expect(text).toBe(input);
    }
  });

  it('round-trips through the query', () => {
    const query = { ...emptyDiscoveryQuery(), filter: { takenDecade: { eq: 1970 } } } as DiscoveryQuery;
    expect(isDiscoveryFilter(query.filter)).toBe(true);
    const { tokens, base } = typedTokensFromQuery(query, catalog);
    expect(tokens).toEqual(['decade:1970']);
    expect(base.filter).toEqual({});
  });
});
