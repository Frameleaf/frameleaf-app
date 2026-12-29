import { ImageEnrichmentFilter, SearchDescriptionStatus, SearchSensitivity, type SearchFilter } from '@frameleaf/sdk';
import type { DiscoveryQuery } from '$lib/components/discovery/query';

/** The filter condition that says what each `imageEnrichment` value says (FL-2484). */
const AS_FILTER: Readonly<Record<ImageEnrichmentFilter, Pick<SearchFilter, 'descriptionStatus' | 'sensitivity'>>> = {
  [ImageEnrichmentFilter.MissingImageDescription]: { descriptionStatus: { any: [SearchDescriptionStatus.Missing] } },
  [ImageEnrichmentFilter.ImageDescriptionFailed]: { descriptionStatus: { any: [SearchDescriptionStatus.Failed] } },
  [ImageEnrichmentFilter.Nsfw]: { sensitivity: { any: [SearchSensitivity.Flagged] } },
  [ImageEnrichmentFilter.NsfwReview]: { sensitivity: { any: [SearchSensitivity.NeedsReview] } },
  [ImageEnrichmentFilter.NsfwReviewed]: { sensitivity: { any: [SearchSensitivity.Reviewed] } },
  [ImageEnrichmentFilter.NsfwOverridden]: { sensitivity: { any: [SearchSensitivity.Overridden] } },
  [ImageEnrichmentFilter.NsfwDetectionFailed]: { sensitivity: { any: [SearchSensitivity.Failed] } },
  [ImageEnrichmentFilter.MissingNsfwDetection]: { sensitivity: { any: [SearchSensitivity.NotChecked] } },
};

/**
 * An older link or saved search keeps its description or review state beside the filter. 2.0 shows and
 * edits it as the filter it is, unless the filter already says something else about the same thing.
 */
export const modernEnrichment = (query: DiscoveryQuery): DiscoveryQuery => {
  const condition = query.imageEnrichment && AS_FILTER[query.imageEnrichment];
  if (!condition || Object.keys(condition).some((field) => Object.hasOwn(query.filter, field))) {
    return query;
  }
  const { imageEnrichment: _, ...rest } = query;
  return { ...rest, filter: { ...query.filter, ...condition } };
};
