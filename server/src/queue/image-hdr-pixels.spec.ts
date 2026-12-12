import { describe, expect, it } from 'vitest';
import { hdrRenditionTarget } from 'src/queue/image-hdr-pixels.js';
import { SharpResourceLimitError } from 'src/queue/sharp-protocol.js';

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
});
