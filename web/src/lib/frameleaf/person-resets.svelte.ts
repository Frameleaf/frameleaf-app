import {
  getPersonResets,
  isHttpError,
  PersonResetMode,
  PersonResetStatus,
  resetPeople,
  undoPersonReset,
  type PersonResetCreateDto,
  type PersonResetDto,
  type PersonResetOverviewDto,
} from '@frameleaf/sdk';
import { DateTime } from 'luxon';
import { persisted } from 'svelte-persisted-store';
import { get } from 'svelte/store';
import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
import { eventManager } from '$lib/managers/event-manager.svelte';

/**
 * FL-2385: who has gathered how many others, and the resets that put them back. The People page, Manage people and a
 * person's page read this one copy, so a reset carries on when you move between them.
 */

const POLL_MS = 2000;
/** The most people one request may name. */
const REQUEST_LIMIT = 1000;
/** The server forgets a reset 30 days after it was made; this leaves room for one that was still running then. */
const CLOSED_DAYS = 60;
/** Finished resets the owner has closed, with when each was made. */
const closedResets = persisted<Record<string, string>>('person-resets-closed', {});

export const mergeTimeZone = () => DateTime.local().zoneName || 'UTC';

export const isResetActive = ({ status }: Pick<PersonResetDto, 'status'>) =>
  status === PersonResetStatus.Running || status === PersonResetStatus.Undoing;

/** A merge past the limit comes back with this reason until the owner says they checked the faces. */
export const needsMergeConfirmation = (error: unknown): boolean =>
  (error as { data?: { reason?: string } } | undefined)?.data?.reason === 'merge-needs-confirmation';

/** Everyone asked for is being reset already, or has nothing to reset. */
const nobodyToReset = (error: unknown): boolean =>
  isHttpError(error) &&
  (error.status === 409 || (error as { data?: { reason?: string } }).data?.reason === 'nothing-to-reset');

class PersonResets {
  private overview = $state.raw<PersonResetOverviewDto>();
  private closed = $state.raw<ReadonlyMap<string, string>>(new Map(Object.entries(get(closedResets))));
  private watchers = 0;
  private epoch = 0;
  /** Counts changes in what this session may see; an answer from before one is dropped. */
  private access = 0;
  /** Resets whose undo was asked for and not yet seen to have begun or ended. */
  private readonly undoing = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private listening = false;

  readonly mergeLimit = $derived(this.overview?.mergeLimit ?? 20);
  private readonly counts = $derived(new Map((this.overview?.merged ?? []).map((entry) => [entry.personId, entry])));
  /** Resets to tell the owner about: under way, stopped, or finished and not closed yet. */
  readonly shown = $derived(
    (this.overview?.resets ?? []).filter(
      (reset) => reset.status !== PersonResetStatus.Undone && !this.closed.has(this.closedKey(reset)),
    ),
  );
  /** People who gathered more than the limit and were not confirmed, the largest first. */
  readonly toCheck = $derived(
    (this.overview?.merged ?? []).filter(({ needsCheck }) => needsCheck).sort((a, b) => b.count - a.count),
  );

  merged(personId: string) {
    return this.counts.get(personId)?.count ?? 0;
  }

  needsCheck(personId: string) {
    return this.counts.get(personId)?.needsCheck ?? false;
  }

  /** Whether merging `moving` into `targetId` takes them past the limit, counting those merged before. */
  asksBeforeMerge(targetId: string, moving: string[]) {
    if (moving.length === 0) {
      return false;
    }
    const total = moving.reduce((sum, id) => sum + 1 + this.merged(id), this.merged(targetId));
    return total > this.mergeLimit;
  }

  isActive(personId: string) {
    return (this.overview?.resets ?? []).some((reset) => reset.personId === personId && isResetActive(reset));
  }

  /** Keeps this up to date while a page shows it; returns the function that stops. */
  watch() {
    this.listen();
    this.watchers++;
    void this.refresh();
    return () => {
      this.watchers--;
      if (this.watchers === 0) {
        clearTimeout(this.timer);
      }
    };
  }

  async refresh() {
    const epoch = ++this.epoch;
    clearTimeout(this.timer);
    try {
      const overview = await getPersonResets();
      if (epoch === this.epoch) {
        this.apply(overview);
      }
    } catch {
      // the counts and the notice are extras; the pages work without them, and the next poll tries again
    }
    if (epoch === this.epoch && this.watchers > 0 && this.overview?.resets.some((reset) => isResetActive(reset))) {
      this.timer = setTimeout(() => void this.refresh(), POLL_MS);
    }
  }

  async start(dto: Omit<PersonResetCreateDto, 'timeZone'>) {
    const { access } = this;
    const started: PersonResetDto[] = [];
    let refused: unknown;
    for (let index = 0; index < dto.ids.length && access === this.access; index += REQUEST_LIMIT) {
      const ids = dto.ids.slice(index, index + REQUEST_LIMIT);
      try {
        const resets = await resetPeople({ personResetCreateDto: { ...dto, ids, timeZone: mergeTimeZone() } });
        started.push(...resets);
        this.track(resets, access);
      } catch (error) {
        // the people in the next part may have something to reset
        if (!nobodyToReset(error)) {
          throw error;
        }
        refused = error;
      }
    }
    if (started.length === 0 && refused) {
      throw refused;
    }
    return started;
  }

  /** The Undo of a merge just made. Small and asked for from its own button, so it is not announced when done. */
  async undoMerge(targetId: string, mergedIds: string[]) {
    const { access } = this;
    const started = await resetPeople({
      personResetCreateDto: {
        ids: [targetId],
        mode: PersonResetMode.Merges,
        mergedIds,
        keepTagged: true,
        timeZone: mergeTimeZone(),
      },
    });
    if (access === this.access) {
      this.close(started);
      this.track(started, access);
    }
  }

  async undo(resets: PersonResetDto[]) {
    const { access } = this;
    for (const { id } of resets) {
      this.undoing.add(id);
      try {
        const reset = await undoPersonReset({ id });
        // a poll may have seen it begin, or even end, before this answer came
        if (this.undoing.has(id)) {
          this.track([reset], access);
        }
      } finally {
        this.undoing.delete(id);
      }
    }
  }

  close(resets: PersonResetDto[]) {
    const oldest = DateTime.now().minus({ days: CLOSED_DAYS }).toMillis();
    // the server's clean-up can run late, so one it still lists stays closed whatever its age
    const listed = new Set((this.overview?.resets ?? []).map((reset) => this.closedKey(reset)));
    this.closed = new Map(
      [...this.closed, ...resets.map((reset) => [this.closedKey(reset), reset.createdAt] as const)].filter(
        ([key, createdAt]) => listed.has(key) || Date.parse(createdAt) > oldest,
      ),
    );
    closedResets.set(Object.fromEntries(this.closed));
  }

  /** A reset closed when it was done is shown again if it is undone and that stops partway. */
  private closedKey({ id, status }: PersonResetDto) {
    return status === PersonResetStatus.Failed ? `${id}:failed` : id;
  }

  private track(resets: PersonResetDto[], access: number) {
    if (access !== this.access) {
      return;
    }
    const people = new Set(resets.map(({ personId }) => personId));
    const { mergeLimit = this.mergeLimit, merged = [], resets: current = [] } = this.overview ?? {};
    this.overview = {
      mergeLimit,
      merged,
      resets: [...resets, ...current.filter(({ personId }) => !people.has(personId))],
    };
    void this.refresh();
  }

  private apply(overview: PersonResetOverviewDto) {
    const wasActive = new Set(
      (this.overview?.resets ?? []).filter((reset) => isResetActive(reset)).map(({ id }) => id),
    );
    this.overview = overview;
    for (const { id, status } of overview.resets) {
      const undone = status === PersonResetStatus.Undone;
      if ((undone || status === PersonResetStatus.Undoing) && this.undoing.delete(id) && undone) {
        wasActive.add(id); // it began and ended between two polls
      }
    }
    const finished = overview.resets.filter((reset) => wasActive.has(reset.id) && !isResetActive(reset));
    if (finished.length > 0) {
      const personIds = finished.map(({ personId }) => personId);
      eventManager.emit('PersonFacesChange', { personIds });
      eventManager.emit('PersonResetFinish', {
        personIds,
        undone: finished.every(({ status }) => status === PersonResetStatus.Undone),
      });
    }
  }

  private listen() {
    if (this.listening) {
      return;
    }
    this.listening = true;
    onLibraryAccessChange(() => {
      this.access++;
      this.epoch++;
      clearTimeout(this.timer);
      this.overview = undefined;
      if (this.watchers > 0) {
        void this.refresh();
      }
    });
    eventManager.on({
      PersonFacesChange: () => {
        if (this.watchers > 0) {
          void this.refresh();
        }
      },
    });
  }
}

export const personResets = new PersonResets();
