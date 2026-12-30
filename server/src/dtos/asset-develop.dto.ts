import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { ExtraModel } from 'src/decorators.js';
import { ApiCustomExtension } from 'src/enum.js';
import {
  ASSET_DEVELOP_BITMAP_MASK_KINDS,
  ASSET_DEVELOP_KEY_FRAME_MAX_MS,
  ASSET_DEVELOP_MAX_CLEANUP,
  ASSET_DEVELOP_MAX_MASKS,
  ASSET_DEVELOP_MAX_RECIPE_POINTS,
  ASSET_DEVELOP_MAX_STROKES,
  ASSET_DEVELOP_MAX_STROKE_POINTS,
  ASSET_DEVELOP_RECIPE_VERSION,
  AssetDevelopCleanupMethod,
  AssetDevelopMaskKind,
  AssetDevelopPreset,
  AssetDevelopRedactStyle,
} from 'src/queue/develop-values.js';
import { MODEL_SKU_PATTERN } from 'src/utils/frameleaf-cloud.js';

export {
  ASSET_DEVELOP_BITMAP_MASK_KINDS,
  ASSET_DEVELOP_KEY_FRAME_MAX_MS,
  ASSET_DEVELOP_MAX_CLEANUP,
  ASSET_DEVELOP_MAX_MASKS,
  ASSET_DEVELOP_MAX_RECIPE_POINTS,
  ASSET_DEVELOP_MAX_STROKES,
  ASSET_DEVELOP_MAX_STROKE_POINTS,
  ASSET_DEVELOP_RECIPE_VERSION,
  AssetDevelopCleanupMethod,
  AssetDevelopMaskKind,
  AssetDevelopPreset,
  AssetDevelopRedactStyle,
} from 'src/queue/develop-values.js';

/**
 * The still-image edit recipe (FL-113). A recipe is the complete, versioned description of a
 * quick edit: develop sliders, the chosen look and its strength, and the geometry (crop,
 * straighten, quarter-turn rotation, flips). It is stored as a revision against the asset and
 * rendered by the server into an edited master plus a preview; the original is never touched.
 *
 * Ranges follow the design prototype's `develop.mjs` so the client and the renderer agree on
 * the meaning of every value. `version` is the contract version of the recipe shape itself.
 */

export const AssetDevelopPresetSchema = z
  .enum(AssetDevelopPreset)
  .describe('Named look applied on top of the develop sliders')
  .meta({ id: 'AssetDevelopPreset' });

export enum AssetDevelopRevisionStatus {
  /** Recipe stored, no render requested. */
  Saved = 'saved',
  Queued = 'queued',
  Rendering = 'rendering',
  Rendered = 'rendered',
  Failed = 'failed',
  Cancelled = 'cancelled',
}

export const AssetDevelopRevisionStatusSchema = z
  .enum(AssetDevelopRevisionStatus)
  .describe('Render state of a develop revision')
  .meta({ id: 'AssetDevelopRevisionStatus' });

export enum AssetDevelopRevisionKind {
  /** A recipe rendered by the server from the original. */
  Recipe = 'recipe',
  /** A finished file developed outside Frameleaf from an exported original and brought back (FL-64). */
  External = 'external',
}

export const AssetDevelopRevisionKindSchema = z
  .enum(AssetDevelopRevisionKind)
  .describe('How a develop version was produced')
  .meta({ id: 'AssetDevelopRevisionKind' });

export enum AssetDevelopFileKind {
  Master = 'master',
  Preview = 'preview',
}

export const AssetDevelopFileKindSchema = z
  .enum(AssetDevelopFileKind)
  .describe('Which rendered file of a revision to fetch')
  .meta({ id: 'AssetDevelopFileKind' });

const bipolar = (description: string) =>
  z.number().meta({ format: 'double' }).min(-100).max(100).default(0).describe(description);
const unipolar = (description: string) =>
  z.number().meta({ format: 'double' }).min(0).max(100).default(0).describe(description);
const unit = (description: string) => z.number().meta({ format: 'double' }).min(0).max(1).describe(description);

export const AssetDevelopCropSchema = z
  .object({
    x: unit('Left edge of the crop as a fraction of the oriented frame width'),
    y: unit('Top edge of the crop as a fraction of the oriented frame height'),
    w: z.number().meta({ format: 'double' }).min(0.05).max(1).describe('Crop width as a fraction of the frame'),
    h: z.number().meta({ format: 'double' }).min(0.05).max(1).describe('Crop height as a fraction of the frame'),
  })
  .refine((rect) => rect.x + rect.w <= 1.00001 && rect.y + rect.h <= 1.00001, {
    error: 'Crop must stay inside the frame',
  })
  // the envelope's own (loose) crop is published as AssetDevelopCrop
  .meta({ id: 'KnownAssetDevelopCrop' });

export const AssetDevelopMaskKindSchema = z
  .enum(AssetDevelopMaskKind)
  .describe('Shape of a selective adjustment mask')
  .meta({ id: 'AssetDevelopMaskKind' });

/** FL-233: how many stroke points a recipe's masks and Clean Up carry together. */
export const recipeStrokePoints = (value: { masks?: unknown; cleanup?: unknown }) => {
  let total = 0;
  for (const list of [value.masks, value.cleanup]) {
    for (const item of Array.isArray(list) ? list : []) {
      const strokes = item && typeof item === 'object' ? (item as { strokes?: unknown }).strokes : undefined;
      for (const stroke of Array.isArray(strokes) ? strokes : []) {
        const points = stroke && typeof stroke === 'object' ? (stroke as { points?: unknown }).points : undefined;
        total += Array.isArray(points) ? points.length : 0;
      }
    }
  }
  return total;
};

/** FL-233: a stored develop artifact (mask bitmap or generated fill): the SHA-256 of its PNG bytes. */
export const AssetDevelopArtifactIdSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .describe('A develop artifact uploaded for this asset: the lowercase hex SHA-256 of its stored PNG');

const OriginalPointSchema = z
  .tuple([z.number().meta({ format: 'double' }).min(0).max(1), z.number().meta({ format: 'double' }).min(0).max(1)])
  .describe('A point as [x, y] fractions of the original image (before rotation, flips and crop)');

/**
 * FL-233: one painted stroke, a polyline in original-image coordinates (fractions of the original's
 * width and height, before any rotation, flip, straighten or crop). `radius` is a fraction of the
 * original's shorter side.
 */
export const AssetDevelopStrokeSchema = z
  .object({
    points: z.array(OriginalPointSchema).min(1).max(ASSET_DEVELOP_MAX_STROKE_POINTS),
    radius: z
      .number()
      .meta({ format: 'double' })
      .min(0.001)
      .max(0.5)
      .describe("Stroke radius as a fraction of the original image's shorter side"),
    erase: z.boolean().default(false).describe('Erase from the mask instead of painting it (brush masks only)'),
  })
  .meta({ id: 'AssetDevelopStroke' });

/** FL-233: a rectangle in original-image coordinates. */
export const AssetDevelopRegionSchema = z
  .object({
    x: unit('Left edge as a fraction of the original image width'),
    y: unit('Top edge as a fraction of the original image height'),
    w: z.number().meta({ format: 'double' }).min(0.001).max(1).describe('Width as a fraction of the original'),
    h: z.number().meta({ format: 'double' }).min(0.001).max(1).describe('Height as a fraction of the original'),
  })
  .refine((rect) => rect.x + rect.w <= 1.00001 && rect.y + rect.h <= 1.00001, {
    error: 'A region must stay inside the image',
  })
  .meta({ id: 'AssetDevelopRegion' });

export const AssetDevelopCleanupMethodSchema = z
  .enum(AssetDevelopCleanupMethod)
  .describe('How a Clean Up operation changes its area')
  .meta({ id: 'AssetDevelopCleanupMethod' });

export const AssetDevelopRedactStyleSchema = z
  .enum(AssetDevelopRedactStyle)
  .describe('Redact: how the area is hidden')
  .meta({ id: 'AssetDevelopRedactStyle' });

/**
 * FL-233: one Clean Up operation. Operations apply in order to the original image, before any other
 * develop step, over the area of `region` or `strokes` (exactly one of them).
 */
export const AssetDevelopCleanupSchema = z
  .object({
    id: z.string().trim().min(1).max(40).describe('Client-chosen identifier, unique within the recipe'),
    method: AssetDevelopCleanupMethodSchema,
    enabled: z.boolean().default(true).describe('A disabled operation is kept but not rendered'),
    region: AssetDevelopRegionSchema.optional(),
    strokes: z.array(AssetDevelopStrokeSchema).min(1).max(ASSET_DEVELOP_MAX_STROKES).optional(),
    feather: z.int().min(0).max(100).default(0).describe("Softness of the area's edge, as a percentage"),
    source: z
      .object({
        dx: z.number().meta({ format: 'double' }).min(-1).max(1).describe('Horizontal offset, fraction of the width'),
        dy: z.number().meta({ format: 'double' }).min(-1).max(1).describe('Vertical offset, fraction of the height'),
      })
      .optional()
      .describe('Heal and clone: where the pixels come from, relative to the area, in original-image fractions'),
    fill: AssetDevelopArtifactIdSchema.optional().describe(
      'Remove: the generated fill, an RGBA artifact covering the bounding box of the area',
    ),
    blockSize: z
      .number()
      .meta({ format: 'double' })
      .min(0.002)
      .max(0.2)
      .default(0.02)
      .describe("Pixelate: block size as a fraction of the original image's shorter side"),
    style: AssetDevelopRedactStyleSchema.optional().describe('Redact: how the area is hidden (default blur)'),
    strength: z
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe('Redact: from 1 to 100 (default 50); higher hides with coarser blocks'),
  })
  .refine((op) => (op.region === undefined) !== (op.strokes === undefined), {
    error: 'A Clean Up operation needs exactly one of region or strokes',
  })
  .refine(
    (op) =>
      (op.method !== AssetDevelopCleanupMethod.Heal && op.method !== AssetDevelopCleanupMethod.Clone) ||
      (op.source !== undefined && (op.source.dx !== 0 || op.source.dy !== 0)),
    { error: 'Heal and clone need a source offset' },
  )
  .refine((op) => op.method !== AssetDevelopCleanupMethod.Remove || op.fill !== undefined, {
    error: 'Remove needs a generated fill',
  })
  .meta({ id: 'AssetDevelopCleanup' });

/**
 * What a selective adjustment changes inside its mask (FL-64). Only the per-pixel tone and colour
 * controls are offered: the spatial ones (clarity, sharpening, noise reduction, vignette, grain)
 * stay global, which keeps a mask's effect exactly the blend of two tone results.
 */
export const AssetDevelopMaskAdjustmentsSchema = z
  .object({
    exposure: z
      .number()
      .meta({ format: 'double' })
      .min(-2)
      .max(2)
      .default(0)
      .describe('Exposure in EV inside the mask'),
    contrast: bipolar('Contrast inside the mask'),
    highlights: bipolar('Highlights inside the mask'),
    shadows: bipolar('Shadows inside the mask'),
    whites: bipolar('White point inside the mask'),
    blacks: bipolar('Black point inside the mask'),
    temperature: bipolar('White balance shift inside the mask'),
    tint: bipolar('Tint inside the mask'),
    vibrance: bipolar('Vibrance inside the mask'),
    saturation: bipolar('Saturation inside the mask'),
    dehaze: bipolar('Dehaze inside the mask'),
  })
  .meta({ id: 'AssetDevelopMaskAdjustments' });

/**
 * One selective adjustment (FL-64). Coordinates are fractions of the oriented frame (after the
 * quarter turns and flips, before straightening and the crop) — the same space as `crop` — so a
 * mask stays on the part of the picture it was drawn over when the crop changes.
 *
 * A radial mask is centred on (`x`, `y`) with radii `radiusX` and `radiusY`. A linear mask runs
 * from (`x`, `y`), where the effect is full, to (`endX`, `endY`), where it has faded out; the
 * radius fields are ignored for it and the end fields for a radial mask.
 */
/** The mask fields without the cross-field checks (FL-233: presets narrow `kind`). */
export const AssetDevelopMaskFields = z.object({
  id: z.string().trim().min(1).max(40).describe('Client-chosen identifier, unique within the recipe'),
  name: z.string().trim().min(1).max(60).nullable().default(null).describe('Optional name shown in the editor'),
  kind: AssetDevelopMaskKindSchema,
  enabled: z.boolean().default(true).describe('A disabled mask is kept but not rendered'),
  invert: z.boolean().default(false).describe('Apply the adjustment outside the shape instead of inside'),
  x: unit('Centre (radial) or start (linear) across the oriented frame; any value for brush and bitmap masks'),
  y: unit('Centre (radial) or start (linear) down the oriented frame; any value for brush and bitmap masks'),
  radiusX: z
    .number()
    .meta({ format: 'double' })
    .min(0.01)
    .max(1)
    .default(0.25)
    .describe('Horizontal radius of a radial mask as a fraction of the frame width'),
  radiusY: z
    .number()
    .meta({ format: 'double' })
    .min(0.01)
    .max(1)
    .default(0.25)
    .describe('Vertical radius of a radial mask as a fraction of the frame height'),
  endX: unit('Where a linear mask has faded out, across the frame').default(0.5),
  endY: unit('Where a linear mask has faded out, down the frame').default(1),
  feather: z
    .int()
    .min(0)
    .max(100)
    .default(50)
    .describe('Softness of a radial edge as a percentage of the radius, or of a brush stroke as one of its radius'),
  strokes: z
    .array(AssetDevelopStrokeSchema)
    .max(ASSET_DEVELOP_MAX_STROKES)
    .optional()
    .describe('Brush masks: the painted strokes, in order'),
  artifact: AssetDevelopArtifactIdSchema.nullable()
    .optional()
    .describe('Subject, sky and background masks: the stored greyscale mask bitmap, covering the whole original image'),
  detector: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'Subject, sky and background masks: an opaque descriptor that lets a client detect the mask again; the server never runs it',
    ),
  amount: z.int().min(0).max(100).default(100).describe('How much of the adjustment is applied, as a percentage'),
  adjustments: AssetDevelopMaskAdjustmentsSchema.default({
    exposure: 0,
    contrast: 0,
    highlights: 0,
    shadows: 0,
    whites: 0,
    blacks: 0,
    temperature: 0,
    tint: 0,
    vibrance: 0,
    saturation: 0,
    dehaze: 0,
  }),
});

export const AssetDevelopMaskSchema = AssetDevelopMaskFields.refine(
  (mask) => mask.kind !== AssetDevelopMaskKind.Linear || mask.x !== mask.endX || mask.y !== mask.endY,
  { error: 'A linear mask needs different start and end points' },
)
  .refine((mask) => mask.kind === AssetDevelopMaskKind.Brush || mask.strokes === undefined, {
    error: 'Only a brush mask has strokes',
  })
  .refine(
    (mask) =>
      ASSET_DEVELOP_BITMAP_MASK_KINDS.includes(mask.kind) ||
      (mask.artifact === undefined && mask.detector === undefined),
    { error: 'Only subject, sky and background masks have an artifact or detector' },
  )
  .meta({ id: 'AssetDevelopMask' });

/** Native controls are explicit darktable units; version 1 remains the quick-edit protocol. */
const NativeCurveSchema = z
  .array(z.strictObject({ x: unit('Input'), y: unit('Output') }))
  .min(2)
  .max(20)
  .refine(
    (points) =>
      points[0].x === 0 &&
      points.at(-1)!.x === 1 &&
      points.every((point, i) => i === 0 || point.x - points[i - 1].x >= 0.0025),
    { error: 'Curves need x coordinates at least 0.0025 apart with endpoints at 0 and 1' },
  );
const NativeToneFields = {
  exposureEV: z.number().meta({ format: 'double' }).min(-18).max(18).default(0),
  shadows: z.number().meta({ format: 'double' }).min(-100).max(100).optional(),
  highlights: z.number().meta({ format: 'double' }).min(-100).max(100).optional(),
  saturation: z.number().meta({ format: 'double' }).min(0).max(2).optional(),
  contrast: z.number().meta({ format: 'double' }).min(0.01).max(1.99).optional(),
  curve: NativeCurveSchema.optional(),
};
const NativeMaskSchema = AssetDevelopMaskFields.omit({ adjustments: true, detector: true })
  .extend({
    coordinates: z.literal('sensor-active'),
    adjustments: z.strictObject(NativeToneFields),
    strokes: z.array(AssetDevelopStrokeSchema.strict()).max(ASSET_DEVELOP_MAX_STROKES).optional(),
  })
  .strict()
  .refine((mask) => mask.kind !== AssetDevelopMaskKind.Linear || mask.x !== mask.endX || mask.y !== mask.endY, {
    error: 'A gradient needs distinct endpoints',
  })
  .refine((mask) => mask.kind !== AssetDevelopMaskKind.Brush || !mask.enabled || !!mask.strokes?.length, {
    error: 'A brush needs strokes',
  })
  .refine((mask) => !ASSET_DEVELOP_BITMAP_MASK_KINDS.includes(mask.kind) || !!mask.artifact, {
    error: 'A raster mask needs an uploaded artifact',
  })
  .refine(
    (mask) =>
      mask.kind === AssetDevelopMaskKind.Brush || ASSET_DEVELOP_BITMAP_MASK_KINDS.includes(mask.kind) || !mask.strokes,
    { error: 'Only brush and raster masks have refinement strokes' },
  )
  .refine((mask) => ASSET_DEVELOP_BITMAP_MASK_KINDS.includes(mask.kind) || !mask.artifact, {
    error: 'Only raster masks have artifacts',
  });

export const DarktableDevelopRecipeSchema = z
  .strictObject({
    version: z.literal(2).meta({ type: 'integer', format: 'int32' }),
    renderer: z.literal('darktable/5.6.1'),
    ...NativeToneFields,
    whiteBalance: z
      .strictObject({
        red: z.number().meta({ format: 'double' }).min(0.1).max(8),
        green: z.number().meta({ format: 'double' }).min(0.1).max(8),
        blue: z.number().meta({ format: 'double' }).min(0.1).max(8),
      })
      .optional()
      .describe('Multipliers of native camera white-balance coefficients, not Kelvin estimates'),
    noiseThreshold: z
      .number()
      .meta({ format: 'double' })
      .min(0)
      .max(1)
      .optional()
      .describe('Native pre-demosaic wavelet noise threshold'),
    sharpen: z
      .strictObject({
        radius: z.number().meta({ format: 'double' }).min(0).max(99),
        amount: z.number().meta({ format: 'double' }).min(0).max(2),
        threshold: z.number().meta({ format: 'double' }).min(0).max(100),
      })
      .optional(),
    lensCorrection: z
      .boolean()
      .optional()
      .describe('Use native embedded metadata or Lensfun; refuse absent calibration'),
    crop: AssetDevelopCropSchema.strict().optional(),
    straighten: z.number().meta({ format: 'double' }).min(-45).max(45).optional(),
    rotation: z
      .union([
        z.literal(0).meta({ type: 'integer', format: 'int32' }),
        z.literal(90).meta({ type: 'integer', format: 'int32' }),
        z.literal(180).meta({ type: 'integer', format: 'int32' }),
        z.literal(270).meta({ type: 'integer', format: 'int32' }),
      ])
      .optional()
      .describe('Additional clockwise rotation after camera orientation'),
    flipHorizontal: z.boolean().optional(),
    flipVertical: z.boolean().optional(),
    sensorCanvas: z
      .boolean()
      .optional()
      .describe('Unrotated, uncropped, uncorrected canvas for selecting sensor-space masks'),
    masks: z
      .array(NativeMaskSchema)
      .max(ASSET_DEVELOP_MAX_MASKS)
      .refine((masks) => new Set(masks.map((mask) => mask.id)).size === masks.length, {
        error: 'Mask identifiers must be unique',
      })
      .optional(),
  })
  .refine((recipe) => recipeStrokePoints(recipe) <= ASSET_DEVELOP_MAX_RECIPE_POINTS, {
    error: 'Too many mask stroke points',
  })
  .meta({ id: 'DarktableDevelopRecipe' });
export type DarktableDevelopRecipe = z.infer<typeof DarktableDevelopRecipeSchema>;
export type DarktableDevelopMask = NonNullable<DarktableDevelopRecipe['masks']>[number];

/**
 * Keystone correction of the oriented frame (after the quarter turns and flips, before straightening
 * and the crop). The maths are in `server/src/utils/develop-perspective.ts` and the develop recipe
 * protocol; omitted (or both zero) means no correction.
 */
export const AssetDevelopPerspectiveSchema = z
  .object({
    vertical: bipolar('Positive widens the top of the picture (verticals converging upwards), negative the bottom'),
    horizontal: bipolar('Positive widens the right side of the picture, negative the left side'),
  })
  .meta({ id: 'AssetDevelopPerspective' });

/**
 * Live and Motion Photos: render the still from the motion clip at `timeMs` instead of the original
 * still. Omitted means the original still.
 */
export const AssetDevelopKeyframeSchema = z
  .object({
    timeMs: z
      .int()
      .min(0)
      .max(ASSET_DEVELOP_KEY_FRAME_MAX_MS)
      .describe('Offset into the motion clip, in milliseconds, of the frame the still is rendered from'),
  })
  .meta({ id: 'AssetDevelopKeyFrame' });

/** The recipe fields without the whole-recipe checks, for `.pick` and the envelope's shape. */
export const ImportedDevelopSettingsSchema = z
  .object({
    lightroom: z.record(z.string(), z.unknown()).optional(),
    darktable: z.record(z.string(), z.unknown()).optional(),
    checksum: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    curve: NativeCurveSchema.optional(),
    hsl: z
      .array(
        z.object({
          hue: bipolar('Hue adjustment'),
          saturation: bipolar('Saturation adjustment'),
          luminance: bipolar('Luminance adjustment'),
        }),
      )
      .length(8)
      .optional(),
  })
  .strict();

export const KnownAssetDevelopRecipeFields = z.object({
  imported: ImportedDevelopSettingsSchema.optional().describe(
    'Preserved external XMP settings and approximated colour controls',
  ),
  version: z.literal(ASSET_DEVELOP_RECIPE_VERSION).meta({ format: 'double' }).describe('Recipe contract version'),
  exposure: z
    .number()
    .meta({ format: 'double' })
    .min(-2)
    .max(2)
    .default(0)
    .describe('Exposure in EV; each whole stop doubles the light'),
  contrast: bipolar('Contrast around middle grey'),
  // FL-233
  brilliance: bipolar(
    'Opens the shadows and holds back the highlights (positive), or the reverse (negative), with a slight colour lift; see the develop recipe protocol',
  ),
  highlights: bipolar('Highlight recovery (negative) or lift (positive)'),
  shadows: bipolar('Shadow lift (positive) or deepening (negative)'),
  whites: bipolar('White point'),
  blacks: bipolar('Black point'),
  temperature: bipolar('Warm (positive) or cool (negative) white balance shift'),
  tint: bipolar('Magenta (positive) or green (negative) tint'),
  vibrance: bipolar('Saturation weighted towards muted colours'),
  saturation: bipolar('Global saturation'),
  clarity: bipolar('Local contrast in the midtones'),
  dehaze: bipolar('Haze removal (positive) or addition (negative)'),
  vignette: bipolar('Darkened (positive) or lightened (negative) edges'),
  grain: unipolar('Film grain amount'),
  sharpen: unipolar('Detail sharpening amount'),
  noiseReduction: unipolar('Luminance noise reduction amount'),
  crop: AssetDevelopCropSchema.default({ x: 0, y: 0, w: 1, h: 1 }),
  straighten: z
    .number()
    .meta({ format: 'double' })
    .min(-45)
    .max(45)
    .default(0)
    .describe('Straighten angle in degrees, applied before the crop'),
  rotation: z
    .int()
    .min(0)
    .max(270)
    .default(0)
    .refine((value) => [0, 90, 180, 270].includes(value), {
      error: 'Rotation must be one of the following values: 0, 90, 180, 270',
    })
    .describe('Quarter-turn rotation in degrees, clockwise'),
  flipHorizontal: z.boolean().default(false).describe('Mirror left to right'),
  flipVertical: z.boolean().default(false).describe('Mirror top to bottom'),
  perspective: AssetDevelopPerspectiveSchema.optional().describe(
    'Keystone correction, applied after the quarter turns and flips and before straightening',
  ),
  keyFrame: AssetDevelopKeyframeSchema.optional().describe(
    'Live and Motion Photos: the frame of the motion clip the still is rendered from',
  ),
  preset: AssetDevelopPresetSchema.default(AssetDevelopPreset.Original),
  presetStrength: z.int().min(0).max(100).default(100).describe('How much of the preset is applied, as a percentage'),
  masks: z
    .array(AssetDevelopMaskSchema)
    .max(ASSET_DEVELOP_MAX_MASKS)
    .default([])
    .refine((masks) => new Set(masks.map((mask) => mask.id)).size === masks.length, {
      error: 'Mask identifiers must be unique',
    })
    .describe('Selective adjustments, applied in order after the global develop'),
  // FL-233
  cleanup: z
    .array(AssetDevelopCleanupSchema)
    .max(ASSET_DEVELOP_MAX_CLEANUP)
    .default([])
    .refine((ops) => new Set(ops.map((op) => op.id)).size === ops.length, {
      error: 'Clean Up identifiers must be unique',
    })
    .describe('Clean Up operations, applied in order to the original before every other step'),
});

export const KnownAssetDevelopRecipeSchema = KnownAssetDevelopRecipeFields.refine(
  (recipe) => recipeStrokePoints(recipe) <= ASSET_DEVELOP_MAX_RECIPE_POINTS,
  { error: `A recipe may carry at most ${ASSET_DEVELOP_MAX_RECIPE_POINTS} stroke points in all` },
).meta({ id: 'KnownAssetDevelopRecipe' });

/**
 * HDR revisions use a separate identity; historical v1 and darktable v2 are unchanged. They are bound
 * to the original still's bytes, so a motion clip `keyFrame` is a version 1 recipe only.
 */
const LegacyHdrAssetDevelopRecipeSchema = KnownAssetDevelopRecipeFields.omit({ keyFrame: true })
  .extend({
    version: z.literal(3).meta({ type: 'integer', format: 'int32' }),
    renderer: z.literal('frameleaf-develop-hdr/1').default('frameleaf-develop-hdr/1'),
    hdr: z
      .strictObject({
        version: z.literal(1).meta({ type: 'integer', format: 'int32' }).default(1),
        intent: z.literal('preserve').default('preserve'),
        referenceWhite: z.literal(203).meta({ type: 'integer', format: 'int32' }).default(203),
        sdrToneMapper: z.literal('libultrahdr/2.0.2').default('libultrahdr/2.0.2'),
      })
      .prefault({}),
  })
  .strict()
  .meta({ id: 'HdrAssetDevelopRecipe' });
const VersionFourHdrAssetDevelopRecipeSchema = LegacyHdrAssetDevelopRecipeSchema.extend({
  version: z.literal(4).meta({ type: 'integer', format: 'int32' }),
  renderer: z.literal('frameleaf-develop-hdr/2').default('frameleaf-develop-hdr/2'),
  hdr: z
    .strictObject({
      version: z.literal(2).meta({ type: 'integer', format: 'int32' }).default(2),
      intent: z.literal('preserve').default('preserve'),
      referenceWhite: z.literal(203).meta({ type: 'integer', format: 'int32' }).default(203),
      sdrToneMapper: z.literal('libultrahdr/2.0.2-frameleaf.2').default('libultrahdr/2.0.2-frameleaf.2'),
    })
    .prefault({}),
})
  .refine((recipe) => recipeStrokePoints(recipe) <= ASSET_DEVELOP_MAX_RECIPE_POINTS, {
    error: `A recipe may carry at most ${ASSET_DEVELOP_MAX_RECIPE_POINTS} stroke points in all`,
  })
  .meta({ id: 'HdrAssetDevelopRecipeV4' });
const VersionFiveHdrAssetDevelopRecipeSchema = LegacyHdrAssetDevelopRecipeSchema.extend({
  version: z.literal(5).meta({ type: 'integer', format: 'int32' }),
  renderer: z.literal('frameleaf-develop-hdr/3').default('frameleaf-develop-hdr/3'),
  hdr: z
    .strictObject({
      version: z.literal(3).meta({ type: 'integer', format: 'int32' }).default(3),
      intent: z.literal('preserve').default('preserve'),
      referenceWhite: z.literal(203).meta({ type: 'integer', format: 'int32' }).default(203),
      sdrToneMapper: z.literal('libultrahdr/2.0.2-frameleaf.3').default('libultrahdr/2.0.2-frameleaf.3'),
    })
    .prefault({}),
})
  .refine((recipe) => recipeStrokePoints(recipe) <= ASSET_DEVELOP_MAX_RECIPE_POINTS, {
    error: `A recipe may carry at most ${ASSET_DEVELOP_MAX_RECIPE_POINTS} stroke points in all`,
  })
  .meta({ id: 'HdrAssetDevelopRecipeV5' });
const CurrentHdrAssetDevelopRecipeSchema = LegacyHdrAssetDevelopRecipeSchema.extend({
  version: z.literal(6).meta({ type: 'integer', format: 'int32' }),
  renderer: z.literal('frameleaf-develop-hdr/4').default('frameleaf-develop-hdr/4'),
  hdr: z
    .strictObject({
      version: z.literal(4).meta({ type: 'integer', format: 'int32' }).default(4),
      intent: z.literal('preserve').default('preserve'),
      referenceWhite: z.literal(203).meta({ type: 'integer', format: 'int32' }).default(203),
      sdrToneMapper: z.literal('libultrahdr/2.0.2-frameleaf.4').default('libultrahdr/2.0.2-frameleaf.4'),
    })
    .prefault({}),
})
  .refine((recipe) => recipeStrokePoints(recipe) <= ASSET_DEVELOP_MAX_RECIPE_POINTS, {
    error: `A recipe may carry at most ${ASSET_DEVELOP_MAX_RECIPE_POINTS} stroke points in all`,
  })
  .meta({ id: 'HdrAssetDevelopRecipeV6' });
export const HdrAssetDevelopRecipeSchema = z
  .union([
    LegacyHdrAssetDevelopRecipeSchema.refine((recipe) => recipeStrokePoints(recipe) <= ASSET_DEVELOP_MAX_RECIPE_POINTS),
    VersionFourHdrAssetDevelopRecipeSchema,
    VersionFiveHdrAssetDevelopRecipeSchema,
    CurrentHdrAssetDevelopRecipeSchema,
  ])
  .refine(
    // FL-828: HDR versions keep their pinned renderers, which predate Redact (`frameleaf-develop/6`)
    (recipe) => !recipe.cleanup?.some((op) => op.method === AssetDevelopCleanupMethod.Redact),
    { error: 'Redact is not available for HDR versions yet' },
  );
export type HdrAssetDevelopRecipe = z.infer<typeof HdrAssetDevelopRecipeSchema>;

/** Stored/wire envelope. Opaque JSON is retained; it is never a render instruction. */
const VersionOneEnvelopeSchema = z
  .object({
    ...Object.fromEntries(
      Object.entries(KnownAssetDevelopRecipeFields.shape).map(([key, schema]) => [
        key,
        (schema instanceof z.ZodDefault ? schema.unwrap() : schema).optional(),
      ]),
    ),
    version: z.literal(ASSET_DEVELOP_RECIPE_VERSION),
    crop: AssetDevelopCropSchema.loose().meta({ id: 'AssetDevelopCrop' }).optional(),
    masks: z.array(z.record(z.string(), z.unknown())).optional(),
    cleanup: z.array(z.record(z.string(), z.unknown())).optional(),
  })
  .loose()
  .superRefine((value, ctx) => {
    const masks = value.masks;
    const cleanup = value.cleanup;
    const known = KnownAssetDevelopRecipeSchema.safeParse({
      ...value,
      // FL-233: a future Clean Up method stays opaque, exactly like a future mask kind
      cleanup: Array.isArray(cleanup)
        ? cleanup.filter(
            (op) =>
              op &&
              typeof op === 'object' &&
              Object.values(AssetDevelopCleanupMethod).includes(op.method as AssetDevelopCleanupMethod),
          )
        : cleanup,
      masks: Array.isArray(masks)
        ? masks.filter(
            (mask) =>
              mask &&
              typeof mask === 'object' &&
              Object.values(AssetDevelopMaskKind).includes(mask.kind as AssetDevelopMaskKind),
          )
        : masks,
    });
    if (!known.success)
      for (const issue of known.error.issues)
        ctx.addIssue({ code: 'custom', message: issue.message, path: issue.path });
  });

export const AssetDevelopRecipeSchema = z
  .preprocess(
    (value, ctx) => {
      const error = recipeJsonError(value);
      if (error) ctx.addIssue({ code: 'custom', message: error });
      return value;
    },
    z.union([VersionOneEnvelopeSchema, z.object({ version: z.int().min(2).max(2_147_483_647) }).loose()]),
  )
  .pipe(z.object({ version: z.int().min(1).max(2_147_483_647) }).loose())
  .nonoptional()
  .meta({ id: 'AssetDevelopRecipeDto' });

/**
 * Shared envelope budget. FL-233 sized it so every recipe the known schema allows fits: 4096 stroke
 * points (three JSON values each) in up to 2560 strokes (four more each) need about 23,000 values
 * and, with full-precision coordinates, about 330 KiB of JSON. Strings and keys stay within 64 KiB.
 */
export const RECIPE_JSON_MAX_VALUES = 32_768;
export const RECIPE_JSON_MAX_BYTES = 512 * 1024;
export const RECIPE_JSON_MAX_TEXT_BYTES = 64 * 1024;

/** Envelope budget: `RECIPE_JSON_MAX_*`, depth 16, arrays of 4096, 128 keys per object. */
export function recipeJsonError(value: unknown): string | undefined {
  let count = 0;
  let bytes = 0;
  const visit = (item: unknown, depth: number): boolean => {
    if (++count > RECIPE_JSON_MAX_VALUES || depth > 16) return false;
    if (item === null || typeof item === 'boolean' || typeof item === 'string') {
      if (typeof item === 'string' && item.length > RECIPE_JSON_MAX_TEXT_BYTES) return false;
      bytes += Buffer.byteLength(JSON.stringify(item) ?? '');
      return bytes <= RECIPE_JSON_MAX_TEXT_BYTES;
    }
    if (typeof item === 'number') return Number.isFinite(item);
    if (Array.isArray(item)) return item.length <= 4096 && item.every((entry) => visit(entry, depth + 1));
    if (typeof item !== 'object' || Object.getPrototypeOf(item) !== Object.prototype) return false;
    const entries = Object.entries(item);
    return (
      entries.length <= 128 &&
      entries.every(
        ([key, entry]) =>
          (bytes += Buffer.byteLength(key)) <= RECIPE_JSON_MAX_TEXT_BYTES &&
          key.length <= 128 &&
          !['__proto__', 'prototype', 'constructor'].includes(key) &&
          visit(entry, depth + 1),
      )
    );
  };
  if (!visit(value, 0)) return 'Recipe must be bounded plain JSON without unsafe keys';
  if (Buffer.byteLength(JSON.stringify(value) ?? '') > RECIPE_JSON_MAX_BYTES) return 'Recipe exceeds 512 KiB';
}

export type KnownAssetDevelopRecipe = z.infer<typeof KnownAssetDevelopRecipeSchema>;

export type AssetDevelopRecipe = z.infer<typeof AssetDevelopRecipeSchema>;
export type AssetDevelopCrop = z.infer<typeof AssetDevelopCropSchema>;
export type AssetDevelopMask = z.infer<typeof AssetDevelopMaskSchema>;
export type AssetDevelopMaskAdjustments = z.infer<typeof AssetDevelopMaskAdjustmentsSchema>;
export type AssetDevelopCleanup = z.infer<typeof AssetDevelopCleanupSchema>;
export type AssetDevelopPerspective = z.infer<typeof AssetDevelopPerspectiveSchema>;

const AssetDevelopSaveSchema = z
  .object({
    recipe: AssetDevelopRecipeSchema,
    sourceRevisionId: z
      .uuidv4()
      .optional()
      .describe(
        'Immutable revision of this owned asset whose omitted fields are preserved; never the implicit current revision',
      ),
    expectedCurrentRevisionId: z
      .uuidv4()
      .nullable()
      .optional()
      .describe(
        'Optimistic precondition: the currentRevisionId the client last read. null expects the original to be current (no current revision). When it no longer matches, the save is refused with 409 code develop_current_revision_changed and the actual currentRevisionId. Omit to save unconditionally',
      ),
    replaceRecipe: z
      .boolean()
      .optional()
      .describe(
        'Explicit complete replacement instead of preserving omitted source fields, including intentional removals',
      ),
    label: z.string().trim().min(1).max(120).optional().describe('Optional name for the saved version'),
    render: z.boolean().default(true).describe('Queue the edited master render immediately after saving the recipe'),
  })
  .meta({ id: 'AssetDevelopSaveDto' });

const AssetDevelopPreviewSchema = z
  .object({
    recipe: AssetDevelopRecipeSchema,
    dynamicRange: z.enum(['auto', 'sdr', 'hdr']).optional().describe('Omitted requests retain SDR-compatible previews'),
    size: z
      .int()
      .min(256)
      .max(2048)
      .default(1280)
      .describe('Longest edge of the preview in pixels; the original is never upscaled'),
  })
  .meta({ id: 'AssetDevelopPreviewDto' });

const AssetDevelopRevertSchema = z
  .object({
    revisionId: z
      .uuidv4()
      .optional()
      .describe('Rendered revision to make current again; omitted, the original becomes current'),
    onlyIfCurrent: z
      .array(z.uuidv4())
      .max(64)
      .optional()
      .describe(
        'FL-945: change the working version only while one of these versions is it; otherwise nothing changes, so a version made current elsewhere meanwhile is kept',
      ),
  })
  .meta({ id: 'AssetDevelopRevertDto' });

const AssetDevelopFileQuerySchema = z
  .object({
    kind: AssetDevelopFileKindSchema.default(AssetDevelopFileKind.Preview),
    dynamicRange: z.enum(['auto', 'sdr', 'hdr']).optional(),
    format: z
      .enum(['sdr-jpeg', 'hdr-jpeg', 'hdr-heic'])
      .optional()
      .describe(
        'Explicit full-resolution still export. Overrides dynamicRange and requires download permission. Original downloads use the existing original endpoint; motion is never included in a still export.',
      ),
    addContentCredentials: z
      .preprocess((value) => (value === 'false' ? false : value === 'true' ? true : value), z.boolean().optional())
      .describe(
        'FL-913: whether to embed C2PA Content Credentials on AI still exports (defaults to true for AI outputs; pass false to omit).',
      ),
  })
  .meta({ id: 'AssetDevelopFileQueryDto' });

const AssetDevelopRevisionParamSchema = z
  .object({
    id: z.uuidv4().describe('Asset ID'),
    revisionId: z.uuidv4().describe('Develop revision ID'),
  })
  .meta({ id: 'AssetDevelopRevisionParamDto' });

const AssetDevelopRevisionResponseSchema = z
  .object({
    id: z.uuidv4().describe('Develop revision ID'),
    assetId: z.uuidv4().describe('Asset this revision belongs to'),
    revision: z.int().min(1).describe('Per-asset sequence number, 1 for the first saved version'),
    label: z.string().nullable().describe('Name given when the version was saved'),
    status: AssetDevelopRevisionStatusSchema,
    progress: z.int().min(0).max(100).describe('Render progress as a percentage'),
    error: z.string().nullable().describe('Why the last render failed, when it did'),
    recipe: AssetDevelopRecipeSchema,
    rendererVersion: z.string().nullable().describe('Identity of the renderer that produced the files, for lineage'),
    width: z.int().nullable().describe('Width of the edited master in pixels'),
    height: z.int().nullable().describe('Height of the edited master in pixels'),
    kind: AssetDevelopRevisionKindSchema,
    sourceAssetId: z
      .uuidv4()
      .nullable()
      .optional()
      .describe(
        'Source asset whose bytes produced this revision; motion clip for key frames, null for historical lineage',
      ),
    sourceChecksum: z
      .string()
      .nullable()
      .describe(
        'SHA-256 (hex) of the source file this version was rendered or developed from; sourceAssetId identifies motion key-frame sources',
      ),
    renditionChecksum: z.string().nullable().describe('SHA-256 (hex) of the edited master file, once it exists'),
    exportId: z.uuidv4().nullable().describe('The export of the original an imported version was developed from'),
    fileName: z.string().nullable().describe('Name of the imported file, for a version developed elsewhere'),
    software: z.string().nullable().describe('Application an imported version was developed with, when known'),
    attempts: z.int().min(0).describe('Render attempts so far; one automatic retry follows a first failure'),
    isCurrent: z.boolean().describe('True for the version the asset currently shows'),
    outputDynamicRange: z.enum(['hdr', 'sdr', 'unknown']).optional(),
    hdrRenderStatus: z.enum(['not-requested', 'pending', 'rendered', 'failed']).optional(),
    hasHdrMaster: z.boolean().optional(),
    hasHdrPreview: z.boolean().optional(),
    hasMaster: z.boolean().describe('True once the edited master file exists'),
    hasPreview: z.boolean().describe('True once the preview file exists'),
    createdAt: z.string().meta({ format: 'date-time' }).describe('When the version was saved'),
    updatedAt: z.string().meta({ format: 'date-time' }).describe('When the revision last changed'),
    renderedAt: z.string().meta({ format: 'date-time' }).nullable().describe('When the render finished'),
  })
  .meta({ id: 'AssetDevelopRevisionResponseDto' });

const AssetDevelopResponseSchema = z
  .object({
    assetId: z.uuidv4().describe('Asset ID these revisions belong to'),
    currentRevisionId: z
      .uuidv4()
      .nullable()
      .describe('The revision the asset currently shows; null means the original'),
    revisions: z.array(AssetDevelopRevisionResponseSchema).describe('Every saved version of the recipe, newest first'),
  })
  .meta({ id: 'AssetDevelopResponseDto' });

export enum AssetDevelopArtifactKind {
  /** A greyscale mask bitmap covering the whole original (subject, sky and background masks). */
  Mask = 'mask',
  /** An RGBA generated fill for a Clean Up remove operation, covering the operation's area. */
  Fill = 'fill',
}

export const AssetDevelopArtifactKindSchema = z
  .enum(AssetDevelopArtifactKind)
  .describe('What a develop artifact is used for')
  .meta({ id: 'AssetDevelopArtifactKind' });

const AssetDevelopArtifactUploadSchema = z
  .object({
    kind: AssetDevelopArtifactKindSchema,
    /**
     * Documents the multipart file part for the API docs and generated clients. File parts never
     * reach the request body; the controller hands the uploaded file to the service.
     */
    file: z
      .any()
      .optional()
      .describe('A PNG (or another still image the server can read): greyscale for a mask, with alpha for a fill')
      .meta({ type: 'string', format: 'binary', [ApiCustomExtension.Required]: true }),
  })
  .meta({ id: 'AssetDevelopArtifactUploadDto' });

const AssetDevelopArtifactResponseSchema = z
  .object({
    id: AssetDevelopArtifactIdSchema,
    kind: AssetDevelopArtifactKindSchema,
    width: z.int().min(1).describe('Width of the stored bitmap in pixels'),
    height: z.int().min(1).describe('Height of the stored bitmap in pixels'),
    region: AssetDevelopRegionSchema.optional().describe(
      'Only for a fill made with `shadows`: the area it covers, for the Remove operation to use with feather 0',
    ),
  })
  .meta({ id: 'AssetDevelopArtifactResponseDto' });

export class AssetDevelopArtifactUploadDto extends createZodDto(AssetDevelopArtifactUploadSchema) {}
export class AssetDevelopArtifactResponseDto extends createZodDto(AssetDevelopArtifactResponseSchema) {}
export class AssetDevelopRecipeDto extends createZodDto(AssetDevelopRecipeSchema) {}

/**
 * FL-233: the renderable version 1 recipe, field by field, published in the OpenAPI document for the
 * native apps (routes take and return the opaque envelope, `AssetDevelopRecipeDto`).
 */
@ExtraModel()
export class HdrAssetDevelopRecipeDto extends createZodDto(LegacyHdrAssetDevelopRecipeSchema) {}
@ExtraModel()
export class HdrAssetDevelopRecipeV4Dto extends createZodDto(VersionFourHdrAssetDevelopRecipeSchema) {}
@ExtraModel()
export class HdrAssetDevelopRecipeV5Dto extends createZodDto(VersionFiveHdrAssetDevelopRecipeSchema) {}
@ExtraModel()
export class HdrAssetDevelopRecipeV6Dto extends createZodDto(CurrentHdrAssetDevelopRecipeSchema) {}
@ExtraModel()
export class KnownAssetDevelopRecipeDto extends createZodDto(KnownAssetDevelopRecipeSchema) {}
export class AssetDevelopSaveDto extends createZodDto(AssetDevelopSaveSchema) {}
export class AssetDevelopPreviewDto extends createZodDto(AssetDevelopPreviewSchema) {}
export class AssetDevelopRevertDto extends createZodDto(AssetDevelopRevertSchema) {}
export class AssetDevelopFileQueryDto extends createZodDto(AssetDevelopFileQuerySchema) {}
export class AssetDevelopRevisionParamDto extends createZodDto(AssetDevelopRevisionParamSchema) {}
export class AssetDevelopRevisionResponseDto extends createZodDto(AssetDevelopRevisionResponseSchema) {}
export class AssetDevelopResponseDto extends createZodDto(AssetDevelopResponseSchema) {}

const AssetDevelopSemanticMaskSchema = z
  .strictObject({
    target: z.enum(['subject', 'sky']).describe('What the proposed mask selects'),
    coordinates: z
      .enum(['sensor-active', 'original'])
      .meta({ id: 'AssetDevelopProposalCoordinates' })
      .optional()
      .describe(
        'Omitted or `sensor-active`: a RAW original only, the mask covers the unrotated sensor canvas, for version 2 recipes. `original`: any still, the mask covers the whole original image (EXIF orientation applied), for subject, sky and background masks of version 1 recipes',
      ),
  })
  .meta({ id: 'AssetDevelopSemanticMaskDto' });

export class AssetDevelopSemanticMaskDto extends createZodDto(AssetDevelopSemanticMaskSchema) {}

/**
 * Clean Up Remove: the area to fill, exactly as the Remove operation of the recipe will carry it (one of
 * `region` or `strokes`, in original-image fractions). The server answers with the generated fill, an
 * RGBA artifact covering the area's bounding box, to reference as the operation's `fill`.
 */
const AssetDevelopFillGenerateSchema = z
  .strictObject({
    region: AssetDevelopRegionSchema.optional(),
    strokes: z.array(AssetDevelopStrokeSchema).min(1).max(ASSET_DEVELOP_MAX_STROKES).optional(),
    feather: z.int().min(0).max(100).default(0).describe("Softness of the area's edge, as a percentage"),
    shadows: z
      .boolean()
      .default(false)
      .describe(
        "Also take away the object's shadow and reflection when a graphics card is available; the answer then carries the `region` to give the Remove operation instead of its own area",
      ),
  })
  .refine((value) => (value.region === undefined) !== (value.strokes === undefined), {
    error: 'Name exactly one of region or strokes',
  })
  .refine((value) => recipeStrokePoints({ cleanup: [value] }) <= ASSET_DEVELOP_MAX_RECIPE_POINTS, {
    error: `At most ${ASSET_DEVELOP_MAX_RECIPE_POINTS} stroke points`,
  })
  .meta({ id: 'AssetDevelopFillGenerateDto' });

export class AssetDevelopFillGenerateDto extends createZodDto(AssetDevelopFillGenerateSchema) {}

/** FL-871: the five kinds of generative edit (Generative Develop, FL-748). */
export const ASSET_GENERATIVE_EDIT_MODES = ['instruct', 'extend', 'relight', 'sky', 'transfer'] as const;
export type AssetGenerativeEditMode = (typeof ASSET_GENERATIVE_EDIT_MODES)[number];
const fraction = z.number().min(0).max(1).meta({ format: 'double' });

const AssetGenerativeEditBaseSchema = z.object({
  mode: z
    .enum(ASSET_GENERATIVE_EDIT_MODES)
    .describe(
      'instruct: change the photo as `prompt` says; extend: more picture around it; relight: different light; sky: a different sky; transfer: a person or object from another photo placed in this one',
    )
    .meta({ id: 'AssetGenerativeEditMode' }),
  prompt: z
    .string()
    .max(1000)
    .default('')
    .describe('What the person typed. Required for instruct; optional words for the other modes'),
  seed: z
    .int()
    .min(0)
    .max(2_147_483_647)
    .optional()
    .describe('Makes a result repeatable; chosen by the server when absent'),
  steps: z.int().min(1).max(60).optional().describe('Generation steps; the model default (40) when absent'),
  extend: z
    .object({
      aspect: z
        .string()
        .regex(/^[1-9]\d{0,2}:[1-9]\d{0,2}$/)
        .optional()
        .describe('The new shape, "W:H"'),
      top: fraction.optional(),
      bottom: fraction.optional(),
      left: fraction.optional(),
      right: fraction.optional(),
    })
    .optional()
    .describe(
      'For extend: either a new shape or more picture on named sides, as fractions of the photo width or height',
    ),
  placement: z
    .array(fraction)
    .length(4)
    .optional()
    .describe('For transfer: where the subject goes, [x, y, width, height] as fractions of the photo'),
  maskArtifactId: AssetDevelopArtifactIdSchema.optional().describe(
    'For instruct, relight and sky: a mask artifact of this photo (white where it may change); absent changes the whole photo',
  ),
  referenceAssetId: z.uuidv4().optional().describe('For transfer: the photo the subject comes from'),
  referenceMaskArtifactId: AssetDevelopArtifactIdSchema.optional().describe(
    'For transfer: a mask artifact uploaded to this photo, covering the reference photo, white over the subject',
  ),
});

/** FL-871: what a generative edit asks for; checked the same way for an edit and for its Cloud estimate. */
const refineGenerativeEdit = (dto: z.infer<typeof AssetGenerativeEditBaseSchema>, ctx: z.RefinementCtx) => {
  const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (dto.mode === 'instruct' && !dto.prompt.trim()) issue('Say what to change');
  if ((dto.mode === 'extend') !== (dto.extend !== undefined)) issue('extend is given with, and only with, Extend');
  if (dto.extend) {
    const sides = [dto.extend.top, dto.extend.bottom, dto.extend.left, dto.extend.right].some((side) => !!side);
    if (Boolean(dto.extend.aspect) === sides) issue('Extend takes either a shape or sides, not both');
  }
  const transfer = dto.mode === 'transfer';
  if (transfer !== (dto.placement !== undefined)) issue('placement is given with, and only with, transfer');
  const references = [dto.referenceAssetId, dto.referenceMaskArtifactId].filter((value) => value !== undefined);
  if (references.length !== (transfer ? 2 : 0))
    issue('transfer takes the reference photo and its subject mask, and only transfer does');
  if (dto.placement) {
    const [x, y, width, height] = dto.placement;
    if (!(x < 1 && y < 1 && width > 0 && height > 0 && x + width <= 1 && y + height <= 1))
      issue('placement must lie inside the photo');
  }
  if (dto.maskArtifactId && !['instruct', 'relight', 'sky'].includes(dto.mode))
    issue('Only instruct, relight and sky take a mask');
};

const AssetGenerativeEditCreateSchema = AssetGenerativeEditBaseSchema.superRefine(refineGenerativeEdit).meta({
  id: 'AssetGenerativeEditCreateDto',
});

const AssetGenerativeEditEstimateSchema = AssetGenerativeEditBaseSchema.extend({
  destinationId: z.uuidv4().describe('The Frameleaf Cloud processing destination; never inferred'),
  modelSku: z
    .string()
    .regex(MODEL_SKU_PATTERN)
    .optional()
    .describe('The model chosen on the Detail slider; omitted, the recommended one'),
})
  .superRefine(refineGenerativeEdit)
  .meta({ id: 'AssetGenerativeEditEstimateDto' });

/** FL-945: the subject a person tapped on the photo a Move in takes it from. */
const AssetGenerativeSubjectSchema = z
  .object({
    referenceAssetId: z.uuidv4().describe('The photo to take the subject from'),
    x: fraction.describe('Where it was tapped, as a fraction of the photo width'),
    y: fraction.describe('Where it was tapped, as a fraction of the photo height'),
  })
  .meta({ id: 'AssetGenerativeSubjectDto' });

const AssetGenerativeEditParamSchema = z
  .object({
    id: z.uuidv4().describe('Asset ID'),
    editId: z.uuidv4().describe('Generative edit ID'),
  })
  .meta({ id: 'AssetGenerativeEditParamDto' });

const AssetGenerativeEditResponseSchema = z
  .object({
    id: z.uuidv4().describe('Generative edit ID'),
    assetId: z.uuidv4().describe('The photo that was edited'),
    revisionId: z.uuidv4().describe('The develop version the result is, beside the original'),
    mode: z.string().describe('instruct, extend, relight, sky or transfer; new kinds may be added'),
    prompt: z.string().describe('What the person typed'),
    seed: z
      .int()
      .describe('The seed the result was made with; 0 for an edit made on Frameleaf Cloud, which keeps its own'),
    model: z.string().nullable().describe('The model that made the result, once it has'),
    destination: z.string().nullable().describe('Where it was made, once it has: "local" is this server'),
    referenceAssetId: z.uuidv4().nullable().describe('For transfer: the photo the subject came from'),
    cloudJobId: z
      .uuidv7()
      .nullable()
      .describe(
        'FL-906: the Frameleaf Cloud job making this edit (in Activity, `GET /cloud/ml/jobs/{id}`), for an edit made there; null otherwise',
      ),
    createdAt: z.string().meta({ format: 'date-time' }).describe('When the edit was asked for'),
    unsaved: z
      .boolean()
      .describe(
        'FL-1903: true until the try is kept (made the working version outright, as Save does). Once every unsaved try of the photo is a day old, the server removes them; if one of them is the working version, its baseline is put back first, while a version made current elsewhere stays',
      ),
    baselineRevisionId: z
      .uuidv4()
      .nullable()
      .describe(
        "FL-1903: the working version from before this try's session began, which Discard puts back; null is the original",
      ),
    revision: AssetDevelopRevisionResponseSchema.nullable().describe(
      'The version and its render state (queued, rendering, rendered, failed or cancelled); null once deleted',
    ),
  })
  .meta({ id: 'AssetGenerativeEditResponseDto' });

const AssetGenerativeDestinationSchema = z
  .object({
    destination: z.string().describe('"local" is this server, "cloud" Frameleaf Cloud; more may be added'),
    destinationId: z
      .uuidv4()
      .nullable()
      .describe('FL-906: the Frameleaf Cloud processing destination to estimate with; null for this server'),
    available: z.boolean().describe('True when generative edits can run there now'),
    reason: z
      .string()
      .nullable()
      .describe(
        'Why not, when not. This server: disabled, no-local-worker, unreachable, not-supported, no-runtime, no-gpu, below-vram-floor, below-memory-floor. Frameleaf Cloud: not-set-up, turned-off, kept-on-this-server, or a Cloud refusal such as wallet-insufficient or budget-exceeded',
      ),
  })
  .meta({ id: 'AssetGenerativeDestinationDto' });

const AssetGenerativeEditListResponseSchema = z
  .object({
    generativeDestinations: z
      .array(AssetGenerativeDestinationSchema)
      .describe('Where a generative edit of this photo can run, in processing order'),
    edits: z.array(AssetGenerativeEditResponseSchema).describe('Generative edits of this photo, newest first'),
  })
  .meta({ id: 'AssetGenerativeEditListResponseDto' });

export class AssetGenerativeEditCreateDto extends createZodDto(AssetGenerativeEditCreateSchema) {}
export class AssetGenerativeEditEstimateDto extends createZodDto(AssetGenerativeEditEstimateSchema) {}
export class AssetGenerativeSubjectDto extends createZodDto(AssetGenerativeSubjectSchema) {}
export class AssetGenerativeEditParamDto extends createZodDto(AssetGenerativeEditParamSchema) {}
export class AssetGenerativeEditResponseDto extends createZodDto(AssetGenerativeEditResponseSchema) {}
export class AssetGenerativeEditListResponseDto extends createZodDto(AssetGenerativeEditListResponseSchema) {}
