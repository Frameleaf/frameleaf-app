import { Kysely, sql } from 'kysely';

/** FL-1963: the iCloud items a duplicate merge pointed at a kept photo, read when that photo's details open; usually none. */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE INDEX IF NOT EXISTS icloud_resource_successor_idx ON public.icloud_resource ((source#>>'{_sync,successor,assetId}'))
    WHERE (source#>>'{_sync,successor,assetId}') IS NOT NULL`.execute(db);
}

/** Drops the index; "Added by" on a kept photo is then read by a scan of the owner's iCloud items. */
export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS icloud_resource_successor_idx`.execute(db);
}
