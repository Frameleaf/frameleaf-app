import { Kysely, sql } from 'kysely';

/** FL-2041: the Create jobs of an owner, read on every viewer open and when a source becomes Locked. */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE INDEX "media_operation_create_idx" ON "media_operation" ("ownerId", "createdAt") WHERE "kind" = 'cloud_ml_job' AND "snapshot" ? 'create'`.execute(
    db,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX "media_operation_create_idx"`.execute(db);
}
