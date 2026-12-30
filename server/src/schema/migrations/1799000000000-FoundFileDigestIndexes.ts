import { Kysely, sql } from 'kysely';

/**
 * FL-2463: index `found_file` digests so each missing/damaged fix job looks up known copies directly
 * instead of scanning the table.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE INDEX IF NOT EXISTS "found_file_sha1_idx" ON public."found_file" ("sha1")
    WHERE ("sha1" IS NOT NULL)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "found_file_sha256_idx" ON public."found_file" ("sha256")
    WHERE ("sha256" IS NOT NULL)`.execute(db);
}

/** Drops the digest indexes; lookup still works, only slower on a large `found_file` table. */
export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS public."found_file_sha1_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."found_file_sha256_idx"`.execute(db);
}
