import type { PaletteSwatch } from 'src/utils/asset-palette.js';

export type InlinePaletteResult = {
  swatches: PaletteSwatch[];
  hasTransparency: boolean;
};

export type InlineQualityResult = {
  mean: number;
  contrast: number;
  entropy: number;
  sharpness: number;
  thumbnailScore: number;
};

const MAX_ENTRIES = 500;
const ENTRY_TTL_MS = 15 * 60 * 1000;

type TimedEntry<T> = { value: T; expiresAt: number };

const paletteCache = new Map<string, TimedEntry<InlinePaletteResult>>();
const qualityCache = new Map<string, TimedEntry<InlineQualityResult>>();

const setBounded = <T>(cache: Map<string, TimedEntry<T>>, key: string, value: T) => {
  cache.delete(key);
  if (cache.size >= MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { value, expiresAt: Date.now() + ENTRY_TTL_MS });
};

const takeBounded = <T>(cache: Map<string, TimedEntry<T>>, key: string): T | undefined => {
  const entry = cache.get(key);
  if (!entry) return undefined;
  cache.delete(key);
  return entry.expiresAt > Date.now() ? entry.value : undefined;
};

export const stashInlinePalette = (assetId: string, isEdited: boolean, palette: InlinePaletteResult) =>
  setBounded(paletteCache, `${assetId}:${isEdited ? 'edited' : 'original'}`, palette);

export const takeInlinePalette = (assetId: string, isEdited: boolean): InlinePaletteResult | undefined =>
  takeBounded(paletteCache, `${assetId}:${isEdited ? 'edited' : 'original'}`);

export const stashInlineQuality = (assetId: string, quality: InlineQualityResult) =>
  setBounded(qualityCache, assetId, quality);

export const takeInlineQuality = (assetId: string): InlineQualityResult | undefined =>
  takeBounded(qualityCache, assetId);

export const clearInlineMediaCaches = () => {
  paletteCache.clear();
  qualityCache.clear();
};
