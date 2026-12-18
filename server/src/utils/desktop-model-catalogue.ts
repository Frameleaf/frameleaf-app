import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import z from 'zod';
import { CLIP_MODEL_INFO } from 'src/constants.js';
import { DESCRIPTION_TASK, parseBoundDescriptionResult } from 'src/utils/description-result.js';
import { DESKTOP_V3_WORKLOAD_KEYS, DesktopV3WorkloadKeySchema } from 'src/utils/desktop-gpu-policy.js';
import { parseBoundFaceResult } from 'src/utils/face-result.js';
import { canonicalJson } from 'src/utils/object.js';
import { parseBoundOcrResult } from 'src/utils/ocr-result.js';

// Release-owned defaults per model (runtime f2c451a6); legacy keys remain available for already-bound work.
export const desktopImageModelKeys = Object.freeze({
  ocr: Object.freeze({
    'PP-OCRv5_mobile': 'ocr:533efbe4ddb6ab944a5820269d6ab5e5bc2ba15be6a85ef4c1a9f8e21bfc2dc6',
    'PP-OCRv5_server': 'ocr:6e38121026683b5b78fc07bf59cb52347b348db1f6868a050a868712d5e4fab3',
  }),
  face: Object.freeze({
    buffalo_l: 'face:fa45e38988d792cebb928a7a6e6953cd086f5fcc8a2117b476da77f792d95c2c',
    antelopev2: 'face:c0d072bdd543c5576821a851143e1920fdc41a61c2ec5499aec3e2f53c5fb81a',
    buffalo_s: 'face:99e33c6c4c6d638de1d5226d2c97d10aba31253b5746dd8355548f8ca4b575c9',
    buffalo_m: 'face:9744ca6f8fb5deea855f25b3affc9078292d1dc8a30d2461a748d449165f3aa1',
  }),
});
/** The released key for `modelName`, or undefined when the release has none (never an inherited property). */
export const desktopImageModelKey = (workload: 'ocr' | 'face', modelName: string): string | undefined => {
  const keys: Readonly<Record<string, string>> = desktopImageModelKeys[workload];
  return Object.hasOwn(keys, modelName) ? keys[modelName] : undefined;
};

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
type VerifiedFixture = { bytes: Buffer; digest: string };
let activeFixtureCache: Map<string, VerifiedFixture> | null = null;
const decodeVerifiedFixture = (encoded: string): VerifiedFixture | null => {
  const cached = activeFixtureCache?.get(encoded);
  if (cached) return cached;
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length === 0 || bytes.length > 16 * 1024 * 1024 || bytes.toString('base64') !== encoded) {
    return null;
  }
  const verified = { bytes, digest: sha(bytes) };
  activeFixtureCache?.set(encoded, verified);
  return verified;
};
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const relative = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) =>
      !/[\\:]/.test(value) &&
      !/\p{Control}/u.test(value) &&
      value
        .split('/')
        .every(
          (part) =>
            !!part &&
            part !== '.' &&
            part !== '..' &&
            !/[. ]$/.test(part) &&
            !/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(part.split('.', 1)[0]),
        ),
  );
const model = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/),
  task: z.enum([
    'clip',
    'ocr',
    'facial-recognition',
    DESCRIPTION_TASK,
    'face-eye-score',
    'animal-detect',
    'animal-embed',
    'pet-recognition',
    'nsfw-detection',
    'inpaint',
    'scan-split',
    'video-moment-captions',
    'subject-matte',
    'voice-cleanup',
    'music',
    'music-gen',
    'transcribe',
    'speech-transcribe',
    'translate',
    'speech-translate',
    'assistant-plan',
    'restoration-faithful',
    'restoration-creative',
    'photo-repair',
    'colourise',
    'interpolation',
    'generative-edit',
    'semantic-mask',
  ]),
  type: z.enum([
    'textual',
    'visual',
    'detection',
    'recognition',
    'embedding',
    'audio',
    'generation',
    'restoration',
    'interpolation',
    'segmentation',
    'translation',
    'planning',
    'split',
  ]),
  artifacts: z
    .record(relative, digest)
    .refine((value) => Object.keys(value).length > 0 && Object.keys(value).length <= 4096),
});
const desktopWorkloadPrefixPattern = DESKTOP_V3_WORKLOAD_KEYS.join('|');
const modelKey = z.string().regex(new RegExp(`^(${desktopWorkloadPrefixPattern}):[a-f0-9]{64}$`));
const spec = z.strictObject({
  protocolVersion: z.union([z.literal(1), z.literal(3)]),
  // FD-31: a description runs in the runtime's own llama.cpp process; v3 workloads may declare an execution engine.
  engine: z.enum(['qwen-gguf', 'onnx', 'whisper', 'ctranslate2', 'torch', 'pro-gpu']).optional(),
  modelKey,
  provider: z.enum([
    'CPUExecutionProvider',
    'CUDAExecutionProvider',
    'CoreMLExecutionProvider',
    'OpenVINOExecutionProvider',
    'MIGraphXExecutionProvider',
    'DmlExecutionProvider',
    'nv_tensorrt_rtx',
    'MetalExecutionProvider',
    'VulkanExecutionProvider',
    'ProGpuCuda',
    'ProGpuMps',
  ]),
  models: z.array(model).min(1).max(4),
  entries: z.record(z.string(), z.json()),
  preprocessingSha256: digest,
  fixtureFile: relative.refine(
    (value) => !value.includes('/') && !['qualification.json', 'report.json'].includes(value),
  ),
  fixtureKind: z.enum(['text', 'image', 'audio', 'video']),
  fixtureSha256: digest,
  expectedOutput: z.record(z.string(), z.json()),
  minMemoryBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  deadlineSeconds: z.number().int().min(1).max(600),
});
const profile = z
  .strictObject({
    modelKey,
    modelName: model.shape.name,
    workload: DesktopV3WorkloadKeySchema,
    runtimeSourceRevision: z.string().regex(/^[a-f0-9]{40}$/),
    modelSnapshotRevision: z.string().regex(/^[a-f0-9]{40}$/),
    embeddingDimensions: z.number().int().min(1).max(65_536).optional(),
    spec,
    fixtureBase64: z.string().min(1).max(22_369_624),
    artifactBytes: z.record(
      relative,
      z
        .number()
        .int()
        .min(0)
        .max(32 * 1024 ** 3),
    ),
  })
  .superRefine((value, context) => {
    const invalid = () => context.addIssue({ code: 'custom', message: 'desktop_model_profile_invalid' });
    const selected = value.spec.models[0];
    const isV3 = value.spec.protocolVersion === 3;
    const identity = {
      protocolVersion: value.spec.protocolVersion,
      entries: value.spec.entries,
      models: value.spec.models,
      preprocessingSha256: value.spec.preprocessingSha256,
    };
    if (
      value.modelKey !== value.spec.modelKey ||
      value.modelKey !== `${value.workload}:${sha(canonicalJson(identity))}`
    ) {
      invalid();
      return;
    }

    if (!isV3) {
      if (
        !(['clip', 'ocr', 'face', 'description'] as string[]).includes(value.workload) ||
        value.spec.models.length > 2 ||
        (value.spec.fixtureKind !== 'text' && value.spec.fixtureKind !== 'image') ||
        ![
          'CPUExecutionProvider',
          'CUDAExecutionProvider',
          'CoreMLExecutionProvider',
          'OpenVINOExecutionProvider',
          'MIGraphXExecutionProvider',
        ].includes(value.spec.provider) ||
        value.modelName !== selected.name ||
        value.spec.models.some(
          (item) =>
            item.name !== value.modelName ||
            item.task !==
              (value.workload === 'face'
                ? 'facial-recognition'
                : value.workload === 'description'
                  ? DESCRIPTION_TASK
                  : value.workload),
        ) ||
        (value.spec.engine === 'qwen-gguf') !== (value.workload === 'description') ||
        (value.workload === 'clip' &&
          (value.spec.models.length !== 1 ||
            value.embeddingDimensions === undefined ||
            CLIP_MODEL_INFO[value.modelName]?.dimSize !== value.embeddingDimensions)) ||
        ((value.workload === 'ocr' || value.workload === 'description') && value.embeddingDimensions !== undefined) ||
        (value.workload === 'face' && value.embeddingDimensions !== 512)
      )
        invalid();
      if (value.workload === 'clip') {
        const type = value.spec.fixtureKind === 'text' ? 'textual' : 'visual';
        const entry = value.spec.entries.clip;
        if (
          selected.type !== type ||
          !entry ||
          typeof entry !== 'object' ||
          Array.isArray(entry) ||
          Object.keys(entry).join(',') !== type
        )
          invalid();
        else {
          const actual = entry[type];
          if (
            !actual ||
            typeof actual !== 'object' ||
            Array.isArray(actual) ||
            actual.modelName !== value.modelName ||
            Object.keys(value.spec.entries).join(',') !== 'clip'
          )
            invalid();
        }
      } else if (value.workload === 'description') {
        // The binding takes no options: its prompt and limits are its own (native_qwen.py).
        const entries = z
          .strictObject({
            [DESCRIPTION_TASK]: z.strictObject({
              visual: z.strictObject({ modelName: z.literal(value.modelName), options: z.strictObject({}) }),
            }),
          })
          .safeParse(value.spec.entries);
        if (
          !entries.success ||
          value.spec.fixtureKind !== 'image' ||
          value.spec.provider !== 'CPUExecutionProvider' ||
          value.spec.models.length !== 1 ||
          selected.type !== 'visual' ||
          Object.keys(selected.artifacts).filter((name) => /^visual\/(model|mmproj)\.gguf$/.test(name)).length !== 2
        )
          invalid();
      } else {
        const entries = (
          value.workload === 'face'
            ? z.strictObject({
                'facial-recognition': z.strictObject({
                  detection: z.strictObject({
                    modelName: z.literal(value.modelName),
                    options: z.strictObject({ minScore: z.number().min(0.1).max(1) }),
                  }),
                  recognition: z.strictObject({ modelName: z.literal(value.modelName) }),
                }),
              })
            : z.strictObject({
                ocr: z.strictObject({
                  detection: z.strictObject({
                    modelName: z.literal(value.modelName),
                    options: z.strictObject({
                      minScore: z.number().min(0.1).max(1),
                      maxResolution: z.number().int().positive(),
                    }),
                  }),
                  recognition: z.strictObject({
                    modelName: z.literal(value.modelName),
                    options: z.strictObject({
                      minScore: z.number().min(0.1).max(1),
                    }),
                  }),
                }),
              })
        ).safeParse(value.spec.entries);
        if (
          !entries.success ||
          value.spec.fixtureKind !== 'image' ||
          value.spec.models.length !== 2 ||
          value.spec.models
            .map((item) => item.type)
            .sort()
            .join(',') !== 'detection,recognition' ||
          value.spec.models.some((item) => canonicalJson(item.artifacts) !== canonicalJson(selected.artifacts))
        )
          invalid();
      }
      const ref = `models--frameleaf--${value.modelName}/refs/main`;
      if (
        selected.artifacts[ref] !== sha(value.modelSnapshotRevision) ||
        value.artifactBytes[ref] !== Buffer.byteLength(value.modelSnapshotRevision)
      )
        invalid();
      const names = Object.keys(selected.artifacts).sort();
      if (
        canonicalJson(names) !== canonicalJson(Object.keys(value.artifactBytes).sort()) ||
        new Set(names.map((name) => name.toLowerCase())).size !== names.length ||
        Object.values(value.artifactBytes).reduce((a, b) => a + b, 0) > 10 * 1024 ** 3
      )
        invalid();
    } else {
      // Protocol v3 profiles support all 24 workloads, multi-repo models (e.g. OCR language packs),
      // GPU providers for descriptions/Qwen, and decoupled runtimeOptions (validated at dispatch time).
      const mergedArtifacts: Record<string, string> = {};
      for (const item of value.spec.models) {
        for (const [artifactPath, artifactDigest] of Object.entries(item.artifacts)) {
          if (Object.hasOwn(mergedArtifacts, artifactPath) && mergedArtifacts[artifactPath] !== artifactDigest) {
            invalid();
            return;
          }
          mergedArtifacts[artifactPath] = artifactDigest;
        }
      }
      const ref = `models--frameleaf--${value.modelName}/refs/main`;
      const hasPrimaryModel = value.spec.models.some((item) => item.name === value.modelName);
      if (
        !hasPrimaryModel ||
        (Object.hasOwn(mergedArtifacts, ref) &&
          (mergedArtifacts[ref] !== sha(value.modelSnapshotRevision) ||
            value.artifactBytes[ref] !== Buffer.byteLength(value.modelSnapshotRevision)))
      ) {
        invalid();
      }
      const names = Object.keys(mergedArtifacts).sort();
      if (
        canonicalJson(names) !== canonicalJson(Object.keys(value.artifactBytes).sort()) ||
        new Set(names.map((name) => name.toLowerCase())).size !== names.length ||
        Object.values(value.artifactBytes).reduce((a, b) => a + b, 0) > 64 * 1024 ** 3
      ) {
        invalid();
      }
      if (value.workload === 'clip') {
        const expectedDim = CLIP_MODEL_INFO[value.modelName]?.dimSize;
        if (
          value.embeddingDimensions === undefined ||
          (expectedDim !== undefined && expectedDim !== value.embeddingDimensions)
        ) {
          invalid();
        }
      }
    }

    const verifiedFixture = decodeVerifiedFixture(value.fixtureBase64);
    if (!verifiedFixture) {
      invalid();
      return;
    }
    if (verifiedFixture.digest !== value.spec.fixtureSha256) invalid();
    const fixture = verifiedFixture.bytes;
    if (value.spec.fixtureKind === 'text' && !Buffer.from(fixture.toString('utf8'), 'utf8').equals(fixture)) invalid();
    if (!isV3) {
      if (value.workload === 'description') {
        try {
          parseBoundDescriptionResult(value.spec.expectedOutput);
        } catch {
          invalid();
        }
        if (fixture.length < 24 || !fixture.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
          invalid();
        return;
      }
      try {
        if (value.workload === 'face') {
          const result = parseBoundFaceResult(value.spec.expectedOutput);
          if (
            result['facial-recognition'].length === 0 ||
            fixture.length < 24 ||
            !fixture.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
            fixture.readUInt32BE(16) !== result.imageWidth ||
            fixture.readUInt32BE(20) !== result.imageHeight
          )
            invalid();
        } else if (value.workload === 'ocr') {
          const result = parseBoundOcrResult(value.spec.expectedOutput);
          if (
            result.ocr.text.length === 0 ||
            fixture.length < 24 ||
            !fixture.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
            fixture.readUInt32BE(16) !== result.imageWidth ||
            fixture.readUInt32BE(20) !== result.imageHeight
          )
            invalid();
        } else {
          const clip = value.spec.expectedOutput.clip;
          const vector: unknown = typeof clip === 'string' ? JSON.parse(clip) : null;
          if (
            !Array.isArray(vector) ||
            vector.length !== value.embeddingDimensions ||
            vector.some((v: unknown) => typeof v !== 'number' || !Number.isFinite(v))
          )
            invalid();
          const keys = Object.keys(value.spec.expectedOutput).sort().join(',');
          if (value.spec.fixtureKind === 'text') {
            if (keys !== 'clip') invalid();
          } else if (
            keys !== 'clip,imageHeight,imageWidth' ||
            fixture.length < 24 ||
            !fixture.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
            fixture.readUInt32BE(16) !== value.spec.expectedOutput.imageWidth ||
            fixture.readUInt32BE(20) !== value.spec.expectedOutput.imageHeight
          )
            invalid();
        }
      } catch {
        invalid();
      }
    } else if (value.spec.fixtureKind === 'image' && fixture.length < 24) {
      invalid();
    }
  });
const fixturesSchema = z.record(digest, z.string().min(1).max(22_369_624)).superRefine((value, context) => {
  for (const [hash, encoded] of Object.entries(value)) {
    const verified = decodeVerifiedFixture(encoded);
    if (!verified || verified.digest !== hash) {
      context.addIssue({ code: 'custom', message: 'desktop_model_fixture_invalid' });
      return;
    }
  }
});

/**
 * Resolves a top-level `fixtures` map (keyed by `spec.fixtureSha256`) onto profiles that omit
 * inline `fixtureBase64`, so on-disk catalogues avoid repeating multi-megabyte fixtures while
 * every parsed profile and HTTP response carries inline `fixtureBase64`.
 */
export const hydrateDesktopModelCatalogue = (value: unknown): unknown => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const raw = value as Record<string, unknown>;
  if (!Object.hasOwn(raw, 'fixtures')) return value;
  const fixtures = fixturesSchema.parse(raw.fixtures);
  const { fixtures: _omitted, ...rest } = raw;
  if (!Array.isArray(rest.profiles)) return rest;
  return {
    ...rest,
    profiles: rest.profiles.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
      const item = entry as Record<string, unknown>;
      if (Object.hasOwn(item, 'fixtureBase64')) return item;
      const itemSpec = item.spec;
      const hash =
        itemSpec && typeof itemSpec === 'object' && !Array.isArray(itemSpec)
          ? (itemSpec as Record<string, unknown>).fixtureSha256
          : undefined;
      if (typeof hash === 'string' && Object.hasOwn(fixtures, hash)) {
        return { ...item, fixtureBase64: fixtures[hash] };
      }
      return item;
    }),
  };
};

const catalogueSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    epoch: z.number().int().positive(),
    profiles: z.array(profile).min(1).max(4096),
  })
  .refine(
    (value) =>
      new Set(value.profiles.map((p) => `${p.modelKey}:${p.spec.provider}:${p.runtimeSourceRevision}`)).size ===
      value.profiles.length,
  );
export type DesktopV3ModelCatalogue = z.infer<typeof catalogueSchema>;
export type DesktopV3ModelProfile = z.infer<typeof profile>;

/**
 * Legacy-narrowed TypeScript projection kept compatible with `LocalPinnedModel` (`cloud-model-identity.ts`)
 * while `parseDesktopModelCatalogue` / `loadDesktopV3ModelCatalogue` validate all v1 and v3 profiles at runtime.
 */
export type DesktopModelProfile = Omit<DesktopV3ModelProfile, 'workload' | 'spec'> & {
  workload: 'clip' | 'ocr' | 'face' | 'description';
  spec: Omit<DesktopV3ModelProfile['spec'], 'fixtureKind' | 'provider'> & {
    provider:
      | 'CPUExecutionProvider'
      | 'CUDAExecutionProvider'
      | 'CoreMLExecutionProvider'
      | 'OpenVINOExecutionProvider'
      | 'MIGraphXExecutionProvider';
    fixtureKind: 'text' | 'image';
  };
};
export type DesktopModelCatalogue = Omit<DesktopV3ModelCatalogue, 'profiles'> & {
  profiles: DesktopModelProfile[];
};

/** Validates release-owned catalogue data; parsing arbitrary data does not authorize a model grant. */
export const parseDesktopV3ModelCatalogue = (value: unknown): DesktopV3ModelCatalogue => {
  const previousCache = activeFixtureCache;
  activeFixtureCache = previousCache ?? new Map();
  try {
    return catalogueSchema.parse(hydrateDesktopModelCatalogue(value));
  } finally {
    activeFixtureCache = previousCache;
  }
};

export const parseDesktopModelCatalogue = (value: unknown): DesktopModelCatalogue =>
  parseDesktopV3ModelCatalogue(value) as unknown as DesktopModelCatalogue;

let releasedCatalogueJson: { profiles: Record<string, unknown>[] } | undefined;
let releasedCatalogue: DesktopV3ModelCatalogue | undefined;

export const loadDesktopModelCatalogueJson = (): { profiles: Record<string, unknown>[] } => {
  if (!releasedCatalogueJson) {
    const raw = readFileSync(join(import.meta.dirname, '../../resources/desktop/model-catalogue.json'), 'utf8');
    releasedCatalogueJson = hydrateDesktopModelCatalogue(JSON.parse(raw)) as { profiles: Record<string, unknown>[] };
  }
  return releasedCatalogueJson;
};

export const loadDesktopV3ModelCatalogue = (): DesktopV3ModelCatalogue => {
  releasedCatalogue ??= parseDesktopV3ModelCatalogue(loadDesktopModelCatalogueJson());
  return releasedCatalogue;
};

const byModelKey = <T extends { modelKey?: unknown }>(profiles: readonly T[]): ReadonlyMap<string, readonly T[]> => {
  const map = new Map<string, T[]>();
  for (const profile of profiles) {
    const key = String(profile.modelKey);
    const list = map.get(key);
    if (list) list.push(profile);
    else map.set(key, [profile]);
  }
  return map;
};

let releasedProfilesByKey: ReadonlyMap<string, readonly DesktopV3ModelProfile[]> | undefined;
let releasedJsonProfilesByKey: ReadonlyMap<string, readonly Record<string, unknown>[]> | undefined;

/** The released catalogue's profiles by model key (one key can have a profile per provider and runtime). */
export const loadDesktopV3ModelProfilesByKey = (): ReadonlyMap<string, readonly DesktopV3ModelProfile[]> => {
  releasedProfilesByKey ??= byModelKey(loadDesktopV3ModelCatalogue().profiles);
  return releasedProfilesByKey;
};

/** `loadDesktopModelCatalogueJson`'s profiles by model key. */
export const loadDesktopModelCatalogueJsonByKey = (): ReadonlyMap<string, readonly Record<string, unknown>[]> => {
  releasedJsonProfilesByKey ??= byModelKey(loadDesktopModelCatalogueJson().profiles);
  return releasedJsonProfilesByKey;
};

export const loadDesktopModelCatalogue = (): DesktopModelCatalogue =>
  loadDesktopV3ModelCatalogue() as unknown as DesktopModelCatalogue;

export const matchDesktopModelProfile = (
  catalogue: DesktopModelCatalogue | DesktopV3ModelCatalogue,
  modelName: string,
  entries: unknown,
  runtimeSourceRevision: string,
  provider: string,
): DesktopV3ModelProfile | undefined =>
  (catalogue as DesktopV3ModelCatalogue).profiles.find(
    (profile) =>
      profile.modelName === modelName &&
      profile.runtimeSourceRevision === runtimeSourceRevision &&
      profile.spec.provider === provider &&
      canonicalJson(profile.spec.entries) === canonicalJson(entries),
  );

export const createDesktopModelChallenge = (
  profile: DesktopModelProfile | DesktopV3ModelProfile,
  challengeId: string,
) => {
  const id = z
    .uuidv4()
    .refine((value) => value === value.toLowerCase())
    .parse(challengeId);
  const extensionMap: Record<DesktopV3ModelProfile['spec']['fixtureKind'], string> = {
    text: 'txt',
    image: 'png',
    audio: 'wav',
    video: 'mp4',
  };
  const extension = extensionMap[profile.spec.fixtureKind];
  const specJson = canonicalJson({ ...profile.spec, fixtureFile: `${id}.${extension}` });
  return { specJson, bindingSha256: sha(specJson), fixtureBase64: profile.fixtureBase64 };
};
