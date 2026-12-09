import { Kysely, sql } from 'kysely';

/**
 * FL-856: a person in someone's People can be linked to an account on this server ("This is Alex"), at most once
 * per owner and account. A person-rule smart album (kind `person:<id>`) marks the items it holds with `person`.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE person ADD COLUMN "linkedUserId" uuid`.execute(db);
  await sql`ALTER TABLE person ADD CONSTRAINT "person_linkedUserId_fkey" FOREIGN KEY ("linkedUserId") REFERENCES "user" (id) ON UPDATE CASCADE ON DELETE SET NULL`.execute(
    db,
  );
  await sql`CREATE INDEX "person_linkedUserId_idx" ON person ("linkedUserId")`.execute(db);
  await sql`ALTER TABLE person ADD CONSTRAINT "person_ownerId_linkedUserId_uq" UNIQUE ("ownerId", "linkedUserId")`.execute(
    db,
  );
  await sql`ALTER TABLE smart_album_asset DROP CONSTRAINT "smart_album_asset_matchReason_check"`.execute(db);
  await sql`ALTER TABLE smart_album_asset ADD CONSTRAINT "smart_album_asset_matchReason_check" CHECK ("matchReason" = ANY (ARRAY['tag'::text, 'clip'::text, 'both'::text, 'person'::text]))`.execute(
    db,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DELETE FROM smart_album_asset WHERE "matchReason" = 'person'`.execute(db);
  await sql`ALTER TABLE smart_album_asset DROP CONSTRAINT "smart_album_asset_matchReason_check"`.execute(db);
  await sql`ALTER TABLE smart_album_asset ADD CONSTRAINT "smart_album_asset_matchReason_check" CHECK ("matchReason" = ANY (ARRAY['tag'::text, 'clip'::text, 'both'::text]))`.execute(
    db,
  );
  await sql`ALTER TABLE person DROP CONSTRAINT "person_ownerId_linkedUserId_uq"`.execute(db);
  await sql`DROP INDEX "person_linkedUserId_idx"`.execute(db);
  await sql`ALTER TABLE person DROP COLUMN "linkedUserId"`.execute(db);
}
