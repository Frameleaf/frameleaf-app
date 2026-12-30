import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Next,
  Param,
  Post,
  Query,
  Res,
  StreamableFile,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { NextFunction, Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { AssetResponseDto } from 'src/dtos/asset-response.dto.js';
import { LandmarkIconParamDto } from 'src/dtos/landmark.dto.js';
import { PersonResponseDto } from 'src/dtos/person.dto.js';
import {
  AskSearchDto,
  AskSearchResponseDto,
  EverywhereSearchDto,
  EverywhereSearchResponseDto,
  LargeAssetSearchDto,
  MetadataSearchDto,
  MultilingualSearchStatusResponseDto,
  PlacesResponseDto,
  RandomSearchDto,
  SearchCityCountResponseDto,
  SearchExploreResponseDto,
  SearchFacetsDto,
  SearchFacetsResponseDto,
  SearchHistogramDto,
  SearchHistogramResponseDto,
  SearchLandmarkResponseDto,
  SearchPeopleDto,
  SearchPlacesDto,
  SearchResponseDto,
  SearchStatisticsResponseDto,
  SearchSuggestionRequestDto,
  SmartSearchCopyDto,
  SmartSearchCopyResponseDto,
  SmartSearchDto,
  SmartSearchModelFileParamDto,
  SmartSearchModelResponseDto,
  SmartSearchReadyResponseDto,
  SmartSearchStatisticsResponseDto,
  SmartSearchWordsDto,
  SmartSearchWordsResponseDto,
  StatisticsSearchDto,
} from 'src/dtos/search.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated, FileResponse } from 'src/middleware/auth.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MultilingualSearchService } from 'src/services/multilingual-search.service.js';
import { SearchService } from 'src/services/search.service.js';
import { sendFile } from 'src/utils/file.js';

@ApiTags(ApiTag.Search)
@Controller('search')
export class SearchController {
  constructor(
    private readonly searchService: SearchService,
    private readonly multilingualSearchService: MultilingualSearchService,
    private readonly logger: LoggingRepository,
  ) {}

  // ---------------------------------------------------------------------------
  // Metadata, Facets, Histograms & Asset Queries
  // ---------------------------------------------------------------------------

  @Post('metadata')
  @Authenticated({ permission: Permission.AssetRead, sharedLink: true })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Search assets by metadata',
    description: 'Search for assets based on various metadata criteria.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  searchAssets(@Auth() auth: AuthDto, @Body() body: MetadataSearchDto): Promise<SearchResponseDto> {
    return this.searchService.searchMetadata(auth, body);
  }

  @Post('statistics')
  @Authenticated({ permission: Permission.AssetStatistics })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Search asset statistics',
    description: 'Retrieve statistical data about assets based on search criteria, such as the total matching count.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  searchAssetStatistics(
    @Auth() auth: AuthDto,
    @Body() body: StatisticsSearchDto,
  ): Promise<SearchStatisticsResponseDto> {
    return this.searchService.searchStatistics(auth, body);
  }

  @Post('facets')
  @Authenticated({ permission: Permission.AssetRead })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Search facet counts',
    description:
      "Count the assets a metadata search body matches by people, media type, places, cameras, lenses, rating, favorites and tags. People and tags are the caller's own.",
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  searchFacets(@Auth() auth: AuthDto, @Body() body: SearchFacetsDto): Promise<SearchFacetsResponseDto> {
    return this.searchService.searchFacets(auth, body);
  }

  @Post('histogram')
  @Authenticated({ permission: Permission.AssetRead })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Search date histogram',
    description:
      'Count the assets a metadata search body matches per local capture day, month or year. The buckets add up to the POST /search/statistics total for the same body.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  searchHistogram(@Auth() auth: AuthDto, @Body() body: SearchHistogramDto): Promise<SearchHistogramResponseDto> {
    return this.searchService.searchHistogram(auth, body);
  }

  @Post('random')
  @Authenticated({ permission: Permission.AssetRead })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Search random assets',
    description: 'Retrieve a random selection of assets based on the provided criteria.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  searchRandom(@Auth() auth: AuthDto, @Body() body: RandomSearchDto): Promise<AssetResponseDto[]> {
    return this.searchService.searchRandom(auth, body);
  }

  @Post('large-assets')
  @Authenticated({ permission: Permission.AssetRead })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Search large assets',
    description: 'Search for assets that are considered large based on specified criteria.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  searchLargeAssets(@Auth() auth: AuthDto, @Query() query: LargeAssetSearchDto): Promise<AssetResponseDto[]> {
    return this.searchService.searchLargeAssets(auth, query);
  }

  // ---------------------------------------------------------------------------
  // Semantic & Natural Language Search
  // ---------------------------------------------------------------------------

  @Post('everywhere')
  @Authenticated({ permission: Permission.AssetRead })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Search everywhere',
    description:
      'Look for words in what photos show, the names of people and pets, places, text in photos, spoken words, file names and folders, descriptions, and cameras and credits at once. Each photo comes back once, with every reason it matched. A kind that is turned off or does not answer is left out and named; the others still answer.',
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  searchEverywhere(@Auth() auth: AuthDto, @Body() body: EverywhereSearchDto): Promise<EverywhereSearchResponseDto> {
    return this.searchService.searchEverywhere(auth, body);
  }

  @Post('smart')
  @Authenticated({ permission: Permission.AssetRead })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Smart asset search',
    description: 'Perform a smart search for assets by using machine learning vectors to determine relevance.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  searchSmart(@Auth() auth: AuthDto, @Body() body: SmartSearchDto): Promise<SearchResponseDto> {
    return this.searchService.searchSmart(auth, body);
  }

  @Post('smart/statistics')
  @Authenticated({ permission: Permission.AssetRead })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Smart search statistics',
    description: 'How many results a smart search body has, counted up to 1000 and flagged when capped.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  searchSmartStatistics(
    @Auth() auth: AuthDto,
    @Body() body: SmartSearchDto,
  ): Promise<SmartSearchStatisticsResponseDto> {
    return this.searchService.searchSmartStatistics(auth, body);
  }

  @Post('smart/ready')
  @Authenticated({ permission: Permission.AssetRead })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Get smart search ready',
    description:
      'Load the search model before the first search needs it. Send it when a search screen opens; no need to wait for it.',
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  readySmartSearch(@Auth() auth: AuthDto): Promise<SmartSearchReadyResponseDto> {
    return this.searchService.readySmartSearch(auth);
  }

  @Post('smart/copy')
  @Authenticated({ permission: Permission.AssetRead })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Copy the smart search index',
    description:
      "One page of what smart search knows about the caller's own photos, so an app can rank them itself. Only photos changed since the last page kept are sent. An app shows only results it has as visible photos.",
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  copySmartSearch(@Auth() auth: AuthDto, @Body() body: SmartSearchCopyDto): Promise<SmartSearchCopyResponseDto> {
    return this.searchService.copySmartSearch(auth, body);
  }

  @Post('smart/words')
  @Authenticated({ permission: Permission.AssetRead })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Convert words for a copied index',
    description: 'The words of a search as numbers to rank a copied smart search index by, and where its results end.',
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  convertSmartSearchWords(
    @Auth() auth: AuthDto,
    @Body() body: SmartSearchWordsDto,
  ): Promise<SmartSearchWordsResponseDto> {
    return this.searchService.convertSmartSearchWords(auth, body);
  }

  @Get('smart/model')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Get the search model for phones',
    description:
      'The files an app needs to convert the words of a search itself, for the models small enough. 404 when the one in use is not. The first request can take a while: the files are made then.',
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  getSmartSearchModel(@Auth() auth: AuthDto): Promise<SmartSearchModelResponseDto> {
    return this.searchService.getSmartSearchModel(auth);
  }

  @Get('smart/model/:name')
  @Authenticated({ permission: Permission.AssetRead })
  @FileResponse()
  @Endpoint({
    summary: 'Download a file of the search model for phones',
    description: 'One of the files `getSmartSearchModel` lists.',
    history: new HistoryBuilder().added('v3.5.0').alpha('v3.5.0'),
  })
  async getSmartSearchModelFile(@Param() { name }: SmartSearchModelFileParamDto): Promise<StreamableFile> {
    const { stream, size } = await this.searchService.getSmartSearchModelFile(name);
    return new StreamableFile(stream, { type: 'application/octet-stream', length: size });
  }

  @Post('ask')
  @Authenticated({ permission: Permission.AssetRead })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Ask Search',
    description: 'Interpret a natural language query locally and search assets with existing search primitives.',
    history: new HistoryBuilder().added('v2.7.0'),
  })
  askSearch(@Auth() auth: AuthDto, @Body() body: AskSearchDto): Promise<AskSearchResponseDto> {
    return this.searchService.askSearch(auth, body);
  }

  // ---------------------------------------------------------------------------
  // Explore, People, Places, Landmarks & Typeahead Suggestions
  // ---------------------------------------------------------------------------

  @Get('explore')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Retrieve explore data',
    description: 'Retrieve data for the explore section, such as popular people and places.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getExploreData(@Auth() auth: AuthDto): Promise<SearchExploreResponseDto[]> {
    return this.searchService.getExploreData(auth);
  }

  @Get('person')
  @Authenticated({ permission: Permission.PersonRead })
  @Endpoint({
    summary: 'Search people',
    description: 'Search for people by name.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  searchPerson(@Auth() auth: AuthDto, @Query() query: SearchPeopleDto): Promise<PersonResponseDto[]> {
    return this.searchService.searchPerson(auth, query);
  }

  @Get('places')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Search places',
    description: 'Search for places by name.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  searchPlaces(@Auth() auth: AuthDto, @Query() query: SearchPlacesDto): Promise<PlacesResponseDto[]> {
    return this.searchService.searchPlaces(auth, query);
  }

  @Get('cities')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Retrieve assets by city',
    description:
      'Retrieve a list of assets with each asset belonging to a different city. This endpoint is used on the places pages to show a single thumbnail for each city the user has assets in.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getAssetsByCity(@Auth() auth: AuthDto): Promise<AssetResponseDto[]> {
    return this.searchService.getAssetsByCity(auth);
  }

  @Get('cities/counts')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Retrieve asset counts by city',
    description:
      'Retrieve how many timeline photos and videos the user can see in each city. Counts include videos, while GET /search/cities lists only cities with at least one photo, so a city that has only videos appears here but not in that list. Locked, hidden and trashed media are never counted.',
    history: new HistoryBuilder().added('v3'),
  })
  getCityAssetCounts(@Auth() auth: AuthDto): Promise<SearchCityCountResponseDto[]> {
    return this.searchService.getCityAssetCounts(auth);
  }

  @Get('landmarks')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Retrieve visited landmarks',
    description:
      'Retrieve the landmarks, theme parks and other notable places the user has timeline photos or videos at, most photographed first, each with a count, the dates of the first and latest item, a cover and the city, state and country most of its items were taken in. Locked, hidden and trashed media are never counted. Returns an empty list while reverse geocoding is disabled.',
    history: new HistoryBuilder().added('v3'),
  })
  getVisitedLandmarks(@Auth() auth: AuthDto): Promise<SearchLandmarkResponseDto[]> {
    return this.searchService.getVisitedLandmarks(auth);
  }

  @Get('landmarks/:id/icon')
  @FileResponse()
  @Authenticated({ permission: Permission.AssetRead, sharedLink: true })
  @Endpoint({
    summary: 'Get landmark icon',
    description:
      "Retrieve a landmark's own brand icon as a square PNG. Only landmarks whose `icon` is present have one; for the rest this is 404 and the client shows the icon for the landmark's kind.",
    history: new HistoryBuilder().added('v3'),
  })
  async getLandmarkIcon(
    @Res() res: Response,
    @Next() next: NextFunction,
    @Param() params: LandmarkIconParamDto,
  ): Promise<void> {
    await sendFile(res, next, () => Promise.resolve(this.searchService.getLandmarkIcon(params.id)), this.logger);
  }

  @Get('suggestions')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Retrieve search suggestions',
    description:
      'Retrieve search suggestions based on partial input. This endpoint is used for typeahead search features.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getSearchSuggestions(@Auth() auth: AuthDto, @Query() query: SearchSuggestionRequestDto): Promise<string[]> {
    // Response schema models suggestions as string[]; nullable entries are handled by clients.
    return this.searchService.getSearchSuggestions(auth, query) as Promise<string[]>;
  }

  @Get('multilingual-status')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Get multilingual text search status',
    description:
      'Whether searching descriptions, read text, and transcripts in any language is enabled, and how far background indexing has progressed.',
    history: new HistoryBuilder().added('v3'),
  })
  getMultilingualSearchStatus(@Auth() auth: AuthDto): Promise<MultilingualSearchStatusResponseDto> {
    return this.multilingualSearchService.getStatus(auth);
  }
}
