import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { acceptsJxl, encodeJxlVariant, jxlVariantPath } from 'src/utils/jxl-variant.js';

const hasJxlEncoder =
  Boolean(
    (sharp as unknown as { format?: Record<string, { output?: { file?: boolean } }> }).format?.jxl?.output?.file,
  ) || spawnSync('cjxl', ['--version'], { stdio: 'ignore' }).status === 0;

describe('jxl-variant (FL-1031)', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  describe('jxlVariantPath', () => {
    it('appends .jxl next to the primary preview or thumbnail path', () => {
      expect(jxlVariantPath('/library/thumbs/abc_preview.jpeg')).toBe('/library/thumbs/abc_preview.jpeg.jxl');
      expect(jxlVariantPath('/library/thumbs/abc_thumbnail.webp')).toBe('/library/thumbs/abc_thumbnail.webp.jxl');
    });
  });

  describe('acceptsJxl', () => {
    it('returns true for browsers advertising image/jxl (Chrome 155+)', () => {
      expect(acceptsJxl('image/jxl,image/avif,image/webp,image/apng,image/*,*/*;q=0.8')).toBe(true);
      expect(acceptsJxl('text/html,application/xhtml+xml,image/jxl;q=0.9,*/*;q=0.8')).toBe(true);
      expect(acceptsJxl('IMAGE/JXL')).toBe(true);
      expect(acceptsJxl(['text/html', 'image/jxl'])).toBe(true);
    });

    it('returns false when image/jxl is absent or explicitly rejected with q=0', () => {
      expect(acceptsJxl(undefined)).toBe(false);
      expect(acceptsJxl('')).toBe(false);
      expect(acceptsJxl('image/avif,image/webp,image/apng,image/*,*/*;q=0.8')).toBe(false);
      expect(acceptsJxl('image/*')).toBe(false);
      expect(acceptsJxl('*/*')).toBe(false);
      expect(acceptsJxl('image/jxl;q=0, image/webp')).toBe(false);
      expect(acceptsJxl('image/jxl; q=0.000')).toBe(false);
    });
  });

  describe('encodeJxlVariant', () => {
    it.runIf(hasJxlEncoder)('encodes a smaller sibling .jxl file from a JPEG preview', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'frameleaf-jxl-test-'));
      dirs.push(dir);
      const jpegPath = join(dir, 'preview.jpeg');

      // Smooth gradient image compresses much smaller in JXL than JPEG
      const width = 256;
      const height = 256;
      const pixels = Buffer.alloc(width * height * 3);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const offset = (y * width + x) * 3;
          pixels[offset] = x;
          pixels[offset + 1] = y;
          pixels[offset + 2] = (x + y) >> 1;
        }
      }
      await sharp(pixels, { raw: { width, height, channels: 3 } })
        .jpeg({ quality: 92 })
        .toFile(jpegPath);

      const result = await encodeJxlVariant(jpegPath, { quality: 80 });
      expect(result).not.toBeNull();
      expect(result!.path).toBe(`${jpegPath}.jxl`);
      expect(result!.size).toBeGreaterThan(0);
      expect(result!.size).toBeLessThan(result!.sourceSize);
      expect((await stat(result!.path)).size).toBe(result!.size);
    });

    it('returns null cleanly when the source file does not exist', async () => {
      const result = await encodeJxlVariant('/nonexistent/preview.jpeg', { quality: 80 });
      expect(result).toBeNull();
    });
  });
});
