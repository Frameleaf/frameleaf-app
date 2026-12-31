import { Kysely, sql } from 'kysely';

/**
 * FL-1031: track format-negotiated sibling variants (such as JPEG XL) alongside generated
 * preview and thumbnail `asset_file` rows without adding new `AssetFileType` enum values.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE public.asset_file_variant (
      id uuid NOT NULL DEFAULT public.frameleaf_uuidv7(),
      "assetFileId" uuid NOT NULL,
      format text NOT NULL,
      path text NOT NULL,
      size bigint NOT NULL,
      "sourceSize" bigint,
      "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
      "updatedAt" timestamp with time zone NOT NULL DEFAULT now(),
      CONSTRAINT asset_file_variant_pkey PRIMARY KEY (id),
      CONSTRAINT "asset_file_variant_assetFileId_format_uq" UNIQUE ("assetFileId", format),
      CONSTRAINT "asset_file_variant_assetFileId_fkey" FOREIGN KEY ("assetFileId")
        REFERENCES public.asset_file (id) ON UPDATE CASCADE ON DELETE CASCADE
    )
  `.execute(db);
  await sql`
    CREATE INDEX "asset_file_variant_format_idx"
      ON public.asset_file_variant (format)
  `.execute(db);
  await sql`
    CREATE TRIGGER "asset_file_variant_updatedAt"
      BEFORE UPDATE ON public.asset_file_variant
      FOR EACH ROW EXECUTE FUNCTION public.set_updated_at()
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE IF EXISTS public.asset_file_variant`.execute(db);
}
