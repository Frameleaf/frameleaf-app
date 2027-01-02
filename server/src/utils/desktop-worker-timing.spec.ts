import { describe, expect, it } from 'vitest';
import { desktopChecksIn } from 'src/utils/desktop-worker-timing.js';

describe('desktopChecksIn (FL-2543)', () => {
  const now = Date.parse('2027-01-01T12:00:00Z');
  const ago = (seconds: number) => new Date(now - seconds * 1000);

  it('waits for the five-minute check-in of a desktop without AI models', () => {
    expect(desktopChecksIn(ago(310), false, now)).toBe(true);
    expect(desktopChecksIn(ago(400), false, now)).toBe(false);
  });

  it('gives up sooner on a desktop that has models, and on one never seen', () => {
    expect(desktopChecksIn(ago(100), true, now)).toBe(true);
    expect(desktopChecksIn(ago(310), true, now)).toBe(false);
    expect(desktopChecksIn(null, false, now)).toBe(false);
  });
});
