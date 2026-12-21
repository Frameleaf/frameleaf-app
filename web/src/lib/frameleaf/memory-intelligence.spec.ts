import { AssetTypeEnum, AssetVisibility, MemoryType, type MemoryResponseDto } from '@frameleaf/sdk';
import { describe, expect, it } from 'vitest';
import {
  STUDIO_TEMPLATES,
  assignBentoVariants,
  enrichMemory,
  extractMemoryYears,
  filterEnrichedMemories,
  pickLibraryHighlights,
  pickMadeForYou,
  pickSpreadCoverIds,
  studioTemplateById,
} from '$lib/frameleaf/memory-intelligence';

const makeSlim = (id: string, visibility = AssetVisibility.Timeline) => ({
  id,
  type: AssetTypeEnum.Image,
  thumbhash: null,
  fileCreatedAt: '2025-10-12T10:00:00.000Z',
  localDateTime: '2025-10-12T10:00:00.000Z',
  width: 4000,
  height: 3000,
  visibility,
});

const makeMemory = (overrides: Record<string, unknown> = {}) =>
  ({
    id: 'mem-1',
    createdAt: '2025-10-15T00:00:00.000Z',
    updatedAt: '2025-10-15T00:00:00.000Z',
    memoryAt: '2025-10-12T00:00:00.000Z',
    ownerId: 'owner-1',
    type: MemoryType.EventStory,
    data: {
      kind: 'event_story',
      year: 2025,
      startDate: '2025-10-10',
      endDate: '2025-10-15',
      dayCount: 6,
      assetCount: 40,
      title: 'Kyoto',
      places: ['Kyoto', 'Tokyo'],
    },
    isSaved: false,
    isHidden: false,
    title: null,
    assets: [],
    slimAssets: [makeSlim('a1'), makeSlim('a2'), makeSlim('a3'), makeSlim('a4'), makeSlim('a5')],
    ...overrides,
  }) as unknown as MemoryResponseDto & { slimAssets: ReturnType<typeof makeSlim>[] };

describe('memory-intelligence', () => {
  it('picks 3 visually spread non-locked covers for triptychs', () => {
    const mem = makeMemory({
      slimAssets: [
        makeSlim('locked-0', AssetVisibility.Locked),
        makeSlim('a1'),
        makeSlim('a2'),
        makeSlim('a3'),
        makeSlim('a4'),
        makeSlim('a5'),
      ],
    });
    expect(pickSpreadCoverIds(mem, 3)).toEqual(['a1', 'a3', 'a5']);
  });

  it('enriches trips, holidays, and memorials with appropriate tiers and Studio templates', () => {
    const trip = enrichMemory(makeMemory());
    expect(trip.isTrip).toBe(true);
    expect(trip.isMadeForYou).toBe(true);
    expect(trip.templateId).toBe('postcard');
    expect(trip.places).toEqual(['Kyoto', 'Tokyo']);

    const christmas = enrichMemory(
      makeMemory({
        id: 'mem-xmas',
        data: {
          kind: 'event_story',
          year: 2025,
          startDate: '2025-12-24',
          endDate: '2025-12-26',
          dayCount: 3,
          assetCount: 16,
          title: 'Christmas 2025',
          holidayKind: 'christmas',
        },
      }),
    );
    expect(christmas.isHoliday).toBe(true);
    expect(christmas.templateId).toBe('cozy-holiday');

    const tribute = enrichMemory(
      makeMemory({
        id: 'mem-tribute',
        type: MemoryType.Birthday,
        data: {
          kind: 'birthday',
          year: 2025,
          date: '2025-04-02',
          subject: 'person',
          subjectId: 'p1',
          name: 'Arthur',
          age: null,
          inMemoriam: true,
        },
      }),
    );
    expect(tribute.templateId).toBe('in-memoriam');
    expect(studioTemplateById(tribute.templateId).mood).toBe('calm');
    expect(STUDIO_TEMPLATES).toHaveLength(8);
  });

  it('filters by category and year and assigns balanced bento variants', () => {
    const trip = makeMemory({ id: 'trip', memoryAt: '2025-10-12T00:00:00.000Z' });
    const holiday = makeMemory({
      id: 'xmas',
      memoryAt: '2024-12-25T00:00:00.000Z',
      isSaved: true,
      data: {
        kind: 'event_story',
        year: 2024,
        startDate: '2024-12-24',
        endDate: '2024-12-26',
        dayCount: 3,
        assetCount: 20,
        holidayKind: 'christmas',
        title: 'Christmas 2024',
      },
    });
    const simple = makeMemory({
      id: 'simple',
      type: MemoryType.OnThisDay,
      memoryAt: '2023-05-01T00:00:00.000Z',
      data: { year: 2023 },
      slimAssets: [makeSlim('s1'), makeSlim('s2')],
    });

    const enriched = [trip, holiday, simple].map((item) => enrichMemory(item));
    expect(extractMemoryYears(enriched)).toEqual([2025, 2024, 2023]);
    expect(filterEnrichedMemories(enriched, 'trips').map((item) => item.memory.id)).toEqual(['trip']);
    expect(filterEnrichedMemories(enriched, 'holidays').map((item) => item.memory.id)).toEqual(['xmas']);
    expect(filterEnrichedMemories(enriched, 'favorites').map((item) => item.memory.id)).toEqual(['xmas']);
    expect(filterEnrichedMemories(enriched, 'all', 2024).map((item) => item.memory.id)).toEqual(['xmas']);

    const laidOut = assignBentoVariants(enriched);
    expect(laidOut[0].layoutVariant).toBe('triptych');

    expect(pickLibraryHighlights([simple, holiday, trip], 2).map((item) => item.memory.id)).toEqual(['xmas', 'trip']);
    expect(pickMadeForYou([simple, holiday, trip]).map((item) => item.memory.id)).toEqual(['xmas', 'trip']);
  });

  it('derives favorite counts from hydrated assets when loaded, and falls back to server count for slim reads', () => {
    const hydrated = makeMemory({
      id: 'hydrated',
      isSaved: false,
      favoriteCount: 0,
      assets: [
        { id: 'a1', isFavorite: true },
        { id: 'a2', isFavorite: false },
      ],
    });
    expect(enrichMemory(hydrated).favoriteCount).toBe(1);
    expect(filterEnrichedMemories([enrichMemory(hydrated)], 'favorites')).toHaveLength(1);

    const unfavorited = makeMemory({
      id: 'unfav',
      isSaved: false,
      favoriteCount: 2,
      assets: [{ id: 'a1', isFavorite: false }],
    });
    expect(enrichMemory(unfavorited).favoriteCount).toBe(0);
    expect(filterEnrichedMemories([enrichMemory(unfavorited)], 'favorites')).toHaveLength(0);

    const slim = makeMemory({
      id: 'slim',
      isSaved: false,
      favoriteCount: 2,
      assets: [],
      slimAssets: [makeSlim('s1'), makeSlim('s2')],
    });
    expect(enrichMemory(slim).favoriteCount).toBe(2);
    expect(filterEnrichedMemories([enrichMemory(slim)], 'favorites')).toHaveLength(1);
  });
});
