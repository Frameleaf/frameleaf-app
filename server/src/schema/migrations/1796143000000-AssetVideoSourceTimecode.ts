import { Kysely, sql } from 'kysely';

/**
 * FL-1930: each video's own start timecode, read by metadata extraction. Nullable with no default,
 * so adding it rewrites nothing; existing rows fill in when their metadata is next read.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE public.asset_video ADD COLUMN IF NOT EXISTS "sourceTimecode" text`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE public.asset_video DROP COLUMN IF EXISTS "sourceTimecode"`.execute(db);
}
