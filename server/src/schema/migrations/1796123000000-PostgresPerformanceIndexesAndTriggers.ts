import { Kysely, sql } from 'kysely';

/**
 * Eliminates sequential scans and avoidable trigger write/CPU overhead during concurrent imports and ML work:
 * - Index `asset_checksum(sha1)` so `MediaRecoveryRepository.contentMatchIds` never scans the full table under locks.
 * - Index `desktop_ml_task("deadlineAt")` and partial `desktop_ml_task("attemptId")` for fast reaping and attempt lookups.
 * - Scope `icloud_weekly_pin_retirement` and `icloud_weekly_connection_retirement` triggers to the exact columns they inspect.
 * - Guard `desktop_clip_producer_guard()` with `NOT EXISTS` before `INSERT ... ON CONFLICT DO NOTHING` to avoid speculative
 *   insert contention on `desktop_clip_producer` for every CLIP embedding write.
 * - Use PostgreSQL 19 native `uuidv7()` in `updated_at()` instead of the custom SQL wrapper.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE INDEX IF NOT EXISTS asset_checksum_sha1_idx ON public.asset_checksum USING btree (sha1)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS desktop_ml_task_deadlineat_idx ON public.desktop_ml_task USING btree ("deadlineAt")`.execute(
    db,
  );
  await sql`CREATE INDEX IF NOT EXISTS desktop_ml_task_attemptid_idx ON public.desktop_ml_task USING btree ("attemptId") WHERE ("attemptId" IS NOT NULL)`.execute(
    db,
  );

  await sql`DROP TRIGGER IF EXISTS icloud_weekly_pin_retirement ON public."user"`.execute(db);
  await sql`CREATE TRIGGER icloud_weekly_pin_retirement AFTER DELETE OR UPDATE OF "pinCode", "deletedAt" ON public."user" FOR EACH ROW EXECUTE FUNCTION public.retire_icloud_weekly_authority()`.execute(
    db,
  );

  await sql`DROP TRIGGER IF EXISTS icloud_weekly_connection_retirement ON public.icloud_connection`.execute(db);
  await sql`CREATE TRIGGER icloud_weekly_connection_retirement AFTER UPDATE OF config, "encryptedSession", "lastError", state ON public.icloud_connection FOR EACH ROW EXECUTE FUNCTION public.retire_icloud_weekly_authority()`.execute(
    db,
  );

  await sql
    .raw(
      `CREATE OR REPLACE FUNCTION public.desktop_clip_producer_guard() RETURNS trigger LANGUAGE plpgsql AS $function$${CLIP_GUARD_UP}$function$`,
    )
    .execute(db);

  await sql
    .raw(
      `CREATE OR REPLACE FUNCTION public.updated_at() RETURNS trigger LANGUAGE plpgsql AS $function$${UPDATED_AT_UP}$function$`,
    )
    .execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql
    .raw(
      `CREATE OR REPLACE FUNCTION public.updated_at() RETURNS trigger LANGUAGE plpgsql AS $function$${UPDATED_AT_DOWN}$function$`,
    )
    .execute(db);

  await sql
    .raw(
      `CREATE OR REPLACE FUNCTION public.desktop_clip_producer_guard() RETURNS trigger LANGUAGE plpgsql AS $function$${CLIP_GUARD_DOWN}$function$`,
    )
    .execute(db);

  await sql`DROP TRIGGER IF EXISTS icloud_weekly_connection_retirement ON public.icloud_connection`.execute(db);
  await sql`CREATE TRIGGER icloud_weekly_connection_retirement AFTER UPDATE ON public.icloud_connection FOR EACH ROW EXECUTE FUNCTION public.retire_icloud_weekly_authority()`.execute(
    db,
  );

  await sql`DROP TRIGGER IF EXISTS icloud_weekly_pin_retirement ON public."user"`.execute(db);
  await sql`CREATE TRIGGER icloud_weekly_pin_retirement AFTER DELETE OR UPDATE ON public."user" FOR EACH ROW EXECUTE FUNCTION public.retire_icloud_weekly_authority()`.execute(
    db,
  );

  await sql`DROP INDEX IF EXISTS public.desktop_ml_task_attemptid_idx`.execute(db);
  await sql`DROP INDEX IF EXISTS public.desktop_ml_task_deadlineat_idx`.execute(db);
  await sql`DROP INDEX IF EXISTS public.asset_checksum_sha1_idx`.execute(db);
}

const CLIP_GUARD_UP = `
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
    END`;

const CLIP_GUARD_DOWN = `
    DECLARE role text;
    BEGIN
      IF TG_TABLE_NAME = 'smart_search_description' THEN role := 'text';
      ELSIF TG_TABLE_NAME IN ('smart_search', 'asset_video_duplicate_frame', 'video_moment_frame_embedding') THEN role := 'image';
      ELSE RAISE EXCEPTION 'unsupported_clip_store';
      END IF;
      NEW."producerAdmissionKey" := CASE WHEN NEW."producerModelKey" IS NULL THEN 'legacy' ELSE role || ':' || NEW."producerModelKey" END;
      INSERT INTO public.desktop_clip_producer (key) VALUES (NEW."producerAdmissionKey") ON CONFLICT DO NOTHING;
      RETURN NEW;
    END`;

const UPDATED_AT_UP = `
    BEGIN
        new."updatedAt" = clock_timestamp();
        new."updateId" = uuidv7();
        return new;
    END;`;

const UPDATED_AT_DOWN = `
    DECLARE
        clock_timestamp TIMESTAMP := clock_timestamp();
    BEGIN
        new."updatedAt" = clock_timestamp;
        new."updateId" = immich_uuid_v7(clock_timestamp);
        return new;
    END;
  `;
