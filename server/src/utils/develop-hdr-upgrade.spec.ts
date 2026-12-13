import { describe, expect, it } from 'vitest';
import { AssetDevelopCleanupMethod } from 'src/dtos/asset-develop.dto.js';
import { developEnvelope } from 'src/utils/develop-envelope.js';
import { hdrRecipeFor } from 'src/utils/develop-hdr-upgrade.js';

const region = { x: 0.1, y: 0.1, w: 0.2, h: 0.2 };
const sdr = (extra: Record<string, unknown> = {}) => developEnvelope({ version: 1, exposure: 0.5, ...extra });

describe('hdrRecipeFor', () => {
  it('carries an SDR recipe on an HDR photo to version 6 with every edit intact', () => {
    const upgraded = hdrRecipeFor(sdr({ contrast: 10, imported: { lightroom: { exposure: 0.5 } } }), true);
    expect(upgraded).toMatchObject({
      version: 6,
      renderer: 'frameleaf-develop-hdr/4',
      hdr: { version: 4, referenceWhite: 203, sdrToneMapper: 'libultrahdr/2.0.2-frameleaf.4' },
      exposure: 0.5,
      contrast: 10,
      imported: { lightroom: { exposure: 0.5 } },
    });
  });

  it('refuses Redact on an HDR photo, and an imported sidecar drops it and keeps the other Clean Up operations', () => {
    const recipe = sdr({
      cleanup: [
        { id: 'a', method: AssetDevelopCleanupMethod.Redact, region },
        { id: 'b', method: AssetDevelopCleanupMethod.Pixelate, region },
      ],
    });
    expect(() => hdrRecipeFor(recipe, true)).toThrow('Redact is not available for HDR versions yet');
    const imported = hdrRecipeFor(recipe, true, { dropRedact: true });
    expect((imported as unknown as { cleanup: { id: string }[] }).cleanup.map((operation) => operation.id)).toEqual([
      'b',
    ]);
  });

  it('keeps a darktable history on an HDR photo without replaying it, with the rest of the import', () => {
    const upgraded = hdrRecipeFor(
      sdr({ imported: { darktable: { replay: { modules: [] }, xmpPath: 'a.xmp' }, lightroom: { exposure: 0.5 } } }),
      true,
    );
    expect(upgraded).toMatchObject({
      version: 6,
      imported: { darktable: { xmpPath: 'a.xmp', unrendered: { modules: [] } }, lightroom: { exposure: 0.5 } },
    });
    expect((upgraded as unknown as { imported: { darktable: object } }).imported.darktable).not.toHaveProperty(
      'replay',
    );
  });

  it('refuses a darktable recipe on an HDR photo rather than flattening it', () => {
    const darktable = developEnvelope({ version: 2, exposure: 0.5 } as never);
    expect(() => hdrRecipeFor(darktable, true)).toThrow('Darktable recipes are SDR');
    expect(hdrRecipeFor(darktable, false)).toBe(darktable);
  });

  it('leaves an SDR photo alone', () => {
    const recipe = sdr({ contrast: 10 });
    expect(hdrRecipeFor(recipe, false)).toBe(recipe);
  });

  it('leaves a recipe that is already HDR alone', () => {
    const recipe = hdrRecipeFor(sdr(), true);
    expect(hdrRecipeFor(recipe, true)).toBe(recipe);
  });

  it('keeps a partial recipe partial, so a save over a source version keeps what it omits', () => {
    const upgraded = hdrRecipeFor(developEnvelope({ version: 1, exposure: 0.3 } as never), true);
    expect(upgraded).toEqual({
      version: 6,
      renderer: 'frameleaf-develop-hdr/4',
      hdr: { version: 4, intent: 'preserve', referenceWhite: 203, sdrToneMapper: 'libultrahdr/2.0.2-frameleaf.4' },
      exposure: 0.3,
    });
  });

  it('refuses a field the HDR renderer does not know rather than dropping it', () => {
    const recipe = developEnvelope({ version: 1, exposure: 0.3, futureField: { a: 1 } } as never);
    expect(() => hdrRecipeFor(recipe, true)).toThrow('cannot be carried to HDR');
  });

  it('leaves a recipe with a motion key frame alone: its source is the clip, not the HDR still', () => {
    const recipe = sdr({ keyFrame: { timeMs: 500 } });
    expect(hdrRecipeFor(recipe, true)).toBe(recipe);
  });
});
