import { MemoryType } from 'src/enum.js';

export const MEMORY_IMPORTANCE_TIERS = ['hero', 'feature', 'standard', 'compact'] as const;
export type MemoryImportanceTier = (typeof MEMORY_IMPORTANCE_TIERS)[number];

export const MEMORY_BENTO_VARIANTS = ['hero', 'triptych', 'portrait', 'standard'] as const;
export type MemoryBentoVariant = (typeof MEMORY_BENTO_VARIANTS)[number];

export const STUDIO_MOVIE_STYLE_TEMPLATES = [
  'postcard',
  'cozy-holiday',
  'sunlit-summer',
  'milestones',
  'alpine',
  'everyday',
  'documentary',
  'in-memoriam',
] as const;
export type StudioMovieStyleTemplate = (typeof STUDIO_MOVIE_STYLE_TEMPLATES)[number];

/**
 * Unsaved event stories with an importance score at or above this threshold are kept
 * past the standard 30-day memory cleanup window so major trips and holidays remain available.
 */
export const HIGH_IMPORTANCE_RETENTION_THRESHOLD = 60;

export type PersonSalienceInput = {
  photoCount: number;
  favoriteCount?: number;
  hasBirthDate?: boolean;
  relationshipCount?: number;
  isSelf?: boolean;
  maxLibraryPhotoCount?: number;
};

export type MemoryImportanceInput = {
  type: MemoryType | string;
  assetCount: number;
  favoriteCount?: number;
  highRatedCount?: number;
  dayCount?: number;
  monthCount?: number;
  places?: readonly string[];
  hasLandmark?: boolean;
  hasNamedPlace?: boolean;
  isSaved?: boolean;
  hasCustomTitle?: boolean;
  occasion?: string | null;
  holidayKind?: string | null;
  storyCategory?: string | null;
  isWeeklyRecap?: boolean;
  inMemoriam?: boolean;
  subject?: 'person' | 'pet' | null;
  personSalience?: number;
  age?: number | null;
  startDate?: string | null;
  title?: string | null;
};

export type MemoryImportanceResult = {
  score: number;
  tier: MemoryImportanceTier;
  bentoVariant: MemoryBentoVariant;
  templateId: StudioMovieStyleTemplate;
  reasons: string[];
};

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/**
 * Estimates how central a person is in the owner's library on a 0..1 scale using
 * photo share, favorite density, relationship graph presence, and birthday metadata.
 */
export const computePersonSalience = (input: PersonSalienceInput): number => {
  const maxPhotos = Math.max(1, input.maxLibraryPhotoCount ?? 100);
  const photoShare = clamp(Math.log1p(Math.max(0, input.photoCount)) / Math.log1p(maxPhotos), 0, 1);
  const favoriteRatio =
    input.photoCount > 0 ? clamp((input.favoriteCount ?? 0) / Math.max(1, input.photoCount), 0, 1) : 0;
  const relationshipBoost = clamp((input.relationshipCount ?? 0) * 0.12, 0, 0.24);
  const birthdayBoost = input.hasBirthDate ? 0.1 : 0;
  const selfBoost = input.isSelf ? 0.08 : 0;

  return (
    Math.round(
      clamp(photoShare * 0.55 + favoriteRatio * 0.25 + relationshipBoost + birthdayBoost + selfBoost, 0, 1) * 1000,
    ) / 1000
  );
};

const ALPINE_KEYWORDS =
  /\b(alps|banff|jasper|yosemite|mountain|peak|summit|glacier|canyon|national park|trail|hike|hiking|patagonia|dolomites|rockies|tahoe|zion|acadia)\b/i;
const SUMMER_KEYWORDS =
  /\b(beach|island|coast|ocean|sea|hawaii|maui|cancun|amalfi|mallorca|santorini|summer|lake|pool|surf|tropical|resort)\b/i;
const HOLIDAY_KEYWORDS =
  /\b(christmas|xmas|holiday|new year|thanksgiving|hanukkah|diwali|winter|snow|ski|cabin|halloween|easter|festive)\b/i;

/**
 * Picks the Studio movie style template that best fits a memory's type, season, place, and tone.
 * Memorial memories always resolve to the restrained `in-memoriam` template.
 */
export const recommendStudioTemplate = (input: {
  type: MemoryType | string;
  inMemoriam?: boolean;
  occasion?: string | null;
  holidayKind?: string | null;
  storyCategory?: string | null;
  isWeeklyRecap?: boolean;
  subject?: 'person' | 'pet' | null;
  title?: string | null;
  places?: readonly string[];
  hasLandmark?: boolean;
  dayCount?: number;
  startDate?: string | null;
}): StudioMovieStyleTemplate => {
  if (input.inMemoriam) {
    return 'in-memoriam';
  }

  if (
    input.holidayKind !== null &&
    input.holidayKind !== undefined &&
    ['christmas', 'new_years', 'thanksgiving', 'halloween', 'winter_holiday'].includes(input.holidayKind)
  ) {
    return 'cozy-holiday';
  }

  if (
    input.type === MemoryType.Birthday ||
    input.type === MemoryType.YearInReview ||
    input.type === MemoryType.PersonRecap ||
    Boolean(input.occasion)
  ) {
    return 'milestones';
  }

  if (input.type === MemoryType.PetStory || input.isWeeklyRecap || input.storyCategory === 'recent_highlights') {
    return 'everyday';
  }

  const text = [input.title ?? '', ...(input.places ?? [])].join(' ');
  if (HOLIDAY_KEYWORDS.test(text)) {
    return 'cozy-holiday';
  }
  if (ALPINE_KEYWORDS.test(text)) {
    return 'alpine';
  }
  if (SUMMER_KEYWORDS.test(text)) {
    return 'sunlit-summer';
  }

  const month = input.startDate ? Number(input.startDate.slice(5, 7)) : 0;
  if (
    input.holidayKind === 'summer_trip' ||
    ((input.dayCount ?? 0) >= 2 && month >= 6 && month <= 8 && (input.places?.length ?? 0) > 0)
  ) {
    return 'sunlit-summer';
  }

  if ((input.dayCount ?? 0) >= 2 || (input.places?.length ?? 0) > 0 || input.hasLandmark) {
    return 'postcard';
  }

  if (input.type === MemoryType.OnThisDay) {
    return 'documentary';
  }

  return 'everyday';
};

/**
 * Computes a deterministic 0..100 importance score, display tier, bento tile variant,
 * and recommended Studio movie template for a memory.
 */
export const scoreMemoryImportance = (input: MemoryImportanceInput): MemoryImportanceResult => {
  const reasons: string[] = [];
  let score = 20;

  const assetCount = Math.max(0, input.assetCount);
  const favoriteCount = Math.max(0, input.favoriteCount ?? 0);
  const highRatedCount = Math.max(0, input.highRatedCount ?? 0);
  const dayCount = Math.max(0, input.dayCount ?? 0);
  const monthCount = Math.max(0, input.monthCount ?? 0);
  const placeCount = input.places?.filter(Boolean).length ?? 0;

  // 1. Story depth & volume (up to 22 pts)
  const volumePts = clamp(Math.round(Math.log2(assetCount + 1) * 3.4), 0, 14);
  score += volumePts;
  if (dayCount >= 4) {
    score += 10;
    reasons.push('multi-day-trip');
  } else if (dayCount >= 2) {
    score += 6;
    reasons.push('weekend-trip');
  }
  if (monthCount >= 6) {
    score += 8;
  }

  // 2. Favorites & high ratings (up to 24 pts)
  const favDensity = assetCount > 0 ? favoriteCount / assetCount : 0;
  const favoritePts = clamp(Math.round(Math.min(favoriteCount, 12) * 1.4 + favDensity * 16), 0, 20);
  const ratingPts = clamp(Math.round(Math.min(highRatedCount, 8) * 1.25), 0, 8);
  score += favoritePts + ratingPts;
  if (favoriteCount >= 3) {
    reasons.push('favorites-rich');
  }

  // 3. Location, travel & landmarks (up to 16 pts)
  if (placeCount >= 2) {
    score += 12;
    reasons.push('multi-destination');
  } else if (placeCount === 1 || input.hasNamedPlace) {
    score += 7;
    reasons.push('located');
  }
  if (input.hasLandmark) {
    score += 6;
    reasons.push('landmark');
  }

  // 4. Memory type, occasions, holidays & people salience (up to 22 pts)
  if (input.type === MemoryType.YearInReview) {
    score += 20;
    reasons.push('year-in-review');
  } else if (input.type === MemoryType.Birthday) {
    score += input.inMemoriam ? 18 : 16;
    reasons.push(input.inMemoriam ? 'in-memoriam' : 'birthday');
  } else if (input.occasion) {
    score += 16;
    reasons.push('occasion');
  } else if (input.holidayKind) {
    score += 14;
    reasons.push('holiday');
  } else if (input.type === MemoryType.PersonRecap) {
    score += 12;
    reasons.push('person-recap');
  } else if (input.type === MemoryType.PetStory) {
    score += 10;
    reasons.push('pet-story');
  } else if (input.isWeeklyRecap || input.storyCategory === 'recent_highlights') {
    score += 8;
    reasons.push('recent-highlight');
  }

  if (typeof input.personSalience === 'number' && input.personSalience > 0) {
    score += clamp(Math.round(input.personSalience * 14), 0, 14);
  }

  // 5. Explicit owner curation signals
  if (input.isSaved) {
    score += 10;
    reasons.push('saved');
  }
  if (input.hasCustomTitle) {
    score += 4;
  }

  const finalScore = clamp(Math.round(score), 0, 100);
  const tier: MemoryImportanceTier =
    finalScore >= 78 ? 'hero' : finalScore >= 58 ? 'feature' : finalScore >= 36 ? 'standard' : 'compact';

  const bentoVariant: MemoryBentoVariant =
    tier === 'hero'
      ? assetCount >= 3
        ? 'triptych'
        : 'hero'
      : tier === 'feature'
        ? assetCount >= 3 && (dayCount >= 2 || placeCount >= 1 || Boolean(input.holidayKind))
          ? 'triptych'
          : 'portrait'
        : 'standard';

  const templateId = recommendStudioTemplate({
    type: input.type,
    inMemoriam: input.inMemoriam,
    occasion: input.occasion,
    holidayKind: input.holidayKind,
    storyCategory: input.storyCategory,
    isWeeklyRecap: input.isWeeklyRecap,
    subject: input.subject,
    title: input.title,
    places: input.places,
    hasLandmark: input.hasLandmark,
    dayCount: input.dayCount,
    startDate: input.startDate,
  });

  return {
    score: finalScore,
    tier,
    bentoVariant,
    templateId,
    reasons,
  };
};
