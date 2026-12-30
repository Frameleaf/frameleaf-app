import { Kysely, sql } from 'kysely';

/**
 * FL-2010: drop the four old list columns on `asset_source`, superseded by `asset_source_list` (FL-1980).
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE public.asset_source
      DROP COLUMN IF EXISTS "playlistId",
      DROP COLUMN IF EXISTS "playlistTitle",
      DROP COLUMN IF EXISTS "playlistIndex",
      DROP COLUMN IF EXISTS "playlistCount"
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE public.asset_source
      ADD COLUMN IF NOT EXISTS "playlistId" text,
      ADD COLUMN IF NOT EXISTS "playlistTitle" text,
      ADD COLUMN IF NOT EXISTS "playlistIndex" integer,
      ADD COLUMN IF NOT EXISTS "playlistCount" integer
  `.execute(db);
}
