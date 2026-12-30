import { studioGraphUsesAi } from './ai-features';

describe('studioGraphUsesAi', () => {
  it('returns false for a plain cut', () => {
    expect(
      studioGraphUsesAi({
        timeline: {
          items: [
            { id: 'c1', type: 'video', assetId: 'a1' },
            { id: 'c2', type: 'audio', assetId: 'a2' },
          ],
        },
      }),
    ).toBe(false);
  });

  it('returns true for MusicGen, cut-out, voice clean-up, or restoration', () => {
    expect(studioGraphUsesAi({ timeline: { items: [{ type: 'audio', source: 'musicgen' }] } })).toBe(true);
    expect(studioGraphUsesAi({ timeline: { items: [{ type: 'video', cutout: { enabled: true } }] } })).toBe(true);
    expect(
      studioGraphUsesAi({ timeline: { items: [{ type: 'audio', voiceCleanup: { original: { mediaId: 'a1' } } }] } }),
    ).toBe(true);
    expect(studioGraphUsesAi({ timeline: { items: [{ type: 'video', restorationId: 'r1' }] } })).toBe(true);
  });
});
