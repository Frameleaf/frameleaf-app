import { describe, expect, it } from 'vitest';
import type { PairedHdrImage } from 'src/queue/image-hdr.js';
import { hdrRenditionTarget, resizeHdrImage } from 'src/queue/image-hdr-pixels.js';
import { SharpResourceLimitError } from 'src/queue/sharp-protocol.js';

const pixels = new Float32Array([2, 4, 8, 1, 6, 8, 12, 1, 10, 12, 16, 1, 14, 16, 20, 1]);
const image = (): PairedHdrImage => ({
  width: 2,
  height: 2,
  gamut: 1,
  referenceWhite: 203,
  data: Buffer.from(new Float32Array(pixels).buffer, pixels.byteOffset, pixels.byteLength),
  sdr: Buffer.from([60, 60, 60, 255, 60, 60, 60, 255, 60, 60, 60, 255, 60, 60, 60, 255]),
  sdrGamut: 0,
});

describe('HDR area resize', () => {
  it('resizes both surfaces together without clipping HDR or changing the authored SDR baseline', () => {
    const result = resizeHdrImage(image(), 1, 1024 ** 3);
    expect([result.width, result.height, result.gamut]).toEqual([1, 1, 1]);
    expect([...new Float32Array(result.data.buffer, result.data.byteOffset, 4)]).toEqual([8, 10, 14, 1]);
    expect('sdr' in result && Buffer.isBuffer(result.sdr) && [...result.sdr]).toEqual([60, 60, 60, 255]);
    expect('sdrGamut' in result && result.sdrGamut).toBe(0);
  });
  it('preserves alpha using premultiplied linear samples', () => {
    const source = image();
    delete (source as Partial<PairedHdrImage>).sdr;
    const pixels = new Float32Array(source.data.buffer, source.data.byteOffset, 16);
    pixels.set([100, 100, 100, 0], 0);
    const result = resizeHdrImage(source, 1, 1024 ** 3);
    expect([...new Float32Array(result.data.buffer, result.data.byteOffset, 4)]).toEqual([10, 12, 16, 0.75]);
  });
  it('rejects malformed surfaces and combined buffer budgets', () => {
    expect(() => resizeHdrImage(image(), 1, 20)).toThrow('budget');
    expect(() => resizeHdrImage({ ...image(), data: Buffer.alloc(4) }, 1, 1024 ** 3)).toThrow('surface');
    expect(() => resizeHdrImage({ ...image(), data: Buffer.alloc(4) }, 1, 1024 ** 3)).toThrow(SharpResourceLimitError);
    expect(() => resizeHdrImage(image(), 1, 20)).toThrow(SharpResourceLimitError);
    expect(() => resizeHdrImage(image(), NaN, 1024 ** 3)).toThrow('dimensions');
  });
  it('does not upscale or copy a full-resolution rendition', () => {
    const source = image();
    expect(resizeHdrImage(source, 8, 1024 ** 3)).toBe(source);
    // its own size is no resize either
    expect(resizeHdrImage(source, 2, 1024 ** 3)).toBe(source);
  });
});

// a 12-megapixel iPhone gain-map photo, decoded with its authored SDR: 16 + 4 bytes a pixel held, 68 more to encode
const width = 4032;
const height = 3024;
const photo = { width, height, retained: 2 * 1024 ** 2 + width * height * 20, perPixel: 68, maxBytes: 1024 ** 3 };

describe('hdrRenditionTarget', () => {
  it('refuses a full-size copy of a 12-megapixel photo at the default budget unless it may shrink', () => {
    expect(() => hdrRenditionTarget(photo)).toThrow(SharpResourceLimitError);
  });

  it('shrinks a library copy just enough to fit', () => {
    const target = hdrRenditionTarget({ ...photo, fit: true });
    expect(target).toBeLessThan(width);
    expect(target).toBeGreaterThan(width * 0.99);
    const scale = target / width;
    expect(photo.retained + Math.round(width * scale) * Math.round(height * scale) * 68).toBeLessThanOrEqual(
      photo.maxBytes,
    );
  });

  it('keeps an asked size and a photo that fits as they are', () => {
    expect(hdrRenditionTarget({ ...photo, fit: true, size: 1440 })).toBe(1440);
    expect(hdrRenditionTarget({ ...photo, fit: true, maxBytes: 2 * 1024 ** 3 })).toBe(width);
  });

  it('refuses rather than shrink below a quarter, or when nothing is left', () => {
    const large = { ...photo, width: 8064, height: 6048, retained: 8064 * 6048 * 20 };
    expect(() => hdrRenditionTarget({ ...large, fit: true })).toThrow(SharpResourceLimitError);
    expect(() => hdrRenditionTarget({ ...photo, fit: true, maxBytes: photo.retained + 68 * 1000 })).toThrow(
      SharpResourceLimitError,
    );
  });

  it('does not double-count source surfaces at full resolution when sourceBytes is provided', () => {
    const sourceBytes = width * height * 20;
    expect(hdrRenditionTarget({ ...photo, retained: sourceBytes, sourceBytes })).toBe(width);
  });

  it('shrinks a fitted preview whose requested size exceeds the budget', () => {
    const target = hdrRenditionTarget({ ...photo, fit: true, size: width });
    expect(target).toBeLessThan(width);
    expect(target).toBeGreaterThan(width * 0.99);
    const scale = target / width;
    expect(photo.retained + Math.round(width * scale) * Math.round(height * scale) * 68).toBeLessThanOrEqual(
      photo.maxBytes,
    );
  });
});
