import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { applyDevelopTone, effectiveDevelop, normalizeDevelopRecipe } from 'src/utils/develop-recipe.js';

/**
 * The shared reference pictures. `test/fixtures/develop-tone-goldens.json` holds what this renderer makes of one
 * synthetic picture under each recipe; the web, iPhone and Android tests read the same file (the app repositories
 * keep a copy). A deliberate change: run this spec with `-u`, then copy the file to both apps.
 */
const width = 64;
const height = 48;
const recipes: Record<string, object> = {
  original: {},
  ...Object.fromEntries(
    (
      [
        ['exposure', 0.8],
        ['contrast', 60],
        ['brilliance', 60],
        ['highlights', 70],
        ['shadows', 70],
        ['whites', 50],
        ['blacks', 50],
        ['temperature', 60],
        ['tint', 60],
        ['vibrance', 70],
        ['saturation', 70],
        ['dehaze', 60],
        ['vignette', 70],
      ] as const
    ).flatMap(([key, value]) => [
      [`${key} up`, { [key]: value }],
      [`${key} down`, { [key]: -value }],
    ]),
  ),
  grain: { grain: 60 },
  ...Object.fromEntries(
    ['vivid', 'natural', 'warm', 'cool', 'mono', 'silvertone', 'noir', 'fade'].map((preset) => [
      `look ${preset}`,
      { preset, presetStrength: 80 },
    ]),
  ),
  curve: {
    imported: {
      source: 'lightroom',
      curve: [
        { x: 0, y: 0.05 },
        { x: 0.3, y: 0.2 },
        { x: 0.7, y: 0.85 },
        { x: 1, y: 1 },
      ],
    },
  },
  everything: {
    exposure: 0.3,
    contrast: 20,
    highlights: -40,
    shadows: 35,
    temperature: 15,
    vibrance: 25,
    dehaze: 10,
    vignette: 30,
    preset: 'warm',
  },
};

describe('the shared develop references', () => {
  it('match this renderer', async () => {
    const cases = Object.entries(recipes).map(([name, settings]) => {
      const recipe = { version: 1, ...settings };
      const data = Buffer.alloc(width * height * 3);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = (y * width + x) * 3;
          data[i] = Math.round((x / (width - 1)) * 255);
          data[i + 1] = Math.round((y / (height - 1)) * 255);
          data[i + 2] = (x * 7 + y * 13) % 256;
        }
      }
      const { params, look } = effectiveDevelop(normalizeDevelopRecipe(recipe as never));
      applyDevelopTone(data, { width, height, channels: 3 }, params, look, 1);
      // Every 97th pixel, so a failure says which colours moved; the digest covers all of them.
      const samples = Array.from({ length: Math.ceil((width * height) / 97) }, (_, n) => [
        ...data.subarray(n * 97 * 3, n * 97 * 3 + 3),
      ]);
      return { name, recipe, sha256: createHash('sha256').update(data).digest('hex'), samples };
    });
    const lines = cases.map((item) => `    ${JSON.stringify(item)}`).join(',\n');
    await expect(
      `{\n  "format": "frameleaf-develop-tone-goldens",\n  "width": ${width},\n  "height": ${height},\n  "cases": [\n${lines}\n  ]\n}\n`,
    ).toMatchFileSnapshot('../../test/fixtures/develop-tone-goldens.json');
  });
});
