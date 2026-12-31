/**
 * Studio project envelope, digest, lease and rational-time rules (FL-89, `STU-202`).
 *
 * Pure functions only: no database, no Nest, no request. The service and the repository both
 * depend on these, and the specs exercise them directly, so the rules that decide whether a save
 * is accepted are readable in one place.
 *
 * Three things live here and they are deliberately separate:
 *
 * - **The envelope.** `{ schemaVersion, engine, engineRevision, graph }` is Freecut's document
 *   wrapped in four fields the fork owns. The `graph` is opaque: this module measures it, digests
 *   it and never reads inside it. A graph field the server has never heard of survives a save and
 *   a reload byte for byte, which is the whole point of storing it rather than modelling it.
 * - **The digest.** A stable, key-sorted SHA-256 over the whole envelope. It is what makes an
 *   idempotent retry answerable: the same request key carrying the same digest is the same save,
 *   and the same key carrying a different digest is a client bug that must be reported, not
 *   silently applied over somebody's work.
 * - **The lease.** One 90-second writer lease. The numbers and the expiry arithmetic are here so
 *   that the repository's `WHERE` clauses and the client's renewal timer cannot drift apart.
 */

import { createHash } from 'node:crypto';
import { STUDIO_MAX_GRAPH_BYTES, measureStudioGraph } from 'src/utils/studio-resources.js';

/* ------------------------------------------------------------------ */
/* The envelope                                                         */
/* ------------------------------------------------------------------ */

/** The only engine this fork stores a graph for. Recorded so a future engine is a new value. */
export const STUDIO_ENGINE = 'freecut';

/** The envelope shape version. Bumping it is a migration, never a silent reinterpretation. */
export const STUDIO_ENVELOPE_SCHEMA_VERSION = 1;

/**
 * FL-1558: the two requests that carry a whole document (create with an initial document, and save
 * a revision) may be as large as the graph limit plus the envelope and the save's other fields. The
 * server's general JSON body limit (10 MB) is below the graph limit, so these routes have their own.
 */
export const STUDIO_DOCUMENT_BODY_MAX_BYTES = STUDIO_MAX_GRAPH_BYTES + 1024 * 1024;
export const STUDIO_DOCUMENT_ROUTES = /^\/api\/studio\/projects(?:\/[^/?]+\/revisions)?\/?(?:\?.*)?$/i;

/**
 * The project document exactly as it is stored.
 *
 * `graph` is `unknown` on purpose. Typing it would invite code that reads it, and the moment
 * something reads it the round trip stops being lossless.
 */
export type StudioProjectEnvelope = {
  schemaVersion: number;
  engine: string;
  /** The pinned engine revision the editor that produced this graph was built from. */
  engineRevision: string;
  graph: unknown;
};

export type StudioEnvelopeProblem =
  | 'not-an-object'
  | 'schema-version'
  | 'engine'
  | 'engine-revision'
  | 'graph-missing'
  | 'graph-too-large'
  | 'not-serializable';

export type StudioEnvelopeCheck =
  | { ok: true; envelope: StudioProjectEnvelope; graphBytes: number }
  | { ok: false; problem: StudioEnvelopeProblem; detail: string };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Validate the four fields the fork owns and measure the graph. Nothing inside the graph is
 * inspected beyond its serialized size — FL-90's resource resolver is what walks it, and it runs
 * against a stored revision rather than against an unvalidated request body.
 */
export const checkStudioEnvelope = (candidate: unknown): StudioEnvelopeCheck => {
  if (!isPlainObject(candidate)) {
    return { ok: false, problem: 'not-an-object', detail: 'The envelope must be a JSON object' };
  }

  if (candidate.schemaVersion !== STUDIO_ENVELOPE_SCHEMA_VERSION) {
    return {
      ok: false,
      problem: 'schema-version',
      detail: `Unsupported envelope schemaVersion: ${String(candidate.schemaVersion)}`,
    };
  }

  if (candidate.engine !== STUDIO_ENGINE) {
    return { ok: false, problem: 'engine', detail: `Unsupported engine: ${String(candidate.engine)}` };
  }

  const engineRevision = candidate.engineRevision;
  if (typeof engineRevision !== 'string' || engineRevision.length === 0 || engineRevision.length > 200) {
    return { ok: false, problem: 'engine-revision', detail: 'engineRevision must be a non-empty string' };
  }

  if (!('graph' in candidate) || candidate.graph === undefined) {
    return { ok: false, problem: 'graph-missing', detail: 'The envelope must carry a graph' };
  }

  let graphBytes: number;
  try {
    graphBytes = measureStudioGraph(candidate.graph);
  } catch {
    // A graph with a cycle or a BigInt in it cannot be stored, and pretending otherwise would
    // lose work at the next reload rather than at the save the person can still react to.
    return { ok: false, problem: 'not-serializable', detail: 'The graph is not JSON-serializable' };
  }

  if (graphBytes > STUDIO_MAX_GRAPH_BYTES) {
    return {
      ok: false,
      problem: 'graph-too-large',
      detail: `Graph is ${graphBytes} bytes; the limit is ${STUDIO_MAX_GRAPH_BYTES}`,
    };
  }

  return {
    ok: true,
    // Rebuilt from the four known fields plus the untouched graph: an extra top-level key a
    // client invented is dropped here rather than stored, while everything inside the graph is
    // preserved exactly.
    envelope: {
      schemaVersion: STUDIO_ENVELOPE_SCHEMA_VERSION,
      engine: STUDIO_ENGINE,
      engineRevision,
      graph: candidate.graph,
    },
    graphBytes,
  };
};

/* ------------------------------------------------------------------ */
/* The digest                                                           */
/* ------------------------------------------------------------------ */

/**
 * Serialize with object keys sorted, recursively.
 *
 * Two clients that built the same graph in a different order must produce the same digest, or an
 * idempotent retry from a reconnected tab would look like a different save. Arrays keep their
 * order, because an array's order is data.
 */
export const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }

  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`);

  return `{${entries.join(',')}}`;
};

/**
 * FL-677: whether an export of this graph would render nothing. What is exported is the main
 * timeline, so a nested sequence that holds items but is placed nowhere still renders nothing.
 * FL-2117: a new project nobody has touched is stored with no timeline at all, which is empty too.
 */
export const isEmptyStudioExport = (graph: unknown): boolean => {
  const items = ((graph as { timeline?: unknown } | null)?.timeline as { items?: unknown } | null | undefined)?.items;
  return !Array.isArray(items) || items.length === 0;
};

export interface StudioSequenceSummary {
  id: string;
  name: string;
  isMain: boolean;
  fps?: number;
  width?: number;
  height?: number;
}

/** FL-1622: list the main timeline and every top-level sequence tab in a Studio project graph. */
export const listStudioSequences = (graph: unknown, fallbackMainName = 'Main'): StudioSequenceSummary[] => {
  const root = graph as {
    metadata?: { fps?: number; width?: number; height?: number };
    timeline?: {
      mainSequenceName?: string;
      topLevelSequenceIds?: unknown;
      compositions?: unknown;
    };
  } | null;
  const mainName =
    typeof root?.timeline?.mainSequenceName === 'string' && root.timeline.mainSequenceName.trim().length > 0
      ? root.timeline.mainSequenceName.trim()
      : fallbackMainName;
  const list: StudioSequenceSummary[] = [
    {
      id: 'main',
      name: mainName,
      isMain: true,
      ...(typeof root?.metadata?.fps === 'number' && { fps: root.metadata.fps }),
      ...(typeof root?.metadata?.width === 'number' && { width: root.metadata.width }),
      ...(typeof root?.metadata?.height === 'number' && { height: root.metadata.height }),
    },
  ];
  const tabIds = Array.isArray(root?.timeline?.topLevelSequenceIds)
    ? root.timeline.topLevelSequenceIds.filter((entry): entry is string => typeof entry === 'string')
    : [];
  const compositions = Array.isArray(root?.timeline?.compositions) ? root.timeline.compositions : [];
  for (const id of tabIds) {
    const comp = compositions.find(
      (entry): entry is Record<string, unknown> =>
        Boolean(entry) &&
        typeof entry === 'object' &&
        (entry as Record<string, unknown>).id === id &&
        (entry as Record<string, unknown>).editorKind !== 'composite-2d',
    );
    if (!comp) continue;
    list.push({
      id,
      name: typeof comp.name === 'string' && comp.name.trim().length > 0 ? comp.name.trim() : id,
      isMain: false,
      ...(typeof comp.fps === 'number' && { fps: comp.fps }),
      ...(typeof comp.width === 'number' && { width: comp.width }),
      ...(typeof comp.height === 'number' && { height: comp.height }),
    });
  }
  return list;
};

export type StudioSequenceExtraction =
  | { ok: true; graph: unknown; sequenceId: string; sequenceName: string | null }
  | { ok: false; code: 'studio_export_sequence_not_found'; message: string };

/**
 * FL-1622: produce a single-sequence graph for exporting `sequenceId` (`main` or a top-level
 * sequence composition). When `sequenceId` is a secondary sequence, it is promoted to the root
 * timeline of a cloned graph while preserving nested compositions so every export check and
 * render worker operates on that sequence.
 */
export const extractStudioSequenceGraph = (graph: unknown, sequenceId?: string): StudioSequenceExtraction => {
  const root = graph as Record<string, unknown> | null;
  const timeline = (root?.timeline ?? null) as Record<string, unknown> | null;
  if (!sequenceId || sequenceId === 'main') {
    const mainName =
      typeof timeline?.mainSequenceName === 'string' && timeline.mainSequenceName.trim().length > 0
        ? timeline.mainSequenceName.trim()
        : null;
    return { ok: true, graph, sequenceId: 'main', sequenceName: mainName };
  }
  const tabIds = Array.isArray(timeline?.topLevelSequenceIds)
    ? timeline.topLevelSequenceIds.filter((entry): entry is string => typeof entry === 'string')
    : [];
  const compositions = Array.isArray(timeline?.compositions) ? timeline.compositions : [];
  const target = compositions.find(
    (entry): entry is Record<string, unknown> =>
      Boolean(entry) &&
      typeof entry === 'object' &&
      (entry as Record<string, unknown>).id === sequenceId &&
      (entry as Record<string, unknown>).editorKind !== 'composite-2d' &&
      (tabIds.length === 0 || tabIds.includes(sequenceId)),
  );
  if (!target) {
    return {
      ok: false,
      code: 'studio_export_sequence_not_found',
      message: `Sequence "${sequenceId}" was not found in this project`,
    };
  }
  const cloned = structuredClone(root) as Record<string, unknown>;
  const nextMeta = { ...((cloned.metadata ?? {}) as Record<string, unknown>) };
  if (typeof target.width === 'number') nextMeta.width = target.width;
  if (typeof target.height === 'number') nextMeta.height = target.height;
  if (typeof target.fps === 'number') {
    nextMeta.fps = target.fps;
    if (Number.isSafeInteger(target.fps)) {
      nextMeta.frameRate = { num: target.fps, den: 1 };
    } else {
      for (const num of [24_000, 30_000, 48_000, 60_000, 120_000]) {
        if (Math.abs(target.fps - num / 1001) < 1e-6) {
          nextMeta.frameRate = { num, den: 1001 };
          break;
        }
      }
    }
  }
  const targetTracks = Array.isArray(target.tracks)
    ? target.tracks.map((track) => ({ ...(structuredClone(track) as Record<string, unknown>), items: [] }))
    : [];
  const nextTimeline: Record<string, unknown> = {
    ...((cloned.timeline ?? {}) as Record<string, unknown>),
    tracks: targetTracks,
    items: structuredClone(Array.isArray(target.items) ? target.items : []),
  };
  if (Array.isArray(target.transitions) && target.transitions.length > 0) {
    nextTimeline.transitions = structuredClone(target.transitions);
  } else {
    delete nextTimeline.transitions;
  }
  if (Array.isArray(target.keyframes) && target.keyframes.length > 0) {
    nextTimeline.keyframes = structuredClone(target.keyframes);
  } else {
    delete nextTimeline.keyframes;
  }
  if (Array.isArray(target.markers) && target.markers.length > 0) {
    nextTimeline.markers = structuredClone(target.markers);
  } else {
    delete nextTimeline.markers;
  }
  if (target.inPoint !== undefined) nextTimeline.inPoint = target.inPoint;
  else delete nextTimeline.inPoint;
  if (target.outPoint !== undefined) nextTimeline.outPoint = target.outPoint;
  else delete nextTimeline.outPoint;
  delete nextTimeline.topLevelSequenceIds;
  delete nextTimeline.activeSequenceId;
  const remainingComps = compositions.filter(
    (entry) => Boolean(entry) && typeof entry === 'object' && (entry as Record<string, unknown>).id !== sequenceId,
  );
  if (remainingComps.length > 0) nextTimeline.compositions = structuredClone(remainingComps);
  else delete nextTimeline.compositions;
  cloned.metadata = nextMeta;
  cloned.timeline = nextTimeline;
  const seqName = typeof target.name === 'string' && target.name.trim().length > 0 ? target.name.trim() : sequenceId;
  return { ok: true, graph: cloned, sequenceId, sequenceName: seqName };
};

export const studioEnvelopeDigest = (envelope: StudioProjectEnvelope): string =>
  createHash('sha256').update(canonicalJson(envelope)).digest('hex');

/* ------------------------------------------------------------------ */
/* The lease                                                            */
/* ------------------------------------------------------------------ */

/**
 * One writer, ninety seconds.
 *
 * Short enough that a browser that crashed does not hold a project hostage for long, and long
 * enough that a renewal every thirty seconds tolerates two lost round trips before the lease
 * lapses. The client renews at `STUDIO_LEASE_RENEW_MS`; both numbers are here so they stay a
 * factor of three apart.
 */
export const STUDIO_LEASE_MS = 90_000;
export const STUDIO_LEASE_RENEW_MS = 30_000;

/** Autosave debounce. A pause in typing, not a timer that fights the person's edits. */
export const STUDIO_AUTOSAVE_DEBOUNCE_MS = 1500;

export type StudioLeaseView = {
  holderId: string | null;
  holderSessionId: string | null;
  expiresAt: Date | null;
};

/** A lease is held only while it has an unexpired expiry and a holder. */
export const isStudioLeaseHeld = (lease: StudioLeaseView, now: Date = new Date()): boolean =>
  !!lease.holderId && !!lease.expiresAt && lease.expiresAt.getTime() > now.getTime();

/**
 * Whether this session may write without taking anything away from anybody.
 *
 * A lapsed lease is free for the taking; a live lease held by another session is not, and needs
 * an explicit takeover the person asked for.
 */
export const canAcquireStudioLease = (lease: StudioLeaseView, sessionId: string, now: Date = new Date()): boolean =>
  !isStudioLeaseHeld(lease, now) || lease.holderSessionId === sessionId;

/* ------------------------------------------------------------------ */
/* Rational time on a review comment                                    */
/* ------------------------------------------------------------------ */

/**
 * A comment's instant on the sequence timeline, in seconds, exactly (FL-93).
 *
 * A comment that says "hold the lake shot until 21.5" has to point at the same frame the editor
 * and the encoder agree on. Stored as a fraction so an NTSC boundary is the boundary, not a float
 * that rounds three different ways on the way to three different consumers.
 */
export type StudioRationalTime = { num: number; den: number };

const MAX_SAFE_TICKS = Number.MAX_SAFE_INTEGER;

const gcd = (a: number, b: number): number => {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    [x, y] = [y, x % y];
  }
  return x || 1;
};

/**
 * Reduce to lowest terms with a positive denominator, or return null when the value cannot be an
 * exact instant. Negative times are refused: there is no timeline before zero.
 */
export const normalizeStudioTime = (value: unknown): StudioRationalTime | null => {
  if (!isPlainObject(value)) {
    return null;
  }

  const { num, den } = value as { num: unknown; den: unknown };
  if (
    typeof num !== 'number' ||
    typeof den !== 'number' ||
    !Number.isSafeInteger(num) ||
    !Number.isSafeInteger(den) ||
    den === 0 ||
    Math.abs(num) > MAX_SAFE_TICKS ||
    Math.abs(den) > MAX_SAFE_TICKS
  ) {
    return null;
  }

  const sign = den < 0 ? -1 : 1;
  const signedNum = num * sign;
  if (signedNum < 0) {
    return null;
  }

  const divisor = gcd(signedNum, den * sign);
  return { num: signedNum / divisor, den: (den * sign) / divisor };
};

export const formatStudioTime = (time: StudioRationalTime): string => `${time.num}/${time.den}`;

/* ------------------------------------------------------------------ */
/* Command batch summaries                                              */
/* ------------------------------------------------------------------ */

/**
 * What a revision says it contains.
 *
 * The server does not replay commands — the engine produced the graph and the graph is the truth.
 * The summary is history: it is what the history list shows instead of "revision 41", and what a
 * person reads when deciding which revision to restore. It is client-supplied and therefore
 * bounded and sanitized rather than trusted.
 */
export type StudioCommandSummary = {
  /** Command id to how many times it appeared in the batch. */
  counts: Record<string, number>;
  /** The batch size the client reported, used only for display. */
  total: number;
};

const MAX_SUMMARY_ROWS = 50;
const MAX_COMMAND_ID_LENGTH = 64;

export const normalizeCommandSummary = (value: unknown): StudioCommandSummary => {
  if (!isPlainObject(value)) {
    return { counts: {}, total: 0 };
  }

  const raw = isPlainObject(value.counts) ? value.counts : {};
  const counts = Object.create(null) as Record<string, number>;
  let total = 0;

  for (const [id, count] of Object.entries(raw).slice(0, MAX_SUMMARY_ROWS)) {
    if (typeof id !== 'string' || id.length === 0 || id.length > MAX_COMMAND_ID_LENGTH) {
      continue;
    }
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0 || count > 100_000) {
      continue;
    }
    counts[id] = count;
    total += count;
  }

  return { counts, total };
};

/* ------------------------------------------------------------------ */
/* History diff                                                         */
/* ------------------------------------------------------------------ */

/**
 * What changed between two opaque graphs, as paths and counts and nothing else.
 *
 * The graph may carry private text — clip names, captions, review notes — so the diff never
 * reports a value, only where one differs. Paths are JSON-pointer-like (`tracks/2/clips/0/grade`),
 * aggregated at {@link STUDIO_DIFF_MAX_DEPTH} so a thousand keyframe edits read as one changed
 * path rather than a thousand, and capped at {@link STUDIO_DIFF_MAX_PATHS} with `truncated` set.
 */
export type StudioGraphDiff = {
  added: number;
  removed: number;
  changed: number;
  paths: string[];
  truncated: boolean;
};

export const STUDIO_DIFF_MAX_DEPTH = 4;
export const STUDIO_DIFF_MAX_PATHS = 200;

const isLeaf = (value: unknown): boolean => value === null || typeof value !== 'object';

export const diffStudioGraphs = (before: unknown, after: unknown): StudioGraphDiff => {
  const paths = new Set<string>();
  let added = 0;
  let removed = 0;
  let changed = 0;
  let truncated = false;

  const record = (path: string) => {
    if (paths.size < STUDIO_DIFF_MAX_PATHS) {
      paths.add(path);
    } else if (!paths.has(path)) {
      truncated = true;
    }
  };

  const walk = (a: unknown, b: unknown, path: string, depth: number) => {
    if (a === b) {
      return;
    }
    if (isLeaf(a) || isLeaf(b) || Array.isArray(a) !== Array.isArray(b)) {
      changed += 1;
      record(path || '/');
      return;
    }
    if (depth >= STUDIO_DIFF_MAX_DEPTH) {
      // Deep enough: report the subtree once rather than every leaf inside it.
      if (canonicalJson(a) !== canonicalJson(b)) {
        changed += 1;
        record(path || '/');
      }
      return;
    }

    const left = a as Record<string, unknown>;
    const right = b as Record<string, unknown>;
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    for (const key of keys) {
      const next = `${path}/${key}`;
      const inLeft = Object.hasOwn(left, key) && left[key] !== undefined;
      const inRight = Object.hasOwn(right, key) && right[key] !== undefined;
      if (inLeft && !inRight) {
        removed += 1;
        record(next);
      } else if (!inLeft && inRight) {
        added += 1;
        record(next);
      } else {
        walk(left[key], right[key], next, depth + 1);
      }
    }
  };

  walk(before, after, '', 0);

  return { added, removed, changed, paths: [...paths].sort(), truncated };
};

/** Combine the summaries of a run of saves into one, for a diff spanning several revisions. */
export const mergeCommandSummaries = (summaries: readonly unknown[]): StudioCommandSummary => {
  const counts = Object.create(null) as Record<string, number>;
  let total = 0;
  for (const raw of summaries) {
    const summary = normalizeCommandSummary(raw);
    for (const [id, count] of Object.entries(summary.counts)) {
      counts[id] = (counts[id] ?? 0) + count;
    }
    total += summary.total;
  }
  return { counts, total };
};

/* ------------------------------------------------------------------ */
/* Lifecycle (FL-91)                                                    */
/* ------------------------------------------------------------------ */

/**
 * How long a trashed project stays restorable. The explicit retention policy `STU-204` asks for:
 * the sweep deletes a trashed project, with its history and comments, once this has passed, and
 * never earlier. Library media the project referenced is never touched at any point.
 */
export const STUDIO_TRASH_RETENTION_DAYS = 30;

/** How often the sweep looks for trashed projects, expired uploads and expired bundle files. */
export const STUDIO_LIFECYCLE_SWEEP_MS = 15 * 60_000;

/** The moment a project trashed at `now` may be deleted for good. */
export const studioPurgeAfter = (now: Date = new Date(), days = STUDIO_TRASH_RETENTION_DAYS): Date =>
  new Date(now.getTime() + days * 24 * 60 * 60 * 1000);

/**
 * Where a project sits in its owner's library. Trash wins over archive: a project archived and
 * then trashed is in the trash, and restoring it brings it back to the archive it came from.
 */
export type StudioProjectShelf = 'active' | 'archived' | 'trashed';

export const studioProjectShelf = (project: {
  deletedAt: Date | string | null;
  archivedAt: Date | string | null;
}): StudioProjectShelf => (project.deletedAt ? 'trashed' : project.archivedAt ? 'archived' : 'active');

/** Whole days left before a trashed project is purged, never negative; null when not trashed. */
export const studioDaysUntilPurge = (purgeAfter: Date | string | null, now: Date = new Date()): number | null => {
  if (!purgeAfter) {
    return null;
  }
  const at = purgeAfter instanceof Date ? purgeAfter.getTime() : Date.parse(purgeAfter);
  return Math.max(0, Math.ceil((at - now.getTime()) / (24 * 60 * 60 * 1000)));
};
