import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { LRUMap } from 'mnemonist';
import type { SystemConfig } from 'src/config.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { LibraryViewScope } from 'src/enum.js';
import type {
  AssetSearchOptions,
  AssetSearchScope,
  SearchFacetOptions,
  SearchFacetResult,
} from 'src/repositories/search.repository.js';
import { AssetMapOptions, AssetResponseDto, MapAsset, mapAsset } from 'src/dtos/asset-response.dto.js';
import { PersonResponseDto, mapPerson } from 'src/dtos/person.dto.js';
import {
  AskSearchDto,
  AskSearchResponseDto,
  LargeAssetSearchDto,
  MetadataSearchDto,
  PlacesResponseDto,
  RandomSearchDto,
  SEARCH_FACET_DEFAULT_LIMIT,
  SearchCityCountResponseDto,
  SearchFacetField,
  SearchFacetsDto,
  SearchFacetsResponseDto,
  SearchFilter,
  SearchHistogramDto,
  SearchHistogramResponseDto,
  SearchLandmarkResponseDto,
  SearchPeopleDto,
  SearchPlacesDto,
  SearchResponseDto,
  SearchStatisticsResponseDto,
  SearchSuggestionRequestDto,
  SearchSuggestionType,
  SmartSearchDto,
  SmartSearchStatisticsResponseDto,
  StatisticsSearchDto,
  isFullyAlbumConfined,
  isNewShapeRequest,
  mapPlaces,
} from 'src/dtos/search.dto.js';
import { AssetOrder, AssetType, AssetVisibility, CacheControl, LibraryScope, Permission } from 'src/enum.js';
import { costReusedRead } from 'src/queue/coalesced-task.js';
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
  requireSuppressedOnlyAccess,
} from 'src/utils/hidden-content.js';
import { getLockedOwnerId, getLockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import { isSmartSearchEnabled } from 'src/utils/misc.js';
import { placeNameSpellings } from 'src/utils/place-names.js';
import { fromChecksum } from 'src/utils/request.js';
import { decodeSearchCursor, encodeSearchCursor } from 'src/utils/search-cursor.js';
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

type AskName = { id: string; name: string };
/** FL-2114: how long how close nonsense gets to a library is reused, as `WorkflowService` does. */
const NONSENSE_REACH_MS = 5 * 60_000;
const NONSENSE_RETRY_MS = 30_000;
const PLACE_PREPOSITIONS = new Set(['in', 'near', 'around', 'at', 'from', 'to']);

@Injectable()
export class SearchService extends BaseService {
  private embeddingCache = new LRUMap<string, string>(100);
  /** FL-2114: how close `NONSENSE_SEARCH_TEXTS` get to each person's library, by person, library and model. */
  private nonsenseReach = new LRUMap<string, { at: number; reach: Promise<SearchReach[]> }>(1000);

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
    const people = await this.personRepository.getByName(auth.user.id, dto.name, {
      ...getHiddenContentQueryOptions(auth),
      withHidden: dto.withHidden,
      // FL-941: the People search box finds the caller's own people by their notes too
      matchNotes: true,
    });
    return people.map((person) => mapPerson(person));
  }

  async searchPlaces(auth: AuthDto, dto: SearchPlacesDto): Promise<PlacesResponseDto[]> {
    const english = await this.searchRepository.searchPlaces(dto.name);
    // FL-1027: names in the viewer's language come first; a failure there leaves the English results
    const inLanguage = await this.getPlaceNameLanguage(auth)
      .then((lang) =>
        lang ? this.searchRepository.searchPlacesByLocalName(lang, placeNameSpellings(dto.name, lang)) : [],
      )
      .catch(() => []);
    const seen = new Set<number>();
    const places = [...inLanguage, ...english].filter(({ id }) => !seen.has(id) && !!seen.add(id)).slice(0, 20);
    const localized = await this.getLocalizedPlaces(auth, places);
    return places.map((place) => {
      const placeNamesLocalized = localized.get(place.id);
      return { ...mapPlaces(place), ...(placeNamesLocalized && { placeNamesLocalized }) };
    });
  }

  async getExploreData(auth: AuthDto) {
    const options = { ...getHiddenContentQueryOptions(auth), maxFields: 12, minAssetsPerField: 5 };

    // the two sections are independent: read them side by side, not one after the other
    const loadField = async (field: Promise<{ fieldName: string; items: Array<{ data: string }> }>) => {
      const { fieldName, items } = await field;
      const assets = await this.assetRepository.getByIdsWithAllRelationsButStacks(
        items.map(({ data }) => data),
        auth.user.id,
        { ...options, ownerId: auth.user.id },
      );
      return { fieldName, assets };
    };
    const [cities, recents] = await Promise.all([
      loadField(this.assetRepository.getAssetIdByCity(auth.user.id, options)),
      loadField(this.assetRepository.getRecentlyCreatedAssetIds(auth.user.id, options)),
    ]);
    const cityItems = cities.assets.map((asset) => ({
      value: asset.exifInfo!.city!,
      data: mapAsset(asset, { auth }),
    }));
    const recentAssets = recents.assets;
    const recentItems = recentAssets.map((asset) => ({
      value: asset.createdAt.toISOString(),
      data: mapAsset(asset, { auth }),
    }));

    // FL-987: `value` stays the stored English city, which is what the city filter matches
    await this.localizeAssetPlaces(
      auth,
      [...cityItems, ...recentItems].map(({ data }) => data),
    );

    return [
      { fieldName: cities.fieldName, items: cityItems },
      { fieldName: recents.fieldName, items: recentItems },
    ];
  }

  async searchMetadata(auth: AuthDto, dto: MetadataSearchDto, withTotal = false): Promise<SearchResponseDto> {
    // Metadata filters and counts can reveal EXIF even when result fields are stripped.
    if (auth.sharedLink && !auth.sharedLink.showExif) {
      throw new BadRequestException('This link does not allow metadata search');
    }
    if (isNewShapeRequest(dto)) {
      return this.searchMetadataV3(auth, dto, withTotal);
    }

    const { suppressedOnly, ...searchDto } = dto;
    const privacyOptions = getPrivacyQueryOptions(auth, suppressedOnly);

    if (dto.visibility === AssetVisibility.Locked) {
      requireElevatedPermission(auth);
    }

    requirePetFilterAllowed(auth, dto.petIds);

    let checksum: Buffer | undefined;
    if (dto.checksum) {
      // Supports SHA-1 (legacy) and SHA-256 (current) digests, both hex and base64.
      checksum = fromChecksum(dto.checksum);
    }

    let userIds: string[] | undefined;

    if (dto.albumIds && dto.albumIds.length > 0) {
      await this.requireAccess({ auth, ids: dto.albumIds, permission: Permission.AlbumRead });
    } else if (auth.sharedLink) {
      throw new BadRequestException('Shared link access is only allowed in combination with an albumIds filter');
    } else {
      userIds = this.getUserIdsToSearch(auth);
    }

    const page = dto.page ?? 1;
    const size = dto.size || 250;
    const options: AssetSearchOptions = {
      ...searchDto,
      checksum,
      ...privacyOptions,
      visibility: dto.visibility ?? (auth.session?.hasElevatedPermission ? undefined : 'not-locked'),
      // server derived and set after the request's own fields, so a request can never name another owner
      lockedOwnerId: getLockedOwnerId(auth),
      hideLockedMotion: true,
      userIds,
      viewingUserId: auth.user.id,
      sharedLink: !!auth.sharedLink,
      orderDirection: dto.order ?? AssetOrder.Desc,
    };
    const { hasNextPage, items } = await this.searchRepository.searchMetadata({ page, size }, options);
    const response = await this.mapResponse(items, { auth }, { nextPage: hasNextPage ? (page + 1).toString() : null });
    // FL-232: an internal count projection reuses the cover's exact authorized legacy predicate.
    // Public callers retain the existing page-sized total unless they explicitly opt in.
    if (withTotal) {
      response.assets.total = (await this.searchRepository.searchStatistics(options)).total;
    }
    return response;
  }

  async searchStatistics(auth: AuthDto, dto: StatisticsSearchDto): Promise<SearchStatisticsResponseDto> {
    if (isNewShapeRequest(dto)) {
      return this.searchStatisticsV3(auth, dto);
    }

    return await this.searchRepository.searchStatistics(this.getLegacyStatisticsOptions(auth, dto));
  }

  /**
   * FL-49: facet counts for a search body. The body resolves exactly as POST /search/statistics does,
   * so the matched assets (and `total`) are the same; facets then only name the viewer's own people
   * and tags, and never a suppressed one while the session is locked. FL-326: locations are always
   * shared, so no owner's places are left out.
   */
  async searchFacets(auth: AuthDto, dto: SearchFacetsDto): Promise<SearchFacetsResponseDto> {
    const { facets: requested, facetLimit, facetCovers, ...body } = dto;
    const facetOptions: SearchFacetOptions = {
      viewerId: auth.user.id,
      // each facet once, in the order asked
      facets: [...new Set(requested ?? Object.values(SearchFacetField))],
      limit: facetLimit ?? SEARCH_FACET_DEFAULT_LIMIT,
      suppressedPersonIds: auth.hiddenContent?.personIds ?? [],
      suppressedTagIds: auth.hiddenContent?.tagIds ?? [],
      suppressedPetIds: auth.hiddenContent?.petIds ?? [],
      covers: facetCovers ?? false,
    };

    // the total comes from the facet statement itself: one scan of the matched assets, not two
    let result: SearchFacetResult;
    if (isNewShapeRequest(body)) {
      const { filter, scope } = await this.resolveSearchScopeV3(auth, body);
      result = await this.searchRepository.searchFacetsV3(
        { filter, ...getPrivacyQueryOptions(auth, body.suppressedOnly), imageEnrichment: body.imageEnrichment },
        scope,
        facetOptions,
      );
    } else {
      result = await this.searchRepository.searchFacets(this.getLegacyStatisticsOptions(auth, body), facetOptions);
    }
    const { total, rows } = result;

    return {
      total,
      facets: facetOptions.facets.map((fieldName) => ({
        fieldName,
        counts: rows
          .filter((row) => row.field === fieldName)
          .map(({ value, label, count, coverAssetId }) => ({
            ...([SearchFacetField.People, SearchFacetField.Tags, SearchFacetField.Pets].includes(fieldName)
              ? { value, label, count }
              : { value, count }),
            // only when asked for (Explore's cards): the newest match, inside the same scope as the count
            ...(facetOptions.covers && { coverAssetId }),
          })),
      })),
    };
  }

  /** FL-49: the search body's matches per local capture day, month or year (the palette's date histogram) */
  async searchHistogram(auth: AuthDto, dto: SearchHistogramDto): Promise<SearchHistogramResponseDto> {
    const { granularity, ...body } = dto;
    let buckets: Array<{ date: string; count: number }>;
    if (isNewShapeRequest(body)) {
      const { filter, scope } = await this.resolveSearchScopeV3(auth, body);
      buckets = await this.searchRepository.searchHistogramV3(
        { filter, ...getPrivacyQueryOptions(auth, body.suppressedOnly), imageEnrichment: body.imageEnrichment },
        scope,
        granularity,
      );
    } else {
      buckets = await this.searchRepository.searchHistogram(this.getLegacyStatisticsOptions(auth, body), granularity);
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

  /** The options a legacy (flat) statistics body resolves to; shared with facets, histogram and smart counts. */
  private getLegacyStatisticsOptions(auth: AuthDto, dto: Omit<StatisticsSearchDto, 'filter'>): AssetSearchOptions {
    const { suppressedOnly, ...searchDto } = dto;
    const userIds = this.getUserIdsToSearch(auth);
    if (dto.visibility === AssetVisibility.Locked) {
      requireElevatedPermission(auth);
    }

    return {
      ...searchDto,
      ...getPrivacyQueryOptions(auth, suppressedOnly),
      visibility: dto.visibility ?? (auth.session?.hasElevatedPermission ? undefined : 'not-locked'),
      lockedOwnerId: getLockedOwnerId(auth),
      hideLockedMotion: true,
      userIds,
      viewingUserId: auth.user.id,
    };
  }

  async searchRandom(auth: AuthDto, dto: RandomSearchDto): Promise<AssetResponseDto[]> {
    if (isNewShapeRequest(dto)) {
      return this.searchRandomV3(auth, dto);
    }

    const { suppressedOnly, ...searchDto } = dto;

    if (dto.visibility === AssetVisibility.Locked) {
      requireElevatedPermission(auth);
    }

    const userIds = this.getUserIdsToSearch(auth);
    const items = await this.searchRepository.searchRandom(dto.size || 250, {
      ...searchDto,
      ...getPrivacyQueryOptions(auth, suppressedOnly),
      visibility: dto.visibility ?? (auth.session?.hasElevatedPermission ? undefined : 'not-locked'),
      lockedOwnerId: getLockedOwnerId(auth),
      hideLockedMotion: true,
      userIds,
      viewingUserId: auth.user.id,
    });
    return this.localizeAssetPlaces(
      auth,
      items.map((item) => mapAsset(item, { auth })),
    );
  }

  async searchLargeAssets(auth: AuthDto, dto: LargeAssetSearchDto): Promise<AssetResponseDto[]> {
    const { suppressedOnly, ...searchDto } = dto;

    if (dto.visibility === AssetVisibility.Locked) {
      requireElevatedPermission(auth);
    }

    const userIds = this.getUserIdsToSearch(auth);
    const items = await this.searchRepository.searchLargeAssets(dto.size || 250, {
      ...searchDto,
      ...getPrivacyQueryOptions(auth, suppressedOnly),
      visibility: dto.visibility ?? (auth.session?.hasElevatedPermission ? undefined : 'not-locked'),
      lockedOwnerId: getLockedOwnerId(auth),
      hideLockedMotion: true,
      userIds,
      viewingUserId: auth.user.id,
    });
    return this.localizeAssetPlaces(
      auth,
      items.map((item) => mapAsset(item, { auth })),
    );
  }

  /** `endless` ranks everything the filters keep, down past where nothing looks like the words (FL-2114). */
  async searchSmart(auth: AuthDto, dto: SmartSearchDto, { endless = false } = {}): Promise<SearchResponseDto> {
    if (isNewShapeRequest(dto)) {
      return this.searchSmartV3(auth, dto, endless);
    }

    const { suppressedOnly, ...searchDto } = dto;

    if (dto.visibility === AssetVisibility.Locked) {
      requireElevatedPermission(auth);
    }

    const { machineLearning } = await this.getConfig({ withCache: false });
    if (!isSmartSearchEnabled(machineLearning)) {
      throw new BadRequestException('Smart search is not enabled');
    }

    requireSuppressedOnlyAccess(auth, dto.suppressedOnly);
    if (dto.query && !hasSearchWords(dto.query)) {
      return this.mapResponse([], { auth }, { nextPage: null });
    }

    const userIds = this.getUserIdsToSearch(auth);
    const read = await this.machineLearningRepository.captureClipRead();
    const embedding = await this.resolveEmbedding(auth, dto, machineLearning);
    const { rank, unrelated } = await this.smartRank(auth, dto, embedding, userIds, machineLearning, dto.libraryScope);
    const page = dto.page ?? 1;
    const size = dto.size || 100;
    const { hasNextPage, items } = await this.searchRepository.searchSmart(
      { page, size },
      {
        ...searchDto,
        ...getPrivacyQueryOptions(auth, suppressedOnly),
        userIds,
        viewingUserId: auth.user.id,
        ...rank,
        line: endless ? undefined : rank.line,
        visibility: dto.visibility ?? (auth.session?.hasElevatedPermission ? undefined : 'not-locked'),
        lockedOwnerId: getLockedOwnerId(auth),
        hideLockedMotion: true,
      },
    );

    await read.assertCurrent();
    // only a first page starts at the best result
    const closeMatches = page === 1 ? this.closeMatches(dto, items, unrelated) : undefined;
    return this.mapResponse(
      items,
      { auth },
      {
        nextPage: hasNextPage ? (page + 1).toString() : null,
        // A first page that is close all through says nothing about where the line falls on the next one,
        // and the web would put every later page under "More results".
        closeMatches: closeMatches === items.length && hasNextPage ? undefined : closeMatches,
      },
    );
  }

  async getAssetsByCity(auth: AuthDto): Promise<AssetResponseDto[]> {
    // grouped by place, so partners who hide their locations contribute nothing here
    const userIds = this.getUserIdsToSearch(auth);
    const assets = await this.searchRepository.getAssetsByCity(userIds, getHiddenContentQueryOptions(auth));
    return this.localizeAssetPlaces(
      auth,
      assets.map((asset) => mapAsset(asset)),
    );
  }

  async getCityAssetCounts(auth: AuthDto): Promise<SearchCityCountResponseDto[]> {
    // same owners as getAssetsByCity: partners who hide their locations contribute nothing
    const userIds = this.getUserIdsToSearch(auth);
    const rows = await this.searchRepository.getCityAssetCounts(userIds, getHiddenContentQueryOptions(auth));
    return rows.map(({ city, count }) => ({ city, count: Number(count) }));
  }

  /**
   * Explore and Places read the visited landmarks on every visit; on a 900k library one count took 30 s. A read
   * over a second is reused for ten times as long as it took (`costReusedRead`), per owner set and privacy scope.
   */
  private readonly landmarkReads = costReusedRead(
    ({ userIds, options }: { userIds: string[]; options: ReturnType<typeof getHiddenContentQueryOptions> }) =>
      this.searchRepository.getVisitedLandmarks(userIds, options),
  );

  async getVisitedLandmarks(auth: AuthDto): Promise<SearchLandmarkResponseDto[]> {
    const { reverseGeocoding } = await this.getConfig({ withCache: true });
    if (!reverseGeocoding.enabled) {
      return [];
    }
    const userIds = this.getUserIdsToSearch(auth);
    const rows = await this.landmarkReads({ userIds, options: getHiddenContentQueryOptions(auth) });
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

  async getSearchSuggestions(auth: AuthDto, dto: SearchSuggestionRequestDto) {
    const userIds = this.getUserIdsToSearch(auth);
    const suggestions = await this.getSuggestions(userIds, dto, auth);
    if (dto.includeNull) {
      suggestions.push(null);
    }
    return suggestions;
  }

  private getSuggestions(
    userIds: string[],
    dto: SearchSuggestionRequestDto,
    auth: AuthDto,
  ): Promise<Array<string | null>> {
    const nsfwOptions = getHiddenContentQueryOptions(auth);

    switch (dto.type) {
      case SearchSuggestionType.COUNTRY: {
        return this.searchRepository.getCountries(userIds, nsfwOptions);
      }
      case SearchSuggestionType.STATE: {
        return this.searchRepository.getStates(userIds, { country: dto.country, ...nsfwOptions });
      }
      case SearchSuggestionType.CITY: {
        return this.searchRepository.getCities(userIds, { country: dto.country, state: dto.state, ...nsfwOptions });
      }
      case SearchSuggestionType.CAMERA_MAKE: {
        return this.searchRepository.getCameraMakes(userIds, {
          model: dto.model,
          lensModel: dto.lensModel,
          ...nsfwOptions,
        });
      }
      case SearchSuggestionType.CAMERA_MODEL: {
        return this.searchRepository.getCameraModels(userIds, {
          make: dto.make,
          lensModel: dto.lensModel,
          ...nsfwOptions,
        });
      }
      case SearchSuggestionType.CAMERA_LENS_MODEL: {
        return this.searchRepository.getCameraLensModels(userIds, { make: dto.make, model: dto.model, ...nsfwOptions });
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
    return this.searchRepository.searchStatisticsV3(
      { filter, ...getPrivacyQueryOptions(auth, dto.suppressedOnly), imageEnrichment: dto.imageEnrichment },
      scope,
    );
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
    return this.localizeAssetPlaces(
      auth,
      items.map((item) => mapAsset(item, { auth })),
    );
  }

  private async searchSmartV3(auth: AuthDto, dto: SmartSearchDto, endless: boolean): Promise<SearchResponseDto> {
    const { machineLearning } = await this.getConfig({ withCache: false });
    if (!isSmartSearchEnabled(machineLearning)) {
      throw new BadRequestException('Smart search is not enabled');
    }

    // FL-1655: the ranking is over a fixed set of candidates, so a page is an offset into it
    const { offset } = decodeSearchCursor(dto.cursor);
    requireSuppressedOnlyAccess(auth, dto.suppressedOnly);
    if (dto.query && !hasSearchWords(dto.query)) {
      // the request is still checked, so a search that is not allowed says so whatever its words
      await this.resolveSearchScopeV3(auth, dto);
      return this.mapResponse([], { auth }, { nextCursor: null });
    }

    const read = await this.machineLearningRepository.captureClipRead();
    const [{ filter, scope }, embedding] = await Promise.all([
      this.resolveSearchScopeV3(auth, dto),
      this.resolveEmbedding(auth, dto, machineLearning),
    ]);
    const { rank, unrelated } = await this.smartRank(
      auth,
      dto,
      embedding,
      scope.userIds,
      machineLearning,
      filter.libraryScope,
    );

    const size = dto.size ?? 100;
    const { hasNextPage, items } = await this.searchRepository.searchSmartV3(
      { take: size, skip: offset },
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

    await read.assertCurrent();
    // only a first page starts at the best result
    const closeMatches = offset === 0 ? this.closeMatches(dto, items, unrelated) : undefined;
    return this.mapResponse(
      items,
      { auth },
      {
        nextCursor: hasNextPage ? encodeSearchCursor(offset + size) : null,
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
    return { rank: { embedding, query: dto.query, line: textSearchLine(unrelated, nonsense) }, unrelated };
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
    const userIds = this.getUserIdsToSearch(auth);

    return {
      filter: effectiveFilter,
      scope: {
        userIds,
        lockedOwnerId: auth.user.id,
        viewingUserId: auth.user.id,
        ...(auth.sharedLink && { sharedLink: true }),
        // live-photo motion parts of Locked stills: only the still's owner, when elevated (FL-34)
        lockedMotion: getLockedVisibilityOptions(auth),
      },
    };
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

  private async encodeQuery(
    ownerId: string,
    text: string,
    machineLearning: SystemConfig['machineLearning'],
    language?: string,
  ) {
    const producer = await this.machineLearningRepository.clipCacheKey(machineLearning.clip.modelName, language);
    const key = JSON.stringify([machineLearning.clip.modelName, producer, text, language]);
    let embedding = this.embeddingCache.get(key);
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

  /**
   * The owners whose assets a search may return: only the viewer (FL-326, spec §4.8). What partners
   * share arrives as the viewer's own copies, so no partner's rows are searched.
   */
  private getUserIdsToSearch(auth: AuthDto): string[] {
    return [auth.user.id];
  }

  private async mapResponse(
    assets: MapAsset[],
    options: AssetMapOptions & { auth: AuthDto },
    page: { nextPage?: string | null; nextCursor?: string | null; closeMatches?: number } = {},
  ): Promise<SearchResponseDto> {
    const items = await this.localizeAssetPlaces(
      options.auth,
      assets.map((asset) => mapAsset(asset, options)),
    );
    return {
      albums: { total: 0, count: 0, items: [], facets: [] },
      assets: {
        total: assets.length,
        count: assets.length,
        items,
        facets: [],
        nextPage: page.nextPage ?? null,
        nextCursor: page.nextCursor ?? null,
        ...(page.closeMatches !== undefined && { closeMatches: page.closeMatches }),
      },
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
        ((await this.getSuggestions(this.getUserIdsToSearch(auth), { type }, auth)) ?? []).flatMap((name) =>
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
