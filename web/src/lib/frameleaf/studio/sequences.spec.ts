import { describe, expect, it } from 'vitest';
import {
  addSequenceToGraph,
  duplicateSequenceInGraph,
  isEmptyStudioSequenceExport,
  listStudioProjectSequences,
  nextStudioSequenceName,
  removeSequenceFromGraph,
  renameSequenceInGraph,
  setActiveSequenceInGraph,
} from './sequences';

describe('studio sequences helpers (FL-1622)', () => {
  const baseGraph = {
    metadata: { width: 1920, height: 1080, fps: 30 },
    timeline: {
      tracks: [{ id: 'v1', name: 'V1', kind: 'video', items: [] }],
      items: [{ id: 'c1', trackId: 'v1', from: 0, durationInFrames: 90 }],
    },
  };

  it('lists main and manages add, rename, duplicate, switch, and remove', () => {
    const initial = listStudioProjectSequences(baseGraph, 'Main');
    expect(initial.sequences).toHaveLength(1);
    expect(initial.activeSequenceId).toBe('main');

    const added = addSequenceToGraph(baseGraph, 'Teaser');
    let list = listStudioProjectSequences(added.graph, 'Main');
    expect(list.sequences.map((s) => s.name)).toEqual(['Main', 'Teaser']);
    expect(list.activeSequenceId).toBe(added.sequenceId);
    expect(isEmptyStudioSequenceExport(added.graph, 'main')).toBe(false);
    expect(isEmptyStudioSequenceExport(added.graph, added.sequenceId)).toBe(true);

    const renamed = renameSequenceInGraph(added.graph, added.sequenceId, 'Social Cut');
    list = listStudioProjectSequences(renamed, 'Main');
    expect(list.sequences.find((s) => s.id === added.sequenceId)?.name).toBe('Social Cut');

    const dup = duplicateSequenceInGraph(renamed, 'main', 'Director Cut');
    expect(dup).not.toBeNull();
    list = listStudioProjectSequences(dup!.graph, 'Main');
    expect(list.sequences.map((s) => s.name)).toEqual(['Main', 'Social Cut', 'Director Cut']);
    expect(isEmptyStudioSequenceExport(dup!.graph, dup!.sequenceId)).toBe(false);

    const switched = setActiveSequenceInGraph(dup!.graph, 'main');
    expect(listStudioProjectSequences(switched, 'Main').activeSequenceId).toBe('main');

    const removed = removeSequenceFromGraph(switched, added.sequenceId);
    expect(removed).not.toBeNull();
    expect(listStudioProjectSequences(removed!, 'Main').sequences.map((s) => s.name)).toEqual(['Main', 'Director Cut']);

    // Removing the only remaining sequence is refused
    const oneLeft = removeSequenceFromGraph(removed!, dup!.sequenceId)!;
    expect(removeSequenceFromGraph(oneLeft, 'main')).toBeNull();
  });

  it('generates the next unique sequence name', () => {
    const name = nextStudioSequenceName(
      [
        { id: 'main', name: 'Main', isMain: true, clipCount: 0 },
        { id: 's2', name: 'Sequence 2', isMain: false, clipCount: 0 },
      ],
      (n) => `Sequence ${n}`,
    );
    expect(name).toBe('Sequence 3');
  });
});
