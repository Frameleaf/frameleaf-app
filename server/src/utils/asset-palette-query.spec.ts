import { colorMatchDistance, colorMatchTarget } from 'src/utils/asset-palette-query.js';
import { rgbToOklab } from 'src/utils/asset-palette.js';

const oklab = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16) / 255);
  return rgbToOklab(r, g, b);
};

type Tolerance = 'tight' | 'normal' | 'broad';
const matches = (target: string, tolerance: Tolerance, swatch: string) => {
  const color = colorMatchTarget({ hex: target, tolerance });
  return colorMatchDistance(color, oklab(swatch)) <= color.radius ** 2;
};

// The filter panel's "Green" and Explore's "Forest green".
const GREEN = '#3fb46a';
const FOREST_GREEN = '#16a34a';

/**
 * Swatches read from real photos of a Rockies library (FL-2340): the largest areas of an alpine meadow (36903664),
 * a forest above a green lake (11899978) and the forest behind a dog (17516944).
 */
const MEADOW = ['#2e4a03', '#3f5b07', '#4c680c'];
const FOREST_LAKE = ['#3a6e2b', '#126539'];
const FOREST_BEHIND = ['#5b6b2a', '#6b7d33'];

describe('colour search (FL-2340)', () => {
  it.each([...MEADOW, ...FOREST_LAKE])('finds the dark, muted green of foliage %s under "Green · close"', (swatch) => {
    expect(matches(GREEN, 'normal', swatch)).toBe(true);
  });

  it.each([...MEADOW, ...FOREST_LAKE, ...FOREST_BEHIND])(
    'finds foliage %s under Explore\'s "Forest green"',
    (swatch) => {
      expect(matches(FOREST_GREEN, 'broad', swatch)).toBe(true);
    },
  );

  it.each([
    ['a grey', '#5f6366'],
    ['charcoal', '#2b2d2f'],
    ['near black', '#121916'],
    ['a dark blue-grey', '#09222e'],
    ['a stone grey', '#9b968e'],
    ['a dusty brown', '#633c1d'],
    ['a blue sky', '#75b1eb'],
  ])('does not take %s (%s) for green, even loosely', (_, swatch) => {
    expect(matches(GREEN, 'broad', swatch)).toBe(false);
    expect(matches(FOREST_GREEN, 'broad', swatch)).toBe(false);
  });

  it('keeps turquoise lake water out of "Green · close"', () => {
    for (const swatch of ['#02bfc9', '#539a96', '#698d8b']) {
      expect(matches(GREEN, 'normal', swatch)).toBe(false);
    }
  });

  it('measures a shade against the shade, so a dark swatch needs a closer hue than a bright one', () => {
    // a deep olive is a shade of yellow-green, not of green
    expect(matches(GREEN, 'normal', '#4b5324')).toBe(false);
    expect(matches(GREEN, 'tight', '#3f5b07')).toBe(false);
  });

  it.each([
    ['#828a8c', 'tight', '#5f6366'],
    ['#141b20', 'normal', '#3a3f44'],
    ['#ffffff', 'normal', '#c8c8c8'],
    ['#475569', 'normal', '#2b3340'],
  ] as const)(
    'leaves neutral and muted colours to their lightness: %s does not take the darker %s',
    (target, tolerance, swatch) => {
      expect(colorMatchTarget({ hex: target, tolerance }).shadeFloor).toBe(1);
      expect(matches(target, tolerance, swatch)).toBe(false);
    },
  );

  it('never shades a colour below near-black', () => {
    const {
      oklab: [l],
      shadeFloor,
    } = colorMatchTarget({ hex: FOREST_GREEN, tolerance: 'broad' });
    expect(l * shadeFloor).toBeGreaterThanOrEqual(0.3 - 1e-9);
    expect(colorMatchTarget({ hex: '#000000', tolerance: 'broad' }).shadeFloor).toBe(1);
  });

  it('still finds the colour itself at every tolerance', () => {
    for (const tolerance of ['tight', 'normal', 'broad'] as const) {
      expect(matches(GREEN, tolerance, GREEN)).toBe(true);
      expect(matches('#ea580c', tolerance, '#ea580c')).toBe(true);
    }
  });
});
