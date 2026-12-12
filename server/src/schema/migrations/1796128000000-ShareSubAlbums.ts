import { Kysely, sql } from 'kysely';

/**
 * FL-2068: sharing an album with its sub-albums. A link keeps the choice as an option; `album_user_subtree` keeps it for
 * a member, and `album_user_inherited` records which memberships of sub-albums came from it.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE shared_link_option ADD COLUMN "includeSubAlbums" boolean NOT NULL DEFAULT false`.execute(db);
  for (const table of ['album_user_subtree', 'album_user_inherited']) {
    await sql`CREATE TABLE ${sql.table(table)} (
      "albumId" uuid NOT NULL,
      "userId" uuid NOT NULL,
      "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
      CONSTRAINT ${sql.id(`${table}_pkey`)} PRIMARY KEY ("albumId", "userId"),
      CONSTRAINT ${sql.id(`${table}_albumId_fkey`)} FOREIGN KEY ("albumId") REFERENCES album (id) ON UPDATE CASCADE ON DELETE CASCADE,
      CONSTRAINT ${sql.id(`${table}_userId_fkey`)} FOREIGN KEY ("userId") REFERENCES "user" (id) ON UPDATE CASCADE ON DELETE CASCADE
    )`.execute(db);
    await sql`CREATE INDEX ${sql.id(`${table}_userId_idx`)} ON ${sql.table(table)} ("userId")`.execute(db);
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE album_user_inherited`.execute(db);
  await sql`DROP TABLE album_user_subtree`.execute(db);
  await sql`ALTER TABLE shared_link_option DROP COLUMN "includeSubAlbums"`.execute(db);
}
