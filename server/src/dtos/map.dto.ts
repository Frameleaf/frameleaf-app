import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { PlaceNamesLocalizedSchema } from 'src/dtos/exif.dto.js';
import { AssetTypeSchema } from 'src/enum.js';
import { isoDatetimeToDate, latitudeSchema, longitudeSchema, stringToBool } from 'src/validation.js';

// ============================================================================
// Reusable Schema Builders
// ============================================================================

const doubleField = () => z.number().meta({ format: 'double' });
const dateTimeStringField = () => z.string().meta({ format: 'date-time' });
const nonNegativeIntField = () => z.int().min(0);

const coercedCoordinateField = (coordinateSchema: typeof latitudeSchema, description: string) =>
  z.coerce.number().meta({ format: 'double' }).pipe(coordinateSchema).describe(description);

const optionalAreaEdgeField = (description: string, coordinateSchema: typeof latitudeSchema) =>
  z.coerce.number().meta({ format: 'double' }).pipe(coordinateSchema).optional().describe(description);

// ============================================================================
// Request & Filter Schemas
// ============================================================================

const MapReverseGeocodeSchema = z
  .object({
    lat: coercedCoordinateField(latitudeSchema, 'Latitude (-90 to 90)'),
    lon: coercedCoordinateField(longitudeSchema, 'Longitude (-180 to 180)'),
  })
  .meta({ id: 'MapReverseGeocodeDto' });

const MapMarkerSchema = z
  .object({
    isArchived: stringToBool.optional().describe('Filter by archived status'),
    isFavorite: stringToBool.optional().describe('Filter by favorite status'),
    fileCreatedAfter: isoDatetimeToDate.optional().describe('Filter assets created after this date'),
    fileCreatedBefore: isoDatetimeToDate.optional().describe('Filter assets created before this date'),
    withSharedAlbums: stringToBool.optional().describe('Include shared album assets'),
  })
  .meta({ id: 'MapMarkerDto' });

const MapAreaSchema = z.object({
  west: optionalAreaEdgeField('West edge of the area (longitude)', longitudeSchema),
  south: optionalAreaEdgeField('South edge of the area (latitude)', latitudeSchema),
  east: optionalAreaEdgeField('East edge of the area (longitude)', longitudeSchema),
  north: optionalAreaEdgeField('North edge of the area (latitude)', latitudeSchema),
});

const MapMarkerListSchema = MapMarkerSchema.extend({
  ...MapAreaSchema.shape,
  skip: z.coerce.number().int().min(0).optional().describe('Skip this many markers (with take)'),
  take: z.coerce.number().int().min(1).max(1000).optional().describe('At most this many markers, newest first'),
}).meta({ id: 'MapMarkerListDto' });

const MapClusterSchema = MapMarkerSchema.extend({
  ...MapAreaSchema.shape,
  zoom: z.coerce
    .number()
    .int()
    .min(0)
    .max(24)
    .describe('The map zoom level the items are grouped for; without an area, at most 4'),
}).meta({ id: 'MapClusterDto' });

const AlbumMapMarkerSchema = z
  .object({
    isArchived: stringToBool.optional().describe('Include archived items (the album default); false leaves them out'),
    isFavorite: stringToBool
      .optional()
      .describe("Filter by the viewer's own favorites; other members' favorites are never matched"),
    fileCreatedAfter: isoDatetimeToDate.optional().describe('Filter assets created after this date'),
    fileCreatedBefore: isoDatetimeToDate.optional().describe('Filter assets created before this date'),
    withPartners: stringToBool
      .optional()
      .describe("Include the album's items owned by anyone else (the album default); false keeps only your own"),
    withSharedAlbums: stringToBool
      .optional()
      .describe('Accepted for the shared map settings; has no effect on an album map'),
  })
  .meta({ id: 'AlbumMapMarkerDto' });

// ============================================================================
// Response Schemas
// ============================================================================

const MapReverseGeocodeResponseSchema = z
  .object({
    city: z.string().nullable().describe('City name'),
    state: z.string().nullable().describe('State/Province name'),
    country: z.string().nullable().describe('Country name'),
  })
  .meta({ id: 'MapReverseGeocodeResponseDto' });

const MapMarkerResponseSchema = z
  .object({
    id: z.uuidv4().describe('Asset ID'),
    lat: doubleField().describe('Latitude'),
    lon: doubleField().describe('Longitude'),
    city: z.string().nullable().describe('City name'),
    state: z.string().nullable().describe('State/Province name'),
    country: z.string().nullable().describe('Country name'),
    placeNamesLocalized: PlaceNamesLocalizedSchema.optional().describe(
      'FL-987: city, state and country in the language of the signed-in account, when it is not English and one of them has a translation. Absent otherwise: show `city`, `state` and `country`',
    ),
    altitude: doubleField().nullable().optional().describe('Metres above sea level, below when negative'),
    imageDirection: doubleField()
      .nullable()
      .optional()
      .describe('Which way the camera faced, in degrees clockwise from north'),
    originalFileName: z.string().optional().describe('Original file name'),
    fileCreatedAt: dateTimeStringField().optional().describe('UTC timestamp when the asset was captured'),
    localDateTime: dateTimeStringField()
      .optional()
      .describe('Capture date and time in the local time zone where it was taken, encoded as UTC'),
    type: AssetTypeSchema.optional(),
  })
  .meta({ id: 'MapMarkerResponseDto' });

const MapClusterResponseSchema = z
  .object({
    id: z.uuidv4().describe("One of the items, for the bubble's preview"),
    lat: doubleField().describe("Latitude of the items' centre"),
    lon: doubleField().describe("Longitude of the items' centre"),
    count: z.int().min(2).describe('How many items'),
    videos: nonNegativeIntField().describe('How many of them are videos'),
    city: z.string().nullable().describe('City of the preview item'),
    state: z.string().nullable().describe('State/Province of the preview item'),
    country: z.string().nullable().describe('Country of the preview item'),
    placeNamesLocalized: PlaceNamesLocalizedSchema.optional().describe(
      'FL-987: city, state and country of the preview item in the language of the signed-in account, when it is not English and one of them has a translation. Absent otherwise',
    ),
    west: doubleField().describe('Westernmost longitude of the items'),
    south: doubleField().describe('Southernmost latitude of the items'),
    east: doubleField().describe('Easternmost longitude of the items'),
    north: doubleField().describe('Northernmost latitude of the items'),
  })
  .meta({ id: 'MapClusterResponseDto' });

const MapBoundsSchema = z
  .object({
    west: doubleField(),
    south: doubleField(),
    east: doubleField(),
    north: doubleField(),
  })
  .meta({ id: 'MapBoundsDto' });

const MapClusterListResponseSchema = z
  .object({
    complete: z.boolean().describe('True when markers hold every located item under the filters, wherever the map is'),
    total: nonNegativeIntField().describe('Located items in the area asked for (the whole world without one)'),
    bounds: MapBoundsSchema.nullable().describe('The area those items cover; null when there are none'),
    clusters: z.array(MapClusterResponseSchema).describe('Groups of items in the area'),
    markers: z.array(MapMarkerResponseSchema).describe('Items in the area that are not in a group'),
  })
  .meta({ id: 'MapClusterListResponseDto' });

const MapStatisticsResponseSchema = z
  .object({
    archived: nonNegativeIntField().describe("The viewer's own located archived items"),
    partner: nonNegativeIntField().describe(
      "Always 0: partners' items arrive as the viewer's own copies (kept for older clients)",
    ),
    unlocated: nonNegativeIntField().describe("The viewer's own timeline items without a location"),
  })
  .meta({ id: 'MapStatisticsResponseDto' });

// ============================================================================
// DTO Classes
// ============================================================================

export class MapStatisticsResponseDto extends createZodDto(MapStatisticsResponseSchema) {}
export class MapReverseGeocodeDto extends createZodDto(MapReverseGeocodeSchema) {}
export class MapReverseGeocodeResponseDto extends createZodDto(MapReverseGeocodeResponseSchema) {}
export class MapMarkerDto extends createZodDto(MapMarkerSchema) {}
export class MapMarkerListDto extends createZodDto(MapMarkerListSchema) {}
export class MapClusterDto extends createZodDto(MapClusterSchema) {}
export class MapClusterListResponseDto extends createZodDto(MapClusterListResponseSchema) {}
export class AlbumMapMarkerDto extends createZodDto(AlbumMapMarkerSchema) {}
export class MapMarkerResponseDto extends createZodDto(MapMarkerResponseSchema) {}
