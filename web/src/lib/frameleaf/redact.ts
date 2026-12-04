/**
 * FL-828: the Redact brush. Redact is a Clean Up operation (`method: 'redact'`) the server renders
 * after and before every other Clean Up operation, with a hard edge (renderer `frameleaf-develop/6`,
 * docs/docs/features/develop-recipe-protocol.md). The editor shows only the Redact operations; every
 * other Clean Up operation, and every field it doesn't know, travels unchanged in the recipe.
 *
 * Strokes are in original-image coordinates: `[x, y]` fractions of the original, and a radius as a
 * fraction of its shorter side.
 */

export const REDACT_STYLES = ['blur', 'pixelate', 'solid'] as const;
export type RedactStyle = (typeof REDACT_STYLES)[number];

export type RedactStroke = { points: [number, number][]; radius: number };

export type EditorRedaction = {
  id: string;
  style: RedactStyle;
  strength: number;
  enabled: boolean;
  /** Painted strokes; empty when the operation covers a `region` drawn elsewhere (kept in the recipe). */
  strokes: RedactStroke[];
};

/** Server limits (`develop-values.ts`). */
export const CLEANUP_MAX = 32;
export const STROKES_MAX = 64;
export const STROKE_POINTS_MAX = 512;
export const RECIPE_POINTS_MAX = 4096;

export const REDACT_DEFAULT_STRENGTH = 50;
export const REDACT_DEFAULT_RADIUS = 0.03;
export const REDACT_RADIUS_RANGE = [0.01, 0.08] as const;

type RawOp = Record<string, unknown>;

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const finite = (value: unknown, fallback: number) =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;
const round = (value: number) => Math.round(value * 100_000) / 100_000;
const isRedact = (op: unknown): op is RawOp =>
  !!op && typeof op === 'object' && (op as RawOp).method === 'redact' && typeof (op as RawOp).id === 'string';

function normalizeStroke(candidate: unknown): RedactStroke | undefined {
  const value = candidate as Partial<RedactStroke> | null;
  if (!value || typeof value !== 'object' || !Array.isArray(value.points)) {
    return undefined;
  }
  const points = value.points
    .filter((point) => Array.isArray(point) && point.length === 2)
    .slice(0, STROKE_POINTS_MAX)
    .map(([x, y]) => [round(clamp(finite(x, 0), 0, 1)), round(clamp(finite(y, 0), 0, 1))] as [number, number]);
  return points.length > 0
    ? { points, radius: round(clamp(finite(value.radius, REDACT_DEFAULT_RADIUS), 0.001, 0.5)) }
    : undefined;
}

/** The Redact operations of a recipe's `cleanup` array, as the editor shows them. */
export function normalizeRedactions(candidate: unknown): EditorRedaction[] {
  if (!Array.isArray(candidate)) {
    return [];
  }
  const seen = new Set<string>();
  const result: EditorRedaction[] = [];
  for (const op of candidate) {
    if (!isRedact(op)) {
      continue;
    }
    const id = (op.id as string).trim().slice(0, 40);
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    result.push({
      id,
      style: REDACT_STYLES.includes(op.style as RedactStyle) ? (op.style as RedactStyle) : 'blur',
      strength: Math.round(clamp(finite(op.strength, REDACT_DEFAULT_STRENGTH), 1, 100)),
      enabled: op.enabled !== false,
      strokes: (Array.isArray(op.strokes) ? op.strokes : [])
        .map((stroke) => normalizeStroke(stroke))
        .filter((stroke): stroke is RedactStroke => !!stroke)
        .slice(0, STROKES_MAX),
    });
  }
  return result;
}

/**
 * The `cleanup` array to send: every operation the editor doesn't show, unchanged and in order, then
 * the Redact operations. A Redact operation keeps the fields the editor doesn't know (matched by
 * id); one the person removed goes. `undefined` when there was no cleanup and there still is none.
 */
export function redactionsToCleanup(raw: unknown, redactions: EditorRedaction[]): RawOp[] | undefined {
  const stored = Array.isArray(raw) ? (raw as RawOp[]) : [];
  const byId = new Map(stored.filter((op) => isRedact(op)).map((op) => [(op.id as string).trim(), op]));
  const others = stored.filter((op) => !isRedact(op));
  const ops = redactions.flatMap((redaction) => {
    const previous = byId.get(redaction.id);
    if (!previous && redaction.strokes.length === 0) {
      return [];
    }
    return [
      {
        ...previous,
        id: redaction.id,
        method: 'redact',
        enabled: redaction.enabled,
        style: redaction.style,
        strength: redaction.strength,
        // an operation drawn as a region elsewhere keeps its region and gets no strokes
        ...(redaction.strokes.length > 0 && {
          strokes: redaction.strokes.map((stroke) => ({ ...stroke, erase: false })),
        }),
      },
    ];
  });
  return ops.length === 0 && !Array.isArray(raw) ? undefined : [...others, ...ops];
}

/** Stroke points a recipe already holds, masks and Clean Up together (the server allows 4,096). */
export function recipeStrokePoints(recipe: { masks?: unknown; cleanup?: unknown }): number {
  let total = 0;
  for (const list of [recipe.masks, recipe.cleanup]) {
    for (const item of Array.isArray(list) ? list : []) {
      for (const stroke of Array.isArray((item as RawOp)?.strokes) ? ((item as RawOp).strokes as unknown[]) : []) {
        const points = (stroke as RawOp)?.points;
        total += Array.isArray(points) ? points.length : 0;
      }
    }
  }
  return total;
}

/**
 * Adds a painted stroke with the chosen style and strength: to the last Redact operation when it has
 * the same ones and room, otherwise as a new operation. `null` when the recipe has no room left.
 */
export function addRedactStroke(
  redactions: EditorRedaction[],
  stroke: RedactStroke,
  options: { style: RedactStyle; strength: number; otherCleanup: number; points: number; newId: () => string },
): EditorRedaction[] | null {
  if (stroke.points.length === 0 || options.points + stroke.points.length > RECIPE_POINTS_MAX) {
    return null;
  }
  const last = redactions.at(-1);
  if (
    last &&
    last.enabled &&
    last.style === options.style &&
    last.strength === options.strength &&
    last.strokes.length > 0 &&
    last.strokes.length < STROKES_MAX
  ) {
    return [...redactions.slice(0, -1), { ...last, strokes: [...last.strokes, stroke] }];
  }
  if (options.otherCleanup + redactions.length >= CLEANUP_MAX) {
    return null;
  }
  return [
    ...redactions,
    { id: options.newId(), style: options.style, strength: options.strength, enabled: true, strokes: [stroke] },
  ];
}

/** Removes the last painted stroke (and its operation when it was the only one). */
export function undoRedactStroke(redactions: EditorRedaction[]): EditorRedaction[] {
  for (let index = redactions.length - 1; index >= 0; index -= 1) {
    const item = redactions[index];
    if (item.strokes.length === 0) {
      continue;
    }
    const strokes = item.strokes.slice(0, -1);
    return strokes.length === 0
      ? redactions.filter((_, at) => at !== index)
      : redactions.map((entry, at) => (at === index ? { ...entry, strokes } : entry));
  }
  return redactions;
}

/** Drops a point that is closer than a third of the radius to the last one kept, so long drags stay small. */
export function appendPoint(points: [number, number][], next: [number, number], minStep: number): [number, number][] {
  const last = points.at(-1);
  if (points.length >= STROKE_POINTS_MAX) {
    return points;
  }
  if (last && Math.hypot(next[0] - last[0], next[1] - last[1]) < minStep) {
    return points;
  }
  return [...points, [round(clamp(next[0], 0, 1)), round(clamp(next[1], 0, 1))]];
}
