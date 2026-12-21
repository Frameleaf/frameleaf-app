import { Injectable } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import {
  MapClusterDto,
  MapClusterListResponseDto,
  MapMarkerDto,
  MapMarkerListDto,
  MapMarkerResponseDto,
  MapReverseGeocodeDto,
  MapStatisticsResponseDto,
} from 'src/dtos/map.dto.js';
import { MAP_SINGLES_LIMIT, type MapArea, type MapMarkerSearchOptions } from 'src/repositories/map.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { getHiddenContentQueryOptions, getOthersRulesQueryOptions } from 'src/utils/hidden-content.js';

/** Libraries at or below this count of geotagged items are returned complete for client-side grouping. */
export const MAP_COMPLETE_LIMIT = 20_000;

/** Maximum zoom granularity used when clustering without a bounding viewport. */
export const MAP_WORLD_MAX_ZOOM = 4;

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
