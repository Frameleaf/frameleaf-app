import { Kysely, sql } from 'kysely';

/**
 * FL-2104: a saved version keeps a small thumbnail and a thumbhash of its own, next to its preview. Versions from
 * before this get theirs from `AssetDevelopService`, a few at a time.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE public.asset_develop_revision ADD COLUMN "thumbhash" bytea, ADD COLUMN "thumbnailPath" text`.execute(
    db,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE public.asset_develop_revision DROP COLUMN "thumbhash", DROP COLUMN "thumbnailPath"`.execute(db);
}
