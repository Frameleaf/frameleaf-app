import type { Translations } from 'svelte-i18n';
import { memoryOverlineKey } from '$lib/frameleaf/memory-engine';
import { enrichMemory, type EnrichedMemory, type MemoryLike } from '$lib/frameleaf/memory-intelligence';
import {
  isEventStory,
  memoryLocalDay,
  memoryOccasion,
  memoryStoryKind,
  occasionOverlineKey,
  onThisDayYears,
  type MemoryEntry,
  type MemorySections,
} from '$lib/frameleaf/memory-stories';

/*
 * How the 2.0 Memories page (look2/MemoriesPage) groups, names and sorts memories. Nothing here reads anything; the
 * day's sections come from groupMemories, as in the classic look.
 */

/** A memory with what it is about and when its day is. */
export type MemoryRow<M extends MemoryLike = MemoryLike> = EnrichedMemory<M> & MemoryEntry<M>;

export type MemorySort = 'best' | 'date' | 'name' | 'items';

export const memoryRow = <M extends MemoryLike>(entry: MemoryEntry<M>): MemoryRow<M> => ({
  ...enrichMemory(entry.memory),
  ...entry,
});

/** The day a memory is about, for the Date column: "On This Day" is about the latest year it looks back to. */
export const memoryDate = (memory: MemoryLike): string => {
  if (isEventStory(memory)) {
    return memory.data.startDate;
  }
  const day = memoryLocalDay(memory) ?? memory.memoryAt.slice(0, 10);
  const year = onThisDayYears(memory)[0] ?? (memory.data as { year?: number }).year;
  return memoryStoryKind(memory) === 'on_this_day' && year ? `${year}${day.slice(4)}` : day;
};

export const memoryTypeKey = (memory: MemoryLike): Translations => {
  const occasion = memoryOccasion(memory);
  if (occasion) {
    return occasionOverlineKey(occasion);
  }
  const kind = memoryStoryKind(memory);
  return kind === 'on_this_day' ? 'frameleaf_memories_type_on_this_day' : memoryOverlineKey(kind);
};

export const sortMemories = <M extends MemoryLike>(
  rows: MemoryRow<M>[],
  sort: MemorySort,
  ascending: boolean,
  titleOf: (memory: M) => string,
): MemoryRow<M>[] => {
  const compare: Record<MemorySort, (a: MemoryRow<M>, b: MemoryRow<M>) => number> = {
    best: (a, b) => a.importanceScore - b.importanceScore,
    date: (a, b) => memoryDate(a.memory).localeCompare(memoryDate(b.memory)),
    name: (a, b) => titleOf(a.memory).localeCompare(titleOf(b.memory)),
    items: (a, b) => (a.memory.slimAssets?.length ?? 0) - (b.memory.slimAssets?.length ?? 0),
  };
  return [...rows].sort(
    (a, b) => compare[sort](a, b) * (ascending ? 1 : -1) || titleOf(a.memory).localeCompare(titleOf(b.memory)),
  );
};

/**
 * The Everyday page: one memory leads it, and none is listed twice. Today's first memory leads, else the best of the
 * earlier ones, else the next to come. `keep` is the one already on the cover: marking another as a favorite changes
 * the order, but must not swap the cover under someone's hands. It gives way to a memory of today, which can arrive late.
 */
export const memoryRows = <M extends MemoryLike>(
  sections: MemorySections<M>,
  movies: { memory: M }[],
  keep?: string,
) => {
  const today = sections.today.map((entry) => memoryRow(entry));
  const upcoming = sections.upcoming.map((entry) => memoryRow(entry));
  const earlier = sections.earlier.map((entry) => memoryRow(entry));
  const all = [...today, ...upcoming, ...earlier];
  const best = [...earlier].sort((a, b) => b.importanceScore - a.importanceScore);
  const leads =
    [today, best, upcoming]
      .map((rows) => rows.filter(({ coverIds }) => coverIds.length > 0))
      .find(({ length }) => length > 0) ?? [];
  const lead = leads.find(({ memory }) => memory.id === keep) ?? leads.at(0);
  const seen = new Set([lead?.memory.id]);
  const take = (rows: MemoryRow<M>[]) => rows.filter(({ memory }) => !seen.has(memory.id) && seen.add(memory.id));
  const byId = new Map(all.map((row) => [row.memory.id, row]));
  return {
    lead,
    all,
    today: take(today),
    movies: take(movies.flatMap(({ memory }) => byId.get(memory.id) ?? [])),
    upcoming: take(upcoming),
    earlier: take(earlier),
  };
};
