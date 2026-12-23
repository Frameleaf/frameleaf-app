import {
  getPersonResets,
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
/** Finished resets the owner has closed. The server forgets a reset after 30 days, so the oldest may drop off. */
const closedResets = persisted<string[]>('person-resets-closed', []);

export const mergeTimeZone = () => DateTime.local().zoneName || 'UTC';

export const isResetActive = ({ status }: Pick<PersonResetDto, 'status'>) =>
  status === PersonResetStatus.Running || status === PersonResetStatus.Undoing;

/** A merge past the limit comes back with this reason until the owner says they checked the faces. */
export const needsMergeConfirmation = (error: unknown): boolean =>
  (error as { data?: { reason?: string } } | undefined)?.data?.reason === 'merge-needs-confirmation';

class PersonResets {
  private overview = $state.raw<PersonResetOverviewDto>();
  private closed = $state.raw<string[]>(get(closedResets));
  private watchers = 0;
  private epoch = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private listening = false;

  readonly mergeLimit = $derived(this.overview?.mergeLimit ?? 20);
  private readonly counts = $derived(new Map((this.overview?.merged ?? []).map((entry) => [entry.personId, entry])));
  /** Resets to tell the owner about: under way, stopped, or finished and not closed yet. */
  readonly shown = $derived(
    (this.overview?.resets ?? []).filter(
      (reset) => reset.status !== PersonResetStatus.Undone && !this.closed.includes(this.closedKey(reset)),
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
    const started: PersonResetDto[] = [];
    for (let index = 0; index < dto.ids.length; index += REQUEST_LIMIT) {
      const ids = dto.ids.slice(index, index + REQUEST_LIMIT);
      started.push(...(await resetPeople({ personResetCreateDto: { ...dto, ids, timeZone: mergeTimeZone() } })));
      this.track(started);
    }
    return started;
  }

  /** The Undo of a merge just made. Small and asked for from its own button, so it is not announced when done. */
  async undoMerge(targetId: string, mergedIds: string[]) {
    const started = await resetPeople({
      personResetCreateDto: {
        ids: [targetId],
        mode: PersonResetMode.Merges,
        mergedIds,
        keepTagged: true,
        timeZone: mergeTimeZone(),
      },
    });
    this.close(started);
    this.track(started);
  }

  async undo(resets: PersonResetDto[]) {
    for (const { id } of resets) {
      this.track([await undoPersonReset({ id })]);
    }
  }

  close(resets: PersonResetDto[]) {
    this.closed = [...this.closed, ...resets.map((reset) => this.closedKey(reset))].slice(-500);
    closedResets.set(this.closed);
  }

  /** A reset closed when it was done is shown again if it is undone and that stops partway. */
  private closedKey({ id, status }: PersonResetDto) {
    return status === PersonResetStatus.Failed ? `${id}:failed` : id;
  }

  private track(resets: PersonResetDto[]) {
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
