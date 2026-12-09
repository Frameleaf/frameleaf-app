import {
  createBulkMediaOperation,
  getDuplicateDecisions,
  getDuplicateReview,
  getDuplicateReviewSummary,
  getMediaOperation,
  MediaOperationBulkAction,
  type DuplicateDecisionBatchDto,
  type DuplicateDecisionHistoryDto,
  type MediaOperationDetailDto,
  type MediaOperationDto,
  type MediaOperationDuplicateGroupDto,
} from '@frameleaf/sdk';
import { SvelteMap } from 'svelte/reactivity';
import {
  decisionAssetIds,
  decisionParts,
  groupProgressFrom,
  isFinishedOperation,
  noReviewFigures,
  remainingFigures,
  undoableBatches,
  undoGroupsFor,
  type GroupProgress,
  type ReviewFigures,
  type ReviewGroup,
} from '$lib/frameleaf/duplicate-review';

/**
 * The live state of the duplicate review page (FL-61): the groups, the decisions it can undo, and
 * the jobs working on them.
 *
 * Every decision is a durable bulk job on the server. The page never changes a photo itself: it
 * submits the job, puts a loader on each group the job holds, follows the job, and when the job has
 * finished reads the review again, so what it shows is always the server's answer. A reload loses
 * nothing: running jobs and undoable decisions both come back from `getDuplicateDecisions`.
 */

export type DuplicateReviewGateway = {
  /** One page of the review, after the group `after`. */
  getPage: (after?: string) => Promise<ReviewGroup[]>;
  /** The figures over every group; null when they cannot be read, and the review is then read whole. */
  getFigures: () => Promise<ReviewFigures | null>;
  getHistory: () => Promise<DuplicateDecisionHistoryDto>;
  submit: (
    action: MediaOperationBulkAction,
    groups: MediaOperationDuplicateGroupDto[],
    requestId?: string,
  ) => Promise<MediaOperationDto>;
  getOperation: (id: string) => Promise<MediaOperationDetailDto>;
};

/** FL-1907: groups read at a time; the queue asks for the next page as its end scrolls into view. */
export const DUPLICATE_REVIEW_PAGE = 200;

export type DuplicateReviewStart = { groups: ReviewGroup[]; figures: ReviewFigures | null };

const readFigures = () => getDuplicateReviewSummary().catch(() => null);

export const duplicateReviewGateway: DuplicateReviewGateway = {
  getPage: (after) => getDuplicateReview({ take: DUPLICATE_REVIEW_PAGE, after }),
  getFigures: readFigures,
  getHistory: () => getDuplicateDecisions(),
  submit: (action, groups, requestId) =>
    createBulkMediaOperation({
      mediaOperationBulkCreateDto: {
        action,
        assetIds: decisionAssetIds(groups),
        payload: { duplicateGroups: groups },
        ...(requestId && { requestId }),
        submittedTotal: groups.length,
      },
    }),
  getOperation: (id) => getMediaOperation({ id }),
};

/** FL-1907: the review's first page, and the figures over every group, read together. */
export const readDuplicateReview = async (
  gateway: DuplicateReviewGateway = duplicateReviewGateway,
): Promise<DuplicateReviewStart> => {
  const [groups, figures] = await Promise.all([gateway.getPage(), gateway.getFigures()]);
  return { groups, figures };
};

/** How often a running decision job is asked where it is. Matches the library's tile loaders. */
export const DUPLICATE_REVIEW_POLL_MS = 2500;

export type TrackedJob = {
  action: MediaOperationBulkAction;
  groups: Pick<MediaOperationDuplicateGroupDto, 'duplicateId' | 'memberIds'>[];
};

/**
 * A v4 idempotency key. `randomUUID` needs a secure context, which a server reached over plain HTTP on
 * a home network is not; `getRandomValues` works everywhere. Without either the job is sent without a
 * key, as the library's bulk actions do.
 */
export const newRequestId = (): string | undefined => {
  const api = crypto;
  if (typeof api?.randomUUID === 'function') {
    return api.randomUUID();
  }
  if (typeof api?.getRandomValues !== 'function') {
    return undefined;
  }
  const bytes = api.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

export class DuplicateReviewSession {
  // FL-1795: only ever replaced whole, so thousands of groups and their photos are not tracked field by field
  groups = $state.raw<ReviewGroup[]>([]);
  history = $state<DuplicateDecisionHistoryDto>({ recent: [], active: [] });
  /** Per group, by duplicate id. Reactive: a queue row re-renders when its entry changes. */
  readonly progress = new SvelteMap<string, GroupProgress>();
  /**
   * Groups decided in this visit, as they were when they left the review. The server no longer lists
   * them, so this is what keeps the "reviewed" count and the "All results" filter honest after a
   * refresh. A group that comes back (an undo) leaves it again.
   */
  readonly reviewed = new SvelteMap<string, ReviewGroup>();
  /** FL-1907: whether the review's last page has been read. */
  complete = $state(true);
  /** FL-1907: what the pages still to come add to the lane counts and best-copy totals; nothing once complete. */
  remaining = $state.raw<ReviewFigures>(noReviewFigures());
  /** True while an undo job this page submitted is running. */
  undoing = $state(false);
  loading = $state(false);

  #jobs = new Map<string, TrackedJob>();
  /** FL-1907: the server's figures as last read, and every group read since, as it was read. */
  #figures: ReviewFigures | null = null;
  #read = new Map<string, ReviewGroup>();
  /** The last group of the last page read: where the next page starts. */
  #cursor: string | undefined;
  #pages = 0;
  #more: Promise<void> | null = null;
  /** Bumped by every fresh read, so a page asked for before it is dropped. */
  #generation = 0;
  /** A finished decision left a group whose outcome the job does not say: only reading the review again settles it. */
  #unaccounted = false;

  /** Whether a tracked job is running `action`. */
  #hasJob(action: MediaOperationBulkAction) {
    for (const job of this.#jobs.values()) {
      if (job.action === action) {
        return true;
      }
    }
    return false;
  }
  #timer: ReturnType<typeof setTimeout> | null = null;
  #polling: Promise<void> | null = null;
  #gateway: DuplicateReviewGateway;
  #pollMs: number;
  #onSettled?: (outcome: { action: MediaOperationBulkAction; failed: number }) => void;
  /** Set once the page is gone: an answer still in flight must not start following again. */
  #destroyed = false;

  constructor(
    initial: DuplicateReviewStart & { history: DuplicateDecisionHistoryDto },
    {
      gateway = duplicateReviewGateway,
      pollMs = DUPLICATE_REVIEW_POLL_MS,
      onSettled,
    }: {
      gateway?: DuplicateReviewGateway;
      pollMs?: number;
      onSettled?: (outcome: { action: MediaOperationBulkAction; failed: number }) => void;
    } = {},
  ) {
    this.history = initial.history;
    this.#gateway = gateway;
    this.#pollMs = pollMs;
    this.#onSettled = onSettled;
    this.#start(initial, 1);
    this.#resumeActive();
  }

  /** Take a fresh read of the review: its first `pages` pages and the figures. */
  #start({ groups, figures }: DuplicateReviewStart, pages: number) {
    this.#generation++;
    this.#more = null;
    this.#figures = figures;
    this.#read = new Map(groups.map((group) => [group.duplicateId, group]));
    this.#cursor = groups.at(-1)?.duplicateId;
    this.#pages = pages;
    this.groups = groups;
    this.complete = groups.length < DUPLICATE_REVIEW_PAGE * pages;
    this.#figure();
    if (!this.complete && !this.#figures && !this.#destroyed) {
      // without the figures only every group gives the right counts, on the first read and every fresh one
      void this.loadAll().catch(() => {});
    }
  }

  #figure() {
    this.remaining =
      this.complete || !this.#figures ? noReviewFigures() : remainingFigures(this.#figures, this.#read.values());
  }

  /** FL-1907: read the next page of the review. Concurrent calls share one read. */
  loadMore(): Promise<void> {
    if (this.complete || this.#destroyed) {
      return Promise.resolve();
    }
    this.#more ??= this.#readPage().finally(() => {
      this.#more = null;
    });
    return this.#more;
  }

  async #readPage() {
    const generation = this.#generation;
    const page = await this.#gateway.getPage(this.#cursor);
    if (generation !== this.#generation || this.#destroyed) {
      return;
    }
    const fresh = page.filter((group) => !this.#read.has(group.duplicateId));
    for (const group of fresh) {
      this.#read.set(group.duplicateId, group);
      this.reviewed.delete(group.duplicateId);
    }
    this.#cursor = page.at(-1)?.duplicateId ?? this.#cursor;
    this.#pages++;
    this.groups = [...this.groups, ...fresh];
    this.complete = page.length < DUPLICATE_REVIEW_PAGE;
    this.#figure();
  }

  /** FL-1907: read every page still to come, for a search and for "Keep best copy in all". */
  async loadAll(signal?: AbortSignal): Promise<void> {
    while (!this.complete && !this.#destroyed && !signal?.aborted) {
      const pages = this.#pages;
      await this.loadMore();
      if (signal?.aborted) {
        return;
      }
      if (this.#pages === pages && !this.complete) {
        // a fresh read replaced the pages meanwhile; whoever needs the rest asks again
        return;
      }
    }
  }

  /** The decision jobs an undo can reach, newest first. */
  get undoable(): DuplicateDecisionBatchDto[] {
    return undoableBatches(this.history.recent);
  }

  readonly #allGroups = $derived.by((): ReviewGroup[] => {
    if (this.reviewed.size === 0) {
      return this.groups;
    }
    const present = new Set(this.groups.map((group) => group.duplicateId));
    return [...this.groups, ...[...this.reviewed.values()].filter((group) => !present.has(group.duplicateId))];
  });

  /** The server's groups, then the ones decided in this visit that it no longer lists. */
  get allGroups(): ReviewGroup[] {
    return this.#allGroups;
  }

  /** How many jobs this page is following. */
  get tracking(): number {
    return this.#jobs.size;
  }

  /**
   * Submit decisions. Loaders go on at once, before the server answers, so a person moving straight
   * on sees the group they left is being worked on. A very large selection becomes several jobs.
   */
  async decide(groups: MediaOperationDuplicateGroupDto[]): Promise<MediaOperationDto[]> {
    for (const group of groups) {
      this.progress.set(group.duplicateId, { state: 'pending' });
    }
    try {
      return await this.#submit(MediaOperationBulkAction.ResolveDuplicates, groups);
    } catch (error) {
      for (const group of groups) {
        this.progress.delete(group.duplicateId);
      }
      throw error;
    }
  }

  /** Undo the newest undoable decision job, or `batch` when given. Returns false when nothing can be undone. */
  async undo(batch: DuplicateDecisionBatchDto | undefined = this.undoable[0]): Promise<boolean> {
    const groups = batch ? undoGroupsFor(batch) : [];
    if (groups.length === 0 || this.undoing) {
      return false;
    }
    this.undoing = true;
    try {
      await this.#submit(MediaOperationBulkAction.UndoDuplicates, groups);
      // the batch is no longer offered while its undo runs
      this.history = {
        ...this.history,
        recent: this.history.recent.map((entry) =>
          entry.operationId === batch?.operationId ? { ...entry, undoable: false } : entry,
        ),
      };
      return true;
    } catch (error) {
      this.undoing = false;
      throw error;
    }
  }

  /**
   * FL-416: undo one group of a decision job, as "Merged for you" does for one automatic merge of identical
   * photos. Returns false when it cannot be undone.
   */
  async undoGroup(batch: DuplicateDecisionBatchDto, duplicateId: string): Promise<boolean> {
    const groups = undoGroupsFor(batch).filter((group) => group.duplicateId === duplicateId);
    if (groups.length === 0 || this.undoing) {
      return false;
    }
    this.undoing = true;
    try {
      await this.#submit(MediaOperationBulkAction.UndoDuplicates, groups);
      this.history = {
        ...this.history,
        recent: this.history.recent.map((entry) =>
          entry.operationId === batch.operationId
            ? {
                ...entry,
                undoable: false,
                groups: entry.groups.map((group) =>
                  group.duplicateId === duplicateId ? { ...group, undoing: true } : group,
                ),
              }
            : entry,
        ),
      };
      return true;
    } catch (error) {
      this.undoing = false;
      throw error;
    }
  }

  /** Read the review and its history again from the server. */
  async refresh(): Promise<void> {
    if (this.#destroyed) {
      return;
    }
    this.loading = true;
    try {
      // as many pages as were read before, so the group in front stays in the queue
      const pages = Math.max(1, this.#pages);
      const [start, history] = await Promise.all([this.#readPages(pages), this.#gateway.getHistory()]);
      if (this.#destroyed) {
        return;
      }
      this.#start(start, pages);
      const groups = start.groups;
      for (const group of groups) {
        this.reviewed.delete(group.duplicateId);
      }
      this.history = history;
      // a finished group has left the review; anything still running keeps its loader
      const present = new Set(groups.map((group) => group.duplicateId));
      for (const [duplicateId, progress] of this.progress) {
        if ((progress.state === 'done' || !present.has(duplicateId)) && progress.state !== 'pending') {
          this.progress.delete(duplicateId);
        }
      }
      this.#resumeActive();
    } finally {
      this.loading = false;
    }
  }

  async #readPages(pages: number): Promise<DuplicateReviewStart> {
    const [first, figures] = await Promise.all([this.#gateway.getPage(), this.#gateway.getFigures()]);
    const groups = [...first];
    for (let page = 1; page < pages && groups.length === DUPLICATE_REVIEW_PAGE * page; page++) {
      groups.push(...(await this.#gateway.getPage(groups.at(-1)?.duplicateId)));
    }
    return { groups, figures };
  }

  /** Ask every followed job where it is, once. Concurrent calls share one round. */
  poll(): Promise<void> {
    this.#polling ??= this.#pollAll().finally(() => {
      this.#polling = null;
    });
    return this.#polling;
  }

  /** Stop following. For leaving the page and for tests. */
  destroy() {
    this.#destroyed = true;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#jobs.clear();
  }

  async #submit(action: MediaOperationBulkAction, groups: MediaOperationDuplicateGroupDto[]) {
    const created: MediaOperationDto[] = [];
    for (const part of decisionParts(groups)) {
      const operation = await this.#gateway.submit(action, part, newRequestId());
      created.push(operation);
      this.#jobs.set(operation.id, {
        action,
        groups: part.map(({ duplicateId, memberIds }) => ({ duplicateId, memberIds })),
      });
    }
    this.#schedule();
    return created;
  }

  /** Follow the jobs the server says are still running, so their groups keep their loaders. */
  #resumeActive() {
    if (this.#destroyed) {
      return;
    }
    for (const operation of this.history.active) {
      if (this.#jobs.has(operation.operationId)) {
        continue;
      }
      this.#jobs.set(operation.operationId, { action: operation.action, groups: operation.groups });
      if (operation.action === MediaOperationBulkAction.UndoDuplicates) {
        this.undoing = true;
        continue;
      }
      for (const group of operation.groups) {
        if (!this.progress.has(group.duplicateId)) {
          this.progress.set(group.duplicateId, { state: 'pending' });
        }
      }
    }
    this.#schedule();
  }

  /**
   * FL-1795: what a finished decision job leaves behind, without reading the review again. The groups
   * it decided have left the review on the server (`apply` already keeps them in `reviewed`), a photo
   * belongs to one group only so no other group changed, and only the history is asked for again.
   */
  async #dropDecided(): Promise<void> {
    if (this.#destroyed) {
      return;
    }
    const decided = new Set<string>();
    for (const [duplicateId, progress] of this.progress) {
      if (progress.state === 'done') {
        decided.add(duplicateId);
      }
    }
    if (decided.size > 0) {
      this.groups = this.groups.filter((group) => !decided.has(group.duplicateId));
      for (const duplicateId of decided) {
        this.progress.delete(duplicateId);
      }
    }
    const history = await this.#gateway.getHistory();
    if (this.#destroyed) {
      return;
    }
    this.history = history;
    this.#resumeActive();
  }

  async #pollAll() {
    let finished = false;
    // an undo brings groups back, which only the server can list
    let undone = false;
    for (const [operationId, job] of this.#jobs) {
      if (this.#destroyed) {
        return;
      }
      let detail: MediaOperationDetailDto;
      try {
        detail = await this.#gateway.getOperation(operationId);
      } catch {
        // unreachable for now: the loaders stay and the next round asks again
        continue;
      }
      if (this.apply(operationId, job, detail)) {
        finished = true;
        undone ||= job.action === MediaOperationBulkAction.UndoDuplicates;
      }
    }
    if (finished) {
      if (!this.#hasJob(MediaOperationBulkAction.UndoDuplicates)) {
        this.undoing = false;
      }
      try {
        if (undone || this.#unaccounted) {
          await this.refresh();
          // only once the server has answered: a failed read leaves the next finished job to read again
          this.#unaccounted = false;
        } else {
          await this.#dropDecided();
        }
      } catch {
        // the tiles already show the outcome; the next finished job settles the review again
      }
    }
  }

  /** Fold one answer from the server into the groups. Returns true when the job has finished. */
  apply(operationId: string, job: TrackedJob, detail: MediaOperationDetailDto): boolean {
    if (this.#destroyed) {
      return false;
    }
    if (job.action === MediaOperationBulkAction.ResolveDuplicates) {
      for (const [duplicateId, progress] of groupProgressFrom(job.groups, detail)) {
        if (progress?.state === 'done') {
          const group = this.groups.find((candidate) => candidate.duplicateId === duplicateId);
          if (group) {
            this.reviewed.set(duplicateId, group);
          }
        }
        if (progress) {
          this.progress.set(duplicateId, progress);
        } else {
          this.progress.delete(duplicateId);
        }
      }
    }

    if (!isFinishedOperation(detail)) {
      return false;
    }
    this.#jobs.delete(operationId);
    const outcome = [...groupProgressFrom(job.groups, detail).values()];
    // A cancelled job, one whose report was cut short, or one where a group failed part-way may have
    // changed groups it does not report as done; only the server can say what is left of them.
    if (
      job.action === MediaOperationBulkAction.ResolveDuplicates &&
      outcome.some((entry) => entry === null || entry.state === 'failed')
    ) {
      this.#unaccounted = true;
    }
    this.#onSettled?.({
      action: job.action,
      failed: outcome.filter((entry) => entry?.state === 'failed').length,
    });
    return true;
  }

  #schedule() {
    if (this.#destroyed || this.#timer !== null || this.#jobs.size === 0) {
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.poll().then(() => this.#schedule());
    }, this.#pollMs);
  }
}
