import { Injectable } from '@nestjs/common';
import * as semver from 'semver';
import type { UpgradeFingerprintState } from 'src/utils/library-fingerprint.js';
import { serverVersion } from 'src/constants.js';
import { OnEvent } from 'src/decorators.js';
import { BootstrapEventPriority, DatabaseExtension, DatabaseLock, VectorIndex } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import {
  UPGRADE_FINGERPRINT_KEY,
  buildLibraryFingerprint,
  hasUpgradeFingerprint,
} from 'src/utils/library-fingerprint.js';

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
