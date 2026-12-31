/**
 * Multi-sequence helpers for Frameleaf Studio (FL-1622).
 *
 * A Studio project holds its main timeline (`id: 'main'`) plus zero or more top-level sequences
 * stored in `timeline.compositions` and listed in `timeline.topLevelSequenceIds`.
 */

export interface StudioSequenceTab {
  id: string;
  name: string;
  isMain: boolean;
  fps?: number;
  width?: number;
  height?: number;
  clipCount: number;
}

export interface StudioSequenceList {
  sequences: StudioSequenceTab[];
  activeSequenceId: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** List the main sequence and every top-level sequence tab stored in a Studio project graph. */
export const listStudioProjectSequences = (graph: unknown, fallbackMainName = 'Main'): StudioSequenceList => {
  const root = isRecord(graph) ? graph : null;
  const meta = isRecord(root?.metadata) ? root.metadata : null;
  const timeline = isRecord(root?.timeline) ? root.timeline : null;
  const mainName =
    typeof timeline?.mainSequenceName === 'string' && timeline.mainSequenceName.trim().length > 0
      ? timeline.mainSequenceName.trim()
      : fallbackMainName;
  const mainItems = asArray(timeline?.items);

  const sequences: StudioSequenceTab[] = [
    {
      id: 'main',
      name: mainName,
      isMain: true,
      ...(typeof meta?.fps === 'number' && { fps: meta.fps }),
      ...(typeof meta?.width === 'number' && { width: meta.width }),
      ...(typeof meta?.height === 'number' && { height: meta.height }),
      clipCount: mainItems.length,
    },
  ];

  const tabIds = asArray(timeline?.topLevelSequenceIds).filter((entry): entry is string => typeof entry === 'string');
  const compositions = asArray(timeline?.compositions).filter(isRecord);

  for (const id of tabIds) {
    const comp = compositions.find((entry) => entry.id === id && entry.editorKind !== 'composite-2d');
    if (!comp) {
      continue;
    }
    const name = typeof comp.name === 'string' && comp.name.trim().length > 0 ? comp.name.trim() : id;
    sequences.push({
      id,
      name,
      isMain: false,
      ...(typeof comp.fps === 'number' && { fps: comp.fps }),
      ...(typeof comp.width === 'number' && { width: comp.width }),
      ...(typeof comp.height === 'number' && { height: comp.height }),
      clipCount: asArray(comp.items).length,
    });
  }

  const rawActive = typeof timeline?.activeSequenceId === 'string' ? timeline.activeSequenceId : 'main';
  const activeSequenceId = sequences.some((seq) => seq.id === rawActive) ? rawActive : 'main';

  return { sequences, activeSequenceId };
};

/** Whether the chosen sequence has no clips to export. */
export const isEmptyStudioSequenceExport = (graph: unknown, sequenceId = 'main'): boolean => {
  const root = isRecord(graph) ? graph : null;
  const timeline = isRecord(root?.timeline) ? root.timeline : null;
  if (!timeline) {
    return true;
  }
  if (!sequenceId || sequenceId === 'main') {
    return asArray(timeline.items).length === 0;
  }
  const comp = asArray(timeline.compositions)
    .filter(isRecord)
    .find((entry) => entry.id === sequenceId && entry.editorKind !== 'composite-2d');
  return !comp || asArray(comp.items).length === 0;
};

/** Choose a unique default name like "Sequence 2", "Sequence 3", etc. */
export const nextStudioSequenceName = (
  sequences: readonly StudioSequenceTab[],
  formatName: (number: number) => string,
): string => {
  const taken = new Set(sequences.map((seq) => seq.name.trim().toLowerCase()));
  for (let n = sequences.length + 1; n < sequences.length + 500; n++) {
    const candidate = formatName(n);
    if (!taken.has(candidate.trim().toLowerCase())) {
      return candidate;
    }
  }
  return formatName(sequences.length + 1);
};

const ensureTimelineGraph = (graph: unknown): Record<string, unknown> => {
  const cloned = isRecord(graph) ? (structuredClone(graph) as Record<string, unknown>) : {};
  const meta = isRecord(cloned.metadata) ? cloned.metadata : {};
  if (typeof meta.width !== 'number') {
    meta.width = 1920;
  }
  if (typeof meta.height !== 'number') {
    meta.height = 1080;
  }
  if (typeof meta.fps !== 'number') {
    meta.fps = 30;
  }
  cloned.metadata = meta;
  const timeline = isRecord(cloned.timeline) ? cloned.timeline : {};
  if (!Array.isArray(timeline.tracks)) {
    timeline.tracks = [];
  }
  if (!Array.isArray(timeline.items)) {
    timeline.items = [];
  }
  cloned.timeline = timeline;
  return cloned;
};

const makeId = (): string =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `seq-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

export const addSequenceToGraph = (
  graph: unknown,
  name: string,
): { graph: Record<string, unknown>; sequenceId: string } => {
  const trimmed = name.trim();
  const next = ensureTimelineGraph(graph);
  const meta = next.metadata as Record<string, unknown>;
  const timeline = next.timeline as Record<string, unknown>;
  const id = makeId();
  const composition = {
    id,
    name: trimmed || 'Sequence',
    editorKind: 'sequence',
    fps: Number(meta.fps ?? 30),
    width: Number(meta.width ?? 1920),
    height: Number(meta.height ?? 1080),
    durationInFrames: 0,
    tracks: [
      {
        id: makeId(),
        name: 'V1',
        kind: 'video',
        height: 80,
        locked: false,
        syncLock: true,
        visible: true,
        muted: false,
        solo: false,
        volume: 0,
        order: 0,
        items: [],
      },
      {
        id: makeId(),
        name: 'A1',
        kind: 'audio',
        height: 64,
        locked: false,
        syncLock: true,
        visible: true,
        muted: false,
        solo: false,
        volume: 0,
        order: 1,
        items: [],
      },
    ],
    items: [],
  };
  const compositions = asArray(timeline.compositions);
  const tabIds = asArray(timeline.topLevelSequenceIds).filter((entry): entry is string => typeof entry === 'string');
  timeline.compositions = [...compositions, composition];
  timeline.topLevelSequenceIds = [...tabIds, id];
  timeline.activeSequenceId = id;
  return { graph: next, sequenceId: id };
};

export const setActiveSequenceInGraph = (graph: unknown, sequenceId: string): Record<string, unknown> => {
  const next = ensureTimelineGraph(graph);
  const timeline = next.timeline as Record<string, unknown>;
  if (sequenceId === 'main') {
    delete timeline.activeSequenceId;
  } else {
    const tabIds = asArray(timeline.topLevelSequenceIds).filter((entry): entry is string => typeof entry === 'string');
    if (tabIds.includes(sequenceId)) {
      timeline.activeSequenceId = sequenceId;
    }
  }
  return next;
};

export const renameSequenceInGraph = (graph: unknown, sequenceId: string, name: string): Record<string, unknown> => {
  const trimmed = name.trim();
  const next = ensureTimelineGraph(graph);
  if (!trimmed) {
    return next;
  }
  const timeline = next.timeline as Record<string, unknown>;
  if (sequenceId === 'main') {
    timeline.mainSequenceName = trimmed;
    return next;
  }
  timeline.compositions = asArray(timeline.compositions).map((entry) =>
    isRecord(entry) && entry.id === sequenceId ? { ...entry, name: trimmed } : entry,
  );
  return next;
};

export const duplicateSequenceInGraph = (
  graph: unknown,
  sequenceId: string,
  name?: string,
): { graph: Record<string, unknown>; sequenceId: string } | null => {
  const next = ensureTimelineGraph(graph);
  const meta = next.metadata as Record<string, unknown>;
  const timeline = next.timeline as Record<string, unknown>;
  const compositions = asArray(timeline.compositions).filter(isRecord);
  const tabIds = asArray(timeline.topLevelSequenceIds).filter((entry): entry is string => typeof entry === 'string');

  let source: Record<string, unknown>;
  if (sequenceId === 'main') {
    source = {
      name:
        typeof timeline.mainSequenceName === 'string' && timeline.mainSequenceName.trim()
          ? timeline.mainSequenceName.trim()
          : 'Main',
      fps: Number(meta.fps ?? 30),
      width: Number(meta.width ?? 1920),
      height: Number(meta.height ?? 1080),
      tracks: asArray(timeline.tracks),
      items: asArray(timeline.items),
      transitions: asArray(timeline.transitions),
      keyframes: asArray(timeline.keyframes),
      markers: asArray(timeline.markers),
      inPoint: timeline.inPoint,
      outPoint: timeline.outPoint,
    };
  } else {
    const found = compositions.find((entry) => entry.id === sequenceId && entry.editorKind !== 'composite-2d');
    if (!found || !tabIds.includes(sequenceId)) {
      return null;
    }
    source = found;
  }

  const id = makeId();
  const trackMap = new Map<string, string>();
  const tracks = asArray(source.tracks)
    .filter(isRecord)
    .map((track) => {
      const nextId = makeId();
      trackMap.set(String(track.id), nextId);
      return {
        ...structuredClone(track),
        id: nextId,
        syncLock: (track.syncLock as boolean | undefined) ?? true,
        items: [],
      };
    });
  const itemMap = new Map<string, string>();
  const items: Record<string, unknown>[] = asArray(source.items)
    .filter(isRecord)
    .map((item) => {
      const nextId = makeId();
      itemMap.set(String(item.id), nextId);
      return { ...structuredClone(item), id: nextId, trackId: trackMap.get(String(item.trackId)) ?? item.trackId };
    });
  const transitions = asArray(source.transitions)
    .filter(isRecord)
    .map((tr) => ({
      ...structuredClone(tr),
      id: makeId(),
      trackId: trackMap.get(String(tr.trackId)) ?? tr.trackId,
      ...(tr.leftClipId !== undefined && { leftClipId: itemMap.get(String(tr.leftClipId)) ?? tr.leftClipId }),
      ...(tr.rightClipId !== undefined && { rightClipId: itemMap.get(String(tr.rightClipId)) ?? tr.rightClipId }),
    }));
  const keyframes = asArray(source.keyframes)
    .filter(isRecord)
    .map((entry) => ({ ...structuredClone(entry), itemId: itemMap.get(String(entry.itemId)) ?? entry.itemId }));
  const markers = asArray(source.markers)
    .filter(isRecord)
    .map((marker) => ({ ...structuredClone(marker), id: makeId() }));
  let durationInFrames = 0;

  for (const item of items) {
    durationInFrames = Math.max(durationInFrames, Number(item.from ?? 0) + Number(item.durationInFrames ?? 0));
  }
  const copyName = name?.trim() || `${String(source.name ?? 'Main')} copy`;
  const duplicate = {
    id,
    name: copyName,
    editorKind: 'sequence',
    fps: Number(source.fps ?? meta.fps ?? 30),
    width: Number(source.width ?? meta.width ?? 1920),
    height: Number(source.height ?? meta.height ?? 1080),
    durationInFrames,
    tracks,
    items,
    ...(transitions.length > 0 && { transitions }),
    ...(keyframes.length > 0 && { keyframes }),
    ...(markers.length > 0 && { markers }),
    ...(source.inPoint !== undefined && { inPoint: source.inPoint }),
    ...(source.outPoint !== undefined && { outPoint: source.outPoint }),
  };

  timeline.compositions = [...compositions, duplicate];
  timeline.topLevelSequenceIds = [...tabIds, id];
  timeline.activeSequenceId = id;
  return { graph: next, sequenceId: id };
};

export const removeSequenceFromGraph = (graph: unknown, sequenceId: string): Record<string, unknown> | null => {
  const next = ensureTimelineGraph(graph);
  const meta = next.metadata as Record<string, unknown>;
  const timeline = next.timeline as Record<string, unknown>;
  const compositions = asArray(timeline.compositions).filter(isRecord);
  const tabIds = asArray(timeline.topLevelSequenceIds).filter((entry): entry is string => typeof entry === 'string');

  if (sequenceId === 'main') {
    if (tabIds.length === 0) {
      return null;
    }
    const [promotedId, ...restTabs] = tabIds;
    const promoted = compositions.find((entry) => entry.id === promotedId && entry.editorKind !== 'composite-2d');
    if (!promoted) {
      return null;
    }
    if (typeof promoted.width === 'number') {
      meta.width = promoted.width;
    }
    if (typeof promoted.height === 'number') {
      meta.height = promoted.height;
    }
    if (typeof promoted.fps === 'number') {
      meta.fps = promoted.fps;
    }
    timeline.tracks = asArray(promoted.tracks)
      .filter(isRecord)
      .map((track) => ({
        ...structuredClone(track),
        syncLock: (track.syncLock as boolean | undefined) ?? true,
        items: [],
      }));
    timeline.items = structuredClone(asArray(promoted.items));
    if (asArray(promoted.transitions).length > 0) {
      timeline.transitions = structuredClone(promoted.transitions);
    } else {
      delete timeline.transitions;
    }
    if (asArray(promoted.keyframes).length > 0) {
      timeline.keyframes = structuredClone(promoted.keyframes);
    } else {
      delete timeline.keyframes;
    }
    if (asArray(promoted.markers).length > 0) {
      timeline.markers = structuredClone(promoted.markers);
    } else {
      delete timeline.markers;
    }
    if (promoted.inPoint !== undefined) {
      timeline.inPoint = promoted.inPoint;
    } else {
      delete timeline.inPoint;
    }
    if (promoted.outPoint !== undefined) {
      timeline.outPoint = promoted.outPoint;
    } else {
      delete timeline.outPoint;
    }
    timeline.mainSequenceName = typeof promoted.name === 'string' ? promoted.name : promotedId;
    if (restTabs.length > 0) {
      timeline.topLevelSequenceIds = restTabs;
    } else {
      delete timeline.topLevelSequenceIds;
    }
    const remaining = compositions.filter((entry) => entry.id !== promotedId);
    if (remaining.length > 0) {
      timeline.compositions = remaining;
    } else {
      delete timeline.compositions;
    }
    if (timeline.activeSequenceId === promotedId || timeline.activeSequenceId === 'main') {
      delete timeline.activeSequenceId;
    }
    return next;
  }

  if (!tabIds.includes(sequenceId)) {
    return null;
  }
  const nextTabs = tabIds.filter((id) => id !== sequenceId);
  if (nextTabs.length > 0) {
    timeline.topLevelSequenceIds = nextTabs;
  } else {
    delete timeline.topLevelSequenceIds;
  }
  const remaining = compositions.filter((entry) => entry.id !== sequenceId);
  if (remaining.length > 0) {
    timeline.compositions = remaining;
  } else {
    delete timeline.compositions;
  }
  if (timeline.activeSequenceId === sequenceId) {
    delete timeline.activeSequenceId;
  }
  return next;
};
