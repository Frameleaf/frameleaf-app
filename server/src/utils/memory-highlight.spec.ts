import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MEMORY_HIGHLIGHT_MAX_SLOT_SECONDS,
  MEMORY_HIGHLIGHT_MIN_SLOT_SECONDS,
  MemoryHighlightAudio,
  MemoryHighlightItem,
  buildMemoryHighlightGraph,
  pickMemoryHighlight,
} from 'src/utils/memory-highlight.js';
import { isEmptyStudioExport } from 'src/utils/studio-project.js';
import { extractStudioResourceReferences } from 'src/utils/studio-resources.js';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const schema = JSON.parse(readFileSync(join(repoRoot, 'studio', 'graph-schema-v1.json'), 'utf8'));
// A variable path keeps the protocol's own checker out of type-checking.
const protocolPath = join(repoRoot, 'studio', 'tools', 'graph-protocol.mjs');
const loadProtocol = (): Promise<{ validate: (schema: unknown, value: unknown) => string[] }> => import(protocolPath);

const id = (index: number) => `0198a1c2-0000-7000-8000-${String(index).padStart(12, '0')}`;

const item = (index: number, type: 'IMAGE' | 'VIDEO', media: Partial<MemoryHighlightItem['media']>) => ({
  asset: {
    id: id(index),
    type,
    fileName: `${index}`,
    takenAt: '2026-07-01T10:00:00.000Z',
    isFavorite: false,
    rating: null,
    durationSeconds: media.durationSeconds ?? null,
    bestScore: null,
    bestFrameSeconds: null,
    faceCount: 0,
    embedding: null,
  },
  media: {
    fileName: `${index}`,
    width: 4000,
    height: 3000,
    fps: 0,
    durationSeconds: 0,
    frameCount: null,
    hasAudio: false,
    ...media,
  },
});
const photo = (index: number, media: Partial<MemoryHighlightItem['media']> = {}) => item(index, 'IMAGE', media);
const video = (index: number, durationSeconds: number, media: Partial<MemoryHighlightItem['media']> = {}) =>
  item(index, 'VIDEO', { width: 1920, height: 1080, fps: 30, durationSeconds, hasAudio: true, ...media });

const build = (options: Partial<Parameters<typeof buildMemoryHighlightGraph>[0]> = {}) =>
  buildMemoryHighlightGraph({
    title: 'Lake trip',
    items: [photo(1), photo(2), photo(3)],
    slot: 5,
    resolution: '1080p',
    audio: MemoryHighlightAudio.Original,
    seed: 'memory-highlight:1',
    now: 1_761_480_000_000,
    ...options,
  });

type Graph = ReturnType<typeof build>;
const ofType = (graph: Graph, ...types: string[]) => graph.timeline.items.filter((entry) => types.includes(entry.type));
const shots = (graph: Graph) => ofType(graph, 'image', 'video');

describe('pickMemoryHighlight', () => {
  it('keeps the order and gives every item the longest slot when there is room', () => {
    expect(pickMemoryHighlight(['a', 'b', 'c'], 60)).toEqual({
      slot: MEMORY_HIGHLIGHT_MAX_SLOT_SECONDS,
      picked: ['a', 'b', 'c'],
    });
  });

  it('picks evenly across the whole memory when there are too many', () => {
    const { slot, picked } = pickMemoryHighlight(
      Array.from({ length: 100 }, (_, index) => index),
      30,
    );
    expect(slot).toBe(MEMORY_HIGHLIGHT_MIN_SLOT_SECONDS);
    expect(picked).toHaveLength(15);
    expect(picked[0]).toBe(0);
    expect(picked.at(-1)).toBe(99);
  });

  it('refuses a memory with nothing to show', () => {
    expect(() => pickMemoryHighlight([], 30)).toThrow();
  });
});

describe('buildMemoryHighlightGraph', () => {
  it.each([
    ['photos only', [photo(1), photo(2)], {}],
    ['videos only', [video(1, 20), video(2, 4)], {}],
    ['an hour-long video', [video(1, 4 * 3600 + 0.5), photo(2)], {}],
    ['a video shorter than a second', [video(1, 0.4), photo(2)], {}],
    [
      'portrait and landscape',
      [photo(1, { width: 3000, height: 4000 }), video(2, 9, { width: 1080, height: 1920 })],
      {},
    ],
    ['one photo', [photo(1)], {}],
    ['no sound', [video(1, 20), photo(2)], { audio: MemoryHighlightAudio.Silent }],
    ['2160p', [video(1, 20), photo(2)], { resolution: '2160p' }],
    ['720p', [video(1, 20), photo(2)], { resolution: '720p' }],
  ])('is a valid Studio project with something on its timeline: %s', async (_, items, options) => {
    const graph = build({ items, ...options });
    const { validate } = await loadProtocol();
    expect(validate(schema, graph)).toEqual([]);
    expect(isEmptyStudioExport(graph)).toBe(false);
    let from = 0;
    for (const shot of shots(graph)) {
      expect(shot.from).toBe(from);
      from += shot.durationInFrames;
      if (shot.type === 'video') {
        expect(shot.sourceStart as number).toBeGreaterThanOrEqual(0);
        expect(shot.sourceEnd as number).toBeLessThanOrEqual(shot.sourceDuration as number);
      }
    }
    expect(graph.duration).toBeCloseTo(from / 30, 3);
  });

  it('plays the items in order for their slots, a video no longer than it is, dissolving at the cuts', () => {
    const graph = build({ items: [photo(1), video(2, 2.4), video(3, 7200)] });
    expect(shots(graph).map((shot) => [shot.type, shot.mediaId, shot.from, shot.durationInFrames])).toEqual([
      ['image', id(1), 0, 150],
      ['video', id(2), 150, 60],
      ['video', id(3), 210, 150],
    ]);
    // A long video is shown from its beginning, half a second in so that the cut can dissolve.
    expect(shots(graph)[2]).toMatchObject({ sourceStart: 15, sourceEnd: 165, sourceDuration: 216_000 });
    expect(graph.timeline.transitions).toHaveLength(2);
    expect(graph.timeline.keyframes).toHaveLength(1);
    expect(graph.timeline.markers).toBeUndefined();
  });

  it("has the project's size of the chosen resolution, and a title as large on every one", () => {
    const sizes = ['720p', '1080p', '1440p', '2160p'].map((resolution) => {
      const { metadata, timeline } = build({ resolution });
      return [metadata.width, metadata.height, timeline.items.find(({ type }) => type === 'text')!.fontSize];
    });
    expect(sizes).toEqual([
      [1280, 720, 51],
      [1920, 1080, 76],
      [2560, 1440, 101],
      [3840, 2160, 152],
    ]);
    expect(build().timeline.items.find(({ type }) => type === 'text')).toMatchObject({ text: 'Lake trip' });
  });

  it('fits portrait items inside the frame without stretching them', () => {
    const graph = build({ items: [photo(1, { width: 3000, height: 4000 })] });
    expect(shots(graph)[0].transform).toMatchObject({ width: 810, height: 1080 });
  });

  it("carries each video's own sound at its own loudness, unless the owner chose no sound", () => {
    const items = [video(1, 30), video(2, 30, { hasAudio: false }), photo(3)];
    const original = build({ items });
    const [first] = shots(original);
    expect(ofType(original, 'audio')).toEqual([
      expect.objectContaining({ mediaId: id(1), volume: 0, linkedGroupId: first.linkedGroupId, from: 0 }),
    ]);
    expect(first).not.toHaveProperty('muted');

    const silent = build({ items, audio: MemoryHighlightAudio.Silent });
    expect(ofType(silent, 'audio')).toEqual([]);
    for (const shot of ofType(silent, 'video')) {
      expect(shot).toMatchObject({ muted: true, embeddedAudioMuted: true });
      expect(shot).not.toHaveProperty('linkedGroupId');
    }
  });

  it('references only the library assets it was given, nothing a resolver would refuse', () => {
    const extraction = extractStudioResourceReferences(build({ items: [video(1, 10), photo(2)] }));
    expect(extraction.violations).toEqual([]);
    expect(
      extraction.references
        .filter((ref) => ref.kind === 'library-asset')
        .map((ref) => ref.id)
        .toSorted(),
    ).toEqual([id(1), id(2)]);
  });
});
