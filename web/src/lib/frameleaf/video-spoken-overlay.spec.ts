import { describe, expect, it } from 'vitest';
import {
  SPOKEN_OVERLAY_STORAGE_KEY,
  buildSpokenOverlayCues,
  formatCueTime,
  readSpokenOverlayEnabled,
  writeSpokenOverlayEnabled,
} from './video-spoken-overlay';

describe('video spoken overlay preference', () => {
  it('defaults to enabled and persists on/off choices', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    };

    expect(readSpokenOverlayEnabled(storage)).toBe(true);
    writeSpokenOverlayEnabled(false, storage);
    expect(store.get(SPOKEN_OVERLAY_STORAGE_KEY)).toBe('off');
    expect(readSpokenOverlayEnabled(storage)).toBe(false);
    writeSpokenOverlayEnabled(true, storage);
    expect(readSpokenOverlayEnabled(storage)).toBe(true);
  });

  it('formats cue timestamps cleanly', () => {
    expect(formatCueTime(0)).toBe('00:00');
    expect(formatCueTime(65)).toBe('01:05');
    expect(formatCueTime(3661)).toBe('1:01:01');
  });

  it('builds sorted cues from moments with transcripts or captions', () => {
    const cues = buildSpokenOverlayCues([
      { id: 'm2', timestampMs: 14_500, caption: 'Lantern light', transcript: null },
      { id: 'm1', timestampMs: 3000, caption: null, transcript: 'We made it right before sunrise.' },
      { id: 'm3', timestampMs: 8000, caption: null, transcript: '' },
    ]);

    expect(cues).toHaveLength(2);
    expect(cues[0]).toMatchObject({ id: 'm1', timeSeconds: 3, isMoment: false });
    expect(cues[1]).toMatchObject({ id: 'm2', timeSeconds: 14.5, isMoment: true });
  });
});
