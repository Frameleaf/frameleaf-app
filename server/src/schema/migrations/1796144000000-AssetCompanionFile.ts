import { Kysely, sql } from 'kysely';

/**
 * FL-1036: an iPhone photo's Photos adjustment data (AAE) and its unedited original, one of each per asset.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE asset_companion_file (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    "assetId" uuid NOT NULL,
    kind text NOT NULL,
    path text NOT NULL,
    checksum bytea NOT NULL,
    size bigint NOT NULL,
    "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT asset_companion_file_pkey PRIMARY KEY (id),
    CONSTRAINT "asset_companion_file_assetId_kind_uq" UNIQUE ("assetId", kind),
    CONSTRAINT "asset_companion_file_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES asset (id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT asset_companion_file_kind_check CHECK (kind = ANY (ARRAY['ios-adjustment'::text, 'ios-unadjusted'::text]))
  )`.execute(db);
  await sql`CREATE INDEX asset_companion_file_path_idx ON asset_companion_file (path)`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE asset_companion_file`.execute(db);
}
