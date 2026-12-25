/**
 * The Studio project session (FL-89, `STU-202`).
 *
 * One object owns everything about persistence that the editor must never own: which project
 * is open, which revision the engine is editing, whether this tab holds the write lease, the
 * unsaved draft, and the conversation with the server about all of it. It is framework-free
 * so the rules are testable without a DOM, and the route wraps it in Svelte state.
 *
 * Rules:
 *
 * - **One writer.** The lease belongs to one editor instance (`clientId`), renewed every
 *   `renewMs`. A tab that finds the lease held elsewhere opens read-only and may take over only
 *   when the person asks. The one exception is a lease held by a window of this browser that is
 *   provably gone or that just gave it up (FL-2060, `lease-presence.ts`): that takes it from nobody.
 * - **Autosave stores a complete revision.** `stage(graph)` records the whole document and the
 *   commands that produced it; a pause of `autosaveDebounceMs` sends it as the next revision
 *   against `expectedRevision`. The request key is stable per document and per attempt: a retry
 *   after a lost response carries the same key and is answered with the same result, and a new
 *   `stage` gets a new key because it is a different document.
 * - **Drafts are never discarded by a failure.** A stale head, a lost lease, going offline and a
 *   transport failure all keep the draft in memory and change the status; only the person's
 *   explicit choice (reload, reacquire, take over, save as copy) resolves it.
 * - **Stale responses are ignored.** Every open and reload starts a new generation; a response
 *   from an earlier generation is dropped rather than applied over the current project.
 * - **Review is read-only.** A shared-space member gets the graph only when the server says
 *   every source resolved for them; `withheld` says so, and there is no draft and no lease.
 * - **The host's own graph is never overwritten by an older editor graph (FL-174).** A canonical
 *   command, undo or redo, Reload and a restore put a graph in place that the editor did not make,
 *   and each advances `project.graphVersion`. The editor reports the version its graph was loaded
 *   from with every draft; a draft from before the latest one is refused as `superseded` and leaves
 *   the host's draft (the command's effect) untouched. The editor then reloads to show the host's
 *   graph. Rebasing is not attempted: Freecut graphs have no merge, and a command's envelopes are
 *   not replayable for undo or a restore.
 */
import {
  acquireStudioProjectLease,
  addStudioProjectComment,
  createStudioProject,
  getStudioProject,
  getStudioProjectComments,
  getStudioProjectHistory,
  releaseStudioProjectLease,
  restoreStudioProjectRevision,
  saveStudioProjectRevision,
  StudioProjectShelf,
  updateStudioProject,
  updateStudioProjectComment,
  type StudioCommentCreateDto,
  type StudioCommentDto,
  type StudioCommentListResponseDto,
  type StudioCommentUpdateDto,
  type StudioProjectCreateDto,
  type StudioProjectDetailDto,
  type StudioProjectEnvelopeDto,
  type StudioProjectHistoryResponseDto,
  type StudioProjectLeaseDto,
  type StudioProjectLeaseRequestDto,
  type StudioProjectResourcesDto,
  type StudioProjectRestoreDto,
  type StudioProjectSaveDto,
  type StudioProjectSaveResponseDto,
} from '@frameleaf/sdk';
import type { StudioCommandEnvelope } from './commands';
import { holdBackHiddenClips, withHeldClips, type StudioHeldClip } from './hidden-clips';
import type { StudioProjectHandle, StudioEditorCommitResult } from './host-contract';
import type { StudioLeasePresence } from './lease-presence';

/* ------------------------------------------------------------------ */
/* Contract constants (mirrored from server/src/utils/studio-project.ts) */
/* ------------------------------------------------------------------ */

export const STUDIO_ENVELOPE_SCHEMA_VERSION = 1;
export const STUDIO_ENGINE = 'freecut';
/** Defaults until the server's lease response says otherwise; the response always wins. */
export const STUDIO_AUTOSAVE_DEBOUNCE_MS = 1500;
export const STUDIO_LEASE_RENEW_MS = 30_000;
/** First retry after a transport failure; doubles up to the cap. */
export const STUDIO_SAVE_RETRY_MS = 5000;
/** Canonical commands one save may carry; the server's `STUDIO_MAX_COMMANDS_PER_SAVE` (FL-92). */
export const STUDIO_MAX_COMMANDS_PER_SAVE = 500;
/**
 * Summary id for commands a save could not carry as envelopes (beyond the limit, or refused by the
 * server as a batch). Not a catalogue id, so the server keeps its count as reported.
 */
export const STUDIO_UNCHECKED_COMMANDS_SUMMARY = 'commands.unchecked';
export const STUDIO_SAVE_RETRY_MAX_MS = 60_000;
/** The id a project has before its first save creates it on the server. */
export const STUDIO_DRAFT_PROJECT_ID = 'draft';

/**
 * FL-677: a Freecut graph with nothing placed: no timeline item and no nested sequence holding one.
 * A missing graph counts as empty, and so does a Freecut project (it names its `schemaVersion`)
 * with no `timeline` yet: that is the draft a fresh `/studio` visit stages (FL-2233). Any other
 * shape is never called empty here.
 */
export const isEmptyStudioGraph = (graph: unknown): boolean => {
  if (graph === null || graph === undefined) {
    return true;
  }
  const project = graph as { timeline?: unknown; schemaVersion?: unknown };
  if (project.timeline === undefined && typeof project.schemaVersion === 'number') {
    return true;
  }
  const timeline = project.timeline as { items?: unknown; compositions?: unknown } | null | undefined;
  if (!timeline || typeof timeline !== 'object' || !Array.isArray(timeline.items) || timeline.items.length > 0) {
    return false;
  }
  const compositions = timeline.compositions;
  return (
    compositions === undefined ||
    (Array.isArray(compositions) &&
      compositions.every((composition) => {
        const items = (composition as { items?: unknown } | null)?.items;
        return !Array.isArray(items) || items.length === 0;
      }))
  );
};

/**
 * FL-677: whether an export of this graph would render nothing. What is exported is the main
 * timeline, so a nested sequence that holds items but is placed nowhere still renders nothing, and
 * so does a new project with no timeline yet (FL-2117). The server refuses the same graphs
 * (`isEmptyStudioExport`). Drafts keep `isEmptyStudioGraph`.
 */
export const isEmptyStudioExport = (graph: unknown): boolean => {
  const items = ((graph as { timeline?: unknown } | null)?.timeline as { items?: unknown } | null | undefined)?.items;
  return !Array.isArray(items) || items.length === 0;
};

/** FL-2117: the project's own canvas size, or null when the graph names none. */
export const studioProjectSize = (graph: unknown): { width: number; height: number } | null => {
  const { width, height } = (graph as { metadata?: { width?: unknown; height?: unknown } } | null)?.metadata ?? {};
  return typeof width === 'number' && typeof height === 'number' && width > 0 && height > 0 ? { width, height } : null;
};

/* ------------------------------------------------------------------ */
/* Conflicts                                                            */
/* ------------------------------------------------------------------ */

export type StudioConflictReason =
  | 'stale-revision'
  | 'lease-lost'
  | 'lease-held'
  | 'request-key-reused'
  | 'revision-missing'
  /** FL-91: the owner archived the project; it is read-only until brought back. */
  | 'project-archived'
  /** FL-91: the owner moved the project to the trash. */
  | 'project-trashed';

export interface StudioConflict {
  reason: StudioConflictReason;
  /** The head the server is on, when it said. */
  currentRevision: number | null;
  lease: StudioProjectLeaseDto | null;
}

const conflictReasons = new Set<string>([
  'stale-revision',
  'lease-lost',
  'lease-held',
  'request-key-reused',
  'revision-missing',
  'project-archived',
  'project-trashed',
]);

/** The project was put away (archived or trashed): nothing may be written until it is back. */
export const isShelvedConflict = (conflict: StudioConflict): boolean =>
  conflict.reason === 'project-archived' || conflict.reason === 'project-trashed';

/**
 * The status and body of a failed request, read structurally: the SDK's `HttpError` carries
 * both, and reading them by shape rather than by class keeps this independent of which runtime
 * instance threw.
 */
const httpFailure = (error: unknown): { status: number; data: unknown } | null => {
  if (!error || typeof error !== 'object') {
    return null;
  }
  const candidate = error as { status?: unknown; data?: unknown };
  return typeof candidate.status === 'number' ? { status: candidate.status, data: candidate.data } : null;
};

/** Read the server's `409` body, or null for anything that is not a Studio conflict. */
export const readStudioConflict = (error: unknown): StudioConflict | null => {
  const failure = httpFailure(error);
  if (!failure || failure.status !== 409) {
    return null;
  }
  const body = failure.data as { reason?: unknown; currentRevision?: unknown; lease?: unknown } | undefined;
  if (!body || typeof body.reason !== 'string' || !conflictReasons.has(body.reason)) {
    return null;
  }
  return {
    reason: body.reason as StudioConflictReason,
    currentRevision: typeof body.currentRevision === 'number' ? body.currentRevision : null,
    lease: body.lease && typeof body.lease === 'object' ? (body.lease as StudioProjectLeaseDto) : null,
  };
};

/** The server refused the request itself (`400`): sending it again unchanged cannot succeed. */
const isBadRequest = (error: unknown): boolean => httpFailure(error)?.status === 400;

/** There is no room for this document (`413`): sending it again unchanged cannot succeed. */
const isTooLarge = (error: unknown): boolean => httpFailure(error)?.status === 413;

const isNotFound = (error: unknown): boolean => {
  const status = httpFailure(error)?.status;
  return status === 404 || status === 403;
};

/* ------------------------------------------------------------------ */
/* State                                                                */
/* ------------------------------------------------------------------ */

export type StudioProjectStatus =
  /** Nothing opened yet. */
  | 'idle'
  | 'loading'
  /** Read-only: a reviewer, or an owner whose lease is held by another instance. */
  | 'review'
  | 'saved'
  /** A draft is staged and will be sent after the debounce. */
  | 'dirty'
  | 'saving'
  /** A draft is waiting for the connection to come back. */
  | 'offline'
  /** The head moved under the draft; the person chooses reload or save as copy. */
  | 'conflict'
  /** This instance no longer holds the lease; the draft is kept until the person decides. */
  | 'lease-lost'
  /** The project is not readable by this account any more. */
  | 'forbidden'
  | 'error';

export type StudioProjectAccess = 'owner' | 'reviewer';

export interface StudioProjectSessionState {
  status: StudioProjectStatus;
  project: StudioProjectHandle;
  access: StudioProjectAccess | null;
  /** Work in memory that the server has not accepted. */
  hasDraft: boolean;
  conflict: StudioConflict | null;
  /** Epoch milliseconds of the last accepted save in this session. */
  lastSavedAt: number | null;
  /** The server withheld the graph because a source is unavailable to this account. */
  withheld: boolean;
  resources: StudioProjectResourcesDto | null;
  /** The owner's project came from another editor, so it has import notes to ask for (FL-2118). */
  importedFromEditor: boolean;
  /** Developer-facing detail for `error`; never the primary message. */
  error: string | null;
}

/* ------------------------------------------------------------------ */
/* Transport                                                            */
/* ------------------------------------------------------------------ */

/** The slice of the SDK the session uses, so tests inject a fake instead of mocking a module. */
export interface StudioProjectApi {
  get(id: string, signal?: AbortSignal): Promise<StudioProjectDetailDto>;
  create(dto: StudioProjectCreateDto): Promise<StudioProjectDetailDto>;
  save(id: string, dto: StudioProjectSaveDto): Promise<StudioProjectSaveResponseDto>;
  restore(id: string, dto: StudioProjectRestoreDto): Promise<StudioProjectSaveResponseDto>;
  acquireLease(id: string, dto: StudioProjectLeaseRequestDto): Promise<StudioProjectLeaseDto>;
  /** `keepalive` lets the request outlive the page that sends it (a reload or tab close). */
  releaseLease(id: string, dto: StudioProjectLeaseRequestDto, options: { keepalive: boolean }): Promise<unknown>;
  history(id: string, page: { skip: number; take: number }): Promise<StudioProjectHistoryResponseDto>;
  comments(id: string, page: { skip: number; take: number }): Promise<StudioCommentListResponseDto>;
  addComment(id: string, dto: StudioCommentCreateDto): Promise<StudioCommentDto>;
  updateComment(id: string, commentId: string, dto: StudioCommentUpdateDto): Promise<StudioCommentDto>;
  /** Rename a saved project; answers with the stored name. */
  rename(id: string, name: string): Promise<{ name: string }>;
}

export const studioProjectSdkApi: StudioProjectApi = {
  get: (id, signal) => getStudioProject({ id }, { signal }),
  create: (studioProjectCreateDto) => createStudioProject({ studioProjectCreateDto }),
  save: (id, studioProjectSaveDto) => saveStudioProjectRevision({ id, studioProjectSaveDto }),
  restore: (id, studioProjectRestoreDto) => restoreStudioProjectRevision({ id, studioProjectRestoreDto }),
  acquireLease: (id, studioProjectLeaseRequestDto) => acquireStudioProjectLease({ id, studioProjectLeaseRequestDto }),
  releaseLease: (id, studioProjectLeaseRequestDto, options) =>
    releaseStudioProjectLease({ id, studioProjectLeaseRequestDto }, options),
  history: (id, { skip, take }) => getStudioProjectHistory({ id, skip, take }),
  comments: (id, { skip, take }) => getStudioProjectComments({ id, skip, take }),
  addComment: (id, studioCommentCreateDto) => addStudioProjectComment({ id, studioCommentCreateDto }),
  updateComment: (id, commentId, studioCommentUpdateDto) =>
    updateStudioProjectComment({ id, commentId, studioCommentUpdateDto }),
  rename: (id, name) => updateStudioProject({ id, studioProjectUpdateDto: { name } }),
};

/* ------------------------------------------------------------------ */
/* Session                                                              */
/* ------------------------------------------------------------------ */

export type CancelTimer = () => void;

export interface StudioProjectSessionOptions {
  api?: StudioProjectApi;
  /** This editor instance. One per mount, never persisted. */
  clientId: string;
  /** The project to open, or null for a new draft that is created on its first save. */
  projectId: string | null;
  /** The name a new draft is created with. */
  name: string;
  /** The pinned engine revision the graph was produced by. */
  engineRevision: string;
  onChange: (state: StudioProjectSessionState) => void;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => CancelTimer;
  isOnline?: () => boolean;
  newKey?: () => string;
  /** This browser's other Studio windows (FL-2060); the session closes it on dispose. */
  presence?: StudioLeasePresence;
}

/**
 * What `stage` did. `ignored`: this session may not hold a draft now (a reviewer, no lease, disposed).
 * `superseded`: an editor graph older than the host's own latest graph (FL-174); nothing changed.
 */
export type StudioStageOutcome = 'staged' | 'ignored' | 'superseded';
/**
 * What `stageEditor` did. `unchanged` (FL-2233): the editor handed back the document already stored,
 * so there is nothing to save; the editor's work is kept all the same.
 */
export type StudioEditorStageOutcome = StudioStageOutcome | 'unchanged';

export interface StudioProjectSession {
  readonly state: StudioProjectSessionState;
  /** Load the project (or start the draft) and, for the owner, take the lease. */
  open(): Promise<void>;
  /**
   * Stage the host's own graph: the result of canonical commands (FL-92), undo or redo, with the
   * command ids and the envelopes the engine applied. They travel with the save; the server checks
   * them and counts the revision summary from them. It advances `project.graphVersion`, so an editor
   * draft loaded before it is refused (FL-174). The save happens after the debounce, not now.
   */
  stage(graph: unknown, commands?: readonly string[], envelopes?: readonly StudioCommandEnvelope[]): StudioStageOutcome;
  /**
   * Stage the editor's own draft (FL-89 autosave): always the editor's, never the host's, so it can
   * never advance `project.graphVersion`. `baseRevision` and `graphVersion` are what the editor's
   * graph was loaded from; a graph from before the host's latest is refused as `superseded` (FL-174).
   */
  stageEditor(
    graph: unknown,
    commands: readonly string[],
    baseRevision: number,
    graphVersion: number,
  ): StudioEditorStageOutcome;
  /** One-shot leased relink save. A refusal never stages or retries the replacement graph. */
  commitEditorDraft(
    graph: unknown,
    baseRevision: number,
    graphVersion: number,
    isCurrent?: () => boolean,
  ): Promise<StudioEditorCommitResult>;
  /** Send the staged draft now, if there is one. */
  flush(): Promise<void>;
  /** Discard the draft and re-read the project. Resolves a `conflict` by accepting the head. */
  reload(): Promise<StudioProjectHandle>;
  /** Ask for the lease again after `lease-lost`; resubmits the draft when the head is unchanged. */
  reacquire(): Promise<boolean>;
  /** Take the lease away from another of this account's instances. Explicit by design. */
  takeOver(): Promise<boolean>;
  /** Save the draft (or the current graph) as a new project and switch to it. Returns its id. */
  saveAsCopy(name: string): Promise<string | null>;
  /**
   * Rename the project (`Studio.jsx` `renameProject`). A draft keeps the name for its first save;
   * a saved project is renamed on the server. Resolves false when the name was refused.
   */
  rename(name: string): Promise<boolean>;
  /** Append an earlier revision as the new head. Flushes any draft first. */
  restore(revision: number): Promise<boolean>;
  history(skip: number, take: number): Promise<StudioProjectHistoryResponseDto>;
  comments(skip: number, take: number): Promise<StudioCommentListResponseDto>;
  addComment(dto: StudioCommentCreateDto): Promise<StudioCommentDto>;
  updateComment(commentId: string, dto: StudioCommentUpdateDto): Promise<StudioCommentDto>;
  setOnline(online: boolean): void;
  /** Release the lease, cancel timers and ignore every response still in flight. */
  dispose(options?: { keepalive: boolean }): Promise<void>;
}

type Draft = {
  graph: unknown;
  counts: Record<string, number>;
  total: number;
  /** Canonical commands behind this draft (FL-92), sent with the save; at most the per-save limit. */
  envelopes: StudioCommandEnvelope[];
  /** Commands over the per-save envelope limit, reported as a count only. */
  unchecked: number;
  /** Assigned on the first attempt and kept for retries; a new `stage` clears it. */
  requestKey: string | null;
  /**
   * The revision this draft was built on. It is the save's `expectedRevision` and the only thing a
   * moved head is judged against: `state.project.revision` may already show someone else's save.
   */
  baseRevision: number;
  /** The graph is the editor's own (its last stage came from the editor with a base revision). */
  fromEditor: boolean;
};

/** How long after a window here announces a release its lease is asked for again (FL-2060). */
const STUDIO_LEASE_HANDOFF_RETRY_MS = 1000;

const defaultTimer = (callback: () => void, ms: number): CancelTimer => {
  const handle = setTimeout(callback, ms);
  return () => clearTimeout(handle);
};

const defaultKey = (): string =>
  typeof globalThis.crypto?.randomUUID === 'function'
    ? crypto.randomUUID()
    : `k-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

const emptyEnvelope = (engineRevision: string, graph: unknown): StudioProjectEnvelopeDto => ({
  schemaVersion: STUDIO_ENVELOPE_SCHEMA_VERSION,
  engine: STUDIO_ENGINE,
  engineRevision,
  graph: (graph ?? {}) as Record<string, unknown>,
});

const draftHandle = (name: string): StudioProjectHandle => ({
  id: STUDIO_DRAFT_PROJECT_ID,
  name,
  revision: 0,
  graphDigest: null,
  leaseEpoch: 0,
  leaseExpiresAt: null,
  graph: null,
  hasLease: true,
});

/** JSONB may reorder object keys; compare the complete JSON value, preserving array order. */
function jsonContent(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, entry: unknown) =>
    entry && typeof entry === 'object' && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([left], [right]) => left.localeCompare(right)))
      : entry,
  );
}

/**
 * FL-2233: the same project document. Freecut stamps the project's top-level `updatedAt` on every
 * write of its project file, including the ones opening a project makes, so that stamp alone is no edit.
 */
const sameStudioDocument = (left: unknown, right: unknown): boolean => {
  const content = (value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return jsonContent(value);
    }
    const { updatedAt: _, ...rest } = value as Record<string, unknown>;
    return jsonContent(rest);
  };
  return content(left) === content(right);
};

export const createStudioProjectSession = (options: StudioProjectSessionOptions): StudioProjectSession => {
  const api = options.api ?? studioProjectSdkApi;
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? defaultTimer;
  const isOnline = options.isOnline ?? (() => globalThis.navigator?.onLine);
  const newKey = options.newKey ?? defaultKey;
  const { clientId, engineRevision, presence } = options;

  let state: StudioProjectSessionState = {
    status: 'idle',
    project: draftHandle(options.name),
    access: null,
    hasDraft: false,
    conflict: null,
    lastSavedAt: null,
    withheld: false,
    resources: null,
    importedFromEditor: false,
    error: null,
  };

  let projectId: string | null = options.projectId;
  let draft: Draft | null = null;
  /**
   * FL-195 follow-up: the clips of media hidden from this session (`resources.hiddenSources`), taken
   * out of the graph the editor gets and put back into every graph this session saves, so the project
   * keeps them while the editor never shows them, not even as missing media. Replaced on every read.
   */
  let held: StudioHeldClip[] = [];
  const envelopeFor = (graph: unknown) => emptyEnvelope(engineRevision, withHeldClips(graph, held));
  /**
   * Revisions this session stored from the editor's own graph, as base → stored revision. The editor
   * keeps editing from what it staged, so its later graphs build on each of these; a draft that
   * arrives before the editor has heard of the save is taken forward along this chain instead of
   * meeting a false conflict. Cleared whenever the project is read again.
   */
  const editorSaves = new Map<number, number>();
  let debounce: CancelTimer | null = null;
  let renew: CancelTimer | null = null;
  let retry: CancelTimer | null = null;
  let handoff: CancelTimer | null = null;
  let retryMs = STUDIO_SAVE_RETRY_MS;
  let saving: Promise<void> | null = null;
  /** The draft a save is carrying right now; a `stage` meanwhile starts a fresh summary. */
  let inflightDraft: Draft | null = null;
  /** Recover the first project's identity before sending any newer document as a save. */
  let creating: { generation: number; draft: Draft; request: StudioProjectCreateDto } | null = null;
  /**
   * A save whose answer was lost. It may be stored already, so it is sent again with its own key before
   * a newer draft: otherwise that draft would be refused as stale against this window's own save.
   */
  let unanswered: { generation: number; draft: Draft } | null = null;
  let autosaveMs = STUDIO_AUTOSAVE_DEBOUNCE_MS;
  let renewMs = STUDIO_LEASE_RENEW_MS;
  /** Bumped by open, reload, saveAsCopy and dispose; responses from an older value are dropped. */
  let generation = 0;
  let committing = false;
  /**
   * `project.graphVersion`: bumped whenever the host puts a graph in place that the editor did not
   * make (a host-side stage, Reload, a restore). Never reset, so it only moves forward (FL-174).
   */
  let graphVersion = 0;
  let disposed = false;
  let inflight: AbortController | null = null;

  /** The project this window answers for in `presence`, if any. */
  let presenceId: string | null = null;
  /** Set while a project switch has applied the new lease but not yet the new identity. */
  let switching = false;
  const syncPresence = () => {
    const next = state.project.hasLease && state.project.id !== STUDIO_DRAFT_PROJECT_ID ? state.project.id : null;
    if (presenceId && presenceId !== next) {
      presence?.drop(presenceId, false);
    }
    if (next) {
      presence?.hold(next, state.project.leaseExpiresAt);
    }
    presenceId = next;
  };

  const emit = (patch: Partial<StudioProjectSessionState>) => {
    const previous = state.project;
    state = { ...state, ...patch, hasDraft: draft !== null };
    if (
      (patch.project && patch.project.graph !== previous.graph && !Object.hasOwn(patch.project, 'graphDigest')) ||
      (patch.status &&
        ['dirty', 'saving', 'conflict', 'lease-lost', 'forbidden', 'error', 'offline'].includes(patch.status)) ||
      (patch.project && !patch.project.hasLease)
    ) {
      state = { ...state, project: { ...state.project, graphDigest: null } };
    }
    if (previous.hasLease && !state.project.hasLease) {
      state = { ...state, project: { ...state.project, leaseEpoch: previous.leaseEpoch + 1, leaseExpiresAt: null } };
    }
    if (state.project.graphVersion !== graphVersion) {
      state = { ...state, project: { ...state.project, graphVersion } };
    }
    if (!switching) {
      syncPresence();
    }
    options.onChange(state);
  };

  const cancel = (timer: CancelTimer | null) => {
    timer?.();
  };

  const stopTimers = () => {
    cancel(debounce);
    cancel(renew);
    cancel(retry);
    cancel(handoff);
    debounce = null;
    renew = null;
    retry = null;
    handoff = null;
  };

  const restStatus = (): StudioProjectStatus => {
    if (state.access === 'reviewer' || !state.project.hasLease) {
      return 'review';
    }
    return draft ? 'dirty' : 'saved';
  };

  const applyLease = (lease: StudioProjectLeaseDto, acquired = false) => {
    autosaveMs = lease.autosaveDebounceMs || autosaveMs;
    renewMs = lease.renewMs || renewMs;
    emit({
      project: {
        ...state.project,
        hasLease: lease.heldByYou,
        leaseEpoch: state.project.leaseEpoch + (acquired || lease.heldByYou !== state.project.hasLease ? 1 : 0),
        leaseExpiresAt: lease.heldByYou ? lease.expiresAt : null,
      },
    });
  };

  const scheduleRenewal = (gen: number) => {
    cancel(renew);
    renew = setTimer(() => {
      renew = null;
      void renewLease(gen);
    }, renewMs);
  };

  const renewLease = async (gen: number) => {
    if (gen !== generation || !projectId || !state.project.hasLease) {
      return;
    }
    try {
      const lease = await api.acquireLease(projectId, { clientId });
      if (gen !== generation) {
        return;
      }
      applyLease(lease);
      if (!lease.heldByYou) {
        loseLease({ reason: 'lease-lost', currentRevision: state.project.revision, lease });
        return;
      }
      scheduleRenewal(gen);
    } catch (error) {
      if (gen !== generation) {
        return;
      }
      const conflict = readStudioConflict(error);
      if (conflict) {
        if (isShelvedConflict(conflict)) {
          shelve(conflict);
        } else {
          loseLease(conflict);
        }
        return;
      }
      // A transport failure proves nothing about the lease; the next save will say.
      scheduleRenewal(gen);
    }
  };

  /**
   * The owner archived or trashed the project while it was open (FL-91). It turns read-only; an
   * unsaved draft is kept in this tab, and the navigation guard still asks before it is lost.
   */
  const shelve = (conflict: StudioConflict) => {
    cancel(renew);
    renew = null;
    cancel(debounce);
    debounce = null;
    cancel(retry);
    retry = null;
    emit({ status: 'review', project: { ...state.project, hasLease: false }, conflict });
  };

  const loseLease = (conflict: StudioConflict) => {
    cancel(renew);
    renew = null;
    cancel(debounce);
    debounce = null;
    if (state.status === 'conflict') {
      // An unresolved stale revision outranks the lease: only Reload or Save as copy settle it, so a
      // take over or reacquire can never send the draft over the newer head.
      emit({ project: { ...state.project, hasLease: false } });
      return;
    }
    emit({
      status: 'lease-lost',
      project: { ...state.project, hasLease: false },
      conflict,
    });
  };

  /** `replaced`: the host puts this graph in place over the editor's (Reload, restore). */
  const applyDetail = (detail: StudioProjectDetailDto, gen: number, leaseHeld: boolean, replaced = false) => {
    if (gen !== generation) {
      return;
    }
    editorSaves.clear();
    if (replaced) {
      graphVersion += 1;
    }
    projectId = detail.id;
    const visible = holdBackHiddenClips(detail.envelope?.graph ?? null, detail.resources?.hiddenSources);
    held = visible.held;
    emit({
      project: {
        id: detail.id,
        name: detail.name,
        revision: detail.revision,
        graphDigest:
          detail.access === 'owner' && !detail.withheld && detail.envelope && visible.held.length === 0
            ? (detail.digest ?? null)
            : null,
        leaseEpoch: state.project.leaseEpoch,
        leaseExpiresAt: leaseHeld ? state.project.leaseExpiresAt : null,
        graph: visible.graph ?? null,
        hasLease: leaseHeld,
      },
      access: detail.access,
      withheld: detail.withheld,
      resources: detail.resources,
      importedFromEditor: !!detail.importedFromEditor,
      error: null,
    });
  };

  const fail = (error: unknown, gen: number) => {
    if (gen !== generation) {
      return;
    }
    if (isNotFound(error)) {
      draft = null;
      stopTimers();
      emit({ status: 'forbidden', project: { ...state.project, hasLease: false }, conflict: null, error: null });
      return;
    }
    emit({ status: 'error', error: error instanceof Error ? error.message : String(error) });
  };

  /**
   * Read the project and, for the owner, take the lease. Never touches the draft. `replaced`: the
   * head replaces what the editor shows (Reload), so a draft the editor made before it is superseded.
   */
  const load = async (gen: number, { keepDraft, replaced = false }: { keepDraft: boolean; replaced?: boolean }) => {
    if (!projectId) {
      emit({ status: 'saved', project: draftHandle(options.name), access: 'owner', conflict: null, error: null });
      return;
    }

    // FL-1612: until a saved project has been read, the placeholder the editor is shown holds no
    // lease. Otherwise the editor takes it for a brand-new project and sends the empty timeline as
    // its first draft, which is refused while loading and later reported as a lost edit.
    emit({
      status: 'loading',
      error: null,
      ...(state.project.id === STUDIO_DRAFT_PROJECT_ID && { project: { ...state.project, hasLease: false } }),
    });
    inflight?.abort();
    inflight = typeof AbortController === 'function' ? new AbortController() : null;

    let detail: StudioProjectDetailDto;
    try {
      detail = await api.get(projectId, inflight?.signal);
    } catch (error) {
      fail(error, gen);
      return;
    }
    if (gen !== generation) {
      return;
    }

    // An archived or trashed project opens read-only, for its owner too: it takes no lease (FL-91).
    const shelved = detail.shelf === StudioProjectShelf.Archived || detail.shelf === StudioProjectShelf.Trashed;
    if (detail.access !== 'owner' || shelved) {
      applyDetail(detail, gen, false, replaced);
      emit({ status: 'review', conflict: null });
      return;
    }

    try {
      let lease: StudioProjectLeaseDto;
      try {
        lease = await api.acquireLease(detail.id, { clientId });
      } catch (error) {
        // FL-2060: a live lease left by a window of this browser that is gone is taken over rather
        // than leaving this window in review until it lapses.
        const held = readStudioConflict(error);
        if (
          held?.reason !== 'lease-held' ||
          !(await presence?.holderGone(detail.id, held.lease?.expiresAt ?? null)) ||
          gen !== generation
        ) {
          throw error;
        }
        // Only that lease: one renewed or taken by another instance during the check is kept.
        lease = await api.acquireLease(detail.id, {
          clientId,
          takeover: true,
          expectedExpiresAt: held.lease?.expiresAt ?? undefined,
        });
        // The gone window may have saved after this window first read the project.
        detail = await api.get(detail.id);
      }
      if (gen !== generation) {
        return;
      }
      applyLease(lease, true);
      applyDetail(detail, gen, lease.heldByYou, replaced);
      scheduleRenewal(gen);
      emit({ status: keepDraft && draft ? 'dirty' : 'saved', conflict: null });
      if (keepDraft && draft) {
        scheduleFlush();
      }
    } catch (error) {
      if (gen !== generation) {
        return;
      }
      const conflict = readStudioConflict(error);
      if (conflict) {
        // Another instance is editing, or the project was put away in the meantime. Open for
        // review; for a live project the person may take over explicitly.
        applyDetail(detail, gen, false, replaced);
        emit({ status: isShelvedConflict(conflict) ? 'review' : 'lease-lost', conflict });
        return;
      }
      fail(error, gen);
    }
  };

  const scheduleFlush = () => {
    cancel(debounce);
    debounce = setTimer(() => {
      debounce = null;
      void flush();
    }, autosaveMs);
  };

  const scheduleRetry = () => {
    cancel(retry);
    retry = setTimer(() => {
      retry = null;
      void flush();
    }, retryMs);
    retryMs = Math.min(retryMs * 2, STUDIO_SAVE_RETRY_MAX_MS);
  };

  /**
   * The summary a save reports. With envelopes, the server counts catalogue commands from them, so
   * commands over the per-save limit are added under one non-catalogue id; without envelopes (after
   * a quarantine) the counts are reported as they are, unchecked.
   */
  const summaryOf = (current: Draft) => {
    if (current.unchecked === 0 || current.envelopes.length === 0) {
      return { counts: current.counts, total: current.total };
    }
    return {
      counts: { ...current.counts, [STUDIO_UNCHECKED_COMMANDS_SUMMARY]: current.unchecked },
      total: current.total + current.unchecked,
    };
  };

  /** One save attempt for the current draft. Serialized: a second call waits for the first. */
  const flush = async (): Promise<void> => {
    while (saving) {
      const current = inflightDraft;
      await saving;
      if (draft === current) {
        return;
      }
    }
    if (!draft || disposed || committing) {
      return;
    }
    if (
      ['conflict', 'lease-lost', 'forbidden', 'review'].includes(state.status) ||
      (state.conflict && isShelvedConflict(state.conflict))
    ) {
      // These are the person's to resolve; autosave must not keep knocking.
      return;
    }
    if (!isOnline()) {
      emit({ status: 'offline' });
      return;
    }

    const gen = generation;
    if (creating && creating.generation !== gen) {
      creating = null;
    }
    if (unanswered && unanswered.generation !== gen) {
      unanswered = null;
    }
    const current = !projectId && creating ? creating.draft : (unanswered?.draft ?? draft);
    unanswered = null;
    // FL-677: opening Studio without a project creates one only once something is placed, so an
    // untouched visit leaves no empty "Untitled project" behind.
    if (!projectId && !creating && isEmptyStudioGraph(current.graph)) {
      draft = null;
      emit({ status: 'saved' });
      return;
    }
    current.requestKey ??= newKey();
    const replayed = !!projectId && current !== draft;
    inflightDraft = current;
    const sourceLeaseEpoch = state.project.leaseEpoch;
    emit({ status: 'saving', error: null });

    saving = (async () => {
      try {
        let result: { revision: number; digest: string | null; lease: StudioProjectLeaseDto | null };
        let createdDetail: StudioProjectDetailDto | null = null;
        if (projectId) {
          const saved = await api.save(projectId, {
            clientId,
            requestKey: current.requestKey as string,
            expectedRevision: current.baseRevision,
            envelope: envelopeFor(current.graph),
            summary: summaryOf(current),
            ...(current.envelopes.length > 0 && {
              commands: current.envelopes.map((envelope) => ({
                id: envelope.id,
                payload: envelope.payload as unknown as Record<string, unknown>,
                revision: envelope.revision,
                idempotencyKey: envelope.idempotencyKey,
                issuedAt: envelope.issuedAt,
              })),
            }),
          });
          if (gen !== generation) {
            return;
          }
          // FL-101: a new revision comes back with how its sources resolved, so a placed video the
          // server cannot decode is reported now rather than when a preview or export fails.
          if (saved.resources) {
            emit({ resources: saved.resources });
          }
          result = { revision: saved.revision, digest: saved.digest ?? null, lease: saved.lease };
        } else {
          creating ??= {
            generation: gen,
            draft: current,
            request: structuredClone({
              name: state.project.name,
              clientId,
              envelope: envelopeFor(current.graph),
              requestKey: current.requestKey ?? undefined,
            }),
          };
          const initialRevision = creating.request.envelope ? 1 : 0;
          const created = await api.create(creating.request);
          if (gen !== generation) {
            return;
          }
          projectId = created.id;
          creating = null;
          emit({
            project: { ...state.project, id: created.id, name: created.name, hasLease: created.lease.heldByYou },
            access: 'owner',
            resources: created.resources,
            importedFromEditor: !!created.importedFromEditor,
          });
          createdDetail = created;
          // Replay returns the current head, but this request only acknowledged the initial document.
          result = {
            revision: initialRevision,
            digest: created.revision === initialRevision ? (created.digest ?? null) : null,
            lease: created.lease,
          };
        }

        const sourceCurrent =
          state.project.leaseEpoch === sourceLeaseEpoch &&
          isOnline() &&
          !['lease-lost', 'conflict', 'forbidden', 'review'].includes(state.status);
        // A save acknowledges its revision, but cannot restore a lease revoked while it was pending.
        if (result.lease && state.project.leaseEpoch === sourceLeaseEpoch) {
          applyLease(result.lease, !!createdDetail);
        }
        retryMs = STUDIO_SAVE_RETRY_MS;
        if (current.fromEditor) {
          editorSaves.set(current.baseRevision, result.revision);
        }
        // A newer stage while this one was in flight keeps its own draft and gets its own save.
        if (draft === current) {
          draft = null;
        } else if (draft && draft.baseRevision === current.baseRevision) {
          // The newer draft was built on top of this one, so it now follows the revision just stored.
          draft.baseRevision = result.revision;
        }
        // A save committed before shelving can answer later. Its revision is real, but it must
        // not clear the newer read-only decision or restart writes.
        const shelved = !!state.conflict && isShelvedConflict(state.conflict);
        emit({
          // The graph shown stays the newest edit; a newer draft is not rolled back to this save.
          project: {
            ...state.project,
            revision: result.revision,
            graphDigest: sourceCurrent && !draft && !shelved && held.length === 0 ? result.digest : null,
            graph: (draft ?? current).graph,
          },
          lastSavedAt: now(),
          conflict: shelved ? state.conflict : null,
          error: null,
          status: shelved ? 'review' : draft ? 'dirty' : 'saved',
        });
        if (createdDetail && createdDetail.revision !== result.revision && !shelved) {
          if (draft) {
            emit({
              status: 'conflict',
              conflict: {
                reason: 'stale-revision',
                currentRevision: createdDetail.revision,
                lease: createdDetail.lease,
              },
            });
            if (state.project.hasLease) {
              scheduleRenewal(gen);
            }
            return;
          }
          // No unsaved descendants remain: replace the editor's graph with the actual head.
          applyDetail(createdDetail, gen, createdDetail.lease.heldByYou, true);
        }
        if (result.lease && !result.lease.heldByYou && !shelved) {
          loseLease({ reason: 'lease-lost', currentRevision: result.revision, lease: result.lease });
          return;
        }
        if (state.project.hasLease) {
          scheduleRenewal(gen);
        }
        if (draft && !shelved) {
          scheduleFlush();
        }
      } catch (error) {
        if (gen !== generation) {
          return;
        }
        const conflict = readStudioConflict(error);
        if (conflict) {
          if (conflict.reason === 'stale-revision' || conflict.reason === 'revision-missing') {
            emit({ status: 'conflict', conflict });
          } else if (conflict.reason === 'request-key-reused') {
            // Same key, different document: a client bug. Take a fresh key rather than loop.
            current.requestKey = null;
            creating = null;
            emit({ status: 'error', conflict, error: 'The save request key was reused for a different document' });
          } else if (isShelvedConflict(conflict)) {
            shelve(conflict);
          } else {
            loseLease(conflict);
          }
          return;
        }
        if (isNotFound(error)) {
          creating = null;
          fail(error, gen);
          return;
        }
        if (isBadRequest(error)) {
          creating = null;
          // Final: the same request would be refused again. When the draft carried canonical
          // commands, they are the likely cause (FL-92): quarantine them as a count and save the
          // document on its own, once, with a fresh key. Otherwise the document itself was refused;
          // it stays in memory for Save as copy, and the next edit sends a new document.
          const message = error instanceof Error ? error.message : String(error);
          current.requestKey = null;
          if (projectId && draft && draft !== current) {
            // A newer document has not been judged yet; it gets its own attempt.
            emit({ status: 'dirty', error: message });
            scheduleFlush();
            return;
          }
          if (current.envelopes.length > 0 && draft === current) {
            current.unchecked = 0;
            current.envelopes = [];
            emit({ status: 'dirty', error: message });
            scheduleFlush();
            return;
          }
          emit({ status: 'error', error: message });
          return;
        }
        if (isTooLarge(error)) {
          // Final for this document: it stays in memory for Save as copy. The next edit, or the person
          // saving again once there is room, makes a fresh attempt. A creation that was refused made
          // no project, so the next one starts over with the newest document.
          if (creating) {
            creating = null;
            current.requestKey = null;
          }
          cancel(retry);
          retry = null;
          if (draft && draft !== current) {
            // A newer document has not been judged yet; it gets its own attempt.
            emit({ status: isOnline() ? 'dirty' : 'offline' });
            scheduleFlush();
            return;
          }
          emit({ status: 'error', error: error instanceof Error ? error.message : String(error) });
          return;
        }
        if (projectId) {
          unanswered = { generation: gen, draft: current };
        }
        if (!isOnline()) {
          emit({ status: 'offline' });
          return;
        }
        // Lost response or server trouble: the same key is retried, so a save that did land is
        // answered with its result rather than applied twice.
        emit({ status: 'dirty', error: error instanceof Error ? error.message : String(error) });
        scheduleRetry();
      } finally {
        saving = null;
        inflightDraft = null;
      }
    })();

    await saving;
    if (draft && draft !== current && replayed && !unanswered && state.status === 'dirty') {
      // The lost save is settled; the newer draft that waited for it goes now.
      await flush();
    }
  };

  const requireProject = (): string => {
    if (!projectId) {
      throw new Error('The project has not been saved yet');
    }
    return projectId;
  };

  const acquire = async (takeover: boolean): Promise<boolean> => {
    const id = requireProject();
    const gen = generation;
    try {
      const lease = await api.acquireLease(id, { clientId, takeover });
      if (gen !== generation) {
        return false;
      }
      applyLease(lease, true);
      if (!lease.heldByYou) {
        return false;
      }
      // The lease is back. The draft is only safe to send if the head did not move underneath it.
      const detail = await api.get(id);
      if (gen !== generation) {
        return false;
      }
      // One revision ahead may be this window's own save whose answer was lost; sending it again tells.
      const ownSave = unanswered?.generation === gen && detail.revision === unanswered.draft.baseRevision + 1;
      const headMoved = draft !== null && detail.revision !== draft.baseRevision && !ownSave;
      if (headMoved) {
        // The draft stays what the person sees and edits (as after a refused save); Reload shows the head.
        emit({
          project: { ...state.project, hasLease: true },
          status: 'conflict',
          conflict: { reason: 'stale-revision', currentRevision: detail.revision, lease },
        });
        scheduleRenewal(gen);
        return true;
      }
      if (draft) {
        emit({ project: { ...state.project, hasLease: true } });
      } else {
        // A head that moved while this tab was not writing replaces what the editor shows; an editor
        // draft made before it is superseded, never staged over it (FL-174).
        applyDetail(detail, gen, true, detail.revision !== state.project.revision);
      }
      emit({ status: draft ? 'dirty' : 'saved', conflict: null });
      scheduleRenewal(gen);
      if (draft) {
        scheduleFlush();
      }
      return true;
    } catch (error) {
      if (gen !== generation) {
        return false;
      }
      const conflict = readStudioConflict(error);
      if (conflict) {
        loseLease(conflict);
        return false;
      }
      if (isNotFound(error)) {
        fail(error, gen);
      } else {
        // Nothing was decided: the project still waits for Reacquire or Take over.
        emit({
          project: { ...state.project, hasLease: false },
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return false;
    }
  };

  const followEditorSaves = (base: number | undefined): number => {
    if (base === undefined) {
      return Infinity;
    }
    let revision = base;
    while (editorSaves.has(revision)) {
      revision = editorSaves.get(revision) as number;
    }
    return revision;
  };

  /** `stage` and `stageEditor`: `origin` says whose graph it is; the editor's is never the host's. */
  const stageGraph = (
    graph: unknown,
    commands: readonly string[],
    envelopes: readonly StudioCommandEnvelope[],
    baseRevision: number | undefined,
    editorGraphVersion: number | undefined,
    origin: 'host' | 'editor',
  ): StudioStageOutcome => {
    if (committing) {
      return 'ignored';
    }
    // Edits made after the lease was lost are kept with the draft until the person reacquires,
    // takes over or saves a copy; they are never dropped (FL-89).
    // A final editor snapshot may arrive after archive/trash revoked the lease. Keep it locally
    // for the owner, without scheduling a write or reopening the editor for new commands.
    const shelvedEditor = origin === 'editor' && !!state.conflict && isShelvedConflict(state.conflict);
    const keepsDraft =
      (state.status === 'lease-lost' || state.status === 'conflict' || shelvedEditor) && state.access === 'owner';
    if (disposed || state.access === 'reviewer' || (!state.project.hasLease && !keepsDraft)) {
      return 'ignored';
    }
    // An editor graph loaded before the host's own latest graph lacks the host's change; staging it
    // would replace that change (a command still in the draft, or one already saved). Refused, the
    // draft stays as it is and the editor reloads to the host's graph (FL-174).
    if (editorGraphVersion !== undefined && editorGraphVersion < graphVersion) {
      return 'superseded';
    }
    if (origin === 'host') {
      graphVersion += 1;
    }
    // Commands already travelling in a save belong to that revision's summary, not the next.
    const base = draft && draft !== inflightDraft && draft !== unanswered?.draft ? draft : null;
    const counts: Record<string, number> = base ? { ...base.counts } : {};
    for (const id of commands) {
      counts[id] = (counts[id] ?? 0) + 1;
    }
    // A save carries at most the per-save limit of envelopes (FL-92); the oldest beyond it travel
    // as a count, and a draft that reaches the limit is sent now rather than after the pause.
    const merged = [...(base?.envelopes ?? []), ...envelopes];
    const overflow = Math.max(0, merged.length - STUDIO_MAX_COMMANDS_PER_SAVE);
    draft = {
      graph,
      counts,
      total: (base?.total ?? 0) + commands.length,
      envelopes: merged.slice(overflow),
      unchecked: (base?.unchecked ?? 0) + overflow,
      // A different document is a different request; the key is assigned when it is sent.
      requestKey: null,
      // Later edits share the first unsaved edit's base, even while that one is in flight. A graph
      // loaded from an older revision keeps that older base, so it can never claim a newer head; the
      // editor's own saves it has not heard of yet carry it forward.
      baseRevision: Math.min(draft?.baseRevision ?? state.project.revision, followEditorSaves(baseRevision)),
      fromEditor: origin === 'editor',
    };
    if (keepsDraft) {
      emit({ project: { ...state.project, graph } });
      return 'staged';
    }
    if (state.status === 'conflict') {
      // The person has not decided yet; more edits join the draft and wait with it.
      emit({ project: { ...state.project, graph } });
      return 'staged';
    }
    // A document the server refused ('error') gets a fresh attempt with the next edit.
    emit({ project: { ...state.project, graph }, status: isOnline() ? 'dirty' : 'offline' });
    if (isOnline()) {
      if (draft.envelopes.length >= STUDIO_MAX_COMMANDS_PER_SAVE) {
        void flush();
      } else {
        scheduleFlush();
      }
    }
    return 'staged';
  };

  // Another window here gave this project's lease up: a window waiting for it asks for it (FL-2060).
  // Never a take over, so of several waiting windows exactly one gets it. The release request may
  // land just after the message, so a refused ask is made once more shortly after.
  presence?.listen((id) => {
    if (id !== projectId || state.status !== 'lease-lost') {
      return;
    }
    void acquire(false).then((taken) => {
      if (!taken && !disposed && state.status === 'lease-lost') {
        cancel(handoff);
        handoff = setTimer(() => {
          handoff = null;
          if (!disposed && state.status === 'lease-lost') {
            void acquire(false);
          }
        }, STUDIO_LEASE_HANDOFF_RETRY_MS);
      }
    });
  });

  const session: StudioProjectSession = {
    get state() {
      return state;
    },

    async open() {
      generation += 1;
      await load(generation, { keepDraft: false });
    },

    stage(graph, commands = [], envelopes = []) {
      return stageGraph(graph, commands, envelopes, undefined, undefined, 'host');
    },

    stageEditor(graph, commands, baseRevision, editorGraphVersion) {
      // FL-2233: opening a project makes the editor hand back the stored document. With nothing
      // waiting to be saved, that is no edit: no revision, and the project's "Edited" time stays.
      if (
        projectId &&
        !draft &&
        !committing &&
        editorGraphVersion === graphVersion &&
        state.project.graph &&
        sameStudioDocument(graph, state.project.graph)
      ) {
        return 'unchanged';
      }
      return stageGraph(graph, commands, [], baseRevision, editorGraphVersion, 'editor');
    },

    async commitEditorDraft(graph, baseRevision, editorGraphVersion, isCurrent = () => true) {
      const refuse = (reason: string): StudioEditorCommitResult => ({ status: 'rejected', reason });
      if (
        disposed ||
        committing ||
        saving ||
        unanswered ||
        !projectId ||
        !isOnline() ||
        !isCurrent() ||
        state.access !== 'owner' ||
        !state.project.hasLease ||
        state.conflict ||
        !['saved', 'dirty'].includes(state.status)
      ) {
        return refuse('The project cannot be saved here now');
      }
      if (editorGraphVersion !== graphVersion || followEditorSaves(baseRevision) !== state.project.revision) {
        return refuse('The project changed before the replacement could be saved');
      }
      const gen = generation;
      const id = projectId;
      const previousDraft = draft;
      const expectedRevision = draft?.baseRevision ?? state.project.revision;
      const envelope = envelopeFor(graph);
      const leaseEpoch = state.project.leaseEpoch;
      const live = () =>
        !disposed &&
        gen === generation &&
        projectId === id &&
        graphVersion === editorGraphVersion &&
        isCurrent() &&
        isOnline() &&
        state.project.hasLease &&
        state.project.leaseEpoch === leaseEpoch &&
        // The renewal timer may extend the lease meanwhile.
        !!state.project.leaseExpiresAt &&
        Date.parse(state.project.leaseExpiresAt) > now();
      committing = true;
      emit({ project: { ...state.project, graphDigest: null } });
      cancel(debounce);
      debounce = null;
      cancel(retry);
      retry = null;
      let accepted: { revision: number; digest: string | null; lease: StudioProjectLeaseDto | null } | null = null;
      let uncertainty = false;
      let failure = 'The replacement could not be saved';
      let saveConflict: StudioConflict | null = null;
      try {
        try {
          accepted = await api.save(id, {
            clientId,
            requestKey: newKey(),
            expectedRevision,
            envelope,
            summary: {
              counts: { ...previousDraft?.counts, 'media.relink': 1 },
              total: (previousDraft?.total ?? 0) + 1,
            },
          });
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error);
          saveConflict = readStudioConflict(error);
          if (!live()) {
            return refuse('The editor origin changed during the save');
          }
          // A lost response is reconciled by reading this origin once, never by republishing B.
          try {
            const head = await api.get(id);
            if (!live()) {
              return refuse('The editor origin changed during reconciliation');
            }
            if (
              head.id === id &&
              head.ownerId &&
              head.access === 'owner' &&
              head.envelope &&
              head.envelope.engine === envelope.engine &&
              head.envelope.engineRevision === envelope.engineRevision &&
              jsonContent(head.envelope.graph) === jsonContent(envelope.graph) &&
              head.revision >= expectedRevision
            ) {
              accepted = { revision: head.revision, digest: head.digest ?? null, lease: head.lease };
            } else {
              uncertainty = head.id !== id || head.access !== 'owner' || head.revision !== expectedRevision;
            }
          } catch {
            uncertainty = true;
          }
        }
        if (!live()) {
          return refuse('The editor origin changed during the save');
        }
        if (!accepted) {
          if (saveConflict) {
            uncertainty = true;
            if (isShelvedConflict(saveConflict)) {
              shelve(saveConflict);
            } else if (saveConflict.reason === 'stale-revision' || saveConflict.reason === 'revision-missing') {
              emit({ status: 'conflict', conflict: saveConflict, error: failure });
            } else {
              loseLease(saveConflict);
            }
          } else if (uncertainty) {
            emit({
              status: 'conflict',
              error: 'The save outcome is uncertain. Reload the stored revision before editing.',
              conflict: { reason: 'stale-revision', currentRevision: null, lease: null },
            });
          } else {
            emit({ status: previousDraft ? 'dirty' : 'saved', error: failure });
          }
          return refuse(failure);
        }
        if (accepted.lease) {
          applyLease(accepted.lease);
        }
        draft = null;
        editorSaves.set(baseRevision, accepted.revision);
        emit({
          project: {
            ...state.project,
            graph,
            revision: accepted.revision,
            graphDigest: held.length === 0 ? (accepted.digest ?? null) : null,
          },
          lastSavedAt: now(),
          status: state.project.hasLease ? 'saved' : 'review',
          error: null,
        });
        return { status: 'saved', revision: accepted.revision, graphDigest: state.project.graphDigest };
      } finally {
        committing = false;
        if (live() && draft === previousDraft && previousDraft && !uncertainty) {
          scheduleFlush();
        }
      }
    },

    async flush() {
      cancel(debounce);
      debounce = null;
      await flush();
    },

    async reload() {
      draft = null;
      stopTimers();
      generation += 1;
      await load(generation, { keepDraft: false, replaced: true });
      return state.project;
    },

    async reacquire() {
      return acquire(false);
    },

    async takeOver() {
      return acquire(true);
    },

    async rename(name) {
      const next = name.trim();
      if (!next) {
        return false;
      }
      // A creation retry must retain the original name; rename once its identity is known.
      if (creating?.generation === generation) {
        return false;
      }
      if (!projectId) {
        emit({ project: { ...state.project, name: next } });
        return true;
      }
      const gen = generation;
      try {
        const renamed = await api.rename(projectId, next);
        if (gen === generation) {
          emit({ project: { ...state.project, name: renamed.name } });
        }
        return true;
      } catch {
        return false;
      }
    },

    async saveAsCopy(name) {
      const graph = draft?.graph ?? state.project.graph;
      if (committing || graph === null || graph === undefined) {
        return null;
      }
      // Until the copy is decided nothing is staged or sent: the editor keeps a newer edit and sends
      // it to whichever project is open afterwards.
      committing = true;
      const previous = generation;
      const previousStatus = state.status;
      generation += 1;
      const gen = generation;
      stopTimers();
      emit({ status: 'saving', project: { ...state.project, graphDigest: null } });
      try {
        const created = await api.create({
          name,
          clientId,
          envelope: envelopeFor(graph),
          requestKey: newKey(),
        });
        if (gen !== generation) {
          return created.id;
        }
        // The editor keeps editing what the copy now holds, from a revision of the earlier project it may
        // still be on; its next graph builds on the copy.
        const base = draft?.baseRevision ?? state.project.revision;
        const bases = [base, ...editorSaves.keys()].filter(
          (revision) => revision < created.revision && followEditorSaves(revision) === followEditorSaves(base),
        );
        draft = null;
        // The copy's lease is applied before its identity; presence waits for both, so the copy's
        // lease is never recorded under the earlier project (FL-2060).
        switching = true;
        try {
          applyLease(created.lease, true);
          applyDetail(created, gen, created.lease.heldByYou);
        } finally {
          switching = false;
        }
        syncPresence();
        for (const revision of bases) {
          editorSaves.set(revision, created.revision);
        }
        emit({ status: 'saved', conflict: null, lastSavedAt: now() });
        scheduleRenewal(gen);
        return created.id;
      } catch (error) {
        if (gen === generation) {
          generation = previous;
          // The draft waits for the same decision as before, and the lease is kept alive for it.
          const undecided = ['conflict', 'lease-lost', 'review'].includes(previousStatus);
          emit({
            status: undecided ? previousStatus : isOnline() ? 'error' : 'offline',
            error: error instanceof Error ? error.message : String(error),
          });
          if (state.project.hasLease) {
            scheduleRenewal(previous);
          }
        }
        return null;
      } finally {
        committing = false;
      }
    },

    async restore(revision) {
      const id = requireProject();
      if (!state.project.hasLease) {
        return false;
      }
      await session.flush();
      if (committing || draft || state.status === 'conflict' || state.status === 'lease-lost') {
        return false;
      }
      // Until the restore is decided nothing is staged: an edit of the graph it replaces would go over it.
      committing = true;
      const gen = generation;
      const leaseEpoch = state.project.leaseEpoch;
      const current = () =>
        gen === generation &&
        state.project.hasLease &&
        state.project.leaseEpoch === leaseEpoch &&
        isOnline() &&
        state.status === 'saving';
      emit({ status: 'saving', project: { ...state.project, graphDigest: null } });
      try {
        const result = await api.restore(id, {
          clientId,
          requestKey: newKey(),
          expectedRevision: state.project.revision,
          revision,
        });
        if (gen !== generation) {
          return false;
        }
        if (!current()) {
          return false;
        }
        applyLease(result.lease);
        if (!result.lease.heldByYou) {
          loseLease({ reason: 'lease-lost', currentRevision: result.revision, lease: result.lease });
          return false;
        }
        const detail = await api.get(id);
        if (!current()) {
          return false;
        }
        applyDetail(detail, gen, state.project.hasLease, true);
        emit({ status: 'saved', conflict: null, lastSavedAt: now() });
        scheduleRenewal(gen);
        return true;
      } catch (error) {
        if (gen !== generation) {
          return false;
        }
        const conflict = readStudioConflict(error);
        if (conflict) {
          if (conflict.reason === 'lease-lost' || conflict.reason === 'lease-held') {
            loseLease(conflict);
          } else if (isShelvedConflict(conflict)) {
            shelve(conflict);
          } else {
            emit({ status: 'conflict', conflict });
          }
          return false;
        }
        fail(error, gen);
        return false;
      } finally {
        committing = false;
      }
    },

    history(skip, take) {
      if (!projectId) {
        return Promise.resolve({ items: [], total: 0 });
      }
      return api.history(projectId, { skip, take });
    },

    comments(skip, take) {
      if (!projectId) {
        return Promise.resolve({ items: [], total: 0 });
      }
      return api.comments(projectId, { skip, take });
    },

    addComment(dto) {
      return api.addComment(requireProject(), dto);
    },

    updateComment(commentId, dto) {
      return api.updateComment(requireProject(), commentId, dto);
    },

    setOnline(online) {
      if (disposed || (state.conflict && isShelvedConflict(state.conflict))) {
        return;
      }
      if (!online) {
        cancel(debounce);
        debounce = null;
        cancel(retry);
        retry = null;
        if (draft) {
          emit({ status: 'offline' });
        }
        return;
      }
      if (state.status === 'offline') {
        emit({ status: draft ? 'dirty' : restStatus() });
        if (draft) {
          scheduleFlush();
        }
      }
    },

    async dispose(options) {
      if (disposed) {
        return;
      }
      disposed = true;
      generation += 1;
      stopTimers();
      inflight?.abort();
      const heldId = state.project.hasLease && projectId ? projectId : null;
      if (heldId) {
        // A window here waiting in review takes over at once, whether or not the release lands.
        presence?.drop(heldId, true);
      }
      presence?.close();
      emit({
        project: {
          ...state.project,
          hasLease: false,
          graphDigest: null,
          leaseEpoch: state.project.leaseEpoch + 1,
          leaseExpiresAt: null,
        },
      });
      draft = null;
      if (heldId) {
        try {
          await api.releaseLease(heldId, { clientId }, { keepalive: options?.keepalive ?? false });
        } catch {
          // The lease lapses on its own; nothing else to do on the way out.
        }
      }
    },
  };

  return session;
};
