import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { PlaceNamesLocalizedSchema } from 'src/dtos/exif.dto.js';
import { LandmarkSummarySchema } from 'src/dtos/landmark.dto.js';

/** FL-2488: what the Places page shows. */

const double = () => z.number().meta({ format: 'double' });
const count = () => z.int().min(0);
const localTime = (description: string) => z.string().meta({ format: 'date-time' }).describe(description);
const edge = (limit: 90 | 180, description: string) =>
  z.coerce.number().min(-limit).max(limit).meta({ format: 'double' }).describe(description);
const text = () => z.string().trim().min(1).max(200);
const orNone = () => z.string().trim().max(200);

const placeNames = {
  city: z.string().nullable().describe('City name'),
  state: z.string().nullable().describe('State/Province name'),
  country: z.string().nullable().describe('Country name'),
};
const landmark = LandmarkSummarySchema.omit({ inference: true }).shape;
const localizedPlaceNames = PlaceNamesLocalizedSchema.optional().describe(
  'City, state and country in the language of the signed-in account, when it is not English and one of them has a translation. Absent otherwise',
);

// ============================================================================
// Requests
// ============================================================================

/** One place, chosen by one of these: an attraction, a named place, or a town with or without a community of it. */
const placeFields = {
  landmarkId: text().optional().describe('An attraction or park, by its id in the landmark list'),
  namedPlaceId: z.uuidv4().optional().describe("One of the caller's own named places"),
  city: text().optional().describe('A town or city, as photos name it'),
  state: orNone().optional().describe('With city: its state or province; empty for photos stored without one'),
  country: orNone().optional().describe('With city: its country; empty for photos stored without one'),
  community: text().optional().describe('With city: only this community inside it, such as Bowness in Calgary'),
};

type PlaceChoice = Partial<Record<'landmarkId' | 'namedPlaceId' | 'city' | 'state' | 'country' | 'community', string>>;
const choices = ({ landmarkId, namedPlaceId, city }: PlaceChoice) =>
  [landmarkId, namedPlaceId, city].filter((choice) => choice !== undefined).length;
const cityComplete = ({ city, state, country, community }: PlaceChoice) =>
  city !== undefined || (state === undefined && country === undefined && community === undefined);

const oneOf = 'Choose one of landmarkId, namedPlaceId and city';
const needsCity = 'state, country and community only go with city';

const PlaceQuerySchema = z
  .object(placeFields)
  .refine((query) => choices(query) === 1, oneOf)
  .refine(cityComplete, needsCity)
  .meta({ id: 'MapPlaceDto' });

const OutlinesQuerySchema = z
  .object({
    west: edge(180, 'West edge of the area (longitude); past the east edge when it crosses 180°'),
    south: edge(90, 'South edge of the area (latitude)'),
    east: edge(180, 'East edge of the area (longitude)'),
    north: edge(90, 'North edge of the area (latitude)'),
    zoom: z.coerce
      .number()
      .meta({ format: 'double' })
      .min(0)
      .max(24)
      .describe('The map zoom level, which sets how much detail comes back'),
  })
  .meta({ id: 'MapOutlinesDto' });

const AttractionsQuerySchema = z
  .object({
    ...placeFields,
    name: text().optional().describe('Find attractions anywhere by this part of their name, in any language'),
    take: z.coerce.number().int().min(1).max(50).default(6).describe('At most this many, the best known first'),
  })
  .refine((query) => choices(query) + Number(query.name !== undefined) <= 1, `${oneOf}, or name, or none`)
  .refine(cityComplete, needsCity)
  .meta({ id: 'MapAttractionsDto' });

const ThenAndNowQuerySchema = z
  .object({ ...placeFields, take: z.coerce.number().int().min(1).max(50).default(10).describe('At most this many') })
  .refine((query) => choices(query) <= 1, `${oneOf}, or none`)
  .refine(cityComplete, needsCity)
  .meta({ id: 'MapThenAndNowDto' });

// ============================================================================
// Responses
// ============================================================================

const OutlineSchema = z
  .object({
    id: landmark.id,
    name: landmark.name,
    kind: landmark.kind,
    areas: z
      .array(z.array(z.array(double()).min(2).max(2)))
      .describe('Its outer boundaries: closed rings of [longitude, latitude] pairs'),
  })
  .meta({ id: 'MapOutlineResponseDto' });

const OutlineListSchema = z
  .object({
    attribution: z.string().describe('The credit that must be shown with the outlines'),
    outlines: z.array(OutlineSchema),
  })
  .meta({ id: 'MapOutlineListResponseDto' });

const AttractionSchema = z
  .object({
    ...landmark,
    latitude: double(),
    longitude: double(),
    distance: count()
      .nullable()
      .describe(
        "Metres from the caller's nearest photo to its nearest edge, accurate to about 100 m; null when they have no located photo",
      ),
  })
  .meta({ id: 'MapAttractionResponseDto' });

const HighlightSchema = z
  .object({
    assetId: z.uuidv4().describe('The photo or video'),
    latitude: double(),
    longitude: double(),
    localDateTime: localTime('Capture date and time in the local time zone where it was taken, encoded as UTC'),
    ...placeNames,
    placeNamesLocalized: localizedPlaceNames,
  })
  .meta({ id: 'MapHighlightDto' });

const HighlightsSchema = z
  .object({
    measuredFrom: z
      .object({
        kind: z
          .enum(['home', 'most-photos'])
          .meta({ id: 'MapMeasuredFrom' })
          .describe('The place named Home, or, without one, the area with the most photos'),
        name: z.string().nullable().describe('What that place is called; null when the area has no town'),
        latitude: double(),
        longitude: double(),
      })
      .meta({ id: 'MapMeasuredFromDto' })
      .nullable()
      .describe('Where `farthest` is measured from; null without located photos'),
    highest: HighlightSchema.extend({ altitude: double().describe('Metres above sea level') })
      .meta({ id: 'MapHighestDto' })
      .nullable()
      .describe('The highest photo; null when none records an altitude'),
    farthest: HighlightSchema.extend({ distance: count().describe('Metres from `measuredFrom`') })
      .meta({ id: 'MapFarthestDto' })
      .nullable()
      .describe('The photo farthest away; null when all are within 20 km'),
    newest: HighlightSchema.nullable().describe(
      'The first photo in the town visited for the first time most recently; null with fewer than two towns',
    ),
  })
  .meta({ id: 'MapHighlightsResponseDto' });

const placeCount = {
  assetCount: count().describe('Photos and videos there'),
  coverAssetId: z.uuidv4().describe('One of them, the best for a cover'),
};

const PlaceSchema = z
  .object({
    name: z.string().describe('What the place is called'),
    assetCount: count().describe('Photos and videos there'),
    coverAssetId: z.uuidv4().nullable().describe('One of them, the best for a cover'),
    firstTakenAt: localTime('Local time of the first, encoded as UTC').nullable(),
    lastTakenAt: localTime('Local time of the last, encoded as UTC').nullable(),
    lowest: double().nullable().describe('Lowest altitude recorded there, in metres'),
    highest: double().nullable().describe('Highest altitude recorded there, in metres'),
    bounds: z
      .object({ west: double(), south: double(), east: double(), north: double() })
      .meta({ id: 'MapPlaceBoundsDto' })
      .nullable()
      .describe('The area the photos cover; west is greater than east when it crosses 180°'),
    visits: z
      .array(
        z
          .object({
            startDate: z.string().describe("First local day, 'yyyy-MM-dd'"),
            endDate: z.string().describe("Last local day, 'yyyy-MM-dd'"),
            assetCount: count(),
            assetIds: z.array(z.uuidv4()).describe('The first few, in order'),
          })
          .meta({ id: 'MapPlaceVisitDto' }),
      )
      .describe('Days there with at most two days between, newest first. Photos with a wrong date are left out'),
    people: z
      .array(
        z
          .object({
            id: z.uuidv4().describe('Person ID'),
            name: z.string(),
            updatedAt: z.string().meta({ format: 'date-time' }).describe('When the person last changed'),
            assetCount: count().describe('Photos and videos of them there'),
          })
          .meta({ id: 'MapPlacePersonDto' }),
      )
      .describe('Named people who were there, most often first; empty for an API key without person.read'),
    towns: z
      .array(
        z
          .object({ ...placeNames, city: z.string(), placeNamesLocalized: localizedPlaceNames, ...placeCount })
          .meta({ id: 'MapPlaceTownDto' }),
      )
      .describe('Towns inside it; empty for a town'),
    landmarks: z
      .array(z.object({ ...landmark, ...placeCount }).meta({ id: 'MapPlaceLandmarkDto' }))
      .describe('Attractions and parks the same photos are at'),
    stops: z
      .array(
        z
          .object({
            name: z.string(),
            relation: z.enum(['at', 'near']).meta({ id: 'MapPlaceStopRelation' }),
            ...placeCount,
          })
          .meta({ id: 'MapPlaceStopDto' }),
      )
      .describe(
        'Businesses and sights a photo location scan named; empty without one, or for an API key without asset.read',
      ),
  })
  .meta({ id: 'MapPlaceResponseDto' });

const TownSchema = z
  .object({
    ...placeNames,
    city: z.string(),
    community: z.string().nullable().describe('The community inside the city; null for the city as a whole'),
    placeNamesLocalized: localizedPlaceNames,
    ...placeCount,
    latitude: double().nullable().describe('Where the cover was taken'),
    longitude: double().nullable().describe('Where the cover was taken'),
    lastTakenAt: localTime('Local time of the last, encoded as UTC').nullable(),
  })
  .meta({ id: 'MapTownResponseDto' });

const ThenAndNowPhotoSchema = z
  .object({ assetId: z.uuidv4(), localDateTime: localTime('Local time, encoded as UTC') })
  .meta({ id: 'MapThenAndNowPhotoDto' });

const ThenAndNowSchema = z
  .object({
    then: ThenAndNowPhotoSchema.describe('The older photo'),
    now: ThenAndNowPhotoSchema.describe('The newer photo'),
    years: z.int().describe('Calendar years between them'),
    distance: count().describe('Metres between them'),
    ...placeNames,
    placeNamesLocalized: localizedPlaceNames,
  })
  .meta({ id: 'MapThenAndNowResponseDto' });

export class MapPlaceDto extends createZodDto(PlaceQuerySchema) {}
export class MapOutlinesDto extends createZodDto(OutlinesQuerySchema) {}
export class MapAttractionsDto extends createZodDto(AttractionsQuerySchema) {}
export class MapThenAndNowDto extends createZodDto(ThenAndNowQuerySchema) {}
export class MapOutlineListResponseDto extends createZodDto(OutlineListSchema) {}
export class MapAttractionResponseDto extends createZodDto(AttractionSchema) {}
export class MapHighlightsResponseDto extends createZodDto(HighlightsSchema) {}
export class MapPlaceResponseDto extends createZodDto(PlaceSchema) {}
export class MapTownResponseDto extends createZodDto(TownSchema) {}
export class MapThenAndNowResponseDto extends createZodDto(ThenAndNowSchema) {}
