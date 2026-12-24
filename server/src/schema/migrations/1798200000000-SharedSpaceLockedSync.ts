import { sql } from 'kysely';
import type { Kysely } from 'kysely';

/**
 * FL-2411: Per-contributor opt-in allowing a contributor's Locked items in a shared space
 * to sync to other syncing members' libraries (staying Locked behind each recipient's PIN).
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS public.shared_space_locked_sync (
      "spaceId" uuid NOT NULL,
      "userId" uuid NOT NULL,
      "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
      CONSTRAINT shared_space_locked_sync_pkey PRIMARY KEY ("spaceId", "userId"),
      CONSTRAINT "shared_space_locked_sync_spaceId_userId_fkey"
        FOREIGN KEY ("spaceId", "userId")
        REFERENCES public.album_user ("albumId", "userId")
        ON UPDATE CASCADE ON DELETE CASCADE
    )
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS shared_space_locked_sync_user_idx
    ON public.shared_space_locked_sync ("userId")
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE IF EXISTS public.shared_space_locked_sync`.execute(db);
}
