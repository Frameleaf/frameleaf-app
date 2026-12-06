import { Kysely, sql } from 'kysely';

/**
 * FL-794: the owner's switch that lets a shared space's editors change details (on by default), and the
 * log of those changes — an item's date, place or description, or the space's name for a person — with
 * the value each replaced, so it can be undone.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE album ADD COLUMN "editorsCanEditDetails" boolean NOT NULL DEFAULT true`.execute(db);
  await sql`CREATE TABLE shared_space_change (
    id uuid NOT NULL DEFAULT immich_uuid_v7(),
    "albumId" uuid NOT NULL,
    "actorId" uuid,
    "assetId" uuid,
    "personLinkId" uuid,
    before jsonb NOT NULL,
    after jsonb NOT NULL,
    "undoOfId" uuid,
    "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT shared_space_change_pkey PRIMARY KEY (id),
    CONSTRAINT "shared_space_change_albumId_fkey" FOREIGN KEY ("albumId") REFERENCES album (id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT "shared_space_change_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "user" (id) ON UPDATE CASCADE ON DELETE SET NULL,
    CONSTRAINT "shared_space_change_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES asset (id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT "shared_space_change_personLinkId_fkey" FOREIGN KEY ("personLinkId") REFERENCES shared_space_person (id) ON UPDATE CASCADE ON DELETE CASCADE
  )`.execute(db);
  await sql`CREATE INDEX "shared_space_change_albumId_createdAt_idx" ON shared_space_change ("albumId", "createdAt")`.execute(db);
  await sql`CREATE INDEX "shared_space_change_actorId_idx" ON shared_space_change ("actorId")`.execute(db);
  await sql`CREATE INDEX "shared_space_change_assetId_idx" ON shared_space_change ("assetId")`.execute(db);
  await sql`CREATE INDEX "shared_space_change_personLinkId_idx" ON shared_space_change ("personLinkId")`.execute(db);
  await sql`CREATE UNIQUE INDEX "shared_space_change_undoOfId_uq" ON shared_space_change ("undoOfId") WHERE ("undoOfId" IS NOT NULL)`.execute(
    db,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE shared_space_change`.execute(db);
  await sql`ALTER TABLE album DROP COLUMN "editorsCanEditDetails"`.execute(db);
}
