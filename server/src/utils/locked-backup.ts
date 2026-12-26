import { type LockedKeyFile, isKeyFileFormat, isLockedFile, keyId, readHeader } from '@frameleaf/locked-crypto';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { LockedEncryptionRepository } from 'src/repositories/locked-encryption.repository.js';

/**
 * FL-721 (spec §9): what Cloud Backup and Buddy Backup do for Locked encryption. Both copy encrypted
 * files as they are and never decrypt; they also copy each person's key file
 * (`<media root>/locked-keys/<userId>.json`), which every secret needs to open anything. The key file
 * is wrapped, but it is still treated as a secret: its path and content are never logged.
 */

/** The manifest role (and the backup entry role) of a Locked key file. */
export const LOCKED_KEY_BACKUP_ROLE = 'locked-key';

const KEY_FOLDER = 'locked-keys';
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
/**
 * `<name>.<uuid>.fllk.tmp` (and the older `<name>.fllk.tmp`), as a seal, unseal or rewrap writes it beside
 * the file it replaces (spec §7.1); group 1 is that file's name. The one matcher for these temporary
 * files: the backups' pre-flight and the start-up sweep (`LockedSealService.removeStaleTemp`) share it.
 */
export const LOCKED_TEMP_NAME = /^(.+?)(?:\.[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})?\.fllk\.tmp$/;

/** What `.<uuid>.fllk.tmp` adds to a file's name, and the longest name file systems take, both in bytes. */
const LOCKED_TEMP_ENDING_BYTES = 46;
const MAX_NAME_BYTES = 255;

/** The name a file's temporary file starts with, group 1 of `LOCKED_TEMP_NAME`: its own, or a hash when it is too long. */
export const lockedTempBase = (name: string) =>
  Buffer.byteLength(name) + LOCKED_TEMP_ENDING_BYTES <= MAX_NAME_BYTES
    ? name
    : `long-${createHash('sha256').update(name).digest('hex')}`;

/** A new temporary file beside `path`, as `LOCKED_TEMP_NAME` finds it. */
export const lockedTempPath = (path: string) =>
  join(dirname(path), `${lockedTempBase(basename(path))}.${randomUUID()}.fllk.tmp`);

const isMissing = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException)?.code ?? '');

export const isLockedKeyUserId = (userId: string) => UUID.test(userId);

/** Where a person's key file lives under a media root; null for anything that is not a user id. */
export const lockedKeyFilePath = (mediaLocation: string, userId: string) =>
  isLockedKeyUserId(userId) ? join(mediaLocation, KEY_FOLDER, `${userId}.json`) : null;

/** Every person's key file under the media root: `<userId>.json` only, never a temporary file. */
export async function lockedKeyBackupFiles(mediaLocation: string): Promise<Array<{ userId: string; path: string }>> {
  let names: string[];
  try {
    names = await fs.readdir(join(mediaLocation, KEY_FOLDER));
  } catch (error) {
    if (isMissing(error)) {
      return [];
    }
    throw error;
  }
  return names
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.slice(0, -'.json'.length))
    .filter((userId) => isLockedKeyUserId(userId))
    .toSorted()
    .map((userId) => ({ userId, path: lockedKeyFilePath(mediaLocation, userId)! }));
}

/** The people who have a key file, so may have a file being sealed or unsealed now. */
export const lockedKeyOwners = async (mediaLocation: string) =>
  new Set((await lockedKeyBackupFiles(mediaLocation)).map(({ userId }) => userId));

/**
 * The paths that have a `.fllk.tmp` sibling: a seal, unseal or rewrap is writing their replacement
 * now, and renames it over them when done. A backup leaves them for its next run. Each folder is read
 * once, however many of the paths it holds.
 */
export async function pathsBeingReplaced(paths: Iterable<string>): Promise<Set<string>> {
  const folders = new Map<string, Map<string, string>>();
  for (const path of paths) {
    const folder = dirname(path);
    const names = folders.get(folder) ?? new Map<string, string>();
    names.set(lockedTempBase(basename(path)), path);
    folders.set(folder, names);
  }
  const busy = new Set<string>();
  for (const [folder, names] of folders) {
    let entries: string[];
    try {
      entries = await fs.readdir(folder);
    } catch (error) {
      if (isMissing(error)) {
        continue;
      }
      throw error;
    }
    for (const entry of entries) {
      const path = names.get(LOCKED_TEMP_NAME.exec(entry)?.[1] ?? '');
      if (path) {
        busy.add(path);
      }
    }
  }
  return busy;
}

/**
 * FL-721: the key id (hex) of the person an encrypted file belongs to: its first recipient, always the
 * owner (spec §5). A partner copy points at its owner's file, so this names the owner, never the partner
 * whose asset row lists the path. Null when the file is not encrypted (or cannot be read as such).
 */
export async function lockedFileOwnerKeyId(path: string): Promise<string | null> {
  if (!(await isLockedFile(path).catch(() => false))) {
    return null;
  }
  const { keyIds } = await readHeader(path);
  return keyIds[0]?.toString('hex') ?? null;
}

/**
 * The owner key id a backup records for an encrypted file whose header cannot be read: no key file can be
 * shown to open it, so the run treats it as keyless and fails safe, never as a plain file.
 */
export const unreadableLockedKeyId = (path: string) => `unreadable:${path}`;

/**
 * FL-721: the owner key id (hex) of an encrypted file, as a backup records it; null only for a file that is
 * not encrypted. An encrypted file whose header cannot be read gets `unreadableLockedKeyId`.
 */
export async function sealedFileOwnerKeyId(path: string): Promise<string | null> {
  if (!(await isLockedFile(path).catch(() => false))) {
    return null;
  }
  return sealedOwnerKeyIdOrUnreadable(path);
}

/**
 * The owner key id of a file already known to start like an encrypted one. Only a header that does not
 * parse makes it `unreadableLockedKeyId` (reported, FL-1500). A filesystem error (the drive went away, the
 * file was replaced mid-run) says nothing about the header, so it is thrown and the run fails safe rather
 * than skip the missing-key check for a file that may well be sealed.
 */
export async function sealedOwnerKeyIdOrUnreadable(path: string): Promise<string> {
  try {
    const { keyIds } = await readHeader(path);
    return keyIds[0]?.toString('hex') ?? unreadableLockedKeyId(path);
  } catch (error) {
    if (typeof (error as NodeJS.ErrnoException | null)?.code === 'string') {
      throw error;
    }
    return unreadableLockedKeyId(path);
  }
}

/**
 * FL-721: which of the owner key ids a backup's encrypted files need have no key file in that backup.
 * `keyless` fails the run: a key file that is live now but was not captured when the run started (the
 * encryption changed during it). `unreadable` (FL-1500) is only reported: the paths of files that start
 * like an encrypted file but whose header cannot be read. No key file could open such a file, so failing
 * the run would only stop every backup for everyone over one damaged (or oddly named plain) file; it is
 * backed up as it is. `older` is only reported: a key
 * id that matches no live key file belongs to an item restored under an older key (spec §9), which no
 * backup could ever capture a key file for. Live key files are read only when some id is missing.
 */
export async function lockedKeyGaps(
  sealedKeyIds: Iterable<string>,
  capturedKeyIds: ReadonlySet<string>,
  mediaLocation: string,
): Promise<{ keyless: string[]; older: string[]; unreadable: string[] }> {
  const prefix = unreadableLockedKeyId('');
  const ids = [...new Set(sealedKeyIds)];
  const unreadable = ids.filter((id) => id.startsWith(prefix)).map((id) => id.slice(prefix.length));
  const missing = ids.filter((id) => !id.startsWith(prefix) && !capturedKeyIds.has(id));
  if (missing.length === 0) {
    return { keyless: [], older: [], unreadable };
  }
  const live = await liveLockedKeyIds(mediaLocation);
  const keyless = missing.filter((id) => live.has(id));
  return { keyless, older: missing.filter((id) => !live.has(id)), unreadable };
}

/** The key id (hex) of this person's key file at `path`; null when it is missing, unreadable or someone else's. */
export async function lockedKeyFileKeyId(path: string, userId: string): Promise<string | null> {
  const file = await readLockedKeyFile(path, userId);
  try {
    return file ? keyId(Buffer.from(file.publicKey, 'base64')).toString('hex') : null;
  } catch {
    // a public key that is not one opens nothing
    return null;
  }
}

/** The key id (hex) of every live key file under the media root. */
export async function liveLockedKeyIds(mediaLocation: string): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const { userId, path } of await lockedKeyBackupFiles(mediaLocation)) {
    const id = await lockedKeyFileKeyId(path, userId);
    if (id) {
      ids.add(id);
    }
  }
  return ids;
}

/**
 * Whether `path` is an encrypted file that no key file on this server opens for its owner: its owner (the
 * first recipient, spec §5) has no key file here, or a newer one (they turned encryption off and on again
 * since the backup). The key id comes from the public key, so no secret is needed to tell. The owner is
 * read from the file, never from the asset row: a partner copy's row names the partner.
 */
export async function isEncryptedWithOlderKey(path: string, liveKeyIds: ReadonlySet<string>): Promise<boolean> {
  const owner = await lockedFileOwnerKeyId(path);
  return owner !== null && !liveKeyIds.has(owner);
}

/** A key file (format 1 or 2) for this person at `path`; null when it is missing, unreadable or someone else's. */
export async function readLockedKeyFile(path: string, userId: string): Promise<LockedKeyFile | null> {
  try {
    const file = JSON.parse(await fs.readFile(path, 'utf8')) as Partial<LockedKeyFile> | null;
    return file && isKeyFileFormat(file.format) && file.userId === userId && typeof file.publicKey === 'string'
      ? (file as LockedKeyFile)
      : null;
  } catch {
    return null;
  }
}

/** The `locked_encryption` calls `matchLockedEncryptionRow` makes. */
type LockedEncryptionRows = Pick<LockedEncryptionRepository, 'get' | 'create' | 'update'>;

/**
 * FL-721: makes a person's `locked_encryption` row agree with their live key file, the source of truth
 * (spec §4.2), after a restore put a key file back, or kept the live one while the database came back
 * from a backup. A row in the other mode follows the key file; its status, ask-again choice and dates
 * are kept.
 *
 * A missing row is made only with `create` (a restore just made this key file live) and only for a key
 * file that has a recovery wrap. Turning encryption off can keep a PIN-only key pair for partner shares
 * (spec §6.2), with no row: that is off, and stays off.
 */
export async function matchLockedEncryptionRow(
  rows: LockedEncryptionRows,
  file: Pick<LockedKeyFile, 'userId' | 'mode' | 'encrypting' | 'wraps' | 'createdAt' | 'updatedAt'>,
  options: { create: boolean },
): Promise<'created' | 'updated' | 'unchanged'> {
  const row = await rows.get(file.userId);
  if (!row) {
    if (!options.create || file.wraps.every(({ kind }) => kind !== 'recovery')) {
      return 'unchanged';
    }
    await rows.create({
      userId: file.userId,
      mode: file.mode,
      status: file.encrypting ? 'encrypting' : 'on',
      // the key file does not say when its recovery wrap was made; it is no older than the last change
      recoveryKeyCreatedAt: new Date(file.updatedAt),
      enabledAt: new Date(file.createdAt),
    });
    return 'created';
  }
  if (row.mode !== file.mode) {
    await rows.update(file.userId, { mode: file.mode });
    return 'updated';
  }
  return 'unchanged';
}
