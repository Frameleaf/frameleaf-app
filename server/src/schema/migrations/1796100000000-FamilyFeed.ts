import { Kysely, sql } from 'kysely';

/**
 * FL-861: the family feed.
 * - `asset_reaction`: one emoji reaction per person, item and album or space (null: on the item itself).
 *   A primary key cannot hold the nullable album, so a unique index over COALESCE stands in for it.
 * - `feed_seen`: how far each person has read their feed, for the unseen badge.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE asset_reaction (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    "userId" uuid NOT NULL,
    "assetId" uuid NOT NULL,
    "albumId" uuid,
    emoji text NOT NULL,
    "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT asset_reaction_pkey PRIMARY KEY (id),
    CONSTRAINT "asset_reaction_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user" (id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT "asset_reaction_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES asset (id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT "asset_reaction_albumId_fkey" FOREIGN KEY ("albumId") REFERENCES album (id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT asset_reaction_emoji_check CHECK (emoji IN ('❤️', '😂', '😮', '😢', '👍', '🎉'))
  )`.execute(db);
  await sql`CREATE UNIQUE INDEX asset_reaction_user_asset_album_uq ON asset_reaction USING btree ("userId", "assetId", (COALESCE("albumId", '00000000-0000-0000-0000-000000000000'::uuid)))`.execute(
    db,
  );
  await sql`CREATE INDEX "asset_reaction_albumId_createdAt_idx" ON asset_reaction USING btree ("albumId", "createdAt")`.execute(
    db,
  );
  await sql`CREATE INDEX "asset_reaction_assetId_idx" ON asset_reaction USING btree ("assetId")`.execute(db);
  await sql`CREATE TABLE feed_seen (
    "userId" uuid NOT NULL,
    "seenAt" timestamp with time zone NOT NULL,
    CONSTRAINT feed_seen_pkey PRIMARY KEY ("userId"),
    CONSTRAINT "feed_seen_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user" (id) ON UPDATE CASCADE ON DELETE CASCADE
  )`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE feed_seen`.execute(db);
  await sql`DROP TABLE asset_reaction`.execute(db);
}
