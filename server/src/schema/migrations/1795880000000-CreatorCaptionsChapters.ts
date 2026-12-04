import { Kysely, sql } from 'kysely';

/** FL-1900: a saved video keeps the site's captions (files beside its cover) and its chapters. */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE public.asset_source
    ADD COLUMN IF NOT EXISTS captions jsonb NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS chapters jsonb NOT NULL DEFAULT '[]'::jsonb`.execute(db);
}

/** Drops both; the caption files they listed are left for the orphan sweep of the thumbnails folder. */
export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE public.asset_source DROP COLUMN IF EXISTS captions, DROP COLUMN IF EXISTS chapters`.execute(db);
}
