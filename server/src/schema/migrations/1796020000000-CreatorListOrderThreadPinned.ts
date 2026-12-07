import { Kysely, sql } from 'kysely';

/** FL-1966: an item's place in its playlist, board or album and the list's size; an account's own thread; its pinned post. */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE asset_source
      ADD COLUMN "playlistIndex" integer, ADD COLUMN "playlistCount" integer,
      ADD COLUMN "threadId" text, ADD COLUMN pinned boolean NOT NULL DEFAULT false;
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE asset_source
      DROP COLUMN "playlistIndex", DROP COLUMN "playlistCount", DROP COLUMN "threadId", DROP COLUMN pinned;
  `.execute(db);
}
