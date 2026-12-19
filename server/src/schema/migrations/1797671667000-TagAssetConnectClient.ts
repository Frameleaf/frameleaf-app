import { Kysely, sql } from 'kysely';

/**
 * FL-2194: which connected app gave a photo a tag. An app bringing its keywords up to date takes away only its own.
 * Tags from before this have none and count as the person's.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE public.tag_asset ADD COLUMN "connectClientId" uuid`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE public.tag_asset DROP COLUMN "connectClientId"`.execute(db);
}
