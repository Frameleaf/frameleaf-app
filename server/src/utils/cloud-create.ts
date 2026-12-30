import z from 'zod';

/**
 * FL-1080 (epic FL-764): Create, which makes something new beside one of your photos on Frameleaf Cloud. Animate
 * turns a still into a 5 or 10 second clip; Restyle gives a photo a new look. Each result is a new item of the
 * requester's, linked to its original through the job that made it (`media_operation`), so no new table is needed.
 */
export const CLOUD_CREATE_KINDS = ['animate', 'restyle'] as const;
export type CloudCreateKind = (typeof CLOUD_CREATE_KINDS)[number];

export const CLOUD_CREATE_MOVEMENTS = ['gentle', 'zoom', 'natural', 'cinemagraph'] as const;
export type CloudCreateMovement = (typeof CLOUD_CREATE_MOVEMENTS)[number];

export const CLOUD_CREATE_STYLES = ['watercolour', 'film', 'sketch', 'oil', 'comic', 'vintage'] as const;
export type CloudCreateStyle = (typeof CLOUD_CREATE_STYLES)[number];

export const CLOUD_CREATE_ITEM_STATUSES = ['waiting', 'done', 'refused', 'failed'] as const;
export type CloudCreateItemStatus = (typeof CLOUD_CREATE_ITEM_STATUSES)[number];

/** Owner decision 7: Restyle takes at most 20 photos at once; Animate one. */
export const CLOUD_CREATE_MAX_PHOTOS = 20;
/** Owner decision 12: the optional hint is at most 80 characters. */
export const CLOUD_CREATE_HINT_MAX = 80;
/** Owner decision 14: the strength slider starts at 70 %. */
export const CLOUD_CREATE_DEFAULT_STRENGTH = 0.7;
/** The contract's 64 MP input cap; the cloud downscales for the model. */
export const CLOUD_CREATE_MAX_PIXELS = 64_000_000;
/** The largest Create result document this server reads. */
export const CLOUD_CREATE_RESULT_MAX_BYTES = 1_048_576;

const MOVEMENT_NAMES: Record<CloudCreateMovement, string> = {
  gentle: 'Gentle',
  zoom: 'Zoom',
  natural: 'Natural',
  cinemagraph: 'Cinemagraph',
};
const STYLE_NAMES: Record<CloudCreateStyle, string> = {
  watercolour: 'Watercolour',
  film: 'Film',
  sketch: 'Sketch',
  oil: 'Oil',
  comic: 'Comic',
  vintage: 'Vintage',
};

type CreateNaming = { kind: CloudCreateKind; movement?: string; style?: string };

/** What a result is called: "Natural clip", "Watercolour". */
export const cloudCreateLabel = (settings: CreateNaming): string =>
  settings.kind === 'animate'
    ? `${MOVEMENT_NAMES[settings.movement as CloudCreateMovement] ?? 'Animated'} clip`
    : (STYLE_NAMES[settings.style as CloudCreateStyle] ?? 'Restyled');

/** The file a result gets beside its original: "Glacier creek (Natural clip).mp4", "Glacier creek (Watercolour).jpg". */
export const cloudCreateFileName = (originalFileName: string, settings: CreateNaming): string => {
  const base = originalFileName.replace(/\.[^./\\]+$/, '') || 'Photo';
  return `${base} (${cloudCreateLabel(settings)}).${settings.kind === 'animate' ? 'mp4' : 'jpg'}`;
};

const inputId = z.string().regex(/^[\w-]{1,64}$/);

/** What a Create job was asked for, kept in its snapshot (`CloudMlJobSnapshot.create`). */
export const CloudMlJobCreateSchema = z.object({
  kind: z.enum(CLOUD_CREATE_KINDS),
  movement: z.enum(CLOUD_CREATE_MOVEMENTS).optional(),
  lengthSeconds: z.union([z.literal(5), z.literal(10)]).optional(),
  hint: z.string().max(CLOUD_CREATE_HINT_MAX).optional(),
  style: z.enum(CLOUD_CREATE_STYLES).optional(),
  strength: z.number().min(0.1).max(1).optional(),
  /** One per photo, in the order sent: its asset, the input it went as, and its original's file name. */
  items: z
    .array(z.object({ assetId: z.string().min(1), inputId, fileName: z.string() }))
    .min(1)
    .max(CLOUD_CREATE_MAX_PHOTOS),
  /** The fixed price per delivered result, and the total for every photo, as the owner confirmed them. */
  unitUsd: z.number().min(0),
  totalUsd: z.number().min(0),
  sample: z.boolean(),
  /** FL-721: a Locked source's lock reason; its results are made in Locked too. */
  lockReason: z.string().nullable().default(null),
});
export type CloudMlJobCreate = z.infer<typeof CloudMlJobCreateSchema>;

/** What became of each photo, kept in the job's result (`CloudMlJobResult.create`). */
export const CloudMlJobCreateOutcomeSchema = z.object({
  items: z.array(
    z.object({
      inputId,
      status: z.enum(CLOUD_CREATE_ITEM_STATUSES),
      resultAssetId: z.string().nullable(),
      refusal: z.object({ reason: z.string(), message: z.string() }).nullable(),
      /** FL-2041: digests and path saved at commit so post-publish recovery can record checksums after a crash. */
      sha1: z.string().optional(),
      sha256: z.string().optional(),
      sizeInBytes: z.int().nonnegative().optional(),
      path: z.string().optional(),
    }),
  ),
  /** FL-2041: true when saving paid results exceeded the owner's storage quota; results were still kept. */
  overQuota: z.boolean().optional(),
  /** FL-2041: whether any published result is Locked, so crash recovery can queue Locked sealing. */
  locked: z.boolean().optional(),
  /** FL-2041: false after publish commits until post-publish (checksums, metadata, seal, notification) succeeds. */
  postPublishDone: z.boolean().optional(),
});
export type CloudMlJobCreateOutcome = z.infer<typeof CloudMlJobCreateOutcomeSchema>;

/** The cloud `request` of an Animate or Restyle job (contract `AnimateRequest`, `RestyleRequest`). */
export const cloudCreateRequest = (
  create: Pick<CloudMlJobCreate, 'kind' | 'movement' | 'lengthSeconds' | 'style' | 'strength'>,
  photos: Array<{ inputId: string; width: number; height: number }>,
  hintInputId: string | null,
): Record<string, unknown> =>
  create.kind === 'animate'
    ? {
        items: photos.map((photo) => ({
          photo: photo.inputId,
          width: photo.width,
          height: photo.height,
          movement: create.movement,
          lengthSeconds: create.lengthSeconds,
          ...(hintInputId && { hint: hintInputId }),
        })),
      }
    : {
        items: photos.map((photo) => ({
          photo: photo.inputId,
          width: photo.width,
          height: photo.height,
          style: create.style,
          strength: create.strength ?? CLOUD_CREATE_DEFAULT_STRENGTH,
        })),
      };

/** Money rounded to cents, as the wallet takes it. */
export const cents = (value: number): number => Math.round(value * 100) / 100;
