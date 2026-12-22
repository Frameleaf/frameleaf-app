import { AssetTypeEnum, searchAssets, type SearchFilter } from '@frameleaf/sdk';

/**
 * FL-2283: "Moments in your videos" follows the search's own filters. The scene and person-appearance
 * endpoints know nothing of the filter, so the videos they find are checked against it with one metadata
 * search: the search's filter, videos only, and an `or` of the found ids.
 */

/** The most `or` branches the server takes in one filter. */
const MAX_OR_BRANCHES = 64;

type TypeCondition = SearchFilter['type'];

const typeAllowsVideos = (type: TypeCondition) =>
  !type ||
  ((type.eq === undefined || type.eq === AssetTypeEnum.Video) &&
    (type.in === undefined || type.in.includes(AssetTypeEnum.Video)) &&
    type.ne !== AssetTypeEnum.Video &&
    !type.notIn?.includes(AssetTypeEnum.Video));

/** False when the filter can only match photos ("Media type: Image"), so no video moment belongs. */
export const filterAllowsVideos = (filter: SearchFilter | undefined): boolean =>
  typeAllowsVideos(filter?.type) && (!filter?.or?.length || filter.or.some((branch) => typeAllowsVideos(branch.type)));

/**
 * The filters that, searched together, find which of `assetIds` the filter keeps: each is the filter with
 * videos only and its `or` distributed over a share of the ids, so no request passes the branch limit.
 */
export const videoScopeFilters = (filter: SearchFilter, assetIds: readonly string[]): SearchFilter[] => {
  const ids = [...new Set(assetIds)];
  const branches = (filter.or?.length ? filter.or : [{}]).filter(
    (branch) => branch.id === undefined && typeAllowsVideos(branch.type),
  );
  if (ids.length === 0 || branches.length === 0 || !filterAllowsVideos(filter)) {
    return [];
  }
  const perRequest = Math.max(1, Math.floor(MAX_OR_BRANCHES / branches.length));
  const filters: SearchFilter[] = [];
  for (let start = 0; start < ids.length; start += perRequest) {
    const chunk = ids.slice(start, start + perRequest);
    filters.push({
      ...filter,
      type: { eq: AssetTypeEnum.Video },
      or: branches.flatMap((branch) => chunk.map((id) => ({ ...branch, id: { eq: id } }))),
    });
  }
  return filters;
};

/** The ids among `assetIds` that the search's filter keeps; every id when there is no filter. */
export const videosInFilter = async (
  filter: SearchFilter | undefined,
  assetIds: readonly string[],
  signal?: AbortSignal,
): Promise<Set<string>> => {
  if (!filter) {
    return new Set(assetIds);
  }
  const requests = videoScopeFilters(filter, assetIds);
  const answers = await Promise.all(
    requests.map((scoped) =>
      searchAssets({ metadataSearchDto: { filter: scoped, size: assetIds.length } }, { signal }),
    ),
  );
  return new Set(answers.flatMap((answer) => answer.assets.items.map((item) => item.id)));
};

/**
 * FL-2283: the one way a row of video results ("Moments in your videos", the scenes and a person's videos)
 * keeps to the search's filter. Nothing when the filter only takes photos; otherwise the items whose video
 * the filter keeps, in their order. Every such row routes through here, so none can show a video the grid
 * below would leave out.
 */
export const keepVideosInFilter = async <T extends { assetId: string }>(
  filter: SearchFilter | undefined,
  items: readonly T[],
  signal?: AbortSignal,
): Promise<T[]> => {
  if (!filter) {
    return [...items];
  }
  if (!filterAllowsVideos(filter)) {
    return [];
  }
  const kept = await videosInFilter(
    filter,
    items.map((item) => item.assetId),
    signal,
  );
  return items.filter((item) => kept.has(item.assetId));
};
