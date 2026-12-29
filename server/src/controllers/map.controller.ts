import { Controller, Get, HttpCode, HttpStatus, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  MapAttractionResponseDto,
  MapAttractionsDto,
  MapHighlightsResponseDto,
  MapOutlineListResponseDto,
  MapOutlinesDto,
  MapPlaceDto,
  MapPlaceResponseDto,
  MapThenAndNowDto,
  MapThenAndNowResponseDto,
  MapTownResponseDto,
} from 'src/dtos/map-place.dto.js';
import {
  MapClusterDto,
  MapClusterListResponseDto,
  MapMarkerDto,
  MapMarkerListDto,
  MapMarkerResponseDto,
  MapReverseGeocodeDto,
  MapReverseGeocodeResponseDto,
  MapStatisticsResponseDto,
} from 'src/dtos/map.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { MapService } from 'src/services/map.service.js';

@ApiTags(ApiTag.Map)
@Controller('map')
export class MapController {
  constructor(private readonly mapService: MapService) {}

  // ---------------------------------------------------------------------------
  // Map Data & Statistics
  // ---------------------------------------------------------------------------

  @Get('markers')
  @Authenticated({ permission: Permission.MapRead })
  @Endpoint({
    summary: 'Retrieve map markers',
    description: 'Retrieve a list of latitude and longitude coordinates for every asset with location data.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getMapMarkers(@Auth() auth: AuthDto, @Query() query: MapMarkerListDto): Promise<MapMarkerResponseDto[]> {
    return this.mapService.getMapMarkers(auth, query);
  }

  @Get('clusters')
  @Authenticated({ permission: Permission.MapRead })
  @Endpoint({
    summary: 'Retrieve map clusters',
    description:
      'Retrieve the located items for one view of the map: items close together at the zoom level come as clusters with a count, the rest as markers. A library small enough to send whole comes as markers only, marked complete.',
    history: new HistoryBuilder().added('v3.2.1'),
  })
  getMapClusters(@Auth() auth: AuthDto, @Query() query: MapClusterDto): Promise<MapClusterListResponseDto> {
    return this.mapService.getMapClusters(auth, query);
  }

  @Get('statistics')
  @Authenticated({ permission: Permission.MapRead })
  @Endpoint({
    summary: 'Retrieve map statistics',
    description:
      "Count what the map settings would add, under the same date and favorite filters: the viewer's own located archived items and the viewer's own items without a location. The partner count is always 0, since partners' items arrive as the viewer's own copies.",
    history: new HistoryBuilder().added('v3'),
  })
  getMapStatistics(@Auth() auth: AuthDto, @Query() query: MapMarkerDto): Promise<MapStatisticsResponseDto> {
    return this.mapService.getMapStatistics(auth, query);
  }

  // ---------------------------------------------------------------------------
  // Places Page
  // ---------------------------------------------------------------------------

  @Get('outlines')
  @Authenticated({ permission: Permission.MapRead })
  @Endpoint({
    summary: 'Retrieve park and attraction outlines',
    description:
      'Retrieve the outlines of the parks and attractions in one view of the map, with as much detail as the zoom level shows. The credit that comes with them must be shown. Empty while place lookup is off.',
    history: new HistoryBuilder().added('v3.5.0'),
  })
  getMapOutlines(@Query() query: MapOutlinesDto): Promise<MapOutlineListResponseDto> {
    return this.mapService.getOutlines(query);
  }

  @Get('attractions')
  @Authenticated({ permission: Permission.MapRead })
  @Endpoint({
    summary: 'Retrieve attractions close by',
    description:
      'Retrieve attractions the caller has no photos at, the best known first: those within 60 km of their photos, those near one place of theirs, or any in the world by name. Empty while place lookup is off.',
    history: new HistoryBuilder().added('v3.5.0'),
  })
  getMapAttractions(@Auth() auth: AuthDto, @Query() query: MapAttractionsDto): Promise<MapAttractionResponseDto[]> {
    return this.mapService.getAttractions(auth, query);
  }

  @Get('highlights')
  @Authenticated({ permission: Permission.MapRead })
  @Endpoint({
    summary: 'Retrieve place highlights',
    description:
      "Retrieve the caller's highest photo, the one farthest from home and the town they first visited most recently. Home is their place with that name, or else the area with the most photos; the answer says which. An API key without user.read always gets the area with the most photos.",
    history: new HistoryBuilder().added('v3.5.0'),
  })
  getMapHighlights(@Auth() auth: AuthDto): Promise<MapHighlightsResponseDto> {
    return this.mapService.getHighlights(auth);
  }

  @Get('towns')
  @Authenticated({ permission: Permission.MapRead })
  @Endpoint({
    summary: 'Retrieve towns and communities',
    description:
      'Retrieve every town the caller has photos in, and every community inside one, with how many photos and videos, a cover and when the last was taken. Most photographed first.',
    history: new HistoryBuilder().added('v3.5.0'),
  })
  getMapTowns(@Auth() auth: AuthDto): Promise<MapTownResponseDto[]> {
    return this.mapService.getTowns(auth);
  }

  @Get('place')
  @Authenticated({ permission: Permission.MapRead })
  @Endpoint({
    summary: 'Retrieve one place',
    description:
      'Retrieve what one attraction, town, community or named place holds: visits by date, who was there, the towns and attractions inside it, and how high it goes. An API key needs person.read for people, asset.read for businesses (each list is empty without it) and user.read for a named place, which is not found without it.',
    history: new HistoryBuilder().added('v3.5.0'),
  })
  getMapPlace(@Auth() auth: AuthDto, @Query() query: MapPlaceDto): Promise<MapPlaceResponseDto> {
    return this.mapService.getPlace(auth, query);
  }

  @Get('then-and-now')
  @Authenticated({ permission: Permission.MapRead })
  @Endpoint({
    summary: 'Retrieve photos of the same spot years apart',
    description:
      "Retrieve pairs of the caller's photos taken within 100 metres and at least ten years apart, the most alike first, everywhere or at one place.",
    history: new HistoryBuilder().added('v3.5.0'),
  })
  getMapThenAndNow(@Auth() auth: AuthDto, @Query() query: MapThenAndNowDto): Promise<MapThenAndNowResponseDto[]> {
    return this.mapService.getThenAndNow(auth, query);
  }

  // ---------------------------------------------------------------------------
  // Geocoding
  // ---------------------------------------------------------------------------

  @Get('reverse-geocode')
  @Authenticated({ permission: Permission.MapSearch })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Reverse geocode coordinates',
    description: 'Retrieve location information (e.g., city, country) for given latitude and longitude coordinates.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  reverseGeocode(@Query() query: MapReverseGeocodeDto): Promise<MapReverseGeocodeResponseDto[]> {
    return this.mapService.reverseGeocode(query);
  }
}
