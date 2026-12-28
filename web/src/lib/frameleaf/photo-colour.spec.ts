import type { AssetDevelopRecipeDto } from '@frameleaf/sdk';
import { changeDraft, createDraft, sameRecipe, toServerRecipe } from '$lib/frameleaf/editor-draft';
import { changeMix, colourOf, moveCurve, withColour } from '$lib/frameleaf/photo-colour';
import { CURVE_PRESETS, curveLevels } from '$lib/frameleaf/raw-develop';

describe('photo curve and colors', () => {
  it('sends a curve the server accepts, and none for a straight line', () => {
    const curve = moveCurve(undefined, CURVE_PRESETS.soft)!;
    expect(curve.length).toBeLessThanOrEqual(20);
    expect([curve[0], curve.at(-1)]).toEqual([
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ]);
    expect(curve.every((point, index) => index === 0 || point.y >= curve[index - 1].y)).toBe(true);
    expect(curveLevels(curve)).toEqual([...CURVE_PRESETS.soft]);
    expect(moveCurve(curve, CURVE_PRESETS.linear)).toBeUndefined();
  });

  it('keeps the detail of an imported curve between the points it moves', () => {
    const imported = [
      { x: 0, y: 0 },
      { x: 0.0625, y: 0.2 },
      { x: 0.25, y: 0.25 },
      { x: 1, y: 1 },
    ];
    const moved = moveCurve(imported, [0, 0.25, 0.6, 0.75, 1])!;
    expect(moved[1].y).toBeCloseTo(0.2, 1);
    expect(moved[8].y).toBe(0.6);
  });

  it('changes one color, and drops a mix that changes nothing', () => {
    const mix = changeMix(undefined, 3, { saturation: -40 })!;
    expect(mix).toHaveLength(8);
    expect(mix[3]).toEqual({ hue: 0, saturation: -40, luminance: 0 });
    expect(changeMix(mix, 3, { saturation: 0 })).toBeUndefined();
  });

  it('puts both in the recipe, undoes to exactly the photo as it was, and keeps an import’s own settings', () => {
    const draft = createDraft();
    const mixed = changeDraft(draft, withColour(undefined, { hsl: changeMix(undefined, 0, { hue: 10 }) }));
    expect(toServerRecipe(mixed.recipe)).toMatchObject({
      version: 1,
      imported: { hsl: changeMix(undefined, 0, { hue: 10 }) },
    });
    const cleared = changeDraft(mixed, withColour(mixed.recipe.opaqueRecipe, {}));
    expect(sameRecipe(cleared.recipe, draft.recipe)).toBe(true);
    expect(toServerRecipe(cleared.recipe)).not.toHaveProperty('imported');

    const sidecar = { version: 1, imported: { checksum: 'a'.repeat(64) } } as unknown as AssetDevelopRecipeDto;
    const { opaqueRecipe } = withColour(sidecar, { curve: moveCurve(undefined, CURVE_PRESETS.lifted) });
    expect(opaqueRecipe).toMatchObject({ imported: { checksum: 'a'.repeat(64), curve: expect.any(Array) } });
    expect(colourOf({ opaqueRecipe }).hsl).toBeUndefined();
  });
});
