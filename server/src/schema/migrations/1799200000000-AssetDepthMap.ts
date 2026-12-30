import { Kysely, sql } from 'kysely';

/** FL-1021: `asset_depth_map`, small 8-bit PNG depth maps generated for photos in frame feeds. */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE public.asset_depth_map (
      "assetId" uuid NOT NULL,
      path text NOT NULL,
      width integer NOT NULL,
      height integer NOT NULL,
      "modelVersion" text NOT NULL,
      "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
      CONSTRAINT asset_depth_map_pkey PRIMARY KEY ("assetId"),
      CONSTRAINT "asset_depth_map_assetId_fkey" FOREIGN KEY ("assetId")
        REFERENCES public.asset (id) ON UPDATE CASCADE ON DELETE CASCADE
    )
  `.execute(db);
  await sql`CREATE INDEX "asset_depth_map_createdAt_idx" ON public.asset_depth_map ("createdAt")`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE IF EXISTS public.asset_depth_map`.execute(db);
}
