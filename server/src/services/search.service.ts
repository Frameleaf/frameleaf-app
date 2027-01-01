import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { LRUMap } from 'mnemonist';
import { resolve } from 'node:path';
import type { SystemConfig } from 'src/config.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { PhoneModelStream } from 'src/repositories/machine-learning.repository.js';
import type {
  AssetSearchBuilderV3Options,
  AssetSearchOptions,
  AssetSearchScope,
  EverywhereHits,
  MatchEvidence,
  SearchFacetOptions,
  SearchFacetResult,
} from 'src/repositories/search.repository.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { type AssetMapOptions, AssetResponseDto, type MapAsset, mapAsset } from 'src/dtos/asset-response.dto.js';
import { PersonResponseDto, mapPerson } from 'src/dtos/person.dto.js';
import {
  AskSearchDto,
  AskSearchResponseDto,
  EverywhereSearchDto,
  EverywhereSearchResponseDto,
  LargeAssetSearchDto,
  MetadataSearchDto,
  PlacesResponseDto,
  RandomSearchDto,
  SEARCH_FACET_DEFAULTS,
  SEARCH_FACET_DEFAULT_LIMIT,
  SMART_SEARCH_COPY_PAGE,
  SearchCityCountResponseDto,
  SearchFacetField,
  SearchFacetsDto,
  SearchFacetsResponseDto,
  SearchFilter,
  SearchHistogramDto,
  SearchHistogramResponseDto,
  SearchLandmarkResponseDto,
  SearchMatchKind,
  SearchMatchStatus,
  SearchPeopleDto,
  SearchPlacesDto,
  SearchResponseDto,
  SearchStatisticsResponseDto,
  SearchSuggestionRequestDto,
  SearchSuggestionType,
  SmartSearchCopyDto,
  SmartSearchCopyResponseDto,
  SmartSearchDto,
  SmartSearchModelResponseDto,
  SmartSearchReadyResponseDto,
  SmartSearchStatisticsResponseDto,
  SmartSearchWordsDto,
  SmartSearchWordsResponseDto,
  StatisticsSearchDto,
  isFullyAlbumConfined,
  isNewShapeRequest,
  mapPlaces,
} from 'src/dtos/search.dto.js';
import {
  AssetOrder,
  AssetType,
  AssetVisibility,
  CacheControl,
  LibraryScope,
  type LibraryViewScope,
  Permission,
  PhoneModelFileName,
  SyncEntityType,
  SystemMetadataKey,
} from 'src/enum.js';
import { costReusedRead } from 'src/queue/coalesced-task.js';
import { SpeechRepository } from 'src/repositories/speech.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { isGranted, requireElevatedPermission } from 'src/utils/access.js';
import {
  AskWords,
  describeSearch,
  takeAskDates,
  takeAskFavorite,
  takeAskRating,
  takeAskType,
} from 'src/utils/ask-search.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import {
  getHiddenContentQueryOptions,
  getPrivacyQueryOptions,
  markHiddenByRules,
  markPartnerLocked,
  requireSuppressedOnlyAccess,
} from 'src/utils/hidden-content.js';
import { getLockedOwnerId, getLockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import { isOcrEnabled, isSmartSearchEnabled } from 'src/utils/misc.js';
import { placeNameSpellings } from 'src/utils/place-names.js';
import { fromChecksum } from 'src/utils/request.js';
import { decodeSearchCursor, encodeSearchCursor } from 'src/utils/search-cursor.js';
import {
  CAMERA_NAME_COLUMNS,
  type EverywhereCursor,
  PLACE_NAME_COLUMNS,
  decodeEverywhereCursor,
  encodeEverywhereCursor,
  everywhereIdentity,
  matchKindBits,
  matchedName,
  namesMatch,
  searchWords,
  staleCursor,
  textExcerpt,
  withoutQuotes,
} from 'src/utils/search-everywhere.js';
import {
  applyLockedVisibilityPolicy,
  collectFilterIds,
  requirePetFilterAllowed,
  requireSourceFilterAllowed,
} from 'src/utils/search-filter.js';
import {
  NONSENSE_SEARCH_TEXTS,
  type SearchReach,
  countCloseMatches,
  hasSearchWords,
  similarSearchLine,
  textSearchLine,
} from 'src/utils/search-relevance.js';
import { SCALE_SAMPLE, copyIdentity, isScaleCurrent, parseVector, toBytes } from 'src/utils/smart-search-copy.js';
import { speechQuery } from 'src/utils/speech.js';

type AskName = { id: string; name: string };
type EverywhereScope = { options: AssetSearchBuilderV3Options; scope: AssetSearchScope };
/** What one kind found, or null when it could not be searched and is left out. */
type KindResult<T> = { status: SearchMatchStatus; found: T | null };
const NONSENSE_REACH_MS = 5 * 60_000;
const NONSENSE_RETRY_MS = 30_000;
const SLOW_SEARCH_MS = 1000;

/** How long the other kinds wait for the machine learning service before they answer without it. */
const EVERYWHERE_SMART_WAIT_MS = 10_000;

const startTimings = () => {
  const start = performance.now();
  const parts: string[] = [];
  let last = start;
  const mark = (part: string) => {
    const now = performance.now();
    parts.push(`${part} ${Math.round(now - last)}`);
    last = now;
  };
  return { parts, mark, total: () => Math.round(last - start) };
};
type Timings = ReturnType<typeof startTimings>;
const PLACE_PREPOSITIONS = new Set(['in', 'near', 'around', 'at', 'from', 'to']);
const EMBEDDING_CACHE_CAPACITY = 100;
const NONSENSE_CACHE_CAPACITY = 1000;
const DEFAULT_METADATA_PAGE_SIZE = 250;
const DEFAULT_SMART_PAGE_SIZE = 100;
const PLACE_RESULTS_LIMIT = 20;
/** Facets whose values are ids, so each count comes with a name. */
const LABELLED_FACETS = new Set([
  SearchFacetField.People,
  SearchFacetField.Tags,
  SearchFacetField.Pets,
  SearchFacetField.NamedPlaces,
  SearchFacetField.Landmarks,
  SearchFacetField.PersonCategories,
  SearchFacetField.Albums,
  SearchFacetField.AlbumSubtrees,
]);
/** Facets that name something with a permission of its own: an API key without it is not told (FL-2484). */
const FACET_PERMISSIONS: Partial<Record<SearchFacetField, Permission>> = {
  [SearchFacetField.People]: Permission.PersonRead,
  [SearchFacetField.PersonCategories]: Permission.PersonRead,
  [SearchFacetField.Tags]: Permission.TagRead,
  [SearchFacetField.Albums]: Permission.AlbumRead,
  [SearchFacetField.AlbumSubtrees]: Permission.AlbumRead,
  [SearchFacetField.NamedPlaces]: Permission.UserRead,
};
const COMMUNITY_RESULTS_LIMIT = 5;

@Injectable()
export class SearchService extends BaseService {
  @Inject(SpeechRepository) private speechRepository!: SpeechRepository;
  private readonly embeddingCache = new LRUMap<string, string>(EMBEDDING_CACHE_CAPACITY);
  private readonly nonsenseReach = new LRUMap<string, { at: number; reach: Promise<SearchReach[]> }>(
    NONSENSE_CACHE_CAPACITY,
  );

  async askSearch(auth: AuthDto, dto: AskSearchDto): Promise<AskSearchResponseDto> {
    const { localFeatures, machineLearning } = await this.getConfig({ withCache: false });
    if (!localFeatures.askSearch.enabled) {
      throw new BadRequestException('Ask Search is not enabled');
    }

    const plan = await this.buildAskSearchPlan(auth, dto.query, {
      page: dto.page,
      size: Math.min(dto.size ?? localFeatures.askSearch.maxResults, localFeatures.askSearch.maxResults),
    });
    const smart = plan.mode === 'smart' && isSmartSearchEnabled(machineLearning);
    if (plan.mode === 'smart' && !smart) {
      plan.mode = 'metadata';
      plan.warnings.push(`Visual search is off, so “${plan.visual}” was not searched.`);
      plan.visual = undefined;
    }
    const results = smart
      ? await this.searchSmart(
          auth,
          { ...plan.filters, query: plan.visual, language: dto.language },
          {
            // with a filter, every result matched something that was asked (FL-2113)
            endless: plan.hasFilters,
          },
        )
      : plan.hasFilters
        ? await this.searchMetadata(auth, plan.filters)
        : // nothing to search by is not the whole library
          await this.mapResponse([], { auth });
    if (smart && !plan.hasFilters && results.assets.closeMatches !== undefined) {
      // FL-2113: a search by looks alone ranks the whole library; past its close matches nothing matched
      results.assets.items = results.assets.items.slice(0, results.assets.closeMatches);
      results.assets.total = results.assets.items.length;
      results.assets.nextPage = null;
    }

    // FL-31: "Most answers shown" caps the whole answer, not each page: the page that reaches the
    // limit is trimmed and ends the answer, and nothing past it is ever returned.
    const maxResults = localFeatures.askSearch.maxResults;
    const offset = ((plan.filters.page ?? 1) - 1) * (plan.filters.size ?? maxResults);
    const items = results.assets.items.slice(0, Math.max(0, maxResults - offset));
    const reachedCap = offset + items.length >= maxResults;
    results.assets = {
      ...results.assets,
      items,
      count: items.length,
      total: Math.min(results.assets.total, maxResults),
      nextPage: reachedCap ? null : results.assets.nextPage,
      nextCursor: reachedCap ? null : results.assets.nextCursor,
    };

    return {
      query: dto.query,
      explanation: this.describeAskSearchPlan(plan),
      warnings: plan.warnings,
      plan: {
        mode: plan.mode,
        normalizedQuery: plan.normalizedQuery,
        filters: plan.filters,
      },
      results,
    };
  }

  async searchPerson(auth: AuthDto, dto: SearchPeopleDto): Promise<PersonResponseDto[]> {
    const queryOptions = {
      ...getHiddenContentQueryOptions(auth),
      withHidden: dto.withHidden,
      matchNotes: true,
    };
    const matches = await this.personRepository.getByName(auth.user.id, dto.name, queryOptions);
    return matches.map((person) => mapPerson(person));
  }

  async searchPlaces(auth: AuthDto, dto: SearchPlacesDto): Promise<PlacesResponseDto[]> {
    const englishMatches = await this.searchRepository.searchPlaces(dto.name);
    const communities = (await this.searchRepository.searchCommunities(dto.name, COMMUNITY_RESULTS_LIMIT)) ?? [];
    const localMatches = await this.getPlaceNameLanguage(auth)
      .then((lang) =>
        lang ? this.searchRepository.searchPlacesByLocalName(lang, placeNameSpellings(dto.name, lang)) : [],
      )
      .catch(() => []);

    const seenIds = new Set<number>();
    const combined: typeof englishMatches = [];
    for (const candidate of [...localMatches, ...englishMatches]) {
      if (seenIds.has(candidate.id)) {
        continue;
      }
      seenIds.add(candidate.id);
      combined.push(candidate);
      if (combined.length >= PLACE_RESULTS_LIMIT - communities.length) {
        break;
      }
    }

    const localizedById = await this.getLocalizedPlaces(auth, combined);
    const cities = combined.map((place) => {
      const placeNamesLocalized = localizedById.get(place.id);
      return {
        ...mapPlaces(place),
        ...(placeNamesLocalized ? { placeNamesLocalized } : {}),
      };
    });

    // A community of exactly that name comes right after the towns of exactly that name, the others last.
    const isNamed = ({ name }: { name: string }) => name.toLowerCase() === dto.name.trim().toLowerCase();
    const found = communities.map(({ admin1Name, city, ...place }) => ({
      ...place,
      ...(city && { city }),
      ...(admin1Name && { admin1name: admin1Name }),
    }));
    return [
      ...cities.toSpliced(
        cities.findLastIndex((place) => isNamed(place)) + 1,
        0,
        ...found.filter((place) => isNamed(place)),
      ),
      ...found.filter((place) => !isNamed(place)),
    ];
  }

  async getExploreData(auth: AuthDto) {
    const exploreOpts = {
      ...getHiddenContentQueryOptions(auth),
      maxFields: 12,
      minAssetsPerField: 5,
    };

    const hydrateSection = async (sectionPromise: Promise<{ fieldName: string; items: Array<{ data: string }> }>) => {
      const { fieldName, items } = await sectionPromise;
      const hydrated = await this.assetRepository.getByIdsWithAllRelationsButStacks(
        items.map((entry) => entry.data),
        auth.user.id,
        { ...exploreOpts, ownerId: auth.user.id },
      );
      return { fieldName, assets: hydrated };
    };

    const [citySection, recentSection] = await Promise.all([
      hydrateSection(this.assetRepository.getAssetIdByCity(auth.user.id, exploreOpts)),
      hydrateSection(this.assetRepository.getRecentlyCreatedAssetIds(auth.user.id, exploreOpts)),
    ]);

    const cityEntries = citySection.assets.map((asset) => ({
      value: asset.exifInfo!.city!,
      data: mapAsset(asset, { auth }),
    }));
    const recentEntries = recentSection.assets.map((asset) => ({
      value: asset.createdAt.toISOString(),
      data: mapAsset(asset, { auth }),
    }));

    const shown = [...cityEntries, ...recentEntries].map((entry) => entry.data);
    await markHiddenByRules(auth, shown, (ids, query) => this.assetRepository.getHiddenContentAssetIds(ids, query));
    await markPartnerLocked(auth, shown, (ids, ownerId) =>
      this.partnerOriginRepository.getPartnerCopyAssetIds(ids, ownerId),
    );
    await this.localizeAssetPlaces(auth, shown);

    return [
      { fieldName: citySection.fieldName, items: cityEntries },
      { fieldName: recentSection.fieldName, items: recentEntries },
    ];
  }

  async searchMetadata(auth: AuthDto, dto: MetadataSearchDto, withTotal = false): Promise<SearchResponseDto> {
    if (auth.sharedLink && !auth.sharedLink.showExif) {
      throw new BadRequestException('This link does not allow metadata search');
    }
    if (isNewShapeRequest(dto)) {
      return this.searchMetadataV3(auth, dto, withTotal);
    }

    const { suppressedOnly, ...filters } = dto;
    const visibilityGuard = this.resolveLegacyVisibility(auth, dto.visibility);
    requirePetFilterAllowed(auth, dto.petIds);

    const parsedChecksum = dto.checksum ? fromChecksum(dto.checksum) : undefined;
    let scopedUserIds: string[] | undefined;

    if (dto.albumIds && dto.albumIds.length > 0) {
      await this.requireAccess({ auth, ids: dto.albumIds, permission: Permission.AlbumRead });
      if (auth.desktopOfflineGrant) {
        scopedUserIds = [auth.user.id];
      }
    } else if (auth.sharedLink) {
      throw new BadRequestException('Shared link access is only allowed in combination with an albumIds filter');
    } else {
      scopedUserIds = auth.desktopOfflineGrant ? [auth.user.id] : this.getUserIdsToSearch(auth);
    }

    const currentPage = dto.page ?? 1;
    const pageSize = dto.size || DEFAULT_METADATA_PAGE_SIZE;
    const lockedOwnerId = auth.desktopOfflineGrant ? undefined : getLockedOwnerId(auth);
    const sharedSpaceLockedAlbumIds =
      lockedOwnerId && !auth.sharedLink && dto.albumIds?.length ? dto.albumIds : undefined;
    const queryOptions: AssetSearchOptions = {
      ...filters,
      checksum: parsedChecksum,
      ...getPrivacyQueryOptions(auth, suppressedOnly),
      visibility: visibilityGuard,
      lockedOwnerId,
      ...(sharedSpaceLockedAlbumIds && { sharedSpaceLockedAlbumIds }),
      hideLockedMotion: true,
      userIds: scopedUserIds,
      viewingUserId: auth.user.id,
      sharedLink: Boolean(auth.sharedLink),
      ...(auth.desktopOfflineGrant && { withSpaceContent: false }),
      orderDirection: dto.order ?? AssetOrder.Desc,
    };

    const { hasNextPage, items } = await this.searchRepository.searchMetadata(
      { page: currentPage, size: pageSize },
      queryOptions,
    );
    const result = await this.mapResponse(items, { auth }, { nextPage: hasNextPage ? String(currentPage + 1) : null });

    if (withTotal) {
      const stats = await this.searchRepository.searchStatistics(queryOptions);
      result.assets.total = stats.total;
    }

    return result;
  }

  private readonly statisticsReads = costReusedRead(
    async (options: AssetSearchOptions) => {
      const snapshot = await this.assetRepository.currentSnapshot().catch(() => {});
      return { snapshot, result: await this.searchRepository.searchStatistics(options) };
    },
    {
      current: async ({ snapshot }) =>
        !!snapshot && (await this.assetRepository.timelineUnchangedSince(snapshot)) !== undefined,
    },
  );

  private readonly statisticsV3Reads = costReusedRead(
    async ({ options, scope }: { options: AssetSearchBuilderV3Options; scope: AssetSearchScope }) => {
      const snapshot = await this.assetRepository.currentSnapshot().catch(() => {});
      return { snapshot, result: await this.searchRepository.searchStatisticsV3(options, scope) };
    },
    {
      minCostMs: 100,
      current: async ({ snapshot }) =>
        !!snapshot && (await this.assetRepository.timelineUnchangedSince(snapshot)) !== undefined,
    },
  );

  private readonly facetReads = costReusedRead(
    async ({
      legacy,
      v3,
      facetOptions,
    }: {
      legacy?: AssetSearchOptions;
      v3?: {
        options: AssetSearchBuilderV3Options;
        scope: AssetSearchScope;
      };
      facetOptions: SearchFacetOptions;
    }) => {
      const snapshot = await this.assetRepository.currentSnapshot().catch(() => {});
      const result = v3
        ? await this.searchRepository.searchFacetsV3(v3.options, v3.scope, facetOptions)
        : await this.searchRepository.searchFacets(legacy!, facetOptions);
      return { snapshot, result };
    },
    {
      current: async ({ snapshot }) =>
        !!snapshot && (await this.assetRepository.timelineUnchangedSince(snapshot)) !== undefined,
    },
  );

  async searchStatistics(auth: AuthDto, dto: StatisticsSearchDto): Promise<SearchStatisticsResponseDto> {
    if (isNewShapeRequest(dto)) {
      return this.searchStatisticsV3(auth, dto);
    }
    const legacyOpts = this.getLegacyStatisticsOptions(auth, dto);
    // OCR completion writes `ocr_search` / `asset_job_status`, which are outside `timeline_change`.
    if (legacyOpts.ocr) {
      return this.searchRepository.searchStatistics(legacyOpts);
    }
    const { result } = await this.statisticsReads(legacyOpts);
    return result;
  }

  /**
   * FL-49: facet counts for a search body. The body resolves exactly as POST /search/statistics does,
   * so the matched assets (and `total`) are the same; facets then only name the viewer's own people
   * and tags, and never a suppressed one while the session is locked. FL-326: locations are always
   * shared, so no owner's places are left out.
   */
  async searchFacets(auth: AuthDto, dto: SearchFacetsDto): Promise<SearchFacetsResponseDto> {
    const { facets: requested, facetLimit, facetCovers, collapseStacks, withPartners, ...body } = dto;
    // each facet once, in the order asked, without those this API key may not read
    const facets = [...new Set(requested ?? SEARCH_FACET_DEFAULTS)].filter((facet) => {
      const needed = FACET_PERMISSIONS[facet];
      return !needed || !auth.apiKey || isGranted({ requested: [needed], current: auth.apiKey.permissions });
    });
    const namesAlbums = facets.some((facet) => FACET_PERMISSIONS[facet] === Permission.AlbumRead);
    const facetOptions: SearchFacetOptions = {
      viewerId: auth.user.id,
      facets,
      limit: facetLimit ?? SEARCH_FACET_DEFAULT_LIMIT,
      suppressedPersonIds: auth.hiddenContent?.personIds ?? [],
      suppressedTagIds: auth.hiddenContent?.tagIds ?? [],
      suppressedPetIds: auth.hiddenContent?.petIds ?? [],
      ...(namesAlbums && {
        suppressedAlbumIds: await this.hiddenPartnerAlbumIds(auth.user.id),
        lockedAlbums: !auth.oauthApp && getLockedOwnerId(auth) === auth.user.id,
      }),
      covers: facetCovers ?? false,
      library: { collapseStacks, withPartners },
    };

    // Facets reading untracked tables (`user_place`, `person_category`, `asset_community`, `ocr_search`) bypass snapshot reuse.
    const untrackedFacets = new Set([
      SearchFacetField.NamedPlaces,
      SearchFacetField.PersonCategories,
      SearchFacetField.Community,
      SearchFacetField.Landmarks,
    ]);
    const readsUntrackedFacet = Boolean(body.ocr) || facets.some((facet) => untrackedFacets.has(facet));

    // the total comes from the facet statement itself: one scan of the matched assets, not two
    let result: SearchFacetResult;
    if (isNewShapeRequest(body)) {
      const { filter, scope } = await this.resolveSearchScopeV3(auth, body);
      const v3Options = {
        filter,
        ...getPrivacyQueryOptions(auth, body.suppressedOnly),
        imageEnrichment: body.imageEnrichment,
      };
      if (readsUntrackedFacet) {
        result = await this.searchRepository.searchFacetsV3(v3Options, scope, facetOptions);
      } else {
        ({ result } = await this.facetReads({
          v3: { options: v3Options, scope },
          facetOptions,
        }));
      }
    } else {
      const legacy = this.getLegacyStatisticsOptions(auth, body);
      if (readsUntrackedFacet) {
        result = await this.searchRepository.searchFacets(legacy, facetOptions);
      } else {
        ({ result } = await this.facetReads({ legacy, facetOptions }));
      }
    }
    const { total, rows } = result;

    return {
      total,
      facets: facetOptions.facets.map((fieldName) => ({
        fieldName,
        counts: rows
          .filter((row) => row.field === fieldName)
          .map(({ value, label, count, coverAssetId }) => ({
            ...(LABELLED_FACETS.has(fieldName) ? { value, label, count } : { value, count }),
            // only when asked for (Explore's cards): the newest match, inside the same scope as the count
            ...(facetOptions.covers && { coverAssetId }),
          })),
      })),
    };
  }

  /** FL-49: the search body's matches per local capture day, month or year (the palette's date histogram) */
  async searchHistogram(auth: AuthDto, dto: SearchHistogramDto): Promise<SearchHistogramResponseDto> {
    const { granularity, collapseStacks, withPartners, ...body } = dto;
    const library = { collapseStacks, withPartners };
    let buckets: Array<{ date: string; count: number }>;
    if (isNewShapeRequest(body)) {
      const { filter, scope } = await this.resolveSearchScopeV3(auth, body);
      buckets = await this.searchRepository.searchHistogramV3(
        { filter, ...getPrivacyQueryOptions(auth, body.suppressedOnly), imageEnrichment: body.imageEnrichment },
        scope,
        granularity,
        library,
      );
    } else {
      buckets = await this.searchRepository.searchHistogram(
        this.getLegacyStatisticsOptions(auth, body),
        granularity,
        library,
      );
    }

    return { granularity, total: buckets.reduce((sum, { count }) => sum + count, 0), buckets };
  }

  /**
   * FL-49: the palette's scope count for smart search: how many results the search itself has, down to
   * the same line (FL-2114), stopping at the cap.
   */
  async searchSmartStatistics(auth: AuthDto, dto: SmartSearchDto): Promise<SmartSearchStatisticsResponseDto> {
    const { machineLearning } = await this.getConfig({ withCache: false });
    if (!isSmartSearchEnabled(machineLearning)) {
      throw new BadRequestException('Smart search is not enabled');
    }
    if (!dto.query && !dto.queryAssetId) {
      throw new BadRequestException('Either `query` or `queryAssetId` must be set');
    }
    if (dto.queryAssetId) {
      await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [dto.queryAssetId] });
    }
    if (dto.visibility === AssetVisibility.Locked) {
      requireElevatedPermission(auth);
    }
    requireSuppressedOnlyAccess(auth, dto.suppressedOnly);
    if (dto.query && !hasSearchWords(dto.query)) {
      if (isNewShapeRequest(dto)) {
        // checked as the search itself is
        await this.resolveSearchScopeV3(auth, dto);
      }
      return { total: 0, capped: false };
    }

    const read = await this.machineLearningRepository.captureClipRead();
    if (isNewShapeRequest(dto)) {
      const { filter, scope } = await this.resolveSearchScopeV3(auth, dto);
      const embedding = await this.resolveEmbedding(auth, dto, machineLearning);
      const { rank } = await this.smartRank(auth, dto, embedding, scope.userIds, machineLearning, filter.libraryScope);
      const count = await this.searchRepository.searchSmartCountV3(
        { filter, ...getPrivacyQueryOptions(auth, dto.suppressedOnly), imageEnrichment: dto.imageEnrichment },
        scope,
        rank,
      );
      await read.assertCurrent();
      return count;
    }

    const { query: _query, queryAssetId: _queryAssetId, language: _language, page: _page, size: _size, ...rest } = dto;
    const embedding = await this.resolveEmbedding(auth, dto, machineLearning);
    const userIds = this.getUserIdsToSearch(auth);
    const { rank } = await this.smartRank(auth, dto, embedding, userIds, machineLearning, dto.libraryScope);
    const count = await this.searchRepository.searchSmartCount(this.getLegacyStatisticsOptions(auth, rest), rank);
    await read.assertCurrent();
    return count;
  }

  private resolveLegacyVisibility(
    auth: AuthDto,
    requested?: AssetVisibility,
  ): AssetVisibility | 'not-locked' | undefined {
    if (requested === AssetVisibility.Locked) {
      requireElevatedPermission(auth);
    }
    if (requested !== undefined) {
      return requested;
    }
    return auth.session?.hasElevatedPermission ? undefined : 'not-locked';
  }

  private getLegacyStatisticsOptions(auth: AuthDto, dto: Omit<StatisticsSearchDto, 'filter'>): AssetSearchOptions {
    const { suppressedOnly, ...filters } = dto;
    const visibility = this.resolveLegacyVisibility(auth, dto.visibility);
    return {
      ...filters,
      ...getPrivacyQueryOptions(auth, suppressedOnly),
      visibility,
      lockedOwnerId: getLockedOwnerId(auth),
      hideLockedMotion: true,
      userIds: this.getUserIdsToSearch(auth),
      viewingUserId: auth.user.id,
    };
  }

  async searchRandom(auth: AuthDto, dto: RandomSearchDto): Promise<AssetResponseDto[]> {
    if (isNewShapeRequest(dto)) {
      return this.searchRandomV3(auth, dto);
    }

    const { suppressedOnly, ...filters } = dto;
    const visibility = this.resolveLegacyVisibility(auth, dto.visibility);
    const limit = dto.size || DEFAULT_METADATA_PAGE_SIZE;

    const matched = await this.searchRepository.searchRandom(limit, {
      ...filters,
      ...getPrivacyQueryOptions(auth, suppressedOnly),
      visibility,
      lockedOwnerId: getLockedOwnerId(auth),
      hideLockedMotion: true,
      userIds: this.getUserIdsToSearch(auth),
      viewingUserId: auth.user.id,
    });

    return this.mapItems(auth, matched);
  }

  async searchLargeAssets(auth: AuthDto, dto: LargeAssetSearchDto): Promise<AssetResponseDto[]> {
    const { suppressedOnly, ...filters } = dto;
    const visibility = this.resolveLegacyVisibility(auth, dto.visibility);
    const limit = dto.size || DEFAULT_METADATA_PAGE_SIZE;

    const matched = await this.searchRepository.searchLargeAssets(limit, {
      ...filters,
      ...getPrivacyQueryOptions(auth, suppressedOnly),
      visibility,
      lockedOwnerId: getLockedOwnerId(auth),
      hideLockedMotion: true,
      userIds: this.getUserIdsToSearch(auth),
      viewingUserId: auth.user.id,
    });

    return this.mapItems(auth, matched);
  }

  /**
   * Gets smart search ready for a search about to be typed. The machine learning service unloads an idle model, so
   * this always asks it to convert words (a cached conversion would not load anything), then measures what the first
   * search would otherwise wait for.
   */
  async readySmartSearch(auth: AuthDto): Promise<SmartSearchReadyResponseDto> {
    const { machineLearning } = await this.getConfig({ withCache: false });
    if (!isSmartSearchEnabled(machineLearning)) {
      throw new BadRequestException('Smart search is not enabled');
    }

    const timings = startTimings();
    await this.encodeQuery(auth.user.id, NONSENSE_SEARCH_TEXTS[0], machineLearning, undefined, { fresh: true });
    timings.mark('model');
    await this.getNonsenseReach(auth, this.getUserIdsToSearch(auth), machineLearning);
    timings.mark('measure');
    this.logTimings('Smart search ready', timings);
    return { modelName: machineLearning.clip.modelName };
  }

  /** One page of the copy of the index an app ranks by itself: the photos new or changed since the last page it kept. */
  async copySmartSearch(auth: AuthDto, dto: SmartSearchCopyDto): Promise<SmartSearchCopyResponseDto> {
    const { machineLearning } = await this.getConfig({ withCache: false });
    if (!isSmartSearchEnabled(machineLearning)) {
      throw new BadRequestException('Smart search is not enabled');
    }

    const clipRead = await this.machineLearningRepository.captureClipRead();
    const { identity, scale } = await this.getCopyScale(auth, machineLearning.clip.modelName);
    if (scale.length === 0) {
      return { identity, scale, assetIds: [], vectors: '', after: null, hasMore: false };
    }

    const after = dto.identity === identity ? dto.after : undefined;
    const size = dto.size ?? SMART_SEARCH_COPY_PAGE;
    const { nowId } = await this.syncCheckpointRepository.getSettledNow();
    const rows = await this.syncRepository.assetSmartSearch.getVectors(
      {
        nowId,
        userId: auth.user.id,
        ack: after ? { type: SyncEntityType.AssetSmartSearchV1, updateId: after } : undefined,
        ...getHiddenContentQueryOptions(auth),
      },
      auth.user.id,
      size + 1,
    );
    const page = rows.slice(0, size);
    const vectors = page.map(({ embedding }) => parseVector(embedding));
    await clipRead.assertCurrent();
    if (vectors.some((vector) => vector.length !== scale.length)) {
      // the index is being rebuilt for another model right now
      throw new ConflictException('The smart search index is changing. Try again later.');
    }

    return {
      identity,
      scale,
      assetIds: page.map(({ assetId }) => assetId),
      vectors: toBytes(vectors, scale).toString('base64'),
      after: page.at(-1)?.updateId ?? after ?? null,
      hasMore: rows.length > size,
    };
  }

  /** What an app needs from the server to rank its copy by words it has not searched for before. */
  async convertSmartSearchWords(auth: AuthDto, dto: SmartSearchWordsDto): Promise<SmartSearchWordsResponseDto> {
    const { machineLearning } = await this.getConfig({ withCache: false });
    if (!isSmartSearchEnabled(machineLearning)) {
      throw new BadRequestException('Smart search is not enabled');
    }

    const clipRead = await this.machineLearningRepository.captureClipRead();
    const { identity } = await this.getCopyScale(auth, machineLearning.clip.modelName);
    if (!hasSearchWords(dto.query)) {
      return { identity, vector: [], line: null };
    }
    const embedding = await this.encodeQuery(auth.user.id, dto.query, machineLearning, dto.language);
    const { rank } = await this.smartRank(
      auth,
      { query: dto.query },
      embedding,
      this.getUserIdsToSearch(auth),
      machineLearning,
    );
    const line = rank.line;
    await clipRead.assertCurrent();
    return {
      identity,
      vector: parseVector(embedding),
      line:
        line?.bestUnder === undefined
          ? null
          : { unrelated: line.unrelated, atLeast: line.atLeast, bestUnder: line.bestUnder },
    };
  }

  /** The search model's text half, for an app that converts words itself. */
  async getSmartSearchModel(auth: AuthDto): Promise<SmartSearchModelResponseDto> {
    const modelName = await this.getPhoneModelName();
    const clipRead = await this.machineLearningRepository.captureClipRead();
    const { identity } = await this.getCopyScale(auth, modelName);
    const files = await this.machineLearningRepository.getPhoneModel(modelName);
    if (!files) {
      throw new NotFoundException('The search model has no version for phones');
    }
    await clipRead.assertCurrent();
    return { identity, files, nonsense: NONSENSE_SEARCH_TEXTS };
  }

  async getSmartSearchModelFile(name: PhoneModelFileName): Promise<PhoneModelStream> {
    const file = await this.machineLearningRepository.readPhoneModelFile(await this.getPhoneModelName(), name);
    if (!file) {
      throw new NotFoundException('The search model has no version for phones');
    }
    return file;
  }

  private async getPhoneModelName(): Promise<string> {
    const { machineLearning } = await this.getConfig({ withCache: false });
    if (!isSmartSearchEnabled(machineLearning)) {
      throw new BadRequestException('Smart search is not enabled');
    }
    const { modelName } = machineLearning.clip;
    if (await this.machineLearningRepository.clipIndexStale(modelName)) {
      throw new ConflictException('The smart search index is changing. Try again later.');
    }
    return modelName;
  }

  /** Measured once per index and kept, so every app's copy is written in the same steps. */
  private async getCopyScale(auth: AuthDto, modelName: string) {
    const rules = getHiddenContentQueryOptions(auth);
    const index = JSON.stringify([modelName, await this.machineLearningRepository.clipCacheKey(modelName)]);
    const stored = await this.systemMetadataRepository.get(SystemMetadataKey.SmartSearchScale);
    const available = await this.searchRepository.countEmbeddingsUpTo(SCALE_SAMPLE);
    if (stored && isScaleCurrent(stored, index, available)) {
      return { identity: copyIdentity(index, stored.scale, rules), scale: stored.scale };
    }
    const measured = await this.searchRepository.measureCopyScale(index, SCALE_SAMPLE);
    const scale = measured?.scale ?? [];
    return { identity: copyIdentity(index, scale, rules), scale };
  }

  async searchSmart(auth: AuthDto, dto: SmartSearchDto, { endless = false } = {}): Promise<SearchResponseDto> {
    if (isNewShapeRequest(dto)) {
      return this.searchSmartV3(auth, dto, endless);
    }

    const { suppressedOnly, ...filters } = dto;
    const visibility = this.resolveLegacyVisibility(auth, dto.visibility);

    const { machineLearning } = await this.getConfig({ withCache: false });
    if (!isSmartSearchEnabled(machineLearning)) {
      throw new BadRequestException('Smart search is not enabled');
    }

    requireSuppressedOnlyAccess(auth, dto.suppressedOnly);
    if (dto.query && !hasSearchWords(dto.query)) {
      return this.mapResponse([], { auth }, { nextPage: null });
    }

    const scopedUserIds = this.getUserIdsToSearch(auth);
    const clipRead = await this.machineLearningRepository.captureClipRead();
    const timings = startTimings();
    const queryEmbedding = await this.resolveEmbedding(auth, dto, machineLearning);
    timings.mark('words');
    const { rank, unrelated } = await this.smartRank(
      auth,
      dto,
      queryEmbedding,
      scopedUserIds,
      machineLearning,
      dto.libraryScope,
    );
    timings.mark('measure');

    const currentPage = dto.page ?? 1;
    const pageSize = dto.size || DEFAULT_SMART_PAGE_SIZE;
    const { hasNextPage, items } = await this.searchRepository.searchSmart(
      { page: currentPage, size: pageSize },
      {
        ...filters,
        ...getPrivacyQueryOptions(auth, suppressedOnly),
        userIds: scopedUserIds,
        viewingUserId: auth.user.id,
        ...rank,
        line: endless ? undefined : rank.line,
        visibility,
        lockedOwnerId: getLockedOwnerId(auth),
        hideLockedMotion: true,
      },
    );

    timings.mark('rank');
    this.logTimings('Smart search', timings);
    await clipRead.assertCurrent();

    const firstPageCloseCount = currentPage === 1 ? this.closeMatches(dto, items, unrelated) : undefined;
    const closeMatches = firstPageCloseCount === items.length && hasNextPage ? undefined : firstPageCloseCount;

    return this.mapResponse(
      items,
      { auth },
      {
        nextPage: hasNextPage ? String(currentPage + 1) : null,
        closeMatches,
      },
    );
  }

  /**
   * FL-2483: the words in everything at once. Each kind is looked up by the code its own search uses, then
   * `SearchRepository.searchEverywhere` joins them, so what the viewer may see is decided once, for all of them.
   */
  async searchEverywhere(auth: AuthDto, dto: EverywhereSearchDto): Promise<EverywhereSearchResponseDto> {
    if (auth.sharedLink) {
      throw new BadRequestException('Shared links cannot search everywhere');
    }
    const branches = [dto.filter ?? {}, ...(dto.filter?.or ?? [])];
    const { filter, scope } = await this.resolveSearchScopeV3(auth, {
      filter: {
        ...(branches.every(({ visibility }) => visibility === undefined) && {
          visibility: { in: [AssetVisibility.Timeline, AssetVisibility.Archive] },
        }),
        ...(branches.every(({ trashedAt }) => trashedAt === undefined) && { trashedAt: { eq: null } }),
        ...dto.filter,
      },
      libraryScope: dto.libraryScope,
    });
    const search: EverywhereScope = {
      options: { filter, ...getPrivacyQueryOptions(auth, dto.suppressedOnly), imageEnrichment: dto.imageEnrichment },
      scope,
    };

    const kinds = Object.values(SearchMatchKind);
    const identity = everywhereIdentity([
      auth.user.id,
      dto.query,
      kinds.filter((kind) => dto.foundIn?.includes(kind)),
      filter,
      dto.imageEnrichment,
      dto.suppressedOnly,
      dto.language,
    ]);
    const cursor = dto.cursor === undefined ? undefined : decodeEverywhereCursor(dto.cursor, identity);

    if (!hasSearchWords(dto.query)) {
      return {
        total: 0,
        capped: false,
        kinds: kinds.map((kind) => ({ kind, status: SearchMatchStatus.Ready, count: 0, capped: false })),
        items: [],
        nextCursor: null,
      };
    }

    const timings = startTimings();
    const { machineLearning, reverseGeocoding } = await this.getConfig({ withCache: false });
    const terms = searchWords(dto.query);
    const plain = withoutQuotes(dto.query);
    const run = async <T>(kind: SearchMatchKind, look: () => Promise<KindResult<T>>): Promise<KindResult<T>> => {
      if (cursor && (cursor.skipped & matchKindBits([kind])) !== 0) {
        return { status: cursor.status[kind], found: null };
      }
      try {
        return await look();
      } catch (error) {
        this.logger.warn(`Search everywhere goes on without "${kind}": ${error}`);
        return { status: SearchMatchStatus.Unavailable, found: null };
      }
    };
    const [shows, names, places, spoken, cameras] = await Promise.all([
      run(SearchMatchKind.Shows, () => this.findShown(auth, dto, search, machineLearning, cursor)),
      run(SearchMatchKind.Names, () => this.findNamed(auth, plain, terms)),
      run(SearchMatchKind.Places, () => this.findPlaces(auth, terms, reverseGeocoding.enabled)),
      run(SearchMatchKind.Spoken, () => this.findSpoken(auth, dto.query, search.options, cursor)),
      run(SearchMatchKind.Camera, () => this.findCameras(terms)),
    ]);
    timings.mark('kinds');

    const status: Record<SearchMatchKind, SearchMatchStatus> = {
      [SearchMatchKind.Shows]: shows.status,
      [SearchMatchKind.Names]: names.status,
      [SearchMatchKind.Places]: places.status,
      [SearchMatchKind.Text]: isOcrEnabled(machineLearning) ? SearchMatchStatus.Ready : SearchMatchStatus.Off,
      [SearchMatchKind.Spoken]: spoken.status,
      [SearchMatchKind.FileName]: SearchMatchStatus.Ready,
      [SearchMatchKind.Description]: SearchMatchStatus.Ready,
      [SearchMatchKind.Camera]: cameras.status,
    };
    const skipped = matchKindBits([
      ...(shows.found ? [] : [SearchMatchKind.Shows]),
      ...(names.found ? [] : [SearchMatchKind.Names]),
      ...(places.found ? [] : [SearchMatchKind.Places]),
      ...(spoken.found ? [] : [SearchMatchKind.Spoken]),
      ...(cameras.found ? [] : [SearchMatchKind.Camera]),
    ]);
    if (cursor && cursor.skipped !== skipped) {
      // without a kind the earlier pages had, its photos would come again among the others
      throw staleCursor();
    }

    const hits: EverywhereHits = {
      words: plain,
      mediaLocation: resolve(StorageCore.getMediaLocation()),
      shows: shows.found?.hits ?? [],
      closeUpTo: shows.found?.closeUpTo ?? null,
      spoken: spoken.found?.ids ?? [],
      personIds: names.found?.people.map(({ id }) => id) ?? [],
      petIds: names.found?.pets.map(({ id }) => id) ?? [],
      places: {
        names: places.found?.names ?? [],
        landmarkIds: places.found?.landmarks.map(({ id }) => id) ?? [],
        userPlaceIds: places.found?.userPlaces.map(({ id }) => id) ?? [],
      },
      cameras: cameras.found ?? [],
    };
    const wanted = dto.foundIn ?? kinds;
    const page = await this.searchRepository.searchEverywhere(search.options, scope, hits, {
      size: dto.size,
      kinds: matchKindBits(wanted),
      after: cursor,
    });
    timings.mark('join');

    const ids = page.rows.map(({ id }) => id);
    const spokenIds = page.rows
      .filter((row) => (row.kinds & matchKindBits([SearchMatchKind.Spoken])) !== 0)
      .map(({ id }) => id);
    const [assets, evidence, said] =
      ids.length === 0
        ? [[], new Map<string, MatchEvidence>(), new Map<string, never>()]
        : await Promise.all([
            this.searchRepository.getSearchAssets({ ...search.options, withExif: dto.withExif }, scope, ids),
            this.searchRepository.getMatchEvidence(ids, auth.user.id, hits),
            this.speechRepository.firstHits(auth, spokenIds, spoken.found?.clauses ?? []),
          ]);
    const mapped = await this.mapItems(auth, assets);
    const assetById = new Map(mapped.map((asset) => [asset.id, asset]));
    timings.mark('photos');
    this.logTimings('Search everywhere', timings);

    const nameOf = (list: AskName[] | undefined, found: string[]) =>
      list?.filter(({ id }) => found.includes(id)).map(({ name }) => name) ?? [];
    const placeKey = (place: Record<(typeof PLACE_NAME_COLUMNS)[number], string | null>) =>
      JSON.stringify(PLACE_NAME_COLUMNS.map((column) => place[column]));
    const placeLabels = new Map(places.found?.names.map((place) => [placeKey(place), place.label]));
    const describe = (kind: SearchMatchKind, id: string, fileName: string) => {
      const row = evidence.get(id);
      switch (kind) {
        case SearchMatchKind.Shows: {
          return {};
        }
        case SearchMatchKind.Names: {
          const found = [
            ...nameOf(names.found?.people, row?.personIds ?? []),
            ...nameOf(names.found?.pets, row?.petIds ?? []),
          ];
          return { text: found.join(', ') || undefined };
        }
        case SearchMatchKind.Places: {
          const [userPlace] = nameOf(places.found?.userPlaces, row?.userPlaceId ? [row.userPlaceId] : []);
          const [landmark] = nameOf(places.found?.landmarks, row?.landmarkId ? [row.landmarkId] : []);
          return { text: userPlace ?? landmark ?? (row && placeLabels.get(placeKey(row))) };
        }
        case SearchMatchKind.Text: {
          return { text: row && row.texts.length > 0 ? textExcerpt(row.texts.join(' '), terms) : undefined };
        }
        case SearchMatchKind.Spoken: {
          return said.get(id) ?? {};
        }
        case SearchMatchKind.FileName: {
          return { text: fileName, folder: row?.folder?.replaceAll(/^\/|\/$/g, '') || undefined };
        }
        case SearchMatchKind.Description: {
          return { text: row?.description ? textExcerpt(row.description, terms) : undefined };
        }
        case SearchMatchKind.Camera: {
          return {
            text:
              row &&
              matchedName(
                terms,
                CAMERA_NAME_COLUMNS.map((column) => row[column]),
              ),
          };
        }
      }
    };

    const last = page.rows.at(-1);
    const showsCapped = shows.found?.capped ?? false;
    return {
      total: page.total,
      capped: showsCapped && wanted.includes(SearchMatchKind.Shows),
      kinds: kinds.map((kind) => ({
        kind,
        status: status[kind],
        count: page.counts[kind],
        capped: kind === SearchMatchKind.Shows && showsCapped,
      })),
      items: page.rows.flatMap((row) => {
        // gone or hidden since the page was read
        const asset = assetById.get(row.id);
        if (!asset) {
          return [];
        }
        const matched = kinds.filter((kind) => (row.kinds & matchKindBits([kind])) !== 0);
        return [
          { asset, matches: matched.map((kind) => ({ kind, ...describe(kind, row.id, asset.originalFileName) })) },
        ];
      }),
      nextCursor:
        page.hasNextPage && last
          ? encodeEverywhereCursor({
              identity,
              tier: last.tier,
              position: last.position,
              id: last.id,
              status,
              skipped,
              closeUpTo: shows.found?.closeUpTo ?? null,
            })
          : null,
    };
  }

  /** What photos show: smart search, down to where its own results end. */
  private async findShown(
    auth: AuthDto,
    { query, language }: EverywhereSearchDto,
    { options, scope }: EverywhereScope,
    machineLearning: SystemConfig['machineLearning'],
    cursor?: EverywhereCursor,
  ) {
    if (!isSmartSearchEnabled(machineLearning)) {
      return { status: SearchMatchStatus.Off, found: null };
    }
    if (
      (await this.machineLearningRepository.clipIndexStale(machineLearning.clip.modelName)) ||
      (await this.searchRepository.countEmbeddingsUpTo(1)) === 0
    ) {
      return { status: SearchMatchStatus.Preparing, found: null };
    }

    const look = async () => {
      const read = await this.machineLearningRepository.captureClipRead();
      const dto = { query, language };
      const embedding = await this.resolveEmbedding(auth, dto, machineLearning);
      const { rank, unrelated } = await this.smartRank(
        auth,
        dto,
        embedding,
        scope.userIds,
        machineLearning,
        options.filter?.libraryScope,
      );
      const { hits, capped } = await this.searchRepository.searchSmartHits(options, scope, rank);
      await read.assertCurrent();
      return { hits, capped, close: this.closeMatches(dto, hits, unrelated) };
    };
    const { hits, capped, close } = await this.withinTime(look(), EVERYWHERE_SMART_WAIT_MS);

    // later pages keep the first page's line, or a photo added meanwhile would move others across it
    const firstLine = close === undefined || close === hits.length ? null : (hits[close - 1]?.searchDistance ?? -1);
    const closeUpTo = cursor ? cursor.closeUpTo : firstLine;
    return {
      status: SearchMatchStatus.Ready,
      found: {
        capped,
        closeUpTo,
        hits: hits.map(({ id, searchDistance }) => ({ id, distance: searchDistance })),
      },
    };
  }

  /** A service that hangs must not hold up what does not need it. */
  private async withinTime<T>(work: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** People and pets by name, as the viewer knows them: never a hidden one, nor a Locked one while locked. */
  private async findNamed(auth: AuthDto, query: string, terms: string[]) {
    const { people, pets } = await this.lookUpAskSearchName(auth, query, {});
    const isNamed = ({ name }: AskName) => namesMatch(terms, name);
    return {
      status: this.canResolveAskSearchPeople(auth) ? SearchMatchStatus.Ready : SearchMatchStatus.Unavailable,
      found: { people: people.filter((item) => isNamed(item)), pets: pets.filter((item) => isNamed(item)) },
    };
  }

  private readonly placeNameReads = costReusedRead(() => this.searchRepository.getPlaceNames());

  /** Communities, cities, provinces and countries, parks and attractions, and the viewer's own places, by any name shown for them. */
  private async findPlaces(auth: AuthDto, terms: string[], withLandmarks: boolean) {
    const language = await this.getPlaceNameLanguage(auth);
    const [written, landmarks, userPlaces] = await Promise.all([
      this.placeNameReads('all'),
      withLandmarks ? this.searchRepository.getLandmarkNames(language) : [],
      this.mapRepository.getUserPlaces(auth.user.id),
    ]);
    const localized = language ? await this.getLocalizedPlaceNames(auth, written) : new Map();
    return {
      status: SearchMatchStatus.Ready,
      found: {
        names: written.flatMap((place) => {
          const local = localized.get(place.id);
          const names = PLACE_NAME_COLUMNS.flatMap((column) => [
            column === 'community' ? null : local?.[column],
            place[column],
          ]);
          return namesMatch(terms, ...names) ? [{ ...place, label: matchedName(terms, names) }] : [];
        }),
        landmarks: landmarks.flatMap(({ id, name, localName }) =>
          namesMatch(terms, localName) || namesMatch(terms, name) ? [{ id, name: localName ?? name }] : [],
        ),
        userPlaces: userPlaces.filter(({ name }) => namesMatch(terms, name)),
      },
    };
  }

  private readonly cameraNameReads = costReusedRead(
    async () => {
      const snapshot = await this.assetRepository.currentSnapshot().catch(() => {});
      return { snapshot, result: await this.searchRepository.getCameraNames() };
    },
    {
      current: async ({ snapshot }) =>
        !!snapshot && (await this.assetRepository.timelineUnchangedSince(snapshot)) !== undefined,
    },
  );

  /** Cameras, lenses and credits, with the words in any of them: "canon r5" as well as "sarah studio". */
  private async findCameras(terms: string[]) {
    const { result: written } = await this.cameraNameReads('all');
    const found = written.filter((names) => namesMatch(terms, ...CAMERA_NAME_COLUMNS.map((column) => names[column])));
    return { status: SearchMatchStatus.Ready, found };
  }

  /** Spoken words and saved captions. What was heard before still answers while listening is off or behind. */
  private async findSpoken(
    auth: AuthDto,
    query: string,
    options: AssetSearchBuilderV3Options,
    cursor?: EverywhereCursor,
  ) {
    let clauses: string[][];
    try {
      clauses = speechQuery((query.match(/["“”]/g)?.length ?? 0) % 2 === 0 ? query : query.replaceAll(/["“”]/g, ' '));
    } catch {
      // nothing that could be said, such as an empty phrase
      clauses = [];
    }
    const [ids, status] = await Promise.all([
      clauses.length > 0 ? this.speechRepository.searchAssetIds(auth, options, clauses) : [],
      cursor?.status[SearchMatchKind.Spoken] ?? this.getSpokenStatus(auth.user.id),
    ]);
    return { status, found: { ids, clauses } };
  }

  private async getSpokenStatus(ownerId: string) {
    const settings = await this.speechRepository.settings(ownerId);
    if (!settings?.enabled) {
      return SearchMatchStatus.Off;
    }
    if (!settings.modelFingerprint) {
      return SearchMatchStatus.Preparing;
    }
    const { pending } = await this.speechRepository.status(ownerId);
    return pending > 0 ? SearchMatchStatus.Preparing : SearchMatchStatus.Ready;
  }

  private readonly assetsByCityReads = costReusedRead(
    async ({ userIds, options }: { userIds: string[]; options: ReturnType<typeof getHiddenContentQueryOptions> }) => {
      const snapshot = await this.assetRepository.currentSnapshot().catch(() => {});
      return { snapshot, rows: await this.searchRepository.getAssetsByCity(userIds, options) };
    },
    {
      current: async ({ snapshot }) =>
        !!snapshot && (await this.assetRepository.timelineUnchangedSince(snapshot)) !== undefined,
    },
  );

  private readonly cityAssetCountReads = costReusedRead(
    async ({ userIds, options }: { userIds: string[]; options: ReturnType<typeof getHiddenContentQueryOptions> }) => {
      const snapshot = await this.assetRepository.currentSnapshot().catch(() => {});
      return { snapshot, rows: await this.searchRepository.getCityAssetCounts(userIds, options) };
    },
    {
      current: async ({ snapshot }) =>
        !!snapshot && (await this.assetRepository.timelineUnchangedSince(snapshot)) !== undefined,
    },
  );

  async getAssetsByCity(auth: AuthDto): Promise<AssetResponseDto[]> {
    const scopedUserIds = this.getUserIdsToSearch(auth);
    const { rows: grouped } = await this.assetsByCityReads({
      userIds: scopedUserIds,
      options: getHiddenContentQueryOptions(auth),
    });
    return this.mapItems(auth, grouped, {});
  }

  async getCityAssetCounts(auth: AuthDto): Promise<SearchCityCountResponseDto[]> {
    // same owners as getAssetsByCity: partners who hide their locations contribute nothing
    const userIds = this.getUserIdsToSearch(auth);
    const { rows } = await this.cityAssetCountReads({
      userIds,
      options: getHiddenContentQueryOptions(auth),
    });
    return rows.map(({ city, count }) => ({ city, count: Number(count) }));
  }

  /**
   * Explore and Places read the visited landmarks on every visit; on a 900k library one count took 30 s. A read
   * over a second is reused for ten times as long as it took (`costReusedRead`), per owner set and privacy scope,
   * and only while no photo changed: one just locked, hidden, trashed or deleted is never in an answer (FL-2501).
   */
  private readonly landmarkReads = costReusedRead(
    async ({ userIds, options }: { userIds: string[]; options: ReturnType<typeof getHiddenContentQueryOptions> }) => {
      const snapshot = await this.assetRepository.currentSnapshot().catch(() => {});
      return { snapshot, rows: await this.searchRepository.getVisitedLandmarks(userIds, options) };
    },
    {
      current: async ({ snapshot }) =>
        !!snapshot && (await this.assetRepository.timelineUnchangedSince(snapshot)) !== undefined,
    },
  );

  async getVisitedLandmarks(auth: AuthDto): Promise<SearchLandmarkResponseDto[]> {
    const { reverseGeocoding } = await this.getConfig({ withCache: true });
    if (!reverseGeocoding.enabled) {
      return [];
    }
    const userIds = this.getUserIdsToSearch(auth);
    const { rows } = await this.landmarkReads({ userIds, options: getHiddenContentQueryOptions(auth) });
    const icons = this.mapRepository.getLandmarkIcons();
    // Overlapping places (a resort and its park, the Eiffel Tower and Champ de Mars) share their best photo:
    // in list order, each takes its best cover that an earlier card has not already shown.
    const shown = new Set<string>();
    return rows.map(({ coverAssetIds, ...row }) => {
      const coverAssetId = coverAssetIds.find((id) => !shown.has(id)) ?? coverAssetIds[0];
      shown.add(coverAssetId);
      return {
        ...row,
        coverAssetId,
        icon: icons.get(row.id),
        assetCount: Number(row.assetCount),
        firstTakenAt: new Date(row.firstTakenAt).toISOString(),
        lastTakenAt: new Date(row.lastTakenAt).toISOString(),
      };
    });
  }

  /** A landmark's brand icon. The pack is the same for everyone, so any signed-in caller or share link may read it. */
  getLandmarkIcon(id: string): FileDownloadResponse {
    const path = this.mapRepository.getLandmarkIconPath(id);
    if (!path) {
      throw new NotFoundException();
    }
    return new FileDownloadResponse({ path, contentType: 'image/png', cacheControl: CacheControl.PrivateWithCache });
  }

  async getSearchSuggestions(auth: AuthDto, dto: SearchSuggestionRequestDto): Promise<Array<string | null>> {
    const scopedUserIds = this.getUserIdsToSearch(auth);
    const values = await this.fetchSuggestionValues(scopedUserIds, dto, auth);
    return dto.includeNull ? [...values, null] : values;
  }

  private fetchSuggestionValues(
    userIds: string[],
    dto: SearchSuggestionRequestDto,
    auth: AuthDto,
  ): Promise<Array<string | null>> {
    const hiddenOpts = getHiddenContentQueryOptions(auth);

    switch (dto.type) {
      case SearchSuggestionType.COUNTRY: {
        return this.searchRepository.getCountries(userIds, hiddenOpts);
      }
      case SearchSuggestionType.STATE: {
        return this.searchRepository.getStates(userIds, { country: dto.country, ...hiddenOpts });
      }
      case SearchSuggestionType.CITY: {
        return this.searchRepository.getCities(userIds, { country: dto.country, state: dto.state, ...hiddenOpts });
      }
      case SearchSuggestionType.COMMUNITY: {
        return this.searchRepository.getCommunities(userIds, {
          country: dto.country,
          state: dto.state,
          city: dto.city,
          ...hiddenOpts,
        });
      }
      case SearchSuggestionType.CAMERA_MAKE: {
        return this.searchRepository.getCameraMakes(userIds, {
          model: dto.model,
          lensModel: dto.lensModel,
          ...hiddenOpts,
        });
      }
      case SearchSuggestionType.CAMERA_MODEL: {
        return this.searchRepository.getCameraModels(userIds, {
          make: dto.make,
          lensModel: dto.lensModel,
          ...hiddenOpts,
        });
      }
      case SearchSuggestionType.CAMERA_LENS_MODEL: {
        return this.searchRepository.getCameraLensModels(userIds, {
          make: dto.make,
          model: dto.model,
          ...hiddenOpts,
        });
      }
      default: {
        return Promise.resolve([]);
      }
    }
  }

  private async searchMetadataV3(auth: AuthDto, dto: MetadataSearchDto, withTotal = false): Promise<SearchResponseDto> {
    const { filter, scope } = await this.resolveSearchScopeV3(auth, dto);

    const { offset } = decodeSearchCursor(dto.cursor);
    const size = dto.size ?? 250;
    const options = {
      filter,
      ...getPrivacyQueryOptions(auth, dto.suppressedOnly),
      imageEnrichment: dto.imageEnrichment,
      withExif: dto.withExif,
      withPeople: dto.withPeople,
      withStacked: dto.withStacked,
      order: dto.orderBy,
    };
    const { hasNextPage, items } = await this.searchRepository.searchMetadataV3(
      { take: size, skip: offset },
      options,
      scope,
    );
    const response = await this.mapResponse(
      items,
      { auth },
      { nextCursor: hasNextPage ? encodeSearchCursor(offset + size) : null },
    );
    if (withTotal) {
      response.assets.total = (await this.searchRepository.searchStatisticsV3(options, scope)).total;
    }
    return response;
  }

  private async searchStatisticsV3(auth: AuthDto, dto: StatisticsSearchDto): Promise<SearchStatisticsResponseDto> {
    const { filter, scope } = await this.resolveSearchScopeV3(auth, dto);
    const options: AssetSearchBuilderV3Options = {
      filter,
      ...getPrivacyQueryOptions(auth, dto.suppressedOnly),
      imageEnrichment: dto.imageEnrichment,
    };
    const { result } = await this.statisticsV3Reads({ options, scope });
    return result;
  }

  private async searchRandomV3(auth: AuthDto, dto: RandomSearchDto): Promise<AssetResponseDto[]> {
    const { filter, scope } = await this.resolveSearchScopeV3(auth, dto);
    const items = await this.searchRepository.searchRandomV3(
      dto.size ?? 250,
      {
        filter,
        ...getPrivacyQueryOptions(auth, dto.suppressedOnly),
        imageEnrichment: dto.imageEnrichment,
        withExif: dto.withExif,
        withPeople: dto.withPeople,
        withStacked: dto.withStacked,
      },
      scope,
    );
    return this.mapItems(auth, items);
  }

  private async searchSmartV3(auth: AuthDto, dto: SmartSearchDto, endless: boolean): Promise<SearchResponseDto> {
    const { machineLearning } = await this.getConfig({ withCache: false });
    if (!isSmartSearchEnabled(machineLearning)) {
      throw new BadRequestException('Smart search is not enabled');
    }

    // FL-1655: the ranking is over a fixed set of candidates, so a page is an offset into it
    const { offset, lead } = decodeSearchCursor(dto.cursor);
    requireSuppressedOnlyAccess(auth, dto.suppressedOnly);
    if (dto.query && !hasSearchWords(dto.query)) {
      // the request is still checked, so a search that is not allowed says so whatever its words
      await this.resolveSearchScopeV3(auth, dto);
      return this.mapResponse([], { auth }, { nextCursor: null });
    }

    const read = await this.machineLearningRepository.captureClipRead();
    const timings = startTimings();
    const [{ filter, scope }, embedding] = await Promise.all([
      this.resolveSearchScopeV3(auth, dto),
      this.resolveEmbedding(auth, dto, machineLearning),
    ]);
    timings.mark('words');
    const { rank, unrelated } = await this.smartRank(
      auth,
      dto,
      embedding,
      scope.userIds,
      machineLearning,
      filter.libraryScope,
    );
    timings.mark('measure');

    const size = dto.size ?? 100;
    const { hasNextPage, items } = await this.searchRepository.searchSmartV3(
      { take: size, skip: offset, lead },
      {
        filter,
        withExif: dto.withExif,
        ...rank,
        line: endless ? undefined : rank.line,
        ...getPrivacyQueryOptions(auth, dto.suppressedOnly),
        imageEnrichment: dto.imageEnrichment,
      },
      scope,
    );

    timings.mark('rank');
    this.logTimings('Smart search', timings);
    await read.assertCurrent();
    // only a first page starts at the best result
    const closeMatches = offset === 0 ? this.closeMatches(dto, items, unrelated) : undefined;
    return this.mapResponse(
      items,
      { auth },
      {
        nextCursor: hasNextPage ? encodeSearchCursor(offset + size, offset === 0 ? size : lead) : null,
        // as in `searchSmart`: a first page that is close all through does not say where the line falls
        closeMatches: closeMatches === items.length && hasNextPage ? undefined : closeMatches,
      },
    );
  }

  /**
   * FL-1393: how many of a typed search's leading results are close matches (`countCloseMatches`).
   * A similar-photo search has no words to be a close match for, so it gets no count.
   */
  private closeMatches(
    dto: SmartSearchDto,
    items: { searchDistance: number; visualDistance: number }[],
    unrelated: number | null,
  ): number | undefined {
    if (!dto.query || items.length === 0) {
      return undefined;
    }
    return countCloseMatches(
      items.map(({ searchDistance, visualDistance }) => ({
        searchDistance: Number(searchDistance),
        visualDistance: Number(visualDistance),
      })),
      unrelated,
    );
  }

  /**
   * FL-2114: what ranks a smart search and where its results end (`SearchLine`), measured against the
   * library it looks in, whatever its filters. A library too small to measure has no line.
   */
  private async smartRank(
    auth: AuthDto,
    dto: SmartSearchDto,
    embedding: string,
    userIds: string[],
    machineLearning: SystemConfig['machineLearning'],
    libraryScope?: LibraryViewScope,
  ) {
    const hidden = getHiddenContentQueryOptions(auth);
    let unrelated: number | null = null;
    try {
      unrelated =
        (await this.searchRepository.getUnrelatedSearchDistance(embedding, userIds, libraryScope, hidden)) ?? null;
    } catch (error) {
      // the search itself can still be answered, as in a library too small to measure
      this.logger.warn(`Could not measure what an unrelated photo scores: ${error}`);
    }
    if (!dto.query) {
      return { rank: { embedding, queryAssetId: dto.queryAssetId, line: similarSearchLine(unrelated) }, unrelated };
    }
    const nonsense =
      unrelated === null ? [] : await this.getNonsenseReach(auth, userIds, machineLearning, libraryScope);
    const textEmbedding = await this.encodeMultilingualQuery(auth.user.id, dto.query, machineLearning);
    return {
      rank: { embedding, textEmbedding, query: dto.query, line: textSearchLine(unrelated, nonsense) },
      unrelated,
    };
  }

  private async getNonsenseReach(
    auth: AuthDto,
    userIds: string[],
    machineLearning: SystemConfig['machineLearning'],
    libraryScope?: LibraryViewScope,
  ): Promise<SearchReach[]> {
    const { modelName } = machineLearning.clip;
    const producer = await this.machineLearningRepository.clipCacheKey(modelName);
    const hidden = getHiddenContentQueryOptions(auth);
    const key = JSON.stringify([userIds, libraryScope, modelName, producer, hidden]);
    const known = this.nonsenseReach.get(key);
    if (known && Date.now() - known.at < NONSENSE_REACH_MS) {
      return known.reach;
    }
    const measure = async () => {
      const measured = await Promise.all(
        NONSENSE_SEARCH_TEXTS.map(async (text) => {
          const embedding = await this.encodeQuery(auth.user.id, text, machineLearning);
          const [nearest, unrelated] = await Promise.all([
            this.searchRepository.getNearestSearchDistance(embedding, userIds, libraryScope, hidden),
            this.searchRepository.getUnrelatedSearchDistance(embedding, userIds, libraryScope, hidden),
          ]);
          return { nearest, unrelated };
        }),
      );
      return measured.filter((item): item is SearchReach => item.nearest !== null && item.unrelated !== null);
    };
    // kept while it is measured, so a search and its count measure once
    const reach = measure().catch((error) => {
      // a search that can be answered still is, as it was measured last or without an end
      this.logger.warn(`Could not measure where search results end: ${error}`);
      const last = known?.reach ?? Promise.resolve([]);
      // measured again soon, not by every search: each would wait for a service that does not answer
      this.nonsenseReach.set(key, { at: Date.now() - NONSENSE_REACH_MS + NONSENSE_RETRY_MS, reach: last });
      return last;
    });
    this.nonsenseReach.set(key, { at: Date.now(), reach });
    return reach;
  }

  async resolveSearchScopeV3(
    auth: AuthDto,
    dto: { filter?: SearchFilter; libraryScope?: LibraryViewScope },
  ): Promise<{ filter: SearchFilter; scope: AssetSearchScope }> {
    const filter = { ...dto.filter, ...(dto.libraryScope && { libraryScope: dto.libraryScope }) };
    const effectiveFilter = applyLockedVisibilityPolicy(auth, filter);
    requireSourceFilterAllowed(auth, effectiveFilter);

    const subtreeIds = collectFilterIds(filter, 'albumSubtreeIds');
    if (auth.sharedLink && subtreeIds.length > 0) {
      throw new BadRequestException('Shared links do not grant descendant albums');
    }
    if (auth.desktopOfflineGrant && subtreeIds.length > 0) {
      throw new BadRequestException('Offline grants do not grant descendant albums');
    }
    const fullyConfined = isFullyAlbumConfined(filter);
    // a shared link visitor does not have a universe, so there every branch must be confined
    if (auth.sharedLink && !fullyConfined) {
      throw new BadRequestException('Shared link access is only allowed in combination with an albumIds filter');
    }

    requirePetFilterAllowed(auth, collectFilterIds(filter, 'petIds'));

    const albumIds = [...new Set([...collectFilterIds(filter, 'albumIds'), ...subtreeIds])];
    if (albumIds.length > 0) {
      await this.requireAccess({ auth, ids: albumIds, permission: Permission.AlbumRead });
    }
    const resolvedFilter =
      subtreeIds.length > 0
        ? await this.expandReadableSubtrees(auth.user.id, effectiveFilter, subtreeIds)
        : effectiveFilter;
    const userIds = auth.desktopOfflineGrant ? [auth.user.id] : this.getUserIdsToSearch(auth);

    return {
      filter: resolvedFilter,
      scope: {
        userIds,
        lockedOwnerId: auth.desktopOfflineGrant ? '' : auth.user.id,
        viewingUserId: auth.user.id,
        ...(auth.sharedLink && { sharedLink: true }),
        ...(auth.desktopOfflineGrant && { ownerOnly: true }),
        // live-photo motion parts of Locked stills: only the still's owner, when elevated (FL-34)
        lockedMotion: getLockedVisibilityOptions(auth),
      },
    };
  }

  private async expandReadableSubtrees(
    userId: string,
    filter: SearchFilter,
    subtreeIds: string[],
  ): Promise<SearchFilter> {
    const descendantsByRoot = await this.albumRepository?.getReadableSubtreeAlbumIds?.(userId, subtreeIds);
    if (!(descendantsByRoot instanceof Map)) {
      return filter;
    }

    const collectDescendants = (roots: string[]) =>
      [...new Set(roots.flatMap((rootId) => descendantsByRoot.get(rootId) ?? []))].toSorted();

    const rewriteBranch = <T extends SearchFilter | NonNullable<SearchFilter['or']>[number]>(branch: T): T => {
      const subtree = branch.albumSubtreeIds;
      if (!subtree || branch.albumIds !== undefined) {
        return branch;
      }
      // Multi-root `all` or combined `any` + `all` require separate conjunctions; keep the closure predicate.
      if ((subtree.all && subtree.all.length > 1) || (subtree.any && subtree.all)) {
        return branch;
      }
      const expandedAny = [
        ...(subtree.any ? collectDescendants(subtree.any) : []),
        ...(subtree.all?.length === 1 ? collectDescendants(subtree.all) : []),
      ];
      if ((subtree.any || subtree.all?.length === 1) && expandedAny.length === 0) {
        return branch;
      }
      const expandedNone = subtree.none ? collectDescendants(subtree.none) : undefined;
      const { albumSubtreeIds: _removed, ...rest } = branch;
      return {
        ...rest,
        albumIds: {
          ...(subtree.any || subtree.all?.length === 1 ? { any: [...new Set(expandedAny)] } : {}),
          ...(expandedNone !== undefined ? { none: expandedNone } : {}),
        },
      } as T;
    };

    const rewritten = rewriteBranch(filter);
    return rewritten.or ? { ...rewritten, or: rewritten.or.map((branch) => rewriteBranch(branch)) } : rewritten;
  }

  private async resolveEmbedding(
    auth: AuthDto,
    dto: SmartSearchDto,
    machineLearning: SystemConfig['machineLearning'],
  ): Promise<string> {
    if (dto.query) {
      return this.encodeQuery(auth.user.id, dto.query, machineLearning, dto.language);
    }

    if (dto.queryAssetId) {
      await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [dto.queryAssetId] });
      const getEmbeddingResponse = await this.searchRepository.getEmbedding(dto.queryAssetId);
      const assetEmbedding = getEmbeddingResponse?.embedding;
      if (!assetEmbedding) {
        throw new BadRequestException(`Asset ${dto.queryAssetId} has no embedding`);
      }
      return assetEmbedding;
    }

    throw new BadRequestException('Either `query` or `queryAssetId` must be set');
  }

  /** Where a search spent its time, never what was searched. Slow ones show at the default log level. */
  private logTimings(what: string, { parts, total }: Timings) {
    const line = `${what} took ${total()} ms (${parts.join(', ')})`;
    if (total() >= SLOW_SEARCH_MS) {
      this.logger.log(line);
    } else {
      this.logger.debug(line);
    }
  }

  private async encodeQuery(
    ownerId: string,
    text: string,
    machineLearning: SystemConfig['machineLearning'],
    language?: string,
    { fresh = false } = {},
  ) {
    const producer = await this.machineLearningRepository.clipCacheKey(machineLearning.clip.modelName, language);
    const key = JSON.stringify([machineLearning.clip.modelName, producer, text, language]);
    let embedding = fresh ? undefined : this.embeddingCache.get(key);
    if (!embedding) {
      const selection = await this.selectClipTextDestination({ ownerId });
      embedding = await this.machineLearningRepository.encodeText(selection, text, {
        modelName: machineLearning.clip.modelName,
        language,
      });
      this.embeddingCache.set(key, embedding);
    }
    return embedding;
  }

  /** FL-1052: encode query with EmbeddingGemma when multilingual text search is enabled; falls back gracefully. */
  private async encodeMultilingualQuery(
    ownerId: string,
    text: string,
    machineLearning: SystemConfig['machineLearning'],
  ): Promise<string | undefined> {
    const setting = machineLearning.clip.multilingualText;
    if (!setting?.enabled) {
      return undefined;
    }
    const modelName = setting.modelName || 'embeddinggemma-300m';
    const key = JSON.stringify(['multilingual-text', modelName, text]);
    let embedding = this.embeddingCache.get(key);
    if (!embedding) {
      try {
        const selection = await this.selectClipTextDestination({ ownerId });
        embedding = await this.machineLearningRepository.encodeMultilingualText(selection, text, {
          modelName,
          mode: 'query',
        });
        this.embeddingCache.set(key, embedding);
      } catch (error) {
        this.logger.warn(
          `Multilingual query encoding unavailable (${modelName}); continuing with visual search: ${error instanceof Error ? error.message : error}`,
        );
        return undefined;
      }
    }
    return embedding;
  }

  /**
   * The owners whose assets a search may return: only the viewer (FL-326, spec §4.8). What partners
   * share arrives as the viewer's own copies, so no partner's rows are searched.
   */
  private getUserIdsToSearch(auth: AuthDto): string[] {
    return [auth.user.id];
  }

  /** Found photos as an app shows them, with the ones the viewer's Locked rules hide and partner Locked copies marked. */
  private async mapItems(auth: AuthDto, assets: MapAsset[], options?: AssetMapOptions) {
    const items = assets.map((item) => mapAsset(item, options ?? { auth }));
    await markHiddenByRules(auth, items, (ids, query) => this.assetRepository.getHiddenContentAssetIds(ids, query));
    await markPartnerLocked(auth, items, (ids, ownerId) =>
      this.partnerOriginRepository.getPartnerCopyAssetIds(ids, ownerId),
    );
    return this.localizeAssetPlaces(auth, items);
  }

  private async mapResponse(
    assets: MapAsset[],
    options: AssetMapOptions & { auth: AuthDto },
    pagination: { nextPage?: string | null; nextCursor?: string | null; closeMatches?: number } = {},
  ): Promise<SearchResponseDto> {
    const localizedItems = await this.mapItems(options.auth, assets, options);

    const assetSection = {
      total: assets.length,
      count: assets.length,
      items: localizedItems,
      facets: [],
      nextPage: pagination.nextPage ?? null,
      nextCursor: pagination.nextCursor ?? null,
      ...(pagination.closeMatches !== undefined ? { closeMatches: pagination.closeMatches } : {}),
    };

    return {
      albums: { total: 0, count: 0, items: [], facets: [] },
      assets: assetSection,
    };
  }

  /** FL-885: the rule planner, for the Library Assistant's fallback. The same plan `askSearch` runs. */
  planAskSearch(auth: AuthDto, query: string, size: number) {
    // the assistant's catalogue lists pets only with the person permission; its rules may not resolve more
    return this.buildAskSearchPlan(auth, query, { size }, { petsNeedPersonRead: true });
  }

  private async buildAskSearchPlan(
    auth: AuthDto,
    query: string,
    pagination: { page?: number; size: number },
    access: { petsNeedPersonRead?: boolean } = {},
  ) {
    const normalizedQuery = query.trim().replaceAll(/\s+/g, ' ');
    const filters: MetadataSearchDto = { page: pagination.page ?? 1, size: pagination.size, withExif: true };
    const warnings: string[] = [];
    // ponytail: only the first 500 characters are read for names, places and dates
    const words = new AskWords(normalizedQuery.slice(0, 500));
    const lower = normalizedQuery.toLowerCase();

    const dates = takeAskDates(words);
    if (dates) {
      filters.takenAfter = dates.after;
      filters.takenBefore = dates.before;
    }
    const rating = takeAskRating(words);
    if (rating) {
      filters.rating = rating;
    }
    if (takeAskFavorite(words)) {
      filters.isFavorite = true;
    }
    const type = takeAskType(words);
    if (type) {
      filters.type = type;
    }

    let exact = false;
    if (words.take(/\b(receipts?|invoices?)\b/)) {
      exact = true;
      filters.ocr = 'receipt invoice total tax';
    } else if (words.take(/\bscreenshots?\b/)) {
      exact = true;
      filters.originalFileName = 'Screenshot';
    } else if (words.take(/\b(documents?|paperwork|forms?)\b/)) {
      exact = true;
      filters.ocr = 'document form';
    } else if (words.take(/\b(ids?|passports?|license|medical|legal)\b/)) {
      exact = true;
      filters.ocr = lower;
      warnings.push('Document categories are approximated with OCR until Document Intelligence is enabled.');
    }

    const { people, pets, unknown } = await this.resolveAskSearchNames(auth, normalizedQuery, words, access);
    const places = await this.loadAskSearchPlaces(auth, words);
    const place = this.takeAskSearchPlace(words, places, ({ before }) => !!before && PLACE_PREPOSITIONS.has(before));
    const albums = await this.takeAskSearchAlbum(auth, words);
    await this.takeAskSearchOtherNames(auth, words, access, people, pets);
    const anyPlace =
      place ??
      // "nice beach" is not the city of Nice: without "in", a place is written as a name or is all that was asked
      this.takeAskSearchPlace(words, places, ({ text }) => /^\p{Lu}/u.test(text) || words.content.length === 1);

    if (people.length > 0) {
      filters.personIds = people.map(({ id }) => id);
    }
    if (pets.length > 0) {
      filters.petIds = pets.map(({ id }) => id);
    }
    if (albums.length > 0) {
      filters.albumIds = albums.map(({ id }) => id);
    }
    if (anyPlace) {
      filters[anyPlace.kind] = anyPlace.name;
    }
    for (const name of unknown) {
      // a word after "of" is as often a thing ("photos of sunsets"); a name is written as one
      if (/^\p{Lu}/u.test(name)) {
        warnings.push(`“${name}” was not matched to a person or pet.`);
      }
    }
    const elsewhere = normalizedQuery.match(/\b(?:in|near|around|at)\s+((?:my|our)\s+\p{L}+|\p{Lu}[\p{L}'’-]+)/u)?.[1];
    if (!anyPlace && elsewhere && !exact && words.content.includes(elsewhere.split(' ').at(-1)!)) {
      warnings.push(`“${elsewhere}” was not matched to a place in your library.`);
    }

    // what nothing above explained is searched by how photos look
    const visual = exact ? undefined : words.phrase || undefined;
    const { page: _page, size: _size, withExif: _withExif, ...asked } = filters;
    const hasFilters = Object.values(asked).some((value) => value !== undefined);
    if (!visual && !hasFilters) {
      warnings.push(
        'Nothing in that question could be searched for. Try a person, a place, a date or what is in the photo.',
      );
    }
    const mode: 'smart' | 'metadata' = visual ? 'smart' : 'metadata';
    return { mode, normalizedQuery, visual, hasFilters, filters, people, pets, albums, warnings };
  }

  private describeAskSearchPlan(plan: Awaited<ReturnType<SearchService['buildAskSearchPlan']>>): string {
    if (!plan.hasFilters && !plan.visual) {
      return 'Nothing was searched.';
    }
    const { filters } = plan;
    const names = (items: { name: string }[]) => (items.length > 0 ? items.map(({ name }) => name) : undefined);
    return describeSearch({
      people: names(plan.people),
      pets: names(plan.pets),
      albums: names(plan.albums),
      city: filters.city ?? undefined,
      state: filters.state ?? undefined,
      country: filters.country ?? undefined,
      takenAfter: filters.takenAfter && new Date(filters.takenAfter).toISOString(),
      takenBefore: filters.takenBefore && new Date(filters.takenBefore).toISOString(),
      type: filters.type === AssetType.Video ? 'VIDEO' : filters.type === AssetType.Image ? 'IMAGE' : undefined,
      favorite: filters.isFavorite,
      rating: filters.rating ?? undefined,
      fileName: filters.originalFileName,
      ocr: filters.ocr,
      visual: plan.visual,
    });
  }

  /** The cities, states and countries of the person's own photos, longest name first. */
  private async loadAskSearchPlaces(auth: AuthDto, words: AskWords) {
    if (words.content.length === 0) {
      return [];
    }
    const kinds = [
      ['city', SearchSuggestionType.CITY],
      ['state', SearchSuggestionType.STATE],
      ['country', SearchSuggestionType.COUNTRY],
    ] as const;
    const lists = await Promise.all(
      kinds.map(async ([kind, type]) =>
        ((await this.fetchSuggestionValues(this.getUserIdsToSearch(auth), { type }, auth)) ?? []).flatMap((name) =>
          name ? [{ kind, name }] : [],
        ),
      ),
    );
    return lists.flat().toSorted((a, b) => b.name.length - a.name.length);
  }

  private takeAskSearchPlace(
    words: AskWords,
    places: { kind: 'city' | 'state' | 'country'; name: string }[],
    accept: (found: { before?: string; text: string }) => boolean,
  ) {
    return places.find(({ name }) => words.takeName(name, accept));
  }

  /**
   * An album, by its name: after or before the word "album", or when the name is several words or all that
   * is left of the question. A one-word name in a longer question ("beach at sunset") stays a word.
   */
  private async takeAskSearchAlbum(auth: AuthDto, words: AskWords): Promise<{ id: string; name: string }[]> {
    const mayRead =
      !auth.sharedLink &&
      (!auth.apiKey || isGranted({ requested: [Permission.AlbumRead], current: auth.apiKey.permissions }));
    if (!mayRead || words.content.length === 0) {
      return [];
    }
    const albums = (await this.albumRepository.getRail(auth.user.id, { libraryScope: LibraryScope.Personal })) ?? [];
    const named = albums
      .filter(({ isLocked }) => !isLocked)
      .toSorted((a, b) => b.albumName.length - a.albumName.length)
      .find(({ albumName }) =>
        words.takeName(
          albumName,
          ({ before }) =>
            before === 'album' || /\S\s+\S/.test(albumName.trim()) || words.content.length === 1 || words.asksForAlbum,
        ),
      );
    return named ? [{ id: named.id, name: named.albumName }] : [];
  }

  private canResolveAskSearchPeople(auth: AuthDto) {
    return !auth.apiKey || isGranted({ requested: [Permission.PersonRead], current: auth.apiKey.permissions });
  }

  /**
   * FL-58 pets: pets are the caller's own, so no API-key person permission is involved, but a shared
   * link may never filter by the owner's pet (see `requirePetFilterAllowed`).
   */
  private canResolveAskSearchPets(auth: AuthDto) {
    return !auth.sharedLink;
  }

  /**
   * Resolve the names after "with" / "of" to people and, since FL-49 follows FL-58, to the caller's
   * own pets. Both lookups use the same fuzzy rule and the same session privacy (hidden people and
   * pets never match, and in a session that is not unlocked neither do suppressed ones). For each
   * name an exact, case-insensitive name wins, a person before a pet; otherwise the closest person,
   * then the closest pet. The words of a resolved name are taken out of `words`.
   */
  private async resolveAskSearchNames(
    auth: AuthDto,
    query: string,
    words: AskWords,
    access: { petsNeedPersonRead?: boolean },
  ): Promise<{ people: AskName[]; pets: AskName[]; unknown: string[] }> {
    // ponytail: names are only read from the first 500 characters; the regex is still quadratic on long word runs
    const match = query.slice(0, 500).match(
      // one word per step (a joining "and" is itself a word), so the pattern cannot backtrack exponentially
      /\b(?:with|of)\s+([A-Za-z][\w'-]*(?:\s+[A-Za-z][\w'-]*)*?)(?=\s+(?:in|near|around|at|by|on|last|this|from|during|before|after|since)\b|$)/,
    );
    const names = (match?.[1] ?? '')
      // the query's whitespace is already collapsed to single spaces
      .split(/\s(?:and|&)\s|,\s*/)
      .map((name) => name.trim())
      .filter(Boolean);
    const resolved = await Promise.all(
      names.map(async (name) => ({ name, ...(await this.findAskSearchName(auth, name, access)) })),
    );
    const people: AskName[] = [];
    const pets: AskName[] = [];
    const unknown: string[] = [];
    for (const { name, person, pet } of resolved) {
      if (person) {
        people.push(person);
      } else if (pet) {
        if (pets.every(({ id }) => id !== pet.id)) {
          pets.push(pet);
        }
      } else {
        unknown.push(name);
        continue;
      }
      words.takeName(name);
    }
    return { people, pets, unknown };
  }

  private async lookUpAskSearchName(auth: AuthDto, name: string, access: { petsNeedPersonRead?: boolean }) {
    const canResolvePeople = this.canResolveAskSearchPeople(auth);
    const canResolvePets = this.canResolveAskSearchPets(auth) && (!access.petsNeedPersonRead || canResolvePeople);
    const privacy = getHiddenContentQueryOptions(auth);
    const [people, pets] = await Promise.all([
      canResolvePeople
        ? this.personRepository.getByName(auth.user.id, name, { ...privacy, withHidden: false })
        : Promise.resolve([]),
      canResolvePets ? this.searchRepository.searchPetsByName(auth.user.id, name, privacy) : Promise.resolve([]),
    ]);
    return {
      people: people.map((person): AskName => ({ id: person.personGroupId, name: person.name })),
      pets: pets.map(({ id, name }): AskName => ({ id, name })),
    };
  }

  private async findAskSearchName(
    auth: AuthDto,
    name: string,
    access: { petsNeedPersonRead?: boolean },
  ): Promise<{ person?: AskName; pet?: AskName }> {
    const { people, pets } = await this.lookUpAskSearchName(auth, name, access);
    const isExact = (candidate: AskName) => candidate.name.toLowerCase() === name.toLowerCase();
    const person = people.find((person) => isExact(person));
    const pet = pets.find((pet) => isExact(pet));
    if (person || pet) {
      return person ? { person } : { pet };
    }
    return people[0] ? { person: people[0] } : { pet: pets[0] };
  }

  /**
   * FL-2113: names anywhere else in the question ("Emma by the lake"). Only a whole name or a first name
   * counts here, never a near spelling: without "of" or "with" the word may be anything.
   */
  private async takeAskSearchOtherNames(
    auth: AuthDto,
    words: AskWords,
    access: { petsNeedPersonRead?: boolean },
    people: AskName[],
    pets: AskName[],
  ) {
    // ponytail: two look-ups a word, so only the first dozen words; one query over all words if that shows up
    const found = await Promise.all(
      words.content.slice(0, 12).map((word) => this.lookUpAskSearchName(auth, word, access)),
    );
    const add = (list: AskName[], item: AskName) => {
      if (list.every(({ id }) => id !== item.id)) {
        list.push(item);
      }
    };
    const candidates = [
      ...found.flatMap((item) => item.people.map((name) => ({ list: people, name }))),
      ...found.flatMap((item) => item.pets.map((name) => ({ list: pets, name }))),
    ];
    for (const { list, name } of candidates.toSorted((a, b) => b.name.name.length - a.name.name.length)) {
      if (words.takeName(name.name)) {
        add(list, name);
      }
    }
    for (const { list, name } of candidates) {
      const [first, ...rest] = name.name.trim().split(/\s+/);
      if (rest.length > 0 && words.takeName(first)) {
        add(list, name);
      }
    }
  }
}
