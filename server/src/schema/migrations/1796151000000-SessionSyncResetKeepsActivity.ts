import { Kysely, sql } from 'kysely';

/** FL-2103: marking a session for a sync reset is not a use of that device, so it no longer moves `updatedAt`. */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE OR REPLACE TRIGGER "session_updatedAt"
  BEFORE UPDATE ON "session"
  FOR EACH ROW
  WHEN (OLD."isPendingSyncReset" IS NOT DISTINCT FROM NEW."isPendingSyncReset")
  EXECUTE FUNCTION updated_at();`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`CREATE OR REPLACE TRIGGER "session_updatedAt"
  BEFORE UPDATE ON "session"
  FOR EACH ROW
  EXECUTE FUNCTION updated_at();`.execute(db);
}
