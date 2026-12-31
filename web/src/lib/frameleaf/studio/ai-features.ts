const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const collectItems = (graph: unknown): Array<Record<string, unknown>> => {
  const root = asRecord(graph);
  const timeline = asRecord(root.timeline ?? root);
  const items: Array<Record<string, unknown>> = Array.from(asArray(timeline.items), (item) => asRecord(item));
  for (const track of asArray(timeline.tracks)) {
    for (const item of asArray(asRecord(track).items)) {
      items.push(asRecord(item));
    }
  }
  const visited = new Set<string>();
  const visitCompositions = (compositions: unknown) => {
    for (const comp of asArray(compositions)) {
      const rec = asRecord(comp);
      const id = typeof rec.id === 'string' ? rec.id : '';
      if (id && visited.has(id)) {
        continue;
      }
      if (id) {
        visited.add(id);
      }
      for (const item of asArray(rec.items)) {
        items.push(asRecord(item));
      }
      for (const track of asArray(rec.tracks)) {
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

/**
 * Client-side mirror of `detectStudioAiFeatures`: returns true when the Studio project graph
 * uses AI features (MusicGen / AI audio, subject cut-out, voice clean-up, or AI restoration)
 * so the Export dialog defaults "Add content credentials" on for AI outputs.
 */
export const studioGraphUsesAi = (graph: unknown): boolean => {
  if (!graph || typeof graph !== 'object') {
    return false;
  }
  for (const item of collectItems(graph)) {
    if (
      item.muted !== true &&
      (item.source === 'musicgen' || item.producer === 'musicgen' || item.producer === 'tts')
    ) {
      return true;
    }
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
      if (rec.enabled === false) {
        continue;
      }
      const kind = String(rec.type ?? rec.kind ?? rec.id ?? '').toLowerCase();
      if (['cutout', 'subject-cutout', 'background-removal'].includes(kind)) {
        return true;
      }
    }
    const vc = asRecord(item.voiceCleanup);
    if (vc.enabled !== false && (vc.original || vc.cleanedStart !== undefined || vc.enabled === true)) {
      return true;
    }
    if (typeof item.restorationId === 'string' && item.restorationId.trim().length > 0) {
      return true;
    }
  }
  return false;
};
