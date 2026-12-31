/**
 * Final Cut Pro (`.fcpbundle`) and iMovie (`.imovielibrary`) library reader (FL-1553).
 *
 * Both applications belong to Apple's Flexo library family: a package folder containing a
 * library-level Core Data SQLite store (`CurrentVersion.flexolibrary`), optional `Settings.plist`,
 * and one or more event/project Core Data SQLite stores (`CurrentVersion.fcpevent`) whose `ZDATA`
 * blobs are `NSKeyedArchiver` binary plists.
 *
 * The browser sends only the metadata/database files the reader needs (packed into a ZIP archive),
 * never `Original Media/`, `Render Files/`, or `Transcoded Media/`. Each SQLite file is copied to
 * a temporary file and opened read-only through `node:sqlite`, then removed before returning.
 *
 * - iMovie title styles and video filters map to the nearest Studio title style or colour-wheels
 *   look and are reported.
 * - Animated maps and backgrounds become dropped generators and are reported.
 * - Motion titles bring over their words, font, size, colour and position, and report that the
 *   Motion animation cannot come over.
 * - Apple's bundled soundtracks and sound effects are never copied: they become named placeholders
 *   (pending FL-1929 / legal brief section 3).
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  Cdl,
  Clip,
  ClipFrameleaf,
  InterchangeProject,
  Marker,
  MediaReference,
  Stack,
  Timeline,
  Track,
} from 'src/utils/studio-interchange/model.js';
import { ZipByteSource, readZipDirectory, readZipEntry } from 'src/utils/studio-bundle.js';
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
import { fcpxmlSeconds } from 'src/utils/studio-interchange/readers/fcpxml.js';
import { isPlistUid, readAnyPlist, unarchiveKeyedArchive } from 'src/utils/studio-interchange/readers/keyed-archive.js';
import { exactRate } from 'src/utils/studio-interchange/readers/otio.js';
import { INTERCHANGE_ZIP_LIMITS, MAX_DOCUMENT_BYTES } from 'src/utils/studio-interchange/readers/zip-limits.js';

/** Flexo library / model versions tested with this reader (Final Cut Pro 10.4–11, iMovie 10.1–10.4). */
const TESTED_VERSIONS = ['1.8', '1.9', '1.10', '1.11', '1.12', '1.13', '10.1', '10.2', '10.3', '10.4', '11.0'];

const SQLITE_MAGIC = 'SQLite format 3\0';
const MAX_DATABASES = 256;
const MAX_NESTING = 32;
const MAX_NODES_READ = 200_000;

/** Folders inside a library that never hold project databases we need to read. */
const IGNORED_SEGMENTS = new Set([
  '__macosx',
  'original media',
  'render files',
  'transcoded media',
  'analysis files',
  'shared items',
  'backups',
  'peaks data',
  'thumbnail media',
  'final cut backups',
]);

type Rec = Record<string, unknown>;

const isRecord = (value: unknown): value is Rec =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !Buffer.isBuffer(value) && !isPlistUid(value);

const asRecord = (value: unknown): Rec | undefined => (isRecord(value) ? value : undefined);

const asString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;

const asNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const normaliseKey = (name: string) => name.toLowerCase().replaceAll(/[\s_-]+/g, '');

/**
 * Nearest Studio title look for iMovie's built-in title presets.
 * Presets with motion/reveal/scroll also record a note that the animation did not come over.
 */
type TitlePreset = {
  font: string;
  sizeRatio: number;
  color: string;
  align: 'left' | 'center' | 'right';
  yRatio?: number;
  animated?: boolean;
};

const IMOVIE_TITLE_STYLES: Readonly<Record<string, TitlePreset>> = {
  standard: { font: 'Inter', sizeRatio: 0.085, color: '#FFFFFF', align: 'center' },
  centered: { font: 'Inter', sizeRatio: 0.09, color: '#FFFFFF', align: 'center' },
  lowerthird: { font: 'Inter', sizeRatio: 0.055, color: '#FFFFFF', align: 'left', yRatio: 0.34 },
  standardlowerthird: { font: 'Inter', sizeRatio: 0.055, color: '#FFFFFF', align: 'left', yRatio: 0.34 },
  reveal: { font: 'Inter', sizeRatio: 0.08, color: '#FFFFFF', align: 'center', animated: true },
  focus: { font: 'Inter', sizeRatio: 0.085, color: '#FFFFFF', align: 'center', animated: true },
  popup: { font: 'Inter', sizeRatio: 0.08, color: '#FFFFFF', align: 'center', animated: true },
  pullfocus: { font: 'Inter', sizeRatio: 0.08, color: '#FFFFFF', align: 'center', animated: true },
  chromatic: { font: 'Inter', sizeRatio: 0.085, color: '#FFFFFF', align: 'center', animated: true },
  boogielights: { font: 'Inter', sizeRatio: 0.09, color: '#FDE047', align: 'center', animated: true },
  gravity: { font: 'Inter', sizeRatio: 0.085, color: '#FFFFFF', align: 'center', animated: true },
  echo: { font: 'Inter', sizeRatio: 0.085, color: '#E5E7EB', align: 'center', animated: true },
  formal: { font: 'Georgia', sizeRatio: 0.075, color: '#F8FAFC', align: 'center' },
  news: { font: 'Inter', sizeRatio: 0.055, color: '#FFFFFF', align: 'left', yRatio: 0.36, animated: true },
  softbar: { font: 'Inter', sizeRatio: 0.06, color: '#FFFFFF', align: 'left', yRatio: 0.34 },
  expand: { font: 'Inter', sizeRatio: 0.085, color: '#FFFFFF', align: 'center', animated: true },
  farfaraway: { font: 'Inter', sizeRatio: 0.07, color: '#FACC15', align: 'center', animated: true },
  scrollingcredits: { font: 'Inter', sizeRatio: 0.055, color: '#FFFFFF', align: 'center', animated: true },
};

/**
 * Nearest Studio CDL colour-wheels look for iMovie's built-in video filters.
 * Filters that rely on stylised shaders (Comic, X-Ray, Raster, etc.) have no colour-wheels match
 * and are reported as dropped effects instead.
 */
const IMOVIE_FILTER_LOOKS: Readonly<Record<string, Cdl>> = {
  blackandwhite: { slope: [1.05, 1.05, 1.05], offset: [-0.02, -0.02, -0.02], power: [1, 1, 1], saturation: 0 },
  'b&w': { slope: [1.05, 1.05, 1.05], offset: [-0.02, -0.02, -0.02], power: [1, 1, 1], saturation: 0 },
  bw: { slope: [1.05, 1.05, 1.05], offset: [-0.02, -0.02, -0.02], power: [1, 1, 1], saturation: 0 },
  silvertone: { slope: [1.12, 1.12, 1.15], offset: [-0.03, -0.03, -0.02], power: [0.95, 0.95, 0.95], saturation: 0.05 },
  sepia: { slope: [1.12, 1, 0.82], offset: [0.02, 0, -0.02], power: [1, 1, 1], saturation: 0.35 },
  warm: { slope: [1.08, 1.02, 0.9], offset: [0.01, 0, -0.01], power: [1, 1, 1], saturation: 1.08 },
  cool: { slope: [0.92, 1, 1.1], offset: [-0.01, 0, 0.02], power: [1, 1, 1], saturation: 1.02 },
  vintage: { slope: [1.08, 1.02, 0.86], offset: [0.03, 0.02, 0], power: [1.06, 1.04, 1], saturation: 0.72 },
  blockbuster: { slope: [1.08, 1, 0.94], offset: [-0.02, 0, 0.03], power: [0.94, 0.98, 1.04], saturation: 1.15 },
  duotone: { slope: [1.05, 0.95, 1.1], offset: [0, 0, 0.02], power: [1, 1, 1], saturation: 0.2 },
  western: { slope: [1.14, 1.01, 0.8], offset: [0.02, 0.01, -0.02], power: [1.04, 1.02, 1], saturation: 0.6 },
  scifi: { slope: [0.88, 1.04, 1.14], offset: [-0.02, 0.01, 0.03], power: [0.96, 1, 1.04], saturation: 0.9 },
  dream: { slope: [1.06, 1.05, 1.08], offset: [0.04, 0.04, 0.05], power: [0.92, 0.92, 0.92], saturation: 0.85 },
  agedfilm: { slope: [1.06, 0.98, 0.84], offset: [0.02, 0.01, -0.01], power: [1.08, 1.05, 1.02], saturation: 0.5 },
  vignette: { slope: [0.96, 0.96, 0.96], offset: [-0.02, -0.02, -0.02], power: [1.04, 1.04, 1.04], saturation: 0.95 },
  blue: { slope: [0.88, 0.98, 1.16], offset: [-0.01, 0, 0.03], power: [1, 1, 1], saturation: 0.85 },
  romantic: { slope: [1.08, 0.98, 1.02], offset: [0.02, 0.01, 0.02], power: [0.96, 0.96, 0.96], saturation: 0.9 },
  bleached: { slope: [1.12, 1.12, 1.12], offset: [0.02, 0.02, 0.02], power: [1.08, 1.08, 1.08], saturation: 0.45 },
};

/** Patterns that identify Apple's bundled soundtracks and sound effects (legal brief section 3). */
const BUNDLED_APPLE_AUDIO_PATTERN =
  /(?:\/Applications\/(?:iMovie|Final Cut Pro)\.app\/|iLife Sound Effects|Apple Loops|\/Sound Effects\/|\/Theme Music\/|\/iMovie Sound Effects\/|com\.apple\.iMovie\.sound|com\.apple\.FinalCut\.sound)/i;

/** Patterns that identify iMovie animated maps and backgrounds that cannot come over. */
const UNSUPPORTED_GENERATOR_PATTERN =
  /\b(?:map|globe|watercolor|organic|curtain|underwater|clouds|texture|background|blob|gradient|blobs|blobs|travel|world|educational|news\s*background)\b/i;

/** Seconds from a CMTime / Flexo time object (`{ value, timescale }`), FCP rational string, or number. */
export const flexoSeconds = (value: unknown): number => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    return fcpxmlSeconds(value);
  }
  if (isRecord(value)) {
    const num = asNumber(value['value']) ?? asNumber(value['timeValue']) ?? asNumber(value['num']);
    const den = asNumber(value['timescale']) ?? asNumber(value['timeScale']) ?? asNumber(value['den']);
    if (num !== undefined && den !== undefined && den > 0) {
      return num / den;
    }
    const secondsVal = asNumber(value['seconds']);
    if (secondsVal !== undefined) {
      return secondsVal;
    }
  }
  return 0;
};

/** Parse a colour from hex string, `"r g b a"` floats, or `NSColor`/`UIColor` archived dict. */
const parseColour = (value: unknown): string | undefined => {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^#[\da-f]{6}$/i.test(trimmed)) {
      return trimmed.toUpperCase();
    }
    const parts = trimmed.split(/\s+/).map(Number);
    if (parts.length >= 3 && parts.slice(0, 3).every((part) => Number.isFinite(part))) {
      return `#${parts
        .slice(0, 3)
        .map((part) =>
          Math.round(Math.max(0, Math.min(1, part)) * 255)
            .toString(16)
            .padStart(2, '0'),
        )
        .join('')
        .toUpperCase()}`;
    }
    return undefined;
  }
  if (isRecord(value)) {
    if (Buffer.isBuffer(value['NSRGB'])) {
      return parseColour(value['NSRGB'].toString('latin1').replaceAll('\0', ''));
    }
    const r = asNumber(value['NSRed']) ?? asNumber(value['r']) ?? asNumber(value['red']);
    const g = asNumber(value['NSGreen']) ?? asNumber(value['g']) ?? asNumber(value['green']);
    const b = asNumber(value['NSBlue']) ?? asNumber(value['b']) ?? asNumber(value['blue']);
    if (r !== undefined && g !== undefined && b !== undefined) {
      return parseColour(`${r} ${g} ${b}`);
    }
  }
  return undefined;
};

type AssetInfo = {
  id: string;
  key: string;
  name: string;
  durationSeconds?: number;
  startSeconds?: number;
  width?: number;
  height?: number;
  fps?: number;
  hasVideo?: boolean;
  hasAudio?: boolean;
  bundledAudio?: boolean;
};

type Bucket = { kind: Track['kind']; name: string; order: number; placed: Placed[]; transitions: PlacedTransition[] };

type BuildContext = {
  source: 'finalcut' | 'imovie';
  assets: Map<string, AssetInfo>;
  rate: number;
  canvasWidth: number;
  canvasHeight: number;
  buckets: Map<string, Bucket>;
  disabled: { count: number };
  unknownItems: { count: number };
  depth: number;
  nodesRead: { count: number };
};

const getBucket = (context: BuildContext, kind: Track['kind'], lane: number, role?: string) => {
  const key = kind === 'video' ? `v:${lane}` : `a:${role ?? lane}`;
  let found = context.buckets.get(key);
  if (!found) {
    const name =
      kind === 'video'
        ? `V${lane >= 0 ? lane + 1 : lane}`
        : role
          ? role[0].toUpperCase() + role.slice(1)
          : `A${Math.abs(lane) + 1}`;
    found = { kind, name, order: lane, placed: [], transitions: [] };
    context.buckets.set(key, found);
  }
  return found;
};

const isBundledAppleAudio = (path: string | undefined, item: Rec): boolean => {
  if (item['bundledAudio'] === true || item['isBundledAudio'] === true || item['appleBundled'] === true) {
    return true;
  }
  const role = asString(item['audioRole']) ?? asString(item['role']) ?? '';
  if (path && BUNDLED_APPLE_AUDIO_PATTERN.test(path)) {
    return true;
  }
  if (/bundled|theme\s*music|ilife\s*sound/i.test(role) && !path?.startsWith('file:///Users/')) {
    return true;
  }
  return false;
};

const assetFromRecord = (record: Rec): AssetInfo | undefined => {
  const id = asString(record['identifier']) ?? asString(record['uid']) ?? asString(record['id']);
  const url =
    asString(record['url']) ??
    asString(record['mediaURL']) ??
    asString(record['fileURL']) ??
    asString(record['src']) ??
    asString(record['path']);
  const name = asString(record['displayName']) ?? asString(record['name']) ?? (url ? fileNameOf(url) : undefined);
  if (!id && !url && !name) {
    return undefined;
  }
  const durationSeconds = flexoSeconds(record['duration'] ?? record['mediaDuration']);
  const startSeconds = flexoSeconds(record['start'] ?? record['mediaStart']);
  const width = asNumber(record['width']) ?? asNumber(record['frameWidth']);
  const height = asNumber(record['height']) ?? asNumber(record['frameHeight']);
  const fps = asNumber(record['fps']) ?? asNumber(record['frameRate']);
  const bundledAudio = isBundledAppleAudio(url, record);
  return {
    id: id ?? url ?? name!,
    key: url ?? name!,
    name: name ? fileNameOf(name) : fileNameOf(url!),
    ...(durationSeconds > 0 && { durationSeconds }),
    ...(startSeconds > 0 && { startSeconds }),
    ...(width && width > 0 && { width }),
    ...(height && height > 0 && { height }),
    ...(fps && fps > 0 && { fps }),
    ...(typeof record['hasVideo'] === 'boolean' && { hasVideo: record['hasVideo'] }),
    ...(typeof record['hasAudio'] === 'boolean' && { hasAudio: record['hasAudio'] }),
    ...(bundledAudio && { bundledAudio: true }),
  };
};

const mediaReferenceFor = (context: BuildContext, item: Rec, fallbackName: string): MediaReference => {
  const refId =
    asString(item['assetRef']) ??
    asString(item['mediaRef']) ??
    asString(item['mediaIdentifier']) ??
    (isRecord(item['asset']) ? asString(item['asset']['identifier']) : undefined);
  const inlineAsset = isRecord(item['asset']) ? assetFromRecord(item['asset']) : undefined;
  const asset = (refId ? context.assets.get(refId) : undefined) ?? inlineAsset;

  const directUrl = asString(item['url']) ?? asString(item['mediaURL']) ?? asString(item['src']);
  const effectiveUrl = asset?.key ?? directUrl;
  const label = asString(item['displayName']) ?? asString(item['name']) ?? asset?.name ?? fallbackName;

  if (asset?.bundledAudio || isBundledAppleAudio(effectiveUrl, item)) {
    const prefix = context.source === 'imovie' ? 'iMovie sound' : 'Final Cut Pro sound';
    const clean = label.replace(/^(?:iMovie|Final Cut Pro)\s+sound:\s*/i, '');
    return { kind: 'missing', name: `${prefix}: ${clean}` };
  }

  if (!effectiveUrl) {
    return { kind: 'missing', name: label };
  }

  const fileName = asset?.name ?? fileNameOf(effectiveUrl);
  const duration = asset?.durationSeconds ?? flexoSeconds(item['mediaDuration']);
  const start = asset?.startSeconds ?? 0;
  const kind =
    kindFromName(fileName) ??
    (asset?.hasVideo === false && asset?.hasAudio
      ? 'audio'
      : asset?.hasVideo
        ? duration > 0
          ? 'video'
          : 'image'
        : undefined);
  return {
    kind: 'external',
    key: effectiveUrl,
    name: fileName,
    ...(duration > 0 && { availableRange: timeRange(start, duration, asset?.fps ?? context.rate) }),
    facts: {
      ...(kind && { kind }),
      ...(asset?.width && { width: asset.width }),
      ...(asset?.height && { height: asset.height }),
      ...(asset?.hasAudio !== undefined && { hasAudio: asset.hasAudio }),
    },
  };
};

const markersOf = (item: Rec, rate: number): Marker[] => {
  const raw = asArray(item['markers'] ?? item['chapterMarkers']);
  const out: Marker[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) {
      continue;
    }
    const start = flexoSeconds(entry['start'] ?? entry['offset'] ?? entry['time']);
    const duration = flexoSeconds(entry['duration']);
    const name = asString(entry['name']) ?? asString(entry['value']) ?? 'Marker';
    const note = asString(entry['note']);
    const color = parseColour(entry['color']) ?? asString(entry['color']);
    out.push({
      name,
      markedRange: timeRange(start, duration, rate),
      ...(color && { color }),
      ...(note && { note }),
    });
  }
  return out;
};

const parseTransform = (
  item: Rec,
  canvasWidth: number,
  canvasHeight: number,
): ClipFrameleaf['transform'] | undefined => {
  const raw = isRecord(item['transform'])
    ? item['transform']
    : isRecord(item['adjustTransform'])
      ? item['adjustTransform']
      : undefined;
  const position = isRecord(item['position'])
    ? item['position']
    : raw && isRecord(raw['position'])
      ? raw['position']
      : undefined;
  const x =
    asNumber(raw?.['x']) ??
    asNumber(position?.['x']) ??
    (asNumber(raw?.['xPercent']) !== undefined ? (asNumber(raw?.['xPercent'])! / 100) * canvasWidth : undefined);
  const y =
    asNumber(raw?.['y']) ??
    asNumber(position?.['y']) ??
    (asNumber(raw?.['yPercent']) !== undefined ? (asNumber(raw?.['yPercent'])! / 100) * canvasHeight : undefined);
  const scale = asNumber(raw?.['scale']) ?? asNumber(item['scale']);
  const rotation = asNumber(raw?.['rotation']) ?? asNumber(item['rotation']);
  const opacity = asNumber(raw?.['opacity']) ?? asNumber(item['opacity']);
  if (x === undefined && y === undefined && scale === undefined && rotation === undefined && opacity === undefined) {
    return undefined;
  }
  return {
    ...(scale !== undefined && scale !== 1 && { scale }),
    ...(x !== undefined && x !== 0 && { x: Math.round(x * 100) / 100 }),
    ...(y !== undefined && y !== 0 && { y: Math.round(y * 100) / 100 }),
    ...(rotation !== undefined && rotation !== 0 && { rotation }),
    ...(opacity !== undefined && opacity < 1 && { opacity }),
  };
};

const parseSpeed = (item: Rec): { speed?: number; speedRamp?: boolean } => {
  const direct = asNumber(item['speed']) ?? asNumber(item['rate']);
  if (direct !== undefined && direct !== 1) {
    return { speed: direct };
  }
  const timeMap = isRecord(item['timeMap']) ? item['timeMap'] : undefined;
  if (!timeMap) {
    return {};
  }
  const points = asArray(timeMap['points'] ?? timeMap['timepts']).filter(isRecord);
  if (points.length < 2) {
    const rate = asNumber(timeMap['rate']);
    return rate !== undefined && rate !== 1 ? { speed: rate } : {};
  }
  const speeds: number[] = [];
  for (let index = 1; index < points.length; index++) {
    const prev = points[index - 1];
    const next = points[index];
    const dt = flexoSeconds(next['time']) - flexoSeconds(prev['time']);
    const dv = flexoSeconds(next['value']) - flexoSeconds(prev['value']);
    if (dt > 0) {
      speeds.push(dv / dt);
    }
  }
  if (speeds.length === 0) {
    return {};
  }
  const first = points[0];
  const last = points.at(-1)!;
  const totalTime = flexoSeconds(last['time']) - flexoSeconds(first['time']);
  const totalValue = flexoSeconds(last['value']) - flexoSeconds(first['value']);
  const avg = totalTime > 0 ? totalValue / totalTime : speeds[0];
  const ramp = speeds.some((s) => Math.abs(s - speeds[0]) > 0.02);
  return {
    ...(Math.abs(avg - 1) > 1e-4 && { speed: Math.round(avg * 1000) / 1000 }),
    ...(ramp && { speedRamp: true }),
  };
};

const parseAudio = (item: Rec): Pick<ClipFrameleaf, 'volumeDb' | 'fadeInSeconds' | 'fadeOutSeconds' | 'muted'> => {
  const audio = isRecord(item['audio']) ? item['audio'] : item;
  const volumeDb = asNumber(audio['volumeDb']) ?? asNumber(audio['gainDb']);
  const fadeIn = flexoSeconds(audio['fadeIn'] ?? audio['fadeInDuration']);
  const fadeOut = flexoSeconds(audio['fadeOut'] ?? audio['fadeOutDuration']);
  const muted = audio['muted'] === true || audio['audioMuted'] === true;
  return {
    ...(volumeDb !== undefined && volumeDb !== 0 && { volumeDb }),
    ...(fadeIn > 0 && { fadeInSeconds: fadeIn }),
    ...(fadeOut > 0 && { fadeOutSeconds: fadeOut }),
    ...(muted && { muted: true }),
  };
};

const parseEffectsAndGrade = (
  context: BuildContext,
  item: Rec,
): { effects: { name: string; fromPlugin?: boolean }[]; grade?: ClipFrameleaf['grade'] } => {
  const effects: { name: string; fromPlugin?: boolean }[] = [];
  let grade: ClipFrameleaf['grade'];

  const rawEffects = asArray(item['effects'] ?? item['filters'] ?? item['videoEffects']);
  for (const entry of rawEffects) {
    const name =
      typeof entry === 'string'
        ? entry
        : isRecord(entry)
          ? (asString(entry['name']) ?? asString(entry['effectName']) ?? asString(entry['filterName']))
          : undefined;
    if (!name) {
      continue;
    }
    const isPlugin = isRecord(entry) && (entry['fromPlugin'] === true || entry['isThirdParty'] === true);
    const filterKey = normaliseKey(name);
    const imovieLook = IMOVIE_FILTER_LOOKS[filterKey];
    if (imovieLook && !grade) {
      grade = { cdl: imovieLook };
      continue;
    }
    effects.push({ name, ...(isPlugin && { fromPlugin: true }) });
  }
  return { effects, ...(grade && { grade }) };
};

const buildTitleClip = (context: BuildContext, item: Rec, duration: number, markers: Marker[]): Clip => {
  const templateName =
    asString(item['titleStyle']) ??
    asString(item['templateName']) ??
    asString(item['effectName']) ??
    asString(item['name']) ??
    'Title';
  const text =
    asString(item['text']) ??
    asString(item['titleText']) ??
    (isRecord(item['attributedString']) ? asString(item['attributedString']['string']) : undefined) ??
    asString(item['displayName']) ??
    templateName;

  const isMotionTitle =
    item['isMotionTitle'] === true ||
    item['motionTemplate'] !== undefined ||
    /\.moti$/i.test(asString(item['effectPath']) ?? '') ||
    /motion/i.test(asString(item['$class']) ?? '');

  const preset = IMOVIE_TITLE_STYLES[normaliseKey(templateName)];
  const rawFont = isRecord(item['font'])
    ? asString(item['font']['NSName'] ?? item['font']['name'])
    : asString(item['font']);
  const rawSize = isRecord(item['font'])
    ? asNumber(item['font']['NSSize'] ?? item['font']['size'])
    : asNumber(item['fontSize'] ?? item['size']);
  const rawColor = parseColour(item['color'] ?? item['textColor']);
  const rawAlign = asString(item['align'] ?? item['alignment'])?.toLowerCase();
  const align =
    rawAlign && ['left', 'center', 'right'].includes(rawAlign)
      ? (rawAlign as 'left' | 'center' | 'right')
      : (preset?.align ?? 'center');

  const font = rawFont ?? preset?.font;
  const size = rawSize ?? (preset ? Math.round(context.canvasHeight * preset.sizeRatio) : undefined);
  const color = rawColor ?? preset?.color ?? '#FFFFFF';

  let transform = parseTransform(item, context.canvasWidth, context.canvasHeight);
  if (!transform && preset?.yRatio) {
    transform = { y: Math.round(context.canvasHeight * preset.yRatio) };
  }

  const effects: { name: string; fromPlugin?: boolean }[] = [];
  if (isMotionTitle) {
    effects.push({ name: `${templateName} (Motion title animation)` });
  } else if (preset?.animated) {
    effects.push({ name: `${templateName} (iMovie title animation)` });
  } else if (context.source === 'imovie' && !preset && templateName !== 'Title') {
    effects.push({ name: `${templateName} (iMovie title style)` });
  }

  const frameleaf: ClipFrameleaf = {
    title: {
      text,
      ...(font && { font }),
      ...(size && { size }),
      color,
      align,
    },
    ...(transform && { transform }),
    ...(effects.length > 0 && { effects }),
  };

  return {
    type: 'clip',
    name: asString(item['displayName']) ?? asString(item['name']) ?? text.slice(0, 64),
    sourceRange: timeRange(0, duration, context.rate),
    mediaReference: { kind: 'generator', generator: 'title', name: templateName },
    ...(markers.length > 0 && { markers }),
    frameleaf,
  };
};

const readChildren = (
  context: BuildContext,
  items: readonly unknown[],
  baseOffset: number,
  defaultLane: number,
  sequential: boolean,
) => {
  let cursor = baseOffset;
  for (const raw of items) {
    if (!isRecord(raw)) {
      continue;
    }
    if (++context.nodesRead.count > MAX_NODES_READ) {
      throw new InterchangeReadError('too-complex', 'This library has too many clips to read');
    }
    const className = asString(raw['$class']) ?? asString(raw['kind']) ?? '';
    const duration = flexoSeconds(raw['duration']);
    const lane = asNumber(raw['lane']) ?? defaultLane;
    const hasExplicitOffset = raw['offset'] !== undefined || raw['anchoredOffset'] !== undefined;
    const start = hasExplicitOffset
      ? (sequential ? baseOffset : baseOffset) + flexoSeconds(raw['offset'] ?? raw['anchoredOffset'])
      : cursor;

    if (raw['enabled'] === false || raw['disabled'] === true) {
      context.disabled.count++;
      if (sequential) {
        cursor = start + duration;
      }
      continue;
    }

    if (/Transition/i.test(className) || raw['type'] === 'transition') {
      if (duration > 0) {
        const transName = asString(raw['effectName']) ?? asString(raw['name']) ?? 'Cross Dissolve';
        const transKind: Track['kind'] = raw['mediaType'] === 'audio' ? 'audio' : 'video';
        getBucket(context, transKind, lane).transitions.push({
          name: transName,
          start,
          duration,
          edit: start + duration / 2,
        });
      }
      continue;
    }

    if (/Gap/i.test(className) || raw['type'] === 'gap') {
      // Anchored items may hang off a gap
      const anchored = asArray(raw['anchoredItems'] ?? raw['connectedItems']);
      if (anchored.length > 0) {
        readChildren(context, anchored, start, lane + 1, false);
      }
      if (sequential) {
        cursor = start + duration;
      }
      continue;
    }

    if (!(duration > 0)) {
      continue;
    }

    const markers = markersOf(raw, context.rate);

    // Compound clip / nested sequence -> Stack
    if (/AnchoredCollection|CompoundClip/i.test(className) || Array.isArray(raw['containedItems'])) {
      if (context.depth >= MAX_NESTING) {
        throw new InterchangeReadError('too-complex', 'Compound clips in this library are nested too deeply to read');
      }
      const nestedContext: BuildContext = {
        ...context,
        buckets: new Map(),
        depth: context.depth + 1,
      };
      const inner = asArray(raw['containedItems'] ?? raw['items'] ?? raw['spine']);
      readChildren(nestedContext, inner, 0, 0, true);
      const tracks = buildTracksFromBuckets(nestedContext);
      const name = asString(raw['displayName']) ?? asString(raw['name']) ?? 'Compound Clip';
      const stack: Stack = {
        type: 'stack',
        name,
        tracks,
        sourceRange: timeRange(flexoSeconds(raw['start']), duration, context.rate),
        ...(markers.length > 0 && { markers }),
      };
      getBucket(context, 'video', lane).placed.push({ start, duration, item: stack });
      if (sequential) {
        cursor = start + duration;
      }
      continue;
    }

    // Titles (Motion titles or iMovie title presets)
    if (
      /Title/i.test(className) ||
      raw['type'] === 'title' ||
      raw['isMotionTitle'] === true ||
      raw['titleStyle'] !== undefined
    ) {
      const clip = buildTitleClip(context, raw, duration, markers);
      getBucket(context, 'video', lane === 0 ? 1 : lane).placed.push({ start, duration, item: clip });
      if (sequential) {
        cursor = start + duration;
      }
      continue;
    }

    // Generators (iMovie animated maps, globes, backgrounds, solids)
    if (/Generator/i.test(className) || raw['type'] === 'generator') {
      const genName =
        asString(raw['effectName']) ?? asString(raw['displayName']) ?? asString(raw['name']) ?? 'Generator';
      const generatorKind: 'solid' | 'other' =
        /solid|matte|color/i.test(genName) && !UNSUPPORTED_GENERATOR_PATTERN.test(genName) ? 'solid' : 'other';
      const clip: Clip = {
        type: 'clip',
        name: genName,
        sourceRange: timeRange(0, duration, context.rate),
        mediaReference: { kind: 'generator', generator: generatorKind, name: genName },
        ...(markers.length > 0 && { markers }),
      };
      getBucket(context, 'video', lane).placed.push({ start, duration, item: clip });
      if (sequential) {
        cursor = start + duration;
      }
      continue;
    }

    // Media clip (video, photo, or audio)
    if (
      /Clip|AssetComponent|MediaComponent|AudioComponent/i.test(className) ||
      raw['type'] === 'clip' ||
      raw['assetRef'] ||
      raw['asset'] ||
      raw['url']
    ) {
      const name = asString(raw['displayName']) ?? asString(raw['name']) ?? 'Clip';
      const mediaReference = mediaReferenceFor(context, raw, name);
      const isAudioOnly =
        /Audio/i.test(className) ||
        raw['mediaType'] === 'audio' ||
        (mediaReference.kind === 'external' && mediaReference.facts?.kind === 'audio') ||
        (mediaReference.kind === 'missing' && /^(?:iMovie|Final Cut Pro) sound:/i.test(mediaReference.name));

      const sourceStart = flexoSeconds(raw['start'] ?? raw['mediaStart'] ?? raw['sourceStart']);
      const transform = isAudioOnly ? undefined : parseTransform(raw, context.canvasWidth, context.canvasHeight);
      const speed = parseSpeed(raw);
      const audio = parseAudio(raw);
      const { effects, grade } = isAudioOnly ? { effects: [] } : parseEffectsAndGrade(context, raw);
      const frameleaf: ClipFrameleaf = {
        ...audio,
        ...speed,
        ...(transform && { transform }),
        ...(effects.length > 0 && { effects }),
        ...(grade && { grade }),
      };
      const hasFrameleaf = Object.keys(frameleaf).length > 0;
      const clip: Clip = {
        type: 'clip',
        name,
        sourceRange: timeRange(sourceStart, duration, context.rate),
        mediaReference,
        ...(markers.length > 0 && { markers }),
        ...(hasFrameleaf && { frameleaf }),
      };
      const role = asString(raw['audioRole']) ?? asString(raw['role']);
      getBucket(context, isAudioOnly ? 'audio' : 'video', lane, isAudioOnly ? role : undefined).placed.push({
        start,
        duration,
        item: clip,
      });

      const anchored = asArray(raw['anchoredItems'] ?? raw['connectedItems']);
      if (anchored.length > 0) {
        readChildren(context, anchored, start, lane + 1, false);
      }
      if (sequential) {
        cursor = start + duration;
      }
      continue;
    }

    context.unknownItems.count++;
    if (sequential) {
      cursor = start + duration;
    }
  }
};

const buildTracksFromBuckets = (context: BuildContext): Track[] => {
  const ordered = context.buckets
    .values()
    .toArray()
    .toSorted((a, b) => a.order - b.order);
  const video = ordered.filter((bucket) => bucket.kind === 'video');
  const audio = ordered.filter((bucket) => bucket.kind === 'audio');
  return [
    ...video.flatMap((bucket) => placeTracks('video', bucket.name, bucket.placed, bucket.transitions, context.rate)),
    ...audio.flatMap((bucket) => placeTracks('audio', bucket.name, bucket.placed, bucket.transitions, context.rate)),
  ];
};

type ExtractedDb = {
  sourceHint?: 'finalcut' | 'imovie';
  version?: string;
  assets: AssetInfo[];
  sequences: { name: string; record: Rec }[];
};

const extractFromSqliteFile = (filePath: string): ExtractedDb => {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(filePath, { readOnly: true });
  } catch {
    throw new InterchangeReadError('malformed', 'A database inside this library could not be opened');
  }
  try {
    const tables = new Set(
      (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map(
        (row) => row.name,
      ),
    );
    const result: ExtractedDb = { assets: [], sequences: [] };

    // 1. Core Data Z_METADATA for version & app detection
    if (tables.has('Z_METADATA')) {
      const rows = db.prepare(`SELECT Z_PLIST FROM Z_METADATA`).all() as { Z_PLIST?: Uint8Array }[];
      for (const row of rows) {
        if (!row.Z_PLIST) {
          continue;
        }
        const meta = asRecord(readAnyPlist(Buffer.from(row.Z_PLIST)));
        if (meta) {
          const appName =
            asString(meta['FFLibraryAppName']) ??
            asString(meta['NSStoreModelVersionIdentifiers']) ??
            (Array.isArray(meta['NSStoreModelVersionIdentifiers'])
              ? meta['NSStoreModelVersionIdentifiers'].map(String).join(' ')
              : undefined);
          if (appName && /imovie/i.test(appName)) {
            result.sourceHint = 'imovie';
          } else if (appName && /final\s*cut|fcpx/i.test(appName)) {
            result.sourceHint = 'finalcut';
          }
          const ver =
            asString(meta['FFLibraryVersion']) ??
            asString(meta['FlexoVersion']) ??
            asString(meta['FCPVersion']) ??
            (Array.isArray(meta['NSStoreModelVersionIdentifiers'])
              ? asString(meta['NSStoreModelVersionIdentifiers'][0])
              : undefined);
          if (ver) {
            result.version ??= ver;
          }
        }
      }
    }

    // 2. Collect collection names keyed by primary key / identifier when present
    const collectionNames = new Map<string, string>();
    if (tables.has('ZCOLLECTION')) {
      const cols = new Set(
        (db.prepare(`PRAGMA table_info(ZCOLLECTION)`).all() as { name: string }[]).map((col) => col.name),
      );
      if (cols.has('ZNAME')) {
        const idCol = cols.has('ZIDENTIFIER') ? 'ZIDENTIFIER' : 'Z_PK';
        const rows = db.prepare(`SELECT ${idCol} AS id, ZNAME AS name FROM ZCOLLECTION`).all() as {
          id: string | number;
          name: string | null;
        }[];
        for (const row of rows) {
          if (row.name) {
            collectionNames.set(String(row.id), row.name);
          }
        }
      }
    }

    // 3. Collect explicit ZMEDIA / ZASSET rows when present
    for (const table of ['ZMEDIA', 'ZASSET']) {
      if (!tables.has(table)) {
        continue;
      }
      const cols = new Set(
        (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((col) => col.name),
      );
      const selectParts = [
        cols.has('ZIDENTIFIER') ? 'ZIDENTIFIER AS id' : 'Z_PK AS id',
        cols.has('ZNAME') ? 'ZNAME AS name' : 'NULL AS name',
        cols.has('ZURL') ? 'ZURL AS url' : 'NULL AS url',
        cols.has('ZDATA') ? 'ZDATA AS data' : 'NULL AS data',
      ];
      const rows = db.prepare(`SELECT ${selectParts.join(', ')} FROM ${table}`).all() as {
        id: string | number;
        name: string | null;
        url: string | null;
        data: Uint8Array | null;
      }[];
      for (const row of rows) {
        if (row.data && row.data.byteLength > 0) {
          const decoded = unarchiveKeyedArchive(Buffer.from(row.data));
          if (isRecord(decoded)) {
            const asset = assetFromRecord({
              identifier: String(row.id),
              ...(row.name && { name: row.name }),
              ...(row.url && { url: row.url }),
              ...decoded,
            });
            if (asset) {
              result.assets.push(asset);
            }
          }
        } else if (row.url || row.name) {
          const asset = assetFromRecord({
            identifier: String(row.id),
            ...(row.name && { name: row.name }),
            ...(row.url && { url: row.url }),
          });
          if (asset) {
            result.assets.push(asset);
          }
        }
      }
    }

    // 4. Read ZOBJECT / ZCOLLECTIONMD / ZDATA keyed-archive blobs
    for (const table of ['ZOBJECT', 'ZCOLLECTIONMD', 'ZDATA']) {
      if (!tables.has(table)) {
        continue;
      }
      const cols = new Set(
        (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((col) => col.name),
      );
      if (!cols.has('ZDATA')) {
        continue;
      }
      const nameCol = cols.has('ZNAME') ? 'ZNAME' : 'NULL';
      const idCol = cols.has('ZIDENTIFIER') ? 'ZIDENTIFIER' : 'Z_PK';
      const rows = db.prepare(`SELECT ${idCol} AS id, ${nameCol} AS name, ZDATA AS data FROM ${table}`).all() as {
        id: string | number;
        name: string | null;
        data: Uint8Array | null;
      }[];
      for (const row of rows) {
        if (!row.data || row.data.byteLength === 0) {
          continue;
        }
        const decoded = unarchiveKeyedArchive(Buffer.from(row.data));
        if (!isRecord(decoded)) {
          continue;
        }
        const className = asString(decoded['$class']) ?? '';
        if (/Asset|MediaRef|MediaRep/i.test(className)) {
          const asset = assetFromRecord(decoded);
          if (asset) {
            result.assets.push(asset);
          }
          continue;
        }
        if (Array.isArray(decoded['assets'])) {
          for (const rawAsset of decoded['assets']) {
            if (isRecord(rawAsset)) {
              const asset = assetFromRecord(rawAsset);
              if (asset) {
                result.assets.push(asset);
              }
            }
          }
        }
        if (
          /Sequence|Project|Timeline/i.test(className) ||
          Array.isArray(decoded['spine']) ||
          Array.isArray(decoded['items']) ||
          Array.isArray(decoded['containedItems'])
        ) {
          const seqName =
            asString(decoded['name']) ??
            asString(decoded['displayName']) ??
            row.name ??
            collectionNames.get(String(row.id)) ??
            'Untitled Project';
          result.sequences.push({ name: seqName, record: decoded });
        }
      }
    }

    return result;
  } catch (error) {
    if (error instanceof InterchangeReadError) {
      throw error;
    }
    throw new InterchangeReadError('malformed', 'A database inside this library could not be read');
  } finally {
    db.close();
  }
};

const isIgnoredEntry = (name: string) =>
  name.split('/').some((segment) => IGNORED_SEGMENTS.has(segment.trim().toLowerCase()));

const isSqliteEntry = (name: string) =>
  /(^|\/)(?:CurrentVersion\.(?:fcpevent|flexolibrary)|.*\.fcpevent|.*\.flexolibrary)$/i.test(name);

const isSettingsPlist = (name: string) => /(^|\/)(?:Settings|Info)\.plist$/i.test(name);

const sequenceToTimeline = (
  name: string,
  record: Rec,
  source: 'finalcut' | 'imovie',
  assets: Map<string, AssetInfo>,
  disabled: { count: number },
  unknownItems: { count: number },
): Timeline => {
  const frameDuration = flexoSeconds(record['frameDuration']);
  const explicitFps = asNumber(record['fps']) ?? asNumber(record['frameRate']);
  const fps =
    explicitFps && explicitFps > 0 && explicitFps <= 240 ? explicitFps : frameDuration > 0 ? 1 / frameDuration : 30;
  const rate = exactRate(fps);
  const exactFps = rate.num / rate.den;

  const width = asNumber(record['width']) ?? asNumber(record['frameWidth']) ?? 1920;
  const height = asNumber(record['height']) ?? asNumber(record['frameHeight']) ?? 1080;
  const startSeconds = flexoSeconds(record['tcStart'] ?? record['startTimecode']);
  const dropFrame = record['tcFormat'] === 'DF' || record['dropFrame'] === true;

  const context: BuildContext = {
    source,
    assets,
    rate: exactFps,
    canvasWidth: width > 0 && width < 100_000 ? width : 1920,
    canvasHeight: height > 0 && height < 100_000 ? height : 1080,
    buckets: new Map(),
    disabled,
    unknownItems,
    depth: 0,
    nodesRead: { count: 0 },
  };

  const spine = asArray(record['spine'] ?? record['items'] ?? record['containedItems']);
  readChildren(context, spine, 0, 0, true);
  const connected = asArray(record['anchoredItems'] ?? record['connectedItems']);
  if (connected.length > 0) {
    readChildren(context, connected, 0, 1, false);
  }

  const tracks = buildTracksFromBuckets(context);
  const markers = markersOf(record, exactFps);

  return {
    name,
    rate,
    canvas: { width: context.canvasWidth, height: context.canvasHeight },
    tracks,
    ...(markers.length > 0 && { markers }),
    ...(startSeconds > 0 && { startTimecode: { seconds: startSeconds, ...(dropFrame && { dropFrame: true }) } }),
  };
};

/**
 * Reads a Final Cut Pro (`.fcpbundle`) or iMovie (`.imovielibrary`) library archive into the
 * neutral interchange model.
 */
export const readAppleLibrary = async (
  source: ZipByteSource,
  options: { fileName?: string } = {},
): Promise<InterchangeProject> => {
  let directory;
  try {
    directory = await readZipDirectory(source, INTERCHANGE_ZIP_LIMITS);
  } catch {
    throw new InterchangeReadError(
      'malformed',
      'This Final Cut Pro or iMovie library could not be opened; choose the library folder or upload it as a ZIP archive',
    );
  }

  const entries = directory.entries.filter((entry) => !entry.name.endsWith('/') && !isIgnoredEntry(entry.name));
  const dbEntries = entries.filter((entry) => isSqliteEntry(entry.name));
  if (dbEntries.length === 0) {
    throw new InterchangeReadError('empty', 'This library has no Final Cut Pro or iMovie event database in it');
  }
  if (dbEntries.length > MAX_DATABASES) {
    throw new InterchangeReadError('too-complex', 'This library has too many event databases to read at once');
  }

  let detectedSource: 'finalcut' | 'imovie' = /\.imovielibrary$/i.test(options.fileName ?? '') ? 'imovie' : 'finalcut';
  let version: string | undefined;

  // Inspect Settings.plist / Info.plist if present for app & version metadata
  for (const entry of entries) {
    if (!isSettingsPlist(entry.name)) {
      continue;
    }
    try {
      const bytes = await readZipEntry(source, entry, MAX_DOCUMENT_BYTES);
      const plist = asRecord(readAnyPlist(bytes));
      if (plist) {
        const app = asString(plist['FFLibraryAppName']) ?? asString(plist['CFBundleName']);
        if (app && /imovie/i.test(app)) {
          detectedSource = 'imovie';
        }
        version ??=
          asString(plist['FFLibraryVersion']) ??
          asString(plist['CFBundleShortVersionString']) ??
          asString(plist['FlexoVersion']);
      }
    } catch {
      // Optional metadata plist; continue with SQLite databases.
    }
  }

  const assets = new Map<string, AssetInfo>();
  const sequences: { name: string; record: Rec }[] = [];
  const tempDir = await mkdtemp(join(tmpdir(), 'frameleaf-apple-lib-'));

  try {
    for (const [index, entry] of dbEntries.entries()) {
      const bytes = await readZipEntry(source, entry, MAX_DOCUMENT_BYTES);
      if (bytes.length < 16 || bytes.subarray(0, 16).toString('latin1') !== SQLITE_MAGIC) {
        throw new InterchangeReadError(
          'malformed',
          'A database inside this library is damaged or protected and cannot be read',
        );
      }
      const copyPath = join(tempDir, `db-${index}.sqlite`);
      await writeFile(copyPath, bytes);
      const extracted = extractFromSqliteFile(copyPath);
      if (extracted.sourceHint) {
        detectedSource = extracted.sourceHint;
      }
      if (extracted.version) {
        version ??= extracted.version;
      }
      for (const asset of extracted.assets) {
        assets.set(asset.id, asset);
      }
      sequences.push(...extracted.sequences);
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }

  if (sequences.length === 0) {
    throw new InterchangeReadError('empty', 'This library has no timelines in it');
  }

  const disabled = { count: 0 };
  const unknownItems = { count: 0 };
  const timelines = sequences.map((seq) =>
    sequenceToTimeline(seq.name, seq.record, detectedSource, assets, disabled, unknownItems),
  );

  const label = detectedSource === 'imovie' ? 'iMovie library' : 'Final Cut Pro library';
  const notices: InterchangeNotice[] = [
    ...versionNotice(label, version, TESTED_VERSIONS),
    ...(disabled.count > 0
      ? [
          {
            code: 'clips-disabled' as const,
            subject: String(disabled.count),
            what: `${disabled.count} disabled clip(s)`,
            became: 'Left out of the imported timeline',
          },
        ]
      : []),
    ...(unknownItems.count > 0
      ? [
          {
            code: 'items-unknown' as const,
            subject: String(unknownItems.count),
            what: `${unknownItems.count} item(s) Frameleaf did not recognise`,
            became: 'Skipped while keeping the rest of the timeline',
          },
        ]
      : []),
  ];

  return {
    source: detectedSource,
    ...(version && { sourceVersion: version }),
    timelines,
    ...(notices.length > 0 && { notices }),
  };
};
