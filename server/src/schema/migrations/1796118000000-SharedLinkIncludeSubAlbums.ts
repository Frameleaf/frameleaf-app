import { Kysely, sql } from 'kysely';

/**
 * Shared link option to include all sub-albums and their media below a shared album or collection.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE shared_link_option ADD COLUMN "includeSubAlbums" boolean NOT NULL DEFAULT false`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE shared_link_option DROP COLUMN "includeSubAlbums"`.execute(db);
}
