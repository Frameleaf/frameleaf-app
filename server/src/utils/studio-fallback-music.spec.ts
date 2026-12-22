import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STUDIO_MOVIE_STYLE_TEMPLATES } from 'src/utils/memory-importance.js';
import {
  FALLBACK_MUSIC_SAMPLE_RATE,
  buildStudioFallbackWav,
  resolveFallbackMusicRecipe,
  writeStudioFallbackWav,
} from 'src/utils/studio-fallback-music.js';

describe('studio-fallback-music', () => {
  it('provides a distinct built-in fallback soundtrack recipe for every Studio template', () => {
    const ids = new Set<string>();
    for (const template of STUDIO_MOVIE_STYLE_TEMPLATES) {
      const recipe = resolveFallbackMusicRecipe({ styleTemplate: template });
      expect(recipe.bpm).toBeGreaterThanOrEqual(60);
      expect(recipe.bpm).toBeLessThanOrEqual(140);
      expect(recipe.chords).toHaveLength(4);
      ids.add(recipe.id);
    }
    expect(ids.size).toBe(STUDIO_MOVIE_STYLE_TEMPLATES.length);
  });

  it('synthesizes a valid deterministic 16-bit stereo PCM WAV of the exact requested duration', async () => {
    const first = await buildStudioFallbackWav({
      durationSeconds: 4,
      styleTemplate: 'sunlit-summer',
      seed: 42,
      sampleRate: 11_025,
    });
    const second = await buildStudioFallbackWav({
      durationSeconds: 4,
      styleTemplate: 'sunlit-summer',
      seed: 42,
      sampleRate: 11_025,
    });

    expect(first.wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(first.wav.toString('ascii', 8, 12)).toBe('WAVE');
    expect(first.wav.readUInt16LE(22)).toBe(2); // stereo
    expect(first.wav.readUInt32LE(24)).toBe(11_025);
    expect(first.wav.length).toBe(44 + 4 * 11_025 * 4);
    expect(first.wav.equals(second.wav)).toBe(true);
    expect(first.seconds).toBe(4);
    expect(first.bpm).toBe(116);
    expect(FALLBACK_MUSIC_SAMPLE_RATE).toBe(44_100);
  });

  it('yields to the event loop across chunks and writes identical bytes incrementally', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'frameleaf-fallback-music-'));
    try {
      const wavPath = join(dir, 'track.wav');
      let yieldedDuringBuild = false;
      const promise = buildStudioFallbackWav({
        durationSeconds: 6,
        styleTemplate: 'postcard',
        seed: 7,
        sampleRate: 11_025,
      });
      setImmediate(() => {
        yieldedDuringBuild = true;
      });
      const built = await promise;
      expect(yieldedDuringBuild).toBe(true);

      await writeStudioFallbackWav(wavPath, {
        durationSeconds: 6,
        styleTemplate: 'postcard',
        seed: 7,
        sampleRate: 11_025,
      });
      const onDisk = await readFile(wavPath);
      expect(onDisk.equals(built.wav)).toBe(true);

      const abortedPath = join(dir, 'aborted.wav');
      const controller = new AbortController();
      controller.abort(new Error('cancelled'));
      await expect(
        writeStudioFallbackWav(abortedPath, {
          durationSeconds: 4,
          styleTemplate: 'postcard',
          signal: controller.signal,
        }),
      ).rejects.toThrow('cancelled');
      await expect(stat(abortedPath)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
