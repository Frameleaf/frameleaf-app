import { STUDIO_MOVIE_STYLE_TEMPLATES } from 'src/utils/memory-importance.js';
import {
  FALLBACK_MUSIC_SAMPLE_RATE,
  buildStudioFallbackWav,
  resolveFallbackMusicRecipe,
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

  it('synthesizes a valid deterministic 16-bit stereo PCM WAV of the exact requested duration', () => {
    const first = buildStudioFallbackWav({
      durationSeconds: 4,
      styleTemplate: 'sunlit-summer',
      seed: 42,
      sampleRate: 11_025,
    });
    const second = buildStudioFallbackWav({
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
});
