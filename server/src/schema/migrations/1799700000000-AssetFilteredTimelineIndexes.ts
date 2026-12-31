import { Kysely, sql } from 'kysely';

/**
 * Partial indexes for filtered timeline views (Favorites, Archive, Locked) so cold first loads
 * scan only the matching subset instead of the full `asset` table.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE INDEX IF NOT EXISTS "asset_owner_favorite_idx"
    ON public."asset" ("ownerId", "localDateTime")
    WHERE ("isFavorite" = true AND "deletedAt" IS NULL)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "asset_owner_archive_idx"
    ON public."asset" ("ownerId", "localDateTime")
    WHERE (visibility = 'archive'::asset_visibility_enum AND "deletedAt" IS NULL)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "asset_owner_locked_idx"
    ON public."asset" ("ownerId", "localDateTime")
    WHERE (visibility = 'locked'::asset_visibility_enum AND "deletedAt" IS NULL)`.execute(db);
}

/** Drops the filtered-timeline partial indexes; queries still work via the owner/date indexes. */
export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS public."asset_owner_favorite_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."asset_owner_archive_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."asset_owner_locked_idx"`.execute(db);
}
