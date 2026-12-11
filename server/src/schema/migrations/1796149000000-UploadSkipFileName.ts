import { Kysely, sql } from 'kysely';

/**
 * FL-1625: the skip list shows each deleted file's name, so the deletion capture keeps it. Old rows keep a
 * null name. The function bodies are frozen here so later changes to the registered function never alter
 * this migration.
 */
const CAPTURE_UP = `
BEGIN
  INSERT INTO asset_backup_deletion ("assetId", "ownerId", "deletedAt", visibility, "wasLocked", checksum, "checksumAlgorithm", "livePhotoVideoId", "evidenceVersion", "modernPrivacyEvidenceUnavailable", "originalFileName")
  VALUES (OLD.id, OLD."ownerId", clock_timestamp(), OLD.visibility::text,
    EXISTS (SELECT 1 FROM asset_lock WHERE "assetId" = OLD.id)
    OR (OLD.visibility::text = 'hidden' AND (
      EXISTS (SELECT 1 FROM asset AS parent JOIN asset_lock ON asset_lock."assetId" = parent.id
        WHERE parent."livePhotoVideoId" = OLD.id AND parent."ownerId" = OLD."ownerId")
      OR EXISTS (SELECT 1 FROM asset_backup_deletion AS parent
        WHERE parent."livePhotoVideoId" = OLD.id AND parent."ownerId" = OLD."ownerId" AND parent."wasLocked")
    )),
    OLD.checksum, OLD."checksumAlgorithm"::text, OLD."livePhotoVideoId", 1, true, OLD."originalFileName")
  ON CONFLICT ("assetId") DO UPDATE SET
    "ownerId" = EXCLUDED."ownerId", "deletedAt" = EXCLUDED."deletedAt", visibility = EXCLUDED.visibility,
    "wasLocked" = EXCLUDED."wasLocked", checksum = EXCLUDED.checksum, "checksumAlgorithm" = EXCLUDED."checksumAlgorithm",
    "livePhotoVideoId" = EXCLUDED."livePhotoVideoId", "evidenceVersion" = EXCLUDED."evidenceVersion",
    "modernPrivacyEvidenceUnavailable" = EXCLUDED."modernPrivacyEvidenceUnavailable",
    "originalFileName" = EXCLUDED."originalFileName";
  RETURN OLD;
END`;

const CAPTURE_DOWN = `
BEGIN
  INSERT INTO asset_backup_deletion ("assetId", "ownerId", "deletedAt", visibility, "wasLocked", checksum, "checksumAlgorithm", "livePhotoVideoId", "evidenceVersion", "modernPrivacyEvidenceUnavailable")
  VALUES (OLD.id, OLD."ownerId", clock_timestamp(), OLD.visibility::text,
    EXISTS (SELECT 1 FROM asset_lock WHERE "assetId" = OLD.id)
    OR (OLD.visibility::text = 'hidden' AND (
      EXISTS (SELECT 1 FROM asset AS parent JOIN asset_lock ON asset_lock."assetId" = parent.id
        WHERE parent."livePhotoVideoId" = OLD.id AND parent."ownerId" = OLD."ownerId")
      OR EXISTS (SELECT 1 FROM asset_backup_deletion AS parent
        WHERE parent."livePhotoVideoId" = OLD.id AND parent."ownerId" = OLD."ownerId" AND parent."wasLocked")
    )),
    OLD.checksum, OLD."checksumAlgorithm"::text, OLD."livePhotoVideoId", 1, true)
  ON CONFLICT ("assetId") DO UPDATE SET
    "ownerId" = EXCLUDED."ownerId", "deletedAt" = EXCLUDED."deletedAt", visibility = EXCLUDED.visibility,
    "wasLocked" = EXCLUDED."wasLocked", checksum = EXCLUDED.checksum, "checksumAlgorithm" = EXCLUDED."checksumAlgorithm",
    "livePhotoVideoId" = EXCLUDED."livePhotoVideoId", "evidenceVersion" = EXCLUDED."evidenceVersion",
    "modernPrivacyEvidenceUnavailable" = EXCLUDED."modernPrivacyEvidenceUnavailable";
  RETURN OLD;
END`;

const replaceCapture = (body: string) =>
  sql.raw(
    `CREATE OR REPLACE FUNCTION public.asset_backup_deletion_capture() RETURNS trigger LANGUAGE plpgsql AS $function$${body}$function$`,
  );

export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE asset_backup_deletion ADD COLUMN "originalFileName" text`.execute(db);
  await replaceCapture(CAPTURE_UP).execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await replaceCapture(CAPTURE_DOWN).execute(db);
  await sql`ALTER TABLE asset_backup_deletion DROP COLUMN "originalFileName"`.execute(db);
}
