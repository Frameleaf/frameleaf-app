import {
  clearInlineMediaCaches,
  stashInlinePalette,
  stashInlineQuality,
  takeInlinePalette,
  takeInlineQuality,
} from 'src/utils/inline-media-cache.js';

const crop = (width: number) => ({ action: 'crop', parameters: { x: 0, y: 0, width, height: 10 } });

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

    stashInlinePalette('asset-1', [], palette);
    stashInlineQuality('asset-1', quality);

    expect(takeInlinePalette('asset-1', [crop(1)])).toBeUndefined();
    expect(takeInlinePalette('asset-1', [])).toEqual(palette);
    expect(takeInlinePalette('asset-1', [])).toBeUndefined();

    expect(takeInlineQuality('asset-1')).toEqual(quality);
    expect(takeInlineQuality('asset-1')).toBeUndefined();
  });

  it('never hands the palette of one edit to another edit of the same photo (FL-2212)', () => {
    const palette = { swatches: [], hasTransparency: false };
    stashInlinePalette('asset-1', [crop(1)], palette);
    expect(takeInlinePalette('asset-1', [crop(2)])).toBeUndefined();
    expect(takeInlinePalette('asset-1', [crop(1), crop(2)])).toBeUndefined();
    expect(takeInlinePalette('asset-1', [{ id: 'row', ...crop(1) } as never])).toEqual(palette);
  });

  it('expires stale entries after TTL', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-19T00:00:00Z'));
    stashInlineQuality('asset-2', { mean: 100, contrast: 20, entropy: 5, sharpness: 2, thumbnailScore: 80 });

    vi.advanceTimersByTime(16 * 60 * 1000);
    expect(takeInlineQuality('asset-2')).toBeUndefined();
  });
});
