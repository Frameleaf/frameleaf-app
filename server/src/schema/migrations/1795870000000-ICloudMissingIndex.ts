import { Kysely, sql } from 'kysely';

/** FL-1893: the records a finished iCloud listing did not see, read on every listing step; usually none. */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE INDEX IF NOT EXISTS icloud_record_missing_idx ON public.icloud_record ("connectionId", "libraryKey", "recordId")
    WHERE NOT deleted AND fields ? '__icloudMissing'`.execute(db);
}

/** Drops the index; the sync still works, only slower on a large library. */
export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS icloud_record_missing_idx`.execute(db);
}
