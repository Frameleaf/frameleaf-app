import { Kysely, sql } from 'kysely';

/**
 * Large-library write-amplification and HNSW indexing optimizations:
 * - Lower HNSW `ef_construction` from 300 to 128 across all four pgvector indexes via metadata-only
 *   `ALTER INDEX ... SET (ef_construction = 128, m = 16)` (zero rebuild downtime; preserves exact
 *   `(ef_construction='128', m='16')` parameter order in `pg_get_indexdef()`).
 * - Configure HOT-friendly page headroom (`fillfactor = 85`) and earlier autovacuum (`autovacuum_vacuum_scale_factor = 0.05`)
 *   on `public.asset`, `public.asset_exif`, and `public.asset_face`.
 * - Skip redundant `"updatedAt"` / indexed `"updateId"` mutations on no-op writes (`updated_at_if_changed()` on `asset`
 *   and `asset_exif`) and on non-synced, non-indexed face eye-score writes (`asset_face_updated_at()` on `asset_face`),
 *   paired with `BEFORE UPDATE OF "updatedAt"` touch triggers so explicit sync-refresh touches always advance `"updateId"`.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER INDEX IF EXISTS public.face_index SET (ef_construction = 128, m = 16)`.execute(db);
  await sql`ALTER INDEX IF EXISTS public.clip_index SET (ef_construction = 128, m = 16)`.execute(db);
  await sql`ALTER INDEX IF EXISTS public.clip_description_index SET (ef_construction = 128, m = 16)`.execute(db);
  await sql`ALTER INDEX IF EXISTS public.video_moment_frame_index SET (ef_construction = 128, m = 16)`.execute(db);

  await sql`ALTER TABLE public.asset SET (fillfactor = 85, autovacuum_vacuum_scale_factor = 0.05)`.execute(db);
  await sql`ALTER TABLE public.asset_exif SET (fillfactor = 85, autovacuum_vacuum_scale_factor = 0.05)`.execute(db);
  await sql`ALTER TABLE public.asset_face SET (fillfactor = 85, autovacuum_vacuum_scale_factor = 0.05)`.execute(db);

  await sql
    .raw(
      `CREATE OR REPLACE FUNCTION public.updated_at_if_changed() RETURNS trigger LANGUAGE plpgsql AS $function$${UPDATED_AT_IF_CHANGED_BODY}$function$`,
    )
    .execute(db);
  await sql
    .raw(
      `CREATE OR REPLACE FUNCTION public.asset_face_updated_at() RETURNS trigger LANGUAGE plpgsql AS $function$${ASSET_FACE_UPDATED_AT_BODY}$function$`,
    )
    .execute(db);

  await sql`DROP TRIGGER IF EXISTS "asset_updatedAt" ON public.asset`.execute(db);
  await sql`CREATE TRIGGER "asset_updatedAt" BEFORE UPDATE ON public.asset FOR EACH ROW EXECUTE FUNCTION updated_at_if_changed()`.execute(
    db,
  );
  await sql`DROP TRIGGER IF EXISTS "asset_updatedAt_touch" ON public.asset`.execute(db);
  await sql`CREATE TRIGGER "asset_updatedAt_touch" BEFORE UPDATE OF "updatedAt" ON public.asset FOR EACH ROW EXECUTE FUNCTION updated_at()`.execute(
    db,
  );

  await sql`DROP TRIGGER IF EXISTS "asset_exif_updatedAt" ON public.asset_exif`.execute(db);
  await sql`CREATE TRIGGER "asset_exif_updatedAt" BEFORE UPDATE ON public.asset_exif FOR EACH ROW EXECUTE FUNCTION updated_at_if_changed()`.execute(
    db,
  );
  await sql`DROP TRIGGER IF EXISTS "asset_exif_updatedAt_touch" ON public.asset_exif`.execute(db);
  await sql`CREATE TRIGGER "asset_exif_updatedAt_touch" BEFORE UPDATE OF "updatedAt" ON public.asset_exif FOR EACH ROW EXECUTE FUNCTION updated_at()`.execute(
    db,
  );

  await sql`DROP TRIGGER IF EXISTS "asset_face_updatedAt" ON public.asset_face`.execute(db);
  await sql`CREATE TRIGGER "asset_face_updatedAt" BEFORE UPDATE ON public.asset_face FOR EACH ROW EXECUTE FUNCTION asset_face_updated_at()`.execute(
    db,
  );
  await sql`DROP TRIGGER IF EXISTS "asset_face_updatedAt_touch" ON public.asset_face`.execute(db);
  await sql`CREATE TRIGGER "asset_face_updatedAt_touch" BEFORE UPDATE OF "updatedAt" ON public.asset_face FOR EACH ROW EXECUTE FUNCTION updated_at()`.execute(
    db,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TRIGGER IF EXISTS "asset_face_updatedAt_touch" ON public.asset_face`.execute(db);
  await sql`DROP TRIGGER IF EXISTS "asset_face_updatedAt" ON public.asset_face`.execute(db);
  await sql`CREATE TRIGGER "asset_face_updatedAt" BEFORE UPDATE ON public.asset_face FOR EACH ROW EXECUTE FUNCTION updated_at()`.execute(
    db,
  );

  await sql`DROP TRIGGER IF EXISTS "asset_exif_updatedAt_touch" ON public.asset_exif`.execute(db);
  await sql`DROP TRIGGER IF EXISTS "asset_exif_updatedAt" ON public.asset_exif`.execute(db);
  await sql`CREATE TRIGGER "asset_exif_updatedAt" BEFORE UPDATE ON public.asset_exif FOR EACH ROW EXECUTE FUNCTION updated_at()`.execute(
    db,
  );

  await sql`DROP TRIGGER IF EXISTS "asset_updatedAt_touch" ON public.asset`.execute(db);
  await sql`DROP TRIGGER IF EXISTS "asset_updatedAt" ON public.asset`.execute(db);
  await sql`CREATE TRIGGER "asset_updatedAt" BEFORE UPDATE ON public.asset FOR EACH ROW EXECUTE FUNCTION updated_at()`.execute(
    db,
  );

  await sql`DROP FUNCTION IF EXISTS public.asset_face_updated_at()`.execute(db);
  await sql`DROP FUNCTION IF EXISTS public.updated_at_if_changed()`.execute(db);

  await sql`ALTER TABLE public.asset_face RESET (fillfactor, autovacuum_vacuum_scale_factor)`.execute(db);
  await sql`ALTER TABLE public.asset_exif RESET (fillfactor, autovacuum_vacuum_scale_factor)`.execute(db);
  await sql`ALTER TABLE public.asset RESET (fillfactor, autovacuum_vacuum_scale_factor)`.execute(db);

  await sql`ALTER INDEX IF EXISTS public.video_moment_frame_index SET (ef_construction = 300, m = 16)`.execute(db);
  await sql`ALTER INDEX IF EXISTS public.clip_description_index SET (ef_construction = 300, m = 16)`.execute(db);
  await sql`ALTER INDEX IF EXISTS public.clip_index SET (ef_construction = 300, m = 16)`.execute(db);
  await sql`ALTER INDEX IF EXISTS public.face_index SET (ef_construction = 300, m = 16)`.execute(db);
}

const UPDATED_AT_IF_CHANGED_BODY = `
    BEGIN
        IF NEW IS NOT DISTINCT FROM OLD THEN
            RETURN NEW;
        END IF;
        new."updatedAt" = clock_timestamp();
        new."updateId" = uuidv7();
        return new;
    END;`;

const ASSET_FACE_UPDATED_AT_BODY = `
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
        new."updatedAt" = clock_timestamp();
        new."updateId" = uuidv7();
        return new;
    END;`;
