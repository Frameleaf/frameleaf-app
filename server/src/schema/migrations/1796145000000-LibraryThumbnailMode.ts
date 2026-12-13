import { Kysely, sql } from 'kysely';

/**
 * FL-980: an external library can make a photo's thumbnails when someone first scrolls to it instead of during the
 * scan. Every library keeps making them ahead, as before.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE library ADD COLUMN "thumbnailMode" text NOT NULL DEFAULT 'ahead'`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE library DROP COLUMN "thumbnailMode"`.execute(db);
}
