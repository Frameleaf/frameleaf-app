import { sql } from 'kysely';
import type { Kysely, RawBuilder } from 'kysely';
import type { DB } from 'src/schema/index.js';

/**
 * FL-2099: the version of a photo everyone it is shared with is shown, as an id: the owner's current version, or the
 * version from before it while the current one is a generative try that is not saved yet. Null is the original.
 */
export const savedDevelopId = (assetId: RawBuilder<unknown>) => sql<string | null>`(
  SELECT CASE WHEN try."revisionId" IS NULL THEN working.id ELSE try."baselineRevisionId" END
  FROM public.asset_develop_revision working
  LEFT JOIN public.asset_generative_edit try ON try."revisionId" = working.id AND try."unsavedAt" IS NOT NULL
  WHERE working."assetId" = ${assetId} AND working."isCurrent"
)`;

/**
 * FL-2102, FL-2104: the photo takes the size and thumbhash of its saved version, so every grid, viewer and sync
 * answer has the shape of the picture it shows and a thumbnail address that changed with it. Without a saved version
 * nothing changes here: the original's own values need its files (`AssetDevelopService.showSavedVersion`).
 */
export const applySavedDevelop = (db: Kysely<DB>, assetId: string) =>
  sql`
    UPDATE public.asset photo
    SET width = saved.width, height = saved.height, thumbhash = coalesce(saved.thumbhash, photo.thumbhash)
    FROM public.asset_develop_revision saved
    WHERE photo.id = ${assetId}::uuid AND saved.id = ${savedDevelopId(sql`${assetId}::uuid`)}
      AND saved.width > 0 AND saved.height > 0 AND saved."previewPath" IS NOT NULL
      AND (photo.width, photo.height, photo.thumbhash) IS DISTINCT FROM
        (saved.width, saved.height, coalesce(saved.thumbhash, photo.thumbhash))
  `.execute(db);
