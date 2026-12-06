import { Kysely, sql } from 'kysely';

/**
 * FL-1955: iCloud's Media Types are read from each photo's own fields now, so the sync no longer lists six smart
 * albums. Their memberships (reserved `smart:` albums) and listing checkpoints would only hold stale kinds.
 */
export async function up(db: Kysely<any>): Promise<void> {
  const {
    rows: [table],
  } = await sql<{ name: string | null }>`SELECT to_regclass('public.icloud_membership')::text AS name`.execute(db);
  if (!table?.name) {
    return;
  }
  await sql`DELETE FROM public.icloud_membership WHERE "sourceAlbumId" LIKE 'smart:%'`.execute(db);
  await sql`DELETE FROM public.icloud_checkpoint WHERE scope LIKE 'smart:%'`.execute(db);
}

/** Nothing to undo: a server that still lists smart albums lists them again on its next sync. */
export async function down(): Promise<void> {}
