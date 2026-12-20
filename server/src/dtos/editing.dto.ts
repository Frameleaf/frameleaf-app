import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { DecodeRefusalSchema } from 'src/enum.js';

// ============================================================================
// Enums & Reusable Field Builders
// ============================================================================

export enum AssetEditAction {
  Crop = 'crop',
  Rotate = 'rotate',
  Mirror = 'mirror',
  Trim = 'trim',
  Straighten = 'straighten',
  Adjust = 'adjust',
  Filter = 'filter',
  Effect = 'effect',
  AutoEnhance = 'autoEnhance',
  Stabilize = 'stabilize',
  TextOverlay = 'textOverlay',
  Audio = 'audio',
  Speed = 'speed',
}

export enum MirrorAxis {
  Horizontal = 'horizontal',
  Vertical = 'vertical',
}

export enum VideoTrimMode {
  Precise = 'precise',
  Fast = 'fast',
}

export enum VideoAdjustModel {
  Develop = 'develop',
}

export enum VideoDevelopPreset {
  Original = 'Original',
  Vivid = 'Vivid',
  Natural = 'Natural',
  Warm = 'Warm',
  Cool = 'Cool',
  Mono = 'Mono',
  Silvertone = 'Silvertone',
  Noir = 'Noir',
  Fade = 'Fade',
  BlackAndWhite = 'B&W',
}

export enum TextOverlayPosition {
  TopLeft = 'top-left',
  Top = 'top',
  TopRight = 'top-right',
  Left = 'left',
  Center = 'center',
  Right = 'right',
  BottomLeft = 'bottom-left',
  Bottom = 'bottom',
  BottomRight = 'bottom-right',
}

export const AssetEditActionSchema = z
  .enum(AssetEditAction)
  .describe('Type of edit action to perform')
  .meta({ id: 'AssetEditAction' });

export const VideoTrimModeSchema = z
  .enum(VideoTrimMode)
  .describe(
    'Precise cuts are frame accurate and re-encode; fast cuts snap to keyframes and copy the streams when nothing else in the recipe needs a re-encode',
  )
  .meta({ id: 'VideoTrimMode' });

const MirrorAxisSchema = z.enum(['horizontal', 'vertical']).describe('Axis to mirror along').meta({ id: 'MirrorAxis' });

const VideoAdjustModelSchema = z
  .enum(VideoAdjustModel)
  .describe(
    'develop: the values follow the photo develop model (exposure, whites, blacks, temperature…), as the Frameleaf quick editor writes them. Absent: the earlier video adjustment model.',
  )
  .meta({ id: 'VideoAdjustModel' });

const VideoDevelopPresetSchema = z.enum(VideoDevelopPreset).meta({ id: 'VideoDevelopPreset' });

const TextOverlayPositionSchema = z
  .enum(TextOverlayPosition)
  .describe('Anchor on a 3 × 3 grid; when set, the text is aligned to it and x/y are ignored')
  .meta({ id: 'TextOverlayPosition' });

const doubleField = () => z.number().meta({ format: 'double' });
const signedAdjustmentField = doubleField().min(-100).max(100);
const positiveAdjustmentField = doubleField().min(0).max(100);

const RIGHT_ANGLES = new Set([0, 90, 180, 270]);
const HEX_COLOR_REGEX = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;

const MULTI_INSTANCE_ACTIONS = new Set<AssetEditAction>([
  AssetEditAction.Mirror,
  AssetEditAction.Speed,
  AssetEditAction.TextOverlay,
]);

// ============================================================================
// Edit Action Parameter Schemas
// ============================================================================

const CropParametersSchema = z
  .object({
    x: z.int().min(0).describe('Top-Left X coordinate of crop'),
    y: z.int().min(0).describe('Top-Left Y coordinate of crop'),
    width: z.int().min(1).describe('Width of the crop'),
    height: z.int().min(1).describe('Height of the crop'),
  })
  .meta({ id: 'CropParameters' });

const RotateParametersSchema = z
  .object({
    angle: z
      .int()
      .min(0)
      .max(270)
      .refine((value) => RIGHT_ANGLES.has(value), {
        error: 'Angle must be one of the following values: 0, 90, 180, 270',
      })
      .describe('Rotation angle in degrees'),
  })
  .meta({ id: 'RotateParameters' });

const MirrorParametersSchema = z
  .object({
    axis: MirrorAxisSchema,
  })
  .meta({ id: 'MirrorParameters' });

const TrimParametersSchema = z
  .object({
    startMs: z.int().min(0).describe('Trim start time in milliseconds'),
    endMs: z.int().min(1).describe('Trim end time in milliseconds'),
    mode: VideoTrimModeSchema.optional(),
  })
  .refine(({ startMs, endMs }) => endMs > startMs, {
    error: 'Trim end time must be after the start time',
  })
  .meta({ id: 'TrimParameters' });

const StraightenParametersSchema = z
  .object({
    angle: doubleField().min(-45).max(45).describe('Straighten angle in degrees'),
    fill: z
      .boolean()
      .optional()
      .describe(
        'Scale the straightened picture to fill its frame (the Frameleaf quick editor). Absent or false keeps the earlier behaviour: black corners, no zoom',
      ),
  })
  .meta({ id: 'StraightenParameters' });

const AdjustParametersSchema = z
  .object({
    model: VideoAdjustModelSchema.optional(),
    exposure: doubleField().min(-2).max(2).optional().describe('Exposure in EV (develop model)'),
    whites: signedAdjustmentField.optional(),
    blacks: signedAdjustmentField.optional(),
    temperature: signedAdjustmentField.optional(),
    vibrance: signedAdjustmentField.optional(),
    clarity: signedAdjustmentField.optional(),
    dehaze: signedAdjustmentField.optional(),
    grain: positiveAdjustmentField.optional(),
    sharpen: positiveAdjustmentField.optional(),
    noiseReduction: positiveAdjustmentField.optional(),
    preset: VideoDevelopPresetSchema.optional(),
    presetStrength: positiveAdjustmentField.optional().describe('Strength of the preset, 0 to 100'),
    brightness: signedAdjustmentField.optional(),
    contrast: signedAdjustmentField.optional(),
    whitePoint: signedAdjustmentField.optional(),
    highlights: signedAdjustmentField.optional(),
    shadows: signedAdjustmentField.optional(),
    blackPoint: signedAdjustmentField.optional(),
    saturation: signedAdjustmentField.optional(),
    warmth: signedAdjustmentField.optional(),
    tint: signedAdjustmentField.optional(),
    skinTone: signedAdjustmentField.optional(),
    blueTone: signedAdjustmentField.optional(),
    vignette: signedAdjustmentField.optional(),
    hdr: signedAdjustmentField.optional(),
  })
  .meta({ id: 'AdjustParameters' });

const LookParametersSchema = z
  .object({
    name: z.string().min(1).max(64).describe('Filter or effect name'),
    intensity: positiveAdjustmentField.default(100).describe('Filter or effect intensity'),
  })
  .meta({ id: 'LookParameters' });

const StabilizeParametersSchema = z
  .object({
    enabled: z.boolean().default(true),
    cropEdges: z
      .boolean()
      .optional()
      .describe(
        'Crop the corrected edges 4% and scale back (the Frameleaf quick editor). Absent or false keeps the earlier uncropped render',
      ),
  })
  .meta({ id: 'StabilizeParameters' });

const ToggleParametersSchema = z
  .object({
    enabled: z.boolean().default(true),
  })
  .meta({ id: 'ToggleParameters' });

const TextOverlayParametersSchema = z
  .object({
    text: z.string().min(1).max(200),
    position: TextOverlayPositionSchema.optional(),
    shadow: z.boolean().optional().describe('Draw a soft drop shadow behind the text'),
    x: doubleField().min(0).max(1).describe('Horizontal position as a percentage of video width'),
    y: doubleField().min(0).max(1).describe('Vertical position as a percentage of video height'),
    startMs: z.int().min(0).optional().describe('Overlay start time in milliseconds'),
    endMs: z.int().min(1).optional().describe('Overlay end time in milliseconds'),
    size: doubleField().min(0.01).max(0.2).default(0.06).describe('Font size as a percentage of video height'),
    color: z.string().regex(HEX_COLOR_REGEX).default('#ffffff').describe('Text color in hex format'),
  })
  .refine(({ startMs, endMs }) => endMs === undefined || startMs === undefined || endMs > startMs, {
    error: 'Text overlay end time must be after the start time',
  })
  .meta({ id: 'TextOverlayParameters' });

const AudioParametersSchema = z
  .object({
    muted: z.boolean().optional(),
    volume: doubleField().min(0).max(2).optional().describe('Audio volume multiplier'),
    limit: z
      .boolean()
      .optional()
      .describe(
        'Limit a gain above 1 so it cannot clip (the Frameleaf quick editor). Absent or false keeps the earlier unlimited gain',
      ),
  })
  .meta({ id: 'AudioParameters' });

const SpeedParametersSchema = z
  .object({
    rate: doubleField().min(0.25).max(4).describe('Playback speed multiplier'),
    startMs: z.int().min(0).optional().describe('Speed segment start time in milliseconds'),
    endMs: z.int().min(1).optional().describe('Speed segment end time in milliseconds'),
  })
  .refine(({ startMs, endMs }) => (startMs === undefined) === (endMs === undefined), {
    error: 'Speed segment start and end times must be provided together',
  })
  .refine(({ startMs, endMs }) => endMs === undefined || startMs === undefined || endMs > startMs, {
    error: 'Speed segment end time must be after the start time',
  })
  .meta({ id: 'SpeedParameters' });

// ============================================================================
// Discriminated Action Union & Recipe Schemas
// ============================================================================

const DiscriminatedEditActionSchema = z.discriminatedUnion('action', [
  z.object({ action: AssetEditActionSchema.extract(['Crop']), parameters: CropParametersSchema }),
  z.object({ action: AssetEditActionSchema.extract(['Rotate']), parameters: RotateParametersSchema }),
  z.object({ action: AssetEditActionSchema.extract(['Mirror']), parameters: MirrorParametersSchema }),
  z.object({ action: AssetEditActionSchema.extract(['Trim']), parameters: TrimParametersSchema }),
  z.object({ action: AssetEditActionSchema.extract(['Straighten']), parameters: StraightenParametersSchema }),
  z.object({ action: AssetEditActionSchema.extract(['Adjust']), parameters: AdjustParametersSchema }),
  z.object({ action: AssetEditActionSchema.extract(['Filter']), parameters: LookParametersSchema }),
  z.object({ action: AssetEditActionSchema.extract(['Effect']), parameters: LookParametersSchema }),
  z.object({ action: AssetEditActionSchema.extract(['AutoEnhance']), parameters: ToggleParametersSchema }),
  z.object({ action: AssetEditActionSchema.extract(['Stabilize']), parameters: StabilizeParametersSchema }),
  z.object({ action: AssetEditActionSchema.extract(['TextOverlay']), parameters: TextOverlayParametersSchema }),
  z.object({ action: AssetEditActionSchema.extract(['Audio']), parameters: AudioParametersSchema }),
  z.object({ action: AssetEditActionSchema.extract(['Speed']), parameters: SpeedParametersSchema }),
]);

const AssetEditParametersSchema = z
  .union([
    CropParametersSchema,
    RotateParametersSchema,
    MirrorParametersSchema,
    TrimParametersSchema,
    StraightenParametersSchema,
    AdjustParametersSchema,
    LookParametersSchema,
    ToggleParametersSchema,
    StabilizeParametersSchema,
    TextOverlayParametersSchema,
    AudioParametersSchema,
    SpeedParametersSchema,
  ])
  .describe('List of edit actions to apply');

/** Dispatches parameter validation by `action` while preserving the OpenAPI `anyOf` parameter contract. */
const AssetEditActionItemSchema = z
  .object({
    action: AssetEditActionSchema,
    parameters: z.record(z.string(), z.unknown()).meta({
      type: undefined,
      additionalProperties: undefined,
      propertyNames: undefined,
      description: AssetEditParametersSchema.description,
      anyOf: AssetEditParametersSchema.options.map((schema) => ({
        $ref: `#/components/schemas/${schema.meta()!.id}`,
      })),
    }),
  })
  .pipe(DiscriminatedEditActionSchema)
  .meta({ id: 'AssetEditActionItemDto' });

export type AssetEditActionItem = z.infer<typeof DiscriminatedEditActionSchema>;
export type AssetEditParameters = AssetEditActionItem['parameters'];
export type CropParameters = z.infer<typeof CropParametersSchema>;

const hasUniqueEditActions = (edits: AssetEditActionItem[]): boolean => {
  const seen = new Set<string>();
  for (const edit of edits) {
    const key = MULTI_INSTANCE_ACTIONS.has(edit.action)
      ? `${edit.action}-${JSON.stringify(edit.parameters)}`
      : edit.action;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
  }
  return true;
};

const AssetEditsCreateSchema = z
  .object({
    edits: z
      .array(AssetEditActionItemSchema)
      .min(1)
      .describe('List of edit actions to apply')
      .refine(hasUniqueEditActions, { error: 'Duplicate edit actions are not allowed' }),
  })
  .meta({ id: 'AssetEditsCreateDto' });

const AssetEditActionItemResponseSchema = z
  .object({
    action: AssetEditActionSchema,
    parameters: AssetEditParametersSchema,
    id: z.uuidv4().describe('Asset edit ID'),
  })
  .meta({ id: 'AssetEditActionItemResponseDto' });

const AssetEditsOriginalVideoSchema = z
  .object({
    width: z.number().int().positive().describe('Displayed width of the original, after its rotation'),
    height: z.number().int().positive().describe('Displayed height of the original, after its rotation'),
    durationMs: z.number().int().positive().describe('Duration of the original in milliseconds'),
    colorPolicy: z
      .enum(['preserve', 'tone-map', 'unsupported'])
      .meta({ id: 'AssetEditsColorPolicy' })
      .optional()
      .describe(
        "What an edited version does with the original's colour. 'tone-map': an HDR original is rendered to SDR and kept as the reference; 'unsupported': this server cannot render an edited version (Dolby Vision profile 5), so saving is refused and the original stays unchanged",
      ),
    colorReason: z.string().optional().describe('Why, in plain words, for the person editing'),
    decodeRefusal: DecodeRefusalSchema.optional().describe(
      "Set when this server cannot decode the original at all (a Dolby Vision profile outside the qualified matrix, more than 12 bits per component, an undescribable pixel format). colorPolicy is then 'unsupported' and colorReason says why; saving an edited version is refused before any editing",
    ),
  })
  .meta({ id: 'AssetEditsOriginalVideoDto' });

const AssetEditsResponseSchema = z
  .object({
    assetId: z.uuidv4().describe('Asset ID these edits belong to'),
    originalVideo: AssetEditsOriginalVideoSchema.optional().describe(
      'Original video display raster and timeline, independent of the current edited version',
    ),
    edits: z.array(AssetEditActionItemResponseSchema).describe('List of edit actions applied to the asset'),
  })
  .meta({ id: 'AssetEditsResponseDto' });

const AssetEditKeyframesResponseSchema = z
  .object({
    keyframesMs: z
      .array(z.number().int().min(0))
      .describe(
        "Times of the original's video keyframes in milliseconds from its start, ascending. A fast trim starts at the last one at or before its in point.",
      ),
  })
  .meta({ id: 'AssetEditKeyframesResponseDto' });

// ============================================================================
// Video Edit Version & Export Schemas
// ============================================================================

const VideoEditVersionParamsSchema = z.object({
  id: z.uuid(),
  versionId: z.uuid(),
});

const VideoEditExportProfileSchema = z
  .enum(['master'])
  .describe('Export profile. Only the edited master is exported; the playback proxy is never offered for download.')
  .meta({ id: 'VideoEditExportProfile' });

const VideoEditVersionPurposeSchema = z
  .enum(['save', 'export', 'revert'])
  .describe('Why the version was created')
  .meta({ id: 'VideoEditVersionPurpose' });

const VideoEditVersionStatusSchema = z
  .enum(['pending', 'ready', 'failed'])
  .describe('Render status of the version')
  .meta({ id: 'VideoEditVersionStatus' });

const VideoEditExportSchema = z
  .object({
    profile: VideoEditExportProfileSchema,
  })
  .meta({ id: 'VideoEditExportDto' });

const VideoEditVersionResponseSchema = z
  .object({
    id: z.uuid().describe('Video edit version ID'),
    assetId: z.uuid().describe('Asset ID'),
    purpose: VideoEditVersionPurposeSchema,
    status: VideoEditVersionStatusSchema,
    createdAt: z.iso.datetime().describe('When the version was saved'),
    isCurrent: z.boolean().describe('Whether this version is the one currently published for playback'),
    isRequested: z.boolean().describe('Whether this version is the latest requested save or revert'),
    edits: z.array(AssetEditActionItemSchema).describe('The recipe rendered from the original'),
  })
  .meta({ id: 'VideoEditVersionResponseDto' });

// ============================================================================
// DTO Classes
// ============================================================================

export class AssetEditActionItemResponseDto extends createZodDto(AssetEditActionItemResponseSchema) {}
export class AssetEditsCreateDto extends createZodDto(AssetEditsCreateSchema) {}
export class AssetEditsResponseDto extends createZodDto(AssetEditsResponseSchema) {}
export class AssetEditKeyframesResponseDto extends createZodDto(AssetEditKeyframesResponseSchema) {}
export class VideoEditVersionParamsDto extends createZodDto(VideoEditVersionParamsSchema) {}
export class VideoEditExportDto extends createZodDto(VideoEditExportSchema) {}
export class VideoEditVersionResponseDto extends createZodDto(VideoEditVersionResponseSchema) {}
