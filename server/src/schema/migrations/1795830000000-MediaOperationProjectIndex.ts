import { Kysely, sql } from 'kysely';

/** FL-1855: the jobs of one Studio project, read when a full revision history makes room for a save. */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE INDEX IF NOT EXISTS "media_operation_projectId_idx" ON "media_operation" ("projectId") WHERE "projectId" IS NOT NULL`.execute(
    db,
  );
}

/** Drops the index; saving still works, only slower once a history is full. */
export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS "media_operation_projectId_idx"`.execute(db);
}
