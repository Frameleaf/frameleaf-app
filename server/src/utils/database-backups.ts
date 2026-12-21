import { DateTime } from 'luxon';

export const CLOUD_BACKUP_DUMP_PREFIX = 'cloud-backup-';
export const PRE_UPGRADE_BACKUP_LABEL = 'pre-upgrade';

const VALID_BACKUP_PATTERN = /^[\d\w-.]+\.sql(?:\.gz)?$/;
const LEGACY_ROUTINE_PATTERN = /^frameleaf-db-backup-\d+\.sql\.gz$/;
const CURRENT_ROUTINE_PATTERN =
  /^frameleaf-db-backup-\d{8}T\d{6}(?:-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})?-v.*-pg.*\.sql\.gz$/;
const FAILED_BACKUP_PATTERN = /^frameleaf-db-backup-.*\.sql\.gz\.tmp$/;
const PRE_UPGRADE_PATTERN = /^frameleaf-db-backup-\d{8}T\d{6}-pre-upgrade-v.*-pg.*\.sql\.gz$/;
const DUMP_NAME_PATTERN = /^frameleaf-db-backup-.+\.sql\.gz$/;
const CURRENT_TIMESTAMP_PATTERN = /^frameleaf-db-backup-(\d{8}T\d{6})-/;
const LEGACY_EPOCH_PATTERN = /^frameleaf-db-backup-(\d{13})\.sql\.gz$/;
const VERSION_SEGMENT_PATTERN = /-v(.*)-/;

export function isValidDatabaseBackupName(filename: string): RegExpMatchArray | null {
  return filename.match(VALID_BACKUP_PATTERN);
}

export function isValidDatabaseRoutineBackupName(filename: string): RegExpMatchArray | null {
  return filename.match(LEGACY_ROUTINE_PATTERN) || filename.match(CURRENT_ROUTINE_PATTERN);
}

export function isCloudBackupDumpName(filename: string): boolean {
  return filename.startsWith(`${CLOUD_BACKUP_DUMP_PREFIX}frameleaf-db-backup-`);
}

export function isFailedDatabaseBackupName(filename: string): RegExpMatchArray | null {
  return filename.match(FAILED_BACKUP_PATTERN);
}

export function isPreUpgradeBackupName(filename: string): boolean {
  return PRE_UPGRADE_PATTERN.test(filename);
}

export function isDatabaseBackupDumpName(filename: string): boolean {
  return DUMP_NAME_PATTERN.test(filename);
}

export function getDatabaseBackupTime(filename: string): DateTime | null {
  const formattedMatch = CURRENT_TIMESTAMP_PATTERN.exec(filename)?.[1];
  if (formattedMatch) {
    const parsed = DateTime.fromFormat(formattedMatch, "yyyyLLdd'T'HHmmss");
    return parsed.isValid ? parsed : null;
  }

  const millisMatch = LEGACY_EPOCH_PATTERN.exec(filename)?.[1];
  if (millisMatch) {
    const parsed = DateTime.fromMillis(Number(millisMatch));
    return parsed.isValid ? parsed : null;
  }

  return null;
}

export function findDatabaseBackupVersion(filename: string): string | undefined {
  return VERSION_SEGMENT_PATTERN.exec(filename)?.[1];
}

export class UnsupportedPostgresError extends Error {
  constructor(databaseVersion: string) {
    super(`Unsupported PostgreSQL version: ${databaseVersion}`);
  }
}
