import { Injectable, NotFoundException } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { HighlightRow, PlaceScope } from 'src/repositories/internal/place-queries.js';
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
} from 'src/dtos/map-place.dto.js';
import {
  MapClusterDto,
  MapClusterListResponseDto,
  MapMarkerDto,
  MapMarkerListDto,
  MapMarkerResponseDto,
  MapReverseGeocodeDto,
  MapStatisticsResponseDto,
} from 'src/dtos/map.dto.js';
import { costReusedRead } from 'src/queue/coalesced-task.js';
import { MAP_SINGLES_LIMIT, type MapArea, type MapMarkerSearchOptions } from 'src/repositories/map.repository.js';
import { BaseService } from 'src/services/base.service.js';
import {
  type HiddenContentQueryOptions,
  getHiddenContentQueryOptions,
  getOthersRulesQueryOptions,
} from 'src/utils/hidden-content.js';
import { groupVisits, isHomeName, metersToPlace, simplifyRing } from 'src/utils/places.js';

/** Libraries at or below this count of geotagged items are returned complete for client-side grouping. */
export const MAP_COMPLETE_LIMIT = 20_000;

/** Maximum zoom granularity used when clustering without a bounding viewport. */
export const MAP_WORLD_MAX_ZOOM = 4;

export const OUTLINE_ATTRIBUTION = 'Outlines © OpenStreetMap contributors';

/** An outline smaller than this many pixels on the map is not worth drawing. */
const OUTLINE_MIN_PIXELS = 4;

/** Nobody's farthest photo is worth telling when it is this near home (metres). */
const FARTHEST_MIN_METERS = 20_000;

const VISIT_PREVIEWS = 12;

type PlaceRead<T> = { ownerId: string; options: HiddenContentQueryOptions } & T;

const resolveBoundingArea = ({ west, south, east, north }: Partial<MapArea>): MapArea | undefined => {
  if (west === undefined || south === undefined || east === undefined || north === undefined) {
    return undefined;
  }
  return { west, south, east, north };
};

@Injectable()
export class MapService extends BaseService {
  async getMapMarkers(auth: AuthDto, dto: MapMarkerListDto): Promise<MapMarkerResponseDto[]> {
    const { west, south, east, north, skip, take, ...filterFields } = dto;
    const { albumIds, searchOptions } = await this.buildQueryScope(auth, filterFields);
    const area = resolveBoundingArea({ west, south, east, north });
    const rows = await this.mapRepository.getMapMarkers(auth.user.id, [auth.user.id], albumIds, {
      ...searchOptions,
      area,
      skip,
      take,
    });
    return this.localizeMarkerPlaces(auth, rows);
  }

  /** Returns either the complete geotagged set (unbounded small libraries) or viewport clusters and singles. */
  async getMapClusters(auth: AuthDto, dto: MapClusterDto): Promise<MapClusterListResponseDto> {
    const { west, south, east, north, zoom, ...filterFields } = dto;
    const { albumIds, searchOptions } = await this.buildQueryScope(auth, filterFields);
    const area = resolveBoundingArea({ west, south, east, north });
    const effectiveZoom = area ? zoom : Math.min(zoom, MAP_WORLD_MAX_ZOOM);
    const singlesThreshold = area ? MAP_SINGLES_LIMIT : MAP_COMPLETE_LIMIT;

    const clusterData = await this.mapRepository.getMapClusters(
      auth.user.id,
      [auth.user.id],
      albumIds,
      effectiveZoom,
      singlesThreshold,
      { ...searchOptions, area },
    );

    await this.localizeMarkerPlaces(auth, [...clusterData.markers, ...clusterData.clusters]);
    const isComplete = !area && clusterData.total <= MAP_COMPLETE_LIMIT;
    return { ...clusterData, complete: isComplete };
  }

  /** Computes map filter statistics (archived, partner, unlocated) scoped to the viewer session. */
  async getMapStatistics(auth: AuthDto, options: MapMarkerDto): Promise<MapStatisticsResponseDto> {
    const visibility = getHiddenContentQueryOptions(auth);
    return this.mapRepository.getMapStatistics(auth.user.id, [], {
      isFavorite: options.isFavorite,
      fileCreatedAfter: options.fileCreatedAfter,
      fileCreatedBefore: options.fileCreatedBefore,
      ...visibility,
    });
  }

  async reverseGeocode(dto: MapReverseGeocodeDto) {
    const place = await this.mapRepository.reverseGeocode({
      latitude: dto.lat,
      longitude: dto.lon,
    });
    return place ? [place] : [];
  }

  // ---------------------------------------------------------------------------
  // Places page (FL-2488)
  // ---------------------------------------------------------------------------

  // Each looks through the whole library: like the landmark list, a slow one is reused for a while.
  private readonly attractionReads = costReusedRead(
    ({ ownerId, options, ...search }: PlaceRead<{ scope?: PlaceScope; name?: string; take: number }>) =>
      this.mapRepository.getCloseByAttractions(ownerId, options, search),
  );
  private readonly highlightReads = costReusedRead(
    ({ ownerId, options, home }: PlaceRead<{ home?: { latitude: number; longitude: number } }>) =>
      this.mapRepository.getPlaceHighlights(ownerId, options, home),
  );
  private readonly placeReads = costReusedRead(({ ownerId, options, scope }: PlaceRead<{ scope: PlaceScope }>) =>
    this.mapRepository.getPlace(ownerId, options, scope),
  );
  private readonly thenAndNowReads = costReusedRead(
    ({ ownerId, options, scope, take }: PlaceRead<{ scope?: PlaceScope; take: number }>) =>
      this.mapRepository.getThenAndNow(ownerId, options, scope, take),
  );

  /** The parks and attractions in view, with no more detail than the zoom level can show. */
  async getOutlines({ zoom, ...area }: MapOutlinesDto): Promise<MapOutlineListResponseDto> {
    const degreesPerPixel = 360 / (512 * 2 ** zoom);
    const rows = (await this.landmarksEnabled())
      ? await this.mapRepository.getLandmarkOutlines(area, degreesPerPixel * OUTLINE_MIN_PIXELS)
      : [];
    const outlines = rows.map((row) => ({
      ...row,
      // a ring is closed, so fewer than four points is a line
      areas: row.areas.map((ring) => simplifyRing(ring, degreesPerPixel)).filter((ring) => ring.length > 3),
    }));
    return { attribution: OUTLINE_ATTRIBUTION, outlines: outlines.filter(({ areas }) => areas.length > 0) };
  }

  /** Attractions the viewer has no photos at: near their photos, near one place, or by name. */
  async getAttractions(
    auth: AuthDto,
    { name, take, ...choice }: MapAttractionsDto,
  ): Promise<MapAttractionResponseDto[]> {
    if (!(await this.landmarksEnabled())) {
      return [];
    }
    const place = await this.resolvePlace(auth, choice);
    const rows = await this.attractionReads({
      ownerId: auth.user.id,
      options: getHiddenContentQueryOptions(auth),
      scope: place?.scope,
      name,
      take,
    });
    const icons = this.mapRepository.getLandmarkIcons();
    return rows.map(({ areas, radiusM, photoLatitude, photoLongitude, ...row }) => ({
      ...row,
      icon: icons.get(row.id),
      distance:
        photoLatitude === null || photoLongitude === null
          ? null
          : Math.round(
              metersToPlace({ latitude: photoLatitude, longitude: photoLongitude }, { ...row, radiusM, areas }),
            ),
    }));
  }

  /** The highest photo, the farthest from home and the newest place. */
  async getHighlights(auth: AuthDto): Promise<MapHighlightsResponseDto> {
    const places = await this.mapRepository.getUserPlaces(auth.user.id);
    const home = places.find(({ name }) => isHomeName(name));
    const rows = await this.highlightReads({
      ownerId: auth.user.id,
      options: getHiddenContentQueryOptions(auth),
      home: home && { latitude: home.latitude, longitude: home.longitude },
    });
    const localized = await this.localizeMarkerPlaces(
      auth,
      rows.map((row) => ({ ...row })),
    );
    const find = (kind: HighlightRow['kind']) => localized.find((row) => row.kind === kind);
    const photo = ({ id, kind: _, value: __, localDateTime, ...row }: (typeof localized)[number]) => ({
      ...row,
      assetId: id,
      localDateTime: new Date(localDateTime).toISOString(),
    });
    const [origin, highest, farthest, newest] = [find('origin'), find('highest'), find('farthest'), find('newest')];
    return {
      measuredFrom: home
        ? { kind: 'home', name: home.name, latitude: home.latitude, longitude: home.longitude }
        : origin
          ? {
              kind: 'most-photos',
              name: origin.placeNamesLocalized?.city ?? origin.city,
              latitude: origin.latitude,
              longitude: origin.longitude,
            }
          : null,
      highest: highest ? { ...photo(highest), altitude: highest.value! } : null,
      farthest:
        farthest && farthest.value! > FARTHEST_MIN_METERS
          ? { ...photo(farthest), distance: Math.round(farthest.value!) }
          : null,
      newest: newest ? photo(newest) : null,
    };
  }

  /** Everything one place's own page shows. A place without visible photos answers with none, whatever the reason. */
  async getPlace(auth: AuthDto, dto: MapPlaceDto): Promise<MapPlaceResponseDto> {
    const place = (await this.resolvePlace(auth, dto))!;
    const { days, people, towns, landmarks, west, south, east, north, ...row } = await this.placeReads({
      ownerId: auth.user.id,
      options: getHiddenContentQueryOptions(auth),
      scope: place.scope,
    });
    const icons = this.mapRepository.getLandmarkIcons();
    // each town in the caller's language, looked up through its cover photo
    const localizedTowns = await this.localizeMarkerPlaces(
      auth,
      towns.map((town) => ({ ...town, id: town.coverAssetId })),
    );
    return {
      ...row,
      name: place.name,
      bounds: west === null || south === null || east === null || north === null ? null : { west, south, east, north },
      visits: groupVisits(days, VISIT_PREVIEWS),
      people: people.map((person) => ({ ...person, updatedAt: new Date(person.updatedAt).toISOString() })),
      towns: localizedTowns.map(({ id: _, ...town }) => town),
      landmarks: (await this.landmarksEnabled())
        ? landmarks.map((landmark) => ({ ...landmark, icon: icons.get(landmark.id) }))
        : [],
    };
  }

  /** Pairs of photos of the same spot, years apart. */
  async getThenAndNow(auth: AuthDto, { take, ...choice }: MapThenAndNowDto): Promise<MapThenAndNowResponseDto[]> {
    const place = await this.resolvePlace(auth, choice);
    const rows = await this.thenAndNowReads({
      ownerId: auth.user.id,
      options: getHiddenContentQueryOptions(auth),
      scope: place?.scope,
      take,
    });
    const localized = await this.localizeMarkerPlaces(
      auth,
      rows.map((row) => ({ ...row })),
    );
    return localized.map(({ id, nowAt, thenId, thenAt, distance, ...row }) => ({
      ...row,
      distance: Math.round(distance),
      then: { assetId: thenId, localDateTime: new Date(thenAt).toISOString() },
      now: { assetId: id, localDateTime: new Date(nowAt).toISOString() },
    }));
  }

  private async landmarksEnabled() {
    const { reverseGeocoding } = await this.getConfig({ withCache: true });
    return reverseGeocoding.enabled;
  }

  /** The place a request chose, or undefined when it chose none. A community joins here (FL-2487). */
  private async resolvePlace(
    auth: AuthDto,
    { landmarkId, namedPlaceId, city, state, country }: MapPlaceDto,
  ): Promise<{ name: string; scope: PlaceScope } | undefined> {
    if (landmarkId !== undefined) {
      const landmark = (await this.landmarksEnabled()) ? await this.mapRepository.getLandmark(landmarkId) : undefined;
      if (!landmark) {
        throw new NotFoundException('Place not found');
      }
      return { name: landmark.name, scope: { landmarkId } };
    }
    if (namedPlaceId !== undefined) {
      const places = await this.mapRepository.getUserPlaces(auth.user.id);
      const place = places.find(({ id }) => id === namedPlaceId);
      if (!place) {
        throw new NotFoundException('Place not found');
      }
      const { name, latitude, longitude, radiusMeters } = place;
      return { name, scope: { circle: { latitude, longitude, radiusMeters } } };
    }
    return city === undefined ? undefined : { name: city, scope: { city, state, country } };
  }

  private async buildQueryScope(auth: AuthDto, filters: MapMarkerDto) {
    const albumIds = filters.withSharedAlbums ? await this.albumRepository.getAllIds(auth.user.id) : [];
    const searchOptions: MapMarkerSearchOptions = {
      ...filters,
      ...getHiddenContentQueryOptions(auth),
      ...(albumIds.length > 0 && getOthersRulesQueryOptions(auth)),
    };
    return { albumIds, searchOptions };
  }
}
