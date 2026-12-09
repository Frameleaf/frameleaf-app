import { Kysely, sql } from 'kysely';

/**
 * Schema, trigger, and index optimizations for large (100k–1M+ photo) libraries:
 * - Short-circuit `connect_event_asset_ready()` on already-ready assets (before taking `FOR NO KEY UPDATE` on `asset`)
 *   and on empty `asset_file.path`; scope `connect_event_metadata_ready` and `connect_event_asset_file_ready` triggers
 *   to the exact columns they inspect.
 * - Avoid per-event speculative `INSERT ... ON CONFLICT DO NOTHING` on `connect_event_stream` in `connect_event_append()`
 *   and `connect_event_album_added()` (lock existing stream row first, insert only on first event for an owner).
 * - Skip the no-op `DELETE FROM asset_landmark` on `INSERT` in `asset_exif_landmark_match()`, and scope
 *   `asset_exif_landmark_match_update` to `UPDATE OF latitude, longitude`.
 * - Add compact partial indexes for Trash (`asset_owner_deleted_at_idx`, `asset_status_non_active_idx`), rectangular map
 *   viewports (`asset_exif_lat_lon_idx`), queue hold reconciliation (`job_run_holds_dirty_idx`), and FK indexes on
 *   `"producerAdmissionKey"` across `smart_search`, `smart_search_description`, and `video_moment_frame_embedding`.
 * - Drop strictly prefix-redundant indexes (`asset_file_assetId_idx`, `album_asset_albumId_idx`,
 *   `tag_asset_assetId_tagId_idx`, `tag_asset_assetId_idx`, `asset_ownerId_idx`).
 * - Partialize NULL-heavy indexes (`asset_duplicateId_idx`, `asset_stackId_idx`, `asset_livePhotoVideoId_idx`,
 *   `asset_physicalOriginalFileId_idx`, `asset_face_correctedAt_idx`, `IDX_asset_exif_gist_earthcoord`).
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql
    .raw(
      `CREATE OR REPLACE FUNCTION public.connect_event_append(p_owner uuid, p_source text, p_event text, p_asset uuid, p_album uuid, p_version uuid, p_format text) RETURNS void LANGUAGE plpgsql AS $function$${CONNECT_EVENT_APPEND_UP}$function$`,
    )
    .execute(db);
  await sql
    .raw(
      `CREATE OR REPLACE FUNCTION public.connect_event_asset_ready() RETURNS trigger LANGUAGE plpgsql AS $function$${CONNECT_EVENT_ASSET_READY_UP}$function$`,
    )
    .execute(db);
  await sql
    .raw(
      `CREATE OR REPLACE FUNCTION public.connect_event_album_added() RETURNS trigger LANGUAGE plpgsql AS $function$${CONNECT_EVENT_ALBUM_ADDED_UP}$function$`,
    )
    .execute(db);
  await sql
    .raw(
      `CREATE OR REPLACE FUNCTION public.asset_exif_landmark_match() RETURNS trigger LANGUAGE plpgsql AS $function$${LANDMARK_MATCH_UP}$function$`,
    )
    .execute(db);

  await sql`DROP TRIGGER IF EXISTS connect_event_metadata_ready ON public.asset_job_status`.execute(db);
  await sql`CREATE TRIGGER connect_event_metadata_ready AFTER INSERT OR UPDATE OF "metadataExtractedAt" ON public.asset_job_status FOR EACH ROW EXECUTE FUNCTION connect_event_asset_ready()`.execute(
    db,
  );

  await sql`DROP TRIGGER IF EXISTS connect_event_asset_file_ready ON public.asset_file`.execute(db);
  await sql`CREATE TRIGGER connect_event_asset_file_ready AFTER INSERT OR UPDATE OF "assetId", type, path, "isEdited" ON public.asset_file FOR EACH ROW EXECUTE FUNCTION connect_event_asset_ready()`.execute(
    db,
  );

  await sql`DROP TRIGGER IF EXISTS asset_exif_landmark_match_update ON public.asset_exif`.execute(db);
  await sql`CREATE TRIGGER asset_exif_landmark_match_update AFTER UPDATE OF latitude, longitude ON public.asset_exif FOR EACH ROW EXECUTE FUNCTION asset_exif_landmark_match()`.execute(
    db,
  );

  await sql`CREATE INDEX IF NOT EXISTS asset_owner_deleted_at_idx ON public.asset USING btree ("ownerId", "deletedAt", id) WHERE ("deletedAt" IS NOT NULL)`.execute(
    db,
  );
  await sql`CREATE INDEX IF NOT EXISTS asset_status_non_active_idx ON public.asset USING btree (status, "ownerId", id) WHERE (status <> 'active'::assets_status_enum)`.execute(
    db,
  );
  await sql`CREATE INDEX IF NOT EXISTS asset_exif_lat_lon_idx ON public.asset_exif USING btree (latitude, longitude, "assetId") WHERE ((latitude IS NOT NULL) AND (longitude IS NOT NULL))`.execute(
    db,
  );
  await sql`CREATE INDEX IF NOT EXISTS smart_search_producer_admission_key_idx ON public.smart_search USING btree ("producerAdmissionKey")`.execute(
    db,
  );
  await sql`CREATE INDEX IF NOT EXISTS smart_search_description_producer_admission_key_idx ON public.smart_search_description USING btree ("producerAdmissionKey")`.execute(
    db,
  );
  await sql`CREATE INDEX IF NOT EXISTS video_moment_frame_embedding_producer_admission_key_idx ON public.video_moment_frame_embedding USING btree ("producerAdmissionKey")`.execute(
    db,
  );
  await sql`CREATE INDEX IF NOT EXISTS job_run_holds_dirty_idx ON public.job_run USING btree ("createdAt", id) WHERE ((selection ->> 'holdsDirty'::text) = 'true'::text)`.execute(
    db,
  );

  await sql`DROP INDEX IF EXISTS public."asset_file_assetId_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."album_asset_albumId_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."tag_asset_assetId_tagId_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."tag_asset_assetId_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."asset_ownerId_idx"`.execute(db);

  await sql`DROP INDEX IF EXISTS public."asset_duplicateId_idx"`.execute(db);
  await sql`CREATE INDEX "asset_duplicateId_idx" ON public.asset USING btree ("duplicateId") WHERE ("duplicateId" IS NOT NULL)`.execute(
    db,
  );
  await sql`DROP INDEX IF EXISTS public."asset_stackId_idx"`.execute(db);
  await sql`CREATE INDEX "asset_stackId_idx" ON public.asset USING btree ("stackId") WHERE ("stackId" IS NOT NULL)`.execute(
    db,
  );
  await sql`DROP INDEX IF EXISTS public."asset_livePhotoVideoId_idx"`.execute(db);
  await sql`CREATE INDEX "asset_livePhotoVideoId_idx" ON public.asset USING btree ("livePhotoVideoId") WHERE ("livePhotoVideoId" IS NOT NULL)`.execute(
    db,
  );
  await sql`DROP INDEX IF EXISTS public."asset_physicalOriginalFileId_idx"`.execute(db);
  await sql`CREATE INDEX "asset_physicalOriginalFileId_idx" ON public.asset USING btree ("physicalOriginalFileId") WHERE ("physicalOriginalFileId" IS NOT NULL)`.execute(
    db,
  );
  await sql`DROP INDEX IF EXISTS public."asset_face_correctedAt_idx"`.execute(db);
  await sql`CREATE INDEX "asset_face_correctedAt_idx" ON public.asset_face USING btree ("correctedAt") WHERE ("correctedAt" IS NOT NULL)`.execute(
    db,
  );
  await sql`DROP INDEX IF EXISTS public."IDX_asset_exif_gist_earthcoord"`.execute(db);
  await sql`CREATE INDEX "IDX_asset_exif_gist_earthcoord" ON public.asset_exif USING gist (ll_to_earth_public(latitude, longitude)) WHERE ((latitude IS NOT NULL) AND (longitude IS NOT NULL))`.execute(
    db,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS public."IDX_asset_exif_gist_earthcoord"`.execute(db);
  await sql`CREATE INDEX "IDX_asset_exif_gist_earthcoord" ON public.asset_exif USING gist (ll_to_earth_public(latitude, longitude))`.execute(
    db,
  );
  await sql`DROP INDEX IF EXISTS public."asset_face_correctedAt_idx"`.execute(db);
  await sql`CREATE INDEX "asset_face_correctedAt_idx" ON public.asset_face USING btree ("correctedAt")`.execute(db);
  await sql`DROP INDEX IF EXISTS public."asset_physicalOriginalFileId_idx"`.execute(db);
  await sql`CREATE INDEX "asset_physicalOriginalFileId_idx" ON public.asset USING btree ("physicalOriginalFileId")`.execute(
    db,
  );
  await sql`DROP INDEX IF EXISTS public."asset_livePhotoVideoId_idx"`.execute(db);
  await sql`CREATE INDEX "asset_livePhotoVideoId_idx" ON public.asset USING btree ("livePhotoVideoId")`.execute(db);
  await sql`DROP INDEX IF EXISTS public."asset_stackId_idx"`.execute(db);
  await sql`CREATE INDEX "asset_stackId_idx" ON public.asset USING btree ("stackId")`.execute(db);
  await sql`DROP INDEX IF EXISTS public."asset_duplicateId_idx"`.execute(db);
  await sql`CREATE INDEX "asset_duplicateId_idx" ON public.asset USING btree ("duplicateId")`.execute(db);

  await sql`CREATE INDEX IF NOT EXISTS "asset_ownerId_idx" ON public.asset USING btree ("ownerId")`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "tag_asset_assetId_idx" ON public.tag_asset USING btree ("assetId")`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "tag_asset_assetId_tagId_idx" ON public.tag_asset USING btree ("assetId", "tagId")`.execute(
    db,
  );
  await sql`CREATE INDEX IF NOT EXISTS "album_asset_albumId_idx" ON public.album_asset USING btree ("albumId")`.execute(
    db,
  );
  await sql`CREATE INDEX IF NOT EXISTS "asset_file_assetId_idx" ON public.asset_file USING btree ("assetId")`.execute(
    db,
  );

  await sql`DROP INDEX IF EXISTS public.job_run_holds_dirty_idx`.execute(db);
  await sql`DROP INDEX IF EXISTS public.video_moment_frame_embedding_producer_admission_key_idx`.execute(db);
  await sql`DROP INDEX IF EXISTS public.smart_search_description_producer_admission_key_idx`.execute(db);
  await sql`DROP INDEX IF EXISTS public.smart_search_producer_admission_key_idx`.execute(db);
  await sql`DROP INDEX IF EXISTS public.asset_exif_lat_lon_idx`.execute(db);
  await sql`DROP INDEX IF EXISTS public.asset_status_non_active_idx`.execute(db);
  await sql`DROP INDEX IF EXISTS public.asset_owner_deleted_at_idx`.execute(db);

  await sql`DROP TRIGGER IF EXISTS asset_exif_landmark_match_update ON public.asset_exif`.execute(db);
  await sql`CREATE TRIGGER asset_exif_landmark_match_update AFTER UPDATE ON public.asset_exif FOR EACH ROW EXECUTE FUNCTION asset_exif_landmark_match()`.execute(
    db,
  );

  await sql`DROP TRIGGER IF EXISTS connect_event_asset_file_ready ON public.asset_file`.execute(db);
  await sql`CREATE TRIGGER connect_event_asset_file_ready AFTER INSERT OR UPDATE ON public.asset_file FOR EACH ROW EXECUTE FUNCTION connect_event_asset_ready()`.execute(
    db,
  );

  await sql`DROP TRIGGER IF EXISTS connect_event_metadata_ready ON public.asset_job_status`.execute(db);
  await sql`CREATE TRIGGER connect_event_metadata_ready AFTER INSERT OR UPDATE ON public.asset_job_status FOR EACH ROW EXECUTE FUNCTION connect_event_asset_ready()`.execute(
    db,
  );

  await sql
    .raw(
      `CREATE OR REPLACE FUNCTION public.asset_exif_landmark_match() RETURNS trigger LANGUAGE plpgsql AS $function$${LANDMARK_MATCH_DOWN}$function$`,
    )
    .execute(db);
  await sql
    .raw(
      `CREATE OR REPLACE FUNCTION public.connect_event_album_added() RETURNS trigger LANGUAGE plpgsql AS $function$${CONNECT_EVENT_ALBUM_ADDED_DOWN}$function$`,
    )
    .execute(db);
  await sql
    .raw(
      `CREATE OR REPLACE FUNCTION public.connect_event_asset_ready() RETURNS trigger LANGUAGE plpgsql AS $function$${CONNECT_EVENT_ASSET_READY_DOWN}$function$`,
    )
    .execute(db);
  await sql
    .raw(
      `CREATE OR REPLACE FUNCTION public.connect_event_append(p_owner uuid, p_source text, p_event text, p_asset uuid, p_album uuid, p_version uuid, p_format text) RETURNS void LANGUAGE plpgsql AS $function$${CONNECT_EVENT_APPEND_DOWN}$function$`,
    )
    .execute(db);
}

const CONNECT_EVENT_APPEND_UP = `
    DECLARE next_position bigint;
    BEGIN
      IF EXISTS (SELECT 1 FROM connect_event WHERE "ownerId"=p_owner AND "sourceId"=p_source) THEN RETURN; END IF;
      PERFORM 1 FROM connect_event_stream WHERE "ownerId"=p_owner FOR UPDATE;
      IF NOT FOUND THEN
        INSERT INTO connect_event_stream ("ownerId") VALUES (p_owner) ON CONFLICT DO NOTHING;
        PERFORM 1 FROM connect_event_stream WHERE "ownerId"=p_owner FOR UPDATE;
      END IF;
      IF EXISTS (SELECT 1 FROM connect_event WHERE "ownerId"=p_owner AND "sourceId"=p_source) THEN RETURN; END IF;
      UPDATE connect_event_stream SET position=position+1 WHERE "ownerId"=p_owner RETURNING position INTO next_position;
      INSERT INTO connect_event ("ownerId",position,"sourceId",event,"assetId","albumId","versionId",format)
        VALUES (p_owner,next_position,p_source,p_event,p_asset,p_album,p_version,p_format);
    END`;

const CONNECT_EVENT_APPEND_DOWN = `
    DECLARE next_position bigint;
    BEGIN
      INSERT INTO connect_event_stream ("ownerId") VALUES (p_owner) ON CONFLICT DO NOTHING;
      PERFORM 1 FROM connect_event_stream WHERE "ownerId"=p_owner FOR UPDATE;
      IF EXISTS (SELECT 1 FROM connect_event WHERE "ownerId"=p_owner AND "sourceId"=p_source) THEN RETURN; END IF;
      UPDATE connect_event_stream SET position=position+1 WHERE "ownerId"=p_owner RETURNING position INTO next_position;
      INSERT INTO connect_event ("ownerId",position,"sourceId",event,"assetId","albumId","versionId",format)
        VALUES (p_owner,next_position,p_source,p_event,p_asset,p_album,p_version,p_format);
    END`;

const CONNECT_EVENT_ASSET_READY_UP = `
    DECLARE asset_owner uuid; ready_id uuid;
    BEGIN
      IF TG_TABLE_NAME='asset_file' THEN
        IF NEW.type NOT IN ('preview','thumbnail') OR NEW."isEdited" OR NEW.path = '' THEN RETURN NEW; END IF;
      ELSIF TG_TABLE_NAME='asset_job_status' THEN
        -- Only a newly set metadataExtractedAt can make an asset ready; other status writes skip the asset lock.
        IF NEW."metadataExtractedAt" IS NULL THEN RETURN NEW; END IF;
        IF TG_OP='UPDATE' THEN
          IF OLD."metadataExtractedAt" IS NOT NULL THEN RETURN NEW; END IF;
        END IF;
      END IF;
      IF EXISTS (SELECT 1 FROM connect_asset_ready WHERE "assetId"=NEW."assetId") THEN RETURN NEW; END IF;
      SELECT "ownerId" INTO asset_owner FROM asset WHERE id=NEW."assetId" AND type IN ('IMAGE','VIDEO') FOR NO KEY UPDATE;
      IF asset_owner IS NULL THEN RETURN NEW; END IF;
      IF EXISTS (SELECT 1 FROM asset_job_status WHERE "assetId"=NEW."assetId" AND "metadataExtractedAt" IS NOT NULL)
        AND EXISTS (SELECT 1 FROM asset_file WHERE "assetId"=NEW."assetId" AND type='preview' AND NOT "isEdited" AND path<>'')
        AND EXISTS (SELECT 1 FROM asset_file WHERE "assetId"=NEW."assetId" AND type='thumbnail' AND NOT "isEdited" AND path<>'') THEN
        INSERT INTO connect_asset_ready ("assetId") VALUES (NEW."assetId") ON CONFLICT DO NOTHING RETURNING "assetId" INTO ready_id;
        IF ready_id IS NOT NULL THEN
          PERFORM connect_event_append(asset_owner,'asset.ready:'||ready_id,'asset.ready',ready_id,NULL,NULL,NULL);
        END IF;
      END IF;
      RETURN NEW;
    END`;

const CONNECT_EVENT_ASSET_READY_DOWN = `
    DECLARE asset_owner uuid; ready_id uuid;
    BEGIN
      IF TG_TABLE_NAME='asset_file' THEN
        IF NEW.type NOT IN ('preview','thumbnail') OR NEW."isEdited" THEN RETURN NEW; END IF;
      ELSIF TG_TABLE_NAME='asset_job_status' THEN
        -- Only a newly set metadataExtractedAt can make an asset ready; other status writes skip the asset lock.
        IF NEW."metadataExtractedAt" IS NULL THEN RETURN NEW; END IF;
        IF TG_OP='UPDATE' THEN
          IF OLD."metadataExtractedAt" IS NOT NULL THEN RETURN NEW; END IF;
        END IF;
      END IF;
      SELECT "ownerId" INTO asset_owner FROM asset WHERE id=NEW."assetId" AND type IN ('IMAGE','VIDEO') FOR NO KEY UPDATE;
      IF asset_owner IS NULL THEN RETURN NEW; END IF;
      IF EXISTS (SELECT 1 FROM asset_job_status WHERE "assetId"=NEW."assetId" AND "metadataExtractedAt" IS NOT NULL)
        AND EXISTS (SELECT 1 FROM asset_file WHERE "assetId"=NEW."assetId" AND type='preview' AND NOT "isEdited" AND path<>'')
        AND EXISTS (SELECT 1 FROM asset_file WHERE "assetId"=NEW."assetId" AND type='thumbnail' AND NOT "isEdited" AND path<>'') THEN
        INSERT INTO connect_asset_ready ("assetId") VALUES (NEW."assetId") ON CONFLICT DO NOTHING RETURNING "assetId" INTO ready_id;
        IF ready_id IS NOT NULL THEN
          PERFORM connect_event_append(asset_owner,'asset.ready:'||ready_id,'asset.ready',ready_id,NULL,NULL,NULL);
        END IF;
      END IF;
      RETURN NEW;
    END`;

const CONNECT_EVENT_ALBUM_ADDED_UP = `
    DECLARE owner_id uuid;
    BEGIN
      FOR owner_id IN SELECT DISTINCT a."ownerId" FROM inserted_album_asset n JOIN asset a ON a.id=n."assetId" ORDER BY 1 LOOP
        PERFORM 1 FROM connect_event_stream WHERE "ownerId"=owner_id FOR UPDATE;
        IF NOT FOUND THEN
          INSERT INTO connect_event_stream ("ownerId") VALUES (owner_id) ON CONFLICT DO NOTHING;
          PERFORM 1 FROM connect_event_stream WHERE "ownerId"=owner_id FOR UPDATE;
        END IF;
        WITH pending AS MATERIALIZED (
          SELECT s.source,s."assetId",s."albumId",row_number() OVER () AS ordinal
          FROM (SELECT 'album.asset.added:'||n."albumId"||':'||n."assetId"||':'||n."updateId" AS source,n."assetId",n."albumId"
            FROM inserted_album_asset n JOIN asset a ON a.id=n."assetId" WHERE a."ownerId"=owner_id) s
          WHERE NOT EXISTS (SELECT 1 FROM connect_event e WHERE e."ownerId"=owner_id AND e."sourceId"=s.source)
        ), moved AS (
          UPDATE connect_event_stream SET position=position+(SELECT count(*) FROM pending)
          WHERE "ownerId"=owner_id AND EXISTS (SELECT 1 FROM pending)
          RETURNING position-(SELECT count(*) FROM pending) AS base
        )
        INSERT INTO connect_event ("ownerId",position,"sourceId",event,"assetId","albumId","versionId",format)
          SELECT owner_id,moved.base+pending.ordinal,pending.source,'album.asset.added',pending."assetId",pending."albumId",NULL,NULL
          FROM pending CROSS JOIN moved;
      END LOOP;
      RETURN NULL;
    END`;

const CONNECT_EVENT_ALBUM_ADDED_DOWN = `
    DECLARE owner_id uuid;
    BEGIN
      FOR owner_id IN SELECT DISTINCT a."ownerId" FROM inserted_album_asset n JOIN asset a ON a.id=n."assetId" ORDER BY 1 LOOP
        INSERT INTO connect_event_stream ("ownerId") VALUES (owner_id) ON CONFLICT DO NOTHING;
        PERFORM 1 FROM connect_event_stream WHERE "ownerId"=owner_id FOR UPDATE;
        WITH pending AS MATERIALIZED (
          SELECT s.source,s."assetId",s."albumId",row_number() OVER () AS ordinal
          FROM (SELECT 'album.asset.added:'||n."albumId"||':'||n."assetId"||':'||n."updateId" AS source,n."assetId",n."albumId"
            FROM inserted_album_asset n JOIN asset a ON a.id=n."assetId" WHERE a."ownerId"=owner_id) s
          WHERE NOT EXISTS (SELECT 1 FROM connect_event e WHERE e."ownerId"=owner_id AND e."sourceId"=s.source)
        ), moved AS (
          UPDATE connect_event_stream SET position=position+(SELECT count(*) FROM pending)
          WHERE "ownerId"=owner_id AND EXISTS (SELECT 1 FROM pending)
          RETURNING position-(SELECT count(*) FROM pending) AS base
        )
        INSERT INTO connect_event ("ownerId",position,"sourceId",event,"assetId","albumId","versionId",format)
          SELECT owner_id,moved.base+pending.ordinal,pending.source,'album.asset.added',pending."assetId",pending."albumId",NULL,NULL
          FROM pending CROSS JOIN moved;
      END LOOP;
      RETURN NULL;
    END`;

const LANDMARK_MATCH_UP = `
    BEGIN
      IF TG_OP = 'UPDATE' AND OLD.latitude IS NOT DISTINCT FROM NEW.latitude
        AND OLD.longitude IS NOT DISTINCT FROM NEW.longitude THEN
        RETURN NULL;
      END IF;
      IF TG_OP = 'INSERT' AND (NEW.latitude IS NULL OR NEW.longitude IS NULL) THEN
        RETURN NULL;
      END IF;
      BEGIN
        IF TG_OP <> 'INSERT' THEN
          DELETE FROM public.asset_landmark WHERE "assetId" = NEW."assetId";
        END IF;
        IF NEW.latitude IS NOT NULL AND NEW.longitude IS NOT NULL THEN
          INSERT INTO public.asset_landmark ("assetId", "landmarkId")
          SELECT NEW."assetId", l.id
          FROM public.landmark l
          WHERE public.earth_box(public.ll_to_earth_public(NEW.latitude, NEW.longitude), 200000)
              OPERATOR(public.@>) public.ll_to_earth_public(l.latitude, l.longitude)
            AND public.earth_distance(
              public.ll_to_earth_public(NEW.latitude, NEW.longitude),
              public.ll_to_earth_public(l.latitude, l.longitude)) <= l."radiusM"
            AND (NOT EXISTS (SELECT FROM public.landmark_area a WHERE a."landmarkId" = l.id)
              OR EXISTS (SELECT FROM public.landmark_area a
                WHERE a."landmarkId" = l.id AND a.area @> point(NEW.longitude, NEW.latitude)))
          ON CONFLICT DO NOTHING;
        END IF;
      EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'asset_exif_landmark_match: %', SQLERRM;
      END;
      RETURN NULL;
    END`;

const LANDMARK_MATCH_DOWN = `
    BEGIN
      IF TG_OP = 'UPDATE' AND OLD.latitude IS NOT DISTINCT FROM NEW.latitude
        AND OLD.longitude IS NOT DISTINCT FROM NEW.longitude THEN
        RETURN NULL;
      END IF;
      IF TG_OP = 'INSERT' AND (NEW.latitude IS NULL OR NEW.longitude IS NULL) THEN
        RETURN NULL;
      END IF;
      BEGIN
        DELETE FROM public.asset_landmark WHERE "assetId" = NEW."assetId";
        IF NEW.latitude IS NOT NULL AND NEW.longitude IS NOT NULL THEN
          INSERT INTO public.asset_landmark ("assetId", "landmarkId")
          SELECT NEW."assetId", l.id
          FROM public.landmark l
          WHERE public.earth_box(public.ll_to_earth_public(NEW.latitude, NEW.longitude), 200000)
              OPERATOR(public.@>) public.ll_to_earth_public(l.latitude, l.longitude)
            AND public.earth_distance(
              public.ll_to_earth_public(NEW.latitude, NEW.longitude),
              public.ll_to_earth_public(l.latitude, l.longitude)) <= l."radiusM"
            AND (NOT EXISTS (SELECT FROM public.landmark_area a WHERE a."landmarkId" = l.id)
              OR EXISTS (SELECT FROM public.landmark_area a
                WHERE a."landmarkId" = l.id AND a.area @> point(NEW.longitude, NEW.latitude)))
          ON CONFLICT DO NOTHING;
        END IF;
      EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'asset_exif_landmark_match: %', SQLERRM;
      END;
      RETURN NULL;
    END`;
