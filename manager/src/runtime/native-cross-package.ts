import { z } from 'zod';
import type { NativeRecoveryRecord } from './native-recovery.js';

/**
 * The capability this Manager declares (FD-58 / FL-1611): cross-package restore admission when a
 * controller's bootstrap explicitly names earlier packages in `crossPackageRestore`.
 *
 * Owner decision A4 (FL-1611 / FD-58): after a local library carries forward to a newer companion
 * package, Desktop requires the user to take a fresh backup; earlier-package backups do not become
 * restorable in Manager after the move (Desktop leaves `crossPackageRestore` unset, so backups from
 * another package stay refused before any restore operation is created).
 */
export const NATIVE_CROSS_PACKAGE_RESTORE = 'cross-package-restore';

/**
 * The Postgres major this package's database runs. It moves with `NativeCheckpointSchema` and the
 * host-state marker when a second build is pinned.
 */
export const NATIVE_POSTGRES_MAJOR = '19';

/**
 * Set on an admitted cross-package restore that failed before the controller selected anything,
 * with the host seen stopped: the library still runs its own database, and the controller would
 * refuse the same backup on every resume, so the operation must not keep the lock (see holdsLock).
 */
export const CROSS_PACKAGE_RESTORE_RELEASED = 'native-restore-cross-package-released';

/**
 * The earlier packages the installed controller says it can restore from: each by the source
 * revision it was built from and the Postgres major it wrote. Desktop hands this down in the
 * bootstrap (`crossPackageRestore`), from the upgrade paths its signed package declares.
 */
export const NativeRestoreSources = z
  .object({
    sources: z
      .array(
        z
          .object({
            sourceRevision: z.string().regex(/^[a-f0-9]{40}$/),
            postgresMajor: z.string().regex(/^[1-9][0-9]$/),
          })
          .strict(),
      )
      .min(1)
      .max(16),
  })
  .strict();
export type NativeRestoreSources = z.infer<typeof NativeRestoreSources>;

export type CrossPackageAdmission = 'same-package' | 'supported' | 'refused';

const version = (release: string) =>
  /^frameleaf-v(\d+)\.(\d+)\.(\d+)(?:-|$)/
    .exec(release)
    ?.slice(1)
    .map(Number);

/**
 * Whether a verified backup may be restored by this package. The answer is meant to be taken
 * before a restore operation is created, so that a backup this package cannot restore never
 * becomes an operation that fails and holds the single-operation lock.
 *
 * - `same-package`: it was taken by this release and source revision.
 * - `supported`: it was taken by an earlier package; the exact source revision and Postgres
 *   major the backup names are a pair the controller declared it restores from; that major
 *   is not newer than this package's; and the backup's release is strictly older than this
 *   one.
 * - `refused`: everything else, including anything that cannot be ordered. A restore only
 *   ever goes forward.
 *
 * `NativeService` takes this answer when a review is shown and again before the restore
 * operation is created. A `supported` restore that then fails before anything is selected
 * releases the lock (`CROSS_PACKAGE_RESTORE_RELEASED`), so a controller that refuses it cannot
 * keep the library locked.
 */
export function crossPackageRestoreAdmission(
  recovery: NativeRecoveryRecord,
  target: { release: string; sourceRevision: string; postgresMajor: string },
  declared?: NativeRestoreSources,
): CrossPackageAdmission {
  const checkpoint = recovery.checkpoint;
  if (
    recovery.installation.release === target.release &&
    checkpoint.sourceRevision === target.sourceRevision
  )
    return 'same-package';
  const parsed = NativeRestoreSources.safeParse(declared);
  const from = version(recovery.installation.release);
  const to = version(target.release);
  if (!parsed.success || !from || !to) return 'refused';
  const older = from.findIndex((part, index) => part !== to[index]);
  if (older < 0 || from[older]! > to[older]!) return 'refused';
  const major = Number(checkpoint.postgresMajor);
  if (
    checkpoint.sourceRevision === target.sourceRevision ||
    !/^[1-9][0-9]$/.test(target.postgresMajor) ||
    !Number.isInteger(major) ||
    major > Number(target.postgresMajor) ||
    !parsed.data.sources.some(
      (source) =>
        source.sourceRevision === checkpoint.sourceRevision &&
        source.postgresMajor === checkpoint.postgresMajor,
    )
  )
    return 'refused';
  return 'supported';
}
