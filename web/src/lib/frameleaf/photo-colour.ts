import type { AssetDevelopRecipeDto, DevelopPresetColour } from '@frameleaf/sdk';
import { presetColour, withPresetColour } from '$lib/frameleaf/photo-tools';
import { CURVE_X, curveLevels, sampleCurve, type CurvePoint } from '$lib/frameleaf/raw-develop';

/**
 * The Tone Curve and Color Mixer of the photo editor (FL-2490). Both are stored in the recipe's `imported.curve` and
 * `imported.hsl`, which the server already draws and saved presets already keep, so a version made before this editor
 * had the controls opens with its curve and colors in them.
 */
export type ColourMix = NonNullable<DevelopPresetColour['hsl']>[number];
export type MixKey = keyof ColourMix;

/** The server's eight bands, in its order (`importedColor` in `develop-recipe.ts`). */
export const COLOUR_BANDS = [
  { id: 'red', label: 'frameleaf_album_color_red', hue: 0 },
  { id: 'orange', label: 'frameleaf_magic_colour_orange', hue: 30 },
  { id: 'yellow', label: 'frameleaf_magic_colour_yellow', hue: 60 },
  { id: 'green', label: 'frameleaf_album_color_green', hue: 120 },
  { id: 'aqua', label: 'frameleaf_edit2_aqua', hue: 180 },
  { id: 'blue', label: 'frameleaf_album_color_blue', hue: 240 },
  { id: 'purple', label: 'frameleaf_album_color_purple', hue: 270 },
  { id: 'magenta', label: 'frameleaf_edit2_magenta', hue: 300 },
] as const;
export const MIX_KEYS = ['hue', 'saturation', 'luminance'] as const satisfies readonly MixKey[];

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
/** The renderer joins points with straight lines, so a move is drawn through 17 points. */
const STEPS = 16;
/** The server takes no more points than this, and none closer together. */
const MAX_POINTS = 20;
const MIN_GAP = 0.0025;

/** A smooth line through the five levels that never passes beyond them (Fritsch-Carlson). */
function smooth(levels: readonly number[], x: number) {
  const at = clamp(x, 0, 1) * 4;
  const i = Math.min(3, Math.floor(at));
  const t = at - i;
  const slope = (k: number) => {
    const before = k > 0 ? levels[k] - levels[k - 1] : levels[1] - levels[0];
    const after = k < 4 ? levels[k + 1] - levels[k] : levels[4] - levels[3];
    return before * after <= 0 ? 0 : (2 * before * after) / (before + after);
  };
  return (
    (2 * t ** 3 - 3 * t ** 2 + 1) * levels[i] +
    (t ** 3 - 2 * t ** 2 + t) * slope(i) +
    (3 * t ** 2 - 2 * t ** 3) * levels[i + 1] +
    (t ** 3 - t ** 2) * slope(i + 1)
  );
}

/** Leaves out the points that change the curve least: those on the line between their neighbors, then any over the limit. */
function thin(points: CurvePoint[]) {
  const kept = [...points];
  while (kept.length > 2) {
    const bend = kept
      .slice(1, -1)
      .map(({ x, y }, index) => Math.abs(y - sampleCurve([kept[index], kept[index + 2]], x)));
    const least = Math.min(...bend);
    if (kept.length <= MAX_POINTS && least > 2e-4) {
      break;
    }
    kept.splice(bend.indexOf(least) + 1, 1);
  }
  return kept;
}

/** Moves the five levels of a curve. What an imported curve does between them is kept. */
export function moveCurve(curve: CurvePoint[] | undefined, levels: readonly number[]): CurvePoint[] | undefined {
  const from = curveLevels(curve);
  const own = curve?.map(({ x }) => x) ?? [];
  const steps = Array.from({ length: STEPS + 1 }, (_, step) => step / STEPS);
  const next = thin(
    [...own, ...steps.filter((x) => own.every((at) => Math.abs(at - x) >= MIN_GAP))]
      .sort((a, b) => a - b)
      .map((x) => {
        const y = sampleCurve(curve, x) + smooth(levels, x) - smooth(from, x);
        return { x, y: Math.round(clamp(y, 0, 1) * 1e5) / 1e5 };
      }),
  );
  return next.every(({ x, y }) => Math.abs(y - x) < 0.001) ? undefined : next;
}

/** One band's sliders changed; a mix with nothing in it is no mix at all. */
export function changeMix(
  hsl: ColourMix[] | undefined,
  band: number,
  patch: Partial<ColourMix>,
): ColourMix[] | undefined {
  const next = COLOUR_BANDS.map((_, index) => ({
    hue: 0,
    saturation: 0,
    luminance: 0,
    ...hsl?.[index],
    ...(index === band && patch),
  }));
  return next.some((mix) => MIX_KEYS.some((key) => mix[key] !== 0)) ? next : undefined;
}

export const colourOf = (recipe: { opaqueRecipe?: AssetDevelopRecipeDto }): DevelopPresetColour =>
  presetColour(recipe.opaqueRecipe?.imported);

/** The draft patch that sets the curve and colors, keeping whatever else came with an imported edit. */
export function withColour(
  opaqueRecipe: AssetDevelopRecipeDto | undefined,
  colour: DevelopPresetColour,
): { opaqueRecipe: AssetDevelopRecipeDto | undefined } {
  const { imported, ...rest }: Partial<AssetDevelopRecipeDto> = opaqueRecipe ?? {};
  const next = withPresetColour(imported, colour);
  return { opaqueRecipe: { ...rest, ...(next && { imported: next }) } as AssetDevelopRecipeDto };
}
