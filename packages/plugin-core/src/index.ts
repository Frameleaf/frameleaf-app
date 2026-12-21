import { wrapper } from '@frameleaf/plugin-sdk';
import { AssetVisibility } from '@frameleaf/sdk';
import type { Manifest } from '../dist/index.d.ts';

// Extism maps exported JS functions positionally; only manifest workflow methods may be exported.

type TextMatchConfig = {
  pattern: string;
  matchType?: 'contains' | 'exact' | 'regex' | 'startsWith';
  caseSensitive?: boolean;
};

type BacktrackingRisk = 'quantifier' | 'alternation';

type GroupFrame = {
  hasInnerQuantifier: boolean;
  hasAmbiguousAlternation: boolean;
  contentStart: number;
  separatorIndices: number[];
  isAssertion: boolean;
};

const MAX_REGEX_LENGTH = 256;
const EARTH_DIAMETER_KM = 12_742;
const RADIANS_PER_DEGREE = Math.PI / 180;
const REGEX_META_CHARS = '.[](){}*+?^$|';

function createGroupFrame(contentStart: number): GroupFrame {
  return {
    hasInnerQuantifier: false,
    hasAmbiguousAlternation: false,
    contentStart,
    separatorIndices: [],
    isAssertion: false,
  };
}

function isCountedQuantifier(pattern: string, offset: number): boolean {
  return /^\{\d+(?:,\d*)?\}/.test(pattern.slice(offset));
}

function extractPlainLiteral(branch: string, ignoreCase: boolean): string | undefined {
  let literal = '';
  for (let i = 0; i < branch.length; i++) {
    const ch = branch[i];
    if (ch === '\\') {
      const next = branch[i + 1];
      if (next === undefined || /[\dA-Za-z]/.test(next)) {
        return undefined;
      }
      literal += next;
      i++;
    } else if (REGEX_META_CHARS.includes(ch)) {
      return undefined;
    } else {
      literal += ch;
    }
  }
  return ignoreCase ? literal.toLowerCase() : literal;
}

function hasOverlappingAlternatives(branches: string[], ignoreCase: boolean): boolean {
  const literals: string[] = [];
  for (const branch of branches) {
    const plain = extractPlainLiteral(branch, ignoreCase);
    if (plain === undefined) {
      return true;
    }
    literals.push(plain);
  }
  return literals.some((item, idx) =>
    literals.some((candidate, otherIdx) => otherIdx !== idx && candidate.startsWith(item)),
  );
}

/**
 * Statically rejects regular expression patterns whose structure permits exponential backtracking
 * (quantified groups containing inner quantifiers or overlapping alternations).
 */
function detectBacktrackingRisk(pattern: string, ignoreCase: boolean): BacktrackingRisk | undefined {
  const stack: GroupFrame[] = [];
  let frame = createGroupFrame(0);
  let insideCharClass = false;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (insideCharClass) {
      if (ch === ']') {
        insideCharClass = false;
      }
      continue;
    }
    if (ch === '[') {
      insideCharClass = true;
      continue;
    }
    if (ch === '(') {
      stack.push(frame);
      frame = createGroupFrame(i + 1);
      if (pattern[i + 1] === '?') {
        const namedGroup = /^\?<[A-Za-z_$][\w$]*>/.exec(pattern.slice(i + 1));
        const prefixLen = namedGroup ? namedGroup[0].length : pattern[i + 2] === ':' ? 2 : 0;
        frame.isAssertion = prefixLen === 0;
        i += prefixLen === 0 ? 1 : prefixLen;
        frame.contentStart = i + 1;
      }
      continue;
    }
    if (ch === '|') {
      frame.separatorIndices.push(i);
      continue;
    }
    if (ch === ')') {
      const closed = frame;
      frame = stack.pop() ?? createGroupFrame(0);

      const following = pattern[i + 1];
      const isRepeated =
        following === '*' ||
        following === '+' ||
        (following === '{' && isCountedQuantifier(pattern, i + 1));

      let isAmbiguous = closed.hasAmbiguousAlternation;
      if (closed.separatorIndices.length > 0) {
        const cuts = [closed.contentStart - 1, ...closed.separatorIndices, i];
        const branches = cuts.slice(1).map((end, idx) => pattern.slice(cuts[idx] + 1, end));
        isAmbiguous ||= closed.isAssertion || hasOverlappingAlternatives(branches, ignoreCase);
      }

      if (isRepeated && closed.hasInnerQuantifier) {
        return 'quantifier';
      }
      if (isRepeated && isAmbiguous) {
        return 'alternation';
      }

      frame.hasInnerQuantifier ||= closed.hasInnerQuantifier || isRepeated;
      frame.hasAmbiguousAlternation ||= isAmbiguous;
      continue;
    }
    if (ch === '*' || ch === '+' || ch === '?' || (ch === '{' && isCountedQuantifier(pattern, i))) {
      frame.hasInnerQuantifier = true;
    }
  }

  return undefined;
}

function compileSafeRegExp(pattern: string, flags: string): RegExp {
  if (pattern.length > MAX_REGEX_LENGTH) {
    throw new RangeError(`Regular-expression patterns are limited to ${MAX_REGEX_LENGTH} characters`);
  }
  const risk = detectBacktrackingRisk(pattern, flags.includes('i'));
  if (risk === 'quantifier') {
    throw new RangeError(
      'Regular-expression patterns must not quantify a group that holds a quantifier (such as (a+)+), which can take unbounded time',
    );
  }
  if (risk === 'alternation') {
    throw new RangeError(
      'Regular-expression patterns must not quantify a group whose alternatives overlap (such as (a|a)+), which can take unbounded time',
    );
  }
  return new RegExp(pattern, flags);
}

function evaluateTextMatch(value: string, config: TextMatchConfig) {
  const { pattern, matchType = 'contains', caseSensitive = false } = config;

  if (matchType === 'regex') {
    if (typeof value !== 'string' || typeof pattern !== 'string') {
      throw new TypeError('Regular-expression inputs must be strings');
    }
    const regex = compileSafeRegExp(pattern, caseSensitive ? '' : 'i');
    return { workflow: { continue: regex.test(value) } };
  }

  const haystack = caseSensitive ? value : value.toLowerCase();
  const needle = caseSensitive ? pattern : pattern.toLowerCase();

  switch (matchType) {
    case 'contains': {
      return { workflow: { continue: haystack.includes(needle) } };
    }
    case 'exact': {
      return { workflow: { continue: haystack === needle } };
    }
    case 'startsWith': {
      return { workflow: { continue: haystack.startsWith(needle) } };
    }
    default: {
      return {};
    }
  }
}

function haversineDistanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = (lat1 - lat2) * RADIANS_PER_DEGREE;
  const dLon = (lon1 - lon2) * RADIANS_PER_DEGREE;
  const sinHalfLat = Math.sin(dLat / 2);
  const sinHalfLon = Math.sin(dLon / 2);
  const a =
    sinHalfLat * sinHalfLat +
    Math.cos(lat1 * RADIANS_PER_DEGREE) *
      Math.cos(lat2 * RADIANS_PER_DEGREE) *
      sinHalfLon *
      sinHalfLon;
  return EARTH_DIAMETER_KM * Math.asin(Math.sqrt(a));
}

const methods = wrapper<Manifest>({
  assetAddTags: ({ config, data, functions }) => {
    functions.bulkTagAssets({ assetIds: [data.asset.id], tagIds: config.tags });
    return {};
  },

  assetAddToAlbums: ({ config, data, functions }) => {
    const assetId = data.asset.id;

    if (config.albumIds.length === 0) {
      if (!config.albumName) {
        return {};
      }
      const existing = functions
        .searchAlbums({ isOwned: true })
        .find((album) => album.albumName === config.albumName);

      if (!existing) {
        const created = functions.createAlbum({
          albumName: config.albumName,
          assetIds: [assetId],
        });
        config.albumIds.push(created.id);
        return {};
      }
      config.albumIds.push(existing.id);
    }

    if (config.albumIds.length === 1) {
      functions.addAssetsToAlbum(config.albumIds[0], [assetId]);
    } else {
      functions.addAssetsToAlbums({ albumIds: config.albumIds, assetIds: [assetId] });
    }
    return {};
  },

  assetArchive: ({ config, data }) => {
    const current = data.asset.visibility;
    if (!config.inverse && current !== AssetVisibility.Archive) {
      return { changes: { asset: { visibility: AssetVisibility.Archive } } };
    }
    if (config.inverse && current === AssetVisibility.Archive) {
      return { changes: { asset: { visibility: AssetVisibility.Timeline } } };
    }
    return {};
  },

  assetFavorite: ({ config, data }) => {
    const desired = !config.inverse;
    if (desired !== data.asset.isFavorite) {
      return { changes: { asset: { isFavorite: desired } } };
    }
    return undefined;
  },

  assetFileFilter: ({ config, data }) =>
    evaluateTextMatch(
      config.usePath ? data.asset.originalPath : data.asset.originalFileName,
      config,
    ),

  assetLocationFilter: ({ config, data }) => {
    const exif = data.asset.exifInfo;
    if (
      (config.region?.country && config.region.country !== exif?.country) ||
      (config.region?.state && config.region.state !== exif?.state) ||
      (config.region?.city && config.region.city !== exif?.city)
    ) {
      return { workflow: { continue: false } };
    }

    const targetLat = config.coordinate?.latitude;
    const targetLon = config.coordinate?.longitude;
    if (targetLat === undefined || targetLon === undefined) {
      return { workflow: { continue: true } };
    }

    const assetLat = exif?.latitude;
    const assetLon = exif?.longitude;
    if (assetLat === undefined || assetLat === null || assetLon === undefined || assetLon === null) {
      return { workflow: { continue: false } };
    }

    const distanceKm = haversineDistanceKm(assetLat, assetLon, targetLat, targetLon);
    return { workflow: { continue: distanceKm <= (config.coordinate?.radius ?? 0) } };
  },

  assetExifFilter: ({ config, data }) => {
    const rawValue = data.asset.exifInfo?.[config.property];
    if (rawValue === null || rawValue === undefined) {
      return { workflow: { continue: false } };
    }
    return evaluateTextMatch(String(rawValue), config);
  },

  assetDateFilter: ({ config, data }) => {
    const assetDate = new Date(data.asset.localDateTime);
    const startDate = new Date(config.startDate.year, config.startDate.month - 1, config.startDate.day);
    const endDate = new Date(config.endDate.year, config.endDate.month - 1, config.endDate.day + 1);

    if (config.recurring) {
      const year = assetDate.getFullYear();
      startDate.setFullYear(year);
      endDate.setFullYear(year);

      if (endDate < startDate) {
        if (assetDate > endDate) {
          endDate.setFullYear(endDate.getFullYear() + 1);
        } else {
          startDate.setFullYear(startDate.getFullYear() - 1);
        }
      }
    }

    return { workflow: { continue: assetDate >= startDate && assetDate < endDate } };
  },

  assetLock: ({ config, data }) => {
    const current = data.asset.visibility;
    if (!config.inverse && current !== AssetVisibility.Locked) {
      return { changes: { asset: { visibility: AssetVisibility.Locked } } };
    }
    if (config.inverse && current === AssetVisibility.Locked) {
      return { changes: { asset: { visibility: AssetVisibility.Timeline } } };
    }
    return {};
  },

  assetMissingTimeZoneFilter: ({ config, data }) => {
    const hasZone = Boolean(data.asset?.exifInfo?.timeZone);
    const requireZone = Boolean(config.inverse);
    return { workflow: { continue: hasZone === requireZone } };
  },

  assetTagFilter: ({ config, data }) => {
    const existingTagIds = new Set(data.asset.tags.map((tag) => tag.id));
    let matched = true;

    switch (config.matching) {
      case 'any': {
        matched = config.tags.some((id) => existingTagIds.has(id));
        break;
      }
      case 'all': {
        matched = config.tags.every((id) => existingTagIds.has(id));
        break;
      }
      case 'none': {
        matched = !config.tags.some((id) => existingTagIds.has(id));
        break;
      }
    }

    return { workflow: { continue: matched } };
  },

  assetTypeFilter: ({ config, data }) => ({
    workflow: { continue: config.allowedTypes.includes(data.asset.type) },
  }),

  assetVisibility: ({ config }) => ({
    changes: { asset: { visibility: config.visibility as AssetVisibility } },
  }),

  assetRemoveFromAlbums: ({ config, data, functions }) => {
    for (const albumId of config.albumIds) {
      functions.removeAssetsFromAlbum(albumId, [data.asset.id]);
    }
    return {};
  },

  assetRemoveTags: ({ config, data, functions }) => {
    const assignedTagIds = new Set(data.asset.tags.map((tag) => tag.id));
    for (const tagId of config.tags) {
      if (assignedTagIds.has(tagId)) {
        functions.removeTagFromAssets(tagId, [data.asset.id]);
      }
    }
    return {};
  },

  assetSetRating: ({ config, data }) => {
    const clamped = Math.min(5, Math.max(0, Math.round(config.rating)));
    return data.asset.exifInfo?.rating === clamped
      ? {}
      : { changes: { asset: { exifInfo: { rating: clamped } } } };
  },

  assetSetDescription: ({ config, data }) => {
    const existing = data.asset.exifInfo?.description ?? '';
    const nextDescription =
      config.mode === 'append' && existing
        ? `${existing}${existing.endsWith('\n') ? '' : '\n'}${config.description}`
        : config.description;

    return nextDescription === existing
      ? {}
      : { changes: { asset: { exifInfo: { description: nextDescription } } } };
  },

  assetStack: ({ config, data, functions }) => {
    functions.stackSimilar({
      assetId: data.asset.id,
      match: config.match,
      seconds: config.seconds,
    });
    return {};
  },

  assetTrash: ({ data, functions }) => {
    if (!data.asset.deletedAt) {
      functions.trashAssets([data.asset.id]);
    }
    return {};
  },

  assetShare: ({ config, data, functions }) => {
    if (config.userIds.length > 0) {
      functions.shareAssets([data.asset.id], config.userIds);
    }
    return {};
  },

  assetAddToSpaces: ({ config, data, functions }) => {
    if (config.spaceIds.length > 0) {
      functions.addAssetsToAlbums({ albumIds: config.spaceIds, assetIds: [data.asset.id] });
    }
    return {};
  },

  notifyMe: ({ config, functions, workflow }) => {
    functions.notifyOwner({
      workflowId: workflow.id,
      title: config.title,
      message: config.message,
    });
    return {};
  },

  emailMe: ({ config, functions, workflow }) => {
    functions.emailOwner({
      workflowId: workflow.id,
      title: config.subject,
      message: config.message,
    });
    return {};
  },

  assetSetLocation: ({ config, data, functions }) => {
    const { asset } = data;
    if (config.place === 'none') {
      if (asset.exifInfo?.latitude != null || asset.exifInfo?.longitude != null) {
        functions.setAssetLocation([asset.id], null);
      }
      return {};
    }
    const [placeId] = config.placeIds ?? [];
    if (placeId) {
      functions.setAssetLocation([asset.id], placeId);
    }
    return {};
  },

  assetShiftTime: ({ config, data, functions }) => {
    const offsetMinutes = Math.round((config.hours ?? 0) * 60 + (config.minutes ?? 0));
    const originTimestamp = data.asset.exifInfo?.dateTimeOriginal ?? data.asset.fileCreatedAt;
    if (offsetMinutes !== 0 && originTimestamp) {
      functions.shiftAssetTime([{ id: data.asset.id, from: String(originTimestamp) }], offsetMinutes);
    }
    return {};
  },

  assetApplyPreset: ({ config, data, functions }) => {
    const [presetId] = config.presetIds ?? [];
    if (presetId && data.asset.type === 'IMAGE') {
      functions.applyPreset(data.asset.id, presetId);
    }
    return {};
  },

  assetAddToBoards: ({ config, data, functions }) => {
    if (config.boardIds.length > 0) {
      functions.addAssetsToAlbums({ albumIds: config.boardIds, assetIds: [data.asset.id] });
    }
    return {};
  },

  backUpToCloud: ({ functions }) => {
    functions.backUpToCloud();
    return {};
  },

  webhook: ({ config, data, functions, type, trigger }) => {
    const headers: Record<string, string> = {};
    if (config.headerName && config.headerValue) {
      headers[config.headerName] = config.headerValue;
    }
    headers['Content-Type'] = 'application/json';

    functions.httpRequest(config.url, {
      method: config.method ?? 'POST',
      body: JSON.stringify({ type, trigger, data }),
      headers,
      ...(config.secret ? { signingSecret: config.secret } : {}),
    });
    return {};
  },
});

const {
  assetAddTags,
  assetAddToAlbums,
  assetArchive,
  assetFavorite,
  assetFileFilter,
  assetLocationFilter,
  assetExifFilter,
  assetDateFilter,
  assetLock,
  assetMissingTimeZoneFilter,
  assetTagFilter,
  assetTypeFilter,
  assetVisibility,
  webhook,
  assetRemoveFromAlbums,
  assetRemoveTags,
  assetSetRating,
  assetSetDescription,
  assetStack,
  assetTrash,
  assetShare,
  assetAddToSpaces,
  notifyMe,
  emailMe,
  assetSetLocation,
  assetShiftTime,
  assetApplyPreset,
  assetAddToBoards,
  backUpToCloud,
  ...unexportedMethods
} = methods;

export {
  assetAddTags,
  assetAddToAlbums,
  assetArchive,
  assetFavorite,
  assetFileFilter,
  assetLocationFilter,
  assetExifFilter,
  assetDateFilter,
  assetLock,
  assetMissingTimeZoneFilter,
  assetTagFilter,
  assetTypeFilter,
  assetVisibility,
  webhook,
  assetRemoveFromAlbums,
  assetRemoveTags,
  assetSetRating,
  assetSetDescription,
  assetStack,
  assetTrash,
  assetShare,
  assetAddToSpaces,
  notifyMe,
  emailMe,
  assetSetLocation,
  assetShiftTime,
  assetApplyPreset,
  assetAddToBoards,
  backUpToCloud,
};

'All methods must be destructured and exported' satisfies string & typeof unexportedMethods;
