import { registerFunction } from '@frameleaf/sql-tools';
import { BACKUP_DELETION_CAPTURE_BODY } from 'src/utils/cloud-backup-deletion-sql.js';

const plpgsqlTrigger = (name: string, body: string, returnType: 'TRIGGER' | 'trigger' = 'TRIGGER') =>
  registerFunction({ name, returnType, language: 'PLPGSQL', body });

const quoteId = (col: string) => `"${col}"`;

const deleteAuditTrigger = (
  name: string,
  auditTable: string,
  targetColumns: readonly string[],
  sourceColumns: readonly string[],
  extraClause = '',
  returnType: 'TRIGGER' | 'trigger' = 'TRIGGER',
) =>
  plpgsqlTrigger(
    name,
    `BEGIN INSERT INTO ${auditTable} (${targetColumns.map((col) => quoteId(col)).join(', ')}) SELECT ${sourceColumns.map((col) => quoteId(col)).join(', ')} FROM OLD${extraClause}; RETURN NULL; END`,
    returnType,
  );

const updateIdTrigger = (name: string, returnType: 'TRIGGER' | 'trigger' = 'TRIGGER') =>
  plpgsqlTrigger(name, `BEGIN NEW."updateId" := uuidv7(); RETURN NEW; END`, returnType);

// ---------------------------------------------------------------------------
// Timestamp & native PostgreSQL 19 UUIDv7 triggers
// ---------------------------------------------------------------------------

export const updated_at = plpgsqlTrigger(
  'updated_at',
  `
    BEGIN
      NEW."updatedAt" := clock_timestamp();
      NEW."updateId" := uuidv7();
      RETURN NEW;
    END;`,
);

/** FL-2103: a session's `updatedAt` tracks device use; flagging a sync reset does not advance it. */
export const session_updated_at = plpgsqlTrigger(
  'session_updated_at',
  `
    BEGIN
      IF OLD."isPendingSyncReset" IS DISTINCT FROM NEW."isPendingSyncReset" THEN
        RETURN NEW;
      END IF;
      NEW."updatedAt" := clock_timestamp();
      NEW."updateId" := uuidv7();
      RETURN NEW;
    END;`,
);

/**
 * FL-2233: a Studio project's `updatedAt` is its "Edited" time. Taking, renewing or giving back the
 * writer lease (which also stamps `lastOpenedAt`) is opening the project, not editing it, so a write
 * that changes only those columns leaves `updatedAt` and `updateId` alone.
 */
export const studio_project_updated_at = plpgsqlTrigger(
  'studio_project_updated_at',
  `
    DECLARE
      old_cmp public.studio_project;
    BEGIN
      old_cmp := OLD;
      old_cmp."leaseHolderId" := NEW."leaseHolderId";
      old_cmp."leaseClientId" := NEW."leaseClientId";
      old_cmp."leaseExpiresAt" := NEW."leaseExpiresAt";
      old_cmp."lastOpenedAt" := NEW."lastOpenedAt";
      IF NEW IS NOT DISTINCT FROM old_cmp THEN
        RETURN NEW;
      END IF;
      NEW."updatedAt" := clock_timestamp();
      NEW."updateId" := uuidv7();
      RETURN NEW;
    END;`,
);

/**
 * HOT-friendly `updated_at` variant for high-churn synced tables (`asset`, `asset_exif`): skips touching
 * `"updatedAt"` and indexed `"updateId"` on no-op writes to avoid index write amplification and sync churn.
 * Paired with a `BEFORE UPDATE OF "updatedAt"` touch trigger so explicit touches still advance `"updateId"`.
 */
export const updated_at_if_changed = plpgsqlTrigger(
  'updated_at_if_changed',
  `
    BEGIN
      IF NEW IS NOT DISTINCT FROM OLD THEN
        RETURN NEW;
      END IF;
      NEW."updatedAt" := clock_timestamp();
      NEW."updateId" := uuidv7();
      RETURN NEW;
    END;`,
);

/**
 * HOT-friendly `updated_at` variant for `asset_face`: ignores non-synced, non-indexed eye-scoring columns
 * (`eyesOpen`, `eyeSharpness`, `eyeScoreVersion`) when deciding whether a row changed.
 */
export const asset_face_updated_at = plpgsqlTrigger(
  'asset_face_updated_at',
  `
    DECLARE
      old_cmp public.asset_face;
      new_cmp public.asset_face;
    BEGIN
      old_cmp := OLD;
      new_cmp := NEW;
      old_cmp."eyesOpen" := NULL;
      old_cmp."eyeSharpness" := NULL;
      old_cmp."eyeScoreVersion" := NULL;
      new_cmp."eyesOpen" := NULL;
      new_cmp."eyeSharpness" := NULL;
      new_cmp."eyeScoreVersion" := NULL;
      IF new_cmp IS NOT DISTINCT FROM old_cmp THEN
        RETURN NEW;
      END IF;
      NEW."updatedAt" := clock_timestamp();
      NEW."updateId" := uuidv7();
      RETURN NEW;
    END;`,
);

export const media_health_updated_at = plpgsqlTrigger(
  'media_health_updated_at',
  `
    BEGIN
      NEW."updatedAt" := clock_timestamp();
      RETURN NEW;
    END;`,
);

export const album_user_after_insert = plpgsqlTrigger(
  'album_user_after_insert',
  `
    BEGIN
      UPDATE album
      SET "updatedAt" = clock_timestamp(), "updateId" = uuidv7()
      WHERE "id" IN (SELECT "albumId" FROM inserted_rows)
        AND NOT EXISTS (SELECT FROM inserted_rows WHERE role = 'owner');
      RETURN NULL;
    END`,
);

export const tag_asset_update_id = updateIdTrigger('tag_asset_update_id');
export const pet_update_id = updateIdTrigger('pet_update_id', 'trigger');
export const pet_observation_update_id = updateIdTrigger('pet_observation_update_id', 'trigger');

// ---------------------------------------------------------------------------
// Immutable SQL helpers used by indexes and queries
// ---------------------------------------------------------------------------

export const f_concat_ws = registerFunction({
  name: 'f_concat_ws',
  arguments: ['text', 'text[]'],
  returnType: 'text',
  language: 'SQL',
  parallel: 'safe',
  behavior: 'immutable',
  body: `SELECT array_to_string($2, $1)`,
});

export const f_unaccent = registerFunction({
  name: 'f_unaccent',
  arguments: ['text'],
  returnType: 'text',
  language: 'SQL',
  parallel: 'safe',
  strict: true,
  behavior: 'immutable',
  return: `unaccent('unaccent', $1)`,
});

export const ll_to_earth_public = registerFunction({
  name: 'll_to_earth_public',
  arguments: ['latitude double precision', 'longitude double precision'],
  returnType: 'public.earth',
  language: 'SQL',
  parallel: 'safe',
  strict: true,
  behavior: 'immutable',
  body: `SELECT public.cube(public.cube(public.cube(public.earth()*cos(radians(latitude))*cos(radians(longitude))),public.earth()*cos(radians(latitude))*sin(radians(longitude))),public.earth()*sin(radians(latitude)))::public.earth`,
});

// ---------------------------------------------------------------------------
// Sync deletion audit triggers
// ---------------------------------------------------------------------------

export const user_delete_audit = deleteAuditTrigger('user_delete_audit', 'user_audit', ['userId'], ['id']);

export const partner_delete_audit = deleteAuditTrigger(
  'partner_delete_audit',
  'partner_audit',
  ['sharedById', 'sharedWithId'],
  ['sharedById', 'sharedWithId'],
);

export const asset_delete_audit = deleteAuditTrigger(
  'asset_delete_audit',
  'asset_audit',
  ['assetId', 'ownerId'],
  ['id', 'ownerId'],
);

export const album_asset_delete_audit = deleteAuditTrigger(
  'album_asset_delete_audit',
  'album_asset_audit',
  ['albumId', 'assetId'],
  ['albumId', 'assetId'],
  ' WHERE "albumId" IN (SELECT "id" FROM album WHERE "id" IN (SELECT "albumId" FROM OLD))',
);

export const album_user_delete = plpgsqlTrigger(
  'album_user_delete',
  `
    BEGIN
      DELETE FROM "album"
      WHERE "album"."id" = OLD."albumId"
        AND NOT EXISTS (
          SELECT "albumId"
          FROM "album_user"
          WHERE "album_user"."albumId" = "album"."id"
            AND "album_user"."role" = 'owner'
        );
      RETURN NULL;
    END`,
);

export const album_user_delete_audit = plpgsqlTrigger(
  'album_user_delete_audit',
  `
    BEGIN
      INSERT INTO album_audit ("albumId", "userId")
      SELECT "albumId", "userId" FROM OLD;

      IF pg_trigger_depth() = 1 THEN
        INSERT INTO album_user_audit ("albumId", "userId")
        SELECT "albumId", "userId" FROM OLD;
      END IF;

      RETURN NULL;
    END`,
);

export const memory_delete_audit = deleteAuditTrigger(
  'memory_delete_audit',
  'memory_audit',
  ['memoryId', 'userId'],
  ['id', 'ownerId'],
);

export const memory_asset_delete_audit = deleteAuditTrigger(
  'memory_asset_delete_audit',
  'memory_asset_audit',
  ['memoryId', 'assetId'],
  ['memoriesId', 'assetId'],
  ' WHERE "memoriesId" IN (SELECT "id" FROM memory WHERE "id" IN (SELECT "memoriesId" FROM OLD))',
);

export const stack_delete_audit = deleteAuditTrigger(
  'stack_delete_audit',
  'stack_audit',
  ['stackId', 'userId'],
  ['id', 'ownerId'],
);

export const person_delete_audit = deleteAuditTrigger(
  'person_delete_audit',
  'person_audit',
  ['personGroupId', 'ownerId'],
  ['personGroupId', 'ownerId'],
);

export const person_group_delete_audit = deleteAuditTrigger(
  'person_group_delete_audit',
  'person_group_audit',
  ['personGroupId', 'clusterGroupId'],
  ['id', 'clusterGroupId'],
);

export const user_metadata_audit = deleteAuditTrigger(
  'user_metadata_audit',
  'user_metadata_audit',
  ['userId', 'key'],
  ['userId', 'key'],
);

export const asset_metadata_audit = deleteAuditTrigger(
  'asset_metadata_audit',
  'asset_metadata_audit',
  ['assetId', 'key'],
  ['assetId', 'key'],
);

export const asset_face_audit = deleteAuditTrigger(
  'asset_face_audit',
  'asset_face_audit',
  ['assetFaceId', 'assetId'],
  ['id', 'assetId'],
);

export const asset_edit_audit = deleteAuditTrigger(
  'asset_edit_audit',
  'asset_edit_audit',
  ['editId', 'assetId'],
  ['id', 'assetId'],
);

export const asset_ocr_delete_audit = deleteAuditTrigger(
  'asset_ocr_delete_audit',
  'asset_ocr_audit',
  ['assetId'],
  ['assetId'],
);

export const tag_delete_audit = deleteAuditTrigger(
  'tag_delete_audit',
  'tag_audit',
  ['tagId', 'userId'],
  ['id', 'userId'],
);

export const tag_asset_delete_audit = plpgsqlTrigger(
  'tag_asset_delete_audit',
  `BEGIN
    INSERT INTO tag_asset_audit ("tagId", "assetId", "userId")
    SELECT deleted."tagId", deleted."assetId", coalesce(tag."userId", asset."ownerId")
    FROM OLD AS deleted LEFT JOIN tag ON tag.id = deleted."tagId" LEFT JOIN asset ON asset.id = deleted."assetId"
    WHERE coalesce(tag."userId", asset."ownerId") IS NOT NULL
      AND (tag."userId" IS NULL OR asset."ownerId" IS NULL OR tag."userId" = asset."ownerId");
    RETURN NULL; END`,
);

export const pet_delete_audit = deleteAuditTrigger(
  'pet_delete_audit',
  'pet_audit',
  ['petId', 'ownerId'],
  ['id', 'ownerId'],
  '',
  'trigger',
);

export const pet_observation_delete_audit = plpgsqlTrigger(
  'pet_observation_delete_audit',
  `BEGIN
    INSERT INTO pet_observation_audit ("observationId", "petId", "assetId", "ownerId")
    SELECT deleted.id, deleted."petId", deleted."assetId", coalesce(pet."ownerId", asset."ownerId")
    FROM OLD AS deleted LEFT JOIN pet ON pet.id = deleted."petId" LEFT JOIN asset ON asset.id = deleted."assetId"
    WHERE coalesce(pet."ownerId", asset."ownerId") IS NOT NULL
      AND (pet."ownerId" IS NULL OR asset."ownerId" IS NULL OR pet."ownerId" = asset."ownerId");
    RETURN NULL; END`,
  'trigger',
);

// ---------------------------------------------------------------------------
// Domain consistency & feature triggers
// ---------------------------------------------------------------------------

export const asset_edit_insert = plpgsqlTrigger(
  'asset_edit_insert',
  `
    BEGIN
      UPDATE asset
      SET "isEdited" = true
      FROM inserted_edit
      WHERE asset.id = inserted_edit."assetId"
        AND NOT asset."isEdited";
      RETURN NULL;
    END`,
);

export const asset_edit_delete = plpgsqlTrigger(
  'asset_edit_delete',
  `
    BEGIN
      UPDATE asset
      SET "isEdited" = false
      FROM deleted_edit
      WHERE asset.id = deleted_edit."assetId"
        AND asset."isEdited"
        AND NOT EXISTS (SELECT FROM asset_edit edit WHERE edit."assetId" = asset.id);
      RETURN NULL;
    END`,
);

/**
 * Keeps `asset_landmark` synchronized with asset GPS coordinates (FL-352).
 * 200000 is LANDMARK_MAX_RADIUS_M. Returns before the exception subtransaction when coordinates are unchanged
 * or absent on insert, preventing subtransaction cache overflow during bulk imports.
 */
export const asset_exif_landmark_match = plpgsqlTrigger(
  'asset_exif_landmark_match',
  `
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
    END`,
);

/**
 * FL-2487: the community (`geodata_community.id`) around a place whose recorded city is `city`: the nearest one within
 * 2 km. There is none when `city` is not the city found there, so a city someone typed never gets a community that
 * contradicts it, and none when a neighbouring town is nearer than another city's community. 25 km is
 * `reverseGeocodeMaxDistance`.
 */
export const community_at = registerFunction({
  name: 'community_at',
  arguments: ['latitude double precision', 'longitude double precision', 'city character varying'],
  returnType: 'integer',
  language: 'SQL',
  behavior: 'stable',
  parallel: 'safe',
  body: `
    SELECT c.id
    FROM (
      SELECT g.id, g."cityId", public.earth_distance(
        public.ll_to_earth_public($1, $2), public.ll_to_earth_public(g.latitude, g.longitude)) AS distance
      FROM public.geodata_community g
      WHERE public.earth_box(public.ll_to_earth_public($1, $2), 2000)
        OPERATOR(public.@>) public.ll_to_earth_public(g.latitude, g.longitude)
      ORDER BY distance, g.id
      LIMIT 1
    ) c
    CROSS JOIN LATERAL (
      SELECT p.id, p.name, public.earth_distance(
        public.ll_to_earth_public($1, $2), public.ll_to_earth_public(p.latitude, p.longitude)) AS distance
      FROM public.geodata_places p
      WHERE public.earth_box(public.ll_to_earth_public($1, $2), 25000)
        OPERATOR(public.@>) public.ll_to_earth_public(p.latitude, p.longitude)
      ORDER BY distance
      LIMIT 1
    ) town
    WHERE c.distance <= 2000 AND town.name = $3 AND (c."cityId" = town.id OR c.distance < town.distance)
  `,
});

/** FL-2487: keeps `asset_community` in step with an item's coordinates and city. */
export const asset_exif_community_match = plpgsqlTrigger(
  'asset_exif_community_match',
  `
    BEGIN
      IF TG_OP = 'UPDATE' AND OLD.latitude IS NOT DISTINCT FROM NEW.latitude
        AND OLD.longitude IS NOT DISTINCT FROM NEW.longitude AND OLD.city IS NOT DISTINCT FROM NEW.city THEN
        RETURN NULL;
      END IF;
      IF TG_OP = 'INSERT' AND (NEW.latitude IS NULL OR NEW.longitude IS NULL OR NEW.city IS NULL) THEN
        RETURN NULL;
      END IF;
      BEGIN
        IF TG_OP <> 'INSERT' THEN
          DELETE FROM public.asset_community WHERE "assetId" = NEW."assetId";
        END IF;
        INSERT INTO public.asset_community ("assetId", "communityId", name)
        SELECT NEW."assetId", g.id, g.name
        FROM public.geodata_community g
        WHERE g.id = public.community_at(NEW.latitude, NEW.longitude, NEW.city)
        ON CONFLICT DO NOTHING;
      EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'asset_exif_community_match: %', SQLERRM;
      END;
      RETURN NULL;
    END`,
);

/** Cycle guard for the album closure tree behind AlbumService.validateAndReparent. */
export const album_parent_cycle_check = plpgsqlTrigger(
  'album_parent_cycle_check',
  `
    BEGIN
      IF NEW."parentId" IS NOT NULL AND NEW."parentId" = NEW.id THEN
        RAISE EXCEPTION 'Album % cannot be its own parent', NEW.id;
      END IF;
      IF NEW."parentId" IS NOT NULL AND EXISTS (
        SELECT 1
        FROM album_closure
        WHERE id_ancestor = NEW.id
          AND id_descendant = NEW."parentId"
          AND id_ancestor <> id_descendant
      ) THEN
        RAISE EXCEPTION 'Album % cannot have % as parent (would create a cycle)', NEW.id, NEW."parentId";
      END IF;
      RETURN NEW;
    END`,
);

export const asset_backup_deletion_capture = plpgsqlTrigger(
  'asset_backup_deletion_capture',
  BACKUP_DELETION_CAPTURE_BODY,
  'trigger',
);

export const desktop_clip_producer_guard = plpgsqlTrigger(
  'desktop_clip_producer_guard',
  `
    DECLARE role text;
    BEGIN
      IF TG_TABLE_NAME = 'smart_search_description' THEN role := 'text';
      ELSIF TG_TABLE_NAME IN ('smart_search', 'asset_video_duplicate_frame', 'video_moment_frame_embedding') THEN role := 'image';
      ELSE RAISE EXCEPTION 'unsupported_clip_store';
      END IF;
      NEW."producerAdmissionKey" := CASE WHEN NEW."producerModelKey" IS NULL THEN 'legacy' ELSE role || ':' || NEW."producerModelKey" END;
      IF NOT EXISTS (SELECT 1 FROM public.desktop_clip_producer WHERE key = NEW."producerAdmissionKey") THEN
        INSERT INTO public.desktop_clip_producer (key) VALUES (NEW."producerAdmissionKey") ON CONFLICT DO NOTHING;
      END IF;
      RETURN NEW;
    END`,
);

/**
 * Records that a photo's smart search vector is new or different. Writing the same vector again, or only its
 * producer keys, is not a change.
 */
export const smart_search_change_track = plpgsqlTrigger(
  'smart_search_change_track',
  `BEGIN
  IF TG_OP = 'UPDATE' AND NEW.embedding IS NOT DISTINCT FROM OLD.embedding THEN
    RETURN NULL;
  END IF;
  INSERT INTO smart_search_change ("assetId") VALUES (NEW."assetId")
    ON CONFLICT ("assetId") DO UPDATE SET "updatedAt" = clock_timestamp();
  RETURN NULL;
END`,
);

/** Locked photos are left out of the sync, so one that leaves Locked is sent as a change. */
export const asset_lock_smart_search_change = plpgsqlTrigger(
  'asset_lock_smart_search_change',
  `BEGIN
  UPDATE smart_search_change SET "updatedAt" = clock_timestamp()
    WHERE "assetId" IN (SELECT "assetId" FROM OLD);
  RETURN NULL;
END`,
);

/** Returning an asset from design scope to personal re-emits metadata cleared by older clients. */
export const asset_library_scope_refresh = plpgsqlTrigger(
  'asset_library_scope_refresh',
  `BEGIN
  IF OLD."libraryScope" = 'design' AND NEW."libraryScope" <> 'design' THEN
    UPDATE asset_exif SET "updatedAt" = clock_timestamp() WHERE "assetId" = NEW.id;
    UPDATE asset_edit SET "updatedAt" = clock_timestamp() WHERE "assetId" = NEW.id;
    UPDATE asset_face SET "updatedAt" = clock_timestamp() WHERE "assetId" = NEW.id;
    UPDATE asset_metadata SET "updatedAt" = clock_timestamp() WHERE "assetId" = NEW.id;
    UPDATE asset_ocr SET "updatedAt" = clock_timestamp() WHERE "assetId" = NEW.id;
    UPDATE smart_search_change SET "updatedAt" = clock_timestamp() WHERE "assetId" = NEW.id;
  END IF;
  RETURN NEW;
END`,
);

export const album_library_scope_refresh = plpgsqlTrigger(
  'album_library_scope_refresh',
  `BEGIN
  IF OLD."libraryScope" = 'design' AND NEW."libraryScope" <> 'design' THEN
    UPDATE album_asset SET "updatedAt" = clock_timestamp() WHERE "albumId" = NEW.id;
    UPDATE album_user SET "updatedAt" = clock_timestamp() WHERE "albumId" = NEW.id;
  END IF;
  RETURN NEW;
END`,
);

/** Coordinate changes invalidate both saved suggestions and in-flight adoption identities. */
export const photo_location_invalidate = plpgsqlTrigger(
  'photo_location_invalidate',
  `
    BEGIN
      IF OLD.latitude IS DISTINCT FROM NEW.latitude OR OLD.longitude IS DISTINCT FROM NEW.longitude THEN
        DELETE FROM public.asset_location_insight WHERE "assetId" = NEW."assetId";
      ELSIF OLD."gpsAccuracyM" IS DISTINCT FROM NEW."gpsAccuracyM"
        OR COALESCE('latitude' = ANY(OLD."lockedProperties"), false) IS DISTINCT FROM COALESCE('latitude' = ANY(NEW."lockedProperties"), false) THEN
        DELETE FROM public.asset_location_insight WHERE "assetId" = NEW."assetId" AND NOT dismissed;
      ELSE RETURN NULL;
      END IF;
      DELETE FROM public.photo_location_scan_item WHERE "assetId" = NEW."assetId";
      RETURN NULL;
    END;`,
);

export const media_import_asset_removed = plpgsqlTrigger(
  'media_import_asset_removed',
  `
    BEGIN
      IF TG_OP = 'DELETE' OR (NEW."deletedAt" IS NOT NULL AND OLD."deletedAt" IS NULL) THEN
        UPDATE media_import_item SET suppression = 'owner', "updatedAt" = clock_timestamp()
          WHERE "assetId" = OLD.id;
      END IF;
      RETURN NULL;
    END;`,
);

export const asset_print_back_released = plpgsqlTrigger(
  'asset_print_back_released',
  `
    BEGIN
      UPDATE asset SET visibility = OLD."backPreviousVisibility"
        WHERE id = OLD."backAssetId" AND visibility = 'hidden';
      RETURN NULL;
    END;`,
);

export const asset_print_back_not_shared = plpgsqlTrigger(
  'asset_print_back_not_shared',
  `
    BEGIN
      IF EXISTS (SELECT 1 FROM asset_print_back WHERE "backAssetId" = NEW."assetId") THEN
        RETURN NULL;
      END IF;
      RETURN NEW;
    END;`,
);

export const media_import_collection_removed = plpgsqlTrigger(
  'media_import_collection_removed',
  `
    BEGIN
      UPDATE media_import_item item SET suppression = 'subscription', "updatedAt" = clock_timestamp()
        FROM media_import operation WHERE item."importId" = operation.id
        AND operation."subscriptionId" IS NOT NULL AND operation."albumId" = OLD."albumId"
        AND item."assetId" = OLD."assetId" AND item.suppression IS DISTINCT FROM 'owner';
      RETURN NULL;
    END;`,
);

/**
 * FL-1817: records each transaction touching timeline tables so cached timeline summaries can validate
 * freshness against committed transaction IDs.
 */
export const timeline_change_log = plpgsqlTrigger(
  'timeline_change_log',
  `
    BEGIN
      INSERT INTO timeline_change (xid) VALUES (pg_current_xact_id()::text::bigint) ON CONFLICT DO NOTHING;
      RETURN NULL;
    END`,
);
