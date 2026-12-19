import { createHash } from 'node:crypto';
import z from 'zod';
import type { MlEndpoint } from 'src/repositories/machine-learning.repository.js';
import { MlDestinationKind } from 'src/enum.js';
import { assetSourceSnapshotSchema } from 'src/utils/asset-source-authority.js';
import { DESKTOP_V3_WORKLOAD_KEYS, DesktopV3WorkloadKeySchema } from 'src/utils/desktop-gpu-policy.js';
import { canonicalJson } from 'src/utils/object.js';

const route = {
  policyRevision: z.uuid(),
  // Written by servers before desktop auto-setup; routes no longer decide desktop work.
  routeRevision: z.uuid().optional(),
  destinationId: z.uuid(),
  kind: z.enum([MlDestinationKind.Local, MlDestinationKind.Lan]),
  endpointSha256: z.string().regex(/^[a-f0-9]{64}$/),
  modelName: z.string().min(1).max(256),
};
const common = {
  ...route,
  source: assetSourceSnapshotSchema,
  job: z.strictObject({ id: z.uuid(), token: z.uuid() }),
};
const face = z.strictObject({
  enabled: z.boolean(),
  modelName: z.string().min(1).max(128),
  minScore: z.number().min(0.1).max(1),
  maxDistance: z.number().min(0.1).max(2),
  minFaces: z.number().int().positive(),
});
export const desktopMlDisclosureSchema = z.discriminatedUnion('version', [
  z.strictObject({ ...common, version: z.literal(1), indexRevision: z.uuid(), spaceKey: z.string().min(1).max(256) }),
  z.strictObject({
    ...common,
    version: z.literal(2),
    workload: z.literal('ocr'),
    modelKey: z.string().regex(/^ocr:[a-f0-9]{64}$/),
    ocr: z.strictObject({
      enabled: z.boolean(),
      modelName: z.string().min(1).max(128),
      minDetectionScore: z.number().min(0).max(1),
      minRecognitionScore: z.number().min(0).max(1),
      maxResolution: z.number().int().positive(),
      documentFields: z.boolean(),
    }),
  }),
  z.strictObject({
    ...common,
    version: z.literal(3),
    workload: z.literal('face'),
    modelKey: z.string().regex(/^face:[a-f0-9]{64}$/),
    face,
  }),
  // FD-31: a photo description, run with the catalogue's GGUF build of the configured model.
  z.strictObject({
    ...common,
    // none for an enrichment plan's, which runs outside the queue
    job: common.job.optional(),
    version: z.literal(5),
    workload: z.literal('description'),
    modelKey: z.string().regex(/^description:[a-f0-9]{64}$/),
  }),
  // FL-1058: a gallery guest's selfie. No library asset or queued job stands behind it; the request that
  // holds it waits for the result and discards the task, so nothing about the selfie outlives the search.
  z.strictObject({
    ...route,
    version: z.literal(4),
    workload: z.literal('guest-face'),
    modelKey: z.string().regex(/^face:[a-f0-9]{64}$/),
    face,
  }),
  // Protocol v3 dynamic workloads & server-only media-grant path authority (SPEC §2.2.E: never sent to Desktop).
  z.strictObject({
    ...route,
    version: z.literal(6),
    workload: DesktopV3WorkloadKeySchema,
    modelKey: z.string().regex(new RegExp(`^(${DESKTOP_V3_WORKLOAD_KEYS.join('|')}):[a-f0-9]{64}$`)),
    source: assetSourceSnapshotSchema.optional(),
    job: z.strictObject({ id: z.uuid(), token: z.uuid() }).optional(),
    inputGrant: z
      .strictObject({
        kind: z.literal('media-grant'),
        fileSha256: z.string().regex(/^[a-f0-9]{64}$/),
        bytes: z
          .number()
          .int()
          .min(1)
          .max(2 * 1024 * 1024 * 1024),
        mimeType: z.string().min(1).max(128),
        path: z.string().min(1).max(4096),
        expiresAt: z.iso.datetime(),
      })
      .optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  }),
]);
export type DesktopMlDisclosure = z.infer<typeof desktopMlDisclosureSchema>;
export const desktopEndpointDigest = (endpoint: Pick<MlEndpoint, 'url' | 'authToken'>) =>
  createHash('sha256')
    .update(canonicalJson({ url: endpoint.url, authToken: endpoint.authToken ?? null }))
    .digest('hex');
