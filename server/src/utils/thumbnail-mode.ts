import { sql } from 'kysely';
import type { SystemConfig } from 'src/dtos/config.dto.js';
import { AssetType, LibraryThumbnailMode } from 'src/enum.js';
import {
  isFacialRecognitionEnabled,
  isImageDescriptionEnabled,
  isNsfwDetectionEnabled,
  isOcrEnabled,
  isSmartSearchEnabled,
} from 'src/utils/misc.js';

/**
 * FL-980: the one place that decides whether an asset's thumbnails, preview and thumbhash wait for its first view.
 *
 * In SQL, for the catch-ups (the nightly missing-thumbnails run and the unfinished-work check): an asset of an
 * on-demand library is left to its first view, so only what exists is checked. A correlated lookup of the
 * library's primary key, so a large library costs no extra query per asset.
 */
const madeAhead = sql<boolean>`not exists (
  select 1 from library
  where library.id = asset."libraryId" and library."thumbnailMode" = ${sql.lit(LibraryThumbnailMode.OnDemand)}
)`;

/** While machine learning reads previews (`previewsRead`), a photo of an on-demand library lacking one is caught up too. */
export const thumbnailsMadeAhead = (previewsRead = false) =>
  previewsRead ? sql<boolean>`(asset.type <> ${sql.lit(AssetType.Other)} or ${madeAhead})` : madeAhead;

/** Smart search, faces, text reading and descriptions read a photo's preview; none of them makes one. */
export const previewIsRead = (machineLearning: SystemConfig['machineLearning']) =>
  isSmartSearchEnabled(machineLearning) ||
  isFacialRecognitionEnabled(machineLearning) ||
  isOcrEnabled(machineLearning) ||
  isImageDescriptionEnabled(machineLearning) ||
  isNsfwDetectionEnabled(machineLearning);

/**
 * In a thumbnail job: true when it makes nothing because the asset waits for its first view. That is an asset of an
 * on-demand library with no thumbnail files yet, when no machine learning step needs its preview. A view asks for
 * them (`onDemand`); an asset that already has files gets them made again as before (its file changed, or someone
 * asked).
 */
export const thumbnailsWaitForView = (
  asset: { libraryThumbnailMode: string | null; type: AssetType; files: unknown[] },
  machineLearning: SystemConfig['machineLearning'],
  { onDemand }: { onDemand?: boolean },
) =>
  asset.libraryThumbnailMode === LibraryThumbnailMode.OnDemand &&
  !onDemand &&
  asset.files.length === 0 &&
  (asset.type === AssetType.Other || !previewIsRead(machineLearning));
