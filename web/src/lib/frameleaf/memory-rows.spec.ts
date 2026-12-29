import type { MemoryResponseDto } from '@frameleaf/sdk';
import { memoryDate, memoryRow, memoryRows, sortMemories } from '$lib/frameleaf/memory-rows';
import { groupMemories } from '$lib/frameleaf/memory-stories';

const memory = (id: string, change: object = {}) =>
  ({
    id,
    type: 'on_this_day',
    data: { year: 2020 },
    memoryAt: '2026-09-24T00:00:00.000Z',
    showAt: '2026-09-24T00:00:00.000Z',
    hideAt: '2026-09-24T23:59:59.999Z',
    isSaved: false,
    title: id,
    importanceScore: 50,
    assets: [],
    slimAssets: [{ id: `${id}-1` }],
    ...change,
  }) as unknown as MemoryResponseDto;
const trip = (id: string, startDate: string, change: object = {}) =>
  memory(id, {
    type: 'event_story',
    data: { kind: 'event_story', startDate, endDate: startDate, year: Number(startDate.slice(0, 4)), dayCount: 2 },
    ...change,
  });
const ids = (rows: { memory: { id: string } }[]) => rows.map((row) => row.memory.id);

describe('memory rows (FL-2489)', () => {
  const day = memory('day');
  const also = memory('also');
  const soon = memory('soon', { showAt: '2026-09-27T00:00:00.000Z', hideAt: '2026-09-27T23:59:59.999Z' });
  const banff = trip('banff', '2024-07-01', { importanceScore: 70 });
  const lima = trip('lima', '2023-02-01', { importanceScore: 90 });
  const sections = groupMemories([day, also, soon, banff, lima], { today: '2026-09-24' });

  it('leads with today and lists nothing twice', () => {
    const rows = memoryRows(sections, [{ memory: lima }]);
    expect(rows.lead?.memory.id).toBe('day');
    expect(ids(rows.today)).toEqual(['also']);
    expect(ids(rows.movies)).toEqual(['lima']);
    expect(ids(rows.upcoming)).toEqual(['soon']);
    expect(ids(rows.earlier)).toEqual(['banff']);
  });

  it('leads with the best earlier memory on a quiet day, and keeps the one on the cover', () => {
    const quiet = groupMemories([banff, lima], { today: '2026-09-24' });
    expect(memoryRows(quiet, []).lead?.memory.id).toBe('lima');
    expect(memoryRows(quiet, [], 'banff').lead?.memory.id).toBe('banff');
    expect(memoryRows(quiet, [], 'gone').lead?.memory.id).toBe('lima');
    expect(memoryRows(groupMemories([], { today: '2026-09-24' }), []).lead).toBeUndefined();
  });

  it('gives way to a memory of today that arrives late, and to one with a picture', () => {
    expect(memoryRows(sections, [], 'banff').lead?.memory.id).toBe('day');
    expect(memoryRows(sections, [], 'also').lead?.memory.id).toBe('also');
    const bare = groupMemories([memory('bare', { slimAssets: [] }), banff], { today: '2026-09-24' });
    expect(memoryRows(bare, [], 'bare').lead?.memory.id).toBe('banff');
  });

  it('sorts by score, date, name and items', () => {
    const rows = [day, banff, lima].map((entry) => memoryRow({ memory: entry }));
    const by = (sort: 'best' | 'date' | 'name' | 'items', ascending: boolean) =>
      ids(sortMemories(rows, sort, ascending, ({ id }) => id));
    expect(by('best', false)).toEqual(['lima', 'banff', 'day']);
    expect(by('date', false)).toEqual(['banff', 'lima', 'day']);
    expect(by('name', true)).toEqual(['banff', 'day', 'lima']);
    expect(memoryDate(day)).toBe('2020-09-24');
  });
});
