import { Kysely, sql } from 'kysely';

/** FL-2103: marking a session for a sync reset is not a use of that device, so it no longer moves `updatedAt`. */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE OR REPLACE FUNCTION session_updated_at()
  RETURNS TRIGGER
  LANGUAGE PLPGSQL
  AS $$
    BEGIN
        IF old."isPendingSyncReset" IS DISTINCT FROM new."isPendingSyncReset" THEN
          return new;
        END IF;
        new."updatedAt" = clock_timestamp();
        new."updateId" = uuidv7();
        return new;
    END;$$;`.execute(db);
  await sql`CREATE OR REPLACE TRIGGER "session_updatedAt"
  BEFORE UPDATE ON "session"
  FOR EACH ROW
  EXECUTE FUNCTION session_updated_at();`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`CREATE OR REPLACE TRIGGER "session_updatedAt"
  BEFORE UPDATE ON "session"
  FOR EACH ROW
  EXECUTE FUNCTION updated_at();`.execute(db);
  await sql`DROP FUNCTION session_updated_at();`.execute(db);
}
