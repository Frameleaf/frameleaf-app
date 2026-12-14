import { QueueName, type QueueResponseDto } from '@frameleaf/sdk';
import type { Translations } from 'svelte-i18n';
import { JOB_QUEUES, jobQueue } from '$lib/frameleaf/job-queues';

/**
 * FL-2108: the one answer to "how is the background work going?". Activity, the top bar, Overview, Library care,
 * Search & intelligence and Background work all read it here, so one page can't call paused work finished, running
 * or "everything is paused" while another says otherwise.
 */
export type WorkFact = {
  name: QueueName;
  /** Somebody paused it, so nothing new of it starts until they resume. */
  isPaused: boolean;
  active: number;
  /** Everything still to do, what is running included. */
  left: number;
};

export type WorkStatus = {
  /**
   * `all-paused` only when every kind of work that can be paused is; `paused` when all that is left waits on a
   * pause; `running` and `waiting` speak of work that is not paused.
   */
  state: 'all-paused' | 'running' | 'waiting' | 'paused' | 'idle';
  /** The paused kinds with work waiting. */
  paused: QueueName[];
  pausedLeft: number;
  /** What is left that no pause holds. */
  left: number;
};

export const workStatus = (facts: readonly WorkFact[], allPaused = false): WorkStatus => {
  const held = facts.filter((fact) => fact.isPaused && fact.left > 0);
  const moving = facts.filter((fact) => !fact.isPaused && fact.left > 0);
  const total = (rows: readonly WorkFact[]) => rows.reduce((sum, { left }) => sum + left, 0);
  return {
    state: allPaused
      ? 'all-paused'
      : moving.some(({ active }) => active > 0)
        ? 'running'
        : moving.length > 0
          ? 'waiting'
          : held.length > 0
            ? 'paused'
            : 'idle',
    paused: held.map(({ name }) => name),
    pausedLeft: total(held),
    left: total(moving),
  };
};

/** Items a queue still has to do: running, waiting, held by a pause, or due again in a few minutes (a retry). */
export const queueLeft = ({ statistics }: Pick<QueueResponseDto, 'statistics'>) =>
  statistics.active + statistics.waiting + statistics.paused + statistics.delayed;

/** A queue only the server pauses (Housekeeping) still has its backlog to work through. */
const isHeld = ({ name, isPaused }: Pick<QueueResponseDto, 'name' | 'isPaused'>) =>
  isPaused && !!jobQueue(name)?.canPause;

/** The queues' own counts (`GET /queues`), all of them or only the ones `names` lists. */
export const queueFacts = (queues: readonly QueueResponseDto[], names?: readonly QueueName[]): WorkFact[] =>
  queues
    .filter(({ name }) => !names || names.includes(name))
    .map((queue) => ({
      name: queue.name,
      isPaused: isHeld(queue),
      active: queue.statistics.active,
      left: queueLeft(queue),
    }));

/** Activity's cards, which list only kinds with work in them: whether all are paused is the server's to say. */
export const cardFacts = (
  cards: readonly { queueName: QueueName; stage: string; running: number; waiting: number }[],
): WorkFact[] =>
  cards.map((card) => ({
    name: card.queueName,
    isPaused: card.stage === 'paused',
    active: card.running,
    left: card.running + card.waiting,
  }));

export const isAllPaused = (queues: readonly Pick<QueueResponseDto, 'name' | 'isPaused'>[]) => {
  const paused = new Set(queues.filter(({ isPaused }) => isPaused).map(({ name }) => name));
  return JOB_QUEUES.every((queue) => !queue.canPause || paused.has(queue.name));
};

type Phrase = { key: Translations; values?: Record<string, string | number> };

/** Past this many, the title says how many kinds are paused instead of naming each. */
const MOST_NAMED = 3;

/** "Background work is paused" when all of it is, else what is: "Visual search and Finding faces are paused". */
export const pausedTitle = (
  { paused, allPaused }: { paused: readonly QueueName[]; allPaused: boolean },
  say: { words: (phrase: Phrase) => string; list: (names: string[]) => string },
): Phrase => {
  // work that is no task of its own (a held import) has no name here
  const names = paused.flatMap((name) => {
    const key = name === QueueName.SmartSearch ? 'feature_search' : jobQueue(name)?.key;
    return key ? [say.words({ key: `frameleaf_work_${key}` as Translations })] : [];
  });
  if (allPaused || names.length === 0) {
    return { key: allPaused ? 'frameleaf_bgwork_all_paused' : 'frameleaf_bgwork_state_paused' };
  }
  return names.length > MOST_NAMED
    ? { key: 'frameleaf_bgwork_paused', values: { count: names.length, name: names[0] } }
    : { key: 'frameleaf_bgwork_some_paused', values: { count: names.length, names: say.list(names) } };
};
