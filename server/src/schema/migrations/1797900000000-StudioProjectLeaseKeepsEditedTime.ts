import { Kysely, sql } from 'kysely';

/**
 * FL-2233: opening a Studio project takes its writer lease, renews it while open and gives it back
 * on leaving. Those writes no longer move the project's `updatedAt`, which the library shows as
 * "Edited"; a write that changes anything else still does.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE OR REPLACE FUNCTION studio_project_updated_at()
  RETURNS TRIGGER
  LANGUAGE PLPGSQL
  AS $$
    DECLARE
      old_cmp public.studio_project;
    BEGIN
      old_cmp := OLD;
      old_cmp."leaseHolderId" := NEW."leaseHolderId";
      old_cmp."leaseClientId" := NEW."leaseClientId";
      old_cmp."leaseExpiresAt" := NEW."leaseExpiresAt";
      old_cmp."lastOpenedAt" := NEW."lastOpenedAt";
      IF NEW IS NOT DISTINCT FROM old_cmp THEN
        RETURN NEW;
      END IF;
      NEW."updatedAt" := clock_timestamp();
      NEW."updateId" := uuidv7();
      RETURN NEW;
    END;$$;`.execute(db);
  await sql`CREATE OR REPLACE TRIGGER "studio_project_updatedAt"
  BEFORE UPDATE ON "studio_project"
  FOR EACH ROW
  EXECUTE FUNCTION studio_project_updated_at();`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`CREATE OR REPLACE TRIGGER "studio_project_updatedAt"
  BEFORE UPDATE ON "studio_project"
  FOR EACH ROW
  EXECUTE FUNCTION updated_at();`.execute(db);
  await sql`DROP FUNCTION studio_project_updated_at();`.execute(db);
}
