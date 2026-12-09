import { Kysely, sql } from 'kysely';

/**
 * High-churn tables updated repeatedly during imports, iCloud sync, background queue processing,
 * and Desktop ML work benefit from HOT-friendly page headroom (`fillfactor`) and earlier
 * autovacuum/autoanalyze thresholds so small hot tables do not accumulate dead tuples and bloat
 * indexes under concurrent load. Table storage options are not tracked in the schema catalog.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE public."user" SET (
    fillfactor = 70,
    autovacuum_vacuum_scale_factor = 0.01,
    autovacuum_vacuum_threshold = 25,
    autovacuum_analyze_scale_factor = 0.02,
    autovacuum_analyze_threshold = 25
  )`.execute(db);
  await sql`ALTER TABLE public.icloud_connection SET (
    fillfactor = 70,
    autovacuum_vacuum_scale_factor = 0.01,
    autovacuum_vacuum_threshold = 25
  )`.execute(db);
  await sql`ALTER TABLE public.icloud_resource SET (
    fillfactor = 80,
    autovacuum_vacuum_scale_factor = 0.02,
    autovacuum_vacuum_threshold = 50
  )`.execute(db);
  await sql`ALTER TABLE public.desktop_worker_session SET (
    fillfactor = 70,
    autovacuum_vacuum_scale_factor = 0.01,
    autovacuum_vacuum_threshold = 25
  )`.execute(db);
  await sql`ALTER TABLE public.desktop_ml_task SET (
    fillfactor = 75,
    autovacuum_vacuum_scale_factor = 0.02,
    autovacuum_vacuum_threshold = 50
  )`.execute(db);
  await sql`ALTER TABLE public.desktop_ml_attempt SET (
    fillfactor = 80,
    autovacuum_vacuum_scale_factor = 0.02,
    autovacuum_vacuum_threshold = 50
  )`.execute(db);
  await sql`ALTER TABLE public.media_operation SET (
    fillfactor = 80,
    autovacuum_vacuum_scale_factor = 0.02,
    autovacuum_vacuum_threshold = 50
  )`.execute(db);
  await sql`ALTER TABLE public.job SET (
    fillfactor = 75,
    autovacuum_vacuum_scale_factor = 0.02,
    autovacuum_vacuum_threshold = 50
  )`.execute(db);
  await sql`ALTER TABLE public.job_attempt SET (fillfactor = 80)`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE public.job_attempt RESET (fillfactor)`.execute(db);
  await sql`ALTER TABLE public.job RESET (fillfactor, autovacuum_vacuum_scale_factor, autovacuum_vacuum_threshold)`.execute(
    db,
  );
  await sql`ALTER TABLE public.media_operation RESET (fillfactor, autovacuum_vacuum_scale_factor, autovacuum_vacuum_threshold)`.execute(
    db,
  );
  await sql`ALTER TABLE public.desktop_ml_attempt RESET (fillfactor, autovacuum_vacuum_scale_factor, autovacuum_vacuum_threshold)`.execute(
    db,
  );
  await sql`ALTER TABLE public.desktop_ml_task RESET (fillfactor, autovacuum_vacuum_scale_factor, autovacuum_vacuum_threshold)`.execute(
    db,
  );
  await sql`ALTER TABLE public.desktop_worker_session RESET (fillfactor, autovacuum_vacuum_scale_factor, autovacuum_vacuum_threshold)`.execute(
    db,
  );
  await sql`ALTER TABLE public.icloud_resource RESET (fillfactor, autovacuum_vacuum_scale_factor, autovacuum_vacuum_threshold)`.execute(
    db,
  );
  await sql`ALTER TABLE public.icloud_connection RESET (fillfactor, autovacuum_vacuum_scale_factor, autovacuum_vacuum_threshold)`.execute(
    db,
  );
  await sql`ALTER TABLE public."user" RESET (
    fillfactor,
    autovacuum_vacuum_scale_factor,
    autovacuum_vacuum_threshold,
    autovacuum_analyze_scale_factor,
    autovacuum_analyze_threshold
  )`.execute(db);
}
