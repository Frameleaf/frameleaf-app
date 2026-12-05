import { Kysely, sql } from 'kysely';

/**
 * FL-1903: an unsaved Generate try is marked when it is asked for (`unsavedAt`), with the working version from
 * before its session's first try (`baselineRevisionId`; null is the original). Save clears the mark; the hourly
 * cleanup puts the baseline back and removes tries left unsaved past the grace period.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE asset_generative_edit ADD COLUMN "unsavedAt" timestamp with time zone`.execute(db);
  await sql`ALTER TABLE asset_generative_edit ADD COLUMN "baselineRevisionId" uuid`.execute(db);
  await sql`CREATE INDEX "asset_generative_edit_unsavedAt_idx" ON asset_generative_edit ("unsavedAt") WHERE "unsavedAt" IS NOT NULL`.execute(
    db,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX "asset_generative_edit_unsavedAt_idx"`.execute(db);
  await sql`ALTER TABLE asset_generative_edit DROP COLUMN "baselineRevisionId"`.execute(db);
  await sql`ALTER TABLE asset_generative_edit DROP COLUMN "unsavedAt"`.execute(db);
}
