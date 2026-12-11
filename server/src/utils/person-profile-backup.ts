/**
 * FL-1643: what an owner keeps about one of their people beyond the person's own row (`person_profile`: the date
 * of passing, private notes, and how much of the dates of birth and passing is known), as Cloud Backup, Buddy
 * Backup and preservation packages carry it inside that owner's record of the person.
 *
 * The notes are the owner's alone: a profile only ever travels inside the record of the owner it belongs to, and
 * is only ever put back on that owner's person. Nothing here imports the application, so the offline Buddy reader
 * can check a profile too.
 */

const PRECISIONS = ['month', 'year', 'about'] as const;
type Precision = (typeof PRECISIONS)[number];

/** Far above what the app lets anyone type, so a later, longer limit still restores. */
const NOTES_LIMIT = 65_536;

export type BackupPersonProfile = {
  /** `YYYY-MM-DD` */
  deathDate: string | null;
  notes: string | null;
  /** null is the exact day */
  birthDatePrecision: Precision | null;
  deathDatePrecision: Precision | null;
};

type ProfileRow = {
  deathDate: Date | string | null;
  notes: string | null;
  birthDatePrecision: string | null;
  deathDatePrecision: string | null;
};

const day = (value: unknown) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};
const precision = (value: unknown): value is Precision | null =>
  value === null || PRECISIONS.includes(value as Precision);

/** Whether a backup's `profile` is one this server can put back. */
export const isBackupPersonProfile = (value: unknown): value is BackupPersonProfile => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const profile = value as Record<string, unknown>;
  return (
    (profile.deathDate === null || day(profile.deathDate)) &&
    (profile.notes === null || (typeof profile.notes === 'string' && profile.notes.length <= NOTES_LIMIT)) &&
    precision(profile.birthDatePrecision) &&
    precision(profile.deathDatePrecision)
  );
};

/**
 * A `person_profile` row as a backup carries it, or nothing when the owner kept nothing about the person: a
 * person with no profile is written exactly as before, so a backup without profiles reads on any version.
 */
export const backupPersonProfile = (row: Partial<ProfileRow> | null | undefined): BackupPersonProfile | undefined => {
  if (!row) {
    return;
  }
  const profile: BackupPersonProfile = {
    deathDate: row.deathDate ? new Date(row.deathDate).toISOString().slice(0, 10) : null,
    notes: row.notes || null,
    birthDatePrecision: precision(row.birthDatePrecision) ? row.birthDatePrecision : null,
    deathDatePrecision: precision(row.deathDatePrecision) ? row.deathDatePrecision : null,
  };
  return Object.values(profile).some((value) => value !== null) ? profile : undefined;
};

/** The `person_profile` values a backup's profile puts back; nothing for a backup that has none. */
export const restoredPersonProfile = (profile: unknown): BackupPersonProfile | undefined =>
  isBackupPersonProfile(profile)
    ? {
        deathDate: profile.deathDate,
        notes: profile.notes,
        birthDatePrecision: profile.birthDatePrecision,
        deathDatePrecision: profile.deathDatePrecision,
      }
    : undefined;
