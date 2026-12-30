export type StudioAiFeature = 'musicgen' | 'cutout' | 'voice-cleanup' | 'restoration';

export type StudioAiFeatureDetection = {
  usedAi: boolean;
  features: StudioAiFeature[];
  description: string | null;
};

type GeneratedResourceRef = {
  id: string;
  producer: string;
};

type ManifestEntryRef = {
  restorationId?: string | null;
  key?: string;
};

const FEATURE_LABELS: Record<StudioAiFeature, string> = {
  musicgen: 'AI music',
  cutout: 'subject cut-out',
  'voice-cleanup': 'voice clean-up',
  restoration: 'AI restoration',
};

const AI_AUDIO_PRODUCERS = new Set(['musicgen', 'tts']);
const AI_CUTOUT_PRODUCERS = new Set(['cutout', 'subject-cutout']);
const AI_VOICE_PRODUCERS = new Set(['voice-cleanup', 'voice_cleanup']);

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const collectGraphItems = (graph: unknown): Array<Record<string, unknown>> => {
  const root = asRecord(graph);
  const timeline = asRecord(root.timeline ?? root);
  const items: Array<Record<string, unknown>> = [];

  for (const item of asArray(timeline.items)) {
    items.push(asRecord(item));
  }

  for (const track of asArray(timeline.tracks)) {
    for (const item of asArray(asRecord(track).items)) {
      items.push(asRecord(item));
    }
  }

  const visitedComps = new Set<string>();
  const visitCompositions = (compositions: unknown) => {
    for (const comp of asArray(compositions)) {
      const record = asRecord(comp);
      const id = typeof record.id === 'string' ? record.id : '';
      if (id && visitedComps.has(id)) continue;
      if (id) visitedComps.add(id);
      for (const item of asArray(record.items)) {
        items.push(asRecord(item));
      }
      for (const track of asArray(record.tracks)) {
        for (const item of asArray(asRecord(track).items)) {
          items.push(asRecord(item));
        }
      }
    }
  };
  visitCompositions(timeline.compositions);
  visitCompositions(root.compositions);

  return items;
};

const itemHasCutout = (item: Record<string, unknown>): boolean => {
  if (typeof item.cutoutId === 'string' && item.cutoutId.trim().length > 0) {
    return true;
  }
  const cutout = asRecord(item.cutout ?? item.subjectCutout);
  if (
    cutout.enabled === true ||
    (typeof cutout.id === 'string' && cutout.id.trim().length > 0) ||
    (typeof cutout.cutoutId === 'string' && cutout.cutoutId.trim().length > 0) ||
    (typeof cutout.matteId === 'string' && cutout.matteId.trim().length > 0) ||
    (typeof cutout.background === 'string' && cutout.background !== 'keep' && cutout.background !== 'none')
  ) {
    return true;
  }
  for (const effect of asArray(item.effects)) {
    const rec = asRecord(effect);
    if (rec.enabled === false) continue;
    const kind = String(rec.type ?? rec.kind ?? rec.id ?? '').toLowerCase();
    if (kind === 'cutout' || kind === 'subject-cutout' || kind === 'background-removal') {
      return true;
    }
  }
  return false;
};

const itemHasVoiceCleanup = (item: Record<string, unknown>): boolean => {
  const vc = item.voiceCleanup;
  if (!vc || typeof vc !== 'object') {
    return false;
  }
  const record = asRecord(vc);
  if (record.enabled === false) {
    return false;
  }
  return Boolean(record.original || record.cleanedStart !== undefined || record.enabled === true);
};

const itemHasMusicGen = (
  item: Record<string, unknown>,
  generatedProducers: Map<string, string>,
): boolean => {
  if (item.muted === true) {
    return false;
  }
  if (item.source === 'musicgen' || item.producer === 'musicgen' || item.producer === 'tts') {
    return true;
  }
  for (const key of ['generatedId', 'mediaId', 'musicId', 'assetId'] as const) {
    const id = item[key];
    if (typeof id === 'string') {
      const producer = generatedProducers.get(id);
      if (producer && AI_AUDIO_PRODUCERS.has(producer)) {
        return true;
      }
    }
  }
  return false;
};

const itemHasRestoration = (item: Record<string, unknown>): boolean =>
  typeof item.restorationId === 'string' && item.restorationId.trim().length > 0;

/**
 * Inspects a Studio project's timeline graph, generated resources, and resolved manifest entries
 * to determine whether the export used AI features (MusicGen, cut-out, voice clean-up, restoration).
 * Plain cuts return `usedAi: false` and are not signed.
 */
export const detectStudioAiFeatures = (input: {
  graph: unknown;
  generated?: ReadonlyArray<GeneratedResourceRef>;
  manifestEntries?: ReadonlyArray<ManifestEntryRef>;
}): StudioAiFeatureDetection => {
  const found = new Set<StudioAiFeature>();
  const generatedProducers = new Map<string, string>();

  for (const resource of input.generated ?? []) {
    generatedProducers.set(resource.id, resource.producer);
  }

  const items = collectGraphItems(input.graph);
  const referencedIds = new Set<string>();

  for (const item of items) {
    for (const key of ['generatedId', 'mediaId', 'musicId', 'assetId', 'cutoutId'] as const) {
      const value = item[key];
      if (typeof value === 'string') {
        referencedIds.add(value);
      }
    }
    if (itemHasMusicGen(item, generatedProducers)) {
      found.add('musicgen');
    }
    if (itemHasCutout(item)) {
      found.add('cutout');
    }
    if (itemHasVoiceCleanup(item)) {
      found.add('voice-cleanup');
    }
    if (itemHasRestoration(item)) {
      found.add('restoration');
    }
  }

  // Check generated resources referenced by resolved manifest entries or clips.
  for (const entry of input.manifestEntries ?? []) {
    if (entry.restorationId) {
      found.add('restoration');
    }
    if (entry.key?.startsWith('generated:')) {
      const id = entry.key.slice('generated:'.length);
      const producer = generatedProducers.get(id);
      if (producer && AI_AUDIO_PRODUCERS.has(producer)) found.add('musicgen');
      if (producer && AI_CUTOUT_PRODUCERS.has(producer)) found.add('cutout');
      if (producer && AI_VOICE_PRODUCERS.has(producer)) found.add('voice-cleanup');
    }
  }

  for (const id of referencedIds) {
    const producer = generatedProducers.get(id);
    if (!producer) continue;
    if (AI_AUDIO_PRODUCERS.has(producer)) found.add('musicgen');
    if (AI_CUTOUT_PRODUCERS.has(producer)) found.add('cutout');
    if (AI_VOICE_PRODUCERS.has(producer)) found.add('voice-cleanup');
  }

  const features = [...found];
  if (features.length === 0) {
    return { usedAi: false, features: [], description: null };
  }

  const labels = features.map((feature) => FEATURE_LABELS[feature]);
  return {
    usedAi: true,
    features,
    description: `Studio export with ${labels.join(', ')}`,
  };
};
