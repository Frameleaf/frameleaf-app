import { mkdir, open, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { StudioMovieStyleTemplate } from 'src/utils/memory-importance.js';
import type { StudioMovieMood } from 'src/utils/studio-movie.js';

export const FALLBACK_MUSIC_SAMPLE_RATE = 44_100;
const CHANNELS = 2;
const BITS_PER_SAMPLE = 16;
const BYTES_PER_FRAME = CHANNELS * (BITS_PER_SAMPLE / 8);
/** Synthesize 0.5 seconds per slice before yielding back to the Node.js event loop. */
const SYNTHESIS_CHUNK_SAMPLES = 22_050;

type TrackRecipe = {
  id: string;
  label: string;
  bpm: number;
  /** Four 3-note chords (MIDI note numbers), one chord per 4-beat bar. */
  chords: readonly (readonly [number, number, number])[];
  /** Octave shift for the gentle bass root. */
  bassOffset: number;
  /** Gentle rhythmic pulse gain (0 for percussion-free templates like in-memoriam). */
  pulseGain: number;
  /** Brightness harmonic weight (0..1). */
  warmth: number;
  /** Arpeggio step pattern (indices into the chord notes). */
  arpPattern: readonly number[];
};

const TEMPLATE_RECIPES: Readonly<Record<StudioMovieStyleTemplate, TrackRecipe>> = {
  postcard: {
    id: 'trail-acoustic',
    label: 'Trail Acoustic',
    bpm: 92,
    chords: [
      [62, 66, 69], // D major
      [59, 62, 66], // Bm
      [55, 59, 62], // G major
      [57, 61, 64], // A major
    ],
    bassOffset: -12,
    pulseGain: 0.24,
    warmth: 0.65,
    arpPattern: [0, 1, 2, 1, 0, 2, 1, 2],
  },
  'cozy-holiday': {
    id: 'cozy-hearth',
    label: 'Cozy Hearth',
    bpm: 82,
    chords: [
      [65, 69, 72], // F major
      [62, 65, 69], // Dm
      [58, 62, 65], // Bb major
      [60, 64, 67], // C major
    ],
    bassOffset: -12,
    pulseGain: 0.16,
    warmth: 0.45,
    arpPattern: [0, 2, 1, 2, 0, 1, 2, 1],
  },
  'sunlit-summer': {
    id: 'sunlit-groove',
    label: 'Sunlit Groove',
    bpm: 116,
    chords: [
      [67, 71, 74], // G major
      [62, 66, 69], // D major
      [64, 67, 71], // Em
      [60, 64, 67], // C major
    ],
    bassOffset: -12,
    pulseGain: 0.34,
    warmth: 0.8,
    arpPattern: [0, 1, 2, 0, 2, 1, 2, 1],
  },
  milestones: {
    id: 'first-light',
    label: 'First Light',
    bpm: 84,
    chords: [
      [60, 64, 67], // C major
      [57, 60, 64], // Am
      [65, 69, 72], // F major
      [67, 71, 74], // G major
    ],
    bassOffset: -12,
    pulseGain: 0.22,
    warmth: 0.58,
    arpPattern: [0, 1, 2, 1, 2, 1, 0, 2],
  },
  alpine: {
    id: 'alpine-swell',
    label: 'Alpine Swell',
    bpm: 78,
    chords: [
      [69, 73, 76], // A major
      [66, 69, 73], // F#m
      [62, 66, 69], // D major
      [64, 68, 71], // E major
    ],
    bassOffset: -12,
    pulseGain: 0.2,
    warmth: 0.52,
    arpPattern: [0, 2, 1, 0, 2, 1, 2, 0],
  },
  everyday: {
    id: 'everyday-folk',
    label: 'Everyday Folk',
    bpm: 96,
    chords: [
      [64, 68, 71], // E major
      [61, 64, 68], // C#m
      [57, 61, 64], // A major
      [59, 63, 66], // B major
    ],
    bassOffset: -12,
    pulseGain: 0.28,
    warmth: 0.7,
    arpPattern: [0, 1, 2, 1, 0, 1, 2, 0],
  },
  documentary: {
    id: 'film-ambient',
    label: 'Film Ambient',
    bpm: 88,
    chords: [
      [57, 60, 64], // Am
      [60, 64, 67], // C major
      [65, 69, 72], // F major
      [62, 65, 69], // Dm
    ],
    bassOffset: -12,
    pulseGain: 0.18,
    warmth: 0.48,
    arpPattern: [0, 1, 2, 0, 1, 2, 1, 0],
  },
  'in-memoriam': {
    id: 'gentle-tribute',
    label: 'Gentle Tribute',
    bpm: 68,
    chords: [
      [62, 65, 69], // Dm
      [58, 62, 65], // Bb major
      [65, 69, 72], // F major
      [60, 64, 67], // C major
    ],
    bassOffset: -12,
    pulseGain: 0,
    warmth: 0.35,
    arpPattern: [0, 1, 2, 1, 0, 2, 1, 0],
  },
};

const MOOD_DEFAULT_TEMPLATE: Readonly<Record<StudioMovieMood, StudioMovieStyleTemplate>> = {
  calm: 'documentary',
  warm: 'postcard',
  upbeat: 'sunlit-summer',
  big: 'milestones',
};

const midiToHz = (midi: number) => 440 * Math.pow(2, (midi - 69) / 12);

export const resolveFallbackMusicRecipe = (options: {
  styleTemplate?: StudioMovieStyleTemplate | null;
  mood?: StudioMovieMood | null;
}): TrackRecipe => {
  if (options.styleTemplate && options.styleTemplate in TEMPLATE_RECIPES) {
    return TEMPLATE_RECIPES[options.styleTemplate];
  }
  const mood = options.mood ?? 'warm';
  return TEMPLATE_RECIPES[MOOD_DEFAULT_TEMPLATE[mood]];
};

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

type FallbackWavParams = {
  sampleRate: number;
  durationSeconds: number;
  recipe: TrackRecipe;
  totalSamples: number;
  dataBytes: number;
  beatSeconds: number;
  barSeconds: number;
  eighthSeconds: number;
  seedPhase: number;
  fadeInSamples: number;
  fadeOutSamples: number;
  chordTable: Array<{ bassW: number; notesW: number[]; leadW: number[] }>;
};

const prepareFallbackWavParams = (options: {
  durationSeconds: number;
  styleTemplate?: StudioMovieStyleTemplate | null;
  mood?: StudioMovieMood | null;
  seed?: number;
  sampleRate?: number;
}): FallbackWavParams => {
  const sampleRate = options.sampleRate ?? FALLBACK_MUSIC_SAMPLE_RATE;
  const durationSeconds = Math.max(1, Math.min(300, Math.round(options.durationSeconds * 1000) / 1000));
  const recipe = resolveFallbackMusicRecipe(options);
  const totalSamples = Math.max(1, Math.floor(durationSeconds * sampleRate));
  const dataBytes = totalSamples * BYTES_PER_FRAME;
  const beatSeconds = 60 / recipe.bpm;
  const barSeconds = beatSeconds * 4;
  const eighthSeconds = beatSeconds / 2;
  const seedPhase = ((options.seed ?? 0) % 7) * 0.13;
  const fadeInSamples = Math.min(Math.floor(0.15 * sampleRate), Math.floor(totalSamples / 4));
  const fadeOutSamples = Math.min(Math.floor(1.2 * sampleRate), Math.floor(totalSamples / 3));

  // Precompute chord frequencies in rad/s for fast sample synthesis
  const chordTable = recipe.chords.map((notes) => ({
    bassW: 2 * Math.PI * midiToHz(notes[0] + recipe.bassOffset),
    notesW: notes.map((midi) => 2 * Math.PI * midiToHz(midi)),
    leadW: notes.map((midi) => 2 * Math.PI * midiToHz(midi + 12)),
  }));

  return {
    sampleRate,
    durationSeconds,
    recipe,
    totalSamples,
    dataBytes,
    beatSeconds,
    barSeconds,
    eighthSeconds,
    seedPhase,
    fadeInSamples,
    fadeOutSamples,
    chordTable,
  };
};

const writeWavHeader = (target: Buffer, dataBytes: number, sampleRate: number) => {
  // Standard 44-byte RIFF/WAVE PCM header
  target.write('RIFF', 0, 'ascii');
  target.writeUInt32LE(36 + dataBytes, 4);
  target.write('WAVE', 8, 'ascii');
  target.write('fmt ', 12, 'ascii');
  target.writeUInt32LE(16, 16);
  target.writeUInt16LE(1, 20); // PCM format
  target.writeUInt16LE(CHANNELS, 22);
  target.writeUInt32LE(sampleRate, 24);
  target.writeUInt32LE(sampleRate * BYTES_PER_FRAME, 28);
  target.writeUInt16LE(BYTES_PER_FRAME, 32);
  target.writeUInt16LE(BITS_PER_SAMPLE, 34);
  target.write('data', 36, 'ascii');
  target.writeUInt32LE(dataBytes, 40);
};

const synthesizeChunk = (
  target: Buffer,
  byteOffset: number,
  startSample: number,
  sampleCount: number,
  params: FallbackWavParams,
) => {
  const {
    sampleRate,
    recipe,
    totalSamples,
    beatSeconds,
    barSeconds,
    eighthSeconds,
    seedPhase,
    fadeInSamples,
    fadeOutSamples,
    chordTable,
  } = params;
  const endSample = startSample + sampleCount;
  let offset = byteOffset;

  for (let i = startSample; i < endSample; i++) {
    const t = i / sampleRate;
    const barIndex = Math.floor(t / barSeconds);
    const barPos = t - barIndex * barSeconds;
    const beatIndex = Math.floor(barPos / beatSeconds);
    const beatPos = barPos - beatIndex * beatSeconds;
    const stepIndex = Math.floor(barPos / eighthSeconds);
    const stepPos = barPos - stepIndex * eighthSeconds;

    const chord = chordTable[barIndex % chordTable.length];

    // 1. Warm sustained pad chord (gentle swell across each bar)
    const padEnv = Math.min(1, barPos / 0.18) * (0.78 + 0.22 * Math.sin((Math.PI * barPos) / barSeconds));
    let padL = 0;
    let padR = 0;
    for (let n = 0; n < chord.notesW.length; n++) {
      const w = chord.notesW[n];
      const base = Math.sin(w * t + seedPhase) + recipe.warmth * 0.28 * Math.sin(2 * w * t);
      const detune = Math.sin(w * 1.003 * t + seedPhase);
      padL += n === 1 ? base : detune;
      padR += n === 1 ? detune : base;
    }
    padL = (padL / 3) * 0.24 * padEnv;
    padR = (padR / 3) * 0.24 * padEnv;

    // 2. Warm root bass anchored on beat 0 & beat 2
    const bassHit = beatPos;
    const bassEnv = (beatIndex === 0 ? 1 : beatIndex === 2 ? 0.72 : 0.35) * Math.exp(-bassHit * 3.2);
    const bass = (Math.sin(chord.bassW * t) * 0.8 + Math.sin(2 * chord.bassW * t) * 0.2) * 0.26 * bassEnv;

    // 3. Soft plucked melody/arpeggio on eighth notes (pan subtly left/right)
    const noteSlot = recipe.arpPattern[stepIndex % recipe.arpPattern.length];
    const arpW = chord.leadW[noteSlot];
    const arpEnv = Math.min(1, stepPos / 0.008) * Math.exp(-stepPos * 5.2);
    const arpTone = (Math.sin(arpW * t) + recipe.warmth * 0.35 * Math.sin(2 * arpW * t)) * 0.18 * arpEnv;
    const pan = stepIndex % 2 === 0 ? 0.62 : 0.38;

    // 4. Clean beat-aligned low kick/woodblock pulse (stronger on downbeat 0 so beat finder locks exact bars)
    let pulse = 0;
    if (recipe.pulseGain > 0 && beatPos < 0.085) {
      const accent = beatIndex === 0 ? 1 : beatIndex === 2 ? 0.7 : 0.45;
      const pitchSweep = 2 * Math.PI * (120 * Math.exp(-beatPos * 28) + 48);
      pulse = Math.sin(pitchSweep * beatPos) * Math.exp(-beatPos * 32) * recipe.pulseGain * accent;
    }

    let left = padL + bass + arpTone * pan + pulse;
    let right = padR + bass + arpTone * (1 - pan) + pulse;

    // Smooth start/end fades
    let gain = 1;
    if (i < fadeInSamples) {
      gain *= i / fadeInSamples;
    }
    const remaining = totalSamples - 1 - i;
    if (remaining < fadeOutSamples) {
      gain *= remaining / fadeOutSamples;
    }

    // Soft-clip limiter prevents any digital clipping while preserving warmth
    left = Math.tanh(left * gain * 1.15) * 0.85;
    right = Math.tanh(right * gain * 1.15) * 0.85;

    target.writeInt16LE(Math.round(left * 32_767), offset);
    target.writeInt16LE(Math.round(right * 32_767), offset + 2);
    offset += BYTES_PER_FRAME;
  }
};

/**
 * Generates a deterministic, royalty-free, beat-aligned stereo 16-bit PCM WAV soundtrack
 * tailored to a Studio movie template or mood so movie creation always works offline
 * even when no local/LAN MusicGen worker is configured. Yields between chunks so long
 * tracks do not block the Node.js event loop.
 */
export const buildStudioFallbackWav = async (options: {
  durationSeconds: number;
  styleTemplate?: StudioMovieStyleTemplate | null;
  mood?: StudioMovieMood | null;
  seed?: number;
  sampleRate?: number;
  signal?: AbortSignal;
}): Promise<{ wav: Buffer; seconds: number; bpm: number; trackId: string; label: string }> => {
  options.signal?.throwIfAborted();
  const params = prepareFallbackWavParams(options);
  const wav = Buffer.alloc(44 + params.dataBytes);
  writeWavHeader(wav, params.dataBytes, params.sampleRate);

  for (let start = 0; start < params.totalSamples; start += SYNTHESIS_CHUNK_SAMPLES) {
    if (start > 0) {
      await yieldToEventLoop();
      options.signal?.throwIfAborted();
    }
    const count = Math.min(SYNTHESIS_CHUNK_SAMPLES, params.totalSamples - start);
    synthesizeChunk(wav, 44 + start * BYTES_PER_FRAME, start, count, params);
  }

  return {
    wav,
    seconds: params.durationSeconds,
    bpm: params.recipe.bpm,
    trackId: params.recipe.id,
    label: params.recipe.label,
  };
};

/** Writes a fallback Studio movie soundtrack WAV file incrementally to `wavPath`. */
export const writeStudioFallbackWav = async (
  wavPath: string,
  options: {
    durationSeconds: number;
    styleTemplate?: StudioMovieStyleTemplate | null;
    mood?: StudioMovieMood | null;
    seed?: number;
    sampleRate?: number;
    signal?: AbortSignal;
  },
): Promise<{ seconds: number; bpm: number; trackId: string; label: string }> => {
  options.signal?.throwIfAborted();
  const params = prepareFallbackWavParams(options);
  await mkdir(dirname(wavPath), { recursive: true });
  const handle = await open(wavPath, 'w');
  try {
    const header = Buffer.alloc(44);
    writeWavHeader(header, params.dataBytes, params.sampleRate);
    await handle.write(header, 0, header.length);

    const chunkSamples = Math.min(SYNTHESIS_CHUNK_SAMPLES, params.totalSamples);
    const chunkBuf = Buffer.allocUnsafe(chunkSamples * BYTES_PER_FRAME);

    for (let start = 0; start < params.totalSamples; start += chunkSamples) {
      if (start > 0) {
        await yieldToEventLoop();
      }
      options.signal?.throwIfAborted();
      const count = Math.min(chunkSamples, params.totalSamples - start);
      synthesizeChunk(chunkBuf, 0, start, count, params);
      const byteLength = count * BYTES_PER_FRAME;
      let written = 0;
      while (written < byteLength) {
        const result = await handle.write(chunkBuf, written, byteLength - written);
        written += result.bytesWritten;
      }
    }
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(wavPath).catch(() => {});
    throw error;
  }
  await handle.close();

  return {
    seconds: params.durationSeconds,
    bpm: params.recipe.bpm,
    trackId: params.recipe.id,
    label: params.recipe.label,
  };
};
