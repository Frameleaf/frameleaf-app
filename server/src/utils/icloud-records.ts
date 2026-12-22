import { FixedOffsetZone } from 'luxon';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { readBinaryPlist } from 'src/utils/bplist.js';

export type ICloudRecord = {
  recordName: string;
  recordType?: string;
  recordChangeTag?: string;
  deleted?: boolean;
  fields: Record<string, unknown>;
};

type ResourceRole = 'original' | 'motion' | 'raw' | 'edited-image' | 'edited-video' | 'edited-motion';
export type ICloudResource = {
  sourceAssetId: string;
  recordId: string;
  resourceKey: string;
  role: ResourceRole;
  fingerprint: string;
  expectedSize: number;
  source: Record<string, unknown>;
};

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const valueOf = (fields: Record<string, unknown>, key: string): unknown => {
  const field = fields[key];
  return object(field) ? field.value : undefined;
};
const boolOf = (value: unknown): boolean | undefined =>
  value === true || value === 1 ? true : value === false || value === 0 ? false : undefined;

const sensitiveKey = /url|token|expir|password|secret|credential|cookie|authorization|session|authattributes|scnt/i;
const sensitiveValue = /(?:https?:\/\/|data:|bearer\s)/i;

function sanitize(value: unknown): unknown {
  if (typeof value === 'string' && sensitiveValue.test(value)) {
    return undefined;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitize(item)).filter((item) => item !== undefined);
  }
  if (object(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !sensitiveKey.test(key))
        .map(([key, item]) => [key, sanitize(item)])
        .filter(([, item]) => item !== undefined),
    );
  }
  return value;
}

/** Safe source metadata only; raw sessions never belong in inventory or manifests. */
export function sanitizeICloudFields(fields: Record<string, unknown>): Record<string, unknown> {
  return sanitize(fields) as Record<string, unknown>;
}

function canonicalDescriptor(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value
      .filter((item) => typeof item !== 'string' || !sensitiveValue.test(item))
      .map((item) => canonicalDescriptor(item))
      .join(',')}]`;
  }
  if (object(value)) {
    return `{${Object.keys(value)
      .filter((key) => !sensitiveKey.test(key) && (typeof value[key] !== 'string' || !sensitiveValue.test(value[key])))
      .sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
      .map((key) => `${JSON.stringify(key)}:${canonicalDescriptor(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Matches the Go bridge's recursively filtered, sorted encoding/json representation. */
export function resourceFingerprint(descriptor: Record<string, unknown>): string {
  const canonical = canonicalDescriptor(descriptor).replaceAll(
    /[<>&\u{2028}\u{2029}]/gu,
    (character) => String.raw`\u${character.codePointAt(0)!.toString(16).padStart(4, '0')}`,
  );
  return createHash('sha256').update(canonical).digest('hex');
}

function decodedBytes(encoded: string): Buffer | undefined {
  if (!/^[\d+/A-Za-z]*={0,2}$/.test(encoded) || encoded.length % 4 === 1) {
    return;
  }
  const decoded = Buffer.from(encoded, 'base64');
  if (decoded.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) {
    return;
  }
  return decoded;
}

export function decodedName(field: unknown): string | undefined {
  if (!object(field) || typeof field.value !== 'string') {
    return;
  }
  if (field.type === 'STRING') {
    return field.value.normalize('NFC');
  }
  return decodedBytes(field.value)?.toString('utf8').normalize('NFC');
}

export type ICloudLocation = { latitude: number; longitude: number };
/** FL-1953: what the owner set in Apple Photos; null where iCloud has none. */
export type ICloudPhotoDetails = {
  description: string | null;
  location: ICloudLocation | null;
  timeZone: string | null;
  keywords: string[];
  rating: number | null;
};

const plistOf = (field: unknown) => {
  const value = object(field) ? field.value : undefined;
  const bytes = typeof value === 'string' ? decodedBytes(value) : undefined;
  return bytes && readBinaryPlist(bytes);
};
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const validLocation = (latitude: unknown, longitude: unknown): ICloudLocation | undefined =>
  finite(latitude) &&
  finite(longitude) &&
  Math.abs(latitude) <= 90 &&
  Math.abs(longitude) <= 180 &&
  (latitude !== 0 || longitude !== 0)
    ? { latitude, longitude }
    : undefined;

/**
 * FL-1953: the details Photos keeps in its own database rather than the file, from the CPLAsset fields
 * stored as `assetFields` (field names and encodings as icloudpd and pyicloud read them).
 */
export function iCloudPhotoDetails(fields: unknown): ICloudPhotoDetails | undefined {
  if (!object(fields)) {
    return;
  }
  const text = (key: string) => decodedName(fields[key])?.trim() || undefined;
  const title = text('captionEnc');
  const caption = text('extendedDescEnc');
  const plistLocation = [plistOf(fields.locationV2Enc), plistOf(fields.locationEnc)]
    .map((value) => (object(value) ? validLocation(value.lat, value.lon) : undefined))
    .find(Boolean);
  const offset = valueOf(fields, 'timeZoneOffset');
  // whole minutes, within the ±18 hours a UTC offset can be
  const minutes = finite(offset) && offset % 60 === 0 && Math.abs(offset) <= 64_800 ? offset / 60 : undefined;
  const keywords = plistOf(fields.keywordsEnc);
  const rating = valueOf(fields, 'rating');
  return {
    description: [title, caption].filter(Boolean).join('\n') || null,
    location:
      plistLocation ?? validLocation(valueOf(fields, 'locationLatitude'), valueOf(fields, 'locationLongitude')) ?? null,
    // the form metadata extraction stores: UTC+0, UTC+2, UTC-3:30
    timeZone: minutes === undefined ? null : minutes === 0 ? 'UTC+0' : FixedOffsetZone.instance(minutes).name,
    keywords: Array.isArray(keywords)
      ? [
          ...new Set(
            keywords
              .filter((keyword): keyword is string => typeof keyword === 'string')
              .map((keyword) => keyword.normalize('NFC').trim())
              .filter((keyword) => keyword && !keyword.includes('\0')),
          ),
        ]
      : [],
    // 0 is "no rating"
    rating: finite(rating) && Number.isSafeInteger(rating) && rating >= 1 && rating <= 5 ? rating : null,
  };
}

/**
 * FL-1957: who added a photo to an iCloud Shared Library. `contributors` is a REFERENCE_LIST of Apple user
 * record ids (`_abc…`) on the CPLAsset and the CPLMaster of a SharedSync zone; there are no names. A placeholder
 * (`__defaultOwner__`) is no one's id, so it is dropped.
 */
export function iCloudContributors(fields: unknown): string[] {
  const list = object(fields) ? valueOf(fields, 'contributors') : undefined;
  if (!Array.isArray(list)) {
    return [];
  }
  const ids = list.map((item) => (object(item) ? item.recordName : item));
  return [...new Set(ids.filter((id): id is string => typeof id === 'string' && /^_(?!_)[\w-]{1,128}$/.test(id)))];
}

/**
 * FL-1957: whether the connected account added the photo. Only its own id can be named: the owner of its
 * private PrimarySync zone. A placeholder owner (`__defaultOwner__`) or no contributors means unknown.
 */
export function iCloudAddedBy(
  contributors: string[],
  accountRecordName: string | undefined,
): 'me' | 'other' | undefined {
  if (contributors.length === 0 || !accountRecordName || accountRecordName.startsWith('__')) {
    return;
  }
  return contributors.includes(accountRecordName) ? 'me' : 'other';
}

function mediaType(uti: unknown): 'IMAGE' | 'VIDEO' | undefined {
  if (typeof uti !== 'string') {
    return;
  }
  if (/video|movie|mpeg|m4v|avi/.test(uti)) {
    return 'VIDEO';
  }
  if (/image|jpeg|png|heic|heif|tiff|gif|raw|avif|webp/.test(uti)) {
    return 'IMAGE';
  }
}

const utiExtensions: Record<string, string> = {
  'public.jpeg': '.jpg',
  'public.png': '.png',
  'public.heic': '.heic',
  'public.heif': '.heif',
  'public.tiff': '.tiff',
  'public.mpeg-4': '.mp4',
  'com.apple.quicktime-movie': '.mov',
  'com.adobe.raw-image': '.dng',
  'com.canon.cr2-raw-image': '.cr2',
  'com.canon.cr3-raw-image': '.cr3',
  'com.nikon.raw-image': '.nef',
  'com.sony.arw-raw-image': '.arw',
  'com.fuji.raw-image': '.raf',
  'com.panasonic.rw2-raw-image': '.rw2',
  'com.olympus.raw-image': '.orf',
  'com.pentax.raw-image': '.pef',
  'com.nikon.nrw-raw-image': '.nrw',
  'public.avif': '.avif',
  'org.webmproject.webp': '.webp',
};

function resourceName(name: string | undefined, role: ResourceRole, uti: unknown): string | undefined {
  if (name === undefined || role === 'original') {
    return name;
  }
  const ext =
    role === 'motion' || role === 'edited-motion' ? '.MOV' : typeof uti === 'string' ? utiExtensions[uti] : undefined;
  if (!ext) {
    return;
  }
  const stem = name.slice(0, name.length - path.extname(name).length);
  if (['edited-image', 'edited-video', 'edited-motion'].includes(role)) {
    return `${stem}-edited${ext}`;
  }
  return role === 'raw' && `${stem}${ext}`.toLowerCase() === name.toLowerCase() ? `${stem}-alt${ext}` : `${stem}${ext}`;
}

/** One source asset at a time. Caller persists and rejoins records across inventory pages. */
export function resourcesForICloudAsset(asset: ICloudRecord, master?: ICloudRecord): ICloudResource[] {
  if (
    !asset.recordName ||
    asset.recordType !== 'CPLAsset' ||
    asset.deleted ||
    boolOf(valueOf(asset.fields, 'isDeleted'))
  ) {
    return [];
  }
  const reference = valueOf(asset.fields, 'masterRef');
  const masterId = object(reference) && typeof reference.recordName === 'string' ? reference.recordName : undefined;
  if (master?.recordType !== 'CPLMaster' || master.recordName !== masterId || master.deleted) {
    master = undefined;
  }
  const resources: ICloudResource[] = [];
  const common: Record<string, unknown> = {
    sourceAssetId: asset.recordName,
    ...(masterId && { sourceMasterId: masterId }),
    ...(asset.recordChangeTag && { assetRecordChangeTag: asset.recordChangeTag }),
    ...(master?.recordChangeTag && { masterRecordChangeTag: master.recordChangeTag }),
    assetFields: sanitizeICloudFields(asset.fields),
    ...(master && { masterFields: sanitizeICloudFields(master.fields) }),
  };
  const contributors = iCloudContributors(asset.fields);
  const added = contributors.length > 0 ? contributors : iCloudContributors(master?.fields);
  if (added.length > 0) {
    common.contributors = added;
  }
  const name = decodedName(master?.fields.filenameEnc ?? asset.fields.filenameEnc);
  const date = valueOf(asset.fields, 'assetDate');
  if (typeof date === 'number' && Number.isFinite(date) && Math.abs(date) <= 8_640_000_000_000_000) {
    common.fileCreatedAt = new Date(date).toISOString();
  }
  for (const flag of ['isFavorite', 'isHidden']) {
    const value = boolOf(valueOf(asset.fields, flag));
    if (value !== undefined) {
      common[flag] = value;
    }
  }
  const rawBurstId = valueOf(asset.fields, 'burstId') ?? valueOf(asset.fields, 'burstIdentifier');
  if (typeof rawBurstId === 'string') {
    const trimmed = rawBurstId.trim();
    if (trimmed && trimmed.length <= 128 && !trimmed.includes('\0')) {
      common.burstId = trimmed;
    }
  }
  const rawBurstFlags = valueOf(asset.fields, 'burstFlags');
  if (typeof rawBurstFlags === 'number' && Number.isSafeInteger(rawBurstFlags) && rawBurstFlags >= 0) {
    common.burstFlags = rawBurstFlags;
  }
  const add = (record: ICloudRecord | undefined, resourceKey: string, role: ResourceRole, type: unknown) => {
    if (!record) {
      return;
    }
    const descriptor = valueOf(record.fields, resourceKey);
    const expectedSize = object(descriptor) ? descriptor.size : undefined;
    if (
      !object(descriptor) ||
      typeof expectedSize !== 'number' ||
      !Number.isSafeInteger(expectedSize) ||
      expectedSize < 0
    ) {
      return;
    }
    const normalizedType =
      mediaType(type) ??
      (role === 'edited-image' ? 'IMAGE' : role === 'edited-video' || role === 'edited-motion' ? 'VIDEO' : undefined);
    const originalFileName = resourceName(name, role, type);
    resources.push({
      sourceAssetId: asset.recordName,
      recordId: record.recordName,
      resourceKey,
      role,
      fingerprint: resourceFingerprint(descriptor),
      expectedSize,
      source: {
        ...common,
        ...(originalFileName !== undefined && { originalFileName }),
        recordId: record.recordName,
        resourceKey,
        role,
        ...(normalizedType && { type: normalizedType }),
        resource: sanitizeICloudFields(descriptor),
      },
    });
  };
  if (master) {
    add(
      master,
      'resOriginalRes',
      'original',
      valueOf(master.fields, 'resOriginalFileType') ?? valueOf(master.fields, 'itemType'),
    );
    add(master, 'resOriginalVidComplRes', 'motion', 'public.movie');
    add(master, 'resOriginalAltRes', 'raw', valueOf(master.fields, 'resOriginalAltFileType'));
  }
  const adjustment = valueOf(asset.fields, 'adjustmentType');
  if (typeof adjustment === 'string' && adjustment !== '' && adjustment !== 'com.apple.video.slomo') {
    const beforeEdits = resources.length;
    add(asset, 'resJPEGFullRes', 'edited-image', valueOf(asset.fields, 'resJPEGFullFileType'));
    const hasEditedImage = resources.length > beforeEdits;
    add(asset, 'resVidFullRes', 'edited-video', valueOf(asset.fields, 'resVidFullFileType'));
    if (hasEditedImage) {
      add(asset, 'resVidComplRes', 'edited-motion', valueOf(asset.fields, 'resVidComplFileType') ?? 'public.movie');
    }
  }
  return resources;
}

export function parseICloudAlbum(
  record: ICloudRecord,
):
  | { sourceId: string; parentSourceId: string | null; name: string; deleted: boolean; source: Record<string, unknown> }
  | undefined {
  if (
    !record.recordName ||
    ['----Root-Folder----', '----Project-Root-Folder----'].includes(record.recordName) ||
    (record.recordType !== undefined && !['CPLAlbum', 'CPLAlbumByPositionLive'].includes(record.recordType))
  ) {
    return;
  }
  const name = decodedName(record.fields.albumNameEnc);
  const deleted = record.deleted === true || boolOf(valueOf(record.fields, 'isDeleted')) === true;
  if (name === undefined && !deleted) {
    return;
  }
  const parent = valueOf(record.fields, 'parentId');
  return {
    sourceId: record.recordName,
    parentSourceId: typeof parent === 'string' && parent !== '' ? parent : null,
    name: name ?? '',
    deleted,
    source: {
      recordName: record.recordName,
      ...(record.recordChangeTag && { recordChangeTag: record.recordChangeTag }),
      isFolder: valueOf(record.fields, 'albumType') === 3,
      fields: sanitizeICloudFields(record.fields),
    },
  };
}

/**
 * FL-1954: a photo-in-album record from the change feed. Its name is `{asset}-IN-{album}`; a live one also carries
 * `itemId` and `containerId`. Removed comes hard-deleted (`deleted`, no type or fields) or soft-deleted (`isDeleted`).
 */
export function parseICloudRelation(
  record: ICloudRecord,
): { sourceAlbumId: string; sourceAssetId: string; present: boolean } | undefined {
  const hardDeleted = record.deleted === true && !record.recordType;
  if (!record.recordName || (record.recordType !== 'CPLContainerRelation' && !hardDeleted)) {
    return;
  }
  const fields = record.fields ?? {};
  const split = record.recordName.lastIndexOf('-IN-');
  const item = valueOf(fields, 'itemId');
  const container = valueOf(fields, 'containerId');
  const sourceAssetId = typeof item === 'string' && item ? item : split > 0 ? record.recordName.slice(0, split) : '';
  const sourceAlbumId =
    typeof container === 'string' && container ? container : split > 0 ? record.recordName.slice(split + 4) : '';
  if (!sourceAssetId || !sourceAlbumId) {
    return;
  }
  return {
    sourceAlbumId,
    sourceAssetId,
    present: record.deleted !== true && boolOf(valueOf(fields, 'isDeleted')) !== true,
  };
}

/** Apple CPLAsset burstFlags bitmask constants: user-picked (0x02), auto-picked representative (0x04), selected (0x08). */
const BURST_FLAG_USER_PICKED = 0x02;
const BURST_FLAG_AUTO_PICKED = 0x04;
const BURST_FLAG_SELECTED = 0x08;

/**
 * Picks the primary frame for a burst stack deterministically: user-picked (`0x02`) > auto-picked (`0x04`)
 * > selected (`0x08`), breaking ties by earliest capture timestamp then lexicographical assetId.
 */
export function selectBurstPrimary(
  members: Array<{ assetId: string; burstFlags?: number; fileCreatedAt?: string }>,
): string {
  const rankOf = (flags: number | undefined) => {
    if (typeof flags !== 'number' || !Number.isFinite(flags)) return 0;
    if ((flags & BURST_FLAG_USER_PICKED) !== 0) return 3;
    if ((flags & BURST_FLAG_AUTO_PICKED) !== 0) return 2;
    if ((flags & BURST_FLAG_SELECTED) !== 0) return 1;
    return 0;
  };
  const sorted = [...members].sort((left, right) => {
    const rankDiff = rankOf(right.burstFlags) - rankOf(left.burstFlags);
    if (rankDiff !== 0) return rankDiff;
    const leftDate = left.fileCreatedAt ?? '';
    const rightDate = right.fileCreatedAt ?? '';
    if (leftDate !== rightDate) {
      if (!leftDate) return 1;
      if (!rightDate) return -1;
      return leftDate < rightDate ? -1 : 1;
    }
    return left.assetId < right.assetId ? -1 : left.assetId > right.assetId ? 1 : 0;
  });
  return sorted[0].assetId;
}

export type ICloudPersonRecord = {
  personId: string;
  fullName: string;
  personType?: number;
  isVerified?: boolean;
  isFavorite?: boolean;
  deleted: boolean;
};

export type ICloudFaceCropRecord = {
  faceCropId: string;
  personId: string;
  sourceAssetId: string;
  x: number;
  y: number;
  size: number;
  deleted: boolean;
};

export function parseICloudPerson(
  record: Pick<ICloudRecord, 'recordName' | 'recordType' | 'deleted'> & { fields?: Record<string, unknown> },
): ICloudPersonRecord | undefined {
  if (!record.recordName || (record.recordType !== undefined && record.recordType !== 'CPLPerson')) {
    return;
  }
  const fields = record.fields ?? {};
  const deleted = record.deleted === true || boolOf(valueOf(fields, 'isDeleted')) === true;
  const rawName =
    decodedName(fields.fullName) ??
    decodedName(fields.displayName) ??
    (typeof valueOf(fields, 'fullName') === 'string'
      ? (valueOf(fields, 'fullName') as string).normalize('NFC')
      : undefined);
  const fullName = rawName && !rawName.includes('\0') ? rawName.trim() : '';
  const personType = valueOf(fields, 'personType');
  return {
    personId: record.recordName,
    fullName,
    ...(typeof personType === 'number' && Number.isSafeInteger(personType) && { personType }),
    ...(boolOf(valueOf(fields, 'verifiedType')) !== undefined && {
      isVerified: boolOf(valueOf(fields, 'verifiedType')),
    }),
    ...(boolOf(valueOf(fields, 'isVerified')) !== undefined && {
      isVerified: boolOf(valueOf(fields, 'isVerified')),
    }),
    ...(boolOf(valueOf(fields, 'isFavorite')) !== undefined && {
      isFavorite: boolOf(valueOf(fields, 'isFavorite')),
    }),
    deleted,
  };
}

export function parseICloudFaceCrop(
  record: Pick<ICloudRecord, 'recordName' | 'recordType' | 'deleted'> & { fields?: Record<string, unknown> },
): ICloudFaceCropRecord | undefined {
  if (!record.recordName || (record.recordType !== undefined && record.recordType !== 'CPLFaceCrop')) {
    return;
  }
  const fields = record.fields ?? {};
  const deleted = record.deleted === true || boolOf(valueOf(fields, 'isDeleted')) === true;
  const rawPersonRef = valueOf(fields, 'personIdentifier') ?? valueOf(fields, 'personRef');
  const personId =
    typeof rawPersonRef === 'string'
      ? rawPersonRef.trim()
      : object(rawPersonRef) && typeof rawPersonRef.recordName === 'string'
        ? rawPersonRef.recordName.trim()
        : '';
  const rawAssetRef = valueOf(fields, 'assetIdentifier') ?? valueOf(fields, 'assetRef');
  const sourceAssetId =
    typeof rawAssetRef === 'string'
      ? rawAssetRef.trim()
      : object(rawAssetRef) && typeof rawAssetRef.recordName === 'string'
        ? rawAssetRef.recordName.trim()
        : '';
  const x = valueOf(fields, 'positionX') ?? valueOf(fields, 'centerX');
  const y = valueOf(fields, 'positionY') ?? valueOf(fields, 'centerY');
  const size = valueOf(fields, 'size');
  if (
    !personId ||
    !sourceAssetId ||
    !finite(x) ||
    !finite(y) ||
    !finite(size) ||
    x < 0 ||
    x > 1 ||
    y < 0 ||
    y > 1 ||
    size <= 0 ||
    size > 1
  ) {
    return;
  }
  return {
    faceCropId: record.recordName,
    personId,
    sourceAssetId,
    x,
    y,
    size,
    deleted,
  };
}

/**
 * Computes Intersection-over-Union (IoU) between an Apple CPLFaceCrop (normalized centerX/centerY with
 * bottom-left Vision origin and size normalized to max(imageWidth, imageHeight)) and a Frameleaf pixel face box.
 */
export function faceBoxIoU(
  crop: Pick<ICloudFaceCropRecord, 'x' | 'y' | 'size'>,
  face: {
    imageWidth: number;
    imageHeight: number;
    boundingBoxX1: number;
    boundingBoxY1: number;
    boundingBoxX2: number;
    boundingBoxY2: number;
  },
): number {
  const cropSize = crop.size;
  if (face.imageWidth <= 0 || face.imageHeight <= 0 || cropSize <= 0) {
    return 0;
  }
  const maxDim = Math.max(face.imageWidth, face.imageHeight);
  const halfW = (cropSize * maxDim) / (2 * face.imageWidth);
  const halfH = (cropSize * maxDim) / (2 * face.imageHeight);
  const cy = 1 - crop.y;
  const ax1 = Math.max(0, crop.x - halfW);
  const ay1 = Math.max(0, cy - halfH);
  const ax2 = Math.min(1, crop.x + halfW);
  const ay2 = Math.min(1, cy + halfH);

  const bx1 = Math.max(0, Math.min(1, face.boundingBoxX1 / face.imageWidth));
  const by1 = Math.max(0, Math.min(1, face.boundingBoxY1 / face.imageHeight));
  const bx2 = Math.max(0, Math.min(1, face.boundingBoxX2 / face.imageWidth));
  const by2 = Math.max(0, Math.min(1, face.boundingBoxY2 / face.imageHeight));

  const interW = Math.max(0, Math.min(ax2, bx2) - Math.max(ax1, bx1));
  const interH = Math.max(0, Math.min(ay2, by2) - Math.max(ay1, by1));
  const inter = interW * interH;
  if (inter <= 0) {
    return 0;
  }
  const areaA = Math.max(0, ax2 - ax1) * Math.max(0, ay2 - ay1);
  const areaB = Math.max(0, bx2 - bx1) * Math.max(0, by2 - by1);
  const union = areaA + areaB - inter;
  return union > 0 ? inter / union : 0;
}
