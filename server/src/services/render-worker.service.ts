import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { Transaction } from 'kysely';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { DB } from 'src/schema/index.js';
import type { DestinationHealthProvider } from 'src/utils/render-admission.js';
import {
  RenderWorkerAdmissionDto,
  RenderWorkerArtifactDto,
  RenderWorkerArtifactReadDto,
  RenderWorkerAuditDto,
  RenderWorkerAuditSearchDto,
  RenderWorkerCancelAckDto,
  RenderWorkerCheckpointCompleteDto,
  RenderWorkerCheckpointPlanDto,
  RenderWorkerClaimDto,
  RenderWorkerClaimRequestDto,
  RenderWorkerCompatibilityResponseDto,
  RenderWorkerCompleteDto,
  RenderWorkerCreateDto,
  RenderWorkerCreateResponseDto,
  RenderWorkerDto,
  RenderWorkerFailDto,
  RenderWorkerHeartbeatDto,
  RenderWorkerHeartbeatResponseDto,
  RenderWorkerLimitDto,
  RenderWorkerLimitUpdateDto,
  RenderWorkerLimitsResponseDto,
  RenderWorkerProgressDto,
  RenderWorkerRemoteReferenceDto,
  RenderWorkerSessionDto,
  RenderWorkerUpdateDto,
  RenderWorkerWriteResultDto,
} from 'src/dtos/render-worker.dto.js';
import {
  RenderWorkerStreamOfferDto,
  RenderWorkerStreamSignalDto,
  RenderWorkerStreamSignalRequestDto,
} from 'src/dtos/studio-preview-stream.dto.js';
import {
  AlbumUserRole,
  CacheControl,
  MediaOperationCheckpointState,
  MediaOperationDestination,
  MediaOperationKind,
  MediaOperationKindSchema,
  MediaOperationStatus,
  RenderWorkerAuditEvent,
  RenderWorkerRefusalReason,
  RenderWorkerStatus,
  StudioExportRemoteReason,
} from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import {
  MediaOperation,
  MediaOperationCheckpoint,
  MediaOperationRepository,
} from 'src/repositories/media-operation.repository.js';
import {
  AuthenticatedRenderWorker,
  RenderWorker,
  RenderWorkerAudit,
  RenderWorkerLimit,
  RenderWorkerRepository,
} from 'src/repositories/render-worker.repository.js';
import { StudioProjectRepository } from 'src/repositories/studio-project.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { RENDER_WORKER_LIMIT_INSTANCE_SUBJECT } from 'src/schema/tables/render-worker.table.js';
import { StudioExportService } from 'src/services/studio-export.service.js';
import { StudioPreviewStreamService } from 'src/services/studio-preview-stream.service.js';
import { StudioPreviewService } from 'src/services/studio-preview.service.js';
import {
  StudioAuthorizedManifest,
  StudioResourceService,
  StudioSourcesNotReadyError,
} from 'src/services/studio-resource.service.js';
import {
  RenderWorkerOrigin,
  isBundledRenderWorker,
  isInternalWorkerOrigin,
  isPairedDesktopRenderWorker,
  isRenderWorkerOutdated,
  isServerEnrolledRenderWorker,
  pairedDesktopDeviceOf,
  renderDestinationsOf,
} from 'src/utils/bundled-render-worker.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import {
  GpuMemoryBytesSchema,
  type GpuWorkingBudgetApproval,
  evaluateApprovedRenderSession,
} from 'src/utils/gpu-working-budget-policy.js';
import {
  ChunkPlan,
  RENDER_WORKER_MEDIA_OPERATION_KINDS,
  StoredChunk,
  canReuseChunk,
  failedRenderWorkersOf,
  isPublicMediaOperationKind,
  isRenderWorkerMediaOperationKind,
  studioSourceIdsOf,
} from 'src/utils/media-operation.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import {
  AuthorizedManifest,
  DESTINATION_HEALTH_PROVIDER,
  DestinationHealth,
  LocalDestinationHealthProvider,
  RenderLimits,
  evaluateClaimAdmission,
  evaluateRunningLimits,
  isWorkerRefusal,
  signInputGrant,
  tightestLimits,
  verifyInputGrant,
} from 'src/utils/render-admission.js';
import { RenderArtifact, openRenderArtifact, receiveRenderArtifact } from 'src/utils/render-artifact.js';
import { sameTimeBase } from 'src/utils/studio-export-contract.js';
import { studioExportFormatSpec } from 'src/utils/studio-export-formats.js';
import { studioFontFileInputId } from 'src/utils/studio-fonts.js';
import { StudioDestination, isStudioDestination } from 'src/utils/studio-resources.js';
import { sidecarSealOf } from 'src/utils/studio-subtitle-sidecar.js';

/** A session lives half a day; a worker that is still there re-admits with fresh evidence. */
export const RENDER_WORKER_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
/** A claim without a heartbeat for this long is presumed dead and recovered by FL-104's pass. */
export const RENDER_WORKER_LEASE_MS = 90_000;
export const RENDER_WORKER_HEARTBEAT_INTERVAL_MS = 30_000;
/** How many queued candidates admission looks at before telling the worker there is nothing. */
const CLAIM_CANDIDATES = 25;
const DEFAULT_AUDIT_TAKE = 100;

/** A stored checkpoint in the shape the reuse rules compare (FL-104). */
const asStoredChunk = (chunk: MediaOperationCheckpoint): StoredChunk => ({
  sequence: chunk.sequence,
  state: chunk.state as MediaOperationCheckpointState,
  chunkKey: chunk.chunkKey,
  inputDigest: chunk.inputDigest,
  historyDigest: chunk.historyDigest,
  configDigest: chunk.configDigest,
  seed: chunk.seed,
  timebase: chunk.timebase,
  startTicks: BigInt(chunk.startTicks as never),
  endTicks: BigInt(chunk.endTicks as never),
  requiresSequentialContext: !!chunk.requiresSequentialContext,
  outputPath: chunk.outputPath,
});

const asIso = (value: Date | string | null | undefined): string | null => {
  if (!value) {
    return null;
  }
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
};

const asRequiredIso = (value: Date | string): string => asIso(value) as string;

const asBigIntString = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

const asNumberOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);

const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const limitsOf = (row: {
  maxConcurrentOperations: number;
  maxWallClockMs: unknown;
  maxOutputBytes: unknown;
}): RenderLimits => ({
  maxConcurrentOperations: row.maxConcurrentOperations,
  maxWallClockMs: asNumberOrNull(row.maxWallClockMs),
  maxOutputBytes: asNumberOrNull(row.maxOutputBytes),
});

/** The instance default when no administrator has set one yet. */
const DEFAULT_INSTANCE_LIMITS: RenderLimits = {
  maxConcurrentOperations: 2,
  maxWallClockMs: null,
  maxOutputBytes: null,
};

const mapWorker = (
  worker: RenderWorker,
  activeOperations: number,
  admission?: Awaited<ReturnType<RenderWorkerRepository['getLastAdmission']>>,
): RenderWorkerDto => ({
  id: worker.id,
  name: worker.name,
  destination: worker.destination as MediaOperationDestination,
  status: worker.status as RenderWorkerStatus,
  kinds: worker.kinds.filter(isPublicMediaOperationKind),
  engineDigest: worker.engineDigest,
  conformanceMaxAgeMs: worker.conformanceMaxAgeMs,
  maxConcurrentOperations: worker.maxConcurrentOperations,
  maxWallClockMs: asBigIntString(worker.maxWallClockMs),
  maxOutputBytes: asBigIntString(worker.maxOutputBytes),
  gpuMemoryBytes: asBigIntString(worker.gpuMemoryBytes),
  // FL-408: the trust marker of a worker the server enrolled is not an approved hardware profile.
  gpuWorkingBudgetApproval: isServerEnrolledRenderWorker(worker)
    ? null
    : (worker.gpuWorkingBudgetApproval as GpuWorkingBudgetApproval | null),
  activeOperations,
  lastAdmittedAt: asIso(worker.lastAdmittedAt),
  lastSeenAt: asIso(worker.lastSeenAt),
  revokedAt: asIso(worker.revokedAt),
  createdAt: asRequiredIso(worker.createdAt),
  updatedAt: asRequiredIso(worker.updatedAt),
  ...(isServerEnrolledRenderWorker(worker) &&
    admission && { engineOutdated: isRenderWorkerOutdated(worker, admission) }),
});

const mapLimit = (limit: RenderWorkerLimit): RenderWorkerLimitDto => ({
  subject: limit.subject,
  userId: limit.userId,
  maxConcurrentOperations: limit.maxConcurrentOperations,
  maxWallClockMs: asBigIntString(limit.maxWallClockMs),
  maxOutputBytes: asBigIntString(limit.maxOutputBytes),
  updatedAt: asRequiredIso(limit.updatedAt),
});

const mapAudit = (row: RenderWorkerAudit): RenderWorkerAuditDto => ({
  id: row.id,
  workerId: row.workerId,
  event: row.event as RenderWorkerAuditEvent,
  reason: (row.reason as RenderWorkerRefusalReason | null) ?? null,
  operationId: row.operationId,
  actorId: row.actorId,
  detail: row.detail ? asObject(row.detail) : null,
  createdAt: asRequiredIso(row.createdAt),
});

/**
 * What a Studio operation's immutable snapshot carries for FL-90 to re-resolve at claim time: the
 * graph (or, for a stored-revision job, only the revision to read it from), the declared imports
 * and generated files and the recorded cloud consent. A manifest is never stored on the row — it
 * is signed with a per-process secret and expires in minutes — so it is resolved again, against
 * the owner's current access, every time it is needed.
 */
type StudioSnapshotContext = {
  /** The graph, for a job that carries one. A stored-revision job carries none. */
  graph?: unknown;
  revision: number;
  /**
   * `true` for a job bound to a stored project revision (FL-89), such as a preview (FL-96): the
   * graph is read from project storage at `revision`, which is immutable once written, rather
   * than copied into every job.
   */
  stored?: unknown;
  imports?: unknown;
  generated?: unknown;
  catalog?: unknown;
  cloudConsent?: unknown;
};

const studioContextOf = (operation: MediaOperation): StudioSnapshotContext | null => {
  const snapshot = asObject(operation.snapshot);
  const studio = asObject(snapshot.studio);
  if (!operation.projectId || typeof studio.revision !== 'number') {
    return null;
  }
  if (studio.graph === undefined && studio.stored !== true) {
    return null;
  }
  return studio as StudioSnapshotContext;
};

type StudioGraphSource =
  { ok: true; graph: unknown; projectOwnerId: string } | { ok: false; refused: { key: string; reason: string } };

type ResolvedManifest =
  | { complete: true; manifest: AuthorizedManifest; studio: StudioAuthorizedManifest | null; graph?: unknown }
  | {
      complete: false;
      refused: Array<{ key: string; reason: string }>;
      lockedFromWorker?: boolean;
      /** The files of external items are still being read, or could not be read this time. */
      notReady?: 'reading' | 'unreadable';
    };

/**
 * How long one claim waits in all for the files of external items, and what a later candidate still gets once
 * that is spent: enough for a file that was read before. The worker stops waiting after 15 seconds.
 */
const CLAIM_SOURCE_READ_MS = 3000;
const CLAIM_KNOWN_SOURCE_MS = 100;
/** A worker's download waits five minutes for an answer; the upload and the checks after a render two hours. */
const INPUT_SOURCE_READ_MS = 4 * 60_000;
const ARTIFACT_SOURCE_READ_MS = 60 * 60_000;

const sourcesNotReady = () =>
  new ServiceUnavailableException('The original files of this project are still being read; try again later');

const ARTIFACT_UPLOAD_KINDS = new Set<MediaOperationKind>([
  MediaOperationKind.StudioExport,
  MediaOperationKind.StudioPreview,
  MediaOperationKind.Restoration,
  MediaOperationKind.RestorationPreview,
  MediaOperationKind.QuickEdit,
]);

const nonStudioArtifactInputDigestOf = (operation: MediaOperation, inputs: AuthorizedManifest['inputs']): string =>
  createHash('sha256')
    .update(
      JSON.stringify({
        id: operation.id,
        kind: operation.kind,
        revisionId: operation.revisionId ?? null,
        assetId: operation.assetId ?? null,
        inputs: inputs.map(({ inputId, kind, resourceId, checksum }) => ({
          inputId,
          kind,
          resourceId,
          checksum,
        })),
      }),
    )
    .digest('hex');

const artifactInputDigestOf = (operation: MediaOperation, manifest: StudioAuthorizedManifest): string => {
  const sources = manifest.entries
    .map(({ key, kind, id, ownerId, sourceAccess, checksum, files }) => ({
      key,
      kind,
      id,
      ownerId: ownerId ?? null,
      sourceAccess,
      checksum,
      ...(files && {
        files: files
          .map(({ file, checksum: fileChecksum }) => ({
            inputId: studioFontFileInputId(key, file),
            checksum: fileChecksum,
          }))
          // eslint-disable-next-line unicorn/prefer-simple-sort-comparator -- Font input identity must not depend on locale or catalogue order.
          .sort((a, b) => (a.inputId < b.inputId ? -1 : a.inputId > b.inputId ? 1 : 0)),
      }),
    }))
    // eslint-disable-next-line unicorn/prefer-simple-sort-comparator -- Canonical digest order must not depend on locale.
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const mastering = asObject(asObject(asObject(operation.snapshot).contract).video).mastering;
  return createHash('sha256')
    .update(
      JSON.stringify({ revisionId: operation.revisionId, sources, ...(mastering !== undefined && { mastering }) }),
    )
    .digest('hex');
};

/**
 * A render worker only ever renders (FL-73). Bulk jobs, project bundles, enrichment plans, Library
 * Care, iCloud and Google Photos imports and physical deduplication run on this server's own
 * workers; enrolling or re-scoping a worker for one of them is refused, whatever its destination.
 */
const requireRenderKinds = (kinds: readonly MediaOperationKind[]) => {
  const refused = kinds.filter((kind) => !isRenderWorkerMediaOperationKind(kind));
  if (refused.length > 0) {
    throw new BadRequestException(
      `A render worker can only take ${RENDER_WORKER_MEDIA_OPERATION_KINDS.join(', ')}; not ${refused.join(', ')}`,
    );
  }
};

/** A worker named a result asset that is not a live asset of the job's owner (FL-43). */
export const RENDER_RESULT_NOT_OWNED = 'result_not_owned';
/** The error code a worker reports when its GPU disappears mid-job (FL-95 device loss). */
export const RENDER_DEVICE_LOST = 'device_lost';

/**
 * Authenticated renderer admission and resource limits (FL-95 `STU-401`).
 *
 * Two audiences, two rule sets:
 *
 * - An **administrator** enrols worker identities, sets ceilings and reads the audit trail. They
 *   never see a secret after creation and never see anybody's media through this service.
 * - A **worker** is admitted against evidence and then acts only through the session it was
 *   handed and the claim tokens it earned. Every write is bound to the worker identity *and* the
 *   claim token, and every input read goes through a grant signed for that claim. A worker that
 *   presents another worker's token, a stale token or a grant for a different job gets the same
 *   answer as if the operation did not exist.
 *
 * The decisions themselves are the pure functions in `src/utils/render-admission.ts`; this
 * service gathers their inputs, applies the answer and records it.
 */

@Injectable()
export class RenderWorkerService {
  private destinationHealth: DestinationHealthProvider;

  constructor(
    private logger: LoggingRepository,
    private repository: RenderWorkerRepository,
    private operations: MediaOperationRepository,
    private cryptoRepository: CryptoRepository,
    private accessRepository: AccessRepository,
    private assetRepository: AssetRepository,
    private userRepository: UserRepository,
    private studioResources: StudioResourceService,
    private studioProjects: StudioProjectRepository,
    private studioExports: StudioExportService,
    private studioPreviews: StudioPreviewService,
    private studioStreams: StudioPreviewStreamService,
    @Optional() @Inject(DESTINATION_HEALTH_PROVIDER) destinationHealth?: DestinationHealthProvider,
  ) {
    this.logger.setContext(RenderWorkerService.name);
    // FL-408: this server vouches for its own `local` destination (the bundled worker runs there);
    // FL-110 registers a provider that also probes LAN and cloud destinations.
    this.destinationHealth = destinationHealth ?? new LocalDestinationHealthProvider();
  }

  /* ------------------------------------------------------------------ */
  /* Administrator                                                       */
  /* ------------------------------------------------------------------ */

  /** FL-71 (CC-9): the render kinds with and without a qualified GPU worker right now. */
  async getCompatibility(): Promise<RenderWorkerCompatibilityResponseDto> {
    const sessions = await this.repository.listLiveSessions();
    const evaluated = await Promise.all(
      sessions.map(async (entry) => ({
        ...entry,
        budget: evaluateApprovedRenderSession({
          ...entry,
          capabilities: await this.repository.getSessionCapabilities(entry.session.id),
          now: new Date(),
        }),
      })),
    );
    const publicRenderKinds = RENDER_WORKER_MEDIA_OPERATION_KINDS.filter(isPublicMediaOperationKind);
    const qualified = publicRenderKinds.filter((kind) =>
      evaluated.some(
        ({ worker, session, budget }) => budget.valid && worker.kinds.includes(kind) && session.scopes.includes(kind),
      ),
    );
    return {
      qualified: [...qualified],
      unavailable: publicRenderKinds.filter((kind) => !qualified.includes(kind)),
    };
  }

  async list(): Promise<RenderWorkerDto[]> {
    const workers = await this.repository.listWorkers();
    return Promise.all(workers.map((worker) => this.describeWorker(worker)));
  }

  async get(id: string): Promise<RenderWorkerDto> {
    const worker = await this.findWorker(id);
    return this.describeWorker(worker);
  }

  private async describeWorker(worker: RenderWorker): Promise<RenderWorkerDto> {
    const [active, admission] = await Promise.all([
      this.repository.countActiveForWorker(worker.id),
      this.repository.getLastAdmission(worker.id),
    ]);
    return mapWorker(worker, active, admission);
  }

  /**
   * Enrol a worker. The secret is generated here, returned once and stored only as a digest —
   * the same shape as an API key. It is never logged.
   */
  async create(auth: AuthDto, dto: RenderWorkerCreateDto): Promise<RenderWorkerCreateResponseDto> {
    requireRenderKinds(dto.kinds);
    const enrolmentSecret = this.cryptoRepository.randomBytesAsText(32);

    const worker = await this.repository.createWorker({
      name: dto.name,
      destination: dto.destination,
      kinds: dto.kinds,
      enrolmentSecret: this.cryptoRepository.hashSha256(enrolmentSecret),
      engineDigest: dto.engineDigest ?? null,
      conformanceMaxAgeMs: dto.conformanceMaxAgeMs,
      maxConcurrentOperations: dto.maxConcurrentOperations,
      maxWallClockMs: dto.maxWallClockMs ?? null,
      maxOutputBytes: dto.maxOutputBytes ?? null,
      gpuMemoryBytes: dto.gpuMemoryBytes ?? null,
      gpuWorkingBudgetApproval: dto.gpuWorkingBudgetApproval ?? null,
      createdBy: auth.user.id,
    });

    await this.repository.recordAudit({
      workerId: worker.id,
      event: RenderWorkerAuditEvent.Enrolled,
      actorId: auth.user.id,
      detail: { name: worker.name, destination: worker.destination, kinds: worker.kinds },
    });
    this.logger.log(`Render worker ${worker.id} (${worker.name}) enrolled for ${worker.destination}`);

    return { worker: mapWorker(worker, 0), enrolmentSecret };
  }

  async update(auth: AuthDto, id: string, dto: RenderWorkerUpdateDto): Promise<RenderWorkerDto> {
    if (dto.kinds) {
      requireRenderKinds(dto.kinds);
    }
    const existing = await this.findWorker(id);
    if (isServerEnrolledRenderWorker(existing) && dto.gpuWorkingBudgetApproval !== undefined) {
      // The bundled worker and paired desktops are trusted by the server's own enrolment.
      throw new BadRequestException('This worker has no hardware profile to approve');
    }

    const updated = await this.repository.updateWorker(id, {
      name: dto.name,
      kinds: dto.kinds,
      engineDigest: dto.engineDigest,
      conformanceMaxAgeMs: dto.conformanceMaxAgeMs,
      maxConcurrentOperations: dto.maxConcurrentOperations,
      maxWallClockMs: dto.maxWallClockMs,
      maxOutputBytes: dto.maxOutputBytes,
      gpuMemoryBytes: dto.gpuMemoryBytes,
      gpuWorkingBudgetApproval: dto.gpuWorkingBudgetApproval,
    });
    if (!updated) {
      throw new BadRequestException('A revoked worker cannot be changed');
    }

    await this.repository.recordAudit({
      workerId: id,
      event: RenderWorkerAuditEvent.Updated,
      actorId: auth.user.id,
      detail: { ...dto },
    });

    return this.describeWorker(updated);
  }

  /**
   * Revoke a worker. Every session dies with it, so the next request it makes is refused and the
   * claims it holds expire into FL-104's recovery pass rather than being trusted to finish.
   */
  async revoke(auth: AuthDto, id: string): Promise<void> {
    await this.findWorker(id);

    const revoked = await this.repository.revokeWorker(id);
    if (!revoked) {
      throw new BadRequestException('This worker is already revoked');
    }

    await this.repository.recordAudit({
      workerId: id,
      event: RenderWorkerAuditEvent.Revoked,
      actorId: auth.user.id,
      detail: { name: revoked.name },
    });
    this.logger.warn(`Render worker ${id} (${revoked.name}) revoked`);
  }

  async getLimits(): Promise<RenderWorkerLimitsResponseDto> {
    const rows = await this.repository.listLimits();
    const instance = rows.find((row) => row.subject === RENDER_WORKER_LIMIT_INSTANCE_SUBJECT);

    return {
      instance: instance
        ? mapLimit(instance)
        : {
            subject: RENDER_WORKER_LIMIT_INSTANCE_SUBJECT,
            userId: null,
            ...DEFAULT_INSTANCE_LIMITS,
            maxWallClockMs: null,
            maxOutputBytes: null,
            updatedAt: new Date(0).toISOString(),
          },
      users: rows.filter((row) => row.subject !== RENDER_WORKER_LIMIT_INSTANCE_SUBJECT).map((row) => mapLimit(row)),
    };
  }

  async updateLimits(auth: AuthDto, dto: RenderWorkerLimitUpdateDto): Promise<RenderWorkerLimitDto> {
    const userId = dto.userId ?? null;
    const subject = userId ?? RENDER_WORKER_LIMIT_INSTANCE_SUBJECT;

    const limit = await this.repository.upsertLimit(subject, userId, {
      maxConcurrentOperations: dto.maxConcurrentOperations,
      maxWallClockMs: dto.maxWallClockMs,
      maxOutputBytes: dto.maxOutputBytes,
    });

    await this.repository.recordAudit({
      workerId: null,
      event: RenderWorkerAuditEvent.Updated,
      actorId: auth.user.id,
      detail: { subject, ...dto },
    });

    return mapLimit(limit);
  }

  async deleteUserLimit(auth: AuthDto, userId: string): Promise<void> {
    const deleted = await this.repository.deleteLimit(userId);
    if (!deleted) {
      throw new NotFoundException('No limit is set for this account');
    }

    await this.repository.recordAudit({
      workerId: null,
      event: RenderWorkerAuditEvent.Updated,
      actorId: auth.user.id,
      detail: { subject: userId, removed: true },
    });
  }

  async searchAudit(dto: RenderWorkerAuditSearchDto): Promise<RenderWorkerAuditDto[]> {
    const rows = await this.repository.listAudit({ workerId: dto.workerId, take: dto.take ?? DEFAULT_AUDIT_TAKE });
    return rows.map((row) => mapAudit(row));
  }

  /* ------------------------------------------------------------------ */
  /* Worker: admission                                                   */
  /* ------------------------------------------------------------------ */

  /**
   * Admit a worker and hand it a session.
   *
   * The secret is compared by digest and the worker id must match the row the digest found: a
   * valid secret presented under another worker's id is a forgery, not a typo. Every refusal is
   * audited with its reason and answered with one generic message, so a caller probing the gate
   * learns nothing about which check failed.
   */
  async admit(dto: RenderWorkerAdmissionDto, origin?: RenderWorkerOrigin): Promise<RenderWorkerSessionDto> {
    // FL-408: the bundled worker's credential is only ever presented from the container network.
    const enrolled = await this.repository.getWorker(dto.workerId);
    if (enrolled && isBundledRenderWorker(enrolled) && !(origin && isInternalWorkerOrigin(origin))) {
      await this.repository.recordAudit({
        workerId: dto.workerId,
        event: RenderWorkerAuditEvent.Refused,
        reason: RenderWorkerRefusalReason.InvalidCredential,
        detail: { bundled: true, origin: 'external' },
      });
      throw new UnauthorizedException('Worker admission refused');
    }
    const sessionToken = this.cryptoRepository.randomBytesAsText(32);
    const { enrolmentSecret, ...report } = dto;
    const result = await this.repository.admitSession({
      report,
      enrolmentSecret: this.cryptoRepository.hashSha256(enrolmentSecret),
      token: this.cryptoRepository.hashSha256(sessionToken),
      ttlMs: RENDER_WORKER_SESSION_TTL_MS,
    });
    if (!result.admitted) {
      await this.repository.recordAudit({
        workerId: dto.workerId,
        event: RenderWorkerAuditEvent.Refused,
        reason: result.reason,
        ...(result.budgetReason && { detail: { gpuWorkingBudgetReason: result.budgetReason } }),
      });
      throw new UnauthorizedException('Worker admission refused');
    }
    const { session } = result;
    return {
      workerId: session.workerId,
      sessionToken,
      expiresAt: new Date(session.expiresAt).toISOString(),
      scopes: session.scopes.filter(isPublicMediaOperationKind),
      gpuMemoryBytes: session.gpuMemoryBytes,
      gpuWorkingBudgetEvidence: session.gpuWorkingBudgetEvidence,
      leaseMs: RENDER_WORKER_LEASE_MS,
      heartbeatIntervalMs: RENDER_WORKER_HEARTBEAT_INTERVAL_MS,
    };
  }

  /**
   * Resolve the session header on a worker request. Expired, revoked and unknown credentials all
   * get the same answer. The check on the worker's status is what makes revocation immediate.
   */
  async authenticate(sessionToken: string | undefined, touch = true): Promise<AuthenticatedRenderWorker> {
    if (!sessionToken) {
      throw new UnauthorizedException('Worker session required');
    }

    const authenticated = await this.repository.getSessionByToken(this.cryptoRepository.hashSha256(sessionToken));
    if (!authenticated) {
      throw new UnauthorizedException('Worker session invalid');
    }

    const { worker, session } = authenticated;
    if (
      worker.status !== RenderWorkerStatus.Active ||
      session.revokedAt !== null ||
      new Date(session.expiresAt).getTime() <= Date.now()
    ) {
      throw new UnauthorizedException('Worker session invalid');
    }

    if (touch) {
      const nowMs = Date.now();
      const sessionTouchedAt = session.lastUsedAt ? new Date(session.lastUsedAt).getTime() : 0;
      const workerSeenAt = worker.lastSeenAt ? new Date(worker.lastSeenAt).getTime() : 0;
      if (nowMs - sessionTouchedAt >= 30_000) {
        await this.repository.touchSession(session.id);
      }
      if (nowMs - workerSeenAt >= 30_000) {
        await this.repository.markSeen(worker.id);
      }
    }
    return authenticated;
  }

  /* ------------------------------------------------------------------ */
  /* Worker: claims                                                      */
  /* ------------------------------------------------------------------ */

  /** A paired desktop that is asking for work is up; its destination needs no probe (FL-2197). */
  private destinationHealthOf(worker: RenderWorker, destinationDetail: string | null): Promise<DestinationHealth> {
    return isPairedDesktopRenderWorker(worker)
      ? Promise.resolve({
          destination: worker.destination,
          state: 'available',
          reason: null,
          checkedAt: new Date(),
        })
      : this.destinationHealth.check(worker.destination, destinationDetail);
  }

  /**
   * Claim the oldest queued operation this worker is admitted to run, or nothing.
   *
   * Candidates are looked at in queue order. A refusal about the worker (out of scope, over its
   * concurrency) ends the attempt; a refusal about the operation (its owner is at their limit, it
   * needs more GPU memory) is written on that operation and the next candidate is tried. Taking
   * the job is a conditional update, so a second worker that decided on the same candidate loses
   * the race cleanly and simply moves on.
   */
  async claim(
    sessionToken: string | undefined,
    dto: RenderWorkerClaimRequestDto,
    signal?: AbortSignal,
  ): Promise<RenderWorkerClaimDto | undefined> {
    const { worker, session } = await this.authenticate(sessionToken);
    const now = new Date();

    // FL-73: a saved scope may predate the render-only rule; server-side jobs are never handed out.
    const scopes = (session.scopes as MediaOperationKind[]).filter((kind) => isRenderWorkerMediaOperationKind(kind));
    const kinds = dto.kinds ? dto.kinds.filter((kind) => scopes.includes(kind)) : scopes;
    if (kinds.length === 0) {
      throw new ForbiddenException('Requested kinds are outside this session’s scopes');
    }

    const destinations = renderDestinationsOf(worker);
    const desktopDeviceId = pairedDesktopDeviceOf(worker);
    const initialCandidates = await this.repository.peekQueued({
      destinations,
      kinds,
      excludeIds: [],
      take: 5,
      desktopDeviceId,
    });
    if (initialCandidates.length === 0) {
      return undefined;
    }

    const sessionCapabilities = await this.repository.getSessionCapabilities(session.id);
    const memory = GpuMemoryBytesSchema.safeParse(session.gpuMemoryBytes);
    const precheckedMemory =
      memory.success && BigInt(memory.data) <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(memory.data) : null;
    const [workerActive, instanceLimit, destinationHealth] = await Promise.all([
      this.repository.countActiveForWorker(worker.id),
      this.repository.getLimit(RENDER_WORKER_LIMIT_INSTANCE_SUBJECT),
      this.destinationHealthOf(worker, null),
    ]);
    const workerLimits = limitsOf(worker);
    const instanceLimits = instanceLimit ? limitsOf(instanceLimit) : DEFAULT_INSTANCE_LIMITS;

    const sourcesBy = performance.now() + CLAIM_SOURCE_READ_MS;
    const skipped: string[] = [];
    const ownerCounts = new Map<string, number>();
    const ownerLimits = new Map<string, RenderLimits>();
    let pendingCandidates: typeof initialCandidates | undefined = initialCandidates;

    while (skipped.length < CLAIM_CANDIDATES) {
      const candidates =
        pendingCandidates ??
        (await this.repository.peekQueued({
          destinations,
          kinds,
          excludeIds: skipped,
          take: 5,
          desktopDeviceId,
        }));
      pendingCandidates = undefined;
      if (candidates.length === 0) {
        return undefined;
      }

      for (const candidate of candidates) {
        const failedWorkers = failedRenderWorkersOf(candidate.result);
        if (
          failedWorkers.includes(worker.id) &&
          (await this.studioExports.canRenderElsewhere(candidate as unknown as MediaOperation, failedWorkers))
        ) {
          // FL-2197: this worker already failed the export; it waits for one that has not.
          skipped.push(candidate.id);
          continue;
        }

        if (!ownerCounts.has(candidate.ownerId)) {
          ownerCounts.set(candidate.ownerId, await this.repository.countActiveForOwner(candidate.ownerId));
          const userLimit = await this.repository.getLimit(candidate.ownerId);
          ownerLimits.set(candidate.ownerId, tightestLimits(instanceLimits, userLimit ? limitsOf(userLimit) : null));
        }

        const decision = evaluateClaimAdmission({
          worker: {
            id: worker.id,
            name: worker.name,
            destinations: renderDestinationsOf(worker),
            revoked: worker.status === RenderWorkerStatus.Revoked,
            kinds: worker.kinds as MediaOperationKind[],
            gpuMemoryBytes: null,
            activeOperations: workerActive,
            limits: workerLimits,
            engineDigest: worker.engineDigest,
            conformanceMaxAgeMs: worker.conformanceMaxAgeMs,
          },
          session: {
            expiresAt: new Date(session.expiresAt),
            revoked: session.revokedAt !== null,
            scopes,
            gpuMemoryBytes: precheckedMemory,
            engineDigest: session.engineDigest,
            conformanceReportedAt: new Date(session.conformanceReportedAt),
            capabilities: sessionCapabilities ?? null,
          },
          operation: {
            kind: candidate.kind as MediaOperationKind,
            destination: candidate.destination as MediaOperationDestination,
            destinationDetail: candidate.destinationDetail,
            snapshot: asObject(candidate.snapshot),
            settings: asObject(candidate.settings),
          },
          owner: { activeOperations: ownerCounts.get(candidate.ownerId)!, limits: ownerLimits.get(candidate.ownerId)! },
          destinationHealth,
          now,
        });

        if (!decision.admitted) {
          await this.repository.recordAudit({
            workerId: worker.id,
            event: RenderWorkerAuditEvent.ClaimRefused,
            reason: decision.reason,
            operationId: candidate.id,
          });

          if (isWorkerRefusal(decision.reason)) {
            // Nothing else in the queue will go better for this worker right now.
            return undefined;
          }

          await this.repository.recordRefusal(candidate.id, decision.reason);
          skipped.push(candidate.id);
          continue;
        }

        // Resolve what the job may read *before* taking it. FL-90 walks the graph against the
        // owner's current access; a source that went missing, was trashed, relocked or unshared
        // since submit makes the manifest incomplete, and an incomplete manifest is not rendered.
        const resolved = await this.resolveManifest(
          candidate as unknown as MediaOperation,
          { worker, session },
          { waitMs: Math.max(CLAIM_KNOWN_SOURCE_MS, sourcesBy - performance.now()) },
        );
        if (!resolved.complete && (resolved.lockedFromWorker || resolved.notReady === 'reading')) {
          // Nothing is wrong with the export: the bundled worker or the owner's own computer takes it,
          // or this one does on a later poll, once the files have been read.
          skipped.push(candidate.id);
          continue;
        }
        if (!resolved.complete) {
          await this.repository.recordAudit({
            workerId: worker.id,
            event: RenderWorkerAuditEvent.ClaimRefused,
            reason: RenderWorkerRefusalReason.ManifestIncomplete,
            operationId: candidate.id,
            detail: { refused: resolved.refused },
          });
          await this.repository.recordRefusal(candidate.id, RenderWorkerRefusalReason.ManifestIncomplete);
          skipped.push(candidate.id);
          continue;
        }

        if (signal?.aborted) {
          // The worker stopped waiting: a job handed out now would sit there until its lease runs out.
          return undefined;
        }
        const claimed = await this.repository.claimQueued({
          id: candidate.id,
          workerId: worker.id,
          sessionId: session.id,
          sessionTokenHash: session.token,
          expected: candidate,
          destinationHealth: await this.destinationHealthOf(worker, candidate.destinationDetail),
          defaultInstanceLimits: DEFAULT_INSTANCE_LIMITS,
          leaseMs: RENDER_WORKER_LEASE_MS,
        });
        if (!claimed) {
          // Another worker took it between the peek and the update. Not a refusal; just gone.
          skipped.push(candidate.id);
          continue;
        }

        if ('refused' in claimed) {
          await this.repository.recordAudit({
            workerId: worker.id,
            event: RenderWorkerAuditEvent.ClaimRefused,
            reason: claimed.refused,
            ...(claimed.budgetReason && { detail: { gpuWorkingBudgetReason: claimed.budgetReason } }),
            operationId: candidate.id,
          });
          await this.repository.recordRefusal(candidate.id, claimed.refused);
          if (isWorkerRefusal(claimed.refused)) return undefined;
          skipped.push(candidate.id);
          continue;
        }
        const operation = claimed.operation as unknown as MediaOperation;
        if (operation.kind === MediaOperationKind.StudioExport && resolved.studio) {
          // FL-106: what this claim may read is the provenance publication checks against, and a
          // remote render is an obligation to stop it until the worker confirms, from now on.
          await this.studioExports.onRenderClaimed(operation, {
            workerId: worker.id,
            engineDigest: claimed.engineDigest,
            entries: resolved.studio.entries,
          });
          // native apps: the render started (a Live Activity on iOS, a progress notification on Android)
          await this.studioExports.onRenderProgress(operation, Number(operation.progress ?? 0) / 100, true);
        }
        if (operation.kind === MediaOperationKind.StudioPreview) {
          // FL-96: the frame's own directory, which is the only place its output is accepted from.
          this.studioPreviews.onRenderClaimed(operation);
        }
        const checkpoints = await this.operations.getCheckpoints(operation.id);
        const manifest = resolved.studio
          ? this.studioInputs(operation, resolved.studio, { worker, session }, claimed.claimedAt)
          : resolved.manifest;
        // Locked and sensitive sources are rendered like any other: the owner submitted this job. A
        // computer of another account never gets this far with a Locked one (`resolveManifest`).
        const effective = claimed.limits;

        this.logger.log(`Render worker ${worker.id} claimed media operation ${operation.id} (${operation.kind})`);

        return {
          operationId: operation.id,
          kind: MediaOperationKindSchema.parse(operation.kind),
          claimToken: claimed.claimToken,
          leaseMs: RENDER_WORKER_LEASE_MS,
          projectId: operation.projectId,
          revisionId: operation.revisionId,
          // The worker has no project-reader credential. Hand out the exact graph that passed
          // resource/access resolution for this claim, without copying it into the stored job.
          snapshot: resolved.studio
            ? {
                ...asObject(operation.snapshot),
                studio: {
                  ...asObject(asObject(operation.snapshot).studio),
                  graph: resolved.graph,
                  // Public closure identity only. Credentials, owners and host paths stay server-side.
                  resources: resolved.studio.entries.map(
                    ({ key, kind, id, family, source, sourceAccess, graphPath, checksum, grant, files }) => ({
                      key,
                      kind,
                      id,
                      family,
                      source,
                      sourceAccess,
                      graphPath,
                      checksum,
                      grant,
                      // A font family's files, each with the input id that reads it. Never a path.
                      ...(files && {
                        files: files.map(({ file, weight, style, subset, format, checksum: fileChecksum }) => ({
                          inputId: studioFontFileInputId(key, file),
                          file,
                          weight,
                          style,
                          subset,
                          format,
                          checksum: fileChecksum,
                        })),
                      }),
                    }),
                  ),
                },
              }
            : asObject(operation.snapshot),
          settings: asObject(operation.settings),
          attempt: operation.attempt,
          ...(ARTIFACT_UPLOAD_KINDS.has(operation.kind) && {
            artifactInputDigest: resolved.studio
              ? artifactInputDigestOf(operation, resolved.studio)
              : nonStudioArtifactInputDigestOf(operation, resolved.manifest.inputs),
          }),
          checkpoints: checkpoints.map((checkpoint) => ({
            id: checkpoint.id,
            sequence: checkpoint.sequence,
            state: checkpoint.state,
            chunkKey: checkpoint.chunkKey,
            timebase: checkpoint.timebase,
            startTicks: String(checkpoint.startTicks),
            endTicks: String(checkpoint.endTicks),
            requiresSequentialContext: checkpoint.requiresSequentialContext,
            sizeInBytes: asBigIntString(checkpoint.sizeInBytes),
            completedAt: asIso(checkpoint.completedAt),
          })),
          inputs: this.grantInputs(manifest, {
            claimToken: claimed.claimToken,
            sessionTokenHash: session.token,
            expiresAt: new Date(session.expiresAt),
          }),
          limits: {
            maxWallClockMs: effective.maxWallClockMs === null ? null : String(effective.maxWallClockMs),
            maxOutputBytes: effective.maxOutputBytes === null ? null : String(effective.maxOutputBytes),
          },
        };
      }
    }

    return undefined;
  }

  /**
   * Extend the lease, and while doing so check the operation is still inside its ceilings and
   * tell the worker whether the owner has asked it to stop. A limit breach fails the job here,
   * under the claim, rather than trusting the worker to notice.
   */
  async heartbeat(
    sessionToken: string | undefined,
    operationId: string,
    dto: RenderWorkerHeartbeatDto,
  ): Promise<RenderWorkerHeartbeatResponseDto> {
    const { worker } = await this.authenticate(sessionToken);
    const operation = await this.requireClaimed(worker.id, operationId, dto.claimToken);

    if (dto.outputBytes !== undefined) {
      await this.repository.recordOutputBytes(operation.id, dto.claimToken, Number(dto.outputBytes));
    }

    const refusal = await this.enforceRunningLimits(worker.id, operation, dto.outputBytes);
    if (refusal) {
      return {
        leaseExtended: false,
        leaseMs: RENDER_WORKER_LEASE_MS,
        cancelRequested: false,
        pauseRequested: false,
        refusal,
      };
    }

    // The owner paused the job (FL-104). The heartbeat is the worker's checkpoint with the server,
    // so the claim is handed back here: the lease is not extended, every later write under this
    // token is refused, and the completed chunks stay for the claim that resumes it. A job already
    // validating its output is let finish.
    if (
      operation.pauseRequestedAt &&
      operation.status !== MediaOperationStatus.Validating &&
      (await this.operations.settlePause(operation.id, dto.claimToken))
    ) {
      this.logger.log(`Render worker ${worker.id} released paused media operation ${operation.id}`);
      return {
        leaseExtended: false,
        leaseMs: RENDER_WORKER_LEASE_MS,
        cancelRequested: false,
        pauseRequested: true,
        refusal: null,
      };
    }

    const leaseExtended = await this.operations.heartbeat(operation.id, dto.claimToken, RENDER_WORKER_LEASE_MS);
    return {
      leaseExtended,
      leaseMs: RENDER_WORKER_LEASE_MS,
      cancelRequested: operation.cancelRequestedAt !== null || operation.status === MediaOperationStatus.Cancelling,
      pauseRequested: false,
      refusal: null,
    };
  }

  async progress(
    sessionToken: string | undefined,
    operationId: string,
    dto: RenderWorkerProgressDto,
  ): Promise<RenderWorkerWriteResultDto> {
    const { worker } = await this.authenticate(sessionToken);
    const operation = await this.requireClaimed(worker.id, operationId, dto.claimToken);

    if (dto.outputBytes !== undefined) {
      await this.repository.recordOutputBytes(operation.id, dto.claimToken, Number(dto.outputBytes));
    }

    const refusal = await this.enforceRunningLimits(worker.id, operation, dto.outputBytes);
    if (refusal) {
      return { accepted: false, refusal };
    }

    const total = dto.totalUnits;
    const progress =
      total && total > 0 ? Math.min(100, Math.max(0, Math.round((dto.processedUnits / total) * 10_000) / 100)) : 0;

    const accepted = await this.operations.reportProgress(operation.id, dto.claimToken, {
      status: dto.status,
      processedUnits: dto.processedUnits,
      totalUnits: dto.totalUnits,
      progress,
      ...(operation.kind === MediaOperationKind.StudioExport && {
        studioRender: { stage: dto.stage ?? dto.status, unit: dto.unit },
      }),
    });
    if (accepted && operation.kind === MediaOperationKind.StudioExport) {
      // throttled there: at most every 5% or 10 seconds
      await this.studioExports.onRenderProgress(operation, progress / 100);
    }

    return { accepted, refusal: null };
  }

  async planCheckpoint(
    sessionToken: string | undefined,
    operationId: string,
    dto: RenderWorkerCheckpointPlanDto,
  ): Promise<RenderWorkerWriteResultDto> {
    const { worker } = await this.authenticate(sessionToken);
    const operation = await this.requireClaimed(worker.id, operationId, dto.claimToken);

    // FL-93: a Studio export's chunks are planned on the grid its snapshot declared, so every chunk
    // boundary is a boundary the preview, the audio and the encoder all place at the same instant.
    const declared = asObject(asObject(operation.snapshot).timing).timeBase;
    if (
      operation.kind === MediaOperationKind.StudioExport &&
      typeof declared === 'string' &&
      !sameTimeBase(dto.timebase, declared)
    ) {
      throw new BadRequestException(
        `This export's chunks are planned in ticks of ${declared} seconds, the grid its snapshot declares`,
      );
    }

    if (operation.kind === MediaOperationKind.StudioExport) {
      const current = await this.artifactContext(sessionToken, operation.id, dto.claimToken);
      if (dto.sequence !== 0 || dto.inputDigest !== current.inputDigest) {
        throw new BadRequestException('Export plan must be a whole-export checkpoint bound to its current sources');
      }
    }

    /**
     * FL-104: reuse is the server's decision, not the worker's. A finished chunk is kept only when
     * every digest (input, effect history, config, seed), the timebase and the range match the new
     * plan. Anything else is planned afresh, and the history after it no longer holds: every later
     * chunk, and the run of chunks before it whose filter or audio state flows into it, is
     * invalidated so the render restarts at a boundary it can legitimately begin from.
     */
    const stored = await this.operations.getCheckpoints(operation.id);
    const existing = stored.find((chunk) => chunk.sequence === dto.sequence);
    const planned: ChunkPlan = {
      sequence: dto.sequence,
      chunkKey: dto.chunkKey,
      inputDigest: dto.inputDigest,
      historyDigest: dto.historyDigest,
      configDigest: dto.configDigest,
      seed: dto.seed ?? null,
      timebase: dto.timebase,
      startTicks: BigInt(dto.startTicks),
      endTicks: BigInt(dto.endTicks),
      requiresSequentialContext: dto.requiresSequentialContext ?? false,
    };
    if (existing && canReuseChunk(asStoredChunk(existing), planned).reusable) {
      if (operation.kind === MediaOperationKind.StudioExport) {
        await this.artifactContext(sessionToken, operation.id, dto.claimToken);
        await this.verifyCompletedArtifact(sessionToken, operation);
      }
      return { accepted: true, refusal: null };
    }

    const accepted = await this.operations.upsertCheckpoint(
      operation.id,
      dto.claimToken,
      {
        operationId: operation.id,
        sequence: dto.sequence,
        chunkKey: dto.chunkKey,
        inputDigest: dto.inputDigest,
        historyDigest: dto.historyDigest,
        configDigest: dto.configDigest,
        seed: dto.seed,
        timebase: dto.timebase,
        startTicks: dto.startTicks,
        endTicks: dto.endTicks,
        prerollTicks: dto.prerollTicks ?? '0',
        requiresSequentialContext: dto.requiresSequentialContext ?? false,
        claimToken: dto.claimToken,
      },
      ...(sidecarSealOf(operation.settings)
        ? [(tx: Transaction<DB>, paths: string[]) => this.studioExports.retireArtifacts(tx, operation, paths)]
        : []),
    );

    if (accepted && existing) {
      let restart = dto.sequence;
      const bySequence = new Map(stored.map((chunk) => [chunk.sequence, chunk]));
      while (bySequence.get(restart - 1)?.requiresSequentialContext) {
        restart--;
      }
      // The re-planned chunk itself is pending again; everything else from the restart is invalid.
      if (restart < dto.sequence) {
        if (!(await this.operations.invalidateCheckpointsFrom(operation.id, dto.claimToken, restart))) {
          return { accepted: false, refusal: null };
        }
        await this.operations.upsertCheckpoint(
          operation.id,
          dto.claimToken,
          {
            operationId: operation.id,
            sequence: dto.sequence,
            chunkKey: dto.chunkKey,
            inputDigest: dto.inputDigest,
            historyDigest: dto.historyDigest,
            configDigest: dto.configDigest,
            seed: dto.seed,
            timebase: dto.timebase,
            startTicks: dto.startTicks,
            endTicks: dto.endTicks,
            prerollTicks: dto.prerollTicks ?? '0',
            requiresSequentialContext: dto.requiresSequentialContext ?? false,
            claimToken: dto.claimToken,
          },
          ...(sidecarSealOf(operation.settings)
            ? [(tx: Transaction<DB>, paths: string[]) => this.studioExports.retireArtifacts(tx, operation, paths)]
            : []),
        );
      } else if (
        stored.some((chunk) => chunk.sequence > dto.sequence) &&
        !(await this.operations.invalidateCheckpointsFrom(operation.id, dto.claimToken, dto.sequence + 1))
      ) {
        return { accepted: false, refusal: null };
      }
    }

    return { accepted, refusal: null };
  }

  /** Whole-export transport: no worker-selected filesystem paths. */
  async uploadArtifact(
    sessionToken: string | undefined,
    operationId: string,
    sequence: number,
    claimToken: string | undefined,
    dto: RenderWorkerArtifactDto,
    input: Readable,
  ): Promise<RenderWorkerWriteResultDto> {
    const context = await this.artifactContext(sessionToken, operationId, claimToken);
    if (sequence !== 0 || context.operation.status === MediaOperationStatus.Validating)
      throw new BadRequestException('Only a whole-export artifact can be uploaded');
    const role = dto.role ?? 'media';
    const seal = sidecarSealOf(context.operation.settings);
    if (
      role === 'subtitle' &&
      (!seal || dto.checksum.toLowerCase() !== seal.expectedSrtSha256 || dto.sizeInBytes !== seal.sizeInBytes)
    )
      throw new BadRequestException('Subtitle must match its server-sealed meaning');
    const folder = this.studioExports.stagingFolder(context.operation);
    const current = async (settle = true) => {
      const live = await this.artifactContext(sessionToken, operationId, claimToken, settle);
      if (live.inputDigest !== context.inputDigest) throw new ForbiddenException('Artifact sources changed');
      return live;
    };
    let installedPath: string | undefined;
    let accepted: boolean;
    try {
      accepted = await this.operations.withExportArtifact(
        {
          operationId,
          claimToken: claimToken!,
          workerId: context.worker.id,
          sessionId: context.session.id,
          chunkKey: dto.chunkKey,
          inputDigest: context.inputDigest,
        },
        async (checkpoint, install) => {
          const descriptors: RenderArtifact[] = [];
          if (checkpoint.outputPath && checkpoint.outputChecksum && checkpoint.sizeInBytes !== null)
            descriptors.push({
              outputPath: checkpoint.outputPath,
              outputChecksum: checkpoint.outputChecksum,
              sizeInBytes: Number(checkpoint.sizeInBytes),
            });
          if (checkpoint.subtitlePath && checkpoint.subtitleChecksum && checkpoint.subtitleSizeInBytes !== null)
            descriptors.push({
              outputPath: checkpoint.subtitlePath,
              outputChecksum: checkpoint.subtitleChecksum,
              sizeInBytes: Number(checkpoint.subtitleSizeInBytes),
            });
          const storedPath = role === 'media' ? checkpoint.outputPath : checkpoint.subtitlePath;
          const storedChecksum = role === 'media' ? checkpoint.outputChecksum : checkpoint.subtitleChecksum;
          const storedSize = role === 'media' ? checkpoint.sizeInBytes : checkpoint.subtitleSizeInBytes;
          const duplicate =
            !!storedPath &&
            storedChecksum?.toString('hex') === dto.checksum.toLowerCase() &&
            String(storedSize) === dto.sizeInBytes;
          const total =
            descriptors.reduce((sum, file) => sum + file.sizeInBytes, 0) + (duplicate ? 0 : Number(dto.sizeInBytes));
          if (!Number.isSafeInteger(total)) throw new BadRequestException('Artifact budget is not finite');
          const check = async (settle = true) => {
            const live = await current(settle);
            if (await this.enforceRunningLimits(live.worker.id, live.operation, String(total), settle))
              throw new ForbiddenException('Artifact exceeds the shared operation limits');
          };
          for (const descriptor of descriptors) {
            const verified = await openRenderArtifact(folder, descriptor, check);
            verified.destroy();
          }
          return receiveRenderArtifact(
            folder,
            input,
            dto,
            check,
            (artifact) => {
              installedPath = artifact.outputPath;
              return install(role, artifact, () => check(false));
            },
            { allowEmpty: role === 'subtitle' && seal?.zeroCue === true },
          );
        },
      );
    } catch (error) {
      // A lost COMMIT acknowledgement cannot justify unlinking the file. The existing
      // durable deletion job takes its path lock and counts ALL references first.
      if (installedPath) {
        try {
          await this.studioExports.retireArtifacts(undefined, context.operation, [installedPath]);
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], 'Artifact settlement is unresolved', { cause: cleanupError });
        }
      }
      throw error;
    }
    return { accepted, refusal: null };
  }

  async readArtifact(
    sessionToken: string | undefined,
    operationId: string,
    sequence: number,
    claimToken: string | undefined,
    dto: RenderWorkerArtifactReadDto,
  ): Promise<{ stream: Readable; size: number; checksum: string }> {
    const { operation, inputDigest } = await this.artifactContext(sessionToken, operationId, claimToken);
    if (sequence !== 0) {
      throw new BadRequestException('Only a whole-export artifact can be read');
    }
    const artifact = await this.completedArtifact(operation, inputDigest, dto.chunkKey, dto.role ?? 'media');
    const stream = await openRenderArtifact(this.studioExports.stagingFolder(operation), artifact, async () => {
      await this.artifactContext(sessionToken, operationId, claimToken);
    });
    return { stream, size: artifact.sizeInBytes, checksum: artifact.outputChecksum.toString('hex') };
  }

  private async artifactContext(
    sessionToken: string | undefined,
    operationId: string,
    claimToken: string | undefined,
    touch = true,
  ) {
    if (!claimToken) {
      throw new NotFoundException('Media operation not found');
    }
    const { worker, session } = await this.authenticate(sessionToken, touch);
    const operation = await this.requireClaimed(worker.id, operationId, claimToken);
    if (
      !ARTIFACT_UPLOAD_KINDS.has(operation.kind) ||
      !operation.claimExpiresAt ||
      new Date(operation.claimExpiresAt).getTime() <= Date.now() ||
      operation.cancelRequestedAt ||
      operation.pauseRequestedAt ||
      ![MediaOperationStatus.Preparing, MediaOperationStatus.Rendering, MediaOperationStatus.Validating].includes(
        operation.status,
      )
    ) {
      throw new NotFoundException('Media operation not found');
    }
    const resolved = await this.resolveManifest(operation, { worker, session }, { waitMs: ARTIFACT_SOURCE_READ_MS });
    if (!resolved.complete) {
      if (resolved.notReady) {
        throw sourcesNotReady();
      }
      throw new ForbiddenException('Render sources are no longer authorized');
    }
    if (operation.kind === MediaOperationKind.StudioExport && !resolved.studio) {
      throw new ForbiddenException('Export sources are no longer authorized');
    }
    if (resolved.studio) {
      await this.studioExports.verifyRenderSources(operation, resolved.studio.entries);
    }
    const inputDigest = resolved.studio
      ? artifactInputDigestOf(operation, resolved.studio)
      : nonStudioArtifactInputDigestOf(operation, resolved.manifest.inputs);
    return { operation, worker, session, inputDigest };
  }

  private async completedArtifact(
    operation: MediaOperation,
    inputDigest: string,
    chunkKey?: string,
    role: 'media' | 'subtitle' = 'media',
  ): Promise<RenderArtifact> {
    const checkpoints = await this.operations.getCheckpoints(operation.id);
    const checkpoint = checkpoints[0];
    if (
      checkpoints.length !== 1 ||
      checkpoint.sequence !== 0 ||
      checkpoint.state !== MediaOperationCheckpointState.Complete ||
      checkpoint.inputDigest !== inputDigest ||
      (chunkKey !== undefined && checkpoint.chunkKey !== chunkKey) ||
      !checkpoint.outputPath ||
      !checkpoint.outputChecksum ||
      checkpoint.outputChecksum.length !== 32 ||
      Number(checkpoint.sizeInBytes) <= 0 ||
      !Number.isSafeInteger(Number(checkpoint.sizeInBytes))
    ) {
      throw new BadRequestException('Export has no matching server-verified whole-export artifact');
    }
    const seal = sidecarSealOf(operation.settings);
    if (
      seal &&
      (!checkpoint.subtitlePath ||
        !checkpoint.subtitleChecksum ||
        checkpoint.subtitleChecksum.toString('hex') !== seal.expectedSrtSha256 ||
        String(checkpoint.subtitleSizeInBytes) !== seal.sizeInBytes)
    )
      throw new BadRequestException('Export has no matching sealed subtitle artifact');
    if (role === 'subtitle') {
      if (!seal) throw new BadRequestException('Export has no subtitle role');
      return {
        outputPath: checkpoint.subtitlePath!,
        outputChecksum: checkpoint.subtitleChecksum!,
        sizeInBytes: Number(checkpoint.subtitleSizeInBytes),
      };
    }
    return {
      outputPath: checkpoint.outputPath,
      outputChecksum: checkpoint.outputChecksum,
      sizeInBytes: Number(checkpoint.sizeInBytes),
    };
  }

  private async verifyCompletedArtifact(sessionToken: string | undefined, operation: MediaOperation) {
    const current = await this.artifactContext(sessionToken, operation.id, operation.claimToken!);
    const artifact = await this.completedArtifact(operation, current.inputDigest);
    const stream = await openRenderArtifact(this.studioExports.stagingFolder(operation), artifact, async () => {
      await this.artifactContext(sessionToken, operation.id, operation.claimToken!);
    });
    stream.destroy();
    if (sidecarSealOf(operation.settings)) {
      const subtitle = await this.completedArtifact(operation, current.inputDigest, undefined, 'subtitle');
      const verified = await openRenderArtifact(this.studioExports.stagingFolder(operation), subtitle, async () => {
        await this.artifactContext(sessionToken, operation.id, operation.claimToken!);
      });
      verified.destroy();
    }
    return artifact;
  }

  async completeCheckpoint(
    sessionToken: string | undefined,
    operationId: string,
    sequence: number,
    dto: RenderWorkerCheckpointCompleteDto,
  ): Promise<RenderWorkerWriteResultDto> {
    const { worker } = await this.authenticate(sessionToken);
    const operation = await this.requireClaimed(worker.id, operationId, dto.claimToken);

    if (operation.kind === MediaOperationKind.StudioExport) {
      throw new BadRequestException('Studio exports must upload their artifact bytes');
    }

    const accepted = await this.operations.completeCheckpoint(operation.id, dto.claimToken, {
      sequence,
      chunkKey: dto.chunkKey,
      outputPath: dto.outputPath,
      outputChecksum: Buffer.from(dto.outputChecksum, 'hex'),
      sizeInBytes: Number(dto.sizeInBytes),
    });

    return { accepted, refusal: null };
  }

  /** Move to `validating`. Publication is a second step so a failed validation never publishes. */
  async beginValidation(
    sessionToken: string | undefined,
    operationId: string,
    dto: RenderWorkerCompleteDto,
  ): Promise<RenderWorkerWriteResultDto> {
    const { worker } = await this.authenticate(sessionToken);
    const operation = await this.requireClaimed(worker.id, operationId, dto.claimToken);

    const usesUploadedArtifact = operation.kind === MediaOperationKind.StudioExport || dto.artifactSequence === 0;
    if (usesUploadedArtifact) {
      await this.artifactContext(sessionToken, operation.id, dto.claimToken);
      await this.verifyCompletedArtifact(sessionToken, operation);
    }

    // FL-104: output built on a chunk the server invalidated, or never saw finish, is not validated.
    const checkpoints = await this.operations.getCheckpoints(operation.id);
    if (checkpoints.some((chunk) => chunk.state !== MediaOperationCheckpointState.Complete)) {
      return { accepted: false, refusal: null };
    }

    const accepted = await this.operations.beginValidation(operation.id, dto.claimToken, usesUploadedArtifact);
    return { accepted, refusal: null };
  }

  /**
   * Finish a validated render.
   *
   * A worker never names the asset a Studio export becomes (FL-106): it reports the file it wrote,
   * inside the directory its claim named, and the server stages it and queues its publication, which
   * re-checks access and installs the sources' privacy before anything becomes visible. Only then is
   * the render job itself completed, without a result asset. For other kinds, adoption of an output
   * belongs to their own publish paths; this only records that the claim finished.
   *
   * Any other kind may name a result, which must be a live asset of the job's owner (FL-43): a
   * worker naming anything else — another account's media, a deleted asset — is refused, and the
   * job fails with a stable code instead of publishing it as lineage.
   */
  async complete(
    sessionToken: string | undefined,
    operationId: string,
    dto: RenderWorkerCompleteDto,
  ): Promise<RenderWorkerWriteResultDto> {
    const { worker } = await this.authenticate(sessionToken);
    const operation = await this.requireClaimed(worker.id, operationId, dto.claimToken);

    if (operation.kind === MediaOperationKind.StudioExport) {
      if (dto.resultAssetId !== null) {
        throw new BadRequestException('A Studio export is published by the server; a worker cannot name its result');
      }
      if (dto.artifactSequence !== 0 || dto.output) {
        throw new BadRequestException('A Studio export must reference its server-verified artifact');
      }
      await this.artifactContext(sessionToken, operation.id, dto.claimToken);
      const artifact = await this.verifyCompletedArtifact(sessionToken, operation);
      // Container type comes from the server-selected export format, never from the worker.
      const contentType = studioExportFormatSpec(asObject(operation.settings).format)?.contentType;
      if (!contentType) {
        throw new BadRequestException('Unknown export format');
      }
      if (operation.status !== MediaOperationStatus.Validating) {
        return { accepted: false, refusal: null };
      }
      const staged = await this.studioExports.onRenderCompleted(
        operation,
        worker.id,
        {
          path: artifact.outputPath,
          checksum: artifact.outputChecksum.toString('hex'),
          sizeInBytes: String(artifact.sizeInBytes),
          contentType,
          remoteRef: null,
          ...(sidecarSealOf(operation.settings) && {
            subtitle: await this.completedArtifact(
              operation,
              (await this.artifactContext(sessionToken, operation.id, dto.claimToken)).inputDigest,
              undefined,
              'subtitle',
            ),
          }),
        },
        true,
      );
      if (!staged.accepted) {
        return { accepted: false, refusal: null };
      }
      const accepted = await this.operations.complete(
        operation.id,
        dto.claimToken,
        { resultAssetId: null },
        undefined,
        true,
      );
      if (accepted) {
        this.logger.log(`Render worker ${worker.id} completed Studio export render ${operation.id}`);
      }
      return { accepted, refusal: null };
    }

    if (operation.kind === MediaOperationKind.StudioPreview) {
      if (dto.resultAssetId !== null) {
        throw new BadRequestException('A preview frame is published by the server; a worker cannot name its result');
      }
      if (dto.artifactSequence === 0 && !dto.output) {
        if (operation.status !== MediaOperationStatus.Validating) {
          return { accepted: false, refusal: null };
        }
        await this.artifactContext(sessionToken, operation.id, dto.claimToken);
        const artifact = await this.verifyCompletedArtifact(sessionToken, operation);
        const accepted = await this.operations.complete(
          operation.id,
          dto.claimToken,
          {
            resultAssetId: null,
            result: {
              artifactSequence: 0,
              outputPath: artifact.outputPath,
              checksum: artifact.outputChecksum.toString('hex'),
              sizeInBytes: String(artifact.sizeInBytes),
            },
          },
          undefined,
          true,
        );
        if (accepted) {
          this.logger.log(`Render worker ${worker.id} completed uploaded preview artifact ${operation.id}`);
        }
        return { accepted, refusal: null };
      }
      if (!dto.output) {
        throw new BadRequestException('A preview render must report the frame it produced');
      }
      // Like an export, a frame is published only from `validating`: never after a cancel, never unvalidated.
      if (operation.status !== MediaOperationStatus.Validating) {
        return { accepted: false, refusal: null };
      }
      // FL-96: the frame is published (or, when superseded meanwhile, discarded) before the job
      // completes, so the person never waits on a finished render whose frame is missing.
      const { published } = await this.studioPreviews.onRenderCompleted(operation, dto.output);
      const accepted = await this.operations.complete(operation.id, dto.claimToken, { resultAssetId: null });
      if (accepted) {
        this.logger.log(
          `Render worker ${worker.id} completed preview ${operation.id}${published ? '' : ' (superseded, discarded)'}`,
        );
      }
      return { accepted, refusal: null };
    }

    if (dto.resultAssetId && !(await this.operations.isPublishableResult(operation.ownerId, dto.resultAssetId))) {
      this.logger.warn(
        `Render worker ${worker.id} named a result for media operation ${operation.id} that is not the owner's`,
      );
      await this.operations.fail(operation.id, dto.claimToken, {
        error: 'The worker reported a result that does not belong to this account',
        errorCode: RENDER_RESULT_NOT_OWNED,
      });
      return { accepted: false, refusal: null };
    }

    if (dto.artifactSequence === 0 && dto.resultAssetId === null) {
      if (operation.status !== MediaOperationStatus.Validating) {
        return { accepted: false, refusal: null };
      }
      await this.artifactContext(sessionToken, operation.id, dto.claimToken);
      const artifact = await this.verifyCompletedArtifact(sessionToken, operation);
      const accepted = await this.operations.complete(
        operation.id,
        dto.claimToken,
        {
          resultAssetId: null,
          result: {
            artifactSequence: 0,
            outputPath: artifact.outputPath,
            checksum: artifact.outputChecksum.toString('hex'),
            sizeInBytes: String(artifact.sizeInBytes),
          },
        },
        undefined,
        true,
      );
      if (accepted) {
        this.logger.log(`Render worker ${worker.id} completed uploaded artifact operation ${operation.id}`);
      }
      return { accepted, refusal: null };
    }

    const accepted = await this.operations.complete(operation.id, dto.claimToken, { resultAssetId: dto.resultAssetId });
    if (accepted) {
      this.logger.log(`Render worker ${worker.id} completed media operation ${operation.id}`);
    }

    return { accepted, refusal: null };
  }

  async fail(
    sessionToken: string | undefined,
    operationId: string,
    dto: RenderWorkerFailDto,
  ): Promise<RenderWorkerWriteResultDto> {
    const { worker } = await this.authenticate(sessionToken);
    const operation = await this.requireClaimed(worker.id, operationId, dto.claimToken);

    // FL-2511: the owner's cancel or pause comes first. It can be what made the worker fail, as when a download
    // is refused before the worker's next heartbeat.
    const stopped = await this.settleStop(operation, dto.claimToken, worker.id);
    // FL-2197: a source was Locked after another account's computer took the export. That is no failed
    // render, so the export goes back as it was for a worker that may read it.
    const returned =
      !stopped &&
      (await this.repository.isLockedFromWorker(
        worker,
        operation.ownerId,
        studioSourceIdsOf(operation.snapshot) ?? [],
      )) &&
      (await this.operations.requeue(operation.id, dto.claimToken, { delayMs: 0, returnAttempt: true }));
    // An export one worker could not render goes to another that can, if there is one.
    const handOver =
      !stopped &&
      !returned &&
      operation.kind === MediaOperationKind.StudioExport &&
      (await this.studioExports.canRenderElsewhere(operation, [...failedRenderWorkersOf(operation.result), worker.id]));
    // The report is accepted whether the job fails outright or goes back to the queue for its one
    // automatic retry (FL-104); either way this worker's claim is spent.
    const outcome = stopped
      ? 'stopped'
      : returned
        ? 'retrying'
        : await this.operations.fail(
            operation.id,
            dto.claimToken,
            { error: dto.error, errorCode: dto.errorCode },
            ...(handOver ? [{ handOverFrom: worker.id }] : []),
          );
    if (dto.errorCode === RENDER_DEVICE_LOST) {
      // FL-95: the GPU the session was admitted on is gone, so its evidence no longer holds. Every
      // session of the worker ends; it is given nothing until it re-admits with a fresh check.
      const revoked = await this.repository.revokeSessions(worker.id);
      await this.repository.recordAudit({
        workerId: worker.id,
        event: RenderWorkerAuditEvent.DeviceLost,
        operationId: operation.id,
        detail: { revokedSessions: revoked },
      });
      this.logger.warn(`Render worker ${worker.id} lost its GPU; ${revoked} session(s) revoked until it re-admits`);
    }
    const accepted = outcome !== false;
    if (outcome === 'failed' && operation.kind === MediaOperationKind.StudioExport) {
      await this.studioExports.onRenderFailed(operation, { errorCode: dto.errorCode, error: dto.error });
    }
    if (outcome === 'failed' && operation.kind === MediaOperationKind.StudioPreview) {
      await this.studioPreviews.onRenderFailed(operation, dto.errorCode);
    }
    if (accepted) {
      const next = returned || handOver ? 'handed to another worker' : 'retrying once';
      this.logger.warn(
        `Render worker ${worker.id} failed media operation ${operation.id}: ${dto.errorCode} (${outcome === 'retrying' ? next : outcome === 'stopped' ? 'its owner had stopped it' : 'reported'})`,
      );
    }

    return { accepted, refusal: null };
  }

  /**
   * The worker confirms it stopped. `acknowledgeCancel` in FL-104's repository is guarded by
   * status only, so the claim and worker are checked here first; a worker cannot settle a cancel
   * on a job it does not hold.
   */
  async acknowledgeCancel(
    sessionToken: string | undefined,
    operationId: string,
    dto: RenderWorkerCancelAckDto,
  ): Promise<RenderWorkerWriteResultDto> {
    const { worker } = await this.authenticate(sessionToken);
    const operation = await this.requireClaimed(worker.id, operationId, dto.claimToken);

    return { accepted: await this.settleCancel(operation, dto.claimToken, worker.id, dto.released), refusal: null };
  }

  private async settleCancel(operation: MediaOperation, claimToken: string, workerId: string, released: boolean) {
    if (operation.status !== MediaOperationStatus.Cancelling) {
      return false;
    }
    const accepted = await this.operations.acknowledgeCancel(operation.id, claimToken, { released });
    if (accepted && operation.kind === MediaOperationKind.StudioExport) {
      await this.studioExports.onRenderCancelAcknowledged(operation, workerId, released);
    }
    return accepted;
  }

  /** End a claim the way its owner asked to: cancelled, or paused with its attempt given back. */
  private async settleStop(operation: MediaOperation, claimToken: string, workerId: string): Promise<boolean> {
    return (
      // The worker did not say that what it held is gone, so that stays on record.
      (await this.settleCancel(operation, claimToken, workerId, false)) ||
      (!!operation.pauseRequestedAt && (await this.operations.settlePause(operation.id, claimToken)))
    );
  }

  /**
   * FL-96: the signalling of a preview stream this worker holds. The worker polls this at least
   * every two seconds while it streams, stops sending the moment `close` is true (then acknowledges
   * the cancel), and offers whenever `offerNeeded` is true. Bound to the claim like every other
   * worker write, so a worker can only signal for a session it holds.
   */
  async streamSignal(
    sessionToken: string | undefined,
    operationId: string,
    dto: RenderWorkerStreamSignalRequestDto,
  ): Promise<RenderWorkerStreamSignalDto> {
    const { worker } = await this.authenticate(sessionToken);
    const operation = await this.requireClaimed(worker.id, operationId, dto.claimToken);
    return this.studioStreams.workerSignal(operation);
  }

  /** FL-96: the worker's offer for a stream it holds, for the round `streamSignal` named. */
  async streamOffer(
    sessionToken: string | undefined,
    operationId: string,
    dto: RenderWorkerStreamOfferDto,
  ): Promise<RenderWorkerWriteResultDto> {
    const { worker } = await this.authenticate(sessionToken);
    const operation = await this.requireClaimed(worker.id, operationId, dto.claimToken);
    const { accepted } = await this.studioStreams.workerOffer(operation, dto);
    return { accepted, refusal: null };
  }

  /**
   * What this worker still holds for Studio exports that it must stop or delete (FL-106): renders
   * that were cancelled or abandoned, and copies of outputs it kept. Each stays listed until the
   * worker acknowledges it, whatever happened to the owner, the project or the job meanwhile.
   */
  async listRemoteReferences(sessionToken: string | undefined): Promise<RenderWorkerRemoteReferenceDto[]> {
    const { worker } = await this.authenticate(sessionToken);
    const references = await this.studioExports.listRemoteReferences(worker.id);
    return references.map((reference) => ({
      id: reference.id,
      operationId: reference.operationId,
      reason: reference.reason as StudioExportRemoteReason,
      remoteRef: reference.remoteRef,
      requestedAt: asRequiredIso(reference.requestedAt),
    }));
  }

  /** The worker confirms a reference is gone. Another worker's reference is not found. */
  async acknowledgeRemoteReference(sessionToken: string | undefined, id: string): Promise<RenderWorkerWriteResultDto> {
    const { worker } = await this.authenticate(sessionToken);
    const accepted = await this.studioExports.acknowledgeRemoteReference(id, worker.id);
    if (!accepted) {
      throw new NotFoundException('Remote reference not found');
    }
    return { accepted, refusal: null };
  }

  /* ------------------------------------------------------------------ */
  /* Worker: inputs                                                      */
  /* ------------------------------------------------------------------ */

  /**
   * Serve one input under a grant.
   *
   * Every check must hold: the session is live; the operation is claimed by *this* worker, whose lease has
   * not run out, and its owner has not asked to stop it (a grant lasts as long as that, FL-2511); the
   * operation-scoped grant verifies against this operation, this claim and this session; and the
   * resource is still readable by the owner right now. For a Studio resource that last check is
   * FL-90's `verifyReadGrant`, run as the operation owner, which re-checks live access and the
   * checksum on every open. For a single-asset workload it is the owner access check. The manifest
   * is resolved again rather than trusted from the grant, so nothing the owner lost access to since
   * the claim is served even while the grant is unexpired. Locked is not "lost access": a
   * background task reads every asset the owner's job names (owner decision, September 22, 2026). Only a
   * paired desktop of another account is refused a source that is Locked, also one locked since its claim.
   */
  async readInput(sessionToken: string | undefined, operationId: string, grant: string): Promise<FileDownloadResponse> {
    const { worker, session } = await this.authenticate(sessionToken);

    const claimed = async () => {
      const held = (await this.repository.getClaimedByWorker(operationId, worker.id)) as unknown as
        MediaOperation | undefined;
      if (!held?.claimToken) {
        throw new NotFoundException('Media operation not found');
      }
      if (held.cancelRequestedAt || held.pauseRequestedAt) {
        // Not a refusal the worker would report as a failed export: its next heartbeat tells it to stop.
        throw new ServiceUnavailableException('The owner asked to stop this operation');
      }
      return { operation: held, claimToken: held.claimToken };
    };
    const { operation, claimToken } = await claimed();

    const decision = verifyInputGrant(grant, {
      operationId: operation.id,
      binding: { claimToken, sessionTokenHash: session.token },
      now: new Date(),
    });
    if (!decision.valid) {
      throw new ForbiddenException('Input grant invalid');
    }

    const path = decision.payload.token
      ? await this.studioInputPath(operation, { worker, session }, decision.payload)
      : await this.assetInputPath(operation, { worker, session }, decision.payload);
    // Reading a long external file can take minutes, in which the worker may have been removed or lost its claim.
    await this.authenticate(sessionToken);
    if ((await claimed()).claimToken !== claimToken) {
      throw new NotFoundException('Media operation not found');
    }

    return new FileDownloadResponse({
      path,
      contentType: mimeTypes.lookup(path),
      cacheControl: CacheControl.PrivateWithoutCache,
      // FL-721 (spec §8.1): an encrypted input is decrypted as it is sent, with the operation owner's
      // key; without it the worker is answered 423 and the operation waits
      viewerId: operation.ownerId,
    });
  }

  /* ------------------------------------------------------------------ */
  /* Internals                                                           */
  /* ------------------------------------------------------------------ */

  /** What this worker may read of an operation right now: its sources, unless one is Locked away from it. */
  private async resolveManifest(
    operation: MediaOperation,
    { worker, session }: AuthenticatedRenderWorker,
    contentChecksums?: { waitMs: number },
  ): Promise<ResolvedManifest> {
    const resolved = await this.resolveSources(operation, session.id, contentChecksums);
    if (!resolved.complete) {
      return resolved;
    }
    // A Studio manifest's epochs name every asset behind it: clips, their sound, edited masters, the
    // originals of restored versions and the inputs of generated files.
    const assetIds = resolved.studio
      ? (resolved.studio.sourceEpochs ?? []).map((source) => source.assetId)
      : resolved.manifest.inputs.map((input) => input.resourceId);
    return (await this.repository.isLockedFromWorker(worker, operation.ownerId, assetIds))
      ? { complete: false, refused: [{ key: 'source', reason: 'locked' }], lockedFromWorker: true }
      : resolved;
  }

  /**
   * Resolve what an operation may read, as its owner, right now.
   *
   * Studio kinds go through FL-90: the graph in the immutable snapshot is re-resolved against the
   * owner's current access and the result must be complete. Single-asset workloads (restoration,
   * quick edit) have one source: the operation's asset, re-checked for owner access. Both run as a
   * background task for the owner, so Locked, sensitive and hidden sources the job names resolve
   * like any other: the owner chose them when they submitted the job, and a renderer that cannot
   * read them would silently produce the wrong output. User-facing exposure is unchanged; only
   * the worker, under this claim, reads them.
   */
  private async resolveSources(
    operation: MediaOperation,
    workerSessionId: string,
    contentChecksums?: { waitMs: number },
  ): Promise<ResolvedManifest> {
    const studio = studioContextOf(operation);

    if (studio) {
      const destination = operation.destination;
      if (!isStudioDestination(destination)) {
        return { complete: false, refused: [{ key: 'destination', reason: 'unknown-destination' }] };
      }

      const auth = await this.ownerAuth(operation.ownerId, workerSessionId);
      if (!auth) {
        return { complete: false, refused: [{ key: 'owner', reason: 'owner-unavailable' }] };
      }

      const source = await this.studioGraphOf(operation, studio);
      if (!source.ok) {
        return { complete: false, refused: [source.refused] };
      }

      let resolution;
      try {
        resolution = await this.studioResources.resolveProjectResources(auth, {
          projectId: operation.projectId!,
          ownerId: source.projectOwnerId,
          revision: studio.revision,
          graph: source.graph,
          // A stored project's imports come from the server's own declarations, never the claim.
          imports:
            studio.stored === true
              ? await this.studioProjects.listImportDeclarations(operation.projectId!)
              : Array.isArray(studio.imports)
                ? (studio.imports as never)
                : undefined,
          generated:
            studio.stored === true
              ? await this.studioProjects.listGeneratedResources(operation.projectId!)
              : Array.isArray(studio.generated)
                ? (studio.generated as never)
                : undefined,
          catalog: (studio.catalog as never) || undefined,
          destination: destination as StudioDestination,
          cloudConsent: studio.cloudConsent === true,
          backgroundRunner: true,
          contentChecksums,
        });
      } catch (error: Error | any) {
        if (error instanceof StudioSourcesNotReadyError) {
          return {
            complete: false,
            refused: [{ key: 'source', reason: 'not-ready' }],
            notReady: error.cause ? 'unreadable' : 'reading',
          };
        }
        // Consent missing, graph oversized, destination unknown: FL-90 refuses to enumerate at all.
        return { complete: false, refused: [{ key: 'graph', reason: String(error?.message ?? error) }] };
      }

      if (!resolution.manifest.complete) {
        return {
          complete: false,
          refused: resolution.refused.map((item) => ({ key: item.key, reason: item.reason })),
        };
      }

      if (
        resolution.manifest.sourceEpochs &&
        !(await this.studioResources.sourceEpochsMatch(
          operation.snapshot.sourceEpochs as typeof resolution.manifest.sourceEpochs,
          resolution.manifest.sourceEpochs.map((row) => row.assetId),
          operation.snapshot.sourceEpochs !== undefined,
        ))
      ) {
        return { complete: false, refused: [{ key: 'source', reason: 'source-admission-revoked' }] };
      }

      return {
        complete: true,
        studio: resolution.manifest,
        graph: source.graph,
        manifest: {
          operationId: operation.id,
          revisionId: operation.revisionId,
          inputs: resolution.manifest.entries
            .filter((entry) => entry.grant === 'render' && entry.path)
            .flatMap((entry) => [
              {
                inputId: entry.key,
                kind: entry.kind,
                resourceId: entry.id,
                checksum: entry.checksum,
                token: null,
              },
              // One more input per file of a font family; the entry's own input stays as it was.
              ...(entry.files ?? []).map((file) => ({
                inputId: studioFontFileInputId(entry.key, file.file),
                kind: entry.kind,
                resourceId: entry.id,
                checksum: file.checksum,
                token: null,
              })),
            ]),
        },
      };
    }

    const inputs: AuthorizedManifest['inputs'] = [];
    if (operation.assetId) {
      // Elevated: a Locked source is still the owner's source. No hidden-content filter either.
      const allowed = await this.accessRepository.asset.checkOwnerAccess(
        operation.ownerId,
        new Set([operation.assetId]),
        true,
      );
      if (allowed.has(operation.assetId)) {
        inputs.push({
          inputId: 'source',
          kind: 'library-asset',
          resourceId: operation.assetId,
          checksum: null,
          token: null,
        });
      }
    }

    return {
      complete: true,
      studio: null,
      manifest: { operationId: operation.id, revisionId: operation.revisionId, inputs },
    };
  }

  /**
   * Turn FL-90's worker-bound read grants into the inputs a claim hands out. Like the address around them, they
   * can last as long as the session: `readInput` ends them with the claim and its lease.
   */
  private studioInputs(
    operation: MediaOperation,
    manifest: StudioAuthorizedManifest,
    { worker, session }: AuthenticatedRenderWorker,
    now: Date,
  ): AuthorizedManifest {
    const grants = this.studioResources.issueReadGrants(manifest, {
      workerId: worker.id,
      ttlSeconds: Math.max(1, Math.ceil((new Date(session.expiresAt).getTime() - Date.now()) / 1000)),
      now,
      sourceEpochs: operation.snapshot.sourceEpochs as StudioAuthorizedManifest['sourceEpochs'],
    });
    const checksums = new Map<string, string | null>(
      manifest.entries.flatMap((entry) => [
        [entry.key, entry.checksum] as [string, string | null],
        ...(entry.files ?? []).map(
          (file) => [studioFontFileInputId(entry.key, file.file), file.checksum] as [string, string | null],
        ),
      ]),
    );

    return {
      operationId: operation.id,
      revisionId: operation.revisionId,
      inputs: grants.map((grant) => ({
        inputId: grant.key,
        kind: grant.kind,
        resourceId: grant.id,
        checksum: checksums.get(grant.key) ?? null,
        token: grant.token,
      })),
    };
  }

  /**
   * Redeem a Studio input: FL-90 verifies its own grant as the operation owner — signature, expiry,
   * worker binding, live access and checksum — and the manifest is resolved again to find the path
   * for resources FL-90 reports by reference only.
   */
  private async studioInputPath(
    operation: MediaOperation,
    authenticated: AuthenticatedRenderWorker,
    payload: { inputId: string; resourceId: string; token: string | null },
  ): Promise<string> {
    const auth = await this.ownerAuth(operation.ownerId, authenticated.session.id);
    if (!auth) {
      throw new NotFoundException('Input not available');
    }

    const verification = await this.studioResources
      .verifyReadGrant(payload.token!, {
        workerId: authenticated.worker.id,
        auth,
        backgroundRunner: true,
        sourceEpochs: operation.snapshot.sourceEpochs as StudioAuthorizedManifest['sourceEpochs'],
        waitMs: INPUT_SOURCE_READ_MS,
      })
      .catch((error: unknown) => {
        throw error instanceof StudioSourcesNotReadyError ? sourcesNotReady() : error;
      });
    if (!verification.valid) {
      this.logger.warn(`Input grant refused on media operation ${operation.id}: ${verification.reason}`);
      throw new ForbiddenException('Input grant invalid');
    }

    const { grant } = verification;
    const studio = studioContextOf(operation);
    if (
      !studio ||
      grant.revision !== studio.revision ||
      grant.scope !== 'render' ||
      grant.projectId !== operation.projectId ||
      grant.key !== payload.inputId ||
      grant.id !== payload.resourceId
    ) {
      throw new ForbiddenException('Input grant invalid');
    }

    // Even a live resource grant must belong to this operation's current resource set. Its own file was
    // compared above; the project's other files are not read for it.
    const resolved = await this.resolveManifest(operation, authenticated);
    const granted = resolved.complete ? (resolved.studio?.entries ?? []).filter((item) => item.grant === 'render') : [];
    const entry = granted.find((candidate) => candidate.key === payload.inputId);
    if (entry?.path) {
      return verification.path || entry.path;
    }
    // A file of a font family: the id is compared whole against the ids this resolution issues.
    for (const candidate of granted) {
      const file = candidate.files?.find((item) => studioFontFileInputId(candidate.key, item.file) === payload.inputId);
      if (file) {
        return file.path;
      }
    }
    throw new NotFoundException('Input not available');
  }

  /** Redeem a single-asset input: the owner must still be able to read the asset, and own it. */
  private async assetInputPath(
    operation: MediaOperation,
    authenticated: AuthenticatedRenderWorker,
    payload: { inputId: string; resourceId: string },
  ): Promise<string> {
    const resolved = await this.resolveManifest(operation, authenticated);
    const input = resolved.complete
      ? resolved.manifest.inputs.find(
          (candidate) => candidate.inputId === payload.inputId && candidate.resourceId === payload.resourceId,
        )
      : undefined;
    if (!input) {
      throw new ForbiddenException('Input grant invalid');
    }

    const asset = await this.assetRepository.getById(input.resourceId);
    if (!asset || asset.deletedAt || asset.ownerId !== operation.ownerId) {
      throw new NotFoundException('Input not available');
    }

    return asset.originalPath;
  }

  /**
   * The operation owner as an `AuthDto`, for FL-90's resolver and verifier. The acting session is
   * the worker's, carried as an elevated session and with no hidden-content filter, so the access
   * checks include the owner's Locked, sensitive and hidden assets: a background task reads every
   * asset the owner's job names (owner decision, September 22, 2026). No shared link, so FL-90's
   * shared-link refusal never applies, and a deleted owner resolves to nothing.
   */
  private async ownerAuth(ownerId: string, workerSessionId: string): Promise<AuthDto | null> {
    const user = await this.userRepository.get(ownerId, {});
    if (!user) {
      return null;
    }

    return {
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        isAdmin: user.isAdmin,
        quotaSizeInBytes: user.quotaSizeInBytes,
        quotaUsageInBytes: user.quotaUsageInBytes,
      },
      session: { id: workerSessionId, hasElevatedPermission: true },
    };
  }

  /**
   * The graph a Studio operation renders.
   *
   * A job that carries its graph renders that graph. A stored-revision job (FL-89) reads it from
   * project storage at the snapshot's revision, which is immutable once written, and only while
   * the operation's account may still read the project: its owner, or a member of the shared
   * space it is reviewed in (the live `album_user` row, re-read every time). A deleted project,
   * a missing revision or lost project access refuses the job rather than rendering something
   * nobody may be shown. Project-scoped resources belong to the project owner as stored, never to
   * a value the job claims.
   */
  private async studioGraphOf(operation: MediaOperation, studio: StudioSnapshotContext): Promise<StudioGraphSource> {
    if (studio.stored !== true) {
      return { ok: true, graph: studio.graph, projectOwnerId: operation.ownerId };
    }

    const project = await this.studioProjects.getById(operation.projectId!);
    if (!project) {
      return { ok: false, refused: { key: 'project', reason: 'project-missing' } };
    }
    if (project.deletedAt) {
      // Nothing is rendered from a project its owner has thrown away (FL-91, FL-106).
      return { ok: false, refused: { key: 'project', reason: 'project-trashed' } };
    }

    if (project.ownerId !== operation.ownerId && !(await this.isSpaceMember(operation.ownerId, project.spaceId))) {
      return { ok: false, refused: { key: 'project', reason: 'no-access' } };
    }

    const revision = await this.studioProjects.getRevision(project.id, studio.revision);
    const graph = revision ? asObject(revision.envelope).graph : undefined;
    if (graph === undefined) {
      return { ok: false, refused: { key: 'revision', reason: 'revision-missing' } };
    }

    return { ok: true, graph, projectOwnerId: project.ownerId };
  }

  private async isSpaceMember(userId: string, spaceId: string | null): Promise<boolean> {
    if (!spaceId) {
      return false;
    }
    const ids = new Set([spaceId]);
    const [owned, shared] = await Promise.all([
      this.accessRepository.album.checkOwnerAccess(userId, ids),
      this.accessRepository.album.checkSharedAlbumAccess(userId, ids, AlbumUserRole.Viewer),
    ]);
    return owned.has(spaceId) || shared.has(spaceId);
  }

  private grantInputs(
    manifest: AuthorizedManifest,
    binding: { claimToken: string; sessionTokenHash: Buffer; expiresAt: Date },
  ): RenderWorkerClaimDto['inputs'] {
    return manifest.inputs.map((input) => {
      const grant = signInputGrant(
        {
          operationId: manifest.operationId,
          inputId: input.inputId,
          resourceId: input.resourceId,
          token: input.token,
          expiresAt: binding.expiresAt.getTime(),
        },
        { claimToken: binding.claimToken, sessionTokenHash: binding.sessionTokenHash },
      );

      return {
        inputId: input.inputId,
        kind: input.kind,
        resourceId: input.resourceId,
        checksum: input.checksum,
        url: `/api/render-workers/operations/${manifest.operationId}/inputs/${grant}`,
        expiresAt: binding.expiresAt.toISOString(),
      };
    });
  }

  /**
   * Enforce the wall-clock and output ceilings on a claimed operation. A breach fails the job under
   * its own claim and audits it; the returned reason is what the worker is told.
   *
   * Both ceilings are per attempt. The clock runs from `attemptStartedAt`, which every claim
   * resets, and `outputBytes` is reset by the claim too, so the automatic retry an operation gets
   * after a failure is not charged for the attempt that failed. `startedAt` is only the fallback
   * for a row claimed before the column existed.
   */
  private async enforceRunningLimits(
    workerId: string,
    operation: MediaOperation,
    reportedOutputBytes: string | undefined,
    settle = true,
  ): Promise<RenderWorkerRefusalReason | null> {
    const [worker, instanceLimit, userLimit] = await Promise.all([
      this.repository.getWorker(workerId),
      this.repository.getLimit(RENDER_WORKER_LIMIT_INSTANCE_SUBJECT),
      this.repository.getLimit(operation.ownerId),
    ]);

    const limits = tightestLimits(
      worker ? limitsOf(worker) : null,
      instanceLimit ? limitsOf(instanceLimit) : DEFAULT_INSTANCE_LIMITS,
      userLimit ? limitsOf(userLimit) : null,
    );

    const outputBytes = Math.max(Number(operation.outputBytes ?? 0), Number(reportedOutputBytes ?? 0));
    const attemptStartedAt = operation.attemptStartedAt ?? operation.startedAt;
    const decision = evaluateRunningLimits({
      startedAt: attemptStartedAt ? new Date(attemptStartedAt) : null,
      outputBytes,
      limits,
      now: new Date(),
    });
    if (decision.admitted) {
      return null;
    }

    if (!settle) return decision.reason;
    await this.operations.fail(operation.id, operation.claimToken!, {
      error: `Stopped by the server: ${decision.reason}`,
      errorCode: decision.reason,
    });
    await this.repository.recordAudit({
      workerId,
      event: RenderWorkerAuditEvent.LimitExceeded,
      reason: decision.reason,
      operationId: operation.id,
      detail: {
        attempt: operation.attempt,
        outputBytes: String(outputBytes),
        maxOutputBytes: limits.maxOutputBytes,
        maxWallClockMs: limits.maxWallClockMs,
      },
    });
    this.logger.warn(`Media operation ${operation.id} stopped on worker ${workerId}: ${decision.reason}`);

    return decision.reason;
  }

  /**
   * The operation a worker may write to: the id it names, under the claim token it presents, held
   * by the worker its session belongs to. Anything else — another worker's token, a lapsed claim, a
   * finished job — is "not found", the same answer as a job that never existed.
   */
  private async requireClaimed(workerId: string, operationId: string, claimToken: string): Promise<MediaOperation> {
    const operation = await this.repository.getClaimed(operationId, workerId, claimToken);
    if (!operation) {
      throw new NotFoundException('Media operation not found');
    }

    return operation as unknown as MediaOperation;
  }

  private async findWorker(id: string): Promise<RenderWorker> {
    const worker = await this.repository.getWorker(id);
    if (!worker) {
      throw new NotFoundException('Render worker not found');
    }

    return worker;
  }
}
