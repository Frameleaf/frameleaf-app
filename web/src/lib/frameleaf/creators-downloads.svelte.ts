import {
  cancelMediaImport,
  getMediaDownloads,
  getMediaImports,
  isHttpError,
  MediaImportItemState,
  MediaImportState,
  MediaSubscriptionAction,
  pauseMediaDownloads,
  removeMediaImport,
  retryMediaImport,
  updateMediaSubscription,
  type MediaDownloadCounts,
  type MediaDownloadListDto,
  type MediaDownloadShow,
  type MediaImportItemResponse,
  type MediaImportResponseDto,
} from '@frameleaf/sdk';
import type { Translations } from 'svelte-i18n';
import { mediaImportActive, mediaImportRetryable, mediaReceiptKey } from '$lib/components/frameleaf/media/boards-media';
import { relativeTime } from '$lib/frameleaf/creators';
import { creatorsStore } from '$lib/frameleaf/creators-store.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';

export const DOWNLOAD_KINDS = ['running', 'waiting', 'needs', 'saved'] as const;
export type DownloadKind = (typeof DOWNLOAD_KINDS)[number];
export type DownloadShow = DownloadKind | 'all';

export const downloadShow = (value: string | null): DownloadShow =>
  DOWNLOAD_KINDS.includes(value as DownloadKind) ? (value as DownloadKind) : 'all';

/**
 * Where one file of a download stands. A file not yet saved counts as waiting only while its download
 * is still going; once the download has stopped short (failed, partly saved, paused) it needs the owner.
 * A file of a download the owner stopped, and one skipped, is in neither list.
 */
export const downloadItemKind = (
  job: Pick<MediaImportResponseDto, 'state'>,
  item: Pick<MediaImportItemResponse, 'state'>,
): DownloadKind | undefined => {
  if (item.state === MediaImportItemState.Saved) {
    return 'saved';
  }
  if (item.state === MediaImportItemState.Skipped || job.state === MediaImportState.Cancelled) {
    return;
  }
  if (mediaImportActive(job.state)) {
    if (item.state === MediaImportItemState.Failed) {
      return 'needs';
    }
    return item.state === MediaImportItemState.Discovered ? 'waiting' : 'running';
  }
  return 'needs';
};

/** How many files of a download are in each list. */
export const downloadCounts = (job: MediaImportResponseDto) => {
  const counts: Record<DownloadKind, number> = { running: 0, waiting: 0, needs: 0, saved: 0 };
  for (const item of job.items) {
    const kind = downloadItemKind(job, item);
    if (kind) {
      counts[kind]++;
    }
  }
  return counts;
};

const settled = (job: MediaImportResponseDto) => job.saved + job.skipped + job.failed;
export const downloadPercent = (job: MediaImportResponseDto) =>
  job.discovered > 0 ? Math.round((settled(job) / job.discovered) * 100) : 0;

/** How a download is going, as a message and its values. */
export const downloadStatus = (
  job: MediaImportResponseDto,
  locale: string | null | undefined,
): { key: Translations; values?: Record<string, string | number> } => {
  switch (job.state) {
    case MediaImportState.Assembling: {
      return { key: 'frameleaf_creators_tray_assembling' };
    }
    case MediaImportState.Downloading:
    case MediaImportState.Importing: {
      return job.discovered > 1
        ? { key: 'frameleaf_creators_tray_downloading_of', values: { done: settled(job), total: job.discovered } }
        : { key: 'frameleaf_creators_tray_downloading' };
    }
    case MediaImportState.Saved: {
      return { key: 'frameleaf_creators_tray_saved', values: { when: relativeTime(job.updatedAt, locale) } };
    }
    case MediaImportState.Partial: {
      return { key: 'frameleaf_creators_tray_partial', values: { saved: job.saved, failed: job.failed } };
    }
    case MediaImportState.Failed: {
      return { key: 'frameleaf_creators_tray_failed' };
    }
    case MediaImportState.Cancelled: {
      return { key: 'frameleaf_creators_tray_stopped' };
    }
    case MediaImportState.Paused: {
      return { key: 'frameleaf_creators_tray_paused' };
    }
    default: {
      return { key: 'frameleaf_creators_tray_waiting' };
    }
  }
};

export const mediaImportNeedsOwner = (state: MediaImportState) =>
  [MediaImportState.Failed, MediaImportState.Partial, MediaImportState.Paused].includes(state);

/** FL-1745: why a download stopped, in the owner's language. A code not listed keeps the Library's own sentence. */
const STOP_REASONS: Record<string, Translations> = {
  authentication_required: 'frameleaf_creators_stop_sign_in',
  restricted: 'frameleaf_creators_stop_restricted',
  rate_limited: 'frameleaf_creators_stop_rate_limited',
  unsupported: 'frameleaf_creators_stop_unsupported',
  too_large: 'frameleaf_creators_stop_too_large',
  incomplete: 'frameleaf_creators_stop_incomplete',
  no_media: 'frameleaf_creators_stop_no_media',
  timeout: 'frameleaf_creators_stop_timeout',
  unavailable: 'frameleaf_creators_stop_unavailable',
  failed: 'frameleaf_creators_stop_failed',
};
/** Reasons trying again cannot change: the entry can only be taken off the list. */
const DEAD_REASONS = new Set(['unsupported', 'no_media', 'invalid_url', 'blocked_target']);
export const SIGN_IN_REASON = 'authentication_required';

export type DownloadStop = { code: string | null; key: Translations | undefined; text: string | null };
type Stopped = { error?: string | null; errorCode?: string | null };
/** What stopped one file or one download: the message to translate, else the Library's sentence. */
export const stopReason = ({ error, errorCode }: Stopped): DownloadStop => ({
  code: errorCode ?? null,
  key: errorCode ? STOP_REASONS[errorCode] : undefined,
  text: error ?? null,
});
/**
 * What stopped a download. One that only "did not finish" is explained by its files when they all
 * failed the same way (a deleted post, a kind the Library cannot save).
 */
export const downloadStop = (job: MediaImportResponseDto): DownloadStop => {
  const failed = job.items.filter(({ state, error }) => state === MediaImportItemState.Failed && !!error);
  const [first] = failed;
  const vague = !job.errorCode || job.errorCode === 'incomplete' || job.errorCode === 'failed';
  const shared = first && failed.every(({ errorCode }) => errorCode === first.errorCode) ? first : undefined;
  return stopReason(vague && shared?.errorCode ? shared : job);
};
export const downloadIsDead = (job: MediaImportResponseDto) => DEAD_REASONS.has(downloadStop(job).code ?? '');

const PAGE = 50;
/** The Library counts every file over every download only when asked: once a while the list is read again. */
const COUNT_EVERY = 4;
type Page = Pick<MediaDownloadListDto, 'imports' | 'nextCursor' | 'paused' | 'counts'>;
/**
 * One row for each download to try again; a subscription carries on once, however many of its runs stopped.
 * One nothing can bring back, and one waiting for its owner to sign in, is left for the owner.
 */
const retryableOf = (jobs: MediaImportResponseDto[]) => {
  const subscriptions = new Set<string>();
  return jobs.filter((job) => {
    const { state, subscriptionId } = job;
    if (!mediaImportNeedsOwner(state) || downloadIsDead(job) || downloadStop(job).code === SIGN_IN_REASON) {
      return false;
    }
    if (!subscriptionId) {
      return true;
    }
    if (subscriptions.has(subscriptionId)) {
      return false;
    }
    subscriptions.add(subscriptionId);
    return true;
  });
};

/**
 * The downloads the Library knows of, read again while any is going. The Creators workspace starts and
 * stops it; the tray and the Downloads page both show it.
 */
class CreatorsDownloads {
  /** The newest downloads, whatever the Downloads page is narrowed to: the tray shows these. */
  jobs = $state<MediaImportResponseDto[]>([]);
  /** The Downloads page's rows: every page read so far of the list it is narrowed to. */
  list = $state<MediaImportResponseDto[]>([]);
  show = $state<DownloadShow>('all');
  /** Where the next page of `list` starts; null when it is all here. */
  cursor = $state<string | null>(null);
  loadingMore = $state(false);
  moreFailed = $state(false);
  /** FL-1745: the owner paused every download. */
  paused = $state(false);
  /** Files in each list over every download, from the Library; an older Library sends none. */
  private totals = $state<MediaDownloadCounts | null>(null);
  /** Pages after the first are on the list. */
  private extended = false;
  /** The next read asks the Library for its counts. */
  private recount = true;
  private reads = 0;
  /** Each newest download's state at the last read: a change is counted at the next. */
  private states = '';
  failed = $state(false);
  actionFailed = $state(false);
  /** The download being changed, or `all`. */
  pending = $state('');

  private retryKeys = new Map<string, string>();
  /** Saved files already announced to the rest of Boards. */
  private seen = new Set<string>();
  private first = true;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private generation = 0;
  /** Bumped by `stop`: an action still waiting on the Library then leaves the cleared list alone. */
  private life = 0;
  private controller = new AbortController();

  /** Files in each list, over every download: the Library's own count, not only what is on the page. */
  get counts(): MediaDownloadCounts {
    if (this.totals) {
      return this.totals;
    }
    const total: MediaDownloadCounts = { all: 0, running: 0, waiting: 0, needs: 0, saved: 0 };
    for (const job of this.jobs) {
      const counts = downloadCounts(job);
      total.all += job.items.length;
      for (const kind of DOWNLOAD_KINDS) {
        total[kind] += counts[kind];
      }
    }
    return total;
  }

  /** Downloads that stopped short and wait for the owner. */
  get needs() {
    return this.jobs.filter(({ state }) => mediaImportNeedsOwner(state)).length;
  }

  /** Downloads read so far that Try all again would try; a subscription carries on once. */
  get retryable() {
    const listed = new Set(this.jobs.map(({ id }) => id));
    return retryableOf([...this.jobs, ...this.list.filter(({ id }) => !listed.has(id))]);
  }

  /** One page of downloads. An older Library has no paged list: its latest hundred, counted here. */
  private async page(
    query: { show?: DownloadShow; cursor?: string; limit?: number; counts?: boolean },
    signal?: AbortSignal,
  ) {
    const show = query.show && query.show !== 'all' ? query.show : undefined;
    try {
      const page: Page = await getMediaDownloads(
        {
          // the lists are named as the Library names them
          show: show as string as MediaDownloadShow | undefined,
          cursor: query.cursor,
          limit: query.limit ?? PAGE,
          counts: query.counts || undefined,
        },
        { signal },
      );
      return page;
    } catch (error) {
      if (!isHttpError(error) || error.status !== 404) {
        throw error;
      }
    }
    const { imports } = await getMediaImports({ signal });
    // An inspection has no collection yet; only real downloads are listed.
    const downloads = imports
      .filter(({ albumId }) => !!albumId)
      .filter((job) => !show || downloadCounts(job)[show] > 0 || (show === 'needs' && mediaImportNeedsOwner(job.state)))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { imports: downloads, nextCursor: null, paused: false, counts: null } satisfies Page;
  }

  /** The newest page takes the place of everything as new as it; pages further down stay as they were read. */
  private merge(page: Page) {
    const last = page.imports.at(-1);
    if (!this.extended || page.nextCursor === null || !last) {
      this.list = page.imports;
      this.cursor = page.nextCursor;
      this.extended = false;
      return;
    }
    const fresh = new Set(page.imports.map(({ id }) => id));
    this.list = [
      ...page.imports,
      ...this.list.filter(({ id, createdAt }) => !fresh.has(id) && createdAt <= last.createdAt),
    ];
  }

  /** The Downloads page opened, or narrowed to one list. The rows stay until the new ones are read. */
  view(show: DownloadShow) {
    this.show = show;
    this.extended = false;
    this.moreFailed = false;
    void this.load();
  }

  /** The Downloads page closed: only the newest downloads, for the tray, are kept up. */
  leave() {
    this.show = 'all';
    this.list = [];
    this.cursor = null;
    this.extended = false;
    this.moreFailed = false;
  }

  /** FL-1745: the next page, when the owner asks for more. */
  async loadMore() {
    const { cursor, show, life } = this;
    if (!cursor || this.loadingMore) {
      return;
    }
    this.loadingMore = true;
    this.moreFailed = false;
    let page: Page | undefined;
    try {
      page = await this.page({ show, cursor }, this.controller.signal);
    } catch {
      // said below
    }
    if (life !== this.life) {
      return;
    }
    this.loadingMore = false;
    // The list was read again, or narrowed, while this page was on its way.
    if (cursor !== this.cursor || show !== this.show) {
      return;
    }
    if (!page) {
      this.moreFailed = true;
      return;
    }
    const listed = new Set(this.list.map(({ id }) => id));
    this.list = [...this.list, ...page.imports.filter(({ id }) => !listed.has(id))];
    this.cursor = page.nextCursor;
    this.extended = true;
  }

  private announce(list: MediaImportResponseDto[]) {
    let added = false;
    for (const job of list) {
      const fresh = job.items.flatMap(({ assetId }) => (assetId && !this.seen.has(assetId) ? [assetId] : []));
      for (const id of fresh) {
        this.seen.add(id);
      }
      if (!this.first && fresh.length > 0 && job.albumId) {
        added = true;
        eventManager.emit('AlbumAddAssets', { assetIds: fresh, albumIds: [job.albumId] });
      }
    }
    this.first = false;
    if (added) {
      void creatorsStore.refresh();
    }
  }

  load = async () => {
    const version = ++this.generation;
    const { signal } = this.controller;
    const { show } = this;
    clearTimeout(this.timer);
    // Counting reads every file of every download: only at first, after a download changed state or the owner
    // acted, and every few reads while files move. The rows are read each time.
    const counting = this.recount || this.reads % COUNT_EVERY === 0;
    this.reads++;
    try {
      // The newest downloads feed the tray and the counts; a narrowed page reads its own list beside them.
      const [latest, narrowed] = await Promise.all([
        this.page({ counts: counting }, signal),
        show === 'all' ? undefined : this.page({ show }, signal),
      ]);
      if (version !== this.generation) {
        return;
      }
      this.announce(latest.imports);
      const states = latest.imports.map(({ id, state }) => `${id}:${state}`).join(',');
      this.recount = !counting && this.states !== '' && states !== this.states;
      this.states = states;
      this.jobs = latest.imports;
      if (counting) {
        this.totals = latest.counts;
      }
      this.paused = latest.paused;
      this.merge(narrowed ?? latest);
      this.failed = false;
    } catch {
      if (version !== this.generation || signal.aborted) {
        return;
      }
      this.failed = true;
    }
    const going = [...this.jobs, ...this.list].some(({ state }) => mediaImportActive(state));
    if (this.failed || going) {
      // Paused, nothing moves until the owner carries on: a slower look is enough.
      this.timer = setTimeout(() => void this.load(), this.failed ? 6000 : this.paused ? 10_000 : 2500);
    }
  };

  stop() {
    this.life++;
    this.generation++;
    clearTimeout(this.timer);
    this.controller.abort();
    this.controller = new AbortController();
    this.jobs = [];
    this.list = [];
    this.show = 'all';
    this.cursor = null;
    this.extended = false;
    this.loadingMore = false;
    this.moreFailed = false;
    this.paused = false;
    this.totals = null;
    this.recount = true;
    this.reads = 0;
    this.states = '';
    this.failed = false;
    this.actionFailed = false;
    this.pending = '';
    this.seen.clear();
    this.first = true;
  }

  private async send(job: MediaImportResponseDto, retry: boolean): Promise<MediaImportResponseDto | undefined> {
    const { id, updatedAt, subscriptionId } = job;
    // The Library refuses to retry a subscription's run; carrying on the subscription looks again and fetches what is left.
    if (retry && subscriptionId) {
      await updateMediaSubscription({
        id: subscriptionId,
        mediaSubscriptionUpdateDto: { action: MediaSubscriptionAction.Resume },
      });
      return;
    }
    const updated = retry
      ? await retryMediaImport({
          id,
          mediaRetryDto: { idempotencyKey: mediaReceiptKey(this.retryKeys, { id, updatedAt }) },
        })
      : await cancelMediaImport({ id });
    return updated;
  }
  private replace(updated: MediaImportResponseDto) {
    this.jobs = this.jobs.map((value) => (value.id === updated.id ? updated : value));
    this.list = this.list.map((value) => (value.id === updated.id ? updated : value));
  }

  /** One request the whole list waits on, and what its answer changes here. Says whether the Library did it. */
  private async act<T>(pending: string, request: () => Promise<T>, apply: (answer: T) => void) {
    if (this.pending) {
      return false;
    }
    const { life } = this;
    this.pending = pending;
    this.actionFailed = false;
    let answer: { value: T } | undefined;
    try {
      answer = { value: await request() };
    } catch {
      // said by `actionFailed`
    }
    // Creators was closed meanwhile: the cleared list is left alone.
    if (life !== this.life) {
      return false;
    }
    if (answer) {
      apply(answer.value);
    }
    this.actionFailed = !answer;
    this.pending = '';
    this.recount = true;
    void this.load();
    return !!answer;
  }

  /** FL-1745: Pause all, or carry on. Nothing new starts while paused; what is being saved may finish. */
  setPaused(paused: boolean) {
    return this.act(
      'all',
      () => pauseMediaDownloads({ mediaDownloadsPauseDto: { paused } }),
      (answer) => (this.paused = answer.paused),
    );
  }

  /** FL-1745: take a download that is not going off the list. What it saved stays in the Library. */
  remove(job: MediaImportResponseDto) {
    return this.act(
      job.id,
      () => removeMediaImport({ id: job.id }),
      () => {
        this.jobs = this.jobs.filter(({ id }) => id !== job.id);
        this.list = this.list.filter(({ id }) => id !== job.id);
      },
    );
  }

  /** Stop a download that is going, or try one again. */
  async change(job: MediaImportResponseDto, retry: boolean) {
    if (this.pending || (retry && !mediaImportRetryable(job.state))) {
      return;
    }
    const { life } = this;
    this.pending = job.id;
    this.actionFailed = false;
    let failed = false;
    let updated: MediaImportResponseDto | undefined;
    try {
      updated = await this.send(job, retry);
    } catch {
      failed = true;
    }
    if (life !== this.life) {
      return;
    }
    if (updated) {
      this.replace(updated);
    }
    this.actionFailed = failed;
    this.pending = '';
    this.recount = true;
    void this.load();
  }

  /** Every download that needs the owner, page after page, not only the ones read so far. */
  private async needing(life: number) {
    const found: MediaImportResponseDto[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.page({ show: 'needs', cursor, limit: 100 }, this.controller.signal);
      if (life !== this.life) {
        return found;
      }
      found.push(...page.imports);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return found;
  }

  /**
   * Try again every download that stopped short and can be tried again. Each is its own request: one refusal
   * stops none of the others. One nothing can bring back, or waiting for a sign-in, is left for the owner.
   */
  async retryAll() {
    if (this.pending) {
      return;
    }
    const { life } = this;
    this.pending = 'all';
    this.actionFailed = false;
    let stopped = this.retryable;
    try {
      stopped = retryableOf(await this.needing(life));
    } catch {
      // the ones read so far, then
    }
    if (life !== this.life) {
      return;
    }
    const results = await Promise.allSettled(stopped.map((job) => this.send(job, true)));
    if (life !== this.life) {
      return;
    }
    for (const result of results) {
      if (result.status === 'fulfilled' && result.value) {
        this.replace(result.value);
      }
    }
    this.actionFailed = results.some(({ status }) => status === 'rejected');
    this.pending = '';
    this.recount = true;
    void this.load();
  }
}

export const creatorsDownloads = new CreatorsDownloads();
