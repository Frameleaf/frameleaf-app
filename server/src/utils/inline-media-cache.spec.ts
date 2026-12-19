import {
  clearInlineMediaCaches,
  stashInlinePalette,
  stashInlineQuality,
  takeInlinePalette,
  takeInlineQuality,
} from 'src/utils/inline-media-cache.js';

describe('inline media handoff cache', () => {
  afterEach(() => {
    clearInlineMediaCaches();
    vi.useRealTimers();
  });

  it('returns stashed palette and quality entries once and separates original from edited', () => {
    const palette = {
      swatches: [{ hex: '#112233', weight: 1, oklab: [0.2, 0, 0] as [number, number, number] }],
      hasTransparency: false,
    };
    const quality = { mean: 120, contrast: 30, entropy: 6, sharpness: 3, thumbnailScore: 100 };

    stashInlinePalette('asset-1', false, palette);
    stashInlineQuality('asset-1', quality);

    expect(takeInlinePalette('asset-1', true)).toBeUndefined();
    expect(takeInlinePalette('asset-1', false)).toEqual(palette);
    expect(takeInlinePalette('asset-1', false)).toBeUndefined();

    expect(takeInlineQuality('asset-1')).toEqual(quality);
    expect(takeInlineQuality('asset-1')).toBeUndefined();
  });

  it('expires stale entries after TTL', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-19T00:00:00Z'));
    stashInlineQuality('asset-2', { mean: 100, contrast: 20, entropy: 5, sharpness: 2, thumbnailScore: 80 });

    vi.advanceTimersByTime(16 * 60 * 1000);
    expect(takeInlineQuality('asset-2')).toBeUndefined();
  });
});
