import { Kysely, sql } from 'kysely';

/** FL-958: `asset_rotation_suggestion` stores detected sideways/upside-down rotation suggestions per photo. */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE public.asset_rotation_suggestion (
      "assetId" uuid NOT NULL,
      degrees integer NOT NULL,
      confidence double precision NOT NULL,
      "dismissedAt" timestamp with time zone,
      "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
      "updatedAt" timestamp with time zone NOT NULL DEFAULT now(),
      CONSTRAINT asset_rotation_suggestion_pkey PRIMARY KEY ("assetId"),
      CONSTRAINT "asset_rotation_suggestion_assetId_fkey" FOREIGN KEY ("assetId")
        REFERENCES public.asset (id) ON UPDATE CASCADE ON DELETE CASCADE,
      CONSTRAINT "asset_rotation_suggestion_degrees_check" CHECK (degrees IN (90, 180, 270))
    )
  `.execute(db);

  await sql`
    CREATE INDEX "IDX_asset_rotation_suggestion_active"
      ON public.asset_rotation_suggestion ("assetId")
      WHERE "dismissedAt" IS NULL
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS public."IDX_asset_rotation_suggestion_active"`.execute(db);
  await sql`DROP TABLE IF EXISTS public.asset_rotation_suggestion`.execute(db);
}
