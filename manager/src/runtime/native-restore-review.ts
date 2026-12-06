import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { digest, Refusal, releaseTag } from '../contracts.js';
import type { Backups } from '../backups.js';
import { Store } from '../store.js';
import { NativeInstallationSchema } from './native.js';
import { NativeRecovery, type NativeRecoveryRecord } from './native-recovery.js';
import { readNativeBackupDirectory } from './native-checkpoint-staging.js';

const Context = z
  .object({
    installation: NativeInstallationSchema,
    libraryId: z.string().regex(/^[a-f0-9]{12}$/),
    release: releaseTag,
  })
  .strict();
type Context = z.infer<typeof Context>;
const Prepared = z
  .object({
    id: z.string().uuid(),
    state: z.literal('prepared'),
    snapshot: z.string().regex(/^[a-f0-9]{64}$/),
    expires: z.number().int().nonnegative(),
    contextFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    recovery: NativeRecovery,
  })
  .strict();
const refused = (code: string) => new Refusal(code);

async function privateDirectory(path: string) {
  const value = await lstat(path);
  if (
    path !== resolve(path) ||
    !value.isDirectory() ||
    value.isSymbolicLink() ||
    (await realpath(path)) !== path ||
    (process.platform !== 'win32' && (value.mode & 0o077) !== 0)
  )
    throw refused('native_restore_review_changed');
  return value;
}

/**
 * FL-1770: a prepared review's folder holds the database dump in plain form. Once the review has expired and no
 * unfinished restore names it, nothing can use it any more, so it is removed when the next review is prepared.
 * Only folders whose contents were verified (prepared reviews) are removed; a failed review keeps its evidence.
 */
async function removeExpiredReviews(store: Store, root: string) {
  const open = new Set(
    store
      .history()
      .filter((operation) => operation.kind === 'restore' && operation.state !== 'complete')
      .map((operation) => operation.input.reviewId),
  );
  for (const key of store.keys('native-restore-review:')) {
    const review = Prepared.safeParse(store.get(key));
    if (!review.success || review.data.expires > Date.now() || open.has(review.data.id)) continue;
    await rm(join(root, review.data.id), { recursive: true, force: true });
  }
}

/** Prepares review evidence only. It grants no authority to stop a host or write a database. */
export async function prepareNativeRestoreReview(
  store: Store,
  backups: Pick<Backups, 'restore'>,
  input: Context,
  snapshot: string,
  accepted?: (id: string) => void,
  id: string = randomUUID(),
) {
  const parsed = Context.safeParse(input);
  if (
    !parsed.success ||
    !z.string().uuid().safeParse(id).success ||
    id !== id.toLowerCase() ||
    id === '00000000-0000-0000-0000-000000000000' ||
    !z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .safeParse(snapshot).success ||
    store.get('native-library-id') !== parsed.data.libraryId
  )
    throw refused('native_restore_request_invalid');
  const context = parsed.data;
  await privateDirectory(store.directory);
  const root = join(store.directory, 'native-restore-reviews');
  await mkdir(root, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  const parent = await privateDirectory(root);
  await removeExpiredReviews(store, root);
  const intent = {
    id,
    snapshot,
    expires: Date.now() + 7_200_000,
    contextFingerprint: digest(context),
  };
  const key = `native-restore-review:${id}`;
  if (!store.createOnce(key, { ...intent, state: 'preparing' }))
    throw refused('native_restore_review_changed');
  try {
    accepted?.(id);
    const path = join(root, id);
    await backups.restore(snapshot, path);
    const recovery = await readNativeBackupDirectory(path);
    const fresh = await privateDirectory(root);
    if (
      intent.expires <= Date.now() ||
      fresh.dev !== parent.dev ||
      fresh.ino !== parent.ino ||
      recovery.libraryId !== context.libraryId ||
      store.get('native-library-id') !== context.libraryId
    )
      throw refused('native_restore_review_changed');
    // The short confirmation window begins with verified evidence, not a potentially long readback.
    const review = Prepared.parse({
      ...intent,
      expires: Date.now() + 900_000,
      state: 'prepared',
      recovery,
    });
    store.set(key, review);
    return nativeRestoreReviewStatus(store, context, id);
  } catch {
    // Unknown or changed files are retained with this failed review; never sweep caller-controlled restore contents.
    store.set(key, {
      ...intent,
      state: 'failed',
      error: 'native_restore_verification_failed',
    });
    throw refused('native_restore_verification_failed');
  }
}

/** Display evidence only; restore must still revalidate the actual files before host actions. */
export function nativeRestoreReviewStatus(
  store: Store,
  input: Context,
  id: string,
  /** FD-58: whether a backup taken by another package may still be restored by this one. */
  admitted: (recovery: NativeRecoveryRecord) => boolean = () => false,
) {
  const context = Context.parse(input);
  if (
    !z.string().uuid().safeParse(id).success ||
    store.get('native-library-id') !== context.libraryId
  )
    throw refused('native_restore_review_changed');
  const value = store.get(`native-restore-review:${id}`);
  const prepared = Prepared.safeParse(value);
  const progress = Prepared.omit({ recovery: true })
    .extend({
      state: z.enum(['preparing', 'failed']),
      error: z.literal('native_restore_verification_failed').optional(),
    })
    .strict()
    .safeParse(value);
  const record = prepared.success
    ? prepared.data
    : progress.success
      ? progress.data
      : null;
  if (
    !record ||
    record.id !== id ||
    record.contextFingerprint !== digest(context) ||
    (prepared.success && prepared.data.recovery.libraryId !== context.libraryId)
  )
    throw refused('native_restore_review_changed');
  const base = {
    id,
    snapshot: record.snapshot,
    installationId: context.installation.id,
    expires: record.expires,
  };
  if (record.expires <= Date.now())
    return { ...base, state: 'expired' as const };
  if (!prepared.success)
    return { ...base, state: record.state as 'preparing' | 'failed' };
  const recovery = prepared.data.recovery;
  return {
    ...base,
    state: 'prepared' as const,
    libraryId: recovery.libraryId,
    release: recovery.installation.release,
    targetRelease: context.release,
    createdAt: recovery.createdAt,
    mediaIncluded: false as const,
    requiresRuntimeChange:
      (recovery.installation.release !== context.release ||
        recovery.checkpoint.sourceRevision !==
          context.installation.sourceRevision) &&
      !admitted(recovery),
  };
}

/** Recheck immediately before the later restore operation takes any host action. */
export async function revalidateNativeRestoreReview(
  store: Store,
  input: Context,
  id: string,
) {
  const context = Context.safeParse(input);
  if (!context.success || !z.string().uuid().safeParse(id).success)
    throw refused('native_restore_review_changed');
  const parsed = Prepared.safeParse(store.get(`native-restore-review:${id}`));
  if (
    !parsed.success ||
    parsed.data.id !== id ||
    parsed.data.contextFingerprint !== digest(context.data) ||
    parsed.data.recovery.libraryId !== context.data.libraryId ||
    store.get('native-library-id') !== context.data.libraryId
  )
    throw refused('native_restore_review_changed');
  const review = parsed.data;
  if (review.expires <= Date.now())
    throw refused('native_restore_review_expired');
  try {
    await privateDirectory(store.directory);
    const root = join(store.directory, 'native-restore-reviews');
    await privateDirectory(root);
    const recovery = await readNativeBackupDirectory(join(root, id));
    if (digest(recovery) !== digest(review.recovery))
      throw refused('native_restore_review_changed');
  } catch {
    throw refused('native_restore_review_changed');
  }
  if (review.expires <= Date.now())
    throw refused('native_restore_review_expired');
  if (store.get('native-library-id') !== context.data.libraryId)
    throw refused('native_restore_review_changed');
  return review;
}

export {
  Context as NativeRestoreContextSchema,
  Prepared as NativeRestoreReviewSchema,
};
