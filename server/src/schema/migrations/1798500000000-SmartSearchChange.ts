import { Kysely, sql } from 'kysely';

const scopeRefresh = (tables: string[]) =>
  sql.raw(`CREATE OR REPLACE FUNCTION public.asset_library_scope_refresh() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."libraryScope" = 'design' AND NEW."libraryScope" <> 'design' THEN
${tables.map((table) => `    UPDATE ${table} SET "updatedAt" = clock_timestamp() WHERE "assetId" = NEW.id;`).join('\n')}
  END IF;
  RETURN NEW;
END
$$`);

const SCOPED_TABLES = ['asset_exif', 'asset_edit', 'asset_face', 'asset_metadata', 'asset_ocr'];

/**
 * Tracks when each photo's smart search vector last changed, so clients fetch only what changed. A table of its own:
 * a volatile column on smart_search would rewrite every vector and rebuild the HNSW index during the upgrade.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE public.smart_search_change (
      "assetId" uuid NOT NULL,
      "updatedAt" timestamp with time zone NOT NULL DEFAULT now(),
      "updateId" uuid NOT NULL DEFAULT uuidv7(),
      CONSTRAINT smart_search_change_pkey PRIMARY KEY ("assetId"),
      CONSTRAINT "smart_search_change_assetId_fkey" FOREIGN KEY ("assetId")
        REFERENCES public.asset (id) ON UPDATE CASCADE ON DELETE CASCADE
    )
  `.execute(db);
  await sql`INSERT INTO public.smart_search_change ("assetId") SELECT "assetId" FROM public.smart_search`.execute(db);
  await sql`
    CREATE INDEX "smart_search_change_updateId_idx" ON public.smart_search_change USING btree ("updateId")
  `.execute(db);
  await sql`
    CREATE TRIGGER "smart_search_change_updatedAt" BEFORE UPDATE ON public.smart_search_change
      FOR EACH ROW EXECUTE FUNCTION public.updated_at()
  `.execute(db);

  await sql`
    CREATE FUNCTION public.smart_search_change_track() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.embedding IS NOT DISTINCT FROM OLD.embedding THEN
    RETURN NULL;
  END IF;
  INSERT INTO smart_search_change ("assetId") VALUES (NEW."assetId")
    ON CONFLICT ("assetId") DO UPDATE SET "updatedAt" = clock_timestamp();
  RETURN NULL;
END
$$
  `.execute(db);
  await sql`
    CREATE TRIGGER smart_search_change_track AFTER INSERT OR UPDATE ON public.smart_search
      FOR EACH ROW EXECUTE FUNCTION public.smart_search_change_track()
  `.execute(db);

  await sql`
    CREATE FUNCTION public.asset_lock_smart_search_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE smart_search_change SET "updatedAt" = clock_timestamp()
    WHERE "assetId" IN (SELECT "assetId" FROM OLD);
  RETURN NULL;
END
$$
  `.execute(db);
  await sql`
    CREATE TRIGGER asset_lock_smart_search_change AFTER DELETE ON public.asset_lock
      REFERENCING OLD TABLE AS old FOR EACH STATEMENT EXECUTE FUNCTION public.asset_lock_smart_search_change()
  `.execute(db);

  await scopeRefresh([...SCOPED_TABLES, 'smart_search_change']).execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await scopeRefresh(SCOPED_TABLES).execute(db);
  await sql`DROP TRIGGER IF EXISTS asset_lock_smart_search_change ON public.asset_lock`.execute(db);
  await sql`DROP FUNCTION IF EXISTS public.asset_lock_smart_search_change()`.execute(db);
  await sql`DROP TRIGGER IF EXISTS smart_search_change_track ON public.smart_search`.execute(db);
  await sql`DROP FUNCTION IF EXISTS public.smart_search_change_track()`.execute(db);
  await sql`DROP TABLE IF EXISTS public.smart_search_change`.execute(db);
}
