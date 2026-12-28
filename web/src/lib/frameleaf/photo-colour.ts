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
/** The renderer joins points with straight lines, so a smooth curve is sent as 17 of the 20 points it takes. */
const STEPS = 16;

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

/** Moves the five levels of a curve. What an imported curve does between them is kept. */
export function moveCurve(curve: CurvePoint[] | undefined, levels: readonly number[]): CurvePoint[] | undefined {
  if (levels.every((y, index) => Math.abs(y - CURVE_X[index]) < 0.001)) {
    return undefined;
  }
  const from = curveLevels(curve);
  return Array.from({ length: STEPS + 1 }, (_, step) => {
    const x = step / STEPS;
    const y = sampleCurve(curve, x) + smooth(levels, x) - smooth(from, x);
    return { x, y: Math.round(clamp(y, 0, 1) * 1e4) / 1e4 };
  });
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
