/**
 * FL-1643: what an owner keeps about one of their people beyond the person's own row (`person_profile`: the date
 * of passing, private notes, and how much of the dates of birth and passing is known), as Cloud Backup, Buddy
 * Backup and preservation packages carry it: inside that owner's record of the person in Cloud Backup and in
 * preservation packages, and in a section of its own beside the people in a Buddy snapshot, which older servers
 * skip (they refuse a person record with a field they do not know, and the whole snapshot with it).
 *
 * The notes are the owner's alone: a profile only ever travels under the owner it belongs to, and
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

/** A record of a person as formats that keep the profile elsewhere write it. */
export const withoutBackupProfile = <T extends { profile?: unknown }>(person: T): Omit<T, 'profile'> => {
  const copy = { ...person };
  delete copy.profile;
  return copy as Omit<T, 'profile'>;
};

/** Buddy snapshots: owner id, then person id, to that owner's profile of the person. Only people with one. */
export type BackupPersonProfiles = Record<string, Record<string, BackupPersonProfile>>;

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

/** A present section must validate fully, like the rest of a snapshot; older snapshots have none. */
export const readBackupPersonProfiles = (value: unknown): BackupPersonProfiles | undefined => {
  if (value === undefined) {
    return;
  }
  const section = (item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Invalid Buddy person profiles');
    }
    return Object.entries(item);
  };
  for (const [ownerId, people] of section(value)) {
    if (!UUID.test(ownerId)) {
      throw new Error('Invalid Buddy person profile owner');
    }
    for (const [personId, profile] of section(people)) {
      if (!UUID.test(personId) || !isBackupPersonProfile(profile)) {
        throw new Error('Invalid Buddy person profile');
      }
    }
  }
  return value as BackupPersonProfiles;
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
