import { CronExpression } from '@nestjs/schedule';
import { validateCronExpression } from 'cron';
import { cloneDeep, defaultsDeep } from 'lodash-es';
import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import type { DeepPartial } from 'src/types.js';
import { CloudBackupKeyModeSchema, CloudBackupTargetSettingSchema } from 'src/dtos/cloud-backup.dto.js';
import { VideoTrimMode, VideoTrimModeSchema } from 'src/dtos/editing.dto.js';
import {
  RemoteAccessModeSchema,
  RemoteAccessPublicUrlSchema,
  RemoteHostnameStatusSchema,
} from 'src/dtos/frameleaf-remote-access.dto.js';
import { PlaybackSelfTestCaseIdSchema } from 'src/dtos/playback-self-test.dto.js';
import {
  AudioCodec,
  AudioCodecSchema,
  CQMode,
  CQModeSchema,
  ClassificationRuleAction,
  ClassificationRuleActionSchema,
  Colorspace,
  ColorspaceSchema,
  ConfigVisibility,
  HlsVideoResolution,
  HlsVideoResolutionSchema,
  ImageFormat,
  ImageFormatSchema,
  LogLevel,
  LogLevelSchema,
  MachineLearningHardwareAcceleration,
  MachineLearningHardwareAccelerationSchema,
  MailTransportType,
  MailTransportTypeSchema,
  OAuthTokenEndpointAuthMethod,
  OAuthTokenEndpointAuthMethodSchema,
  OvernightStepTiming,
  OvernightStepTimingSchema,
  ReleaseChannel,
  ReleaseChannelSchema,
  ToneMapping,
  ToneMappingSchema,
  TranscodeHardwareAcceleration,
  TranscodeHardwareAccelerationSchema,
  TranscodePolicy,
  TranscodePolicySchema,
  VersionCheckFrequency,
  VersionCheckFrequencySchema,
  VideoCodec,
  VideoCodecSchema,
  VideoContainer,
  VideoContainerSchema,
} from 'src/enum.js';
import { isServerTimeZone } from 'src/utils/server-time-zone.js';
import { DEFAULT_SIGN_IN_REQUIREMENT, SIGN_IN_REQUIREMENTS, type SignInRequirement } from 'src/utils/sign-in-policy.js';

// ============================================================================
// Core Validators & Reusable Schema Builders
// ============================================================================

const { Admin, User, Public } = ConfigVisibility;

const strictStringBool = z.stringbool({ truthy: ['true'], falsy: ['false'], case: 'sensitive' });

const configBool = z
  .preprocess((value) => strictStringBool.safeParse(value).data ?? value, z.boolean())
  .nonoptional()
  .meta({ type: 'boolean' });

const cronExpressionSchema = z
  .string()
  .superRefine((value, ctx) => {
    const validation = validateCronExpression(value);
    if (!validation.valid) {
      ctx.addIssue({
        code: 'custom',
        message: `Invalid cron expression. ${validation.error?.message ?? ''}`,
        input: value,
      });
    }
  })
  .describe('Cron expression');

const emptyOrUrl = (error: string) =>
  z.string().refine((url) => url.length === 0 || z.url().safeParse(url).success, { error });

const emptyOrHttpUrl = (error: string) =>
  z.string().refine(
    (url) => {
      if (url.length === 0) {
        return true;
      }
      if (!z.url().safeParse(url).success) {
        return false;
      }
      try {
        const parsed = new URL(url);
        return parsed.protocol === 'https:' || parsed.protocol === 'http:';
      } catch {
        return false;
      }
    },
    { error },
  );

const doubleInRange = (min: number, max: number) => z.number().min(min).max(max).meta({ format: 'double' });

const hhmmTimeSchema = () =>
  z.iso.time({
    precision: -1,
    error: (iss) => `Invalid input: expected string in HH:MM format, received ${typeof iss.input}`,
  });

const writeOnlyConfiguredFlag = (subject: string) =>
  z
    .boolean()
    .optional()
    .describe(`Read-only indicator that ${subject} is stored. Set by the server; ignored on write.`);

const createSmartAlbumPreset = (name: string, tagTriggers: string[], clipQueries: string[], threshold = 0.28) => ({
  enabled: true,
  name,
  tagTriggers,
  clipQueries,
  threshold,
});

// ============================================================================
// Shared Config Constants & Enums
// ============================================================================

/**
 * FL-1886: inline data-URL logo shown in place of Frameleaf's default branding.
 * Kept small because it is included in the public server configuration response.
 */
export const SERVER_LOGO_MAX_LENGTH = 200_000;
const SERVER_LOGO_PATTERN = /^data:image\/(png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/]+=*$/;
export const isServerLogo = (value: string) => value === '' || SERVER_LOGO_PATTERN.test(value);

/** FL-426: rendering mode for `server.loginPageMessage`. */
export enum LoginPageMessageFormat {
  /** Shown exactly as typed. */
  Plain = 'plain',
  /** Sanitized HTML (links, bold, lists; no scripts, event handlers, or remote embeds). */
  Html = 'html',
}

export const LoginPageMessageFormatSchema = z
  .enum(LoginPageMessageFormat)
  .describe('How the welcome message is shown: as typed (plain) or as cleaned web formatting (html)')
  .meta({ id: 'LoginPageMessageFormat' });

/** FL-865: who non-admin members can browse in sharing pickers. */
export enum UserVisibility {
  /** Everyone on this server is listed. */
  Everyone = 'everyone',
  /** Only people already shared with (partners, album/space co-members, household). */
  SharedWith = 'sharedWith',
  /** Nobody is listed; users are found by exact email address only. */
  Nobody = 'nobody',
}

/** Resolves effective share-list visibility, falling back to legacy `publicUsers` when unset. */
export const effectiveUserVisibility = (server: { publicUsers: boolean; userVisibility?: UserVisibility }) =>
  server.userVisibility ?? (server.publicUsers ? UserVisibility.Everyone : UserVisibility.Nobody);

export const UserVisibilitySchema = z
  .enum(UserVisibility)
  .describe(
    'Who members can pick from when they share: everyone, only people they already share with (sharedWith), or nobody. Anyone else is found by typing their exact email address. Administrators always see everyone',
  )
  .meta({ id: 'UserVisibility' });

/** FL-422: default restoration style for newly initiated restorations. */
export enum RestorationStyle {
  Faithful = 'faithful',
  Creative = 'creative',
}

const RestorationStyleSchema = z
  .enum(RestorationStyle)
  .describe(
    'The restoration style a new restoration starts on. Faithful removes noise without inventing detail; creative rebuilds detail',
  )
  .meta({ id: 'RestorationStyle', visibility: User });

/** FL-926: UnifiedPush availability policy. */
export const UNIFIED_PUSH_AVAILABILITY = ['all', 'licensed'] as const;
export type UnifiedPushAvailability = (typeof UNIFIED_PUSH_AVAILABILITY)[number];
export const UNIFIED_PUSH_DEFAULTS = Object.freeze({
  allowLocalTargets: false,
  availability: 'all' as UnifiedPushAvailability,
});

// ============================================================================
// Hoisted Section Defaults
// ============================================================================

const DEFAULT_LOOK_FOR_CATEGORIES = [
  'brands',
  'signage',
  'screens',
  'documents',
  'uniforms',
  'tools',
  'vehicles',
  'animals',
  'food',
  'landmarks',
];

const DEFAULT_NSFW_INDICATORS = [
  'adult-nudity',
  'bare-buttocks',
  'bondage',
  'explicit',
  'exposed-genitals',
  'naked',
  'nsfw',
  'nudity',
  'restraint',
  'sex-toy',
  'sexual-activity',
];

const DEFAULT_MEDICAL_INDICATORS = [
  'bandage',
  'cast',
  'crutches',
  'exam-table',
  'hospital',
  'iv-line',
  'lab-result',
  'medical',
  'medical-monitor',
  'medical-paperwork',
  'mobility-aid',
  'pill-organizer',
  'prescription',
  'syringe',
  'ultrasound',
  'wheelchair',
  'wound',
  'x-ray',
];

const DEFAULT_FORBIDDEN_INFERENCES = ['diagnoses', 'medication names', 'procedures', 'pregnancy', 'disability'];

const imageDescriptionDefaults = {
  enabled: true,
  acceleration: MachineLearningHardwareAcceleration.Auto,
  // FL-2374: a worker that cannot run it steps down to Qwen2.5-VL-3B, then to the fallback model
  // (DESCRIPTION_STEP_DOWN_MODELS in the machine learning repository).
  modelName: 'Qwen/Qwen3.5-4B',
  fallbackModelName: 'microsoft/Florence-2-base-ft',
  device: 'AUTO',
  videoMomentCaptions: false,
  prompt: {
    style: 'balanced' as const,
    sentenceCountTarget: 3,
    lookFor: [...DEFAULT_LOOK_FOR_CATEGORIES],
    customVocabulary: [],
    customInstructions: '',
    nsfwIndicators: [...DEFAULT_NSFW_INDICATORS],
    medicalIndicators: [...DEFAULT_MEDICAL_INDICATORS],
    forbiddenInferences: [...DEFAULT_FORBIDDEN_INFERENCES],
    identityInjection: { enabled: true, maxNames: 5, minFaceConfidence: 0.7 },
    advanced: { enabled: false, rawPromptTemplate: '', placeholderValidation: 'strict' as const },
  },
  pendingRequeueAt: null,
  lastConfigChangeAt: null,
};

const nsfwDetectionDefaults = {
  enabled: false,
  modelName: 'onnx-community/nsfw_image_detection-ONNX',
  threshold: 0.85,
  device: 'AUTO',
  hideFromLibrary: false,
};

const CLOUD_ROUTED_WORKLOADS = ['descriptions', 'upscale', 'restoration', 'studio', 'interpolation'] as const;

const frameleafCloudDefaults = {
  signIn: {
    buttonText: 'Sign in with Frameleaf',
    showOnLocalLogin: false,
    invitedStorageQuota: null as number | null,
  },
  remoteAccess: {
    enabled: false,
    mode: 'relay' as 'relay' | 'relay-and-direct',
    directPort: 2443,
    portMapping: true,
    allowOriginalsOverRelay: false,
    allowPasswordOverRelay: false,
    publicUrl: 'frameleaf' as 'frameleaf' | 'custom',
    customHostname: {
      host: '',
      status: 'pending' as 'pending' | 'verified',
      checkedAt: null as string | null,
    },
  },
  // FL-2371 (owner decision 2026-12-23): the secure address on the home network is free and on by default
  localHttps: {
    enabled: true,
  },
  cloudMl: {
    enabled: false,
    routing: {
      descriptions: 'local' as 'local' | 'both' | 'cloud',
      upscale: 'local' as 'local' | 'both' | 'cloud',
      restoration: 'local' as 'local' | 'both' | 'cloud',
      studio: 'local' as 'local' | 'both' | 'cloud',
      interpolation: 'local' as 'local' | 'both' | 'cloud',
    },
    startWith: 'local' as 'local' | 'cloud',
    autoDescribe: { enabled: false, dailyBudgetUsd: 2 },
    faces: { enabled: false as const },
    spenders: [] as Array<{ userId: string; monthlyCapUsd: number | null }>,
  },
  cloudBackup: {
    enabled: false,
    target: 'off' as 'off' | 'managed' | 'byo-s3',
    s3: { endpoint: '', region: '', bucket: '', accessKeyId: '', secretAccessKey: '' },
    keyMode: 'server' as 'server' | 'own-stored' | 'own-memory',
    include: { thumbs: false, encodedVideo: false },
    compactPhotos: false,
    schedule: { cronExpression: '0 3 * * *' },
    retention: { keepDaily: 7, keepWeekly: 4, keepMonthly: 12 },
    verifyWeekly: true,
    escrow: false,
    uploadLimit: { enabled: false, mbps: 20 },
    uploadHours: { enabled: false, start: '01:00', stop: '07:00' },
  },
};

const libraryCareDefaults = {
  healthScan: true,
  healthScanCronExpression: CronExpression.EVERY_DAY_AT_2AM as string,
  checksumScan: true,
  integrityAudit: true,
  livePhotoRepair: true,
  rawRecovery: true,
  duplicateReview: true,
  incrementalEnrichment: true,
  manualMetadata: true,
  autoRepair: true,
  askPhones: true,
  putBackFoundFiles: true,
  clearGonePreviews: true,
};

const editingDefaults = {
  trimMode: VideoTrimMode.Precise,
  restoration: {
    style: RestorationStyle.Faithful,
    upscaleModel: null as string | null,
    restorationModel: null as string | null,
    interpolationModel: null as string | null,
    smoothMotionEnabled: true,
  },
};

const petRecognitionDefaults = { enabled: false };
const speechDefaults = { modelName: 'parakeet-auto' };
export const STUDIO_TRANSLATE_MODELS = ['m2m100-418m', 'translategemma-4b'] as const;
export type StudioTranslateModel = (typeof STUDIO_TRANSLATE_MODELS)[number];
const studioAudioDefaults = {
  translateCaptions: false,
  translateModel: 'm2m100-418m' as StudioTranslateModel,
  voiceCleanup: false,
  movieMusic: false,
};
const helpDefaults = { askEnabled: true };
const icloudDefaults = { enabled: true };
const sharedLinksDefaults = { defaultExpiryDays: null };

const smartAlbumRulesDefaults = {
  visualCategories: true,
  defaultAction: ClassificationRuleAction.Review,
};

const smartAlbumsDefaults = {
  enabled: false,
  rules: smartAlbumRulesDefaults,
  builtIn: {
    travel: createSmartAlbumPreset(
      'Travel',
      ['airport', 'beach', 'mountain', 'landmark', 'hotel', 'passport', 'suitcase', 'tourist'],
      ['vacation travel landscape', 'tourist destination'],
    ),
    documents: createSmartAlbumPreset(
      'Documents & Receipts',
      ['receipt', 'document', 'invoice', 'paperwork', 'scan', 'id-card'],
      ['paper document', 'receipt or invoice'],
    ),
    screenshots: createSmartAlbumPreset(
      'Screenshots',
      ['screenshot', 'ui', 'screen-capture', 'user-interface'],
      ['phone or computer screenshot'],
    ),
    food: createSmartAlbumPreset(
      'Food',
      ['food', 'meal', 'dish', 'restaurant', 'plate', 'cooking'],
      ['plated food meal', 'restaurant dish'],
    ),
    pets: createSmartAlbumPreset('Pets', ['pet', 'dog', 'cat', 'puppy', 'kitten'], ['domestic pet animal']),
    nature: createSmartAlbumPreset(
      'Nature',
      ['nature', 'forest', 'mountain', 'ocean', 'sunset', 'wildlife', 'flower'],
      ['natural landscape', 'wildlife'],
    ),
  },
};

// ============================================================================
// Section Schemas: Jobs, Integrity & Machine Learning
// ============================================================================

const AdminConfigIntegrityJobSchema = z
  .object({
    enabled: z.boolean().describe('Enabled'),
    cronExpression: cronExpressionSchema.describe('Cron expression for when the integrity check should run'),
  })
  .describe('Integrity job config')
  .meta({ id: 'AdminConfigIntegrityJobDto' });

const AdminConfigJobSettingsSchema = z
  .object({ concurrency: z.int().min(1).describe('Concurrency') })
  .meta({ id: 'AdminConfigJobSettingsDto' });

// Distinct schema ID required so defaulted entries do not collide with visibility clones in OpenAPI.
const ForkJobSettingsSchema = z
  .object({ concurrency: z.int().min(1).describe('Concurrency') })
  .meta({ id: 'AdminConfigForkJobSettingsDto' });

const AdminConfigMachineLearningTaskSchema = z.object({
  enabled: z.boolean().describe('Whether the task is enabled').meta({ visibility: User }),
});

const AdminConfigMachineLearningModelSchema = AdminConfigMachineLearningTaskSchema.extend({
  modelName: z.string().describe('Name of the model to use'),
});

const EyeScoresConfigSchema = z
  .object({
    enabled: z.boolean().default(true).describe('Whether eyes open and eye sharpness are measured for each face'),
    closedBelow: doubleInRange(0, 1)
      .default(0.35)
      .describe('Eyes-open score below which a face counts as having closed eyes'),
    softBelow: doubleInRange(0, 1).default(0.3).describe('Eye sharpness below which a face counts as having soft eyes'),
  })
  .meta({ id: 'AdminConfigEyeScoresDto' });

const AdminConfigZeroShotTaggingSchema = z
  .object({
    enabled: z.boolean().describe('Whether zero-shot auto-tagging is enabled'),
    minSimilarity: doubleInRange(0, 1).describe('Cosine similarity above which a label is applied as a tag'),
    maxTags: z.int().min(1).max(20).describe('Maximum number of zero-shot tags applied per asset'),
  })
  .meta({ id: 'AdminConfigZeroShotTaggingDto' });

const AdminConfigWildlifeSchema = z
  .object({
    enabled: z.boolean().describe('Name birds and wildlife in photos so they can be searched'),
    scope: z
      .enum(['all', 'birds'])
      .describe('all: birds and wildlife. birds: birds only')
      .meta({ id: 'WildlifeScope' }),
  })
  .meta({ id: 'AdminConfigWildlifeDto' });

const AdminConfigMultilingualTextSchema = z
  .object({
    enabled: z.boolean().describe('Search descriptions, read text, and spoken words in any language'),
    modelName: z
      .string()
      .min(1)
      .default('embeddinggemma-300m')
      .describe('Multilingual text-embedding model served from the Frameleaf model mirror'),
  })
  .meta({ id: 'AdminConfigMultilingualTextDto' });

export const CLIPConfigSchema = AdminConfigMachineLearningModelSchema.extend({
  zeroShotTagging: AdminConfigZeroShotTaggingSchema,
  wildlife: AdminConfigWildlifeSchema.default({ enabled: false, scope: 'all' }),
  multilingualText: AdminConfigMultilingualTextSchema.default({ enabled: false, modelName: 'embeddinggemma-300m' }),
}).meta({ id: 'AdminConfigClipDto' });

export const DuplicateDetectionConfigSchema = AdminConfigMachineLearningTaskSchema.extend({
  maxDistance: doubleInRange(0.001, 0.1).describe('Maximum distance threshold for duplicate detection'),
  preferOriginalFormat: z
    .boolean()
    .describe(
      'Deprecated compatibility setting. RAW, then HEIC/HEIF/HIF, are always preferred over other formats regardless of size',
    )
    .meta({ deprecated: true }),
  enhancedVideo: z
    .object({
      enabled: z.boolean().describe('Whether enhanced video duplicate detection is enabled'),
      minMatchFraction: doubleInRange(0.5, 1)
        .default(0.7)
        .describe('Share of the frames two videos have in common that must match to call them duplicates'),
      maxHashDistance: z
        .int()
        .min(0)
        .max(16)
        .default(8)
        .describe('Most bits two frame hashes (64 bits) may differ by and still count as the same picture'),
      frameCount: z
        .int()
        .min(2)
        .max(8)
        .describe('Deprecated: videos are compared by their whole timeline')
        .meta({ deprecated: true }),
      minMatchingFrames: z
        .int()
        .min(1)
        .max(8)
        .describe('Deprecated: videos are compared by their whole timeline')
        .meta({ deprecated: true }),
      maxDistance: z
        .number()
        .meta({ format: 'double', deprecated: true })
        .min(0.001)
        .max(0.1)
        .describe('Deprecated: videos are compared by their whole timeline'),
    })
    .meta({ id: 'AdminConfigEnhancedVideoDuplicateDetectionDto' })
    .refine(({ frameCount, minMatchingFrames }) => minMatchingFrames <= frameCount, {
      message: 'Minimum matching frames cannot exceed frame count',
      path: ['minMatchingFrames'],
    }),
}).meta({ id: 'AdminConfigDuplicateDetectionDto' });

const IdentityInjectionSchema = z
  .object({
    enabled: z.boolean().default(true).describe('Inject named-face data into description prompts'),
    maxNames: z.int().min(1).max(20).default(5).describe('Maximum named persons to inject into a single prompt'),
    minFaceConfidence: doubleInRange(0, 1)
      .default(0.7)
      .describe('Minimum face-recognition confidence required to inject a name'),
  })
  .meta({ id: 'AdminConfigIdentityInjectionDto' });

const AdvancedPromptSchema = z
  .object({
    enabled: z.boolean().default(false).describe('Use a raw prompt template instead of the structured fields'),
    rawPromptTemplate: z
      .string()
      .default('')
      .describe('Raw prompt template with {names}, {schema}, {vocabulary}, {style_hint} placeholders'),
    placeholderValidation: z
      .enum(['strict', 'warn'])
      .default('strict')
      .describe('Whether missing {schema} placeholder fails save (strict) or warns (warn)'),
  })
  .meta({ id: 'AdminConfigAdvancedPromptDto' });

export const ImageDescriptionPromptSchema = z
  .object({
    style: z.enum(['terse', 'balanced', 'rich']).default('balanced').describe('Description verbosity preset'),
    sentenceCountTarget: z.int().min(1).max(6).default(3).describe('Target number of sentences in the description'),
    lookFor: z
      .array(z.string())
      .default([...DEFAULT_LOOK_FOR_CATEGORIES])
      .describe('Additional categories the model should note when visibly supported (brands, sports equipment, etc.)'),
    customVocabulary: z.array(z.string()).default([]).describe('Tag values the model should prefer when applicable'),
    customInstructions: z
      .string()
      .max(2000)
      .default('')
      .describe(
        'Free-form additional natural-language instructions appended to the description prompt. Example: "If you see a car, identify the make and model. If people are playing a sport, name the sport."',
      ),
    nsfwIndicators: z
      .array(z.string())
      .default([...DEFAULT_NSFW_INDICATORS])
      .describe('Allow-list of explicit NSFW indicator terms permitted in the description'),
    medicalIndicators: z
      .array(z.string())
      .default([...DEFAULT_MEDICAL_INDICATORS])
      .describe('Allow-list of medical indicator terms permitted in the description'),
    forbiddenInferences: z
      .array(z.string())
      .default([...DEFAULT_FORBIDDEN_INFERENCES])
      .describe('Categories the model must not infer (diagnoses, medications, etc.)'),
    identityInjection: IdentityInjectionSchema.default(() => IdentityInjectionSchema.parse({})).describe(
      'Named-face injection configuration',
    ),
    advanced: AdvancedPromptSchema.default(() => AdvancedPromptSchema.parse({})).describe(
      'Advanced raw-prompt-editor configuration',
    ),
  })
  .meta({ id: 'AdminConfigImageDescriptionPromptDto' });

export const ImageDescriptionConfigSchema = AdminConfigMachineLearningModelSchema.extend({
  acceleration: MachineLearningHardwareAccelerationSchema.default(MachineLearningHardwareAcceleration.Auto).describe(
    'Hardware acceleration backend to use',
  ),
  fallbackModelName: z.string().describe('Name of the fallback model to use'),
  device: z.string().describe('Hardware device to use'),
  prompt: ImageDescriptionPromptSchema.default(() => ImageDescriptionPromptSchema.parse({})),
  videoMomentCaptions: z
    .boolean()
    .default(false)
    .describe(
      'Describe video moments: after a video is described, caption each of its reusable frames (one more model request per frame). Off by default; plans choose captions separately.',
    ),
  pendingRequeueAt: z
    .string()
    .nullable()
    .default(null)
    .describe(
      'ISO timestamp set when an admin defers a re-queue from the cost modal. Cleared when the re-queue actually dispatches. Drives the persistent "re-queue pending" banner.',
    ),
  lastConfigChangeAt: z
    .string()
    .nullable()
    .default(null)
    .describe(
      'ISO timestamp of the last meaningful imageDescription config change. Set server-side; ignored on inbound writes (server is the source of truth).',
    ),
}).meta({ id: 'AdminConfigImageDescriptionDto' });

export const NsfwDetectionConfigSchema = AdminConfigMachineLearningModelSchema.extend({
  threshold: doubleInRange(0.01, 1).describe('Minimum score required to mark an image as NSFW'),
  device: z.string().describe('Hardware device to use'),
  hideFromLibrary: z
    .boolean()
    .describe('Hide NSFW assets from library views unless the session has PIN-elevated access'),
}).meta({ id: 'AdminConfigNsfwDetectionDto' });

// ============================================================================
// Section Schemas: Frameleaf Cloud, Smart Albums, Library Care & Media
// ============================================================================

const CloudRouteModeSchema = z
  .enum(['local', 'both', 'cloud'])
  .describe(
    'local: this server or a home-network worker only; both: each job lets the person pick; cloud: Frameleaf Cloud only',
  )
  .meta({ id: 'CloudRouteMode' });

const routedRecord = <T extends z.ZodType>(schema: T) =>
  z.object(
    Object.fromEntries(CLOUD_ROUTED_WORKLOADS.map((workload) => [workload, schema])) as Record<
      (typeof CLOUD_ROUTED_WORKLOADS)[number],
      T
    >,
  );

const CUSTOM_HOSTNAME_PATTERN = /^$|^(?:[\da-z](?:[\da-z-]{0,61}[\da-z])?\.){2,}[\da-z](?:[\da-z-]{0,61}[\da-z])?$/;

const AdminConfigFrameleafCloudSchema = z
  .object({
    signIn: z
      .object({
        buttonText: z.string().max(100).describe('Sign in with Frameleaf button text').meta({ visibility: Public }),
        showOnLocalLogin: configBool
          .describe('Show Sign in with Frameleaf on the local sign-in page too')
          .meta({ visibility: Public }),
        invitedStorageQuota: z
          .int()
          .min(0)
          .max(1_000_000)
          .nullable()
          .optional()
          .describe(
            'Storage quota in GB (1 GB = 1,000,000,000 bytes) for an account Sign in with Frameleaf creates for a person invited to this server; null or omitted is unlimited. Applied when the account is created; existing accounts keep their quota.',
          ),
      })
      .default(frameleafCloudDefaults.signIn)
      .meta({ id: 'AdminConfigFrameleafSignInDto' }),
    remoteAccess: z
      .object({
        enabled: configBool.describe(
          'Serve remote access through Frameleaf Cloud (needs a linked server with a remote access plan)',
        ),
        mode: RemoteAccessModeSchema,
        directPort: z.int().min(1024).max(65_535).describe('External port for direct connections'),
        portMapping: configBool.describe(
          'Ask the router to open the direct port automatically; off when it is forwarded by hand',
        ),
        allowOriginalsOverRelay: configBool.describe(
          'Allow original downloads, archives and database backups over the Frameleaf relay',
        ),
        allowPasswordOverRelay: configBool.describe(
          'Allow password sign-in, and sessions it creates, over remote access',
        ),
        publicUrl: RemoteAccessPublicUrlSchema,
        customHostname: z
          .object({
            host: z
              .string()
              .max(253)
              .regex(CUSTOM_HOSTNAME_PATTERN)
              .describe('A hostname on a domain the administrator owns; empty when none'),
            status: RemoteHostnameStatusSchema,
            checkedAt: z.string().nullable().describe('When its DNS records were last checked'),
          })
          .meta({ id: 'AdminConfigFrameleafCustomHostnameDto' }),
      })
      .default(frameleafCloudDefaults.remoteAccess)
      .meta({ id: 'AdminConfigFrameleafRemoteAccessDto' }),
    localHttps: z
      .object({
        enabled: configBool.describe(
          'Serve a secure (HTTPS) address on the home network with a certificate this server gets through Frameleaf Cloud; needs no Frameleaf account, licence or plan',
        ),
      })
      .default(frameleafCloudDefaults.localHttps)
      .meta({ id: 'AdminConfigFrameleafLocalHttpsDto' }),
    cloudMl: z
      .object({
        enabled: configBool.describe(
          'Use Frameleaf Cloud for chosen jobs (each job still needs consent and confirmation)',
        ),
        routing: routedRecord(CloudRouteModeSchema)
          .describe('Where each kind of work may run')
          .meta({ id: 'AdminConfigFrameleafCloudRoutingDto' }),
        startWith: z
          .enum(['local', 'cloud'])
          .describe('The destination a job preselects when its kind of work may run in both places'),
        autoDescribe: z
          .object({
            enabled: configBool.describe('Describe new photos automatically on Frameleaf Cloud'),
            dailyBudgetUsd: doubleInRange(0.5, 100).describe(
              'Daily budget for automatic descriptions, USD; counts toward the AI Wallet daily cap',
            ),
          })
          .meta({ id: 'AdminConfigFrameleafCloudAutoDescribeDto' }),
        faces: z
          .object({
            enabled: z
              .literal(false)
              .describe(
                'Unused; faces on Frameleaf Cloud are turned on with their own consent in the processing terms',
              ),
          })
          .meta({ id: 'AdminConfigFrameleafCloudFacesDto' }),
        spenders: z
          .array(
            z
              .object({
                userId: z.uuidv4().describe('A person allowed to confirm Frameleaf Cloud jobs'),
                monthlyCapUsd: doubleInRange(0, 100_000)
                  .nullable()
                  .describe('Their monthly limit, USD: settled charges plus the holds of running jobs; null for none'),
              })
              .meta({ id: 'AdminConfigFrameleafCloudSpenderDto' }),
          )
          .max(1000)
          .refine((spenders) => new Set(spenders.map((spender) => spender.userId)).size === spenders.length, {
            message: 'Each person can be allowed once',
          })
          .describe('People besides administrators who may spend the AI Wallet, each with an optional monthly limit'),
      })
      .meta({ id: 'AdminConfigFrameleafCloudMlDto' }),
    cloudBackup: z
      .object({
        enabled: configBool.describe(
          'Back up to the claimed bucket (set up from Settings › Frameleaf Cloud › Cloud backup)',
        ),
        target: CloudBackupTargetSettingSchema,
        s3: z
          .object({
            endpoint: emptyOrUrl('The storage address must be empty or a valid URL').describe(
              'Storage address of your own S3-compatible bucket (HTTPS)',
            ),
            region: z.string().max(64).describe('Region; empty reads it from the storage address or uses us-east-1'),
            bucket: z.string().max(63).describe('Bucket name'),
            accessKeyId: z.string().max(256).describe('Access key ID'),
            secretAccessKey: z.string().describe('Secret access key (write-only; empty preserves the existing secret)'),
            secretAccessKeyConfigured: writeOnlyConfiguredFlag('a secret access key'),
          })
          .meta({ id: 'AdminConfigFrameleafCloudBackupS3Dto' }),
        keyMode: CloudBackupKeyModeSchema,
        include: z
          .object({
            thumbs: configBool.describe('Also back up thumbnails and previews'),
            encodedVideo: configBool.describe('Also back up transcoded videos'),
          })
          .meta({ id: 'AdminConfigFrameleafCloudBackupIncludeDto' }),
        compactPhotos: configBool
          .default(frameleafCloudDefaults.cloudBackup.compactPhotos)
          .describe('Store JPEG originals more compactly as lossless JPEG XL (exact originals are restored)'),
        schedule: z
          .object({ cronExpression: cronExpressionSchema.describe('When scheduled backup runs start') })
          .meta({ id: 'AdminConfigFrameleafCloudBackupScheduleDto' }),
        retention: z
          .object({
            keepDaily: z.int().min(1).max(90).describe('Daily runs kept, in days'),
            keepWeekly: z.int().min(0).max(52).describe('Weekly runs kept, in weeks'),
            keepMonthly: z.int().min(0).max(120).describe('Monthly runs kept, in months'),
          })
          .meta({ id: 'AdminConfigFrameleafCloudBackupRetentionDto' }),
        verifyWeekly: configBool.describe(
          'Check a sample of the backed-up files every week, and every referenced file every month',
        ),
        escrow: configBool.describe(
          'Keep a passphrase-wrapped copy of the bucket key with Frameleaf Cloud (server key mode only)',
        ),
        uploadLimit: z
          .object({
            enabled: configBool.describe('Limit how fast backups upload'),
            mbps: z.int().min(1).max(10_000).describe('Upload speed limit, Mbit/s'),
          })
          .default(frameleafCloudDefaults.cloudBackup.uploadLimit)
          .meta({ id: 'AdminConfigFrameleafCloudBackupUploadLimitDto' }),
        uploadHours: z
          .object({
            enabled: configBool.describe('Upload only between the start and stop times (server time)'),
            start: hhmmTimeSchema().describe('Uploads may start (HH:MM)'),
            stop: hhmmTimeSchema().describe(
              'Uploads stop (HH:MM); a backup still uploading then pauses and carries on at the next start',
            ),
          })
          .default(frameleafCloudDefaults.cloudBackup.uploadHours)
          .meta({ id: 'AdminConfigFrameleafCloudBackupUploadHoursDto' }),
      })
      .default(frameleafCloudDefaults.cloudBackup)
      .meta({ id: 'AdminConfigFrameleafCloudBackupDto' }),
  })
  .meta({ id: 'AdminConfigFrameleafCloudDto' });

/**
 * Merges a stored Frameleaf Cloud configuration over defaults and validates it.
 * Unknown keys (such as retired slider fields) are stripped; invalid payloads fall back to defaults.
 */
export const readFrameleafCloudConfig = (
  value: unknown,
  warn: (message: string) => void = () => {},
): SystemConfig['frameleafCloud'] => {
  const merged = defaultsDeep({}, value ?? {}, frameleafCloudDefaults) as SystemConfig['frameleafCloud'];
  const parsed = AdminConfigFrameleafCloudSchema.safeParse(merged);
  if (parsed.success) {
    return parsed.data;
  }
  warn(`Frameleaf Cloud settings could not be read and were reset to the defaults: ${parsed.error.message}`);
  return cloneDeep(frameleafCloudDefaults);
};

// Bounded smart-album strings (CWE-117 log injection hardening).
// eslint-disable-next-line no-control-regex
const SMART_ALBUM_STRING_CONTROL_PATTERN = /[\u{0000}-\u{001F}\u{007F}]/u;
const smartAlbumString = z
  .string()
  .max(256, { error: 'String must be 256 characters or fewer' })
  .refine((value) => !SMART_ALBUM_STRING_CONTROL_PATTERN.test(value), {
    error: 'String cannot contain control characters or newlines',
  });

const SmartAlbumKindSchema = z
  .object({
    enabled: configBool.describe('Whether this smart album is active'),
    name: smartAlbumString.describe('User-visible album name'),
    tagTriggers: z.array(smartAlbumString).describe('Tags that mark an asset as belonging to this album'),
    clipQueries: z.array(smartAlbumString).describe('CLIP query phrases used when no tag trigger matches'),
    threshold: doubleInRange(0, 1).describe('CLIP similarity threshold'),
  })
  .meta({ id: 'AdminConfigSmartAlbumKindDto' });

const AdminConfigSmartAlbumRulesSchema = z
  .object({
    visualCategories: configBool.describe('Whether rules may match visual category phrases'),
    defaultAction: ClassificationRuleActionSchema.describe('The action a new rule starts with'),
  })
  .meta({ id: 'AdminConfigSmartAlbumRulesDto' });

const AdminConfigSmartAlbumsSchema = z
  .object({
    enabled: configBool.describe('Master smart-album enabled toggle'),
    rules: AdminConfigSmartAlbumRulesSchema.default(smartAlbumRulesDefaults),
    builtIn: z
      .object({
        travel: SmartAlbumKindSchema,
        documents: SmartAlbumKindSchema,
        screenshots: SmartAlbumKindSchema,
        food: SmartAlbumKindSchema,
        pets: SmartAlbumKindSchema,
        nature: SmartAlbumKindSchema,
      })
      .meta({ id: 'AdminConfigSmartAlbumBuiltInDto' }),
  })
  .meta({ id: 'AdminConfigSmartAlbumsDto' });

const AdminConfigLibraryCareSchema = z
  .object({
    healthScan: configBool.describe(
      'Schedule incremental health scans of every account; each resumes from its recorded checkpoints',
    ),
    healthScanCronExpression: cronExpressionSchema.describe('When the scheduled health scan starts'),
    checksumScan: configBool.describe('Health scans verify each original against its recorded checksum'),
    integrityAudit: configBool.describe(
      'Run the scheduled database and file reference audits (missing and untracked files)',
    ),
    livePhotoRepair: configBool.describe('Suggest Live Photo pairs to relink; ambiguous pairs stay in review'),
    rawRecovery: configBool.describe('Search for recoverable copies of RAW originals when locating originals'),
    duplicateReview: configBool.describe('Group near-duplicates for review; deletion stays explicit'),
    incrementalEnrichment: configBool.describe(
      'A full description rerun reprocesses only results that are missing, failed or out of date',
    ),
    manualMetadata: configBool.describe('A description rerun replaces only generated text and keeps manual text'),
    autoRepair: configBool.default(true).describe('Repair damaged photos by themselves'),
    askPhones: configBool.default(true).describe('Ask phones for missing photos'),
    putBackFoundFiles: configBool
      .default(true)
      .describe('Put photos found on the drive that no library lists back by themselves'),
    clearGonePreviews: configBool.default(true).describe('Clear previews for photos that are gone'),
  })
  .meta({ id: 'AdminConfigLibraryCareDto' });

const AdminConfigEditingSchema = z
  .object({
    trimMode: VideoTrimModeSchema.describe(
      'How a trim that names no mode is cut, and where the video editor starts a new trim. Fast stream-copies only when the trim is the only change',
    ).meta({ visibility: User }),
    restoration: z
      .object({
        style: RestorationStyleSchema,
        upscaleModel: z.string().nullable().optional().describe('Preferred Desktop/Cloud upscale model'),
        restorationModel: z.string().nullable().optional().describe('Preferred Desktop/Cloud restoration model'),
        interpolationModel: z.string().nullable().optional().describe('Preferred Desktop/Cloud interpolation model'),
        smoothMotionEnabled: z
          .boolean()
          .default(true)
          .optional()
          .describe('Enable Smooth motion video frame interpolation')
          .meta({ visibility: User }),
      })
      .meta({ id: 'AdminConfigEditingRestorationDto' }),
  })
  .meta({ id: 'AdminConfigEditingDto' });

const AdminConfigHelpSchema = z
  .object({
    askEnabled: configBool.describe(
      "Ask Frameleaf in the help panel: questions go from this server to frameleaf.app's Ask service",
    ),
  })
  .meta({ id: 'AdminConfigHelpDto' });

const AdminConfigSharedLinksSchema = z
  .object({
    defaultExpiryDays: z
      .int()
      .min(1)
      .max(3650)
      .nullable()
      .describe(
        'Days a new shared link lasts when created with the default expiry, unless the person sharing set their own; null: links never expire',
      )
      .meta({ visibility: User }),
  })
  .meta({ id: 'AdminConfigSharedLinksDto' });

const AdminConfigICloudSchema = z
  .object({
    enabled: configBool.describe('iCloud Photos: people can connect their Apple accounts and bring in photos'),
  })
  .meta({ id: 'AdminConfigICloudDto' });

const AdminConfigGeneratedImageSchema = z
  .object({
    format: ImageFormatSchema,
    quality: z.int().min(1).max(100).describe('Quality'),
    size: z.int().min(1).describe('Size').meta({ visibility: User }),
    progressive: configBool.default(false).optional().describe('Progressive'),
    jxlVariant: configBool.default(false).optional().describe('JPEG XL variant'),
  })
  .meta({ id: 'AdminConfigGeneratedImageDto' });

const AdminConfigFFmpegSchema = z
  .object({
    crf: z.coerce.number().int().min(0).max(51).describe('CRF'),
    threads: z.coerce.number().int().min(0).describe('Threads'),
    preset: z.string().describe('Preset'),
    targetVideoCodec: VideoCodecSchema,
    acceptedVideoCodecs: z.array(VideoCodecSchema).describe('Accepted video codecs'),
    targetAudioCodec: AudioCodecSchema,
    acceptedAudioCodecs: z.array(AudioCodecSchema).describe('Accepted audio codecs'),
    acceptedContainers: z.array(VideoContainerSchema).describe('Accepted containers'),
    targetResolution: z.string().describe('Target resolution'),
    maxBitrate: z.string().describe('Max bitrate'),
    bframes: z.coerce.number().int().min(-1).max(16).describe('B-frames'),
    refs: z.coerce.number().int().min(0).max(6).describe('References'),
    gopSize: z.coerce.number().int().min(0).describe('GOP size'),
    temporalAQ: configBool.describe('Temporal AQ'),
    cqMode: CQModeSchema,
    twoPass: configBool.describe('Two pass'),
    preferredHwDevice: z.string().describe('Preferred hardware device'),
    transcode: TranscodePolicySchema,
    accel: TranscodeHardwareAccelerationSchema,
    accelDecode: configBool.describe('Accelerated decode'),
    softwareFallback: z
      .array(PlaybackSelfTestCaseIdSchema)
      .optional()
      .describe(
        'Kinds of video converted without hardware acceleration even when it is on: the kinds the playback self-test found it gets wrong. Written by the server; a settings save keeps the stored list (a configuration file may set it)',
      ),
    tonemap: ToneMappingSchema,
    realtime: z
      .object({
        enabled: configBool.describe('Enable real-time HLS transcoding (alpha)').meta({ visibility: User }),
        videoCodecs: z
          .array(VideoCodecSchema)
          .describe('Video codecs to use for real-time HLS transcoding')
          .meta({ visibility: User }),
        resolutions: z
          .array(HlsVideoResolutionSchema)
          .describe('Resolutions to use for real-time HLS transcoding')
          .meta({ visibility: User }),
      })
      .meta({ id: 'AdminConfigFFmpegRealtimeDto' }),
  })
  .meta({ id: 'AdminConfigFFmpegDto' });

const AdminConfigSmtpSchema = z
  .object({
    enabled: configBool.describe('Whether SMTP email notifications are enabled'),
    from: z.string().describe('Email address to send from'),
    replyTo: z.string().describe('Email address for replies'),
    transport: z
      .object({
        type: MailTransportTypeSchema.default(MailTransportType.Smtp),
        ignoreCert: configBool.describe('Whether to ignore SSL certificate errors'),
        host: z.string().describe('SMTP server hostname'),
        port: z.int().min(0).max(65_535).describe('SMTP server port'),
        secure: configBool.describe('Whether to use secure connection (TLS/SSL)'),
        username: z.string().describe('SMTP username'),
        password: z.string().describe('SMTP password (write-only; empty preserves the existing password)'),
        passwordConfigured: writeOnlyConfiguredFlag('an SMTP password'),
      })
      .meta({ id: 'AdminConfigSmtpTransportDto' }),
  })
  .meta({ id: 'AdminConfigSmtpDto' });

const AdminConfigUnifiedPushSchema = z
  .object({
    allowLocalTargets: configBool
      .default(UNIFIED_PUSH_DEFAULTS.allowLocalTargets)
      .describe(
        'Let phones use a UnifiedPush server on this network (a private address). Loopback and link-local addresses stay out of reach.',
      ),
    availability: z
      .string()
      .regex(/^(all|licensed)$/)
      .default(UNIFIED_PUSH_DEFAULTS.availability)
      .describe('Who may use UnifiedPush: `all` (default) or `licensed` (only a server with an active licence)'),
  })
  .meta({ id: 'AdminConfigUnifiedPushDto' })
  .default({ ...UNIFIED_PUSH_DEFAULTS });

// ============================================================================
// Root System Config Schema (With Visibility Annotations)
// ============================================================================

const AdminConfigSchemaWithVisibility = z
  .object({
    backup: z
      .object({
        database: z
          .object({
            enabled: configBool.describe('Enabled'),
            cronExpression: cronExpressionSchema,
            keepLastAmount: z.int().min(1).describe('Keep last amount'),
          })
          .meta({ id: 'AdminConfigDatabaseBackupDto' }),
        schedule: z
          .object({
            cronExpression: cronExpressionSchema
              .or(z.literal(''))
              .describe(
                'When backups start: the copy on this server, then Buddy Backup, then Cloud Backup, one after another. Empty until it is first chosen: the schedule stored before then is used',
              ),
          })
          .meta({ id: 'AdminConfigBackupScheduleDto' }),
      })
      .meta({ id: 'AdminConfigBackupsDto' }),
    ffmpeg: AdminConfigFFmpegSchema,
    integrityChecks: z
      .object({
        missingFiles: AdminConfigIntegrityJobSchema,
        untrackedFiles: AdminConfigIntegrityJobSchema,
        checksumFiles: AdminConfigIntegrityJobSchema.extend({
          timeLimit: z.int().nonnegative().describe('How long the integrity checksum job may run for'),
          percentageLimit: z
            .float32()
            .nonnegative()
            .max(1)
            .describe('Percentage limit of the integrity checksum job')
            .meta({ format: 'double' }),
        })
          .describe('Integrity checksum job config')
          .meta({ id: 'AdminConfigIntegrityChecksumJobDto' }),
      })
      .describe('Integrity checks config')
      .meta({ id: 'AdminConfigIntegrityChecksDto' }),
    job: z
      .object({
        thumbnailGeneration: AdminConfigJobSettingsSchema,
        metadataExtraction: AdminConfigJobSettingsSchema,
        videoConversion: AdminConfigJobSettingsSchema,
        faceDetection: AdminConfigJobSettingsSchema,
        smartSearch: AdminConfigJobSettingsSchema,
        videoDuplicateDetection: AdminConfigJobSettingsSchema,
        backgroundTask: AdminConfigJobSettingsSchema,
        migration: AdminConfigJobSettingsSchema,
        search: AdminConfigJobSettingsSchema,
        sidecar: AdminConfigJobSettingsSchema,
        library: AdminConfigJobSettingsSchema,
        notifications: AdminConfigJobSettingsSchema,
        ocr: AdminConfigJobSettingsSchema,
        imageEnrichment: ForkJobSettingsSchema.default({ concurrency: 2 }),
        imageDescription: ForkJobSettingsSchema.default({ concurrency: 2 }),
        nsfwDetection: ForkJobSettingsSchema.default({ concurrency: 2 }),
        mediaHealth: ForkJobSettingsSchema.default({ concurrency: 2 }),
        workflow: AdminConfigJobSettingsSchema,
        editor: AdminConfigJobSettingsSchema,
        integrityCheck: AdminConfigJobSettingsSchema,
        petRecognition: ForkJobSettingsSchema.default({ concurrency: 1 }),
        capacity: z
          .int()
          .min(0)
          .max(32)
          .default(0)
          .describe('Jobs that run at once across all tasks (0 = automatic, from the processor count; 1-32)'),
      })
      .meta({ id: 'AdminConfigJobDto' }),
    logging: z
      .object({
        enabled: configBool.describe('Enabled'),
        level: LogLevelSchema,
      })
      .meta({ id: 'AdminConfigLoggingDto' }),
    machineLearning: z
      .object({
        enabled: configBool.describe('Enabled').meta({ visibility: User }),
        urls: z.array(z.string()).min(1).describe('ML service URLs'),
        availabilityChecks: z
          .object({
            enabled: configBool.describe('Enabled'),
            timeout: z.int(),
            interval: z.int(),
          })
          .meta({ id: 'AdminConfigMachineLearningAvailabilityChecksDto' }),
        clip: CLIPConfigSchema,
        duplicateDetection: DuplicateDetectionConfigSchema,
        facialRecognition: AdminConfigMachineLearningModelSchema.extend({
          minScore: doubleInRange(0.1, 1).describe('Minimum confidence score for face detection'),
          maxDistance: doubleInRange(0.1, 2).describe('Maximum distance threshold for face recognition'),
          minFaces: z
            .int()
            .min(1)
            .describe('Minimum number of faces required for recognition')
            .meta({ visibility: User }),
        }).meta({ id: 'AdminConfigFacialRecognitionDto' }),
        eyeScores: EyeScoresConfigSchema.default(() => EyeScoresConfigSchema.parse({})),
        ocr: AdminConfigMachineLearningModelSchema.extend({
          maxResolution: z.int().min(1).describe('Maximum resolution for OCR processing'),
          minDetectionScore: doubleInRange(0.1, 1).describe('Minimum confidence score for text detection'),
          minRecognitionScore: doubleInRange(0.1, 1).describe('Minimum confidence score for text recognition'),
          documentFields: z
            .boolean()
            .default(false)
            .describe('Suggest receipt and document fields (dates, totals, references) from recognized text'),
        }).meta({ id: 'AdminConfigOcrDto' }),
        imageDescription: ImageDescriptionConfigSchema.default(imageDescriptionDefaults),
        nsfwDetection: NsfwDetectionConfigSchema.default(nsfwDetectionDefaults),
        videoUnderstanding: z
          .object({
            enabled: configBool.describe(
              'Read videos in the background for the people in them and, for videos of two minutes or more, scene chapters',
            ),
          })
          .meta({ id: 'AdminConfigVideoUnderstandingDto' })
          .default({ enabled: false }),
        petRecognition: z
          .object({
            enabled: configBool.describe('Detect and cluster pets/animals on Desktop or local ML'),
          })
          .meta({ id: 'AdminConfigPetRecognitionDto' })
          .default(petRecognitionDefaults),
        speech: z
          .object({
            modelName: z.string().describe('Speech transcription model stop name'),
          })
          .meta({ id: 'AdminConfigSpeechDto' })
          .default(speechDefaults),
        studioAudio: z
          .object({
            translateCaptions: configBool.describe('Enable Studio caption translation'),
            translateModel: z
              .enum(STUDIO_TRANSLATE_MODELS)
              .default(studioAudioDefaults.translateModel)
              .describe('Studio caption translation model (m2m100-418m default; translategemma-4b on GPU workers)'),
            voiceCleanup: configBool.describe('Enable DeepFilterNet3 Studio voice cleanup'),
            movieMusic: configBool.describe('Enable MusicGen background music for movies'),
          })
          .meta({ id: 'AdminConfigStudioAudioDto' })
          .default(studioAudioDefaults),
      })
      .meta({ id: 'AdminConfigMachineLearningDto' }),
    map: z
      .object({
        enabled: configBool.describe('Enabled').meta({ visibility: User }),
        lightStyle: z.url().describe('Light map style URL').meta({ visibility: User }),
        darkStyle: z.url().describe('Dark map style URL').meta({ visibility: User }),
      })
      .meta({ id: 'AdminConfigMapDto' }),
    reverseGeocoding: z
      .object({ enabled: configBool.describe('Enabled').meta({ visibility: User }) })
      .meta({ id: 'AdminConfigReverseGeocodingDto' }),
    metadata: z
      .object({
        faces: z
          .object({
            import: configBool.describe('Import'),
            write: configBool.optional().describe('Save people’s names in XMP sidecars'),
          })
          .meta({ id: 'AdminConfigFacesDto' }),
        dateFromFileName: configBool
          .optional()
          .describe('When a file has no date of its own, use the one in its name (IMG_20230512_134501, a screenshot)'),
      })
      .meta({ id: 'AdminConfigMetadataDto' }),
    oauth: z
      .object({
        autoLaunch: configBool.describe('Auto launch').meta({ visibility: Public }),
        autoRegister: configBool.describe('Auto register'),
        buttonText: z.string().describe('Button text').meta({ visibility: Public }),
        clientId: z.string().describe('Client ID'),
        clientSecret: z.string().describe('Client secret (write-only; empty preserves the existing secret)'),
        clientSecretConfigured: writeOnlyConfiguredFlag('a client secret'),
        tokenEndpointAuthMethod: OAuthTokenEndpointAuthMethodSchema,
        timeout: z.int().min(1).describe('Timeout'),
        allowInsecureRequests: configBool.describe('Allow insecure requests'),
        defaultStorageQuota: z
          .int()
          .min(0)
          .nullable()
          .describe('Default storage quota in GB (1 GB = 1,000,000,000 bytes) when the provider sends none'),
        enabled: configBool.describe('Enabled').meta({ visibility: Public }),
        issuerUrl: emptyOrUrl('Issuer URL must be an empty string or a valid URL').describe('Issuer URL'),
        // FL-2298: only an http(s) link is ever offered to people, so nothing else is kept.
        accountManagementUrl: emptyOrHttpUrl('Account management URL must be an empty string or a valid http(s) URL')
          .describe('Account management URL')
          .optional()
          .default(''),
        scope: z.string().describe('Scope'),
        prompt: z.string().describe('OAuth prompt parameter (e.g. select_account, login, consent)'),
        endSessionEndpoint: emptyOrHttpUrl(
          'endSessionEndpoint must be an empty string or a valid http(s) URL',
        ).describe('End session endpoint'),
        signingAlgorithm: z.string().describe('Signing algorithm'),
        profileSigningAlgorithm: z.string().describe('Profile signing algorithm'),
        storageLabelClaim: z.string().describe('Storage label claim'),
        storageQuotaClaim: z.string().describe('Storage quota claim, a number of GB (1 GB = 1,000,000,000 bytes)'),
        roleClaim: z.string().describe('Role claim'),
        mobileOverrideEnabled: configBool.describe('Mobile override enabled'),
        mobileRedirectUri: z.string().describe('Mobile redirect URI (set to empty string to disable)'),
      })
      .transform((value, ctx) => {
        if (!value.mobileOverrideEnabled || value.mobileRedirectUri === '') {
          return value;
        }
        if (!z.url().safeParse(value.mobileRedirectUri).success) {
          ctx.issues.push({
            code: 'custom',
            message: 'Mobile redirect URI must be an empty string or a valid URL',
            input: value.mobileRedirectUri,
          });
          return z.NEVER;
        }
        return value;
      })
      .meta({ id: 'AdminConfigOAuthDto' }),
    passwordLogin: z
      .object({ enabled: configBool.describe('Enabled').meta({ visibility: Public }) })
      .meta({ id: 'AdminConfigPasswordLoginDto' }),
    signInPolicy: z
      .object({
        require: z
          .enum(SIGN_IN_REQUIREMENTS)
          .meta({ id: 'SignInRequirement' })
          .optional()
          .describe(
            'Who must sign in with a passkey, or with two steps: administrators away from home (default), everyone away from home, or everyone everywhere',
          ),
        applyToOlderApps: configBool
          .optional()
          .describe('Older apps and sessions that predate this setting follow it too (default off)'),
      })
      .meta({ id: 'AdminConfigSignInPolicyDto' })
      .optional(),
    connectedApps: z
      .object({
        allowMcp: configBool.optional().describe('Let AI agents connect to the library through MCP'),
        allowRegistration: configBool.describe(
          'Let new apps register themselves (dynamic client registration), as AI assistants do when you add Frameleaf. Each person still chooses Allow before an app can see anything.',
        ),
      })
      .meta({ id: 'AdminConfigConnectedAppsDto' })
      .default({ allowRegistration: false }),
    analytics: z
      .object({
        enabled: configBool.describe('Collect local analytics history every night'),
        historyDays: z.int().min(30).max(800).describe('Days of local analytics history to keep'),
      })
      .meta({ id: 'AdminConfigAnalyticsDto' })
      .default({ enabled: true, historyDays: 730 }),
    localFeatures: z
      .object({
        askSearch: z
          .object({
            enabled: configBool.describe('Enable local Ask Photos-style search'),
            maxResults: z.int().min(1).max(1000).describe('Maximum number of Ask Search results'),
          })
          .meta({ id: 'AdminConfigAskSearchDto' }),
        assistant: z
          .object({
            enabled: configBool.describe('Enable Frameleaf Assistant in search'),
            maxResults: z.int().min(1).max(500).describe('Maximum number of Frameleaf Assistant results'),
            planner: configBool.describe('Plan questions with an installed planner model before the rules'),
          })
          .meta({ id: 'AdminConfigAssistantDto' })
          .default({ enabled: true, maxResults: 100, planner: false }),
      })
      .meta({ id: 'AdminConfigLocalFeaturesDto' })
      .default({
        askSearch: { enabled: true, maxResults: 100 },
        assistant: { enabled: true, maxResults: 100, planner: false },
      }),
    storageTemplate: z
      .object({
        enabled: configBool.describe('Enabled'),
        hashVerificationEnabled: configBool.describe('Deprecated: ignored, every copied original is always checked'),
        template: z.string().describe('Template'),
      })
      .meta({ id: 'AdminConfigStorageTemplateDto' }),
    image: z
      .object({
        thumbnail: AdminConfigGeneratedImageSchema,
        preview: AdminConfigGeneratedImageSchema,
        fullsize: z
          .object({
            enabled: configBool.describe('Enabled').meta({ visibility: User }),
            format: ImageFormatSchema,
            quality: z.int().min(1).max(100).describe('Quality'),
            progressive: configBool.default(false).optional().describe('Progressive'),
          })
          .meta({ id: 'AdminConfigGeneratedFullsizeImageDto' }),
        colorspace: ColorspaceSchema,
        extractEmbedded: configBool.describe('Extract embedded'),
        enhancedRaw: z
          .object({
            enabled: configBool.describe('Enhanced RAW rendering'),
          })
          .meta({ id: 'AdminConfigEnhancedRawImageDto' })
          .default({ enabled: true }),
      })
      .meta({ id: 'AdminConfigImageDto' }),
    newVersionCheck: z
      .object({
        enabled: configBool.describe('Enabled'),
        channel: ReleaseChannelSchema,
        frequency: VersionCheckFrequencySchema.default(VersionCheckFrequency.Daily),
      })
      .meta({ id: 'AdminConfigNewVersionCheckDto' }),
    nightlyTasks: z
      .object({
        startTime: hhmmTimeSchema().describe('Start time (HH:MM)'),
        databaseCleanup: configBool.describe('Database cleanup'),
        missingThumbnails: configBool.describe('Missing thumbnails'),
        reprocessUnfinished: configBool.default(true).describe('Finish anything that did not process overnight'),
        clusterNewFaces: configBool.describe('Cluster new faces'),
        generateMemories: configBool.describe('Generate memories'),
        syncQuotaUsage: configBool.describe('Sync quota usage'),
        stopTime: z
          .union([z.literal(''), hhmmTimeSchema()])
          .default('06:00')
          .describe('No step starts after this time (HH:MM); empty runs every step to the end'),
        days: z
          .array(z.int().min(0).max(6))
          .min(1)
          .default([0, 1, 2, 3, 4, 5, 6])
          .describe('Days of the week the night’s work starts on, Sunday 0 to Saturday 6'),
        emptyTrash: configBool
          .default(true)
          .describe('The tidy-up step empties Trash and removes deleted accounts; off leaves Trash alone'),
        quietHours: configBool
          .default(true)
          .describe('Heavy background work (beyond thumbnails) waits for the overnight window'),
        weeklyDay: z
          .int()
          .min(0)
          .max(6)
          .default(0)
          .describe('The day a step set to run once a week runs on, Sunday 0 to Saturday 6'),
        steps: z
          .object({
            cleanup: OvernightStepTimingSchema.default(OvernightStepTiming.Nightly),
            folders: OvernightStepTimingSchema.default(OvernightStepTiming.Nightly),
            icloud: OvernightStepTimingSchema.default(OvernightStepTiming.Nightly),
            fileChecks: OvernightStepTimingSchema.default(OvernightStepTiming.Nightly),
          })
          .meta({ id: 'AdminConfigOvernightStepsDto' })
          .default({
            cleanup: OvernightStepTiming.Nightly,
            folders: OvernightStepTiming.Nightly,
            icloud: OvernightStepTiming.Nightly,
            fileChecks: OvernightStepTiming.Nightly,
          })
          .describe('When each step runs: every night, once a week, or only when started'),
      })
      .meta({ id: 'AdminConfigNightlyTasksDto' }),
    storageWarning: z
      .object({
        percent: z
          .int()
          .min(0)
          .max(99)
          .describe('Warn when the drive the library is on is this full, in per cent; 0 turns the warning off'),
      })
      .meta({ id: 'AdminConfigStorageWarningDto' })
      .default({ percent: 90 }),
    trash: z
      .object({
        enabled: configBool.describe('Enabled').meta({ visibility: User }),
        days: z.int().min(0).describe('Days').meta({ visibility: User }),
      })
      .meta({ id: 'AdminConfigTrashDto' }),
    theme: z
      .object({
        customCss: z.string().describe('Custom CSS for theming').meta({ visibility: Public }),
        customCssEnabled: z.boolean().default(true).describe('Serve the custom CSS to the web app'),
      })
      .meta({ id: 'AdminConfigThemeDto' }),
    library: z
      .object({
        scan: z
          .object({
            enabled: configBool.describe('Enabled'),
            cronExpression: cronExpressionSchema,
          })
          .meta({ id: 'AdminConfigLibraryScanDto' }),
        watch: z.object({ enabled: configBool.describe('Enabled') }).meta({ id: 'AdminConfigLibraryWatchDto' }),
      })
      .meta({ id: 'AdminConfigLibraryDto' }),
    notifications: z
      .object({ smtp: AdminConfigSmtpSchema, unifiedPush: AdminConfigUnifiedPushSchema })
      .meta({ id: 'AdminConfigNotificationsDto' }),
    templates: z
      .object({
        email: z
          .object({
            welcomeTemplate: z.string().describe('Welcome template'),
            albumInviteTemplate: z.string().describe('Album invite template'),
            albumUpdateTemplate: z.string().describe('Album update template'),
            invitationFirstLine: z
              .string()
              .trim()
              .max(200)
              .default('')
              .describe(
                'First line of an invitation email (an album or items shared with someone), shown as plain text in place of the standard greeting. {recipientName} and {senderName} are replaced; empty keeps the standard greeting. An album invitation with its own albumInviteTemplate is sent as that template says.',
              ),
            showBranding: z
              .boolean()
              .default(true)
              .describe('Show the Frameleaf name and logo at the top of every email'),
          })
          .meta({ id: 'AdminConfigTemplateEmailsDto' }),
      })
      .meta({ id: 'AdminConfigTemplatesDto' }),
    server: z
      .object({
        name: z
          .string()
          .trim()
          .max(100)
          .describe('Server name shown in settings; empty uses the host name')
          .meta({ visibility: Public }),
        externalDomain: emptyOrUrl('External domain must be an empty string or a valid URL')
          .describe('External domain')
          .meta({ visibility: User }),
        logo: z
          .string()
          .max(SERVER_LOGO_MAX_LENGTH, 'The logo must be smaller than 150 KB')
          .refine(isServerLogo, 'The logo must be a PNG, JPEG, WebP or SVG image')
          .default('')
          .describe("The server's own logo as an image data URL; empty shows the Frameleaf logo")
          .meta({ visibility: Public }),
        loginPageMessage: z.string().describe('Login page message').meta({ visibility: Public }),
        loginPageMessageFormat: LoginPageMessageFormatSchema.default(LoginPageMessageFormat.Plain).meta({
          visibility: Public,
        }),
        timeZone: z
          .string()
          .trim()
          .refine(isServerTimeZone, 'Time zone must be empty or a time zone name such as America/Edmonton')
          .default('')
          .describe(
            "Time zone the server's schedules and calendar day follow, as an IANA name such as America/Edmonton; empty uses the time zone of the computer the server runs on",
          )
          .meta({ visibility: Admin }),
        publicUsers: configBool.describe('Public users').meta({ visibility: User }),
        userVisibility: UserVisibilitySchema.default(UserVisibility.SharedWith).meta({ visibility: User }),
        lanDiscovery: configBool
          .describe(
            'Advertise this server on the local network (DNS-SD `_frameleaf._tcp`) so apps on the same Wi-Fi can find it without typing an address. Turning this off does not require additional sign-in steps or block direct connections - it only stops the broadcast. While on, any device on this network can see that a Frameleaf server exists here and its display name.',
          )
          .meta({ visibility: Admin }),
        automationsLocalNetwork: configBool
          .default(false)
          .describe(
            'Let automations send Frameleaf events to devices on this network, such as Home Assistant. Off: they only reach public https addresses',
          )
          .meta({ visibility: Admin }),
        accountRequests: configBool
          .default(false)
          .describe(
            'Let people ask for an account from the sign-in page. Nobody gets in until an administrator approves them',
          )
          .meta({ visibility: Admin }),
      })
      .meta({ id: 'AdminConfigServerDto' }),
    user: z
      .object({
        deleteDelay: z.int().min(1).describe('Delete delay').meta({ visibility: User }),
        newUserStorageQuota: z
          .int()
          .min(0)
          .max(1_000_000)
          .nullable()
          .optional()
          .describe('Space each new account starts with, in GB (1 GB = 1,000,000,000 bytes); null is no limit'),
      })
      .meta({ id: 'AdminConfigUserDto' }),
    smartAlbums: AdminConfigSmartAlbumsSchema.default(smartAlbumsDefaults),
    frameleafCloud: AdminConfigFrameleafCloudSchema.default(frameleafCloudDefaults),
    libraryCare: AdminConfigLibraryCareSchema.default(libraryCareDefaults),
    editing: AdminConfigEditingSchema.default(editingDefaults),
    help: AdminConfigHelpSchema.default(helpDefaults),
    icloud: AdminConfigICloudSchema.default(icloudDefaults),
    sharedLinks: AdminConfigSharedLinksSchema.default(sharedLinksDefaults),
  })
  .describe('Configuration properties that are visible to the admin')
  .meta({ id: 'AdminConfigDto' });

type ParsedSystemConfig = z.infer<typeof AdminConfigSchemaWithVisibility>;

/**
 * Stored system configuration. `signInPolicy` is optional on input for older clients,
 * while reads merge installation defaults so it is always defined here.
 */
export type SystemConfig = Omit<ParsedSystemConfig, 'signInPolicy'> & {
  signInPolicy: NonNullable<ParsedSystemConfig['signInPolicy']>;
};
export type MachineLearningConfig = SystemConfig['machineLearning'];

// ============================================================================
// Visibility Projection & OpenAPI Metadata Hygiene
// ============================================================================

const VISIBILITY_ORDER = [Public, User, Admin] as const;

const VISIBILITY_DESCRIPTIONS: Record<ConfigVisibility, string> = {
  [Admin]: 'Configuration properties that are visible to the admin',
  [User]: 'Configuration properties that are visible to a logged user',
  [Public]: 'Configuration properties that are visible to everyone',
};

const isVisibleAtLevel = (property: ConfigVisibility, target: ConfigVisibility) =>
  VISIBILITY_ORDER.indexOf(property) <= VISIBILITY_ORDER.indexOf(target);

const readSchemaMeta = (schema: z.ZodType) =>
  (z.globalRegistry.get(schema) ?? {}) as { id?: string; description?: string; visibility?: ConfigVisibility };

const unwrapSchema = (schema: z.ZodType): z.ZodType => {
  let current = schema;
  while (current instanceof z.ZodDefault) {
    current = current.def.innerType as z.ZodType;
  }
  return current instanceof z.ZodPipe ? (current.def.in as z.ZodType) : current;
};

const MetricsStatusSchema = z
  .object({
    enabled: z.boolean().describe('Whether the local metrics listener is configured to run'),
  })
  .meta({ id: 'MetricsStatusDto', readOnly: true });

const projectedSchemaCache = new Map<z.ZodType, Map<ConfigVisibility, z.ZodType | undefined>>();

const projectSchemaForVisibility = (
  schema: z.ZodType,
  visibility: ConfigVisibility,
  descriptionOverride?: string,
): z.ZodType | undefined => {
  const unwrapped = unwrapSchema(schema);
  const { id, description, visibility: fieldVisibility } = { ...readSchemaMeta(unwrapped), ...readSchemaMeta(schema) };

  // Keep defaulted sections intact for Admin so their schema defaults survive.
  if (!(unwrapped instanceof z.ZodObject) || (visibility === Admin && schema instanceof z.ZodDefault)) {
    return isVisibleAtLevel(fieldVisibility ?? Admin, visibility) ? schema : undefined;
  }

  let byVisibility = projectedSchemaCache.get(unwrapped);
  if (!byVisibility) {
    byVisibility = new Map();
    projectedSchemaCache.set(unwrapped, byVisibility);
  }
  if (byVisibility.has(visibility)) {
    return byVisibility.get(visibility);
  }

  const projectedShape: Record<string, z.ZodType> = {};
  for (const [key, fieldSchema] of Object.entries(unwrapped.shape as Record<string, z.ZodType>)) {
    const projected = projectSchemaForVisibility(fieldSchema, visibility);
    if (projected) {
      projectedShape[key] = projected;
    }
  }

  if (visibility === Admin && schema === AdminConfigSchemaWithVisibility) {
    projectedShape.metrics = MetricsStatusSchema.optional();
  }

  const finalDescription = descriptionOverride ?? description;
  const result =
    Object.keys(projectedShape).length > 0
      ? z.object(projectedShape).meta({
          ...(id ? { id: `${visibility}${id.slice(Admin.length)}` } : undefined),
          ...(finalDescription ? { description: finalDescription } : undefined),
        })
      : undefined;

  byVisibility.set(visibility, result);
  return result;
};

const buildConfigSchemaForVisibility = (visibility: ConfigVisibility) =>
  projectSchemaForVisibility(AdminConfigSchemaWithVisibility, visibility, VISIBILITY_DESCRIPTIONS[visibility]);

export const stripVisibilityMetadata = <T extends z.ZodType>(schema: T): T => {
  const stack: z.ZodType[] = [schema];
  const seen = new WeakSet<z.ZodType>();

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (seen.has(current)) {
      continue;
    }
    seen.add(current);

    const unwrapped = unwrapSchema(current);
    if (unwrapped instanceof z.ZodObject) {
      const fields = Object.values(unwrapped.shape as Record<string, z.ZodType>);
      for (let i = fields.length - 1; i >= 0; i--) {
        stack.push(fields[i]);
      }
      continue;
    }

    const { visibility, ...restMeta } = readSchemaMeta(current);
    if (visibility) {
      z.globalRegistry.add(current, restMeta);
    }
  }

  return schema;
};

export const AdminConfigSchema = buildConfigSchemaForVisibility(Admin)! as z.ZodType<
  SystemConfig & { metrics?: z.infer<typeof MetricsStatusSchema> }
>;
const UserConfigSchema = buildConfigSchemaForVisibility(User)! as z.ZodType<DeepPartial<SystemConfig>>;

/** FL-158, FL-161: request arrival transport vouched for by the edge worker. */
export const FrameleafViaSchema = z
  .enum(['lan', 'wan', 'relay'])
  .describe('How the request arrived, as vouched for by the edge worker')
  .meta({ id: 'FrameleafVia' });

const FrameleafPublicConfigSchema = z
  .object({
    signInAvailable: z.boolean().describe('Whether Sign in with Frameleaf is available (the server is linked)'),
    signInRequired: z
      .boolean()
      .describe('Whether this visitor arrived through remote access, where only Sign in with Frameleaf is offered'),
    via: FrameleafViaSchema.nullable().describe(
      'How the request arrived; null when the edge worker did not vouch for it',
    ),
    relayHost: z.string().nullable().describe('The remote-access host shown on the login page, when known'),
    localUrl: z
      .string()
      .nullable()
      .describe('This server on the home network; given only to a remote-access visitor who is on it'),
    sameNetwork: z.boolean().describe('Whether a remote-access visitor is on the same network as this server'),
    signInOrigin: z
      .string()
      .nullable()
      .describe(
        'Where a visitor on a home address signs in with Frameleaf before returning (the relay address or the verified custom domain)',
      ),
  })
  .meta({ id: 'FrameleafPublicConfigDto' });

export type FrameleafPublicConfig = z.infer<typeof FrameleafPublicConfigSchema>;

export const FRAMELEAF_PUBLIC_DEFAULTS: FrameleafPublicConfig = Object.freeze({
  signInAvailable: false,
  signInRequired: false,
  via: null,
  relayHost: null,
  localUrl: null,
  sameNetwork: false,
  signInOrigin: null,
});

const PublicConfigSchema = (buildConfigSchemaForVisibility(Public) as z.ZodObject).extend({
  frameleaf: FrameleafPublicConfigSchema,
}) as unknown as z.ZodType<DeepPartial<SystemConfig> & { frameleaf: FrameleafPublicConfig }>;

// Strip internal visibility markers before OpenAPI generation inspects the registry.
// eslint-disable-next-line unicorn/no-top-level-side-effects
stripVisibilityMetadata(AdminConfigSchemaWithVisibility);

const ConfigTemplateStorageOptionSchema = z
  .object({
    yearOptions: z.array(z.string()).describe('Available year format options for storage template'),
    monthOptions: z.array(z.string()).describe('Available month format options for storage template'),
    weekOptions: z.array(z.string()).describe('Available week format options for storage template'),
    dayOptions: z.array(z.string()).describe('Available day format options for storage template'),
    hourOptions: z.array(z.string()).describe('Available hour format options for storage template'),
    minuteOptions: z.array(z.string()).describe('Available minute format options for storage template'),
    secondOptions: z.array(z.string()).describe('Available second format options for storage template'),
    presetOptions: z.array(z.string()).describe('Available preset template options'),
  })
  .meta({ id: 'SystemConfigTemplateStorageOptionDto' });

// ============================================================================
// Exported DTO Classes & Config Mappers
// ============================================================================

export class AdminConfigDto extends createZodDto(AdminConfigSchema) {}
export class UserConfigDto extends createZodDto(UserConfigSchema) {}
export class PublicConfigDto extends createZodDto(PublicConfigSchema) {}
export class ConfigFFmpegDto extends createZodDto(AdminConfigFFmpegSchema) {}
export class ConfigSmtpDto extends createZodDto(AdminConfigSmtpSchema) {}
export class ConfigTemplateStorageOptionDto extends createZodDto(ConfigTemplateStorageOptionSchema) {}

/** @deprecated the `/system-config` endpoints these are named after are on their way out */
export { AdminConfigDto as SystemConfigDto, ConfigSmtpDto as SystemConfigSmtpDto };

export class CLIPConfig extends createZodDto(CLIPConfigSchema) {}

export function mapAdminConfig(config: SystemConfig): AdminConfigDto {
  // Redact write-only secrets on read while exposing boolean configured flags.
  return {
    ...config,
    notifications: {
      ...config.notifications,
      smtp: {
        ...config.notifications.smtp,
        transport: {
          ...config.notifications.smtp.transport,
          password: '',
          passwordConfigured: config.notifications.smtp.transport.password.length > 0,
        },
      },
    },
    oauth: {
      ...config.oauth,
      clientSecret: '',
      clientSecretConfigured: config.oauth.clientSecret.length > 0,
    },
    frameleafCloud: {
      ...config.frameleafCloud,
      cloudBackup: {
        ...config.frameleafCloud.cloudBackup,
        s3: {
          ...config.frameleafCloud.cloudBackup.s3,
          secretAccessKey: '',
          secretAccessKeyConfigured: config.frameleafCloud.cloudBackup.s3.secretAccessKey.length > 0,
        },
      },
    },
  };
}

export function mapUserConfig(config: SystemConfig): UserConfigDto {
  return UserConfigSchema.parse(config);
}

export function mapPublicConfig(
  config: SystemConfig,
  frameleaf: FrameleafPublicConfig = FRAMELEAF_PUBLIC_DEFAULTS,
): PublicConfigDto {
  return PublicConfigSchema.parse({ ...config, frameleaf });
}

// ============================================================================
// Frozen System Defaults & Helpers
// ============================================================================

export const defaults = Object.freeze<SystemConfig>({
  backup: {
    database: {
      enabled: true,
      cronExpression: CronExpression.EVERY_DAY_AT_2AM,
      keepLastAmount: 14,
    },
    schedule: {
      cronExpression: '',
    },
  },
  ffmpeg: {
    crf: 23,
    threads: 0,
    preset: 'ultrafast',
    targetVideoCodec: VideoCodec.H264,
    acceptedVideoCodecs: [VideoCodec.H264],
    targetAudioCodec: AudioCodec.Aac,
    acceptedAudioCodecs: [AudioCodec.Aac, AudioCodec.Mp3, AudioCodec.Opus],
    acceptedContainers: [VideoContainer.Mov, VideoContainer.Ogg, VideoContainer.Webm],
    targetResolution: '1080',
    maxBitrate: '0',
    bframes: -1,
    refs: 0,
    gopSize: 0,
    temporalAQ: false,
    cqMode: CQMode.Auto,
    twoPass: false,
    preferredHwDevice: 'auto',
    transcode: TranscodePolicy.Required,
    tonemap: ToneMapping.Hable,
    accel: TranscodeHardwareAcceleration.Disabled,
    accelDecode: true,
    softwareFallback: [],
    realtime: {
      enabled: false,
      videoCodecs: [VideoCodec.H264, VideoCodec.Hevc],
      resolutions: [HlsVideoResolution.p480, HlsVideoResolution.p720, HlsVideoResolution.p1080],
    },
  },
  integrityChecks: {
    missingFiles: {
      enabled: true,
      cronExpression: CronExpression.EVERY_DAY_AT_3AM,
    },
    untrackedFiles: {
      enabled: true,
      cronExpression: CronExpression.EVERY_DAY_AT_3AM,
    },
    checksumFiles: {
      enabled: true,
      cronExpression: CronExpression.EVERY_DAY_AT_3AM,
      timeLimit: 60 * 60 * 1000,
      percentageLimit: 1,
    },
  },
  job: {
    thumbnailGeneration: { concurrency: 3 },
    metadataExtraction: { concurrency: 5 },
    videoConversion: { concurrency: 1 },
    faceDetection: { concurrency: 2 },
    smartSearch: { concurrency: 2 },
    videoDuplicateDetection: { concurrency: 1 },
    backgroundTask: { concurrency: 5 },
    migration: { concurrency: 5 },
    search: { concurrency: 5 },
    sidecar: { concurrency: 5 },
    library: { concurrency: 5 },
    notifications: { concurrency: 5 },
    ocr: { concurrency: 1 },
    imageEnrichment: { concurrency: 2 },
    imageDescription: { concurrency: 2 },
    nsfwDetection: { concurrency: 2 },
    mediaHealth: { concurrency: 2 },
    workflow: { concurrency: 5 },
    editor: { concurrency: 2 },
    integrityCheck: { concurrency: 1 },
    petRecognition: { concurrency: 1 },
    capacity: 0,
  },
  logging: {
    enabled: true,
    level: LogLevel.Log,
  },
  machineLearning: {
    enabled: process.env.FRAMELEAF_MACHINE_LEARNING_ENABLED !== 'false',
    urls: [process.env.FRAMELEAF_MACHINE_LEARNING_URL || 'http://frameleaf-machine-learning:3003'],
    availabilityChecks: {
      enabled: true,
      timeout: 2000,
      interval: 30_000,
    },
    clip: {
      enabled: true,
      modelName: 'ViT-B-16-SigLIP-384__webli',
      zeroShotTagging: {
        enabled: true,
        minSimilarity: 0.25,
        maxTags: 6,
      },
      wildlife: {
        enabled: false,
        scope: 'all',
      },
      multilingualText: {
        enabled: false,
        modelName: 'embeddinggemma-300m',
      },
    },
    duplicateDetection: {
      enabled: true,
      maxDistance: 0.01,
      preferOriginalFormat: true,
      enhancedVideo: {
        enabled: true,
        minMatchFraction: 0.7,
        maxHashDistance: 8,
        frameCount: 4,
        minMatchingFrames: 2,
        maxDistance: 0.01,
      },
    },
    facialRecognition: {
      enabled: true,
      modelName: 'buffalo_l',
      minScore: 0.7,
      maxDistance: 0.5,
      minFaces: 3,
    },
    eyeScores: {
      enabled: true,
      closedBelow: 0.35,
      softBelow: 0.3,
    },
    ocr: {
      enabled: true,
      modelName: 'PP-OCRv6_small',
      minDetectionScore: 0.5,
      minRecognitionScore: 0.8,
      maxResolution: 736,
      documentFields: false,
    },
    imageDescription: imageDescriptionDefaults,
    nsfwDetection: nsfwDetectionDefaults,
    videoUnderstanding: { enabled: false },
    petRecognition: petRecognitionDefaults,
    speech: speechDefaults,
    studioAudio: studioAudioDefaults,
  },
  map: {
    enabled: true,
    lightStyle: 'https://tiles.frameleaf.cloud/v1/style/light.json',
    darkStyle: 'https://tiles.frameleaf.cloud/v1/style/dark.json',
  },
  reverseGeocoding: {
    enabled: true,
  },
  metadata: {
    faces: {
      import: false,
      write: true,
    },
    dateFromFileName: true,
  },
  oauth: {
    autoLaunch: false,
    autoRegister: true,
    buttonText: 'Sign in with your provider',
    clientId: '',
    clientSecret: '',
    defaultStorageQuota: null,
    enabled: false,
    issuerUrl: '',
    accountManagementUrl: '',
    endSessionEndpoint: '',
    mobileOverrideEnabled: false,
    mobileRedirectUri: '',
    prompt: '',
    scope: 'openid email profile',
    signingAlgorithm: 'RS256',
    profileSigningAlgorithm: 'none',
    storageLabelClaim: 'preferred_username',
    storageQuotaClaim: 'frameleaf_quota',
    roleClaim: 'frameleaf_role',
    tokenEndpointAuthMethod: OAuthTokenEndpointAuthMethod.ClientSecretPost,
    timeout: 30_000,
    allowInsecureRequests: false,
  },
  passwordLogin: {
    enabled: true,
  },
  signInPolicy: {
    require: DEFAULT_SIGN_IN_REQUIREMENT as SignInRequirement,
    applyToOlderApps: false,
  },
  connectedApps: {
    allowMcp: true,
    allowRegistration: false,
  },
  analytics: {
    enabled: true,
    historyDays: 730,
  },
  localFeatures: {
    askSearch: {
      enabled: true,
      maxResults: 100,
    },
    assistant: {
      enabled: true,
      maxResults: 100,
      planner: false,
    },
  },
  storageTemplate: {
    enabled: false,
    hashVerificationEnabled: true,
    template: '{{y}}/{{y}}-{{MM}}-{{dd}}/{{filename}}',
  },
  image: {
    thumbnail: {
      format: ImageFormat.Webp,
      size: 250,
      quality: 80,
      progressive: false,
      jxlVariant: false,
    },
    preview: {
      format: ImageFormat.Jpeg,
      size: 1440,
      quality: 80,
      progressive: false,
      jxlVariant: false,
    },
    colorspace: Colorspace.P3,
    extractEmbedded: false,
    enhancedRaw: {
      enabled: true,
    },
    fullsize: {
      enabled: false,
      format: ImageFormat.Jpeg,
      quality: 80,
      progressive: false,
    },
  },
  newVersionCheck: {
    enabled: false,
    channel: ReleaseChannel.Stable,
    frequency: VersionCheckFrequency.Daily,
  },
  nightlyTasks: {
    startTime: '00:00',
    databaseCleanup: true,
    generateMemories: true,
    syncQuotaUsage: true,
    missingThumbnails: true,
    reprocessUnfinished: true,
    clusterNewFaces: true,
    stopTime: '06:00',
    days: [0, 1, 2, 3, 4, 5, 6],
    emptyTrash: true,
    quietHours: true,
    weeklyDay: 0,
    steps: {
      cleanup: OvernightStepTiming.Nightly,
      folders: OvernightStepTiming.Nightly,
      icloud: OvernightStepTiming.Nightly,
      fileChecks: OvernightStepTiming.Nightly,
    },
  },
  storageWarning: {
    percent: 90,
  },
  trash: {
    enabled: true,
    days: 30,
  },
  theme: {
    customCss: '',
    customCssEnabled: true,
  },
  library: {
    scan: {
      enabled: true,
      cronExpression: CronExpression.EVERY_DAY_AT_MIDNIGHT,
    },
    watch: {
      enabled: false,
    },
  },
  server: {
    name: '',
    externalDomain: '',
    logo: '',
    loginPageMessage: '',
    loginPageMessageFormat: LoginPageMessageFormat.Plain,
    timeZone: '',
    publicUsers: true,
    userVisibility: UserVisibility.SharedWith,
    lanDiscovery: true,
    automationsLocalNetwork: false,
    accountRequests: false,
  },
  notifications: {
    unifiedPush: { ...UNIFIED_PUSH_DEFAULTS },
    smtp: {
      enabled: false,
      from: '',
      replyTo: '',
      transport: {
        type: MailTransportType.Smtp,
        ignoreCert: false,
        host: '',
        port: 587,
        secure: false,
        username: '',
        password: '',
      },
    },
  },
  templates: {
    email: {
      welcomeTemplate: '',
      albumInviteTemplate: '',
      albumUpdateTemplate: '',
      invitationFirstLine: '',
      showBranding: true,
    },
  },
  user: {
    deleteDelay: 7,
    newUserStorageQuota: null,
  },
  smartAlbums: smartAlbumsDefaults,
  frameleafCloud: frameleafCloudDefaults,
  libraryCare: libraryCareDefaults,
  editing: editingDefaults,
  help: helpDefaults,
  icloud: icloudDefaults,
  sharedLinks: sharedLinksDefaults,
});

/**
 * FL-885: resolves Library Assistant settings, falling back to defaults when an older
 * configuration omits `localFeatures.assistant`.
 */
export const assistantSettings = (
  config: Pick<SystemConfig, 'localFeatures'>,
): SystemConfig['localFeatures']['assistant'] =>
  (config.localFeatures as Partial<SystemConfig['localFeatures']>).assistant ?? defaults.localFeatures.assistant;
