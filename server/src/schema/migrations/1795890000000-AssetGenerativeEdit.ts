import { Kysely, sql } from 'kysely';

/**
 * FL-871: generative edits (Generative Develop). Each is one develop version whose master the ML worker generates;
 * the row records what was asked and, once it arrives, which model and destination made it.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE asset_generative_edit (
    id uuid NOT NULL DEFAULT uuid_generate_v4(),
    "assetId" uuid NOT NULL,
    "ownerId" uuid NOT NULL,
    "revisionId" uuid NOT NULL,
    mode text NOT NULL,
    prompt text NOT NULL,
    params jsonb NOT NULL,
    seed integer NOT NULL,
    model text,
    destination text,
    "referenceAssetId" uuid,
    "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT asset_generative_edit_pkey PRIMARY KEY (id),
    CONSTRAINT "asset_generative_edit_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES asset (id) ON UPDATE NO ACTION ON DELETE CASCADE,
    CONSTRAINT "asset_generative_edit_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "user" (id) ON UPDATE NO ACTION ON DELETE CASCADE,
    CONSTRAINT asset_generative_edit_mode_check CHECK (mode IN ('instruct','extend','relight','sky','transfer'))
  )`.execute(db);
  await sql`CREATE INDEX "asset_generative_edit_assetId_idx" ON asset_generative_edit ("assetId")`.execute(db);
  await sql`CREATE INDEX "asset_generative_edit_ownerId_idx" ON asset_generative_edit ("ownerId")`.execute(db);
  await sql`CREATE UNIQUE INDEX "asset_generative_edit_revisionId_idx" ON asset_generative_edit ("revisionId")`.execute(
    db,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE asset_generative_edit`.execute(db);
}
