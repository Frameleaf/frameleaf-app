import { sql } from 'kysely';
import { LibraryThumbnailMode } from 'src/enum.js';

/**
 * FL-980 / FL-2033: the one place that decides whether an asset's thumbnails, preview and thumbhash wait for its
 * first view.
 *
 * In SQL, for the catch-ups (the nightly missing-thumbnails run and the unfinished-work check): an asset of an
 * on-demand library is left to its first view, so only what exists is checked. A correlated lookup of the
 * library's primary key, so a large library costs no extra query per asset.
 */
export const thumbnailsMadeAhead = sql<boolean>`not exists (
  select 1 from library
  where library.id = asset."libraryId" and library."thumbnailMode" = ${sql.lit(LibraryThumbnailMode.OnDemand)}
)`;

/** FL-2033: assets in an on-demand library can be processed by ML jobs without a stored preview. */
export const inOnDemandLibrary = sql<boolean>`exists (
  select 1 from library
  where library.id = asset."libraryId" and library."thumbnailMode" = ${sql.lit(LibraryThumbnailMode.OnDemand)}
)`;

/**
 * In a thumbnail job: true when it makes nothing because the asset waits for its first view. That is an asset of an
 * on-demand library with no thumbnail files yet. A view asks for them (`onDemand`); an asset that already has files
 * gets them made again as before (its file changed, or someone asked).
 */
export const thumbnailsWaitForView = (
  asset: { libraryThumbnailMode: string | null; files: unknown[] },
  { onDemand }: { onDemand?: boolean },
) => asset.libraryThumbnailMode === LibraryThumbnailMode.OnDemand && !onDemand && asset.files.length === 0;
