import { Kysely, sql } from 'kysely';

/** FL-1817: the tables a timeline reads; each statement that writes one notes its transaction in `timeline_change`. */
const TIMELINE_CHANGE_TABLES = [
  'asset',
  'asset_exif',
  'asset_lock',
  'stack',
  'album',
  'album_asset',
  'album_user',
  'tag',
  'tag_asset',
  'tag_closure',
  'asset_face',
  'person',
  'partner',
  'asset_favorite',
  // read by the rules that hide an owner's media from others (partners' timelines)
  'pet',
  'pet_observation',
  'studio_export_version',
  'studio_export_version_source',
  'user_metadata',
];

/**
 * FL-1817: a timeline summary held in memory is reused while no transaction that wrote a table a timeline reads
 * has committed since the snapshot it was read at, so an unchanged library is not scanned on every request.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE public.timeline_change (
      xid bigint NOT NULL,
      CONSTRAINT "timeline_change_pkey" PRIMARY KEY (xid)
    )
  `.execute(db);
  await sql`
    CREATE OR REPLACE FUNCTION timeline_change_log() RETURNS TRIGGER LANGUAGE PLPGSQL AS $$
    BEGIN
      INSERT INTO timeline_change (xid) VALUES (pg_current_xact_id()::text::bigint) ON CONFLICT DO NOTHING;
      RETURN NULL;
    END
    $$;
  `.execute(db);
  for (const table of TIMELINE_CHANGE_TABLES) {
    await sql`
      CREATE TRIGGER ${sql.id(`${table}_timeline_change`)} AFTER INSERT OR UPDATE OR DELETE ON ${sql.table(table)}
        FOR EACH STATEMENT EXECUTE FUNCTION timeline_change_log()
    `.execute(db);
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  for (const table of TIMELINE_CHANGE_TABLES) {
    await sql`DROP TRIGGER ${sql.id(`${table}_timeline_change`)} ON ${sql.table(table)}`.execute(db);
  }
  await sql`DROP FUNCTION timeline_change_log()`.execute(db);
  await sql`DROP TABLE public.timeline_change`.execute(db);
}
