import { Kysely, sql } from 'kysely';

/**
 * FL-2034: optional 90-day eviction of unviewed previews in on-demand libraries, and a lightweight table recording
 * when each on-demand asset's thumbnail or preview was last served.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE public.library ADD COLUMN "evictUnusedPreviews" boolean NOT NULL DEFAULT false`.execute(db);
  await sql`
    CREATE TABLE public.asset_preview_view (
      "assetId" uuid NOT NULL,
      "lastViewedAt" timestamp with time zone NOT NULL DEFAULT now(),
      CONSTRAINT asset_preview_view_pkey PRIMARY KEY ("assetId"),
      CONSTRAINT "asset_preview_view_assetId_fkey" FOREIGN KEY ("assetId")
        REFERENCES public.asset (id) ON UPDATE CASCADE ON DELETE CASCADE
    )
  `.execute(db);
  await sql`
    CREATE INDEX "asset_preview_view_lastViewedAt_idx"
      ON public.asset_preview_view ("lastViewedAt")
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE IF EXISTS public.asset_preview_view`.execute(db);
  await sql`ALTER TABLE public.library DROP COLUMN "evictUnusedPreviews"`.execute(db);
}
