import { Kysely, sql } from 'kysely';

/**
 * FL-1980: a saved item is in every playlist, board or album it was saved from, each with its own place.
 * Back-filled from the one list each source row held.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE asset_source_list (
    "sourceId" uuid NOT NULL,
    "listId" text NOT NULL,
    title text NOT NULL,
    "index" integer,
    "count" integer,
    "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT asset_source_list_pkey PRIMARY KEY ("sourceId", "listId"),
    CONSTRAINT "asset_source_list_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES asset_source (id) ON UPDATE NO ACTION ON DELETE CASCADE
  )`.execute(db);
  await sql`INSERT INTO asset_source_list ("sourceId", "listId", title, "index", "count", "createdAt")
    SELECT id, "playlistId", "playlistTitle", "playlistIndex", "playlistCount", "createdAt"
    FROM asset_source WHERE "playlistId" IS NOT NULL AND "playlistTitle" IS NOT NULL`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE asset_source_list`.execute(db);
}
