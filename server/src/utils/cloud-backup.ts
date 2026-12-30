import { parseRecoveryCode } from '@frameleaf/backup-core';
import z from 'zod';
import type { CloudBackupKeyMode } from 'src/types.js';
import { ChecksumAlgorithm } from 'src/enum.js';
import { type BackupPersonProfile, isBackupPersonProfile } from 'src/utils/person-profile-backup.js';

/**
 * Cloud backup (FL-160): the bucket key's formats, the claim and the checks every part of the backup agent
 * shares. Nothing here reads a file or talks to a provider.
 *
 * Bucket layout (FL-1676): `frameleaf-backup.json` (the claim) and `r/v1/<vault id>/`, a repository of the
 * backup engine that holds every backup (see `cloud-backup-catalog.ts` for what a backup holds).
 */

/** The root marker that claims a bucket for one server. */
export const CLOUD_BACKUP_MARKER = 'frameleaf-backup.json';
/** What a file a catalog does not place is called in a restore plan: Buddy Backup's files are named by hash. */
export const CLOUD_BACKUP_OBJECT_PREFIX = 'o/';
/** Where the capability check writes its throwaway test file (and deletes it again). */
export const CLOUD_BACKUP_PROBE_PREFIX = 'frameleaf-backup-probe/';
/** The typed acknowledgement own-memory mode needs. */
export const CLOUD_BACKUP_OWN_MEMORY_ACKNOWLEDGEMENT = 'i understand';

export const CLOUD_BACKUP_KEY_FILE_FORMAT = 'frameleaf-backup-key';
export const CLOUD_BACKUP_MARKER_FORMAT = 'frameleaf-backup';
export const CLOUD_BACKUP_MANIFEST_FORMAT = 'frameleaf-backup-manifest';

const HEX_SHA256 = /^[\da-f]{64}$/;

export const isSha256Hex = (value: string) => HEX_SHA256.test(value);

export const objectKey = (sha256: string) => {
  if (!isSha256Hex(sha256)) {
    throw new Error('A backup object is named by a lowercase hex SHA-256');
  }
  return `${CLOUD_BACKUP_OBJECT_PREFIX}${sha256}`;
};

/** ISO 8601 basic format in UTC, `20260926T030000Z`: sorts by time and needs no escaping. */
export const compactIso = (date: Date) =>
  date
    .toISOString()
    .replaceAll(/[-:]/g, '')
    .replace(/\.\d{3}/, '');

/** The value without trailing slashes; a loop, since `/\/+$/` backtracks on long runs of slashes. */
export const withoutTrailingSlashes = (value: string) => {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') {
    end--;
  }
  return value.slice(0, end);
};

/** The claimed bucket's address, the index key in `cloud_backup_manifest`. */
export const bucketRef = (endpoint: string, bucket: string) => `${withoutTrailingSlashes(endpoint)}/${bucket}`;

/**
 * Short display fingerprint of a key (FNV-1a over its bytes, `ABCD-1234`), the same function the
 * prototype and the browser use, so a key file can be matched to its bucket anywhere. Thirty-two bits
 * of a 256-bit key reveal nothing useful about it.
 */
export const keyFingerprint = (key: Uint8Array) => {
  let hash = 0x81_1c_9d_c5;
  for (const byte of key) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01_00_01_93) >>> 0;
  }
  const hex = hash.toString(16).padStart(8, '0').toUpperCase();
  return `${hex.slice(0, 4)}-${hex.slice(4)}`;
};

/** The bucket key as a recovery code for the recovery kit: `FLRK-XXXX-…` (52 symbols in 13 groups). */
export { recoveryCode } from '@frameleaf/backup-core';

/**
 * A bucket key as an administrator can give it: the key file's JSON, the base64 key, or the recovery
 * kit's code. Anything else, or anything that is not 256 bits, is refused. The value is never echoed.
 */
export const parseBackupKey = (input: string): Buffer => {
  const text = input.trim();
  if (text.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('This is not a Frameleaf backup key file.');
    }
    const file = parsed as { format?: unknown; key?: unknown };
    if (file.format !== CLOUD_BACKUP_KEY_FILE_FORMAT || typeof file.key !== 'string') {
      throw new Error('This is not a Frameleaf backup key file.');
    }
    return parseBackupKey(file.key);
  }

  if (/^flrk[\s-]/i.test(text)) {
    const decoded = parseRecoveryCode(text);
    if (!decoded) {
      throw new Error('This recovery code is not complete. Check it against the recovery kit.');
    }
    return decoded;
  }

  if (/^[\d+/A-Za-z]{43}=$/.test(text)) {
    return Buffer.from(text, 'base64');
  }
  throw new Error('Enter the key file, the key or the recovery code from the recovery kit.');
};

/** The key file an administrator downloads or the server keeps (0600) for the stored key modes. */
export type CloudBackupKeyFile = {
  format: typeof CLOUD_BACKUP_KEY_FILE_FORMAT;
  version: 1;
  algorithm: 'AES-256-GCM';
  instanceId: string;
  bucket: string;
  mode: CloudBackupKeyMode;
  fingerprint: string;
  key: string;
  createdAt: string;
};

export const backupKeyFile = (options: {
  key: Buffer;
  instanceId: string;
  bucket: string;
  mode: CloudBackupKeyMode;
  createdAt: Date;
}): CloudBackupKeyFile => ({
  format: CLOUD_BACKUP_KEY_FILE_FORMAT,
  version: 1,
  algorithm: 'AES-256-GCM',
  instanceId: options.instanceId,
  bucket: options.bucket,
  mode: options.mode,
  fingerprint: keyFingerprint(options.key),
  key: options.key.toString('base64'),
  createdAt: options.createdAt.toISOString(),
});

/** The claim written to the bucket root. It is encrypted like every other object. */
export type CloudBackupMarker = {
  format: typeof CLOUD_BACKUP_MARKER_FORMAT;
  version: 1;
  instanceId: string;
  keyFingerprint: string;
  claimedAt: string;
};

export const parseMarker = (body: Buffer): CloudBackupMarker | null => {
  try {
    const parsed = JSON.parse(body.toString('utf8')) as Partial<CloudBackupMarker>;
    if (parsed.format !== CLOUD_BACKUP_MARKER_FORMAT || typeof parsed.instanceId !== 'string') {
      return null;
    }
    return {
      format: CLOUD_BACKUP_MARKER_FORMAT,
      version: 1,
      instanceId: parsed.instanceId,
      keyFingerprint: typeof parsed.keyFingerprint === 'string' ? parsed.keyFingerprint : '',
      claimedAt: typeof parsed.claimedAt === 'string' ? parsed.claimedAt : '',
    };
  } catch {
    return null;
  }
};

/**
 * The problem with your own bucket's settings, in plain words, or null. The access key is sent with every
 * request, so the storage address must be an HTTPS URL without credentials in it.
 */
export const s3SettingsProblem = (s3: {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}): string | null => {
  let url: URL;
  try {
    url = new URL(s3.endpoint);
  } catch {
    return 'Enter the storage address, for example https://s3.eu-central-2.storage.example.';
  }
  if (url.protocol !== 'https:') {
    return 'Use an HTTPS storage address.';
  }
  if (url.username || url.password || url.search || url.hash) {
    return 'Keep credentials and options out of the storage address.';
  }
  if (
    !/^[\da-z][\d.a-z-]{1,61}[\da-z]$/.test(s3.bucket) ||
    s3.bucket.includes('..') ||
    /^\d+(\.\d+){3}$/.test(s3.bucket)
  ) {
    return 'Bucket names use 3–63 lowercase letters, numbers, dots or hyphens.';
  }
  if (!s3.accessKeyId.trim()) {
    return 'Enter the access key ID.';
  }
  if (!s3.secretAccessKey) {
    return 'Enter the secret access key.';
  }
  return null;
};

/** The signing region: the configured one, else read from a `s3.<region>.` storage address, else us-east-1. */
export const signingRegion = (endpoint: string, configured: string) => {
  if (configured.trim()) {
    return configured.trim();
  }
  try {
    // s3.<region>.…, s3-<region>.…, s3.dualstack.<region>.… and <bucket>.s3.<region>.…
    const match = /(?:^|\.)s3(?:[.-]dualstack)?[.-]([\da-z-]+)\./.exec(new URL(endpoint).hostname);
    if (match && match[1] !== 'amazonaws' && match[1] !== 'dualstack') {
      return match[1];
    }
  } catch {
    // an invalid address is refused elsewhere
  }
  return 'us-east-1';
};

/** One file a manifest records. */
export type CloudBackupManifestFile = {
  role: string;
  path: string;
  /** Where the file sits in its backup (a Cloud Backup catalog always says); absent in a Buddy Backup list. */
  objectKey?: string;
  sha256: string;
  size: number;
  mtime: string | null;
  /**
   * FL-1033: set when the backup stores something other than the file's own bytes. `jxl-jpeg-recon`: a
   * JPEG stored as JPEG XL that turns back into the very same file. `sha256` and `size` above are always
   * the original's; these are what storage holds. Absent in every backup made before this, and for every
   * file stored as it is.
   */
  transform?: 'jxl-jpeg-recon';
  storedSha256?: string;
  storedSize?: number;
};

/** FL-1033: the fields of a catalog file that say its stored bytes are not the file's own, or nothing. */
export const manifestFileTransform = (
  file: Pick<CloudBackupManifestFile, 'transform' | 'storedSha256' | 'storedSize'>,
): Pick<CloudBackupManifestFile, 'transform' | 'storedSha256' | 'storedSize'> =>
  file.transform ? { transform: file.transform, storedSha256: file.storedSha256, storedSize: file.storedSize } : {};

const isoText = z.string().max(64);

/**
 * Manifest v2 (FL-164, cloud-backup.md "Item metadata in the manifest"): the details that live in the
 * database rather than in the file, so a deleted item comes back as it was and a restore can put an
 * item's details back. `faces[].personId` names the person (this server's person group).
 */
export const cloudBackupAssetDetailsSchema = z.object({
  isFavorite: z.boolean(),
  visibility: z.enum(['timeline', 'archive', 'hidden', 'locked']),
  rating: z.number().int().min(-1).max(5).nullable(),
  description: z.string(),
  /** FL-2490: the owner's private note. Absent when there is none, and in older backups. */
  note: z.string().optional(),
  /** The note needed the PIN: it comes back only to an item that needs the PIN too. */
  noteLocked: z.boolean().optional(),
  dateTimeOriginal: isoText.nullable(),
  timeZone: z.string().max(64).nullable(),
  latitude: z.number().min(-90).max(90).nullable(),
  longitude: z.number().min(-180).max(180).nullable(),
  tags: z.array(z.string().min(1)),
  albums: z.array(z.object({ id: z.string().min(1), name: z.string() })),
  faces: z.array(
    z.object({
      personId: z.string().min(1).nullable(),
      box: z.tuple([z.number(), z.number(), z.number(), z.number()]),
      imageWidth: z.number().int().min(0),
      imageHeight: z.number().int().min(0),
      isHidden: z.boolean(),
    }),
  ),
  stack: z.object({ id: z.string().min(1), isPrimary: z.boolean() }).nullable(),
  edits: z.array(z.object({ action: z.string().min(1), parameters: z.record(z.string(), z.unknown()) })),
});
export type CloudBackupAssetDetails = z.infer<typeof cloudBackupAssetDetailsSchema>;

/** What a deleted item's record is made from again (manifest v2). */
const cloudBackupAssetRecordSchema = z.object({
  type: z.string().min(1),
  originalFileName: z.string().min(1),
  fileCreatedAt: isoText,
  fileModifiedAt: isoText,
  localDateTime: isoText,
  duration: z.number().int().min(0).nullable(),
  // FL-738: the item's own checksum. An encrypted Locked original is backed up as ciphertext, so the
  // file's SHA-256 is not the item's; a restore uses this one. Absent in older backups, ignored when malformed.
  checksum: z
    .string()
    .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
    .optional()
    .catch(undefined),
  checksumAlgorithm: z.enum(['sha1', 'sha256']).optional().catch(undefined),
});
export type CloudBackupAssetRecord = z.infer<typeof cloudBackupAssetRecordSchema>;

const RECORDED_CHECKSUM = new Map<unknown, RegExp>([
  ['sha1', /^[0-9a-f]{40}$/],
  ['sha256', /^[0-9a-f]{64}$/],
]);

/** FL-738: an item's recorded checksum as a raw manifest holds it: hex of its algorithm's length, else none. */
export const recordedChecksum = (asset: { checksum?: unknown; checksumAlgorithm?: unknown }) =>
  typeof asset.checksum === 'string' && RECORDED_CHECKSUM.get(asset.checksumAlgorithm)?.test(asset.checksum)
    ? { checksum: asset.checksum, checksumAlgorithm: asset.checksumAlgorithm as 'sha1' | 'sha256' }
    : {};

/**
 * FL-738: a record keeps the item's checksum only for an encrypted Locked original, whose file hash is the
 * ciphertext's. A plain original restores with its own SHA-256, so a stale checksum never comes back.
 */
export const backupRecordFor = (record: CloudBackupAssetRecord, sealed: boolean): CloudBackupAssetRecord => {
  if (sealed) {
    return record;
  }
  const { checksum: _checksum, checksumAlgorithm: _algorithm, ...plain } = record;
  return plain;
};

/**
 * FL-738: the checksum a restored original gives its item: the one the backup recorded for it (an
 * encrypted original), else the file's SHA-256.
 */
export const restoredChecksum = (record: { checksum?: string; checksumAlgorithm?: string } | null, sha256: string) =>
  record?.checksum && record.checksumAlgorithm
    ? {
        checksum: Buffer.from(record.checksum, 'hex'),
        checksumAlgorithm: record.checksumAlgorithm as ChecksumAlgorithm,
      }
    : { checksum: Buffer.from(sha256, 'hex'), checksumAlgorithm: ChecksumAlgorithm.sha256File };

/** An album as the manifest lists it (v2), so a deleted album can be made again. */
export const cloudBackupAlbumSchema = z.object({
  name: z.string(),
  description: z.string(),
  ownerId: z.string().min(1),
  coverAssetId: z.string().min(1).nullable(),
  order: z.enum(['asc', 'desc']),
  sharedUsers: z.array(z.object({ userId: z.string().min(1), role: z.enum(['editor', 'viewer']) })),
});
export type CloudBackupAlbum = z.infer<typeof cloudBackupAlbumSchema>;

/** A person as the manifest lists it (v2), keyed by this server's person id (its person group). */
export const cloudBackupPersonSchema = z.object({
  ownerId: z.string().min(1),
  name: z.string(),
  birthDate: z.string().max(32).nullable(),
  isHidden: z.boolean(),
  isFavorite: z.boolean(),
  /**
   * FL-1643: that owner's date of passing and private notes for the person, when they kept any. Absent in older
   * backups; one this server cannot read is left out and the person still comes back.
   */
  profile: z.custom<BackupPersonProfile>(isBackupPersonProfile).optional().catch(undefined),
});
export type CloudBackupPerson = z.infer<typeof cloudBackupPersonSchema>;

/**
 * FL-2014: key for a person record in a Cloud Backup catalog when more than one owner shares a person group.
 * The first owner's record stays at `personId` for older readers; any other owner's is filed at `ownerId:personId`.
 */
export const cloudBackupPersonKey = (ownerId: string, personId: string) => `${ownerId}:${personId}`;

/**
 * FL-2014: this owner's record of `personId` from a manifest's `people` section, whether filed under
 * `ownerId:personId` (shared person) or `personId` (single owner or older backup). Never returns another owner's.
 */
export const cloudBackupPersonFor = (
  people: Record<string, CloudBackupPerson>,
  ownerId: string,
  personId: string,
): CloudBackupPerson | undefined => {
  const scopedKey = cloudBackupPersonKey(ownerId, personId);
  const scoped = Object.hasOwn(people, scopedKey) ? people[scopedKey] : undefined;
  if (scoped?.ownerId === ownerId) {
    return scoped;
  }
  const legacy = Object.hasOwn(people, personId) ? people[personId] : undefined;
  return legacy?.ownerId === ownerId ? legacy : undefined;
};

/** One item in a manifest: its files, and in v2 its record and details. */
export type CloudBackupManifestAsset = {
  owner: string | null;
  files: CloudBackupManifestFile[];
  details?: CloudBackupAssetDetails;
} & Partial<CloudBackupAssetRecord>;

/**
 * An item's record and details as the manifest reads them back: each part only when it is well formed,
 * so a malformed detail never stops the files from coming back.
 */
export const readManifestAsset = (asset: CloudBackupManifestAsset): CloudBackupManifestAsset => {
  const { owner, files, details, ...rest } = asset as CloudBackupManifestAsset & Record<string, unknown>;
  const record = cloudBackupAssetRecordSchema.safeParse(rest);
  const parsedDetails = details === undefined ? undefined : cloudBackupAssetDetailsSchema.safeParse(details);
  return {
    owner,
    files,
    ...(record.success && record.data),
    ...(parsedDetails?.success && { details: parsedDetails.data }),
  };
};

/** Entries of a keyed manifest section that are well formed; the rest are left out. */
export const readManifestSection = <T>(section: unknown, schema: z.ZodType<T>): Record<string, T> => {
  const read: Record<string, T> = Object.create(null);
  if (!section || typeof section !== 'object' || Array.isArray(section)) {
    return read;
  }
  for (const [id, value] of Object.entries(section)) {
    const parsed = schema.safeParse(value);
    if (parsed.success) {
      read[id] = parsed.data;
    }
  }
  return read;
};

/** The manifest written to `m/<ISO>.json.gz`: asset id → its files, plus profile images and the dump. */
export type CloudBackupManifest = {
  format: typeof CLOUD_BACKUP_MANIFEST_FORMAT;
  version: 1 | 2 | 3 | 4;
  instanceId: string;
  createdAt: string;
  database: { key: string; sha256: string; size: number } | null;
  assets: Record<string, CloudBackupManifestAsset>;
  profiles: Record<string, CloudBackupManifestFile>;
  /**
   * FL-721: each person's Locked key file (`<media>/locked-keys/<userId>.json`) by user id, copied as it
   * is (it is wrapped). Absent when nobody has one, and on manifests from before it.
   */
  lockedKeys?: Record<string, CloudBackupManifestFile>;
  /** v2: every album an item in the manifest belongs to; empty for v1. */
  albums: Record<string, CloudBackupAlbum>;
  /** v2: every person a face in the manifest names; empty for v1. */
  people: Record<string, CloudBackupPerson>;
};

/** What a run has done so far, kept on the `media_operation` row as its result. */
export type CloudBackupRunResult = {
  phase: 'database' | 'reconcile' | 'assets' | 'profiles' | 'manifest' | 'done';
  manifestId: string | null;
  manifestKey: string | null;
  cursor: string | null;
  database: { key: string; sha256: string; size: number } | null;
  uploaded: number;
  skipped: number;
  /** Files that could not be read, and are in the backup as the one before holds them. */
  kept: number;
  /** Files that were gone or could not be read, and are not in the backup. */
  missing: number;
  changed: number;
  /** Of the missing: files this server cannot make again. The clean-up after a scheduled run waits for none. */
  unprotected: number;
  bytesUploaded: number;
  assets: number;
  total: number | null;
  /**
   * FL-721: the people whose Locked key file the run backed up when it started (before the dump and any
   * media), and those key files' key ids (hex). `sealedKeyIds` are the owner key ids (each encrypted file's
   * first recipient, spec §5) of the backed-up encrypted files: each must be in `lockedKeyIds`. A partner
   * copy points at its owner's file, so it needs the owner's key file, never the partner's.
   */
  lockedKeyOwners: string[];
  lockedKeyIds: string[];
  sealedKeyIds: string[];
  /** FL-1676: what storage answered for the stored backup, which its signed record names. */
  stored?: { versionId: string | null; ciphertextSha256: string };
  /** FL-2020: bytes saved across files stored more compactly (`sum(size - storedSize)`). */
  bytesSaved?: number;
};

export const emptyRunResult = (): CloudBackupRunResult => ({
  phase: 'database',
  manifestId: null,
  manifestKey: null,
  cursor: null,
  database: null,
  uploaded: 0,
  skipped: 0,
  kept: 0,
  missing: 0,
  changed: 0,
  unprotected: 0,
  bytesUploaded: 0,
  assets: 0,
  total: null,
  lockedKeyOwners: [],
  lockedKeyIds: [],
  sealedKeyIds: [],
});

const PHASES: ReadonlySet<CloudBackupRunResult['phase']> = new Set([
  'database',
  'reconcile',
  'assets',
  'profiles',
  'manifest',
  'done',
]);

const count = (value: unknown) => {
  const number = Number(value ?? 0);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
};

const ids = (value: unknown) =>
  Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === 'string' && id.length > 0))] : [];

const text = (value: unknown) => (typeof value === 'string' && value.length > 0 ? value : null);

/** A run's recorded result read back; anything missing or malformed starts from the beginning. */
export const parseRunResult = (value: unknown): CloudBackupRunResult => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return emptyRunResult();
  }
  const result = value as Record<string, unknown>;
  const phase = PHASES.has(result.phase as CloudBackupRunResult['phase'])
    ? (result.phase as CloudBackupRunResult['phase'])
    : 'database';
  const database = result.database as Record<string, unknown> | null | undefined;
  const receipt = result.stored as { versionId?: unknown; ciphertextSha256?: unknown } | null | undefined;
  const stored =
    receipt && typeof receipt.ciphertextSha256 === 'string' && /^[\da-f]{64}$/.test(receipt.ciphertextSha256)
      ? { versionId: text(receipt.versionId), ciphertextSha256: receipt.ciphertextSha256 }
      : undefined;
  const databaseKey = database ? text(database.key) : null;
  const databaseHash = database ? text(database.sha256) : null;
  return {
    phase,
    manifestId: text(result.manifestId),
    manifestKey: text(result.manifestKey),
    cursor: text(result.cursor),
    database:
      databaseKey && databaseHash && database
        ? { key: databaseKey, sha256: databaseHash, size: count(database.size) }
        : null,
    uploaded: count(result.uploaded),
    skipped: count(result.skipped),
    kept: count(result.kept),
    missing: count(result.missing),
    changed: count(result.changed),
    // a run stored by an earlier version counted no originals apart
    unprotected: count(result.unprotected ?? result.missing),
    bytesUploaded: count(result.bytesUploaded),
    assets: count(result.assets),
    total: result.total === null || result.total === undefined ? null : count(result.total),
    lockedKeyOwners: ids(result.lockedKeyOwners),
    lockedKeyIds: ids(result.lockedKeyIds),
    sealedKeyIds: ids(result.sealedKeyIds),
    ...(stored && { stored }),
    ...(result.bytesSaved !== undefined && { bytesSaved: count(result.bytesSaved) }),
  };
};

/** Progress as a percentage: the database is the first 5, assets the next 90, the rest the last 5. */
export const runProgress = (result: CloudBackupRunResult) => {
  switch (result.phase) {
    case 'database':
    case 'reconcile': {
      return result.database ? 5 : 0;
    }
    case 'assets': {
      const total = result.total ?? 0;
      return total > 0 ? 5 + Math.min(90, Math.floor((result.assets / total) * 90)) : 5;
    }
    case 'profiles':
    case 'manifest': {
      return 96;
    }
    case 'done': {
      return 100;
    }
  }
};

/** Every restore/preview follows the exact authenticated manifest reference. */
export const manifestFileObjectKey = (file: { sha256: string; objectKey?: string }) =>
  file.objectKey ?? objectKey(file.sha256);
