import { Kysely, sql } from 'kysely';

/**
 * FL-887: upload-only links. A link can take items without showing any, ask visitors for their name and stop after a
 * number of items; `shared_link_upload` records each item added through a link, with the name given.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE shared_link
    ADD COLUMN "uploadOnly" boolean NOT NULL DEFAULT false,
    ADD COLUMN "askUploaderName" boolean NOT NULL DEFAULT false,
    ADD COLUMN "uploadLimit" integer`.execute(db);
  await sql`CREATE TABLE shared_link_upload (
    "linkId" uuid NOT NULL,
    "assetId" uuid NOT NULL,
    "uploaderName" character varying,
    "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT shared_link_upload_pkey PRIMARY KEY ("linkId", "assetId"),
    CONSTRAINT "shared_link_upload_linkId_fkey" FOREIGN KEY ("linkId") REFERENCES shared_link (id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT "shared_link_upload_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES asset (id) ON UPDATE CASCADE ON DELETE CASCADE
  )`.execute(db);
  await sql`CREATE INDEX "shared_link_upload_assetId_idx" ON shared_link_upload ("assetId")`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE shared_link_upload`.execute(db);
  await sql`ALTER TABLE shared_link DROP COLUMN "uploadOnly", DROP COLUMN "askUploaderName", DROP COLUMN "uploadLimit"`.execute(
    db,
  );
}
