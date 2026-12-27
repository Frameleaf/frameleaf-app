import { createHash } from 'node:crypto';
import z from 'zod';
import { parseBoundClipResult } from 'src/utils/clip-embedding.js';
import { parseBoundDescriptionResult } from 'src/utils/description-result.js';
import { loadDesktopModelCatalogue } from 'src/utils/desktop-model-catalogue.js';
import { parseBoundFaceResult } from 'src/utils/face-result.js';
import { parseBoundOcrResult } from 'src/utils/ocr-result.js';

const V3_MAX_BINARY_BASE64_BYTES = 8 * 1024 * 1024;
const V3_MAX_ARTIFACT_UPLOAD_BYTES = 512 * 1024 * 1024;
const BINARY_OUTPUT_WORKLOADS = new Set([
  'inpaint',
  'object-removal',
  'subject-matte',
  'voice-cleanup',
  'music-gen',
  'semantic-mask',
  'generative-edit',
  'restoration-faithful',
  'restoration-creative',
  'photo-repair',
  'colourise',
  'interpolation',
]);
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const BinaryBase64ResultSchema = z.object({
  kind: z.literal('binary-base64').optional(),
  mimeType: z.string().min(1).max(128).optional(),
  base64: z.string().min(1),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  bytes: z.number().int().min(1).max(V3_MAX_BINARY_BASE64_BYTES).optional(),
});

const ArtifactUploadResultSchema = z.object({
  kind: z.literal('artifact-upload').optional(),
  artifactId: z.uuid(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().min(1).max(V3_MAX_ARTIFACT_UPLOAD_BYTES),
  mimeType: z.string().min(1).max(128).optional(),
});

export const assertDesktopBinaryResult = (
  result: unknown,
  expectedKind?: 'json' | 'binary-base64' | 'artifact-upload',
  expectedSha256?: string,
  expectedBytes?: number,
): void => {
  if (expectedKind === 'artifact-upload') {
    const parsed = ArtifactUploadResultSchema.parse(result);
    if (expectedSha256 && parsed.sha256 !== expectedSha256) {
      throw new Error('desktop_result_invalid');
    }
    if (expectedBytes !== undefined && parsed.bytes !== expectedBytes) {
      throw new Error('desktop_result_invalid');
    }
    return;
  }
  const parsed = BinaryBase64ResultSchema.parse(result);
  if (parsed.base64.length % 4 !== 0 || !STRICT_BASE64_RE.test(parsed.base64)) {
    throw new Error('desktop_result_invalid');
  }
  const bytes = Buffer.from(parsed.base64, 'base64');
  if (bytes.length === 0 || bytes.length > V3_MAX_BINARY_BASE64_BYTES || bytes.toString('base64') !== parsed.base64) {
    throw new Error('desktop_result_invalid');
  }
  const digest = createHash('sha256').update(bytes).digest('hex');
  const providedSha256 = parsed.sha256 ?? expectedSha256;
  if (!providedSha256 || providedSha256 !== digest || (expectedSha256 && expectedSha256 !== digest)) {
    throw new Error('desktop_result_invalid');
  }
  if (
    (parsed.bytes !== undefined && parsed.bytes !== bytes.length) ||
    (expectedBytes !== undefined && expectedBytes !== bytes.length)
  ) {
    throw new Error('desktop_result_invalid');
  }
};

/**
 * Whether a desktop's result has the shape its task's model returns, checked with the parsers the server
 * later decodes it with. Throws `desktop_result_invalid`, so a malformed result is refused when it is
 * submitted instead of being acknowledged and failing the job at decode.
 */
export const assertDesktopResult = (
  task: { modelKey: string },
  result: unknown,
  envelope?: { resultKind?: 'json' | 'binary-base64' | 'artifact-upload'; resultSha256?: string; resultBytes?: number },
): void => {
  try {
    const workload = task.modelKey.split(':', 1)[0];
    if (envelope?.resultKind === 'binary-base64' || envelope?.resultKind === 'artifact-upload') {
      if (!BINARY_OUTPUT_WORKLOADS.has(workload)) {
        throw new Error('binary result is not allowed for this workload');
      }
      assertDesktopBinaryResult(result, envelope.resultKind, envelope.resultSha256, envelope.resultBytes);
      return;
    }
    if (task.modelKey.startsWith('face:')) parseBoundFaceResult(result);
    else if (task.modelKey.startsWith('ocr:')) parseBoundOcrResult(result);
    else if (task.modelKey.startsWith('description:')) parseBoundDescriptionResult(result);
    else if (task.modelKey.startsWith('clip:')) {
      const catalogue = loadDesktopModelCatalogue();
      const profile = catalogue.profiles.find((item) => item.modelKey === task.modelKey);
      if (!profile) throw new Error('unknown model');
      parseBoundClipResult(result, profile);
    } else {
      if (!result || typeof result !== 'object' || Array.isArray(result)) {
        throw new Error('expected JSON object result');
      }
      if ('base64' in result) {
        if (!BINARY_OUTPUT_WORKLOADS.has(workload)) {
          throw new Error('binary result is not allowed for this workload');
        }
        assertDesktopBinaryResult(result, 'binary-base64', envelope?.resultSha256, envelope?.resultBytes);
      } else if ('artifactId' in result) {
        if (!BINARY_OUTPUT_WORKLOADS.has(workload)) {
          throw new Error('artifact result is not allowed for this workload');
        }
        assertDesktopBinaryResult(result, 'artifact-upload', envelope?.resultSha256, envelope?.resultBytes);
      }
    }
  } catch (error) {
    throw new Error('desktop_result_invalid', { cause: error });
  }
};
