import type { StudioRenderEvidence } from './host-contract';
import { evaluateStudioRender, type StudioRenderSettings } from './render-output';

/**
 * FL-2511: a machine-learning container from before this release, on a computer without a graphics card,
 * refuses every effect and draws these transitions black. A current one draws all of them, with or without
 * a card, so this list is history and never grows. The worker's own copy was `GPU_TRANSITIONS` in
 * `studio/tools/bundled-worker-recipe.mjs`.
 */
const BLACK_TRANSITIONS: ReadonlySet<unknown> = new Set([
  'fade',
  'wipe',
  'slide',
  'flip',
  'clockWipe',
  'iris',
  'dissolve',
  'additiveDissolve',
  'blurDissolve',
  'dipToColorDissolve',
  'nonAdditiveDissolve',
  'smoothCut',
  'sparkles',
  'glitch',
  'pixelate',
  'chromatic',
  'radialBlur',
  'liquidDistort',
  'lensWarpZoom',
  'lightLeakBurn',
  'filmGateSlip',
  'filmDissolve',
  'crossZoom',
  'cubeSpin',
  'pagePeel',
]);

type Timeline = {
  items?: { effects?: { enabled?: boolean }[] }[];
  transitions?: { presentation?: unknown }[];
  compositions?: Timeline[];
};

const list = <T>(value: T[] | undefined): T[] => (Array.isArray(value) ? value : []);

const needsCurrentWorker = (timeline: Timeline | undefined): boolean =>
  !!timeline &&
  (list(timeline.items).some((item) => list(item?.effects).some((effect) => effect?.enabled !== false)) ||
    list(timeline.transitions).some((transition) => BLACK_TRANSITIONS.has(transition?.presentation)) ||
    list(timeline.compositions).some((composition) => needsCurrentWorker(composition)));

/** Whether the film uses something that every computer which could make this output is too old to draw. */
export const isBeyondOutdatedWorker = (
  graph: unknown,
  evidence: readonly StudioRenderEvidence[],
  destination: string,
  settings: StudioRenderSettings,
): boolean => {
  const current = evidence.map((row) => ({
    ...row,
    candidates: row.candidates?.filter((candidate) => candidate.limitedDrawing !== true),
  }));
  return (
    needsCurrentWorker((graph as { timeline?: Timeline } | null)?.timeline) &&
    evaluateStudioRender(evidence, destination, settings).supported &&
    !evaluateStudioRender(current, destination, settings).supported
  );
};
