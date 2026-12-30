/**
 * FL-1621: Reference oracle and goldens for Studio timeline generators
 * (`studio/spec/generators.md`). Engine-free, deterministic visual + audio goldens.
 */

export const GENERATOR_KINDS = Object.freeze(['bars-and-tone', 'gradient', 'countdown', 'slug']);

export const SMPTE_TOP_BARS = Object.freeze([
  '#c0c0c0', '#c0c000', '#00c0c0', '#00c000', '#c000c0', '#c00000', '#0000c0',
]);
export const SMPTE_CASTELLATION_BARS = Object.freeze([
  '#0000c0', '#131313', '#c000c0', '#131313', '#00c0c0', '#131313', '#c0c0c0',
]);
export const SMPTE_BOTTOM_LEFT_BARS = Object.freeze(['#00214c', '#ffffff', '#32006a', '#131313']);
export const SMPTE_PLUGE_BARS = Object.freeze(['#090909', '#131313', '#1d1d1d']);
export const SMPTE_BOTTOM_RIGHT_BAR = '#131313';

export const GENERATOR_SAMPLE_RATE = 48_000;
export const GENERATOR_TONE_HZ = 1000;
export const GENERATOR_TONE_AMPLITUDE = 0.1;

/** Reference hex colour at normalized coordinate (u, v) in [0, 1) x [0, 1) for SMPTE bars. */
export function smpteBarColorAt(u, v) {
  const x = Math.max(0, Math.min(0.999999, u));
  const y = Math.max(0, Math.min(0.999999, v));
  if (y < 0.67) return SMPTE_TOP_BARS[Math.floor(x * 7)];
  if (y < 0.75) return SMPTE_CASTELLATION_BARS[Math.floor(x * 7)];
  if (x < 5 / 7) return SMPTE_BOTTOM_LEFT_BARS[Math.floor((x / (5 / 7)) * 4)];
  if (x < 6 / 7) return SMPTE_PLUGE_BARS[Math.floor(((x - 5 / 7) / (1 / 7)) * 3)];
  return SMPTE_BOTTOM_RIGHT_BAR;
}

/** Reference countdown state from spec G3. */
export function countdownStateAt(relativeFrame, durationInFrames, fps) {
  const totalSeconds = Math.max(1, Math.ceil(durationInFrames / fps));
  const elapsedSeconds = Math.floor(Math.max(0, relativeFrame) / fps);
  const displayNumber = Math.max(1, totalSeconds - elapsedSeconds);
  const sweepProgress = (Math.max(0, relativeFrame) - elapsedSeconds * fps) / fps;
  return { displayNumber, sweepProgress, totalSeconds, elapsedSeconds };
}

/** Reference audio sample at `sampleIndex` from spec G5. */
export function generatorAudioSampleAt(kind, sampleIndex, fps, sampleRate = GENERATOR_SAMPLE_RATE) {
  const t = sampleIndex / sampleRate;
  if (kind === 'bars-and-tone') {
    return GENERATOR_TONE_AMPLITUDE * Math.sin(2 * Math.PI * GENERATOR_TONE_HZ * t);
  }
  if (kind === 'countdown') {
    const frameAtSample = Math.floor(t * fps);
    const fpsInt = Math.max(1, Math.round(fps));
    if (frameAtSample % fpsInt === 0) {
      return GENERATOR_TONE_AMPLITUDE * Math.sin(2 * Math.PI * GENERATOR_TONE_HZ * t);
    }
    return 0;
  }
  return 0;
}

/** Reference RMS amplitude over `[startSample, endSample)`. */
export function measureRms(kind, startSample, endSample, fps, sampleRate = GENERATOR_SAMPLE_RATE) {
  let sumSq = 0;
  const count = Math.max(1, endSample - startSample);
  for (let i = startSample; i < endSample; i++) {
    const s = generatorAudioSampleAt(kind, i, fps, sampleRate);
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / count);
}
