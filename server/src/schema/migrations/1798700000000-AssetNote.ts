import { Kysely, sql } from 'kysely';

/** FL-2490: `asset_note`, the owner's private note on a photo or video. Starts empty; no photo's row is touched. */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE public.asset_note (
      "assetId" uuid NOT NULL,
      note text NOT NULL,
      CONSTRAINT asset_note_pkey PRIMARY KEY ("assetId"),
      CONSTRAINT "asset_note_assetId_fkey" FOREIGN KEY ("assetId")
        REFERENCES public.asset (id) ON UPDATE CASCADE ON DELETE CASCADE
    )
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE IF EXISTS public.asset_note`.execute(db);
}
