import type { AssetResponseDto } from 'src/dtos/asset-response.dto.js';
import { DUPLICATE_KEEP_RULES, type DuplicateKeepRule } from 'src/utils/duplicate-keep-rules.js';
import { mimeTypes } from 'src/utils/mime-types.js';

export const DEFAULT_DUPLICATE_KEEP_RULES: readonly DuplicateKeepRule[] = ['raw', 'heic', 'largest', 'mostMetadata'];

export type SuggestDuplicateOptions = {
  /** @deprecated Accepted for older clients; format preference is always enforced. */
  preferOriginalFormat?: boolean;
  /** The owner's ordered rules (`duplicates.keepRules`); empty or absent is the default order. */
  rules?: readonly DuplicateKeepRule[];
  /** Ids of the copies that are in at least one of the owner's albums (only read by `inAlbum`). */
  inAlbumIds?: ReadonlySet<string>;
  /** Ids of the copies with develop history; `isEdited` counts as well (only read by `hasEdits`). */
  editedIds?: ReadonlySet<string>;
  /** Ids of copies whose files are offline, missing, or corrupt; never suggested. */
  damagedIds?: ReadonlySet<string>;
};

type EvaluationContext = SuggestDuplicateOptions & {
  rankOf: (asset: AssetResponseDto) => number;
};

type RuleComparator = (left: AssetResponseDto, right: AssetResponseDto, ctx: EvaluationContext) => number;

const VALID_RULE_SET: ReadonlySet<string> = new Set(DUPLICATE_KEEP_RULES);

export const getExifCount = (asset: AssetResponseDto): number => {
  const exif = asset.exifInfo;
  if (!exif) {
    return 0;
  }
  let populated = 0;
  for (const value of Object.values(exif)) {
    if (value) {
      populated++;
    }
  }
  return populated;
};

export const getFormatRank = (asset: AssetResponseDto): number => {
  const name = asset.originalFileName ?? '';
  if (mimeTypes.isRaw(name)) {
    return 2;
  }
  if (mimeTypes.isHeic(name)) {
    return 1;
  }
  return 0;
};

const comparePredicate =
  (predicate: (asset: AssetResponseDto, ctx: EvaluationContext) => boolean): RuleComparator =>
  (left, right, ctx) =>
    Number(predicate(right, ctx)) - Number(predicate(left, ctx));

const compareHigherNumber =
  (extract: (asset: AssetResponseDto) => number | undefined): RuleComparator =>
  (left, right) =>
    (extract(right) ?? -Infinity) - (extract(left) ?? -Infinity) || 0;

const getPixelCount = (asset: AssetResponseDto): number | undefined => {
  const width = asset.width ?? asset.exifInfo?.exifImageWidth;
  const height = asset.height ?? asset.exifInfo?.exifImageHeight;
  return width && height ? width * height : undefined;
};

const getCaptureTimestamp = (asset: AssetResponseDto): number | undefined => {
  const candidates = [asset.exifInfo?.dateTimeOriginal, asset.fileCreatedAt];
  for (const candidate of candidates) {
    const parsed = Date.parse(candidate ?? '');
    if (!Number.isNaN(parsed)) {
      return parsed;
    }
  }
  return undefined;
};

const RULE_COMPARATORS: Record<DuplicateKeepRule, RuleComparator> = {
  raw: comparePredicate((asset, ctx) => ctx.rankOf(asset) === 2),
  heic: comparePredicate((asset, ctx) => ctx.rankOf(asset) === 1),
  largest: compareHigherNumber((asset) => asset.exifInfo?.fileSizeInByte ?? 0),
  highestResolution: compareHigherNumber(getPixelCount),
  oldest: compareHigherNumber((asset) => {
    const ts = getCaptureTimestamp(asset);
    return ts === undefined ? undefined : -ts;
  }),
  newest: compareHigherNumber(getCaptureTimestamp),
  inAlbum: comparePredicate((asset, ctx) => Boolean(ctx.inAlbumIds?.has(asset.id))),
  hasEdits: comparePredicate((asset, ctx) => asset.isEdited || Boolean(ctx.editedIds?.has(asset.id))),
  favorite: comparePredicate((asset) => asset.isFavorite),
  mostMetadata: compareHigherNumber(getExifCount),
};

export const resolveKeepRules = (rules: readonly string[] | undefined = []): DuplicateKeepRule[] => {
  const sequence = new Set<DuplicateKeepRule>();
  for (const rule of rules) {
    if (VALID_RULE_SET.has(rule)) {
      sequence.add(rule as DuplicateKeepRule);
    }
  }
  for (const fallback of DEFAULT_DUPLICATE_KEEP_RULES) {
    sequence.add(fallback);
  }
  return [...sequence];
};

const compareCandidates = (
  candidate: AssetResponseDto,
  incumbent: AssetResponseDto,
  comparators: RuleComparator[],
  ctx: EvaluationContext,
): number => {
  for (const compare of comparators) {
    const delta = compare(candidate, incumbent, ctx);
    if (delta !== 0) {
      return delta;
    }
  }
  if (candidate.id === incumbent.id) {
    return 0;
  }
  return candidate.id < incumbent.id ? -1 : 1;
};

export const suggestDuplicate = (
  assets: AssetResponseDto[],
  options: SuggestDuplicateOptions = {},
): AssetResponseDto | undefined => {
  const comparators = resolveKeepRules(options.rules).map((rule) => RULE_COMPARATORS[rule]);
  const rankCache = new Map<AssetResponseDto, number>();

  const ctx: EvaluationContext = {
    ...options,
    rankOf: (asset) => {
      const cached = rankCache.get(asset);
      if (cached !== undefined) {
        return cached;
      }
      const computed = getFormatRank(asset);
      rankCache.set(asset, computed);
      return computed;
    },
  };

  let winner: AssetResponseDto | undefined;
  for (const asset of assets) {
    if (!asset || options.damagedIds?.has(asset.id)) {
      continue;
    }
    if (!winner || compareCandidates(asset, winner, comparators, ctx) < 0) {
      winner = asset;
    }
  }

  return winner;
};

export const suggestDuplicateKeepAssetIds = (
  assets: AssetResponseDto[],
  options?: SuggestDuplicateOptions,
): string[] => {
  const selected = suggestDuplicate(assets, options);
  return selected ? [selected.id] : [];
};

/** Why a copy's details are not merged or copied (FL-2490). */
export const LOCKED_NOTE_REASON = 'A Locked copy has a private note';
export const LOCKED_NOTE_REASON_KEY = 'frameleaf_bulk_reason_group_locked_note';
