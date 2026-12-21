import { AssetVisibility, MemoryType, type MemoryResponseDto, type MemorySlimAssetDto } from '@frameleaf/sdk';
import type { Translations } from 'svelte-i18n';
import { isEventStory, memoryOccasion, memoryStoryKind } from '$lib/frameleaf/memory-stories';

export type StudioTemplateId =
  'postcard' | 'cozy-holiday' | 'sunlit-summer' | 'milestones' | 'alpine' | 'everyday' | 'documentary' | 'in-memoriam';

export type StudioTemplateMood = 'calm' | 'warm' | 'upbeat' | 'big';

export type StudioTemplateTitleTheme =
  'editorial' | 'warm' | 'bold' | 'cinematic' | 'alpine' | 'clean' | 'minimal' | 'tribute';

export interface StudioTemplateMeta {
  id: StudioTemplateId;
  labelKey: Translations;
  noteKey: Translations;
  mood: StudioTemplateMood;
  bpm: number;
  slideMs: number;
  cssFilter: string;
  titleTheme: StudioTemplateTitleTheme;
  accent: string;
}

export const STUDIO_TEMPLATES: readonly StudioTemplateMeta[] = [
  {
    id: 'postcard',
    labelKey: 'frameleaf_studio_template_postcard',
    noteKey: 'frameleaf_studio_template_postcard_note',
    mood: 'warm',
    bpm: 92,
    slideMs: 4800,
    cssFilter: 'contrast(1.04) saturate(1.08) sepia(0.08)',
    titleTheme: 'editorial',
    accent: '#d97706',
  },
  {
    id: 'cozy-holiday',
    labelKey: 'frameleaf_studio_template_cozy_holiday',
    noteKey: 'frameleaf_studio_template_cozy_holiday_note',
    mood: 'warm',
    bpm: 82,
    slideMs: 5400,
    cssFilter: 'contrast(1.05) saturate(1.1) sepia(0.14) brightness(0.98)',
    titleTheme: 'warm',
    accent: '#b45309',
  },
  {
    id: 'sunlit-summer',
    labelKey: 'frameleaf_studio_template_sunlit_summer',
    noteKey: 'frameleaf_studio_template_sunlit_summer_note',
    mood: 'upbeat',
    bpm: 116,
    slideMs: 3600,
    cssFilter: 'contrast(1.06) saturate(1.18) brightness(1.03)',
    titleTheme: 'bold',
    accent: '#0284c7',
  },
  {
    id: 'milestones',
    labelKey: 'frameleaf_studio_template_milestones',
    noteKey: 'frameleaf_studio_template_milestones_note',
    mood: 'big',
    bpm: 84,
    slideMs: 5200,
    cssFilter: 'contrast(1.07) saturate(1.04)',
    titleTheme: 'cinematic',
    accent: '#7c3aed',
  },
  {
    id: 'alpine',
    labelKey: 'frameleaf_studio_template_alpine',
    noteKey: 'frameleaf_studio_template_alpine_note',
    mood: 'big',
    bpm: 78,
    slideMs: 5600,
    cssFilter: 'contrast(1.08) saturate(0.95) hue-rotate(-4deg)',
    titleTheme: 'alpine',
    accent: '#0f766e',
  },
  {
    id: 'everyday',
    labelKey: 'frameleaf_studio_template_everyday',
    noteKey: 'frameleaf_studio_template_everyday_note',
    mood: 'warm',
    bpm: 96,
    slideMs: 4400,
    cssFilter: 'saturate(1.05) brightness(1.02)',
    titleTheme: 'clean',
    accent: '#059669',
  },
  {
    id: 'documentary',
    labelKey: 'frameleaf_studio_template_documentary',
    noteKey: 'frameleaf_studio_template_documentary_note',
    mood: 'calm',
    bpm: 88,
    slideMs: 5000,
    cssFilter: 'contrast(1.08) saturate(0.84)',
    titleTheme: 'minimal',
    accent: '#475569',
  },
  {
    id: 'in-memoriam',
    labelKey: 'frameleaf_studio_template_in_memoriam',
    noteKey: 'frameleaf_studio_template_in_memoriam_note',
    mood: 'calm',
    bpm: 68,
    slideMs: 6500,
    cssFilter: 'contrast(1.02) saturate(0.75) sepia(0.08)',
    titleTheme: 'tribute',
    accent: '#64748b',
  },
] as const;

const STUDIO_TEMPLATE_MAP = new Map<StudioTemplateId, StudioTemplateMeta>(
  STUDIO_TEMPLATES.map((template) => [template.id, template]),
);

export const studioTemplateById = (id: string | null | undefined): StudioTemplateMeta =>
  (id ? STUDIO_TEMPLATE_MAP.get(id as StudioTemplateId) : undefined) ?? STUDIO_TEMPLATES[0];

export type MemoryFilterCategory = 'all' | 'made_for_you' | 'trips' | 'people_pets' | 'holidays' | 'favorites';

export const MEMORY_FILTER_CATEGORIES: ReadonlyArray<{ id: MemoryFilterCategory; labelKey: Translations }> = [
  { id: 'all', labelKey: 'all' },
  { id: 'made_for_you', labelKey: 'frameleaf_memories_filter_made_for_you' },
  { id: 'trips', labelKey: 'frameleaf_memories_filter_trips' },
  { id: 'people_pets', labelKey: 'frameleaf_memories_filter_people_pets' },
  { id: 'holidays', labelKey: 'frameleaf_memories_filter_holidays' },
  { id: 'favorites', labelKey: 'favorites' },
];

export type MemoryImportanceTier = 'hero' | 'feature' | 'standard' | 'compact';
export type BentoVariant = 'hero' | 'triptych' | 'portrait' | 'standard';

export type MemoryLike = MemoryResponseDto & { slimAssets?: MemorySlimAssetDto[] };

export interface EnrichedMemory<T extends MemoryLike = MemoryLike> {
  memory: T;
  importanceScore: number;
  tier: MemoryImportanceTier;
  bentoVariant: BentoVariant;
  templateId: StudioTemplateId;
  isMadeForYou: boolean;
  isTrip: boolean;
  isHoliday: boolean;
  isPeopleOrPet: boolean;
  places: string[];
  favoriteCount: number;
  year: number | null;
  coverIds: string[];
}

const HOLIDAY_TITLE_PATTERN =
  /\b(christmas|xmas|new year|thanksgiving|halloween|valentine|holiday|easter|hanukkah|diwali|winter|summer)\b/i;

const ALPINE_PATTERN =
  /\b(alps|banff|jasper|yosemite|mountain|peak|glacier|canyon|national park|trail|hike|rockies)\b/i;
const SUMMER_PATTERN = /\b(beach|island|coast|ocean|hawaii|maui|amalfi|mallorca|santorini|summer|lake|tropical)\b/i;

const visibleAssetsOf = (memory: MemoryLike): Array<{ id: string; visibility?: AssetVisibility }> => {
  const source = memory.slimAssets && memory.slimAssets.length > 0 ? memory.slimAssets : (memory.assets ?? []);
  return source.filter((asset) => asset.visibility !== AssetVisibility.Locked);
};

/** Picks up to `count` visually spread cover asset IDs (first, middle, late) for triptych mosaics. */
export const pickSpreadCoverIds = (memory: MemoryLike, count = 3): string[] => {
  const visible = visibleAssetsOf(memory);
  if (visible.length <= count) {
    return visible.map((asset) => asset.id);
  }
  const picks: string[] = [];
  const step = (visible.length - 1) / (count - 1);
  for (let index = 0; index < count; index++) {
    const id = visible[Math.round(index * step)].id;
    if (!picks.includes(id)) {
      picks.push(id);
    }
  }
  return picks;
};

const extractPlaces = (memory: MemoryLike): string[] => {
  const topLevel = (memory as { places?: string[] }).places;
  if (Array.isArray(topLevel) && topLevel.length > 0) {
    return topLevel.filter((place) => typeof place === 'string' && place.trim().length > 0);
  }
  const data = (memory.data ?? {}) as Record<string, unknown>;
  if (Array.isArray(data.places)) {
    const list = data.places.filter((place): place is string => typeof place === 'string' && place.trim().length > 0);
    if (list.length > 0) {
      return list;
    }
  }
  const place = data.place as { city?: string | null; state?: string | null; country?: string | null } | undefined;
  const label = place?.city?.trim() || place?.state?.trim() || place?.country?.trim();
  return label ? [label] : [];
};

const extractYear = (memory: MemoryLike): number | null => {
  const data = (memory.data ?? {}) as Record<string, unknown>;
  if (typeof data.year === 'number' && Number.isFinite(data.year)) {
    return data.year;
  }
  if (typeof data.startDate === 'string' && /^\d{4}/.test(data.startDate)) {
    return Number(data.startDate.slice(0, 4));
  }
  if (memory.memoryAt && /^\d{4}/.test(memory.memoryAt)) {
    return Number(memory.memoryAt.slice(0, 4));
  }
  return null;
};

const inferTemplateId = (memory: MemoryLike, places: string[]): StudioTemplateId => {
  const fromServer = (memory as { templateId?: string }).templateId;
  if (fromServer && STUDIO_TEMPLATE_MAP.has(fromServer as StudioTemplateId)) {
    return fromServer as StudioTemplateId;
  }
  const data = (memory.data ?? {}) as Record<string, unknown>;
  if (data.inMemoriam === true) {
    return 'in-memoriam';
  }
  if (typeof data.holidayKind === 'string' && data.holidayKind.length > 0) {
    return 'cozy-holiday';
  }
  const kind = memoryStoryKind(memory);
  if (kind === 'birthday' || kind === 'year_in_review' || kind === 'person_recap' || memoryOccasion(memory)) {
    return 'milestones';
  }
  if (kind === 'pet_story' || memory.recap) {
    return 'everyday';
  }
  const titleText = `${memory.title ?? ''} ${typeof data.title === 'string' ? data.title : ''} ${places.join(' ')}`;
  if (HOLIDAY_TITLE_PATTERN.test(titleText)) {
    return 'cozy-holiday';
  }
  if (ALPINE_PATTERN.test(titleText)) {
    return 'alpine';
  }
  if (SUMMER_PATTERN.test(titleText)) {
    return 'sunlit-summer';
  }
  if (isEventStory(memory) || places.length > 0) {
    return 'postcard';
  }
  return 'documentary';
};

const inferScore = (memory: MemoryLike, places: string[], favoriteCount: number): number => {
  const fromServer = (memory as { importanceScore?: number }).importanceScore;
  if (typeof fromServer === 'number' && Number.isFinite(fromServer)) {
    return Math.max(0, Math.min(100, Math.round(fromServer)));
  }
  const data = (memory.data ?? {}) as Record<string, unknown>;
  const itemCount =
    typeof data.assetCount === 'number'
      ? Math.max(data.assetCount, visibleAssetsOf(memory).length)
      : visibleAssetsOf(memory).length;
  let score = 24 + Math.min(14, Math.round(Math.log2(itemCount + 1) * 3.4));
  const dayCount = typeof data.dayCount === 'number' ? data.dayCount : 0;
  if (dayCount >= 4) {
    score += 10;
  } else if (dayCount >= 2) {
    score += 6;
  }
  if (places.length >= 2) {
    score += 12;
  } else if (places.length === 1) {
    score += 7;
  }
  if (favoriteCount > 0) {
    score += Math.min(16, favoriteCount * 3);
  }
  if (memory.isSaved) {
    score += 10;
  }
  if (memory.type === MemoryType.YearInReview) {
    score += 20;
  } else if (memory.type === MemoryType.Birthday || memoryOccasion(memory)) {
    score += 16;
  } else if (typeof data.holidayKind === 'string') {
    score += 14;
  } else if (memory.type === MemoryType.PersonRecap || memory.type === MemoryType.PetStory) {
    score += 10;
  }
  return Math.max(0, Math.min(100, score));
};

export const enrichMemory = <T extends MemoryLike>(memory: T): EnrichedMemory<T> => {
  const data = (memory.data ?? {}) as Record<string, unknown>;
  const places = extractPlaces(memory);
  const coverIds = pickSpreadCoverIds(memory, 3);
  const assets = memory.assets ?? [];
  const hasHydratedFavoriteFlag = assets.some((asset) => typeof asset.isFavorite === 'boolean');
  const favoriteCount = hasHydratedFavoriteFlag
    ? assets.filter((asset) => asset.isFavorite).length
    : typeof (memory as { favoriteCount?: number }).favoriteCount === 'number'
      ? (memory as { favoriteCount: number }).favoriteCount
      : 0;
  const importanceScore = inferScore(memory, places, favoriteCount);
  const serverTier = (memory as { importanceTier?: MemoryImportanceTier }).importanceTier;
  const tier: MemoryImportanceTier =
    serverTier ??
    (importanceScore >= 78
      ? 'hero'
      : importanceScore >= 58
        ? 'feature'
        : importanceScore >= 36
          ? 'standard'
          : 'compact');
  const templateId = inferTemplateId(memory, places);
  const kind = memoryStoryKind(memory);
  const holidayKind = typeof data.holidayKind === 'string' ? data.holidayKind : null;
  const titleText = `${memory.title ?? ''} ${typeof data.title === 'string' ? data.title : ''}`;
  const isHoliday = Boolean(holidayKind || memoryOccasion(memory) || HOLIDAY_TITLE_PATTERN.test(titleText));
  const isTrip =
    kind === 'event_story' &&
    !memory.recap &&
    !holidayKind &&
    ((typeof data.dayCount === 'number' && data.dayCount >= 2) || places.length > 0 || Boolean(data.landmark));
  const isPeopleOrPet =
    kind === 'birthday' || kind === 'person_recap' || kind === 'pet_story' || Boolean(memoryOccasion(memory));
  const itemCount = visibleAssetsOf(memory).length;
  const serverMovieReady = (memory as { studioMovieReady?: boolean }).studioMovieReady;
  const isMadeForYou =
    typeof serverMovieReady === 'boolean'
      ? serverMovieReady && itemCount >= 3
      : itemCount >= 4 && importanceScore >= 54;

  const bentoVariant: BentoVariant =
    tier === 'hero'
      ? coverIds.length >= 3
        ? 'triptych'
        : 'hero'
      : tier === 'feature'
        ? coverIds.length >= 3 && (isTrip || isHoliday)
          ? 'triptych'
          : 'portrait'
        : 'standard';

  return {
    memory,
    importanceScore,
    tier,
    bentoVariant,
    templateId,
    isMadeForYou,
    isTrip,
    isHoliday,
    isPeopleOrPet,
    places,
    favoriteCount,
    year: extractYear(memory),
    coverIds,
  };
};

export const matchesMemoryCategory = (item: EnrichedMemory, category: MemoryFilterCategory): boolean => {
  switch (category) {
    case 'all': {
      return true;
    }
    case 'made_for_you': {
      return item.isMadeForYou;
    }
    case 'trips': {
      return item.isTrip;
    }
    case 'people_pets': {
      return item.isPeopleOrPet;
    }
    case 'holidays': {
      return item.isHoliday;
    }
    case 'favorites': {
      return item.memory.isSaved || item.favoriteCount > 0;
    }
  }
};

export const filterEnrichedMemories = <T extends MemoryLike>(
  items: readonly EnrichedMemory<T>[],
  category: MemoryFilterCategory,
  year: number | null = null,
): EnrichedMemory<T>[] =>
  items.filter((item) => matchesMemoryCategory(item, category) && (year === null || item.year === year));

export const extractMemoryYears = (items: readonly EnrichedMemory[]): number[] =>
  [...new Set(items.map((item) => item.year).filter((year): year is number => year !== null))].sort((a, b) => b - a);

/**
 * Assigns editorial bento tile variants across an ordered list so the grid mixes
 * wide triptychs (2×1), tall portraits (1×2), and standard tiles without clustering gaps.
 */
export const assignBentoVariants = <T extends MemoryLike>(
  items: readonly EnrichedMemory<T>[],
): Array<EnrichedMemory<T> & { layoutVariant: BentoVariant }> => {
  let triptychs = 0;
  let portraits = 0;
  return items.map((item, index) => {
    if (items.length <= 2) {
      return { ...item, layoutVariant: item.coverIds.length >= 3 && index === 0 ? 'triptych' : 'standard' };
    }
    if ((item.tier === 'hero' || item.bentoVariant === 'triptych') && item.coverIds.length >= 3 && triptychs < 4) {
      triptychs++;
      return { ...item, layoutVariant: 'triptych' };
    }
    if ((item.tier === 'feature' || index % 5 === 2) && portraits < 3) {
      portraits++;
      return { ...item, layoutVariant: 'portrait' };
    }
    return { ...item, layoutVariant: 'standard' };
  });
};

/** Selects up to `limit` top memories for the Library Highlights rail above /photos. */
export const pickLibraryHighlights = <T extends MemoryLike>(memories: readonly T[], limit = 8): EnrichedMemory<T>[] =>
  memories
    .map((memory) => enrichMemory(memory))
    .filter((item) => item.coverIds.length > 0)
    .sort((a, b) => b.importanceScore - a.importanceScore || b.memory.memoryAt.localeCompare(a.memory.memoryAt))
    .slice(0, limit);

/** Selects up to `limit` Made-for-you Studio movie candidates. */
export const pickMadeForYou = <T extends MemoryLike>(memories: readonly T[], limit = 6): EnrichedMemory<T>[] =>
  memories
    .map((memory) => enrichMemory(memory))
    .filter((item) => item.isMadeForYou && item.coverIds.length > 0)
    .sort((a, b) => b.importanceScore - a.importanceScore || b.memory.memoryAt.localeCompare(a.memory.memoryAt))
    .slice(0, limit);
