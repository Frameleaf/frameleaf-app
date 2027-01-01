import { Kysely, sql } from 'kysely';

/**
 * FL-2529: adds missing composite, partial, GiST, and GIN trigram indexes identified across
 * timeline, search, feed, notifications, places/outlines, people/pets, speech, boards,
 * same-photo, and integrity hot paths, and drops the unused `asset_owner_locked_idx`
 * (locks are stored in `asset_lock`, never `visibility = 'locked'`).
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS public."asset_owner_locked_idx"`.execute(db);

  // Core asset timeline / search / recently-added partial composite indexes
  await sql`CREATE INDEX IF NOT EXISTS "asset_owner_timeline_local_dt_idx"
    ON public."asset" ("ownerId", "localDateTime" DESC, id DESC)
    WHERE (visibility = 'timeline'::asset_visibility_enum AND "deletedAt" IS NULL)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "asset_owner_active_file_created_idx"
    ON public."asset" ("ownerId", "fileCreatedAt" DESC, id DESC)
    WHERE ("deletedAt" IS NULL AND visibility <> 'hidden'::asset_visibility_enum)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "asset_owner_created_at_idx"
    ON public."asset" ("ownerId", "createdAt" DESC, "originalFileName" DESC, id DESC)
    WHERE ("deletedAt" IS NULL)`.execute(db);

  // Feed, notifications, albums & shared-space ordering indexes
  await sql`CREATE INDEX IF NOT EXISTS "album_asset_albumId_createdAt_idx"
    ON public."album_asset" ("albumId", "createdAt" DESC, "assetId")`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "asset_origin_ownerId_createdAt_idx"
    ON public."asset_origin" ("ownerId", "createdAt" DESC)
    WHERE ("partnerSharedById" IS NOT NULL)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "activity_albumId_createdAt_idx"
    ON public."activity" ("albumId", "createdAt" DESC)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "notification_userId_active_createdAt_idx"
    ON public."notification" ("userId", "createdAt" DESC)
    WHERE ("deletedAt" IS NULL)`.execute(db);

  // Places, outlines, communities & localized place search indexes
  await sql`CREATE INDEX IF NOT EXISTS "landmark_area_box_gist_idx"
    ON public."landmark_area" USING gist (box(area))`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "idx_geodata_community_name"
    ON public."geodata_community" USING gin (f_unaccent(name::text) gin_trgm_ops)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "idx_geodata_community_alternate_names"
    ON public."geodata_community" USING gin (f_unaccent("alternateNames"::text) gin_trgm_ops)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "idx_geodata_place_name_name"
    ON public."geodata_place_name" USING gin (f_unaccent(name::text) gin_trgm_ops)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "geodata_place_name_lang_idx"
    ON public."geodata_place_name" (lang)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "asset_community_name_assetId_idx"
    ON public."asset_community" (name, "assetId")`.execute(db);

  // Search, Documents, Best Photos, People, Pets, Speech, Boards, Same-Photo & Integrity indexes
  await sql`CREATE INDEX IF NOT EXISTS "speech_transcript_completedAt_idx"
    ON public."speech_transcript" ("completedAt")
    WHERE ("completedAt" IS NOT NULL)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "asset_metadata_boards_library_idx"
    ON public."asset_metadata" ("assetId")
    WHERE (key = 'boards-library')`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "user_metadata_key_idx"
    ON public."user_metadata" (key)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "same_photo_decision_foundFileId_idx"
    ON public."same_photo_decision" ("foundFileId")`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "same_photo_decision_assetId_idx"
    ON public."same_photo_decision" ("assetId")`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "same_photo_decision_ownerId_idx"
    ON public."same_photo_decision" ("ownerId")`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "person_relationship_ownerId_personGroupId_idx"
    ON public."person_relationship" ("ownerId", "personGroupId")`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "ocr_search_nonempty_assetId_idx"
    ON public."ocr_search" ("assetId")
    WHERE (text <> '')`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "integrity_report_type_id_idx"
    ON public."integrity_report" (type, id DESC)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "asset_best_photo_score_owner_score_desc_idx"
    ON public."asset_best_photo_score" ("ownerId", score DESC, "assetId")`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "pet_observation_confirmed_petId_assetId_idx"
    ON public."pet_observation" ("petId", "assetId")
    WHERE (state = 'confirmed')`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "person_merge_candidate_ownerId_distance_idx"
    ON public."person_merge_candidate" ("ownerId", distance)`.execute(db);
}

/** Drops the FL-2529 performance indexes and restores the prior locked index definition. */
export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS public."person_merge_candidate_ownerId_distance_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."pet_observation_confirmed_petId_assetId_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."asset_best_photo_score_owner_score_desc_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."integrity_report_type_id_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."ocr_search_nonempty_assetId_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."person_relationship_ownerId_personGroupId_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."same_photo_decision_ownerId_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."same_photo_decision_assetId_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."same_photo_decision_foundFileId_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."user_metadata_key_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."asset_metadata_boards_library_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."speech_transcript_completedAt_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."asset_community_name_assetId_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."geodata_place_name_lang_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."idx_geodata_place_name_name"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."idx_geodata_community_alternate_names"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."idx_geodata_community_name"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."landmark_area_box_gist_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."notification_userId_active_createdAt_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."activity_albumId_createdAt_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."asset_origin_ownerId_createdAt_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."album_asset_albumId_createdAt_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."asset_owner_created_at_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."asset_owner_active_file_created_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."asset_owner_timeline_local_dt_idx"`.execute(db);

  await sql`CREATE INDEX IF NOT EXISTS "asset_owner_locked_idx"
    ON public."asset" ("ownerId", "localDateTime")
    WHERE (visibility = 'locked'::asset_visibility_enum AND "deletedAt" IS NULL)`.execute(db);
}
