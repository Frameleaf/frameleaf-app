/**
 * iMovie for iPhone and iPad project packages (`.iMovieMobile`) to the neutral model (FL-1554).
 *
 * A `.iMovieMobile` file is a ZIP archive carrying `Project.plist` (binary `bplist00` or XML
 * `<plist>`, plain dictionary or `NSKeyedArchiver`) alongside its media under `Media/` (or the
 * package root). Carried entries are returned in `carried` so the import job matches them by exact
 * bytes (Tier 1) and adds anything not already in the library via `AssetMediaService.uploadAsset`.
 */
import type {
  Clip,
  ClipFrameleaf,
  InterchangeProject,
  Marker,
  MediaReference,
  Timeline,
  Track,
} from 'src/utils/studio-interchange/model.js';
import type { InterchangeReadResult } from 'src/utils/studio-interchange/readers/index.js';
import {
  StudioBundleArchiveError,
  ZipByteSource,
  ZipEntry,
  readZipDirectory,
  readZipEntry,
} from 'src/utils/studio-bundle.js';
import {
  InterchangeNotice,
  InterchangeReadError,
  Placed,
  PlacedTransition,
  fileNameOf,
  kindFromName,
  placeTracks,
  timeRange,
  versionNotice,
} from 'src/utils/studio-interchange/readers/common.js';
import { exactRate } from 'src/utils/studio-interchange/readers/otio.js';
import { PlistValue, isPlistDict, readPlist, unarchiveKeyedPlist } from 'src/utils/studio-interchange/readers/plist.js';
import { INTERCHANGE_ZIP_LIMITS, MAX_DOCUMENT_BYTES } from 'src/utils/studio-interchange/readers/zip-limits.js';

const TESTED_VERSIONS = ['1', '2', '3', '4', '10'];
const MAX_ITEMS_PER_TRACK = 100_000;

type Dict = Record<string, PlistValue>;

const str = (dict: Dict, ...keys: string[]): string | undefined => {
  for (const key of keys) {
    const value = dict[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
};

const num = (dict: Dict, ...keys: string[]): number | undefined => {
  for (const key of keys) {
    const value = dict[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === 'string' && value.trim().length > 0) {
      const parsed = Number(value.trim());
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return undefined;
};

const bool = (dict: Dict, ...keys: string[]): boolean | undefined => {
  for (const key of keys) {
    const value = dict[key];
    if (typeof value === 'boolean') {
      return value;
    }
  }
  return undefined;
};

const arr = (dict: Dict, ...keys: string[]): PlistValue[] | undefined => {
  for (const key of keys) {
    const value = dict[key];
    if (Array.isArray(value)) {
      return value;
    }
  }
  return undefined;
};

const subDict = (dict: Dict, ...keys: string[]): Dict | undefined => {
  for (const key of keys) {
    const value = dict[key];
    if (isPlistDict(value)) {
      return value;
    }
  }
  return undefined;
};

const classifyZipError = (error: unknown, fallback: string): InterchangeReadError => {
  if (error instanceof InterchangeReadError) {
    return error;
  }
  if (error instanceof StudioBundleArchiveError) {
    const detail = `${error.code} ${error.message}`.toLowerCase();
    if (
      detail.includes('large') ||
      detail.includes('size') ||
      detail.includes('uncompressed') ||
      detail.includes('limit') ||
      detail.includes('ratio') ||
      detail.includes('inflate')
    ) {
      return new InterchangeReadError('too-large', 'This iMovie project archive is too large to read');
    }
    if (detail.includes('entries') || detail.includes('many')) {
      return new InterchangeReadError('too-complex', 'This iMovie project archive has too many entries to read');
    }
  }
  return new InterchangeReadError('malformed', fallback);
};

const parseCanvas = (dict: Dict): { width: number; height: number } => {
  let width = num(dict, 'width', 'videoWidth', 'canvasWidth');
  let height = num(dict, 'height', 'videoHeight', 'canvasHeight');
  const sizeDict = subDict(dict, 'resolution', 'videoSize', 'canvasSize', 'dimensions');
  if (sizeDict) {
    width ??= num(sizeDict, 'width', 'w');
    height ??= num(sizeDict, 'height', 'h');
  }
  const sizeText = str(dict, 'resolution', 'videoSize', 'dimensions');
  if ((!width || !height) && sizeText) {
    const match = sizeText.match(/(\d+)\s*[x,×]\s*(\d+)/i);
    if (match) {
      width ??= Number(match[1]);
      height ??= Number(match[2]);
    }
  }
  return {
    width: width && width > 0 && width < 100_000 ? Math.round(width) : 1920,
    height: height && height > 0 && height < 100_000 ? Math.round(height) : 1080,
  };
};

const secondsFrom = (value: number | undefined, scale: number | undefined): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  return scale && scale > 0 ? value / scale : value;
};

const parseTimeRangeFields = (item: Dict, defaultScale?: number): { start: number; duration: number } => {
  const scale = num(item, 'timeScale', 'timescale') ?? defaultScale;
  const range = subDict(item, 'timeRange', 'sourceRange', 'TimeRange');
  if (range) {
    const rangeScale = num(range, 'timeScale', 'timescale') ?? scale;
    const start = secondsFrom(num(range, 'start', 'startTime', 'in', 'inTime') ?? 0, rangeScale) ?? 0;
    const duration = secondsFrom(num(range, 'duration', 'length'), rangeScale);
    if (duration !== undefined) {
      return { start: Math.max(0, start), duration };
    }
  }
  const start = secondsFrom(num(item, 'inTime', 'startTime', 'trimStart', 'sourceStart', 'in') ?? 0, scale) ?? 0;
  const explicitDuration = secondsFrom(num(item, 'duration', 'length', 'trimDuration', 'Duration'), scale);
  if (explicitDuration !== undefined) {
    return { start: Math.max(0, start), duration: explicitDuration };
  }
  const outTime = secondsFrom(num(item, 'outTime', 'endTime', 'trimEnd', 'out'), scale);
  if (outTime !== undefined && outTime > start) {
    return { start: Math.max(0, start), duration: outTime - start };
  }
  return { start: Math.max(0, start), duration: 0 };
};

const parseTitle = (value: PlistValue | undefined): ClipFrameleaf['title'] | undefined => {
  if (typeof value === 'string' && value.trim().length > 0) {
    return { text: value.trim() };
  }
  if (!isPlistDict(value)) {
    return undefined;
  }
  const text = str(value, 'text', 'title', 'titleText', 'string', 'value');
  if (!text) {
    return undefined;
  }
  const font = str(value, 'font', 'fontName', 'fontFamily');
  const size = num(value, 'size', 'fontSize');
  const color = str(value, 'color', 'textColor');
  const alignRaw = str(value, 'align', 'alignment')?.toLowerCase();
  const align =
    alignRaw && ['left', 'center', 'right'].includes(alignRaw) ? (alignRaw as 'left' | 'center' | 'right') : undefined;
  return {
    text,
    ...(font && { font }),
    ...(size && size > 0 && { size }),
    ...(color && { color }),
    ...(align && { align }),
  };
};

const parseMarkers = (raw: PlistValue[] | undefined, fps: number): Marker[] | undefined => {
  if (!raw?.length) {
    return undefined;
  }
  const out: Marker[] = [];
  for (const entry of raw) {
    if (!isPlistDict(entry)) {
      continue;
    }
    const at = num(entry, 'time', 'start', 'startTime', 'offset') ?? 0;
    const duration = Math.max(0, num(entry, 'duration', 'length') ?? 0);
    const name = str(entry, 'name', 'title', 'label') ?? 'Marker';
    const note = str(entry, 'note', 'comment', 'text');
    const color = str(entry, 'color', 'colour');
    out.push({
      name,
      markedRange: timeRange(Math.max(0, at), duration, fps),
      ...(color && { color }),
      ...(note && { note }),
    });
  }
  return out.length > 0 ? out : undefined;
};

type CarriedLookup = {
  resolve: (rawPath: string) => string;
};

const buildCarriedLookup = (carried: Map<string, ZipEntry>): CarriedLookup => {
  const byLowerPath = new Map<string, string>();
  const byLowerBase = new Map<string, string[]>();
  for (const key of carried.keys()) {
    byLowerPath.set(key.toLowerCase(), key);
    const base = fileNameOf(key).toLowerCase();
    const list = byLowerBase.get(base) ?? [];
    list.push(key);
    byLowerBase.set(base, list);
  }

  return {
    resolve: (rawPath: string) => {
      let decoded = rawPath;
      try {
        decoded = decodeURIComponent(rawPath);
      } catch {
        // Keep raw path when a literal % is present.
      }
      const cleaned = decoded.replace(/^file:\/\//i, '').replace(/^\.?\//, '');
      const direct = byLowerPath.get(cleaned.toLowerCase());
      if (direct) {
        return direct;
      }
      const mediaPrefixed = byLowerPath.get(`media/${cleaned.toLowerCase()}`);
      if (mediaPrefixed) {
        return mediaPrefixed;
      }
      const base = fileNameOf(cleaned).toLowerCase();
      const byName = byLowerBase.get(base);
      if (byName && byName.length === 1) {
        return byName[0];
      }
      return cleaned || rawPath;
    },
  };
};

const buildFrameleaf = (item: Dict): ClipFrameleaf | undefined => {
  const frameleaf: ClipFrameleaf = {};
  const volume = num(item, 'volume', 'audioVolume', 'AudioVolume');
  const muted = bool(item, 'muted', 'isMuted', 'audioMuted');
  if (muted) {
    frameleaf.muted = true;
  } else if (volume !== undefined) {
    if (volume <= 0) {
      frameleaf.muted = true;
    } else if (Math.abs(volume - 1) > 1e-4) {
      frameleaf.volumeDb = Math.round(20 * Math.log10(volume) * 100) / 100;
    }
  }
  const fadeIn = num(item, 'fadeIn', 'fadeInDuration', 'audioFadeIn');
  if (fadeIn !== undefined && fadeIn > 0) {
    frameleaf.fadeInSeconds = fadeIn;
  }
  const fadeOut = num(item, 'fadeOut', 'fadeOutDuration', 'audioFadeOut');
  if (fadeOut !== undefined && fadeOut > 0) {
    frameleaf.fadeOutSeconds = fadeOut;
  }

  let speed = num(item, 'speed', 'rate', 'playbackRate', 'Speed');
  const reversed = bool(item, 'reversed', 'isReversed');
  if (reversed) {
    speed = -Math.abs(speed ?? 1);
  }
  if (speed !== undefined && speed !== 0 && Math.abs(speed - 1) > 1e-4) {
    frameleaf.speed = speed;
  }
  const speedRanges = arr(item, 'speedRanges', 'speedPoints');
  if (bool(item, 'speedRamp', 'hasSpeedRamp') || (speedRanges && speedRanges.length > 1)) {
    frameleaf.speedRamp = true;
  }

  const transformDict = subDict(item, 'transform', 'Transform', 'crop', 'Crops');
  if (transformDict) {
    const scale = num(transformDict, 'scale', 'zoom');
    const x = num(transformDict, 'x', 'tx', 'offsetX');
    const y = num(transformDict, 'y', 'ty', 'offsetY');
    const rotation = num(transformDict, 'rotation', 'angle');
    const opacity = num(transformDict, 'opacity', 'alpha');
    if (scale !== undefined || x !== undefined || y !== undefined || rotation !== undefined || opacity !== undefined) {
      frameleaf.transform = {
        ...(scale !== undefined && { scale }),
        ...(x !== undefined && { x }),
        ...(y !== undefined && { y }),
        ...(rotation !== undefined && { rotation }),
        ...(opacity !== undefined && { opacity }),
      };
    }
  }

  const effects: { name: string; fromPlugin?: boolean }[] = [];
  const filterName = str(item, 'filter', 'filterName', 'videoFilter');
  if (filterName && filterName.toLowerCase() !== 'none') {
    effects.push({ name: filterName });
  }
  const rawEffects = arr(item, 'effects', 'filters');
  if (rawEffects) {
    for (const effect of rawEffects) {
      if (typeof effect === 'string' && effect.trim()) {
        effects.push({ name: effect.trim() });
      } else if (isPlistDict(effect)) {
        const effectName = str(effect, 'name', 'filterName', 'type');
        if (effectName) {
          effects.push({ name: effectName });
        }
      }
    }
  }
  if (effects.length > 0) {
    frameleaf.effects = effects;
  }

  return Object.keys(frameleaf).length > 0 ? frameleaf : undefined;
};

type ParseCounters = { disabled: number; unknown: number };

const parseTrackItems = (
  items: readonly PlistValue[],
  kind: Track['kind'],
  fps: number,
  lookup: CarriedLookup,
  titleOverlays: Placed[],
  counters: ParseCounters,
): { placed: Placed[]; transitions: PlacedTransition[] } => {
  if (items.length > MAX_ITEMS_PER_TRACK) {
    throw new InterchangeReadError('too-complex', 'This iMovie project has too many items to read');
  }
  const placed: Placed[] = [];
  const transitions: PlacedTransition[] = [];
  let cursor = 0;

  for (const rawItem of items) {
    if (!isPlistDict(rawItem)) {
      counters.unknown++;
      continue;
    }
    if (bool(rawItem, 'disabled', 'isDisabled') === true || bool(rawItem, 'enabled') === false) {
      counters.disabled++;
      continue;
    }
    const itemType = str(rawItem, 'type', 'kind', 'itemType', 'class')?.toLowerCase();
    const transitionType = str(rawItem, 'transitionType', 'TransitionType', 'transitionStyle', 'TransitionStyle');

    if (
      itemType === 'transition' ||
      (transitionType && !str(rawItem, 'mediaPath', 'sourcePath', 'path', 'fileName', 'assetPath', 'mediaURL', 'URL'))
    ) {
      const duration = num(rawItem, 'duration', 'transitionDuration', 'TransitionDuration', 'length') ?? 1;
      if (duration > 0) {
        const edit = num(rawItem, 'timelineStart', 'offset', 'at') ?? cursor;
        transitions.push({
          name: transitionType ?? str(rawItem, 'name', 'title') ?? 'Cross Dissolve',
          start: Math.max(0, edit - duration / 2),
          duration,
          edit,
        });
      }
      continue;
    }

    const { start: sourceStart, duration } = parseTimeRangeFields(rawItem);
    if (itemType === 'gap') {
      if (duration > 0) {
        cursor += duration;
      }
      continue;
    }

    if (!(duration > 0)) {
      counters.unknown++;
      continue;
    }

    const explicitStart = num(rawItem, 'timelineStart', 'offset', 'position', 'timelineOffset');
    const timelineStart = explicitStart !== undefined ? Math.max(0, explicitStart) : cursor;

    if (itemType === 'title') {
      const title = parseTitle(rawItem.title ?? rawItem) ?? { text: str(rawItem, 'name') ?? 'Title' };
      const name = str(rawItem, 'name') ?? title.text;
      const clip: Clip = {
        type: 'clip',
        name,
        sourceRange: timeRange(0, duration, fps),
        mediaReference: { kind: 'generator', generator: 'title', name },
        frameleaf: { title },
      };
      placed.push({ start: timelineStart, duration, item: clip });
      if (explicitStart === undefined) {
        cursor = timelineStart + duration;
      }
      continue;
    }

    const rawPath = str(
      rawItem,
      'mediaPath',
      'sourcePath',
      'SourcePath',
      'path',
      'assetPath',
      'fileName',
      'mediaURL',
      'URL',
    );
    const clipName = str(rawItem, 'name', 'displayName') ?? (rawPath ? fileNameOf(rawPath) : 'Clip');
    const resolvedKey = rawPath ? lookup.resolve(rawPath) : undefined;
    const mediaKind =
      itemType === 'photo' || itemType === 'image'
        ? 'image'
        : itemType === 'audio' || kind === 'audio'
          ? 'audio'
          : resolvedKey
            ? kindFromName(resolvedKey)
            : undefined;
    const mediaWidth = num(rawItem, 'width', 'mediaWidth');
    const mediaHeight = num(rawItem, 'height', 'mediaHeight');
    const availableDuration = num(rawItem, 'mediaDuration', 'availableDuration', 'sourceDuration');

    const mediaReference: MediaReference = resolvedKey
      ? {
          kind: 'external',
          key: resolvedKey,
          name: fileNameOf(resolvedKey),
          ...(availableDuration && availableDuration > 0 && { availableRange: timeRange(0, availableDuration, fps) }),
          ...((mediaKind || mediaWidth || mediaHeight) && {
            facts: {
              ...(mediaKind && { kind: mediaKind }),
              ...(mediaWidth && mediaWidth > 0 && { width: Math.round(mediaWidth) }),
              ...(mediaHeight && mediaHeight > 0 && { height: Math.round(mediaHeight) }),
            },
          }),
        }
      : { kind: 'missing', name: clipName };

    const frameleaf = buildFrameleaf(rawItem);
    const markers = parseMarkers(arr(rawItem, 'markers'), fps);
    const clip: Clip = {
      type: 'clip',
      name: clipName,
      sourceRange: timeRange(sourceStart, duration, fps),
      mediaReference,
      ...(markers && { markers }),
      ...(frameleaf && { frameleaf }),
    };

    placed.push({ start: timelineStart, duration, item: clip });

    const attachedTitle = parseTitle(rawItem.title ?? rawItem.titleText ?? rawItem.text);
    if (attachedTitle && kind === 'video') {
      titleOverlays.push({
        start: timelineStart,
        duration,
        item: {
          type: 'clip',
          name: attachedTitle.text,
          sourceRange: timeRange(0, duration, fps),
          mediaReference: { kind: 'generator', generator: 'title', name: attachedTitle.text },
          frameleaf: { title: attachedTitle },
        },
      });
    }

    const outTransition = rawItem.transition ?? rawItem.outTransition;
    if (typeof outTransition === 'string' && outTransition.trim()) {
      const transitionDuration = num(rawItem, 'transitionDuration', 'TransitionDuration') ?? 1;
      const edit = timelineStart + duration;
      transitions.push({
        name: outTransition.trim(),
        start: Math.max(0, edit - transitionDuration / 2),
        duration: transitionDuration,
        edit,
      });
    } else if (isPlistDict(outTransition)) {
      const transitionDuration = num(outTransition, 'duration', 'TransitionDuration', 'length') ?? 1;
      const name = str(outTransition, 'type', 'transitionType', 'TransitionType', 'name') ?? 'Cross Dissolve';
      if (transitionDuration > 0) {
        const edit = timelineStart + duration;
        transitions.push({
          name,
          start: Math.max(0, edit - transitionDuration / 2),
          duration: transitionDuration,
          edit,
        });
      }
    }

    if (explicitStart === undefined) {
      cursor = timelineStart + duration;
    }
  }

  return { placed, transitions };
};

/** Reads an iMovie for iPhone/iPad `.iMovieMobile` archive and returns its timeline and carried media. */
export const readImovieMobile = async (source: ZipByteSource): Promise<InterchangeReadResult> => {
  let directory;
  try {
    directory = await readZipDirectory(source, INTERCHANGE_ZIP_LIMITS);
  } catch (error) {
    throw classifyZipError(error, 'This iMovie mobile project could not be opened; upload it as a ZIP archive');
  }

  const entries = directory.entries.filter((entry) =>
    entry.name.split('/').every((part) => !part.startsWith('__MACOSX')),
  );

  const projectEntry = entries
    .filter((entry) => /(^|\/)(?:Project|projectData)\.plist$/i.test(entry.name))
    .toSorted((a, b) => a.name.split('/').length - b.name.split('/').length)[0];

  if (!projectEntry) {
    throw new InterchangeReadError('empty', 'There is no iMovie project inside this archive');
  }
  if (projectEntry.uncompressedSize > MAX_DOCUMENT_BYTES) {
    throw new InterchangeReadError('too-large', 'The iMovie project file inside this archive is too large to read');
  }

  let plistBytes: Buffer;
  try {
    plistBytes = await readZipEntry(source, projectEntry, MAX_DOCUMENT_BYTES);
  } catch (error) {
    throw classifyZipError(error, 'The iMovie project file inside this archive could not be read');
  }

  const rawPlist = readPlist(plistBytes, { maxBytes: MAX_DOCUMENT_BYTES });
  const unarchived = unarchiveKeyedPlist(rawPlist);
  if (!isPlistDict(unarchived)) {
    throw new InterchangeReadError('malformed', 'The iMovie project plist does not contain a project dictionary');
  }

  const root = projectEntry.name.includes('/')
    ? projectEntry.name.slice(0, projectEntry.name.lastIndexOf('/') + 1)
    : '';

  const infoEntry = entries.find((entry) => entry.name.toLowerCase() === `${root.toLowerCase()}info.plist`);
  let infoDict: Dict | undefined;
  if (infoEntry && infoEntry.uncompressedSize <= MAX_DOCUMENT_BYTES) {
    try {
      const infoRaw = unarchiveKeyedPlist(readPlist(await readZipEntry(source, infoEntry, MAX_DOCUMENT_BYTES)));
      if (isPlistDict(infoRaw)) {
        infoDict = infoRaw;
      }
    } catch {
      // Info.plist is optional metadata; ignore if unreadable.
    }
  }

  const carried = new Map<string, ZipEntry>();
  for (const entry of entries) {
    if (entry !== projectEntry && entry !== infoEntry && !entry.name.endsWith('/') && entry.name.startsWith(root)) {
      carried.set(entry.name.slice(root.length), entry);
    }
  }
  const lookup = buildCarriedLookup(carried);

  const body = subDict(unarchived, 'project', 'timeline') ?? unarchived;
  const rootFolderName = root
    .replace(/\/$/, '')
    .split('/')
    .at(-1)
    ?.replace(/\.imoviemobile$/i, '');

  const projectName =
    str(body, 'name', 'projectName', 'title', 'CPXProjectName') ??
    str(unarchived, 'name', 'projectName', 'title', 'CPXProjectName') ??
    (infoDict ? str(infoDict, 'CFBundleDisplayName', 'CFBundleName', 'projectName') : undefined) ??
    rootFolderName ??
    'iMovie Project';

  const versionValue =
    str(unarchived, 'version', 'projectVersion', 'formatVersion', 'CPXProjectType', 'appVersion') ??
    str(body, 'version', 'projectVersion', 'formatVersion') ??
    (num(unarchived, 'version', 'projectVersion', 'formatVersion') !== undefined
      ? String(num(unarchived, 'version', 'projectVersion', 'formatVersion'))
      : undefined);

  const rawFps =
    num(body, 'frameRate', 'fps', 'videoFrameRate') ?? num(unarchived, 'frameRate', 'fps', 'videoFrameRate') ?? 30;
  const fps = rawFps > 0 && rawFps <= 240 ? rawFps : 30;
  const rate = exactRate(fps);
  const canvas = parseCanvas(body);

  const counters: ParseCounters = { disabled: 0, unknown: 0 };
  const titleOverlays: Placed[] = [];
  const tracks: Track[] = [];

  const primaryItems =
    arr(body, 'clips', 'videoClips', 'editList', 'CPXClipsArray', 'timelineElements', 'items') ??
    arr(unarchived, 'clips', 'videoClips', 'editList', 'CPXClipsArray', 'timelineElements', 'items');

  if (primaryItems && primaryItems.length > 0) {
    const { placed, transitions } = parseTrackItems(primaryItems, 'video', fps, lookup, titleOverlays, counters);
    if (placed.length > 0) {
      tracks.push(...placeTracks('video', 'V1', placed, transitions, fps));
    }
  }

  const extraVideoTracks = arr(body, 'videoTracks', 'overlayClips', 'cutaways');
  if (extraVideoTracks) {
    if (extraVideoTracks.every((item) => isPlistDict(item) && Array.isArray(item.clips ?? item.items))) {
      for (const [index, rawTrack] of extraVideoTracks.entries()) {
        const trackDict = rawTrack as Dict;
        const trackItems = arr(trackDict, 'clips', 'items') ?? [];
        const trackName = str(trackDict, 'name') ?? `V${tracks.filter((t) => t.kind === 'video').length + index + 1}`;
        const { placed, transitions } = parseTrackItems(trackItems, 'video', fps, lookup, titleOverlays, counters);
        if (placed.length > 0) {
          tracks.push(...placeTracks('video', trackName, placed, transitions, fps));
        }
      }
    } else {
      const { placed, transitions } = parseTrackItems(extraVideoTracks, 'video', fps, lookup, titleOverlays, counters);
      if (placed.length > 0) {
        tracks.push(...placeTracks('video', 'V2', placed, transitions, fps));
      }
    }
  }

  const standaloneTitles = arr(body, 'titles') ?? arr(unarchived, 'titles');
  if (standaloneTitles && standaloneTitles.length > 0) {
    const { placed } = parseTrackItems(standaloneTitles, 'video', fps, lookup, titleOverlays, counters);
    titleOverlays.push(...placed);
  }
  if (titleOverlays.length > 0) {
    tracks.push(...placeTracks('video', 'Titles', titleOverlays, [], fps));
  }

  const audioList =
    arr(body, 'audioClips', 'musicClips', 'backgroundAudio', 'soundtrack') ??
    arr(unarchived, 'audioClips', 'musicClips', 'backgroundAudio', 'soundtrack');
  if (audioList && audioList.length > 0) {
    const { placed, transitions } = parseTrackItems(audioList, 'audio', fps, lookup, titleOverlays, counters);
    if (placed.length > 0) {
      tracks.push(...placeTracks('audio', 'Music', placed, transitions, fps));
    }
  }

  const audioTracks = arr(body, 'audioTracks') ?? arr(unarchived, 'audioTracks');
  if (audioTracks) {
    for (const [index, rawTrack] of audioTracks.entries()) {
      if (!isPlistDict(rawTrack)) {
        continue;
      }
      const trackItems = arr(rawTrack, 'clips', 'items') ?? [];
      const trackName = str(rawTrack, 'name') ?? `A${index + 1}`;
      const { placed, transitions } = parseTrackItems(trackItems, 'audio', fps, lookup, titleOverlays, counters);
      if (placed.length > 0) {
        tracks.push(...placeTracks('audio', trackName, placed, transitions, fps));
      }
    }
  }

  if (tracks.length === 0) {
    throw new InterchangeReadError('empty', 'This iMovie project has no clips in it');
  }

  const timelineMarkers = parseMarkers(arr(body, 'markers') ?? arr(unarchived, 'markers'), fps);
  const timeline: Timeline = {
    name: projectName,
    rate,
    canvas,
    tracks,
    ...(timelineMarkers && { markers: timelineMarkers }),
  };

  const notices: InterchangeNotice[] = [
    ...versionNotice('iMovie', versionValue, TESTED_VERSIONS),
    ...(counters.disabled > 0
      ? [
          {
            code: 'clips-disabled' as const,
            subject: String(counters.disabled),
            what: `${counters.disabled} disabled clip${counters.disabled === 1 ? '' : 's'}`,
            became: 'Left out of the timeline; Studio does not have switched-off clips yet',
          },
        ]
      : []),
    ...(counters.unknown > 0
      ? [
          {
            code: 'items-unknown' as const,
            subject: String(counters.unknown),
            what: `${counters.unknown} item${counters.unknown === 1 ? '' : 's'} Frameleaf did not recognise`,
            became: 'Skipped during import',
          },
        ]
      : []),
  ];

  const project: InterchangeProject = {
    source: 'imovie',
    ...(versionValue && { sourceVersion: versionValue }),
    timelines: [timeline],
    ...(notices.length > 0 && { notices }),
  };

  return {
    project,
    carried,
    document: { extension: 'plist', bytes: plistBytes },
  };
};
