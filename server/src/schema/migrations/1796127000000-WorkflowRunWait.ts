import { Kysely, sql } from 'kysely';

/** FL-1976: runs stopped at a Wait, Ask me first or At most block, and what each needs to carry on. */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE workflow_run_wait (
    id uuid NOT NULL,
    "workflowId" uuid NOT NULL,
    "ownerId" uuid NOT NULL,
    "assetId" uuid NOT NULL,
    "runId" uuid NOT NULL,
    "stepId" text NOT NULL,
    reason text NOT NULL,
    "resumeAt" timestamp with time zone,
    answer text,
    "resumedAt" timestamp with time zone,
    "finishedAt" timestamp with time zone,
    state jsonb NOT NULL,
    "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT workflow_run_wait_pkey PRIMARY KEY (id),
    CONSTRAINT "workflow_run_wait_workflowId_fkey" FOREIGN KEY ("workflowId") REFERENCES workflow (id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT "workflow_run_wait_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "user" (id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT workflow_run_wait_reason_check CHECK (reason = ANY (ARRAY['wait'::text, 'ask'::text, 'limit'::text]))
  )`.execute(db);
  await sql`CREATE INDEX workflow_run_wait_due ON workflow_run_wait ("createdAt") WHERE ("finishedAt" IS NULL)`.execute(
    db,
  );
  await sql`CREATE INDEX workflow_run_wait_step ON workflow_run_wait ("workflowId", "stepId", "resumedAt")`.execute(db);
  await sql`CREATE INDEX workflow_run_wait_asking ON workflow_run_wait ("ownerId") WHERE ((reason = 'ask'::text) AND ("resumedAt" IS NULL))`.execute(
    db,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE workflow_run_wait`.execute(db);
}
