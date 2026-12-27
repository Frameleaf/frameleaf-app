/**
 * Selective photo tools in the quick editor (FL-64): masks, saved presets and the round trip of
 * an original through another application.
 *
 * Mask coordinates are fractions of the oriented frame (after quarter turns and flips, before
 * straightening and the crop), the same space as the crop rectangle, so the renderer and the
 * stage agree on where a mask sits. The server recipe (`AssetDevelopMask`) is the contract.
 */
import {
  AssetDevelopMaskKind,
  AssetDevelopPreset,
  type AssetDevelopMask,
  type AssetDevelopMaskAdjustments,
  type AssetDevelopRecipeDto,
  type DevelopPresetColour,
  type DevelopPresetSettingsDto,
} from '@frameleaf/sdk';
import { DEVELOP_KEYS, clampParam, toneOnlyRecipe, type DevelopKey } from '$lib/frameleaf/develop';

export const MAX_MASKS = 8;

/** The per-pixel controls a mask may change; spatial ones (clarity, detail, vignette, grain) stay global. */
export const MASK_KEYS = [
  'exposure',
  'contrast',
  'highlights',
  'shadows',
  'whites',
  'blacks',
  'temperature',
  'tint',
  'vibrance',
  'saturation',
  'dehaze',
] as const satisfies readonly DevelopKey[];
export type MaskKey = (typeof MASK_KEYS)[number];

/** A radial or linear mask as the web editor edits it (brush and bitmap fields stay in the opaque recipe). */
export type EditorMask = Required<
  Omit<AssetDevelopMask, 'adjustments' | 'name' | 'strokes' | 'artifact' | 'detector'>
> & {
  name: string | null;
  adjustments: Record<MaskKey, number>;
};

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const round = (value: number, places = 4) => Math.round(value * 10 ** places) / 10 ** places;
const unit = (value: unknown, fallback: number, min = 0) =>
  round(clamp(typeof value === 'number' && Number.isFinite(value) ? value : fallback, min, 1));
const whole = (value: unknown, fallback: number) =>
  Math.round(clamp(typeof value === 'number' && Number.isFinite(value) ? value : fallback, 0, 100));

export const emptyMaskAdjustments = (): Record<MaskKey, number> =>
  Object.fromEntries(MASK_KEYS.map((key) => [key, 0])) as Record<MaskKey, number>;

/**
 * FL-233: the mask kinds this editor draws and edits. Brush and bitmap masks (subject, sky,
 * background) come from the native apps; the web carries them untouched in the opaque recipe.
 */
export const WEB_MASK_KINDS: readonly AssetDevelopMaskKind[] = [
  AssetDevelopMaskKind.Radial,
  AssetDevelopMaskKind.Linear,
];

/**
 * FL-233: how many masks of a stored recipe this editor carries without showing (brush, subject,
 * sky, background and future kinds). They count towards `MAX_MASKS`, so the editor never lets a
 * person add a mask the server would refuse to save.
 */
export function carriedMaskCount(recipe: unknown): number {
  const masks = recipe && typeof recipe === 'object' ? (recipe as { masks?: unknown }).masks : undefined;
  if (!Array.isArray(masks)) {
    return 0;
  }
  return masks.filter(
    (item) =>
      item &&
      typeof item === 'object' &&
      !WEB_MASK_KINDS.includes((item as { kind?: unknown }).kind as AssetDevelopMaskKind),
  ).length;
}

/** Clamped, defaults filled, malformed and duplicate masks dropped, at most `MAX_MASKS`. */
export function normalizeMasks(candidate: unknown): EditorMask[] {
  if (!Array.isArray(candidate)) {
    return [];
  }
  const seen = new Set<string>();
  const masks: EditorMask[] = [];
  for (const item of candidate as Partial<AssetDevelopMask>[]) {
    if (!item || typeof item !== 'object' || masks.length >= MAX_MASKS) {
      continue;
    }
    const id = typeof item.id === 'string' ? item.id.trim().slice(0, 40) : '';
    const kind = WEB_MASK_KINDS.includes(item.kind as AssetDevelopMaskKind)
      ? (item.kind as AssetDevelopMaskKind)
      : undefined;
    if (!id || !kind || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const adjustments = emptyMaskAdjustments();
    for (const key of MASK_KEYS) {
      adjustments[key] = clampParam(key, (item.adjustments as Partial<AssetDevelopMaskAdjustments>)?.[key] ?? 0);
    }
    masks.push({
      id,
      name: typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 60) : null,
      kind,
      enabled: item.enabled !== false,
      invert: item.invert === true,
      x: unit(item.x, 0.5),
      y: unit(item.y, 0.5),
      radiusX: unit(item.radiusX, 0.25, 0.01),
      radiusY: unit(item.radiusY, 0.25, 0.01),
      endX: unit(item.endX, 0.5),
      endY: unit(item.endY, 1),
      feather: whole(item.feather, 50),
      amount: whole(item.amount, 100),
      adjustments,
    });
  }
  return masks;
}

const newMaskId = () =>
  typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);

/** A new mask as the Add buttons draw it: a centred ellipse, or a gradient from the top down to the middle. */
export function createMask(kind: AssetDevelopMaskKind, existing: readonly EditorMask[] = []): EditorMask {
  let id = newMaskId();
  while (existing.some((mask) => mask.id === id)) {
    id = newMaskId();
  }
  return normalizeMasks([
    kind === AssetDevelopMaskKind.Radial
      ? { id, kind, x: 0.5, y: 0.5, radiusX: 0.25, radiusY: 0.25, feather: 50 }
      : { id, kind, x: 0.5, y: 0, endX: 0.5, endY: 0.5 },
  ])[0];
}

export const maskIsActive = (mask: EditorMask) =>
  mask.enabled && mask.amount > 0 && MASK_KEYS.some((key) => mask.adjustments[key] !== 0);

type Point = { x: number; y: number };
const rotatePoint = ({ x, y }: Point, clockwise: boolean): Point =>
  clockwise ? { x: round(1 - y), y: round(x) } : { x: round(y), y: round(1 - x) };

/** The mask after a quarter turn of the frame, so it stays on the same content. */
export function rotateMask(mask: EditorMask, clockwise: boolean): EditorMask {
  const start = rotatePoint(mask, clockwise);
  const end = rotatePoint({ x: mask.endX, y: mask.endY }, clockwise);
  return { ...mask, ...start, endX: end.x, endY: end.y, radiusX: mask.radiusY, radiusY: mask.radiusX };
}

/** The mask after a mirror of the frame. */
export const flipMask = (mask: EditorMask, axis: 'h' | 'v'): EditorMask =>
  axis === 'h'
    ? { ...mask, x: round(1 - mask.x), endX: round(1 - mask.endX) }
    : { ...mask, y: round(1 - mask.y), endY: round(1 - mask.endY) };

/**
 * Masks moved from the oriented frame back onto the unrotated, unflipped source, for the tone
 * preview, which the server renders without geometry. Inverse of rotate → mirror left/right →
 * mirror top/bottom, the order the renderer applies them.
 */
export function masksToSource(
  masks: readonly EditorMask[],
  geometry: { rotation: number; flipHorizontal: boolean; flipVertical: boolean },
): EditorMask[] {
  const turns = (((Math.round(geometry.rotation / 90) % 4) + 4) % 4) as 0 | 1 | 2 | 3;
  return masks.map((original) => {
    let mask = original;
    if (geometry.flipVertical) {
      mask = flipMask(mask, 'v');
    }
    if (geometry.flipHorizontal) {
      mask = flipMask(mask, 'h');
    }
    for (let i = 0; i < turns; i += 1) {
      mask = rotateMask(mask, false);
    }
    return mask;
  });
}

/**
 * The recipe the stage asks the server to preview: tone only, geometry drawn on the stage, and
 * the masks moved onto the source frame the preview is rendered in.
 */
export const tonePreviewRecipe = (recipe: AssetDevelopRecipeDto): AssetDevelopRecipeDto => ({
  ...toneOnlyRecipe(recipe),
  masks: (Array.isArray(recipe.masks) ? recipe.masks : []).map((raw: Record<string, unknown>) => {
    const known = normalizeMasks([raw]);
    if (known.length === 0) {
      return raw;
    }
    return {
      ...raw,
      ...masksToSource(known, {
        rotation: typeof recipe.rotation === 'number' ? recipe.rotation : 0,
        flipHorizontal: !!recipe.flipHorizontal,
        flipVertical: !!recipe.flipVertical,
      })[0],
      adjustments: { ...(raw.adjustments as object), ...known[0].adjustments },
    };
  }),
});

/* Presets ------------------------------------------------------------------------------------ */

/** What a preset holds: the develop sliders, the look and its strength, and the masks. Never geometry. */
export type PresetSettings = Record<DevelopKey, number> & {
  preset: AssetDevelopPreset;
  presetStrength: number;
  masks: EditorMask[];
};

export function presetSettingsFrom(source: Partial<PresetSettings> | DevelopPresetSettingsDto): PresetSettings {
  const value = source as Partial<PresetSettings>;
  const develop = Object.fromEntries(DEVELOP_KEYS.map((key) => [key, clampParam(key, value[key])])) as Record<
    DevelopKey,
    number
  >;
  return {
    ...develop,
    preset: Object.values(AssetDevelopPreset).includes(value.preset as AssetDevelopPreset)
      ? (value.preset as AssetDevelopPreset)
      : AssetDevelopPreset.Original,
    presetStrength: whole(value.presetStrength, 100),
    // Applying a preset replaces the draft's masks, so its mask identifiers never collide.
    masks: normalizeMasks(value.masks),
  };
}

const PRESET_KEYS: ReadonlySet<string> = new Set([...DEVELOP_KEYS, 'preset', 'presetStrength', 'masks']);

/**
 * FL-304: what a preset holds that this editor has no control for (Brilliance, or a setting newer
 * than this build). Applied with the preset and carried in the recipe, like any field it cannot show.
 */
export const presetExtras = (settings: DevelopPresetSettingsDto): Record<string, unknown> =>
  Object.fromEntries(Object.entries(settings).filter(([key]) => !PRESET_KEYS.has(key)));

type Imported = NonNullable<AssetDevelopRecipeDto['imported']>;

/** The part of a recipe's imported settings a preset keeps: its curve and single colours. */
export const presetColour = (imported: unknown): Pick<Imported, 'curve' | 'hsl'> => {
  const { curve, hsl } = (imported ?? {}) as Imported;
  return { ...(curve && { curve }), ...(hsl && { hsl }) };
};

/**
 * `imported` once a preset is applied: its curve and colours, or none, beside the photo's own sidecar settings. A
 * preset saved before presets held them says nothing about them, so the photo keeps its own.
 */
export const withPresetColour = (imported: unknown, preset: unknown): Imported | undefined => {
  if (!preset) {
    return imported as Imported | undefined;
  }
  const next: Imported = { ...(imported as Imported) };
  delete next.curve;
  delete next.hsl;
  Object.assign(next, presetColour(preset));
  return Object.keys(next).length > 0 ? next : undefined;
};

/** Whether two recipes' curve and colours are the same, whatever order their keys were stored in. */
export const samePresetColour = (a: unknown, b: unknown) => {
  const plain = (imported: unknown) => {
    const { curve, hsl }: DevelopPresetColour = presetColour(imported);
    return JSON.stringify([
      curve?.map(({ x, y }) => [x, y]),
      hsl?.map(({ hue, saturation, luminance }) => [hue, saturation, luminance]),
    ]);
  };
  return plain(a) === plain(b);
};

/** True when the draft already carries exactly the preset's settings (so the preset shows as applied). */
/**
 * FL-233: the wire shape of a preset. Its masks are the radial and linear kinds this editor draws,
 * which the API names `DevelopPresetMaskKind` (the same values as `AssetDevelopMaskKind`).
 */
export const toPresetDto = (settings: PresetSettings): DevelopPresetSettingsDto =>
  settings as unknown as DevelopPresetSettingsDto;

export const presetMatches = (settings: PresetSettings, current: PresetSettings) =>
  JSON.stringify(settings) === JSON.stringify(current);

/* External development round trip ---------------------------------------------------------- */

/** Finished formats a developed file may come back in; RAW goes out, never back. */
export const RETURN_ACCEPT = '.jpg,.jpeg,.png,.tif,.tiff,.webp,.heic,.heif';

/** SHA-256 of a file as hexadecimal, so the server can tell a transfer that did not arrive intact. */
export async function sha256Hex(file: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Short form of a checksum for provenance lines. */
export const shortChecksum = (hex: string | null | undefined) => (hex ? `${hex.slice(0, 8)}…${hex.slice(-4)}` : '');
