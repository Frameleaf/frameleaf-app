/**
 * Render worker admission rules (FL-95 `STU-401`), kept free of NestJS and the database so the
 * gate can be read and tested on its own.
 *
 * Three things live here:
 *
 * 1. The admission decisions. Whether a worker may be given a session, whether it may claim a
 *    particular operation, and whether a running operation is still inside its limits. Each is a
 *    pure function over plain inputs that returns a stable `RenderWorkerRefusalReason` rather
 *    than throwing, because the same reason is written to the audit trail, onto the refused
 *    operation and into the HTTP answer.
 * 2. The operation-scoped input grant. A worker never reads library media with its own
 *    credential: every input is handed out as a short-lived URL whose signature is bound to the
 *    claim it was issued under. When the claim changes hands the URL is worthless, which is the
 *    property that makes "a worker may only read the inputs of operations it claimed" hold.
 * 3. The seams two sibling stories implement. FL-90 owns *which* inputs an operation may read
 *    (the authorized manifest); FL-110 owns whether a destination is *currently able* to take
 *    work (destination health). This story defines the interfaces and ships an honest default
 *    for each; it does not depend on their code.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { MediaOperationDestination, MediaOperationKind, RenderWorkerRefusalReason } from 'src/enum.js';
import { isRenderWorkerMediaOperationKind } from 'src/utils/media-operation.js';
import { studioExportFormatSpec } from 'src/utils/studio-export-formats.js';
import { LANDSCAPE_REFRAME_PROFILE, REFRAME_PROFILE, isReframeShape } from 'src/utils/studio-reframe.js';

/* ------------------------------------------------------------------ */
/* Seams                                                                */
/* ------------------------------------------------------------------ */

/** NestJS injection token. FL-110 registers a provider under it; nothing else is needed. */
export const DESTINATION_HEALTH_PROVIDER = 'FRAMELEAF_DESTINATION_HEALTH_PROVIDER';

/**
 * One thing a render needs to read, as the worker sees it. `resourceId` is a library asset id or
 * an FL-90 resource id; never a path. `token` is FL-90's signed read grant for Studio resources,
 * carried opaquely inside the operation-scoped grant and verified by FL-90 on redemption.
 */
export type AuthorizedInput = {
  /** FL-90's resource key (`kind:id`), or `source` for a single-asset workload. */
  inputId: string;
  kind: string;
  resourceId: string;
  /** The checksum the manifest was resolved against, when known. The worker verifies it. */
  checksum: string | null;
  token: string | null;
};

/**
 * Everything an operation is allowed to read, resolved against the *current* access state of its
 * owner. For Studio kinds this is FL-90's `StudioAuthorizedManifest` reduced to what a worker may
 * see; for single-asset workloads it is the source asset, re-checked for owner access.
 */
export type AuthorizedManifest = {
  operationId: string;
  revisionId: string | null;
  inputs: AuthorizedInput[];
};

/**
 * Whether a destination can take work right now. `unknown` is the honest default when nothing
 * has probed it; measured claim transactions require fresh `available` health. FL-110 supplies the real provider
 * (Frameleaf Cloud availability, LAN reachability, local GPU presence).
 */
export type DestinationHealth = {
  destination: MediaOperationDestination;
  state: 'available' | 'unavailable' | 'unknown';
  /** Operator detail, shown on the admin page. Never a credential. */
  reason: string | null;
  checkedAt: Date | null;
};

export interface DestinationHealthProvider {
  check(destination: MediaOperationDestination, destinationDetail: string | null): Promise<DestinationHealth>;
}

/** The default until FL-110 lands: nothing is probed, so nothing is claimed. */
export class UnknownDestinationHealthProvider implements DestinationHealthProvider {
  check(destination: MediaOperationDestination): Promise<DestinationHealth> {
    return Promise.resolve({ destination, state: 'unknown', reason: null, checkedAt: null });
  }
}

/**
 * FL-408: the destination health this server can vouch for without probing anything remote. The
 * `local` destination is this deployment's own hardware, including the bundled machine-learning
 * container's Studio worker; a worker reaching this server to claim is itself the evidence that
 * it is up, and admission already holds what it reported about its renderer. LAN and cloud
 * destinations stay `unknown` until FL-110 probes them, so no enrolled worker claims for them. A
 * paired desktop is not checked here: its live session is its health (FL-2197).
 */
export class LocalDestinationHealthProvider implements DestinationHealthProvider {
  check(destination: MediaOperationDestination): Promise<DestinationHealth> {
    if (destination === MediaOperationDestination.Local) {
      return Promise.resolve({ destination, state: 'available', reason: null, checkedAt: new Date() });
    }
    return Promise.resolve({ destination, state: 'unknown', reason: null, checkedAt: null });
  }
}

/* ------------------------------------------------------------------ */
/* Limits                                                               */
/* ------------------------------------------------------------------ */

/** A ceiling of null means "no ceiling". Values are plain numbers; bigint columns are converted first. */
export type RenderLimits = {
  maxConcurrentOperations: number;
  maxWallClockMs: number | null;
  maxOutputBytes: number | null;
};

/**
 * Combine ceilings from several sources by taking the tightest of each. A per-account row does
 * not loosen the instance default, and neither loosens the worker: the strictest source wins.
 */
export const tightestLimits = (...sources: Array<Partial<RenderLimits> | null | undefined>): RenderLimits => {
  const result: RenderLimits = {
    maxConcurrentOperations: Infinity,
    maxWallClockMs: null,
    maxOutputBytes: null,
  };

  for (const source of sources) {
    if (!source) {
      continue;
    }

    if (typeof source.maxConcurrentOperations === 'number') {
      result.maxConcurrentOperations = Math.min(result.maxConcurrentOperations, source.maxConcurrentOperations);
    }

    result.maxWallClockMs = tighter(result.maxWallClockMs, source.maxWallClockMs);
    result.maxOutputBytes = tighter(result.maxOutputBytes, source.maxOutputBytes);
  }

  return result;
};

const tighter = (current: number | null, candidate: number | null | undefined): number | null => {
  if (candidate === null || candidate === undefined) {
    return current;
  }
  return current === null ? candidate : Math.min(current, candidate);
};

/* ------------------------------------------------------------------ */
/* Admission                                                            */
/* ------------------------------------------------------------------ */

export type AdmissionDecision = { admitted: true } | { admitted: false; reason: RenderWorkerRefusalReason };

const refuse = (reason: RenderWorkerRefusalReason): AdmissionDecision => ({ admitted: false, reason });
const ADMIT: AdmissionDecision = { admitted: true };

export type SessionAdmissionInput = {
  worker: {
    revoked: boolean;
    engineDigest: string | null;
    conformanceMaxAgeMs: number;
    lastConformanceReportedAt: Date | null;
  };
  report: {
    engineDigest: string;
    /** When the worker ran its conformance check. Must be recent and must be newer than the last one accepted. */
    conformanceReportedAt: Date;
    /** True when the renderer is a software or fallback device. Refused outright. */
    softwareRenderer: boolean;
  };
  now: Date;
};

/**
 * May this worker be given a session?
 *
 * The order is deliberate: revocation first because nothing else matters after it; then the
 * report's freshness, replay and digest, in the order that fails fastest for the common mistakes
 * (an old report, a re-sent report, an upgraded engine); then the hardware class. A software GPU
 * is refused even when everything else is in order, because a software renderer cannot produce
 * the HDR and Dolby Vision output full Studio is gated on and must never be admitted as if it could.
 */
export const evaluateSessionAdmission = ({ worker, report, now }: SessionAdmissionInput): AdmissionDecision => {
  if (worker.revoked) {
    return refuse(RenderWorkerRefusalReason.WorkerRevoked);
  }

  const reportedAt = report.conformanceReportedAt.getTime();
  if (Number.isNaN(reportedAt) || reportedAt > now.getTime() + CLOCK_SKEW_MS) {
    // A report from the future is not evidence of anything that has happened.
    return refuse(RenderWorkerRefusalReason.ConformanceStale);
  }

  if (now.getTime() - reportedAt > worker.conformanceMaxAgeMs) {
    return refuse(RenderWorkerRefusalReason.ConformanceStale);
  }

  if (worker.lastConformanceReportedAt && reportedAt <= worker.lastConformanceReportedAt.getTime()) {
    return refuse(RenderWorkerRefusalReason.ConformanceReplayed);
  }

  if (worker.engineDigest && worker.engineDigest !== report.engineDigest) {
    return refuse(RenderWorkerRefusalReason.EngineDigestMismatch);
  }

  if (report.softwareRenderer) {
    return refuse(RenderWorkerRefusalReason.SoftwareRenderer);
  }

  return ADMIT;
};

export type LiveRenderSessionInput = {
  worker: {
    revoked: boolean;
    engineDigest: string | null;
    conformanceMaxAgeMs: number;
  };
  session: {
    revoked: boolean;
    expiresAt: Date;
    engineDigest: string | null;
    conformanceReportedAt: Date;
    scopes: readonly MediaOperationKind[];
  };
  now: Date;
};

/**
 * Is this admitted session still evidence of a qualified renderer (FL-42)? It must be live
 * (unrevoked, unexpired, its worker active), its conformance report still within the worker's
 * freshness window, and — when the worker is pinned to an engine digest — admitted on that digest.
 * A digest the administrator changed after admission disqualifies the session until it re-admits.
 * Admission already refuses software renderers, so a qualified session is a GPU renderer.
 */
export const isQualifiedRenderSession = ({ worker, session, now }: LiveRenderSessionInput): boolean => {
  if (worker.revoked || session.revoked || session.expiresAt.getTime() <= now.getTime()) {
    return false;
  }
  const reportedAt = session.conformanceReportedAt.getTime();
  if (
    Number.isNaN(reportedAt) ||
    reportedAt > now.getTime() + CLOCK_SKEW_MS ||
    now.getTime() - reportedAt > worker.conformanceMaxAgeMs
  ) {
    return false;
  }
  if (worker.engineDigest && worker.engineDigest !== session.engineDigest) {
    return false;
  }
  return session.scopes.some((kind) => isRenderWorkerMediaOperationKind(kind));
};

/** How far ahead of the server a worker's clock may be before its report is treated as invalid. */
export const CLOCK_SKEW_MS = 5 * 60 * 1000;

export type ClaimAdmissionInput = {
  worker: {
    id: string;
    name: string;
    /** The destinations it takes jobs for (`renderDestinationsOf`). */
    destinations: readonly MediaOperationDestination[];
    revoked: boolean;
    kinds: readonly MediaOperationKind[];
    gpuMemoryBytes: number | null;
    /** Operations this worker already holds. */
    activeOperations: number;
    limits: RenderLimits;
    engineDigest: string | null;
    conformanceMaxAgeMs: number;
  };
  session: {
    expiresAt: Date;
    revoked: boolean;
    scopes: readonly MediaOperationKind[];
    /** What the worker was admitted with. A claim is measured against this, not a fresh figure. */
    gpuMemoryBytes: number | null;
    engineDigest: string | null;
    conformanceReportedAt: Date;
    /**
     * The encoders and containers the session's conformance check verified (FL-95). Null when the
     * session proved none, which admits no job that names an output format.
     */
    capabilities?: { codecs: readonly string[]; formats: readonly string[] } | null;
  };
  operation: {
    kind: MediaOperationKind;
    destination: MediaOperationDestination;
    destinationDetail: string | null;
    snapshot: Record<string, unknown>;
    /** The job's output settings; `format` names what it writes (FL-106 Studio export formats). */
    settings?: Record<string, unknown>;
  };
  owner: {
    /** Operations this account already has claimed, across every worker. */
    activeOperations: number;
    limits: RenderLimits;
  };
  destinationHealth: DestinationHealth;
  now: Date;
};

/**
 * May this worker take this operation?
 *
 * Refusals about the worker (revoked, expired, wrong destination, out of scope) mean the worker
 * should stop asking; refusals about the operation (limits, memory) mean it should try the next
 * one. The caller uses {@link isWorkerRefusal} to tell them apart and records the second kind on
 * the operation, so its owner can see why it is still queued.
 */
export const evaluateClaimAdmission = (input: ClaimAdmissionInput): AdmissionDecision => {
  const { worker, session, operation, owner, destinationHealth, now } = input;

  if (worker.revoked || session.revoked) {
    return refuse(RenderWorkerRefusalReason.WorkerRevoked);
  }

  if (session.expiresAt.getTime() <= now.getTime()) {
    return refuse(RenderWorkerRefusalReason.SessionExpired);
  }

  if (!worker.destinations.includes(operation.destination)) {
    // A home worker never takes a cloud job and a cloud worker never takes a local one. The
    // destination was the person's explicit choice; admission does not reinterpret it.
    return refuse(RenderWorkerRefusalReason.DestinationMismatch);
  }

  if (
    operation.destinationDetail &&
    operation.destinationDetail !== worker.id &&
    operation.destinationDetail !== worker.name
  ) {
    return refuse(RenderWorkerRefusalReason.WorkerMismatch);
  }

  // FL-73: whatever a scope says, a remote renderer is never handed a job that runs on the server.
  if (
    !isRenderWorkerMediaOperationKind(operation.kind) ||
    !session.scopes.includes(operation.kind) ||
    !worker.kinds.includes(operation.kind)
  ) {
    return refuse(RenderWorkerRefusalReason.ScopeExceeded);
  }

  if (destinationHealth.state === 'unavailable') {
    return refuse(RenderWorkerRefusalReason.DestinationUnavailable);
  }

  const requiredEngine = snapshotString(operation.snapshot, 'engineDigest');
  if (requiredEngine && session.engineDigest && requiredEngine !== session.engineDigest) {
    // The job was snapshotted against one engine; rendering it on another is different work.
    return refuse(RenderWorkerRefusalReason.EngineDigestMismatch);
  }

  const output = requiredOutput(operation.settings);
  if (output?.profiles) {
    // An unexpired credential may outlive its measurement or an admin enrollment change.
    // Only paired Sidecar output requires this stronger current-session qualification.
    if (
      !requiredEngine ||
      !worker.engineDigest ||
      worker.engineDigest !== session.engineDigest ||
      session.engineDigest !== requiredEngine
    ) {
      return refuse(RenderWorkerRefusalReason.EngineDigestMismatch);
    }
    if (!isQualifiedRenderSession({ worker, session, now })) {
      return refuse(RenderWorkerRefusalReason.ConformanceStale);
    }
  }
  if (output && !provesOutput(session.capabilities ?? null, output)) {
    // Bound to the evidence, not to a hope: an unproven encoder would fail or fall back mid-render.
    return refuse(RenderWorkerRefusalReason.CodecUnsupported);
  }

  const gpuHint = snapshotNumber(operation.snapshot, 'gpuMemoryHintBytes');
  const requiredMemory = renderMemoryOf(operation.settings);
  if (
    requiredMemory === undefined ||
    session.gpuMemoryBytes === null ||
    !Number.isSafeInteger(session.gpuMemoryBytes) ||
    session.gpuMemoryBytes < Math.max(requiredMemory, gpuHint ?? 0)
  ) {
    return refuse(RenderWorkerRefusalReason.GpuMemoryInsufficient);
  }

  if (worker.activeOperations >= worker.limits.maxConcurrentOperations) {
    return refuse(RenderWorkerRefusalReason.WorkerConcurrency);
  }

  if (owner.activeOperations >= owner.limits.maxConcurrentOperations) {
    return refuse(RenderWorkerRefusalReason.UserConcurrency);
  }

  return ADMIT;
};

/** Refusals that are about the worker itself. After one of these the worker should stop claiming. */
export const WORKER_REFUSALS: ReadonlySet<RenderWorkerRefusalReason> = new Set([
  RenderWorkerRefusalReason.InvalidCredential,
  RenderWorkerRefusalReason.WorkerRevoked,
  RenderWorkerRefusalReason.SessionExpired,
  RenderWorkerRefusalReason.ConformanceStale,
  RenderWorkerRefusalReason.ConformanceReplayed,
  RenderWorkerRefusalReason.SoftwareRenderer,
  RenderWorkerRefusalReason.WorkerConcurrency,
]);

export const isWorkerRefusal = (reason: RenderWorkerRefusalReason) => WORKER_REFUSALS.has(reason);

export type RunningLimitsInput = {
  startedAt: Date | null;
  outputBytes: number;
  limits: RenderLimits;
  now: Date;
};

/**
 * Is a claimed operation still within its ceilings? Checked on every heartbeat and progress
 * report, so a runaway render is stopped by the server rather than trusted to stop itself.
 */
export const evaluateRunningLimits = ({
  startedAt,
  outputBytes,
  limits,
  now,
}: RunningLimitsInput): AdmissionDecision => {
  if (limits.maxWallClockMs !== null && startedAt && now.getTime() - startedAt.getTime() > limits.maxWallClockMs) {
    return refuse(RenderWorkerRefusalReason.WallClockExceeded);
  }

  if (limits.maxOutputBytes !== null && outputBytes > limits.maxOutputBytes) {
    return refuse(RenderWorkerRefusalReason.OutputBytesExceeded);
  }

  return ADMIT;
};

/** Legacy paired-output profiles: MP4/H.264 at 720p, high quality, preserved audio (FL-105 v1). */
export const LEGACY_SIDECAR_PROFILE = 'mp4-h264+srt-sidecar-v1';
export const LEGACY_EMBEDDED_PROFILE = 'mp4-h264+mov-text-v1';
/**
 * FL-105 / FL-408: paired output for every SDR video format, resolution and quality. A worker that
 * names these writes the sealed SRT sibling, or the sealed cues as the container's own text track.
 */
export const SIDECAR_PROFILE = 'srt-sidecar-v2';
export const EMBEDDED_PROFILE = 'embedded-text-v2';
/**
 * FL-674: a worker that names this writes its 10-bit video formats (Main10, 10-bit AV1, ProRes 422 HQ)
 * for an SDR picture. Without it, a session's 10-bit precision proves only its HDR masters: the bundled
 * worker writes `mp4-hevc-main10` solely as an HDR10 or HLG master and refuses it for an SDR project.
 */
export const SDR_TEN_BIT_PROFILE = 'sdr-10bit-v1';

export type RequiredOutput = {
  format: string;
  codec: readonly string[];
  container: string;
  /** Any one of these must appear in the session's formats evidence. */
  profiles?: readonly string[];
  subtitleCodec?: string;
  /** The format id itself must appear in the evidence (FL-105 matrix formats). */
  combination?: boolean;
  /** FL-563: a vertical or square export; the session must name `reframe-v1`. */
  reframe?: boolean;
  landscapeReframe?: boolean;
};

const impossible = (format: unknown): RequiredOutput => ({
  format: typeof format === 'string' ? format : '',
  codec: [],
  container: '',
});

/** What a job's output needs, or null when it names no output format. An unknown format needs the impossible. */
export const requiredOutput = (settings: Record<string, unknown> | undefined): RequiredOutput | null => {
  const output = requiredFormatOutput(settings);
  const shape = settings?.shape;
  if (!output || shape === undefined || shape === 'original') {
    return output;
  }
  // FL-563: only SDR video takes a shape, and only from a worker that derives the shaped graph.
  const spec = studioExportFormatSpec(output.format);
  if (!isReframeShape(shape) || spec?.kind !== 'video' || spec.bitDepth !== 8 || settings?.color !== 'preserve') {
    return impossible(output.format);
  }
  return { ...output, reframe: true, ...(shape === 'landscape' && { landscapeReframe: true }) };
};

const requiredFormatOutput = (settings: Record<string, unknown> | undefined): RequiredOutput | null => {
  const format = settings?.format;
  const mode = settings?.subtitleMode;
  const sidecar = mode === 'sidecar';
  const embedded = mode === 'embedded';
  if (mode !== undefined && mode !== 'burn' && mode !== 'off' && !sidecar && !embedded) {
    return impossible(format);
  }
  if (typeof format !== 'string' || format.length === 0) {
    return sidecar || embedded ? impossible(format) : null;
  }
  const spec = studioExportFormatSpec(format);
  if (!spec) {
    return { format, codec: [], container: format };
  }
  // Sound alone has no captions to burn, embed or pair.
  if (spec.kind === 'audio' && mode !== undefined && mode !== 'off') {
    return impossible(format);
  }
  const base: RequiredOutput = {
    format,
    codec: spec.writers,
    container: spec.container,
    ...(spec.combination && { combination: true }),
  };
  if (!sidecar && !embedded) {
    return base;
  }
  // Paired output never falls back to an ordinary writer: SDR video only, and the text track must
  // exist in the container. Graph/range authority and the semantic seal stay server declaration gates.
  if (spec.kind !== 'video' || spec.bitDepth !== 8 || settings?.color !== 'preserve' || (embedded && !spec.textTrack)) {
    return impossible(format);
  }
  const legacy =
    format === 'mp4-h264' &&
    settings?.resolution === '720p' &&
    (settings?.quality ?? 'high') === 'high' &&
    (settings?.audio ?? 'preserve') === 'preserve';
  return sidecar
    ? { ...base, profiles: legacy ? [LEGACY_SIDECAR_PROFILE, SIDECAR_PROFILE] : [SIDECAR_PROFILE] }
    : {
        ...base,
        profiles: legacy ? [LEGACY_EMBEDDED_PROFILE, EMBEDDED_PROFILE] : [EMBEDDED_PROFILE],
        subtitleCodec: spec.textTrack,
      };
};

/** Did the session's evidence name one of this format's encoders, exactly, and its container? */
export const provesOutput = (
  capabilities: { codecs: readonly string[]; formats: readonly string[] } | null,
  output: RequiredOutput,
): boolean => {
  if (!capabilities || output.codec.length === 0) {
    return false;
  }
  const codecs = new Set(capabilities.codecs.map((codec) => codec.toLowerCase()));
  const formats = capabilities.formats.map((format) => format.toLowerCase());
  return (
    output.codec.some((encoder) => codecs.has(encoder)) &&
    (!output.subtitleCodec || codecs.has(output.subtitleCodec)) &&
    formats.includes(output.container) &&
    (!output.combination || capabilities.formats.includes(output.format)) &&
    (!output.profiles || output.profiles.some((profile) => capabilities.formats.includes(profile))) &&
    (!output.reframe || capabilities.formats.includes(REFRAME_PROFILE)) &&
    (!output.landscapeReframe || capabilities.formats.includes(LANDSCAPE_REFRAME_PROFILE))
  );
};

const snapshotString = (snapshot: Record<string, unknown>, key: string): string | null => {
  const value = snapshot[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
};

const snapshotNumber = (snapshot: Record<string, unknown>, key: string): number | null => {
  const value = snapshot[key];
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    return Number(value);
  }
  return null;
};

/* ------------------------------------------------------------------ */
/* Input grants                                                         */
/* ------------------------------------------------------------------ */

export type InputGrantPayload = {
  operationId: string;
  inputId: string;
  resourceId: string;
  /** FL-90's read grant for a Studio resource, verified again on redemption. Null for a plain asset. */
  token: string | null;
  /** Milliseconds since the epoch: the worker session's end. The claim and its lease end the grant earlier. */
  expiresAt: number;
};

export type InputGrantBinding = {
  /** The claim the grant was minted under. A different claim on the same operation cannot verify it. */
  claimToken: string;
  /** The session credential's stored digest. A different session cannot verify it either. */
  sessionTokenHash: Buffer;
};

/**
 * The signing key is derived from the claim and the session rather than from a server-wide
 * secret. There is nothing to leak that outlives the claim, and a resurrected worker with a
 * stale token cannot mint or verify anything for the job its replacement is running.
 */
const grantKey = ({ claimToken, sessionTokenHash }: InputGrantBinding) =>
  createHmac('sha256', sessionTokenHash).update(claimToken).digest();

const encode = (value: Buffer | string) => Buffer.from(value).toString('base64url');

export const signInputGrant = (payload: InputGrantPayload, binding: InputGrantBinding): string => {
  const body = encode(JSON.stringify(payload));
  const signature = createHmac('sha256', grantKey(binding)).update(body).digest();
  return `${body}.${encode(signature)}`;
};

export type InputGrantRejection = 'malformed' | 'signature' | 'expired' | 'operation-mismatch';

export type InputGrantDecision =
  { valid: true; payload: InputGrantPayload } | { valid: false; reason: InputGrantRejection };

/**
 * Verify a grant against the operation it is being used on and the claim and session presenting
 * it. The operation id in the URL path must match the one signed into the grant, so a grant for
 * one job cannot be replayed against another even by the same worker.
 */
export const verifyInputGrant = (
  grant: string,
  expected: { operationId: string; binding: InputGrantBinding; now: Date },
): InputGrantDecision => {
  const [body, signature, ...rest] = grant.split('.');
  if (!body || !signature || rest.length > 0) {
    return { valid: false, reason: 'malformed' };
  }

  const expectedSignature = createHmac('sha256', grantKey(expected.binding)).update(body).digest();
  const givenSignature = Buffer.from(signature, 'base64url');
  if (givenSignature.length !== expectedSignature.length || !timingSafeEqual(givenSignature, expectedSignature)) {
    return { valid: false, reason: 'signature' };
  }

  let payload: InputGrantPayload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as InputGrantPayload;
  } catch {
    return { valid: false, reason: 'malformed' };
  }

  if (
    typeof payload?.operationId !== 'string' ||
    typeof payload.inputId !== 'string' ||
    typeof payload.resourceId !== 'string' ||
    (payload.token !== null && typeof payload.token !== 'string') ||
    typeof payload.expiresAt !== 'number'
  ) {
    return { valid: false, reason: 'malformed' };
  }

  if (payload.operationId !== expected.operationId) {
    return { valid: false, reason: 'operation-mismatch' };
  }

  if (payload.expiresAt <= expected.now.getTime()) {
    return { valid: false, reason: 'expired' };
  }

  return { valid: true, payload };
};

/* ------------------------------------------------------------------ */
/* Output support (FL-42)                                               */
/* ------------------------------------------------------------------ */

/** The colour an admitted session's conformance check verified. Absent means only 8-bit SDR. */
export type RenderColorPrecision = { maxBitDepth: number; hdr10: boolean; dolbyVision: boolean };

export const SDR_ONLY: RenderColorPrecision = Object.freeze({ maxBitDepth: 8, hdr10: false, dolbyVision: false });

/** Why no admitted worker can render an export as asked; each one names what the person can change. */
export enum RenderOutputRefusal {
  /** No qualified render session is live for the destination. */
  NoQualifiedWorker = 'no-qualified-worker',
  /** Every qualified worker verified less GPU memory than the resolution needs. */
  InsufficientMemory = 'insufficient-memory',
  /** No qualified worker verified the colour handling (bit depth, HDR10, Dolby Vision). */
  IncompatibleColor = 'incompatible-color',
  /** No qualified worker verified an encoder for the format. */
  CodecUnavailable = 'codec-unavailable',
}

/**
 * GPU memory a render at each resolution needs, as policy: a worker that verified less is never
 * offered the export (it would fail mid-render or fall back to software, which admission refuses).
 */
export const RENDER_MEMORY_BY_RESOLUTION: Readonly<Record<string, number>> = Object.freeze({
  '720p': 2 * 1024 ** 3,
  '1080p': 4 * 1024 ** 3,
  '1440p': 6 * 1024 ** 3,
  '2160p': 8 * 1024 ** 3,
  original: 8 * 1024 ** 3,
});

/**
 * The working memory an export needs. Sound alone composites only the smallest picture (FL-105), so
 * it needs the 720p budget whatever resolution the request names.
 */
export const renderMemoryOf = (settings: Record<string, unknown> | undefined): number | undefined => {
  const resolution = studioExportFormatSpec(settings?.format)?.kind === 'audio' ? '720p' : settings?.resolution;
  return typeof resolution === 'string' && Object.hasOwn(RENDER_MEMORY_BY_RESOLUTION, resolution)
    ? RENDER_MEMORY_BY_RESOLUTION[resolution]
    : undefined;
};

/** Picture precision a format promises: Main10, 10-bit AV1 and ProRes 422 HQ are 10-bit. */
const formatBitDepth = (format: string) => studioExportFormatSpec(format)?.bitDepth ?? 8;

export type RenderOutputRequest = {
  format: string;
  color: string;
  resolution: string;
  /** The precision the export's contract needs when its sources raise it (an HDR picture kept as is). */
  minBitDepth?: number;
  /**
   * FL-107: the HDR transfer the export's contract promises, when it keeps or makes an HDR picture.
   * `null` is a sealed SDR picture (FL-674); absent means the contract is not known yet.
   */
  transfer?: 'smpte2084' | 'arib-std-b67' | null;
  subtitleMode?: string;
  quality?: string;
  audio?: string;
  /** FL-563: `vertical` or `square` needs a session that names `reframe-v1`; same memory as the resolution. */
  shape?: string;
};

export type RenderOutputCandidate = {
  gpuMemoryBytes: number | null;
  codecs: readonly string[];
  /** Container evidence from this same session; legacy sessions without it prove no output. */
  formats?: readonly string[] | null;
  colorPrecision: RenderColorPrecision | null;
  /** Positive, matching enrollment/session engine binding; absent remains valid for legacy output. */
  engineDigest?: string | null;
};

/**
 * FL-107: exact evidence that a session wrote `format` with an HDR transfer and decoded it back
 * (`mp4-hevc-main10+pq`, `mp4-hevc-main10+hlg`). The colour precision flags have no HLG field, so an
 * HLG export is offered only to a session that names this token for the format asked for.
 */
export const hdrMasterEvidence = (format: string, transfer: 'smpte2084' | 'arib-std-b67') =>
  `${format}+${transfer === 'smpte2084' ? 'pq' : 'hlg'}`;

/**
 * FL-2511: the formats a session wrote as an HDR master, or null when it names none and only its colour
 * precision speaks for it. The bundled worker writes ProRes and AV1 too, but never with an HDR picture.
 */
export const hdrMasterFormats = (formats: readonly string[] | null | undefined): string[] | null => {
  const named = (formats ?? []).flatMap((token) => /^(.+)\+(?:pq|hlg)$/.exec(token)?.[1] ?? []);
  return named.length > 0 ? [...new Set(named)] : null;
};

const colorSupported = (
  request: Pick<RenderOutputRequest, 'color' | 'format' | 'minBitDepth' | 'transfer'>,
  candidate: Pick<RenderOutputCandidate, 'colorPrecision' | 'formats'>,
) => {
  const { color, format, minBitDepth = 8, transfer } = request;
  const precision = candidate.colorPrecision ?? SDR_ONLY;
  if (format === 'hdr-jpeg' || format === 'hdr-heic') return precision.maxBitDepth >= 10 && precision.hdr10;
  const depth = Math.max(formatBitDepth(format), color === 'preserve' ? 8 : 10, minBitDepth, transfer ? 10 : 8);
  if (precision.maxBitDepth < depth) {
    return false;
  }
  // FL-674: an SDR picture in a 10-bit video format needs a session that verified writing one.
  if (
    transfer === null &&
    formatBitDepth(format) > 8 &&
    studioExportFormatSpec(format)?.kind === 'video' &&
    !(candidate.formats ?? []).includes(SDR_TEN_BIT_PROFILE)
  ) {
    return false;
  }
  // An HLG picture (kept from HLG sources) needs a session that wrote and decoded back this format as HLG.
  if (transfer === 'arib-std-b67' && !(candidate.formats ?? []).includes(hdrMasterEvidence(format, transfer))) {
    return false;
  }
  // A PQ picture, asked for (HDR10) or kept from PQ sources, needs verified HDR10 output.
  if (color === 'hdr10' || transfer === 'smpte2084') {
    return (
      precision.hdr10 &&
      (!hdrMasterFormats(candidate.formats) ||
        (candidate.formats ?? []).includes(hdrMasterEvidence(format, 'smpte2084')))
    );
  }
  if (color === 'dolby-vision') {
    return precision.dolbyVision;
  }
  return true;
};

/**
 * The output request of a queued operation: its settings, plus the picture its sealed contract
 * promises (FL-107), so a claim is offered only to a session that can keep that promise.
 */
export const operationOutputRequest = (settings: Record<string, unknown>, snapshot: unknown): RenderOutputRequest => {
  const video = (snapshot as { contract?: { video?: { minBitDepth?: unknown; transfer?: unknown } } } | null)?.contract
    ?.video;
  const transfer = video?.transfer === 'smpte2084' || video?.transfer === 'arib-std-b67' ? video.transfer : null;
  return {
    ...(settings as { format: string; color: string; resolution: string }),
    ...(typeof video?.minBitDepth === 'number' && { minBitDepth: video.minBitDepth }),
    ...(transfer && { transfer }),
    // FL-674: a sealed SDR picture stays SDR at claim time, so a 10-bit format goes only to a session
    // that writes 10-bit SDR, never to one whose 10-bit output is only an HDR master.
    ...(video?.transfer === null && { transfer: null }),
  };
};

/**
 * Whether any qualified render session can produce this export (FL-42): enough verified GPU memory
 * for the resolution, a verified encoder for the format, and verified colour precision. Evaluated in
 * the order a person can act on, and the most specific refusal among the candidates is reported.
 * A session's evidence is what its conformance check reported at admission; nothing is inferred
 * from CUDA being present.
 */
export const evaluateRenderOutput = (
  candidates: readonly RenderOutputCandidate[],
  request: RenderOutputRequest,
): { supported: true } | { supported: false; refusal: RenderOutputRefusal } => {
  if (candidates.length === 0) {
    return { supported: false, refusal: RenderOutputRefusal.NoQualifiedWorker };
  }
  // FL-2117: a format no worker writes says so, rather than blaming memory no size could satisfy.
  const output = requiredOutput(request);
  const withCodec = candidates.filter(
    (candidate) =>
      !!output &&
      (!output.profiles || !!candidate.engineDigest) &&
      provesOutput({ codecs: candidate.codecs, formats: candidate.formats ?? [] }, output),
  );
  if (withCodec.length === 0) {
    return { supported: false, refusal: RenderOutputRefusal.CodecUnavailable };
  }
  const neededMemory = renderMemoryOf(request);
  const withMemory = withCodec.filter(
    (candidate) =>
      neededMemory !== undefined &&
      candidate.gpuMemoryBytes !== null &&
      Number.isSafeInteger(candidate.gpuMemoryBytes) &&
      candidate.gpuMemoryBytes >= neededMemory,
  );
  if (withMemory.length === 0) {
    return { supported: false, refusal: RenderOutputRefusal.InsufficientMemory };
  }
  const withColor = withMemory.filter((candidate) => colorSupported(request, candidate));
  if (withColor.length === 0) {
    return { supported: false, refusal: RenderOutputRefusal.IncompatibleColor };
  }
  return { supported: true };
};
