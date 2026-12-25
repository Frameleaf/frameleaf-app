import { Kysely, sql } from 'kysely';

/**
 * FL-2436: rows every iCloud pass looks for and usually finds none of. Without these the search unpacks the stored
 * details of every file, and of every record, in the account.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE INDEX IF NOT EXISTS icloud_resource_events_idx ON public.icloud_resource ("connectionId", id)
    WHERE "auditRequestId" IS NULL AND source#>'{_sync,relations,events,0}' IS NOT NULL`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS icloud_record_unsupported_idx ON public.icloud_record ("connectionId")
    WHERE NOT deleted AND fields ? '__icloudUnsupported'`.execute(db);
}

/** Drops the indexes; the sync still works, only slower on a large library. */
export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS public.icloud_resource_events_idx`.execute(db);
  await sql`DROP INDEX IF EXISTS public.icloud_record_unsupported_idx`.execute(db);
}
