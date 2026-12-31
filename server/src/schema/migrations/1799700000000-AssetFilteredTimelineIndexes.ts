import { Kysely, sql } from 'kysely';

/**
 * Partial indexes for filtered timeline views (Favorites, Archive, Locked), hot Places/EXIF
 * lookups (altitude, city/state/country), and high-traffic unindexed foreign keys referencing
 * `asset` and `person_group`.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE INDEX IF NOT EXISTS "asset_owner_favorite_idx"
    ON public."asset" ("ownerId", "localDateTime")
    WHERE ("isFavorite" = true AND "deletedAt" IS NULL)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "asset_owner_archive_idx"
    ON public."asset" ("ownerId", "localDateTime")
    WHERE (visibility = 'archive'::asset_visibility_enum AND "deletedAt" IS NULL)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "asset_owner_locked_idx"
    ON public."asset" ("ownerId", "localDateTime")
    WHERE (visibility = 'locked'::asset_visibility_enum AND "deletedAt" IS NULL)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "asset_exif_altitude_idx"
    ON public."asset_exif" (altitude DESC, "assetId")
    WHERE (altitude IS NOT NULL)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "asset_exif_city_state_country_idx"
    ON public."asset_exif" (city, state, country, "assetId")
    WHERE (city IS NOT NULL)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "album_folder_version_frontAssetId_idx"
    ON public."album_folder_version" ("frontAssetId")
    WHERE ("frontAssetId" IS NOT NULL)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "speech_checkpoint_assetId_idx"
    ON public."speech_checkpoint" ("assetId")`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "person_merge_candidate_personId_idx"
    ON public."person_merge_candidate" ("personId")`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "person_merge_candidate_suggestionId_idx"
    ON public."person_merge_candidate" ("suggestionId")`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "person_profile_personId_idx"
    ON public."person_profile" ("personId")`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "person_split_candidate_personId_idx"
    ON public."person_split_candidate" ("personId")`.execute(db);
}

/** Drops the filtered-timeline, EXIF, and foreign-key indexes; queries still work via existing scans. */
export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS public."asset_owner_favorite_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."asset_owner_archive_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."asset_owner_locked_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."asset_exif_altitude_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."asset_exif_city_state_country_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."album_folder_version_frontAssetId_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."speech_checkpoint_assetId_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."person_merge_candidate_personId_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."person_merge_candidate_suggestionId_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."person_profile_personId_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."person_split_candidate_personId_idx"`.execute(db);
}
