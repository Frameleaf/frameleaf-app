import { Kysely, sql } from 'kysely';

/**
 * FL-2427: the smart search queue claims photos and their follow-ups apart. Without this index each claim would read
 * past the whole backlog of the other side.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE INDEX IF NOT EXISTS "job_claim_search" ON public.job
    ((case when name = 'SmartSearchPostprocess' then 1 else 0 end), "availableAt", "createdAt", id)
    WHERE queue = 'smartSearch' AND state IN ('pending', 'waiting')`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS public."job_claim_search"`.execute(db);
}
