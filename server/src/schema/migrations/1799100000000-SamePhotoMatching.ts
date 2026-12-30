import { Kysely, sql } from 'kysely';

/**
 * FL-2467: Library Care found files, part 3: Same Photo?
 * Adds lightweight capture/camera/dimension/name metadata columns on `found_file` for indexed
 * equijoin matching against missing photos, plus `same_photo_decision` for Confirm / Not the same /
 * Confirm all strong matches decisions and their Undo.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE public.found_file
      ADD COLUMN IF NOT EXISTS "dateTimeOriginal" timestamp with time zone,
      ADD COLUMN IF NOT EXISTS "cameraMake" text,
      ADD COLUMN IF NOT EXISTS "cameraModel" text,
      ADD COLUMN IF NOT EXISTS "exifImageWidth" integer,
      ADD COLUMN IF NOT EXISTS "exifImageHeight" integer,
      ADD COLUMN IF NOT EXISTS "normalizedName" text
  `.execute(db);

  await sql`
    UPDATE public.found_file
    SET "normalizedName" = lower(
      regexp_replace(
        regexp_replace("path", '^.*/', ''),
        '(?:\\+[0-9]+|\\s*\\([0-9]+\\))(\\.[^.]+)$',
        '\\1'
      )
    )
    WHERE "normalizedName" IS NULL
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS "found_file_owner_capture_idx"
      ON public.found_file ("ownerId", "dateTimeOriginal")
      WHERE "ownerId" IS NOT NULL AND "dateTimeOriginal" IS NOT NULL
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS "found_file_owner_norm_name_idx"
      ON public.found_file ("ownerId", "normalizedName")
      WHERE "ownerId" IS NOT NULL AND "normalizedName" IS NOT NULL
  `.execute(db);

  await sql`
    CREATE TABLE public.same_photo_decision (
      "id" uuid NOT NULL DEFAULT uuidv7(),
      "ownerId" uuid NOT NULL,
      "assetId" uuid NOT NULL,
      "foundFileId" uuid NOT NULL,
      "decision" text NOT NULL,
      "batchId" uuid,
      "previousPath" text,
      "previousChecksum" bytea,
      "previousChecksumAlgorithm" text,
      "previousOutcome" text,
      "previousReason" text,
      "mergedAssetId" uuid,
      "decidedAt" timestamp with time zone NOT NULL DEFAULT now(),
      "undoneAt" timestamp with time zone,
      CONSTRAINT "same_photo_decision_pkey" PRIMARY KEY ("id"),
      CONSTRAINT "same_photo_decision_ownerId_fkey" FOREIGN KEY ("ownerId")
        REFERENCES public."user" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
      CONSTRAINT "same_photo_decision_assetId_fkey" FOREIGN KEY ("assetId")
        REFERENCES public.asset ("id") ON UPDATE CASCADE ON DELETE CASCADE,
      CONSTRAINT "same_photo_decision_foundFileId_fkey" FOREIGN KEY ("foundFileId")
        REFERENCES public.found_file ("id") ON UPDATE CASCADE ON DELETE CASCADE
    )
  `.execute(db);

  await sql`
    CREATE INDEX "same_photo_decision_owner_active_idx"
      ON public.same_photo_decision ("ownerId", "decidedAt")
      WHERE "undoneAt" IS NULL
  `.execute(db);

  await sql`
    CREATE UNIQUE INDEX "same_photo_decision_pair_active_uq"
      ON public.same_photo_decision ("assetId", "foundFileId")
      WHERE "undoneAt" IS NULL
  `.execute(db);

  await sql`
    CREATE INDEX "same_photo_decision_batch_idx"
      ON public.same_photo_decision ("batchId")
      WHERE "batchId" IS NOT NULL AND "undoneAt" IS NULL
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE IF EXISTS public.same_photo_decision`.execute(db);
  await sql`DROP INDEX IF EXISTS public."found_file_owner_norm_name_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."found_file_owner_capture_idx"`.execute(db);
  await sql`
    ALTER TABLE public.found_file
      DROP COLUMN IF EXISTS "normalizedName",
      DROP COLUMN IF EXISTS "exifImageHeight",
      DROP COLUMN IF EXISTS "exifImageWidth",
      DROP COLUMN IF EXISTS "cameraModel",
      DROP COLUMN IF EXISTS "cameraMake",
      DROP COLUMN IF EXISTS "dateTimeOriginal"
  `.execute(db);
}
