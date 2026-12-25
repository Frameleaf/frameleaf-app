import { Injectable, Optional } from '@nestjs/common';
import { type Transaction, sql } from 'kysely';
import { createHash, randomUUID } from 'node:crypto';
import { open, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import z from 'zod';
import type { DB } from 'src/schema/index.js';
import type { DesktopModelProfile } from 'src/utils/desktop-model-catalogue.js';
import { OnEvent } from 'src/decorators.js';
import { MlDestinationKind, MlWorkload, SystemMetadataKey } from 'src/enum.js';
import { afterJobCommit, deferJobAdoption, jobSignal, queueExecution } from 'src/queue/context.js';
import { deferJobUntilDependency } from 'src/queue/dependency.js';
import { QUEUE_TIMING } from 'src/queue/types.js';
import {
  type DesktopClipIndexBinding,
  DesktopClipIndexRepository,
} from 'src/repositories/desktop-clip-index.repository.js';
import {
  DesktopMlRepository,
  DesktopMlRequest,
  type DesktopWorkerGrant,
} from 'src/repositories/desktop-ml.repository.js';
import {
  type DesktopPoolOptions,
  type DesktopTaskRunner,
  MachineLearningRepository,
  type MlSelection,
  type ModelPayload,
} from 'src/repositories/machine-learning.repository.js';
import { workerMetrics } from 'src/repositories/metrics.repository.js';
import { MlDestinationRepository } from 'src/repositories/ml-destination.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { DesktopAssistancePolicyService } from 'src/services/desktop-assistance-policy.service.js';
import { assertAssetSource } from 'src/utils/asset-source-authority.js';
import { parseBoundClipResult } from 'src/utils/clip-embedding.js';
import { parseBoundDescriptionResult } from 'src/utils/description-result.js';
import { desktopAuthorityFor, householdDevices } from 'src/utils/desktop-assistance-policy.js';
import { descriptionEntries, desktopDescriptionProfile } from 'src/utils/desktop-description.js';
import { desktopFaceProfile, faceEntries } from 'src/utils/desktop-face.js';
import {
  DEFAULT_DESKTOP_AFFINITY_CONFIG,
  DESKTOP_AFFINITY_METADATA_KEY,
  DESKTOP_ARTIFACT_METADATA_KEY,
  DesktopAffinityConfigSchema,
  type DesktopV3WorkloadKey,
  HIGH_PRIORITY_DESKTOP_LANE,
  normalizeDesktopWorkloadKey,
  stripDesktopV3ConfigEnvelope,
  validateDesktopRuntimeOptions,
} from 'src/utils/desktop-gpu-policy.js';
import {
  type DesktopMlDisclosure,
  desktopEndpointDigest,
  desktopMlDisclosureSchema,
} from 'src/utils/desktop-ml-disclosure.js';
import { loadDesktopV3ModelCatalogue } from 'src/utils/desktop-model-catalogue.js';
import { desktopOcrProfile, ocrEntries } from 'src/utils/desktop-ocr.js';
import { DATABASE_ACQUIRE_TIMEOUT_MS } from 'src/utils/execution-database.js';
import { parseBoundFaceResult } from 'src/utils/face-result.js';
import { isLockedPath, readPlainFile } from 'src/utils/locked-read.js';
import { resolveEndpoint } from 'src/utils/ml-destination.js';
import { canonicalJson } from 'src/utils/object.js';
import { parseBoundOcrResult } from 'src/utils/ocr-result.js';

export type DesktopTaskInputPayload = {
  buffer?: Buffer;
  streamPath?: string;
  mimeType?: string;
  bytes?: number;
};

@Injectable()
export class DesktopMlService {
  constructor(
    private repository: DesktopMlRepository,
    private index: DesktopClipIndexRepository,
    private policies?: DesktopAssistancePolicyService,
    private routes?: MlDestinationRepository,
    private machineLearning?: MachineLearningRepository,
    @Optional() private systemMetadataRepository?: SystemMetadataRepository,
  ) {}

  @OnEvent({ name: 'AppBootstrap' })
  onBootstrap() {
    if (!this.machineLearning) throw new Error('desktop_pool_authority_unavailable');
    this.machineLearning.setDesktopPoolSelector(this.selectBackgroundPool.bind(this));
  }

  @OnEvent({ name: 'AppShutdown' })
  onShutdown() {
    this.machineLearning?.setDesktopPoolSelector(null);
  }

  async selectBackgroundPool(selection: MlSelection, options: DesktopPoolOptions): Promise<MlSelection> {
    if (
      options.workloadKey &&
      [MlDestinationKind.Local, MlDestinationKind.Lan].includes(selection.kind) &&
      !selection.endpoint.cloud
    ) {
      return this.selectV3BackgroundPool(selection, options);
    }
    if (options.guestOwnerId !== undefined) return this.selectGuestFacePool(selection, options);
    const context = queueExecution.getStore();
    if (![MlDestinationKind.Local, MlDestinationKind.Lan].includes(selection.kind) || selection.endpoint.cloud) {
      return selection;
    }
    if (!context && !options.jobId && selection.workload === MlWorkload.Clip) {
      if (!this.policies || !this.routes) throw new Error('desktop_pool_authority_unavailable');
      const policy = await this.policies.snapshot();
      const clipModelName = options.modelName || this.machineLearning?.getClipModelName?.();
      if (!clipModelName) return selection;
      const selected = await this.index.selectProfile(clipModelName, 'text');
      if (!selected) return selection;
      const textModelKey = selected.binding.space.textModelKeys[0] ?? selected.binding.space.visualModelKey;
      // The words are one person's and come from no photo, so only that person's own computers may read them;
      // without one, or when the caller did not say whose they are, the destination itself encodes them.
      const resolvedOwnerId = options.ownerId;
      const account = resolvedOwnerId ? policy.accounts[resolvedOwnerId] : undefined;
      if (!resolvedOwnerId || !account) return selection;
      if (
        options.requireReady &&
        !(await this.repository.hasReadyWorker(resolvedOwnerId, textModelKey, { household: false }))
      )
        return selection;
      const assertAuthority = async (tx?: Transaction<DB>) => {
        await this.policies!.assertCurrent(resolvedOwnerId, account.revisionId, tx);
        await this.routes!.assertDesktopDestination(selection, tx, selection.workload);
        await options.assertConfig(tx);
      };
      await assertAuthority();
      return this.selectClipPool(selection, {
        ownerId: resolvedOwnerId,
        authorityKey: account.revisionId,
        binding: selected.binding,
        disclosure: {
          version: 6,
          workload: 'clip',
          policyRevision: account.revisionId,
          destinationId: selection.destinationId,
          kind: selection.kind as MlDestinationKind.Local | MlDestinationKind.Lan,
          endpointSha256: desktopEndpointDigest(selection.endpoint),
          modelName: clipModelName,
          modelKey: textModelKey,
        },
        assertAuthority,
      });
    }
    if (
      // an enrichment plan describes photos outside the queue, naming each one
      (!context && !(options.description && options.sourceAssetId)) ||
      !(
        [MlWorkload.Clip, MlWorkload.Ocr, MlWorkload.Face].includes(selection.workload) ||
        (selection.workload === MlWorkload.Enrichment && options.description)
      )
    )
      return selection;
    if (!this.policies || !this.routes) throw new Error('desktop_pool_authority_unavailable');
    // A desktop stands in for any home destination the work was admitted to, whichever route sent it there.
    const policy = await this.policies.snapshot();
    const sources = context?.sourceAuthorities;
    const source = options.sourceAssetId
      ? (sources?.get(options.sourceAssetId) ?? (await this.repository.assetSource(options.sourceAssetId)))
      : options.jobId
        ? sources?.get(options.jobId)
        : sources?.size === 1
          ? sources.values().next().value
          : undefined;
    // Whose photo this is cannot be told (no source was recorded for the job, or several were and the job did
    // not say which): no desktop may be chosen for it, so the destination itself does the work. It must not
    // wait: nothing that would settle the owner is coming.
    if (!source) return selection;
    const ownerId = source.ownerId;
    // FL-1484: the owner's own desktop assistance, else a computer that works on everyone's photos at home
    const account = desktopAuthorityFor(policy, ownerId);
    if (!account) return selection;
    // A household computer never takes another account's Locked photo, so such a photo is not offered to one:
    // without the owner's own desktop assistance it stays on this server, and readiness counts only their computers.
    const locked = householdDevices(policy).size > 0 && (await this.repository.isLockedAsset(source.snapshot.assetId));
    if (locked && !policy.accounts[ownerId]) return selection;
    const ready = (modelKey: string) =>
      !options.requireReady || this.repository.hasReadyWorker(ownerId, modelKey, { household: !locked });
    const assertAuthority = async (tx?: Transaction<DB>) => {
      await this.policies!.assertCurrent(ownerId, account.revisionId, tx);
      await this.routes!.assertDesktopDestination(selection, tx, selection.workload);
      await options.assertConfig(tx);
      await source.assertCurrent(tx);
    };
    await assertAuthority();
    if (selection.workload === MlWorkload.Face && context) {
      if (!options.face) throw new Error('desktop_pool_model_unavailable');
      let profile: DesktopModelProfile;
      try {
        profile = desktopFaceProfile(options.face);
      } catch {
        // These settings have no desktop profile (a slider moved off its default): no desktop can run the job,
        // so the destination itself does. It must not wait for settings no desktop will ever be offered.
        return selection;
      }
      if (!(await ready(profile.modelKey))) {
        const v3Fallback = (() => {
          try {
            return desktopFaceProfile(options.face!, undefined, { preferV3: true });
          } catch {
            return;
          }
        })();
        if (!v3Fallback || v3Fallback.modelKey === profile.modelKey || !(await ready(v3Fallback.modelKey))) {
          return selection;
        }
        profile = v3Fallback;
      }
      return this.selectImagePool(selection, {
        ownerId,
        profile,
        assertAuthority,
        disclosure: {
          version: 3,
          workload: 'face',
          source: source.snapshot,
          policyRevision: account.revisionId,
          destinationId: selection.destinationId,
          kind: selection.kind as MlDestinationKind.Local | MlDestinationKind.Lan,
          endpointSha256: desktopEndpointDigest(selection.endpoint),
          modelName: options.modelName,
          modelKey: profile.modelKey,
          face: structuredClone(options.face),
          job: { id: context.claim.id, token: context.claim.token },
        },
      });
    }
    if (selection.workload === MlWorkload.Enrichment) {
      let profile: DesktopModelProfile;
      try {
        profile = desktopDescriptionProfile(options.description!.modelName);
      } catch {
        // The configured model has no desktop build: the destination itself describes the photo.
        return selection;
      }
      if (!(await ready(profile.modelKey))) {
        const v3Fallback = (() => {
          try {
            return desktopDescriptionProfile(options.description!.modelName, undefined, { preferV3: true });
          } catch {
            return;
          }
        })();
        if (!v3Fallback || v3Fallback.modelKey === profile.modelKey || !(await ready(v3Fallback.modelKey))) {
          return selection;
        }
        profile = v3Fallback;
      }
      return this.selectImagePool(selection, {
        ownerId,
        profile,
        assertAuthority,
        disclosure: {
          version: 5,
          workload: 'description',
          source: source.snapshot,
          policyRevision: account.revisionId,
          destinationId: selection.destinationId,
          kind: selection.kind as MlDestinationKind.Local | MlDestinationKind.Lan,
          endpointSha256: desktopEndpointDigest(selection.endpoint),
          modelName: options.modelName,
          modelKey: profile.modelKey,
          ...(context && { job: { id: context.claim.id, token: context.claim.token } }),
        },
      });
    }
    if (!context) return selection;
    if (selection.workload === MlWorkload.Ocr) {
      if (!options.ocr) throw new Error('desktop_pool_model_unavailable');
      let profile: DesktopModelProfile;
      try {
        profile = desktopOcrProfile(options.ocr);
      } catch {
        // These settings have no desktop profile (a slider moved off its default): no desktop can run the job,
        // so the destination itself does. It must not wait for settings no desktop will ever be offered.
        return selection;
      }
      if (!(await ready(profile.modelKey))) {
        const v3Fallback = (() => {
          try {
            return desktopOcrProfile(options.ocr!, undefined, { preferV3: true });
          } catch {
            return;
          }
        })();
        if (!v3Fallback || v3Fallback.modelKey === profile.modelKey || !(await ready(v3Fallback.modelKey))) {
          return selection;
        }
        profile = v3Fallback;
      }
      return this.selectOcrPool(selection, {
        ownerId,
        profile,
        assertAuthority,
        disclosure: {
          version: 2,
          workload: 'ocr',
          source: source.snapshot,
          policyRevision: account.revisionId,
          destinationId: selection.destinationId,
          kind: selection.kind as MlDestinationKind.Local | MlDestinationKind.Lan,
          endpointSha256: desktopEndpointDigest(selection.endpoint),
          modelName: options.modelName,
          modelKey: profile.modelKey,
          ocr: structuredClone(options.ocr),
          job: { id: context.claim.id, token: context.claim.token },
        },
      });
    }
    const selected = await this.index.selectProfile(options.modelName, 'image');
    // No desktop has been granted smart search yet, so none can take this job: the destination itself does.
    if (!selected) return selection;
    if (!(await ready(selected.binding.space.visualModelKey))) return selection;
    return this.selectClipPool(selection, {
      ownerId,
      authorityKey: account.revisionId,
      binding: selected.binding,
      disclosure: {
        version: 1,
        source: source.snapshot,
        policyRevision: account.revisionId,
        destinationId: selection.destinationId,
        kind: selection.kind as MlDestinationKind.Local | MlDestinationKind.Lan,
        endpointSha256: desktopEndpointDigest(selection.endpoint),
        modelName: options.modelName,
        indexRevision: selected.binding.revisionId,
        spaceKey: selected.binding.space.spaceKey,
        job: { id: context.claim.id, token: context.claim.token },
      },
      assertAuthority,
    });
  }

  /**
   * FL-1058: a gallery guest's selfie goes to the photographer's own Frameleaf Desktop helpers (never a
   * household computer) when the Face route sends work there. The waiting request owns the task: it is
   * discarded with the result, and no queued job or library photo stands behind it.
   */
  private async selectGuestFacePool(selection: MlSelection, options: DesktopPoolOptions): Promise<MlSelection> {
    if (
      selection.workload !== MlWorkload.Face ||
      ![MlDestinationKind.Local, MlDestinationKind.Lan].includes(selection.kind) ||
      selection.endpoint.cloud ||
      !options.face
    )
      return selection;
    if (!this.policies || !this.routes) throw new Error('desktop_pool_authority_unavailable');
    const ownerId = z.uuid().parse(options.guestOwnerId);
    const account = (await this.policies.snapshot()).accounts[ownerId];
    if (!account) return selection;
    let profile: DesktopModelProfile;
    try {
      profile = desktopFaceProfile(options.face);
    } catch {
      return selection;
    }
    if (
      options.requireReady &&
      !(await this.repository.hasReadyWorker(ownerId, profile.modelKey, { household: false }))
    )
      return selection;
    const endpoint = Object.freeze({ ...selection.endpoint });
    const disclosure: DesktopMlDisclosure = {
      version: 4,
      workload: 'guest-face',
      policyRevision: account.revisionId,
      destinationId: selection.destinationId,
      kind: selection.kind as MlDestinationKind.Local | MlDestinationKind.Lan,
      endpointSha256: desktopEndpointDigest(endpoint),
      modelName: options.modelName,
      modelKey: profile.modelKey,
      face: structuredClone(options.face),
    };
    const assertAuthority = async (tx?: Transaction<DB>) => {
      await this.policies!.assertCurrent(ownerId, account.revisionId, tx);
      await this.routes!.assertDesktopDestination(selection, tx, MlWorkload.Face);
      await options.assertConfig(tx);
      await endpoint.assertAuthority?.();
    };
    await assertAuthority();
    return Object.freeze({
      ...selection,
      endpoint,
      desktopFace: async (payload: ModelPayload, entries: unknown) => {
        if (!('imagePath' in payload) || canonicalJson(entries) !== canonicalJson(profile.spec.entries))
          throw new Error('desktop_pool_profile_changed');
        await assertAuthority();
        return this.dispatch({
          request: {
            ownerId,
            // Unique per search: a guest task never matches another search's result.
            authorityKey: randomUUID(),
            disclosure,
            modelKey: profile.modelKey,
            config: profile.spec.entries,
            input: await readClipInput(payload),
            inputKind: 'image',
            deadlineAt: new Date(Date.now() + 25_000),
          },
          assertAuthority,
          decodeResult: parseBoundFaceResult,
          forget: true,
        });
      },
    });
  }

  selectClipPool(
    selection: MlSelection,
    options: {
      ownerId: string;
      authorityKey: string;
      binding: DesktopClipIndexBinding;
      disclosure?: DesktopMlDisclosure;
      assertAuthority: (tx?: Transaction<DB>) => Promise<void>;
    },
  ): MlSelection {
    const context = queueExecution.getStore();
    if (!context && options.disclosure?.version !== 6) throw new Error('desktop_pool_queue_required');
    if (
      selection.workload !== MlWorkload.Clip ||
      ![MlDestinationKind.Local, MlDestinationKind.Lan].includes(selection.kind) ||
      selection.endpoint.cloud ||
      selection.desktopClip ||
      typeof selection.endpoint.assertAuthority !== 'function'
    )
      throw new Error('desktop_pool_selection_invalid');
    const ownerId = z.uuid().parse(options.ownerId);
    const policy = z.string().min(1).max(256).parse(options.authorityKey);
    const binding = structuredClone(options.binding);
    const disclosure = options.disclosure ? structuredClone(options.disclosure) : undefined;
    const authorize = options.assertAuthority;
    const endpoint = Object.freeze({ ...selection.endpoint });
    const claim = context
      ? {
          id: context.claim.id,
          token: context.claim.token,
          deadlineAt: context.claim.startedAt.getTime() + context.claim.deadlineMs,
        }
      : undefined;
    const assertClaim = () => {
      if (!context || !claim) return;
      context.signal.throwIfAborted();
      if (context.claim.id !== claim.id || context.claim.token !== claim.token)
        throw new Error('desktop_pool_queue_changed');
    };
    const authorityKey = claim
      ? createHash('sha256')
          .update(
            canonicalJson({
              policy,
              ownerId,
              destinationId: selection.destinationId,
              binding,
              claim,
              disclosure: disclosure ?? null,
            }),
          )
          .digest('hex')
      : randomUUID();
    const assertAuthority = async (tx?: Transaction<DB>) => {
      assertClaim();
      await authorize(tx);
      await this.index.assertCurrent(binding, tx);
      await endpoint.assertAuthority!();
      assertClaim();
    };
    return Object.freeze({
      ...selection,
      endpoint,
      desktopClip: async (payload, profile) => {
        if (context && queueExecution.getStore() !== context) throw new Error('desktop_pool_queue_changed');
        if (![binding.space.visualModelKey, ...binding.space.textModelKeys].includes(profile.modelKey))
          throw new Error('desktop_pool_profile_changed');
        await assertAuthority();
        const input = await readClipInput(payload);
        return this.dispatch({
          request: {
            ownerId,
            authorityKey,
            disclosure,
            modelKey: profile.modelKey,
            config: {
              ...profile.spec.entries,
              ...(!context ? { priority: HIGH_PRIORITY_DESKTOP_LANE } : {}),
            },
            input,
            inputKind: profile.spec.fixtureKind === 'image' ? 'image' : 'text',
            deadlineAt: new Date(
              Math.min(
                claim?.deadlineAt ?? Number.MAX_SAFE_INTEGER,
                Date.now() + Math.min(600, profile.spec.deadlineSeconds) * 1000,
              ),
            ),
          },
          assertAuthority,
          decodeResult: (value) => {
            parseBoundClipResult(value, profile);
            return structuredClone(value);
          },
          signal: context?.signal,
          forget: !context,
        });
      },
    });
  }

  private selectOcrPool(
    selection: MlSelection,
    options: {
      ownerId: string;
      profile: DesktopModelProfile;
      disclosure: DesktopMlDisclosure;
      assertAuthority: (tx?: Transaction<DB>) => Promise<void>;
    },
  ): MlSelection {
    return this.selectImagePool(selection, options);
  }

  private selectImagePool(
    selection: MlSelection,
    options: {
      ownerId: string;
      profile: DesktopModelProfile;
      disclosure: DesktopMlDisclosure;
      assertAuthority: (tx?: Transaction<DB>) => Promise<void>;
    },
  ): MlSelection {
    const context = queueExecution.getStore();
    const profile = structuredClone(options.profile);
    if (
      (!context && profile.workload !== 'description') ||
      selection.desktopFace ||
      selection.desktopOcr ||
      selection.desktopClip ||
      selection.desktopDescription ||
      typeof selection.endpoint.assertAuthority !== 'function'
    )
      throw new Error('desktop_pool_selection_invalid');
    const ownerId = z.uuid().parse(options.ownerId);
    const disclosure = structuredClone(options.disclosure);
    const endpoint = Object.freeze({ ...selection.endpoint });
    const claim = context && {
      id: context.claim.id,
      token: context.claim.token,
      deadlineAt: context.claim.startedAt.getTime() + context.claim.deadlineMs,
    };
    const authorityKey = claim
      ? createHash('sha256')
          .update(canonicalJson({ ownerId, profile: profile.modelKey, disclosure, claim }))
          .digest('hex')
      : randomUUID();
    const assertAuthority = async (tx?: Transaction<DB>) => {
      context?.signal.throwIfAborted();
      if (context && (context.claim.id !== claim!.id || context.claim.token !== claim!.token))
        throw new Error('desktop_pool_queue_changed');
      await options.assertAuthority(tx);
      await endpoint.assertAuthority!();
      context?.signal.throwIfAborted();
    };
    const hook =
      profile.workload === 'face'
        ? 'desktopFace'
        : profile.workload === 'description'
          ? 'desktopDescription'
          : 'desktopOcr';
    return Object.freeze({
      ...selection,
      endpoint,
      [hook]: async (payload: ModelPayload, entries: unknown, runtimeOptions?: Record<string, unknown>) => {
        if (queueExecution.getStore() !== context || !('imagePath' in payload)) {
          throw new Error('desktop_pool_profile_changed');
        }
        const matchesDefaultEntries = canonicalJson(entries) === canonicalJson(profile.spec.entries);
        const matchesIdentity =
          profile.spec.protocolVersion === 3 || runtimeOptions !== undefined ? true : matchesDefaultEntries;
        if (!matchesIdentity) throw new Error('desktop_pool_profile_changed');
        await assertAuthority();
        const input = await readClipInput(payload);
        const includeRuntimeOptions =
          profile.spec.protocolVersion === 3 && runtimeOptions !== undefined && Object.keys(runtimeOptions).length > 0;
        const validatedRuntimeOptions = includeRuntimeOptions
          ? validateDesktopRuntimeOptions(profile.workload, runtimeOptions)
          : undefined;
        const taskConfig: Record<string, unknown> = {
          ...profile.spec.entries,
          ...(validatedRuntimeOptions ? { runtimeOptions: validatedRuntimeOptions } : {}),
        };
        return this.dispatch({
          request: {
            ownerId,
            authorityKey,
            disclosure,
            modelKey: profile.modelKey,
            config: taskConfig,
            input,
            inputKind: 'image',
            deadlineAt: new Date(
              Math.min(
                claim?.deadlineAt ?? Number.MAX_SAFE_INTEGER,
                Date.now() + Math.min(600, profile.spec.deadlineSeconds) * 1000,
              ),
            ),
          },
          assertAuthority,
          decodeResult: (value) =>
            profile.workload === 'face'
              ? parseBoundFaceResult(value)
              : profile.workload === 'description'
                ? parseBoundDescriptionResult(value)
                : parseBoundOcrResult(value),
          signal: context?.signal,
          forget: !context,
        });
      },
    });
  }

  private async selectV3BackgroundPool(selection: MlSelection, options: DesktopPoolOptions): Promise<MlSelection> {
    if (!this.policies || !this.routes) return selection;
    const workloadKey = normalizeDesktopWorkloadKey(options.workloadKey ?? '') as DesktopV3WorkloadKey | null;
    if (!workloadKey) return selection;
    if (this.systemMetadataRepository) {
      const rawAffinity = await this.systemMetadataRepository.get(DESKTOP_AFFINITY_METADATA_KEY as SystemMetadataKey);
      const affinity = DesktopAffinityConfigSchema.safeParse(rawAffinity ?? DEFAULT_DESKTOP_AFFINITY_CONFIG);
      const mode = affinity.success ? affinity.data.workloads?.[workloadKey] : undefined;
      if (mode === 'server-only' || mode === 'cloud') return selection;
    }
    const requestedProfileModelName =
      workloadKey === 'assistant-plan' && options.modelName === 'Qwen3-8B'
        ? 'qwen3-8b-q4'
        : workloadKey === 'nsfw-detection'
          ? options.modelName.split('/').at(-1)
          : options.modelName;
    const catalogue = loadDesktopV3ModelCatalogue();
    const profile =
      catalogue.profiles.find(
        (item) =>
          item.workload === workloadKey &&
          item.spec.protocolVersion === 3 &&
          (!requestedProfileModelName || item.modelName === requestedProfileModelName),
      ) ?? catalogue.profiles.find((item) => item.workload === workloadKey && item.spec.protocolVersion === 3);
    if (!profile) return selection;
    // The check that Locks photos runs the model the settings name, never another one in its place.
    if (workloadKey === 'nsfw-detection' && profile.modelName !== requestedProfileModelName) return selection;

    const context = queueExecution.getStore();
    const sources = context?.sourceAuthorities;
    const recorded = options.sourceAssetId
      ? (sources?.get(options.sourceAssetId) ?? (await this.repository.assetSource(options.sourceAssetId)))
      : options.jobId && sources
        ? sources.get(options.jobId)
        : sources?.size === 1
          ? sources.values().next().value
          : undefined;
    const ownerId = options.ownerId ?? options.guestOwnerId ?? recorded?.ownerId;
    if (!ownerId) return selection;
    // A photo of someone else's that this person may use says nothing about whose computers may see it.
    const source = recorded?.ownerId === ownerId ? recorded : undefined;
    const policy = await this.policies.snapshot();
    const account = desktopAuthorityFor(policy, ownerId);
    if (!account) return selection;
    // A computer working for other accounts takes only a known photo that is not Locked, as the claim does
    // (`mayRun`); anything else (text, a photo not named) is for the owner's own computers.
    const household =
      !!source && householdDevices(policy).size > 0 && !(await this.repository.isLockedAsset(source.snapshot.assetId));
    if (!household && !policy.accounts[ownerId]) return selection;
    if (options.requireReady && !(await this.repository.hasReadyWorker(ownerId, profile.modelKey, { household }))) {
      return selection;
    }

    const endpoint = Object.freeze({ ...selection.endpoint });
    const desktopTask: DesktopTaskRunner = async ({
      workload,
      modelName,
      input,
      config,
      runtimeOptions,
      priority,
      timeoutMs,
      decodeResult,
    }) => {
      const resolvedWorkload = normalizeDesktopWorkloadKey(workload) ?? workloadKey;
      const rawModelName = modelName ?? options.modelName;
      const requestedModelName =
        resolvedWorkload === 'assistant-plan' && rawModelName === 'Qwen3-8B' ? 'qwen3-8b-q4' : rawModelName;
      const resolvedProfile =
        catalogue.profiles.find(
          (item) =>
            item.workload === resolvedWorkload &&
            item.spec.protocolVersion === 3 &&
            (!requestedModelName || item.modelName === requestedModelName),
        ) ??
        catalogue.profiles.find((item) => item.workload === resolvedWorkload && item.spec.protocolVersion === 3) ??
        profile;
      const grantLimit = 16 * 1024 * 1024;
      let inputBytes: Buffer;
      let inputGrantForDisclosure:
        | {
            kind: 'media-grant';
            fileSha256: string;
            bytes: number;
            mimeType: string;
            path: string;
            expiresAt: string;
          }
        | undefined;
      let inputGrantForConfig:
        | {
            kind: 'media-grant';
            fileSha256: string;
            bytes: number;
            mimeType: string;
            expiresAt: string;
          }
        | undefined;
      if (Buffer.isBuffer(input)) {
        inputBytes = input;
      } else if ('text' in input) {
        inputBytes = Buffer.from(input.text, 'utf8');
      } else if ('imagePath' in input) {
        inputBytes = await readClipInput({ imagePath: input.imagePath });
      } else {
        const fileStat = await stat(input.filePath);
        if (fileStat.size <= grantLimit) {
          inputBytes = await readPlainFile(input.filePath, { maxBytes: grantLimit });
        } else {
          const fileSha256 = await hashFileSha256(input.filePath);
          const expiresAt = new Date(Date.now() + Math.min(600_000, timeoutMs ?? 300_000)).toISOString();
          const mimeType = input.mimeType ?? 'application/octet-stream';
          inputGrantForConfig = { kind: 'media-grant', fileSha256, bytes: fileStat.size, mimeType, expiresAt };
          inputGrantForDisclosure = { ...inputGrantForConfig, path: input.filePath };
          inputBytes = Buffer.from(canonicalJson(inputGrantForConfig), 'utf8');
        }
      }
      const rawRuntimeOptions = runtimeOptions ?? options.runtimeOptions;
      const validatedRuntimeOptions = rawRuntimeOptions
        ? validateDesktopRuntimeOptions(resolvedWorkload, rawRuntimeOptions)
        : undefined;
      const effectivePriority = priority ?? options.priority ?? (context ? 0 : HIGH_PRIORITY_DESKTOP_LANE);
      const taskConfig: Record<string, unknown> = {
        ...config,
        ...resolvedProfile.spec.entries,
        ...(effectivePriority > 0 ? { priority: effectivePriority } : {}),
        ...(validatedRuntimeOptions ? { runtimeOptions: validatedRuntimeOptions } : {}),
        ...(inputGrantForConfig ? { inputGrant: inputGrantForConfig } : {}),
      };
      const disclosure: DesktopMlDisclosure = {
        version: 6,
        workload: resolvedProfile.workload,
        policyRevision: account.revisionId,
        destinationId: selection.destinationId,
        kind: selection.kind as MlDestinationKind.Local | MlDestinationKind.Lan,
        endpointSha256: desktopEndpointDigest(endpoint),
        modelName: resolvedProfile.modelName,
        modelKey: resolvedProfile.modelKey,
        ...(source ? { source: source.snapshot } : {}),
        ...(context ? { job: { id: context.claim.id, token: context.claim.token } } : {}),
        ...(inputGrantForDisclosure ? { inputGrant: inputGrantForDisclosure } : {}),
      };
      const assertAuthority = async (tx?: Transaction<DB>) => {
        await this.policies!.assertCurrent(ownerId, account.revisionId, tx);
        await options.assertConfig(tx);
        if (source) await source.assertCurrent(tx);
        await endpoint.assertAuthority?.();
      };
      return this.dispatch({
        request: {
          ownerId,
          authorityKey: randomUUID(),
          disclosure,
          modelKey: resolvedProfile.modelKey,
          config: taskConfig,
          input: inputBytes,
          inputKind: inputGrantForConfig || 'text' in (input as object) ? 'text' : 'image',
          deadlineAt: new Date(
            Math.min(
              Date.now() + 600_000,
              Date.now() + Math.min(600_000, timeoutMs ?? resolvedProfile.spec.deadlineSeconds * 1000),
            ),
          ),
        },
        assertAuthority,
        decodeResult: decodeResult ?? ((value) => value),
        forget: !context,
      });
    };
    return Object.freeze({
      ...selection,
      endpoint,
      desktopTask,
    });
  }

  async authorizeTask(
    task: {
      ownerId: string;
      modelKey: string;
      config: Record<string, unknown>;
      disclosure: unknown;
    },
    tx: Transaction<DB>,
  ): Promise<void> {
    const parsed = desktopMlDisclosureSchema.safeParse(task.disclosure);
    if (!parsed.success) throw new Error('desktop_input_authority_invalid');
    const authority = parsed.data;
    if (authority.version !== 4 && authority.version !== 6 && task.ownerId !== authority.source.ownerId)
      throw new Error('desktop_input_owner_changed');
    if (authority.version === 6 && authority.source && task.ownerId !== authority.source.ownerId)
      throw new Error('desktop_input_owner_changed');
    if (!this.policies || !this.machineLearning) throw new Error('desktop_input_authority_unavailable');
    await this.policies.assertCurrent(task.ownerId, authority.policyRevision, tx);
    const routes = new MlDestinationRepository(tx);
    const destination = await routes.getById(authority.destinationId);
    const endpoint = destination && resolveEndpoint(destination);
    if (
      !destination ||
      destination.kind !== authority.kind ||
      !endpoint ||
      desktopEndpointDigest(endpoint) !== authority.endpointSha256
    )
      throw new Error('desktop_pool_destination_changed');
    const selection = { destinationId: destination.id, kind: destination.kind, endpoint };
    await routes.assertRecoveryAuthority(destination);
    const baseTaskConfig = stripDesktopV3ConfigEnvelope(task.config);
    switch (authority.version) {
      case 3:
      case 4: {
        await routes.assertDesktopDestination(selection, tx, MlWorkload.Face);
        const profile = desktopFaceProfile(authority.face, authority.modelKey);
        if (
          task.modelKey !== authority.modelKey ||
          profile.modelKey !== task.modelKey ||
          authority.modelName !== authority.face.modelName ||
          (profile.spec.protocolVersion !== 3 &&
            canonicalJson(baseTaskConfig) !== canonicalJson(faceEntries(authority.face))) ||
          (profile.spec.protocolVersion === 3 && canonicalJson(baseTaskConfig) !== canonicalJson(profile.spec.entries))
        )
          throw new Error('desktop_pool_profile_changed');
        await this.machineLearning.assertDesktopFaceConfig(selection, baseTaskConfig, tx, authority.face);
        // FL-1058: a guest selfie has no library photo or queued job; its request discards the task when done.
        if (authority.version === 4) return;
        break;
      }
      case 5: {
        await routes.assertDesktopDestination(selection, tx, MlWorkload.Enrichment);
        const profile = desktopDescriptionProfile(authority.modelName, authority.modelKey);
        if (
          task.modelKey !== authority.modelKey ||
          profile.modelKey !== task.modelKey ||
          canonicalJson(baseTaskConfig) !== canonicalJson(descriptionEntries(profile.modelName))
        )
          throw new Error('desktop_pool_profile_changed');
        await this.machineLearning.assertDesktopDescriptionConfig(selection, authority.modelName, tx);
        break;
      }
      case 2: {
        await routes.assertDesktopDestination(selection, tx, MlWorkload.Ocr);
        const profile = desktopOcrProfile(authority.ocr, authority.modelKey);
        if (
          task.modelKey !== authority.modelKey ||
          profile.modelKey !== task.modelKey ||
          authority.modelName !== authority.ocr.modelName ||
          (profile.spec.protocolVersion !== 3 &&
            canonicalJson(baseTaskConfig) !== canonicalJson(ocrEntries(authority.ocr))) ||
          (profile.spec.protocolVersion === 3 && canonicalJson(baseTaskConfig) !== canonicalJson(profile.spec.entries))
        )
          throw new Error('desktop_pool_profile_changed');
        await this.machineLearning.assertDesktopOcrConfig(selection, baseTaskConfig, tx, authority.ocr);
        break;
      }
      case 6: {
        if (task.modelKey !== authority.modelKey) {
          throw new Error('desktop_pool_profile_changed');
        }
        if (authority.inputGrant && new Date(authority.inputGrant.expiresAt).getTime() <= Date.now()) {
          throw new Error('desktop_input_grant_expired');
        }
        if (authority.source) {
          await assertAssetSource(tx, authority.source);
        }
        if (authority.job) {
          const { rows } = await sql`SELECT id FROM job WHERE id=${authority.job.id}::uuid
            AND token=${authority.job.token}::uuid AND state='active' AND "cancelRequestedAt" IS NULL
            AND "leaseExpiresAt">clock_timestamp()`.execute(tx);
          if (rows.length !== 1) throw new Error('desktop_pool_queue_changed');
        }
        return;
      }
      default: {
        await routes.assertDesktopDestination(selection, tx);
        await this.machineLearning.assertDesktopPoolConfig(selection, authority.modelName, tx);
        const binding = await this.index.getActive(tx);
        if (
          !binding ||
          binding.revisionId !== authority.indexRevision ||
          binding.space.spaceKey !== authority.spaceKey ||
          ![binding.space.visualModelKey, ...binding.space.textModelKeys].includes(task.modelKey)
        )
          throw new Error('desktop_clip_index_changed');
      }
    }
    await assertAssetSource(tx, authority.source);
    // A plan's description has no queued job: the plan waits for it and discards the task.
    if (!authority.job) return;
    const { rows } = await sql`SELECT id FROM job WHERE id=${authority.job.id}::uuid
      AND token=${authority.job.token}::uuid AND state='active' AND "cancelRequestedAt" IS NULL
      AND "leaseExpiresAt">clock_timestamp()`.execute(tx);
    if (rows.length !== 1) throw new Error('desktop_pool_queue_changed');
  }

  input(grant: DesktopWorkerGrant, attemptId: string): Promise<Buffer | undefined> {
    return this.repository.input(grant, attemptId, (task, tx) => this.authorizeTask(task, tx));
  }

  async readInput(grant: DesktopWorkerGrant, attemptId: string): Promise<DesktopTaskInputPayload | undefined> {
    const attempt = await this.repository.readAttemptInput(grant, attemptId, (task, tx) =>
      this.authorizeTask(task, tx),
    );
    if (!attempt) return undefined;
    const disclosure = desktopMlDisclosureSchema.safeParse(attempt.task.disclosure);
    if (disclosure.success && disclosure.data.version === 6 && disclosure.data.inputGrant) {
      const mediaGrant = disclosure.data.inputGrant;
      if (new Date(mediaGrant.expiresAt).getTime() <= Date.now()) {
        throw new Error('desktop_input_grant_expired');
      }
      const fileStat = await stat(mediaGrant.path);
      if (!fileStat.isFile() || fileStat.size !== mediaGrant.bytes) {
        throw new Error('desktop_input_changed');
      }
      return {
        streamPath: mediaGrant.path,
        mimeType: mediaGrant.mimeType,
        bytes: mediaGrant.bytes,
      };
    }
    if (!attempt.input) return undefined;
    return {
      buffer: attempt.input,
      mimeType: attempt.task.inputKind === 'image' ? 'application/octet-stream' : 'text/plain; charset=utf-8',
      bytes: attempt.input.length,
    };
  }

  async dispatch<T>(options: {
    request: DesktopMlRequest;
    assertAuthority: (tx?: Transaction<DB>) => Promise<void>;
    decodeResult: (value: unknown) => T;
    signal?: AbortSignal;
    /** Delete the task outright when done, keeping no consumed row. */
    forget?: boolean;
  }): Promise<T> {
    const remaining = options.request.deadlineAt.getTime() - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0 || remaining > 600_000)
      throw new Error('desktop_deadline_invalid');
    const context = queueExecution.getStore();
    const canDefer = !!context && !context.claim.data.operationId;
    // Leave the live NAS claim time to cancel private work, discard it and persist its dependency wait.
    const cleanupReserve = 3 * DATABASE_ACQUIRE_TIMEOUT_MS;
    if (canDefer && remaining <= cleanupReserve) {
      deferJobUntilDependency('destination-unavailable');
      throw new Error('desktop_helper_unavailable');
    }
    // How long a task may sit with no desktop holding it before the job stops waiting on desktops.
    // When a ready desktop is actively executing other leased work (saturated rather than offline),
    // allow a longer grace window and defer as capacity (flat retry) rather than unavailable (10m backoff).
    const unclaimedWindow = Math.max(0, Math.min(QUEUE_TIMING.scan, remaining - cleanupReserve));
    const busyUnclaimedWindow = Math.max(unclaimedWindow, Math.min(3 * QUEUE_TIMING.scan, remaining - cleanupReserve));
    let unclaimed = { generation: 0, since: performance.now() };
    const parent = jobSignal();
    const signal = AbortSignal.any([
      AbortSignal.timeout(remaining),
      ...(parent ? [parent] : []),
      ...(options.signal ? [options.signal] : []),
    ]);
    signal.throwIfAborted();
    await options.assertAuthority();
    signal.throwIfAborted();
    let task: Awaited<ReturnType<DesktopMlRepository['create']>>;
    try {
      task = await this.repository.create(options.request);
    } catch (error) {
      if (canDefer && error instanceof Error && error.message === 'desktop_broker_busy')
        deferJobUntilDependency('destination-capacity');
      throw error;
    }
    let deferred = false;
    let lastLiveCheck: number | undefined;
    try {
      while (true) {
        signal.throwIfAborted();
        const row = await this.repository.result(task.id);
        signal.throwIfAborted();
        if (!row || row.state === 'cancelled') throw new Error('desktop_inference_cancelled');
        if (row.state === 'failed') throw new Error('desktop_inference_failed');
        if (
          canDefer &&
          row.state === 'running' &&
          (lastLiveCheck === undefined || performance.now() - lastLiveCheck >= 10_000)
        ) {
          lastLiveCheck = performance.now();
          const live = await this.repository.hasLiveAttempt(task.id);
          signal.throwIfAborted();
          if (!live) {
            deferJobUntilDependency('destination-unavailable');
            throw new Error('desktop_helper_unavailable');
          }
        }
        // Nobody took it, or the desktop that had it handed it back (paused, stopped) or failed it, and
        // nobody has taken it since: the job goes back to its processing order instead of waiting here.
        if (canDefer && row.state === 'pending') {
          if (row.generation !== unclaimed.generation)
            unclaimed = { generation: row.generation, since: performance.now() };
          const waited = performance.now() - unclaimed.since;
          if (waited >= unclaimedWindow) {
            const busy =
              typeof this.repository.hasActiveWorker === 'function'
                ? await this.repository.hasActiveWorker(options.request.ownerId, options.request.modelKey)
                : false;
            signal.throwIfAborted();
            if (!busy || waited >= busyUnclaimedWindow) {
              deferJobUntilDependency(busy ? 'destination-capacity' : 'destination-unavailable');
              throw new Error('desktop_helper_unavailable');
            }
          }
        }
        if (row.state === 'completed') {
          if (row.authorityKey !== options.request.authorityKey || row.modelKey !== options.request.modelKey)
            throw new Error('desktop_result_identity_changed');
          let stagedAttemptId: string | undefined;
          let result: unknown;
          try {
            const hydrated = await this.hydrateArtifactResultIfNeeded(row.result);
            stagedAttemptId = hydrated.stagedAttemptId;
            result = options.decodeResult(hydrated.result);
          } finally {
            if (stagedAttemptId) {
              await this.cleanupStagedArtifact(stagedAttemptId);
            }
          }
          await options.assertAuthority();
          signal.throwIfAborted();
          deferred = deferJobAdoption(async (tx) => {
            signal.throwIfAborted();
            await options.assertAuthority(tx);
            signal.throwIfAborted();
            await this.repository.assertAdoption(task.id, task, tx);
          });
          if (deferred) {
            await afterJobCommit(() => {
              workerMetrics?.observeDesktopResultAdoption();
              return this.repository.discard(task.id);
            });
          } else {
            await this.repository.assertAdoption(task.id, task);
          }
          signal.throwIfAborted();
          return result as T;
        }
        if (typeof this.repository.waitForResult === 'function') {
          await this.repository.waitForResult(task.id, 1000, signal);
        } else {
          await setTimeout(1000, undefined, { signal });
        }
      }
    } finally {
      // No cleanup uses the cancelled parent signal: fencing the worker must still finish.
      if (!deferred) {
        await this.repository.cancel(task.id);
        await (options.forget ? this.repository.discard(task.id, true) : this.repository.discard(task.id));
      }
    }
  }

  private async hydrateArtifactResultIfNeeded(raw: unknown): Promise<{ result: unknown; stagedAttemptId?: string }> {
    if (
      !raw ||
      typeof raw !== 'object' ||
      Array.isArray(raw) ||
      !('artifactId' in raw) ||
      typeof (raw as { artifactId?: unknown }).artifactId !== 'string' ||
      ('base64' in raw && typeof (raw as { base64?: unknown }).base64 === 'string')
    ) {
      return { result: raw };
    }
    const envelope = raw as { artifactId: string; sha256?: string; bytes?: number };
    if (!this.systemMetadataRepository?.get) {
      throw new Error('desktop_artifact_unavailable');
    }
    const stored = (await this.systemMetadataRepository.get(
      DESKTOP_ARTIFACT_METADATA_KEY as SystemMetadataKey,
    )) as Record<
      string,
      Record<
        string,
        {
          artifactId?: string;
          sequence?: number;
          sha256?: string;
          bytes?: number;
          path?: string;
        }
      >
    > | null;
    if (!stored) {
      throw new Error('desktop_artifact_unavailable');
    }
    let stagedAttemptId: string | undefined;
    let chunks: Array<{
      artifactId?: string;
      sequence?: number;
      sha256?: string;
      bytes?: number;
      path?: string;
    }> = [];
    for (const [attemptId, attemptEntries] of Object.entries(stored)) {
      const matched = Object.values(attemptEntries ?? {})
        .filter((entry) => entry && entry.artifactId === envelope.artifactId)
        .sort((a, b) => (a.sequence ?? -1) - (b.sequence ?? -1));
      if (matched.length > 0) {
        stagedAttemptId = attemptId;
        chunks = matched;
        break;
      }
    }
    if (!stagedAttemptId || chunks.length === 0) {
      throw new Error('desktop_artifact_unavailable');
    }
    const buffers: Buffer[] = [];
    const hash = createHash('sha256');
    let totalBytes = 0;
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index];
      if (chunk.sequence !== index || !chunk.path) {
        throw new Error('desktop_artifact_unavailable');
      }
      const bytes = await readFile(chunk.path);
      if (chunk.bytes !== undefined && bytes.length !== chunk.bytes) {
        throw new Error('desktop_artifact_unavailable');
      }
      if (chunk.sha256 && createHash('sha256').update(bytes).digest('hex') !== chunk.sha256) {
        throw new Error('desktop_artifact_unavailable');
      }
      totalBytes += bytes.length;
      hash.update(bytes);
      buffers.push(bytes);
    }
    if (envelope.bytes !== undefined && totalBytes !== envelope.bytes) {
      throw new Error('desktop_artifact_unavailable');
    }
    if (envelope.sha256 && hash.digest('hex') !== envelope.sha256) {
      throw new Error('desktop_artifact_unavailable');
    }
    return {
      stagedAttemptId,
      result: {
        ...raw,
        base64: Buffer.concat(buffers).toString('base64'),
      },
    };
  }

  private async cleanupStagedArtifact(attemptId: string): Promise<void> {
    const folder = join(tmpdir(), 'frameleaf-desktop-artifacts', attemptId);
    await rm(folder, { recursive: true, force: true }).catch(() => {});
    if (this.systemMetadataRepository?.get && this.systemMetadataRepository.set) {
      const stored = (await this.systemMetadataRepository
        .get(DESKTOP_ARTIFACT_METADATA_KEY as SystemMetadataKey)
        .catch(() => null)) as Record<string, unknown> | null;
      if (stored && Object.hasOwn(stored, attemptId)) {
        const next = { ...stored };
        delete next[attemptId];
        await this.systemMetadataRepository
          .set(DESKTOP_ARTIFACT_METADATA_KEY as SystemMetadataKey, next as never)
          .catch(() => {});
      }
    }
  }
}

async function hashFileSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  const file = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    let offset = 0;
    while (true) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    return hash.digest('hex');
  } finally {
    await file.close();
  }
}

async function readClipInput(payload: ModelPayload): Promise<Buffer> {
  const limit = 16 * 1024 * 1024;
  if ('text' in payload) {
    const size = Buffer.byteLength(payload.text);
    if (!size || size > limit) throw new Error('desktop_input_size_invalid');
    return Buffer.from(payload.text);
  }
  // FL-721 (spec §8.2): a sealed image is decrypted in memory (its size is the decrypted size)
  if (await isLockedPath(payload.imagePath)) {
    const buffer = await readPlainFile(payload.imagePath, { maxBytes: limit });
    if (buffer.length === 0) throw new Error('desktop_input_size_invalid');
    return buffer;
  }
  const file = await open(payload.imagePath, 'r');
  try {
    const before = await file.stat();
    if (!before.isFile() || before.size === 0 || before.size > limit) throw new Error('desktop_input_size_invalid');
    const buffer = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await file.stat();
    if (
      offset !== before.size ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs
    )
      throw new Error('desktop_input_changed');
    return buffer.subarray(0, offset);
  } finally {
    await file.close();
  }
}
