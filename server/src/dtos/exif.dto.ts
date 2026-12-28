import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import type { MaybeDehydrated } from 'src/types.js';
import { Exif } from 'src/database.js';
import { asDateTimeString, isDateEstimated } from 'src/utils/date.js';
import { isMediaKind } from 'src/utils/media-kinds.js';

// ============================================================================
// Reusable Schema Builders
// ============================================================================

const doubleField = () => z.number().meta({ format: 'double' });
const nullishStringField = (description: string) => z.string().nullish().default(null).describe(description);
const nullishDoubleField = (description: string) => doubleField().nullish().default(null).describe(description);
const nullishDateTimeField = (description: string) =>
  z.string().meta({ format: 'date-time' }).nullish().default(null).describe(description);

// ============================================================================
// Localized Place & EXIF Response Schemas
// ============================================================================

export const PlaceNamesLocalizedSchema = z
  .object({
    city: z.string().nullable().describe('City name in `lang`, or the English `city` where it has no translation'),
    state: z
      .string()
      .nullable()
      .describe('State/province name in `lang`, or the English `state` where it has no translation'),
    country: z
      .string()
      .nullable()
      .describe('Country name in `lang`, or the English `country` where it has no translation'),
    lang: z
      .string()
      .describe('Language of the translated names: fr, es, de, it, pt, nl, pl, sv, da or nb (Norwegian Bokmål)'),
  })
  .describe('Place names in the viewer’s language')
  .meta({ id: 'PlaceNamesLocalizedDto' });

const localizedPlaceNamesField = PlaceNamesLocalizedSchema.nullish()
  .default(null)
  .describe(
    'City, state and country in the language of the signed-in account, when it is not English and at least one of the three has a translation. Null otherwise: show `city`, `state` and `country`',
  );

export const ExifResponseSchema = z
  .object({
    bitsPerSample: z.int().nullish().default(null).describe('Bits per sample'),
    colorspace: nullishStringField('Recorded color space'),
    profileDescription: nullishStringField('Color profile description'),
    make: nullishStringField('Camera make'),
    model: nullishStringField('Camera model'),
    exifImageWidth: z.int().min(0).nullish().default(null).describe('Image width in pixels'),
    exifImageHeight: z.int().min(0).nullish().default(null).describe('Image height in pixels'),
    fileSizeInByte: z.int().min(0).nullish().default(null).describe('File size in bytes'),
    orientation: nullishStringField('Image orientation'),
    dateTimeOriginal: nullishDateTimeField('Original date/time'),
    modifyDate: nullishDateTimeField('Modification date/time'),
    timeZone: nullishStringField('Time zone'),
    lensModel: nullishStringField('Lens model'),
    fNumber: nullishDoubleField('F-number (aperture)'),
    focalLength: nullishDoubleField('Focal length in mm'),
    iso: z.int().nullish().default(null).describe('ISO sensitivity'),
    exposureTime: nullishStringField('Exposure time'),
    latitude: nullishDoubleField('GPS latitude'),
    longitude: nullishDoubleField('GPS longitude'),
    gpsAccuracyM: doubleField()
      .nonnegative()
      .nullable()
      .optional()
      .describe('Reported horizontal GPS accuracy in metres'),
    altitude: doubleField()
      .nullable()
      .optional()
      .describe('Metres above sea level, below when negative. Absent when the file does not say'),
    imageDirection: doubleField()
      .nullable()
      .optional()
      .describe('Which way the camera faced, in degrees clockwise from north. Absent when the file does not say'),
    city: nullishStringField('City name'),
    community: z
      .string()
      .optional()
      .describe('The community inside `city` the photo was taken in, such as Bowness in Calgary. Absent when in none'),
    state: nullishStringField('State/province name'),
    country: nullishStringField('Country name'),
    placeNamesLocalized: localizedPlaceNamesField,
    description: nullishStringField('Image description'),
    title: z.string().nullable().optional().describe('Image title'),
    artist: z.string().nullable().optional().describe('Artist credit'),
    copyright: z.string().nullable().optional().describe('Copyright notice'),
    projectionType: nullishStringField('Projection type'),
    rating: z.int().min(1).max(5).nullish().default(null).describe('Rating'),
    isRejected: z.boolean().nullish().default(null).describe('Whether the stored rating is rejected'),
    fps: nullishDoubleField('Video frame rate (frames per second)'),
    mediaKinds: z
      .array(z.string())
      .optional()
      .describe(
        'Kinds of capture the file records: slow-motion, time-lapse, panorama, spherical, burst, portrait, selfie, screenshot, screen-recording. More may be added; ignore values you do not know. Absent until the metadata scan reads them',
      ),
    dateEstimated: z
      .boolean()
      .optional()
      .describe('The capture date was estimated from the photos around it. Absent when it was not'),
  })
  .describe('EXIF response')
  .meta({ id: 'ExifResponseDto' });

// ============================================================================
// DTO Class & Mapper
// ============================================================================

class ExifResponseDto extends createZodDto(ExifResponseSchema) {}

export const hasGpsCoordinates = (exif?: MaybeDehydrated<Pick<Exif, 'latitude' | 'longitude'>> | null): boolean =>
  exif?.latitude !== null && exif?.latitude !== undefined && exif?.longitude !== null && exif?.longitude !== undefined;

export function mapExif(entity: MaybeDehydrated<Exif>): ExifResponseDto {
  const rawFileSize = entity.fileSizeInByte ?? null;
  const normalizedRating = entity.rating === -1 || entity.rating === 0 ? null : entity.rating;

  return {
    bitsPerSample: entity.bitsPerSample ?? null,
    colorspace: entity.colorspace ?? null,
    profileDescription: entity.profileDescription ?? null,
    make: entity.make,
    model: entity.model,
    exifImageWidth: entity.exifImageWidth,
    exifImageHeight: entity.exifImageHeight,
    fileSizeInByte: rawFileSize === null ? null : Number(rawFileSize),
    orientation: entity.orientation,
    dateTimeOriginal: asDateTimeString(entity.dateTimeOriginal),
    modifyDate: asDateTimeString(entity.modifyDate),
    timeZone: entity.timeZone,
    lensModel: entity.lensModel,
    fNumber: entity.fNumber,
    focalLength: entity.focalLength,
    iso: entity.iso,
    exposureTime: entity.exposureTime,
    latitude: entity.latitude,
    longitude: entity.longitude,
    gpsAccuracyM: entity.gpsAccuracyM ?? undefined,
    // part of the location: a photo whose location was removed must not show them, also after its file is read again
    altitude: hasGpsCoordinates(entity) ? (entity.altitude ?? undefined) : undefined,
    imageDirection: hasGpsCoordinates(entity) ? (entity.imageDirection ?? undefined) : undefined,
    city: entity.city,
    state: entity.state,
    country: entity.country,
    placeNamesLocalized: null,
    description: entity.description,
    title: entity.title ?? undefined,
    artist: entity.artist ?? undefined,
    copyright: entity.copyright ?? undefined,
    projectionType: entity.projectionType,
    rating: normalizedRating,
    isRejected: entity.rating === -1,
    fps: entity.fps ?? null,
    ...(entity.mediaKinds && { mediaKinds: entity.mediaKinds.filter((kind) => isMediaKind(kind)) }),
    ...(isDateEstimated(entity) && { dateEstimated: true }),
  };
}
