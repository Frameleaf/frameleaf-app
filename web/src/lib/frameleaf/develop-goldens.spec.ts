import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { cssFilterFor, tonePixels } from '$lib/frameleaf/develop';

type Golden = { name: string; recipe: Parameters<typeof cssFilterFor>[0]; samples: number[][] };

/**
 * The shared reference pictures against the web's own instant preview, which stands in until the server's preview
 * arrives. It is an approximation made of browser filters, so this holds how far off it may be, in steps of 255 on
 * average, rather than the same bytes. Edits it leaves out altogether (Brilliance, curves, the vignette in the
 * histogram) are named, so the list can only get shorter.
 */
const LIMIT = 24;
const LEFT_OUT = new Set(['brilliance up', 'brilliance down', 'curve', 'vignette up', 'vignette down', 'look noir']);

describe('the shared develop references', () => {
  const file = JSON.parse(readFileSync('../server/test/fixtures/develop-tone-goldens.json', 'utf8')) as {
    width: number;
    height: number;
    cases: Golden[];
  };
  const picture = Array.from({ length: Math.ceil((file.width * file.height) / 97) }, (_, n) => {
    const [x, y] = [(n * 97) % file.width, Math.floor((n * 97) / file.width)];
    return [
      Math.round((x / (file.width - 1)) * 255),
      Math.round((y / (file.height - 1)) * 255),
      (x * 7 + y * 13) % 256,
    ];
  });
  const distance = ({ recipe, samples }: Golden) => {
    const { numeric, params } = cssFilterFor(recipe);
    const data = tonePixels(Uint8ClampedArray.from(picture.flatMap((rgb) => [...rgb, 255])), numeric, params);
    const steps = samples.flatMap((rgb, i) => rgb.map((value, c) => Math.abs(value - data[i * 4 + c])));
    return steps.reduce((sum, value) => sum + value, 0) / steps.length;
  };

  it.each(file.cases.filter(({ name }) => !LEFT_OUT.has(name)))('$name stays near the server', (item) => {
    expect(distance(item)).toBeLessThan(LIMIT);
  });
  it('leaves an unedited photo alone', () => expect(distance(file.cases[0])).toBe(0));
});
