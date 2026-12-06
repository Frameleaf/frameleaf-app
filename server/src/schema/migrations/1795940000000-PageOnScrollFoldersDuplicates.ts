import { Kysely, sql } from 'kysely';

/**
 * FL-1907: Folders and the duplicate review read a page at a time.
 * - `asset_owner_display_path_idx`: one folder's files are a range of the owner's paths.
 * - `fl_natural`: file names in the order the browser's natural sort gives (`img2` before `img10`).
 * - `asset_owner_duplicate_idx`: a review page picks its groups' ids before building their photos.
 * - `duplicate_review_summary`: each group's lane and suggestion, stored when the review builds it, so
 *   the lane counts and "Keep best copy in all" totals never build every group.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE COLLATION IF NOT EXISTS public.fl_natural (provider = icu, locale = 'und-u-kn-true')`.execute(db);
  await sql`CREATE INDEX asset_owner_display_path_idx ON public.asset USING btree ("ownerId", (COALESCE("libraryPath", "originalPath")) text_pattern_ops)`.execute(
    db,
  );
  await sql`CREATE INDEX asset_owner_duplicate_idx ON public.asset USING btree ("ownerId", "duplicateId") WHERE ("duplicateId" IS NOT NULL)`.execute(
    db,
  );
  await sql`
    CREATE TABLE public.duplicate_review_summary (
      "duplicateId" uuid NOT NULL,
      "ownerId" uuid NOT NULL,
      "memberKey" text NOT NULL,
      "same" boolean NOT NULL,
      "suggestable" boolean NOT NULL,
      "removeCount" integer NOT NULL,
      "removeBytes" bigint NOT NULL,
      "computedAt" timestamp with time zone NOT NULL,
      CONSTRAINT "duplicate_review_summary_pkey" PRIMARY KEY ("ownerId", "duplicateId"),
      CONSTRAINT "duplicate_review_summary_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES public."user" (id) ON UPDATE CASCADE ON DELETE CASCADE
    )
  `.execute(db);
  await sql`CREATE INDEX "duplicate_review_summary_ownerId_idx" ON public.duplicate_review_summary USING btree ("ownerId")`.execute(
    db,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE public.duplicate_review_summary`.execute(db);
  await sql`DROP INDEX public.asset_owner_duplicate_idx`.execute(db);
  await sql`DROP INDEX public.asset_owner_display_path_idx`.execute(db);
  await sql`DROP COLLATION IF EXISTS public.fl_natural`.execute(db);
}
