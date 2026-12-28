import { Injectable } from '@nestjs/common';
import { setTimeout as sleep } from 'node:timers/promises';
import * as semver from 'semver';
import type { UpgradeFingerprintState } from 'src/utils/library-fingerprint.js';
import { serverVersion } from 'src/constants.js';
import { OnEvent } from 'src/decorators.js';
import { BootstrapEventPriority, DatabaseExtension, DatabaseLock, FrameleafWorker, VectorIndex } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { asHumanReadable } from 'src/utils/bytes.js';
import {
  UPGRADE_FINGERPRINT_KEY,
  buildLibraryFingerprint,
  hasUpgradeFingerprint,
} from 'src/utils/library-fingerprint.js';
import { QUIET_HOURS_FEEDERS } from 'src/utils/overnight.js';
import {
  RECLAIMABLE_TABLES,
  RECLAIM_IMPORT_BUSY_JOBS,
  RECLAIM_LIMITS,
  RECLAIM_SNAPSHOT_POLL_MS,
  type ReclaimLimits,
  isMostlyEmpty,
} from 'src/utils/table-space.js';

const MANAGED_VECTOR_INDEXES = [VectorIndex.Clip, VectorIndex.Face, VectorIndex.VideoMomentFrame];

const assertVersionInRange = (version: string | null | undefined, range: string, message: string): void => {
  if (!version || !semver.satisfies(version, range)) {
    throw new Error(message);
  }
};

@Injectable()
export class DatabaseService extends BaseService {
  @OnEvent({ name: 'AppBootstrap', priority: BootstrapEventPriority.DatabaseService })
  async onBootstrap(): Promise<void> {
    await this.initialize();
  }

  async initialize(options: { allowInactiveImport?: boolean } = {}): Promise<void> {
    await this.verifyPostgresVersion();

    await this.databaseRepository.withLock(DatabaseLock.Migrations, async () => {
      await this.databaseRepository.assertFrameleafDatabase();
      await this.ensureVectorExtension();
      await this.captureUpgradeFingerprint();

      const { skipMigrations } = this.configRepository.getEnv().database;
      if (!skipMigrations) {
        await this.databaseRepository.runMigrations();
      }
      if (!options.allowInactiveImport) {
        await this.databaseRepository.assertImportActivated();
      }

      await this.databaseRepository.reindexVectorsIfNeeded(MANAGED_VECTOR_INDEXES);
    });
  }

  /** FL-2475: after the night's own deletions, never at start-up. */
  @OnEvent({ name: 'NightlyDatabaseCleanup', workers: [FrameleafWorker.Microservices], priority: 1 })
  async onNightlyDatabaseCleanup(): Promise<void> {
    await this.reclaimTableSpace();
  }

  /**
   * FL-2475: returns the space deleted rows left in the busiest tables to the disk, by rebuilding a table that is
   * both large and mostly empty, smallest first so each rebuild frees room for the next. A healthy database stops
   * at the first, cheap look. To a view of the database taken before a rebuild, the rebuilt table looks empty, so
   * it waits for another night while one of the server's own database backups runs (they hold
   * `DatabaseLock.BackupDatabase` shared, and wait for this), while any other session holds such a view, and while
   * an import is busy. A rebuild that fails leaves its table as it was. Returns the tables rebuilt.
   */
  async reclaimTableSpace(limits: ReclaimLimits = RECLAIM_LIMITS): Promise<string[]> {
    const reclaimed: string[] = [];
    const large = (await this.databaseRepository.getTableSpace(RECLAIMABLE_TABLES))
      .filter(({ diskBytes }) => diskBytes >= limits.minBytes)
      .toSorted((a, b) => a.diskBytes - b.diskBytes);
    if (large.length === 0) {
      return reclaimed;
    }
    const counts = await Promise.all(QUIET_HOURS_FEEDERS.map((name) => this.jobRepository.getJobCounts(name)));
    if (counts.reduce((jobs, { active, waiting }) => jobs + active + waiting, 0) > RECLAIM_IMPORT_BUSY_JOBS) {
      this.logger.log('Unused database space is left for another night: an import is busy');
      return reclaimed;
    }
    const held = await this.databaseRepository.holdLock(DatabaseLock.BackupDatabase);
    if (!held) {
      this.logger.log('Unused database space is left for another night: a database backup is running');
      return reclaimed;
    }
    try {
      for (const { table } of large) {
        try {
          // the estimate a busy table carries can be hours old; this samples it, in about a second
          await this.databaseRepository.analyze(table, limits.lockTimeoutMs);
          const [space] = await this.databaseRepository.getTableSpace([table]);
          if (!space || !isMostlyEmpty(space, limits)) {
            continue;
          }
          if (space.invalidIndex) {
            this.logger.warn(
              `The ${table} table is mostly unused space but has an invalid index, so it is not rebuilt`,
            );
            continue;
          }
          const blocked = await this.rebuildBlocker(limits.snapshotWaitMs);
          if (blocked) {
            this.logger.log(`The ${table} table is mostly unused space, left for another night: ${blocked}`);
            return reclaimed;
          }
          await this.databaseRepository.repack(table, limits.lockTimeoutMs);
          // the rebuild is done and stays done, whatever happens to the statistics and the report below
          reclaimed.push(table);
          await this.databaseRepository.analyze(table, limits.lockTimeoutMs);
          const [after] = await this.databaseRepository.getTableSpace([table]);
          this.logger.log(
            `Returned unused space in the ${table} table to the disk: ` +
              `${asHumanReadable(space.diskBytes)} is now ${asHumanReadable(after?.diskBytes ?? 0)}`,
          );
        } catch (error) {
          this.logger.warn(
            reclaimed.includes(table)
              ? `The ${table} table was rebuilt, but its statistics could not be refreshed afterwards: ${error}`
              : `Could not return unused space in the ${table} table to the disk; it is as it was: ${error}`,
          );
        }
      }
    } finally {
      await held.release();
    }
    return reclaimed;
  }

  /**
   * Why no table may be rebuilt now, or null. Ordinary queries hold a view of the database only while they run,
   * so it looks for a moment with none; a backup or a transaction that keeps its view is there at every look.
   */
  private async rebuildBlocker(snapshotWaitMs: number): Promise<string | null> {
    for (let waited = 0; ; waited += RECLAIM_SNAPSHOT_POLL_MS) {
      const { version, slots, visible, snapshots } = await this.databaseRepository.getRepackState();
      if (version < 190_000 || slots < 1) {
        return 'this PostgreSQL server cannot rebuild a table in use (it needs version 19 and max_repack_replication_slots above 0)';
      }
      if (!visible) {
        return 'the database role cannot see what other sessions are doing (it needs pg_read_all_stats)';
      }
      if (snapshots === 0) {
        return null;
      }
      if (waited >= snapshotWaitMs) {
        return 'a backup or another long read is using the database';
      }
      await sleep(RECLAIM_SNAPSHOT_POLL_MS);
    }
  }

  private async verifyPostgresVersion(): Promise<void> {
    const rawVersion = await this.databaseRepository.getPostgresVersion();
    const parsedVersion = semver.coerce(rawVersion);
    const requiredRange = this.databaseRepository.getPostgresVersionRange();
    if (!parsedVersion || !semver.satisfies(parsedVersion, requiredRange)) {
      throw new Error(`Frameleaf requires PostgreSQL 19. Found ${rawVersion}.`);
    }
  }

  private async ensureVectorExtension(): Promise<void> {
    const [vectorStatus] = await this.databaseRepository.getExtensionVersions([DatabaseExtension.Vector]);
    const vectorRange = this.databaseRepository.getExtensionVersionRange(DatabaseExtension.Vector);

    assertVersionInRange(
      vectorStatus.availableVersion,
      vectorRange,
      `Frameleaf requires pgvector ${vectorRange}; available: ${vectorStatus.availableVersion ?? 'none'}.`,
    );

    if (!vectorStatus.installedVersion) {
      await this.databaseRepository.createExtension(DatabaseExtension.Vector);
      return;
    }

    assertVersionInRange(
      vectorStatus.installedVersion,
      vectorRange,
      `Installed pgvector ${vectorStatus.installedVersion} does not satisfy ${vectorRange}.`,
    );
  }

  /**
   * FL-954: captures a pre-migration library fingerprint when starting on a new server version
   * so post-upgrade verification can compare counts. Recorded once per upgrade and strictly
   * non-blocking on error.
   */
  private async captureUpgradeFingerprint(): Promise<void> {
    try {
      const previousVersion = await this.databaseRepository.getRecordedVersion();
      const targetVersion = serverVersion.toString();
      if (!previousVersion || previousVersion === targetVersion) {
        return;
      }

      const existingState = (await this.systemMetadataRepository.get(
        UPGRADE_FINGERPRINT_KEY,
      )) as UpgradeFingerprintState | null;
      if (hasUpgradeFingerprint(existingState, previousVersion, targetVersion)) {
        return;
      }

      const knownRoots = existingState?.roots ?? [];
      const libraryCounts = await this.databaseRepository.getLibraryFingerprintCounts(
        knownRoots.map((entry) => entry.path),
      );
      if (!libraryCounts) {
        return;
      }

      const baselineSnapshot = buildLibraryFingerprint(
        previousVersion,
        new Date().toISOString(),
        libraryCounts,
        // Recorded sentinels were present when saved; post-upgrade checks re-verify them.
        knownRoots.map((entry) => ({ ...entry, state: 'present' as const })),
      );
      await this.systemMetadataRepository.set(UPGRADE_FINGERPRINT_KEY, {
        ...existingState,
        pending: { toVersion: targetVersion, before: baselineSnapshot },
      } satisfies UpgradeFingerprintState);

      this.logger.log(`Kept a library fingerprint of ${previousVersion} before upgrading to ${targetVersion}`);
    } catch (error) {
      this.logger.warn(`Could not keep a library fingerprint before upgrading: ${error}`);
    }
  }
}
