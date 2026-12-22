import { Kysely, sql } from 'kysely';

/**
 * Supports `syncOrder: 'newest-first'` in `ICloudSyncRepository.claimBatch()` without scanning
 * and sorting unindexed JSONB `source->>'fileCreatedAt'` under the global staging advisory lock.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE INDEX "icloud_resource_claim_order_newest_idx" ON public.icloud_resource USING btree (
    "connectionId",
    (CASE WHEN status = 'committed' THEN 0 ELSE 1 END),
    (source->>'fileCreatedAt') DESC NULLS LAST,
    "createdAt" DESC,
    id
  ) WHERE "auditRequestId" IS NULL AND status IN ('pending', 'retry', 'staging', 'validated', 'promoted', 'committed')`.execute(
    db,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS public."icloud_resource_claim_order_newest_idx"`.execute(db);
}
