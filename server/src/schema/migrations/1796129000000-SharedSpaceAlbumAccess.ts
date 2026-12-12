import { Kysely, sql } from 'kysely';

/**
 * FL-2070: an album its owner adds to a shared space is shared with the space, with or without its sub-albums. Links
 * made before this were promised to share nothing, so they keep a null and stay plain references.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE shared_space_album ADD COLUMN "includeSubAlbums" boolean`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE shared_space_album DROP COLUMN "includeSubAlbums"`.execute(db);
}
