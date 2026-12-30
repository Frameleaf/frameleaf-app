import { detectStudioAiFeatures } from 'src/utils/studio-ai-features.js';

describe('detectStudioAiFeatures', () => {
  it('returns usedAi: false for a plain cut with no AI features', () => {
    const graph = {
      timeline: {
        items: [
          { id: 'clip-1', type: 'video', assetId: 'asset-1', from: 0, durationInFrames: 120 },
          { id: 'clip-2', type: 'audio', assetId: 'asset-2', from: 0, durationInFrames: 120 },
        ],
      },
    };

    expect(detectStudioAiFeatures({ graph, generated: [], manifestEntries: [] })).toEqual({
      usedAi: false,
      features: [],
      description: null,
    });
  });

  it('detects MusicGen AI music on the timeline', () => {
    const graph = {
      timeline: {
        items: [
          { id: 'clip-1', type: 'video', assetId: 'asset-1' },
          { id: 'music-1', type: 'audio', generatedId: 'gen-music-1' },
        ],
      },
    };

    const result = detectStudioAiFeatures({
      graph,
      generated: [{ id: 'gen-music-1', producer: 'musicgen' }],
    });

    expect(result.usedAi).toBe(true);
    expect(result.features).toEqual(['musicgen']);
    expect(result.description).toContain('AI music');
  });

  it('detects subject cut-out, voice clean-up, and restoration', () => {
    const graph = {
      timeline: {
        items: [
          { id: 'clip-1', type: 'video', cutout: { enabled: true, background: 'blur' } },
          { id: 'clip-2', type: 'audio', voiceCleanup: { original: { mediaId: 'a1' } } },
          { id: 'clip-3', type: 'video', restorationId: 'rest-1' },
        ],
      },
    };

    const result = detectStudioAiFeatures({ graph });

    expect(result.usedAi).toBe(true);
    expect(result.features).toEqual(['cutout', 'voice-cleanup', 'restoration']);
    expect(result.description).toBe('Studio export with subject cut-out, voice clean-up, AI restoration');
  });

  it('detects restoration from resolved manifest entries', () => {
    const result = detectStudioAiFeatures({
      graph: { timeline: { items: [{ id: 'clip-1', type: 'video' }] } },
      manifestEntries: [{ restorationId: 'rest-1', key: 'restoration:rest-1' }],
    });

    expect(result.usedAi).toBe(true);
    expect(result.features).toEqual(['restoration']);
  });
});
