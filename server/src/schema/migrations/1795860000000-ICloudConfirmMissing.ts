import { Kysely, sql } from 'kysely';

/**
 * FL-1893: a photo a finished iCloud listing did not see was marked deleted in iCloud on that alone, and a rank
 * listing can skip one. Every photo marked that way becomes a suspect again, so the next sync asks Apple about it
 * and marks it gone only if Apple says so; one still in iCloud loses its "Deleted in iCloud" label.
 */
export async function up(db: Kysely<any>): Promise<void> {
  const {
    rows: [table],
  } = await sql<{ name: string | null }>`SELECT to_regclass('public.icloud_record')::text AS name`.execute(db);
  if (!table?.name) {
    return;
  }
  // Only rows that still hold the photo's own fields: a change-feed tombstone (empty fields) is Apple's own word
  // that the record was deleted, and brought back it would read as an empty live photo until looked up.
  await sql`UPDATE public.icloud_record SET deleted=false, fields=fields || '{"__icloudMissing":true}'::jsonb
    WHERE deleted AND (("recordType"='CPLAsset' AND fields ? 'masterRef') OR ("recordType"='CPLMaster' AND fields ? 'itemType'))`.execute(
    db,
  );
}

/** Nothing to undo: the next sync settles each suspect from Apple's answer. */
export async function down(): Promise<void> {}
