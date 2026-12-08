import { Kysely, sql } from 'kysely';

/**
 * Album additions note their Connect events once per statement instead of once per row: each owner's event stream
 * row is locked and moved once per statement. Row by row, a folder sync or an import adding tens of thousands of
 * photos to albums updated that one row once per photo inside its transaction, each update slower than the last.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`DROP TRIGGER IF EXISTS connect_event_album_added ON album_asset`.execute(db);
  await sql`CREATE OR REPLACE FUNCTION connect_event_album_added() RETURNS TRIGGER LANGUAGE plpgsql AS $function$
    DECLARE owner_id uuid;
    BEGIN
      FOR owner_id IN SELECT DISTINCT a."ownerId" FROM inserted_album_asset n JOIN asset a ON a.id=n."assetId" ORDER BY 1 LOOP
        INSERT INTO connect_event_stream ("ownerId") VALUES (owner_id) ON CONFLICT DO NOTHING;
        PERFORM 1 FROM connect_event_stream WHERE "ownerId"=owner_id FOR UPDATE;
        WITH pending AS MATERIALIZED (
          SELECT s.source,s."assetId",s."albumId",row_number() OVER () AS ordinal
          FROM (SELECT 'album.asset.added:'||n."albumId"||':'||n."assetId"||':'||n."updateId" AS source,n."assetId",n."albumId"
            FROM inserted_album_asset n JOIN asset a ON a.id=n."assetId" WHERE a."ownerId"=owner_id) s
          WHERE NOT EXISTS (SELECT 1 FROM connect_event e WHERE e."ownerId"=owner_id AND e."sourceId"=s.source)
        ), moved AS (
          UPDATE connect_event_stream SET position=position+(SELECT count(*) FROM pending)
          WHERE "ownerId"=owner_id AND EXISTS (SELECT 1 FROM pending)
          RETURNING position-(SELECT count(*) FROM pending) AS base
        )
        INSERT INTO connect_event ("ownerId",position,"sourceId",event,"assetId","albumId","versionId",format)
          SELECT owner_id,moved.base+pending.ordinal,pending.source,'album.asset.added',pending."assetId",pending."albumId",NULL,NULL
          FROM pending CROSS JOIN moved;
      END LOOP;
      RETURN NULL;
    END$function$`.execute(db);
  await sql`CREATE TRIGGER connect_event_album_added AFTER INSERT ON album_asset
    REFERENCING NEW TABLE AS inserted_album_asset FOR EACH STATEMENT EXECUTE FUNCTION connect_event_album_added()`.execute(db);
}

/** The row-by-row trigger again. */
export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TRIGGER IF EXISTS connect_event_album_added ON album_asset`.execute(db);
  await sql`CREATE OR REPLACE FUNCTION connect_event_album_added() RETURNS TRIGGER LANGUAGE plpgsql AS $function$
    DECLARE asset_owner uuid;
    BEGIN
      SELECT "ownerId" INTO asset_owner FROM asset WHERE id=NEW."assetId";
      PERFORM connect_event_append(asset_owner,'album.asset.added:'||NEW."albumId"||':'||NEW."assetId"||':'||NEW."updateId",
        'album.asset.added',NEW."assetId",NEW."albumId",NULL,NULL);
      RETURN NEW;
    END$function$`.execute(db);
  await sql`CREATE TRIGGER connect_event_album_added AFTER INSERT ON album_asset FOR EACH ROW EXECUTE FUNCTION connect_event_album_added()`.execute(db);
}
