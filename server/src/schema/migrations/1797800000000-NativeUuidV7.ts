import { Kysely, sql } from 'kysely';

const ALBUM_USER_AFTER_INSERT_BODY = `
    BEGIN
      UPDATE album SET "updatedAt" = clock_timestamp(), "updateId" = uuidv7()
      WHERE "id" IN (SELECT "albumId" FROM inserted_rows)
        AND NOT EXISTS (SELECT FROM inserted_rows WHERE role = 'owner');
      RETURN NULL;
    END
  `;

const UPDATE_ID_TRIGGER_BODY = `BEGIN NEW."updateId" := uuidv7(); RETURN NEW; END`;

/**
 * PostgreSQL 19 native UUIDv7 migration:
 * - Rewrites all public table column defaults from `immich_uuid_v7()` to native `uuidv7()`.
 * - Updates remaining trigger functions (`album_user_after_insert`, `tag_asset_update_id`,
 *   `pet_update_id`, `pet_observation_update_id`) to call native `uuidv7()`.
 * - Drops the superseded custom SQL helper `public.immich_uuid_v7(timestamptz)`.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    DO $$
    DECLARE
      rec record;
    BEGIN
      FOR rec IN
        SELECT
          n.nspname AS schema_name,
          c.relname AS table_name,
          a.attname AS column_name
        FROM pg_attrdef d
        JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
        JOIN pg_class c ON c.oid = d.adrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'p')
          AND NOT a.attisdropped
          AND pg_get_expr(d.adbin, d.adrelid) LIKE '%immich_uuid_v7%'
        ORDER BY c.relname, a.attname
      LOOP
        EXECUTE format(
          'ALTER TABLE %I.%I ALTER COLUMN %I SET DEFAULT uuidv7()',
          rec.schema_name,
          rec.table_name,
          rec.column_name
        );
      END LOOP;
    END $$;
  `.execute(db);

  await sql
    .raw(
      `CREATE OR REPLACE FUNCTION public.album_user_after_insert() RETURNS trigger LANGUAGE plpgsql AS $function$${ALBUM_USER_AFTER_INSERT_BODY}$function$`,
    )
    .execute(db);
  await sql
    .raw(
      `CREATE OR REPLACE FUNCTION public.tag_asset_update_id() RETURNS trigger LANGUAGE plpgsql AS $function$${UPDATE_ID_TRIGGER_BODY}$function$`,
    )
    .execute(db);
  await sql
    .raw(
      `CREATE OR REPLACE FUNCTION public.pet_update_id() RETURNS trigger LANGUAGE plpgsql AS $function$${UPDATE_ID_TRIGGER_BODY}$function$`,
    )
    .execute(db);
  await sql
    .raw(
      `CREATE OR REPLACE FUNCTION public.pet_observation_update_id() RETURNS trigger LANGUAGE plpgsql AS $function$${UPDATE_ID_TRIGGER_BODY}$function$`,
    )
    .execute(db);

  await sql`DROP FUNCTION IF EXISTS public.immich_uuid_v7(timestamp with time zone)`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql
    .raw(
      `CREATE OR REPLACE FUNCTION public.immich_uuid_v7(p_timestamp timestamp with time zone DEFAULT clock_timestamp()) RETURNS uuid LANGUAGE sql VOLATILE AS $$ SELECT uuidv7(p_timestamp - clock_timestamp()) $$`,
    )
    .execute(db);
}
