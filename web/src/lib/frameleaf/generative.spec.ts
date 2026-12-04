import { describe, expect, it } from 'vitest';
import {
  clampPlacement,
  extendBox,
  extendSides,
  extendedSize,
  generatedShare,
  parseCustomAspect,
  runLine,
} from '$lib/frameleaf/generative';

describe('Generate tools (FL-945)', () => {
  it('reads a custom shape up to four times wider or taller', () => {
    expect(parseCustomAspect('3:2')).toEqual({ w: 3, h: 2 });
    expect(parseCustomAspect(' 16 x 9 ')).toEqual({ w: 16, h: 9 });
    // a side too long for a number is refused, not taken as Infinity
    expect(parseCustomAspect(`${'9'.repeat(309)}:${'9'.repeat(309)}`)).toBeNull();
    expect(parseCustomAspect('5:1')).toBeNull();
    expect(parseCustomAspect('wide')).toBeNull();
  });

  it('places the photo in the new canvas and slides it along the axis that grows', () => {
    expect(extendBox(1.5, 1.5)).toMatchObject({ grows: 'none' });
    const centred = extendBox(1, 2);
    expect(centred).toMatchObject({ grows: 'sides', w: 0.5, x: 0.25 });
    expect(extendBox(1, 2, -1).x).toBe(0);
    expect(extendBox(1, 2, 1).x).toBe(0.5);
    expect(extendBox(1.5, 0.8)).toMatchObject({ grows: 'ends', y: expect.closeTo((1 - 0.8 / 1.5) / 2, 6) });
    expect(generatedShare(centred)).toBe(50);
    expect(extendedSize(6000, 4000, 4 / 5)).toEqual({ width: 6000, height: 7500 });
  });

  it('turns the box into the sides the server extends, refusing more than the photo again on one side', () => {
    expect(extendSides(extendBox(1, 2))).toEqual({ left: 0.5, right: 0.5 });
    expect(extendSides(extendBox(1, 2, -1))).toEqual({ left: 0, right: 1 });
    expect(extendSides(extendBox(1, 3, 1))).toBeNull();
    expect(extendSides(extendBox(1.5, 1.5))).toBeNull();
  });

  it('keeps a placed subject inside the photo', () => {
    expect(clampPlacement({ x: 0.9, y: -0.2, w: 0.3, h: 0.3 })).toEqual({ x: 0.7, y: 0, w: 0.3, h: 0.3 });
    expect(clampPlacement({ x: 0, y: 0, w: 0.01, h: 2 })).toEqual({ x: 0, y: 0, w: 0.05, h: 1 });
  });

  it('runs on this server first, then on Frameleaf Cloud, and says why when neither can', () => {
    const local = { destination: 'local', destinationId: null, available: true, reason: null };
    const cloud = { destination: 'cloud', destinationId: 'c1', available: true, reason: null };
    expect(runLine('describe', [local, cloud]).runsOn).toBe('local');
    expect(runLine('describe', [{ ...local, available: false }, cloud])).toMatchObject({
      runsOn: 'cloud',
      destinationId: 'c1',
    });
    expect(runLine('redact', []).runsOn).toBe('browser');
    const off = { ...local, available: false };
    expect(runLine('light', [off, { ...cloud, available: false, reason: 'wallet-insufficient' }])).toMatchObject({
      tone: 'warn',
      action: 'credit',
    });
    expect(runLine('light', [off, { ...cloud, available: false, reason: 'budget-exceeded' }]).title).toBe(
      'frameleaf_generate_cap_reached',
    );
    expect(runLine('move', [off, { ...cloud, available: false, reason: 'not-set-up' }]).title).toBe(
      'frameleaf_generate_cant_here',
    );
  });
});
