import { createHash } from 'node:crypto';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { BigIntStats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import type { FileIdentity } from 'src/utils/studio-import-publication.js';

export async function syncAncestors(
  leaf: string,
  anchor: string,
  syncDirectory: (path: string) => Promise<void>,
): Promise<void> {
  const inside = relative(anchor, leaf);
  if (
    !isAbsolute(leaf) ||
    !isAbsolute(anchor) ||
    resolve(leaf) !== leaf ||
    resolve(anchor) !== anchor ||
    inside === '..' ||
    inside.startsWith(`..${sep}`) ||
    isAbsolute(inside)
  ) {
    throw new Error('outside_durable_anchor');
  }
  for (let current = leaf; ; current = dirname(current)) {
    await syncDirectory(current);
    if (current === anchor) return;
    if (dirname(current) === current) throw new Error('durable_anchor_missing');
  }
}

/**
 * FL-2211: the SHA-256 of files read before any lock was taken, so a file of up to 2 GB is not read again while
 * the owner's account is locked. Kept for one operation only, because an inode number can be reused.
 */
export type KnownDigests = Map<string, { sha256: string; ctimeNs: bigint }>;

const digestKey = (stat: BigIntStats) => [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(':');

/** The digest of an open file: the known one while the file is the same and unwritten, otherwise read now. */
export async function digestOf(handle: FileHandle, stat: BigIntStats, known?: KnownDigests): Promise<string> {
  const key = digestKey(stat);
  const seen = known?.get(key);
  if (seen && seen.ctimeNs === stat.ctimeNs) {
    return seen.sha256;
  }
  const hash = createHash('sha256');
  for await (const chunk of handle.createReadStream({ autoClose: false, start: 0 })) {
    hash.update(chunk);
  }
  const sha256 = hash.digest('hex');
  const after = await handle.stat({ bigint: true });
  if (after.size === stat.size && after.mtimeNs === stat.mtimeNs && after.ctimeNs === stat.ctimeNs) {
    known?.set(key, { sha256, ctimeNs: stat.ctimeNs });
  }
  return sha256;
}

/**
 * Adding or removing a link moves ctime. Whoever does it passes the file as it was right before and right after, and
 * a digest that was current before stays known. After any other ctime change the file is read again.
 */
export function carryDigest(before: BigIntStats, after: BigIntStats, known?: KnownDigests): void {
  const key = digestKey(before);
  const seen = known?.get(key);
  if (seen && seen.ctimeNs === before.ctimeNs && digestKey(after) === key) {
    known!.set(key, { ...seen, ctimeNs: after.ctimeNs });
  }
}

export function assertSameOwnedInode(stage: FileIdentity, target: FileIdentity): void {
  if (stage.dev !== target.dev || stage.ino !== target.ino || stage.size !== target.size) {
    throw new Error('publication_identity_changed');
  }
}
