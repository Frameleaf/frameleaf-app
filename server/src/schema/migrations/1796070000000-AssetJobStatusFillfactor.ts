import { Kysely, sql } from 'kysely';

/**
 * Each photo's `asset_job_status` row is rewritten six to eight times as it is processed. On full pages every
 * rewrite moves the row and adds a primary key entry; with room left on the page it is rewritten in place (only the
 * primary key indexes this table). Pages written from now on, a new library's, keep that room.
 * ponytail: table storage options are not in the schema catalog, so nothing else records this setting.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE asset_job_status SET (fillfactor = 80)`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE asset_job_status RESET (fillfactor)`.execute(db);
}
