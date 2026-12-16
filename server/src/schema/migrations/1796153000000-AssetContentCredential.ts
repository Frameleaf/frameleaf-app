import { Kysely, sql } from 'kysely';

/**
 * FL-804: validated C2PA Content Credentials read from an asset's original file.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE asset_content_credential (
    "assetId" uuid NOT NULL,
    "activeManifest" jsonb,
    signer text,
    "signedAt" timestamp with time zone,
    "claimGenerator" text,
    "isAiGenerated" boolean NOT NULL DEFAULT false,
    "isAiEdited" boolean NOT NULL DEFAULT false,
    "validationOk" boolean NOT NULL DEFAULT false,
    "validationErrors" text[],
    "readVersion" smallint NOT NULL DEFAULT 1,
    CONSTRAINT asset_content_credential_pkey PRIMARY KEY ("assetId"),
    CONSTRAINT "asset_content_credential_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES asset (id) ON UPDATE CASCADE ON DELETE CASCADE
  )`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE asset_content_credential`.execute(db);
}
