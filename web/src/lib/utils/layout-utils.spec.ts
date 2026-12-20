/** Layout scaling helper tests. */
import { describe, expect, it } from 'vitest';
import * as containerUtils from '$lib/utils/container-utils';
import type { Size } from '$lib/utils/container-utils';

const ZERO_SIZE: Size = { width: 0, height: 0 };

const SQUARE_CONTAINER: Size = { width: 500, height: 500 };

function checksFitScaling(_scenario: string, source: Size, target: Size, expected: Size) {
  const actual = containerUtils.scaleToFit(source, target);

  expect(actual).toEqual(expected);
}

function checksZeroDimensions(_scenario: string, source: Size) {
  const fitted = containerUtils.scaleToFit(source, SQUARE_CONTAINER);

  expect(fitted).toEqual(ZERO_SIZE);

  const covered = containerUtils.scaleToCover(source, SQUARE_CONTAINER);

  expect(covered).toEqual(ZERO_SIZE);
}

const LANDSCAPE_IN_SQUARE = [
  'landscape source in a square container',
  { width: 2000, height: 1000 },
  { width: 500, height: 500 },
  { width: 500, height: 250 },
] as const;

const PORTRAIT_IN_SQUARE = [
  'portrait source in a square container',
  { width: 1000, height: 2000 },
  { width: 500, height: 500 },
  { width: 250, height: 500 },
] as const;

const SQUARE_IN_SQUARE = [
  'square source in a square container',
  { width: 1000, height: 1000 },
  { width: 500, height: 500 },
  { width: 500, height: 500 },
] as const;

const LANDSCAPE_IN_LANDSCAPE = [
  'landscape source in a landscape container',
  { width: 1600, height: 900 },
  { width: 800, height: 600 },
  { width: 800, height: 450 },
] as const;

const PORTRAIT_IN_PORTRAIT = [
  'portrait source in a portrait container',
  { width: 900, height: 1600 },
  { width: 600, height: 800 },
  { width: 450, height: 800 },
] as const;

const EXACT_MATCH = [
  'source matching container dimensions exactly',
  { width: 500, height: 300 },
  { width: 500, height: 300 },
  { width: 500, height: 300 },
] as const;

const SMALLER_UPSCALED = [
  'smaller source scaled up to fit',
  { width: 100, height: 50 },
  { width: 400, height: 400 },
  { width: 400, height: 200 },
] as const;

const FIT_CASES = [
  LANDSCAPE_IN_SQUARE,
  PORTRAIT_IN_SQUARE,
  SQUARE_IN_SQUARE,
  LANDSCAPE_IN_LANDSCAPE,
  PORTRAIT_IN_PORTRAIT,
  EXACT_MATCH,
  SMALLER_UPSCALED,
] as const;

const DEGENERATE_CASES = [
  ['zero width and height', { width: 0, height: 0 }],
  ['zero width', { width: 0, height: 1000 }],
  ['zero height', { width: 1000, height: 0 }],
] as const;

function layoutScalingSuite() {
  it.each(FIT_CASES)('scaleToFit handles %s', checksFitScaling);

  it.each(DEGENERATE_CASES)('returns zeroed dimensions for %s in both fit and cover modes', checksZeroDimensions);
}

describe('layout scaling helpers', layoutScalingSuite);
