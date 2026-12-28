import type { Place } from 'src/database.js';
import type { AssetResponseDto } from 'src/dtos/asset-response.dto.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { SystemConfig } from 'src/dtos/config.dto.js';
import type { LoggingRepository } from 'src/repositories/logging.repository.js';
import type { MapRepository } from 'src/repositories/map.repository.js';
import type { SearchRepository } from 'src/repositories/search.repository.js';
import type { UserRepository } from 'src/repositories/user.repository.js';
import type { EnglishPlaceNames, PlaceNameLanguage, PlaceNamesLocalized } from 'src/utils/place-names.js';
import { namedPlaceAt } from 'src/utils/named-place.js';
import { notificationLocaleOf } from 'src/utils/notification-locale.js';
import { englishCountryName, localizePlaceNames, placeNameLanguageOf } from 'src/utils/place-names.js';
import { getPreferences } from 'src/utils/preferences.js';

const PLACE_LOOKUP_BATCH_SIZE = 5000;

export interface PlaceLocalizationDeps {
  userRepository: UserRepository;
  mapRepository: MapRepository;
  searchRepository: SearchRepository;
  logger: LoggingRepository;
  getConfig: (options: { withCache: boolean }) => Promise<SystemConfig>;
  getPlaceNameLanguage?: (auth: AuthDto) => Promise<PlaceNameLanguage | undefined>;
  getLocalizedPlaceNames?: (
    auth: AuthDto,
    items: Array<{ id: string } & EnglishPlaceNames>,
  ) => Promise<Map<string, PlaceNamesLocalized>>;
}

const hasAnyPlaceName = (entry: EnglishPlaceNames | null | undefined): boolean =>
  Boolean(entry?.city || entry?.state || entry?.country);

/** Resolves the viewer's preferred place-name language, or undefined for English. */
export async function resolvePlaceNameLanguage(
  deps: Pick<PlaceLocalizationDeps, 'userRepository'>,
  auth: AuthDto,
): Promise<PlaceNameLanguage | undefined> {
  if (auth.sharedLink || !auth.user?.id) {
    return undefined;
  }

  const metadata = (await deps.userRepository.getMetadata(auth.user.id)) ?? [];
  const locale = notificationLocaleOf(getPreferences(metadata), auth.session?.id);
  return placeNameLanguageOf(locale);
}

/** Looks up localized place names keyed by item ID in bounded batches, falling back to English on errors. */
export async function resolveLocalizedPlaceNames(
  deps: Pick<PlaceLocalizationDeps, 'userRepository' | 'mapRepository' | 'logger' | 'getPlaceNameLanguage'>,
  auth: AuthDto,
  items: Array<{ id: string } & EnglishPlaceNames>,
): Promise<Map<string, PlaceNamesLocalized>> {
  const results = new Map<string, PlaceNamesLocalized>();
  const namedItems = items.filter((item) => hasAnyPlaceName(item));
  if (namedItems.length === 0) {
    return results;
  }

  try {
    const language = deps.getPlaceNameLanguage
      ? await deps.getPlaceNameLanguage(auth)
      : await resolvePlaceNameLanguage(deps, auth);
    if (!language) {
      return results;
    }

    const { countries } = await deps.mapRepository.getGeonameIds();
    for (let offset = 0; offset < namedItems.length; offset += PLACE_LOOKUP_BATCH_SIZE) {
      const batch = namedItems.slice(offset, offset + PLACE_LOOKUP_BATCH_SIZE);
      const links = await deps.mapRepository.getAssetGeonames(batch.map((item) => item.id));

      const neededIds = new Set<number>();
      for (const link of links) {
        const countryGeonameId = link.countryCode ? countries.get(link.countryCode) : undefined;
        for (const geonameId of [link.cityGeonameId, link.admin1GeonameId, countryGeonameId]) {
          if (geonameId) {
            neededIds.add(geonameId);
          }
        }
      }

      if (neededIds.size === 0) {
        continue;
      }

      const translations = await deps.mapRepository.getPlaceNames(language, [...neededIds]);
      const nameByGeonameId = new Map(translations.map(({ geonameId, name }) => [geonameId, name]));
      const linkByAssetId = new Map(links.map((link) => [link.assetId, link]));

      for (const item of batch) {
        const localized = localizePlaceNames(language, item, linkByAssetId.get(item.id), nameByGeonameId, countries);
        if (localized) {
          results.set(item.id, localized);
        }
      }
    }
  } catch (error) {
    deps.logger.warn(`Place names stay in English for this response: ${error}`);
    results.clear();
  }

  return results;
}

/** Populates `exifInfo.placeNamesLocalized` and `exifInfo.community` in place for located asset responses. */
export async function applyLocalizedAssetPlaces<T extends Pick<AssetResponseDto, 'id' | 'exifInfo'>>(
  deps: Pick<
    PlaceLocalizationDeps,
    'userRepository' | 'mapRepository' | 'logger' | 'getPlaceNameLanguage' | 'getLocalizedPlaceNames'
  >,
  auth: AuthDto,
  assets: T[],
): Promise<T[]> {
  const located = assets.filter((asset) => hasAnyPlaceName(asset.exifInfo));
  if (located.length === 0) {
    return assets;
  }

  const lookupItems = located.map(({ id, exifInfo }) => ({
    id,
    city: exifInfo!.city,
    state: exifInfo!.state,
    country: exifInfo!.country,
  }));
  const localized = deps.getLocalizedPlaceNames
    ? await deps.getLocalizedPlaceNames(auth, lookupItems)
    : await resolveLocalizedPlaceNames(deps, auth, lookupItems);

  for (const asset of located) {
    asset.exifInfo!.placeNamesLocalized = localized.get(asset.id) ?? null;
  }

  const communities = await deps.mapRepository.getAssetCommunities(located.map(({ id }) => id));
  const communityOf = new Map(communities.map(({ assetId, name }) => [assetId, name]));
  for (const asset of located) {
    const community = communityOf.get(asset.id);
    if (community) {
      asset.exifInfo!.community = community;
    }
  }

  return assets;
}

/** Attaches `placeNamesLocalized` in place on map markers that have translated place names. */
export async function applyLocalizedMarkerPlaces<
  T extends { id: string; placeNamesLocalized?: PlaceNamesLocalized | null } & EnglishPlaceNames,
>(
  deps: Pick<
    PlaceLocalizationDeps,
    'userRepository' | 'mapRepository' | 'logger' | 'getPlaceNameLanguage' | 'getLocalizedPlaceNames'
  >,
  auth: AuthDto,
  markers: T[],
): Promise<T[]> {
  const localized = deps.getLocalizedPlaceNames
    ? await deps.getLocalizedPlaceNames(auth, markers)
    : await resolveLocalizedPlaceNames(deps, auth, markers);

  if (localized.size === 0) {
    return markers;
  }

  for (const marker of markers) {
    const translated = localized.get(marker.id);
    if (translated) {
      marker.placeNamesLocalized = translated;
    }
  }

  return markers;
}

/** Resolves translated names for geodata place search rows, keyed by numeric place ID. */
export async function resolveLocalizedPlaces(
  deps: Pick<PlaceLocalizationDeps, 'userRepository' | 'mapRepository' | 'logger' | 'getPlaceNameLanguage'>,
  auth: AuthDto,
  places: Array<Pick<Place, 'id' | 'name' | 'admin1Name' | 'admin1Code' | 'countryCode'>>,
): Promise<Map<number, PlaceNamesLocalized>> {
  const results = new Map<number, PlaceNamesLocalized>();
  if (places.length === 0) {
    return results;
  }

  try {
    const language = deps.getPlaceNameLanguage
      ? await deps.getPlaceNameLanguage(auth)
      : await resolvePlaceNameLanguage(deps, auth);
    if (!language) {
      return results;
    }

    const { admin1, countries } = await deps.mapRepository.getGeonameIds();
    const entries = places.map((place) => ({
      place,
      link: {
        cityGeonameId: place.id,
        admin1GeonameId: admin1.get(`${place.countryCode}.${place.admin1Code}`) ?? null,
        countryCode: place.countryCode,
        cityName: place.name,
        admin1Name: place.admin1Name,
      },
    }));

    const neededIds = new Set<number>();
    for (const { link } of entries) {
      const countryGeonameId = countries.get(link.countryCode);
      for (const geonameId of [link.cityGeonameId, link.admin1GeonameId, countryGeonameId]) {
        if (geonameId) {
          neededIds.add(geonameId);
        }
      }
    }

    const translations = await deps.mapRepository.getPlaceNames(language, [...neededIds]);
    const nameByGeonameId = new Map(translations.map(({ geonameId, name }) => [geonameId, name]));

    for (const { place, link } of entries) {
      const englishNames: EnglishPlaceNames = {
        city: place.name,
        state: place.admin1Name,
        country: englishCountryName(place.countryCode),
      };
      const translated = localizePlaceNames(language, englishNames, link, nameByGeonameId, countries);
      if (translated) {
        results.set(place.id, translated);
      }
    }
  } catch (error) {
    deps.logger.warn(`Place names stay in English for this response: ${error}`);
    results.clear();
  }

  return results;
}

/** Attaches resolved landmark metadata and brand icons to an asset response when reverse geocoding is active. */
export async function enrichAssetLandmarks(
  deps: Pick<PlaceLocalizationDeps, 'searchRepository' | 'mapRepository' | 'getConfig'>,
  data: AssetResponseDto,
): Promise<AssetResponseDto> {
  const { reverseGeocoding } = await deps.getConfig({ withCache: true });
  if (!reverseGeocoding.enabled || !data.exifInfo) {
    return data;
  }

  const landmarks = await deps.searchRepository.getAssetLandmarks(data.id);
  if (landmarks.length > 0) {
    const iconById = deps.mapRepository.getLandmarkIcons();
    data.landmarks = landmarks.map((landmark) => ({ ...landmark, icon: iconById.get(landmark.id) }));
  }

  return data;
}

/** Resolves the viewer's own named place matching an asset's coordinates. */
export async function enrichAssetNamedPlace(
  deps: Pick<PlaceLocalizationDeps, 'mapRepository'>,
  data: AssetResponseDto,
  viewerId: string | undefined,
): Promise<AssetResponseDto> {
  const latitude = data.exifInfo?.latitude;
  const longitude = data.exifInfo?.longitude;
  if (viewerId && typeof latitude === 'number' && typeof longitude === 'number') {
    const userPlaces = await deps.mapRepository.getUserPlaces(viewerId);
    const matched = namedPlaceAt(userPlaces, data.exifInfo!);
    data.namedPlace = matched ? { id: matched.id, name: matched.name } : null;
  }

  return data;
}
