import {
  ROTATION_CONFIDENCE_MARGIN,
  hasExplicitExifOrientation,
  scoreRotationEmbeddings,
} from 'src/utils/rotation-detection.js';

describe('rotation-detection', () => {
  const uprightPrompt = new Float32Array([1, 0, 0, 0]);
  const rotatedPrompt = new Float32Array([0, 1, 0, 0]);

  describe('hasExplicitExifOrientation', () => {
    it('returns false when unset or normal', () => {
      expect(hasExplicitExifOrientation(null)).toBe(false);
      expect(hasExplicitExifOrientation(undefined)).toBe(false);
      expect(hasExplicitExifOrientation('')).toBe(false);
      expect(hasExplicitExifOrientation('1')).toBe(false);
      expect(hasExplicitExifOrientation('Horizontal (normal)')).toBe(false);
    });

    it('returns true for rotated EXIF orientations', () => {
      expect(hasExplicitExifOrientation('6')).toBe(true);
      expect(hasExplicitExifOrientation('Rotate 90 CW')).toBe(true);
      expect(hasExplicitExifOrientation('3')).toBe(true);
      expect(hasExplicitExifOrientation('8')).toBe(true);
    });
  });

  describe('scoreRotationEmbeddings', () => {
    it('returns null when 0 degrees is already the best upright orientation', () => {
      const result = scoreRotationEmbeddings(
        {
          0: new Float32Array([0.95, 0.05, 0, 0]),
          90: new Float32Array([0.2, 0.8, 0, 0]),
          180: new Float32Array([0.1, 0.9, 0, 0]),
          270: new Float32Array([0.2, 0.8, 0, 0]),
        },
        [uprightPrompt],
        [rotatedPrompt],
      );
      expect(result).toBeNull();
    });

    it('detects 90-degree clockwise rotation when it beats 0 degrees by the calibrated margin', () => {
      const result = scoreRotationEmbeddings(
        {
          0: new Float32Array([0.2, 0.8, 0, 0]),
          90: new Float32Array([0.95, 0.05, 0, 0]),
          180: new Float32Array([0.1, 0.9, 0, 0]),
          270: new Float32Array([0.15, 0.85, 0, 0]),
        },
        [uprightPrompt],
        [rotatedPrompt],
      );
      expect(result).not.toBeNull();
      expect(result!.degrees).toBe(90);
      expect(result!.margin).toBeGreaterThan(ROTATION_CONFIDENCE_MARGIN);
      expect(result!.confidence).toBeGreaterThan(0.9);
    });

    it('detects 180-degree upside-down photo', () => {
      const result = scoreRotationEmbeddings(
        {
          0: new Float32Array([0.1, 0.9, 0, 0]),
          90: new Float32Array([0.2, 0.8, 0, 0]),
          180: new Float32Array([0.96, 0.04, 0, 0]),
          270: new Float32Array([0.2, 0.8, 0, 0]),
        },
        [uprightPrompt],
        [rotatedPrompt],
      );
      expect(result).not.toBeNull();
      expect(result!.degrees).toBe(180);
    });

    it('returns null when margin is below threshold or ambiguous between 90 and 270', () => {
      const ambiguous = scoreRotationEmbeddings(
        {
          0: new Float32Array([0.4, 0.6, 0, 0]),
          90: new Float32Array([0.85, 0.15, 0, 0]),
          180: new Float32Array([0.1, 0.9, 0, 0]),
          270: new Float32Array([0.85, 0.15, 0, 0]),
        },
        [uprightPrompt],
        [rotatedPrompt],
      );
      expect(ambiguous).toBeNull();
    });
  });
});
