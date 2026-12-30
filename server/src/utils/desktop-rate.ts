import z from 'zod';

/** Minimum and maximum plausible single-item duration (ms) for a Desktop ML task or qualification run. */
const MIN_DURATION_MS = 1;
const MAX_DURATION_MS = 600_000;
/** Minimum overall first-scan items/hour floor, matching the setup estimate helper. */
const MIN_SCAN_PER_HOUR = 300;
/** Number of initial job samples written immediately before throttling metadata writes. */
const IMMEDIATE_JOB_SAMPLES = 5;
/** Periodic write interval after the initial job samples. */
const PERIODIC_JOB_SAMPLE_INTERVAL = 20;
/** Fractional change in perHour that triggers an immediate metadata write even between intervals. */
const SIGNIFICANT_RATE_SHIFT = 0.15;
/** Smoothing factor for job duration EMA once past the initial sample window. */
const EMA_ALPHA = 0.2;
/** Number of job samples averaged equally before switching to EMA. */
const AVERAGE_WINDOW = 10;

export const DesktopWorkloadRateSourceSchema = z.enum(['qualification', 'jobs']);
export type DesktopWorkloadRateSource = z.infer<typeof DesktopWorkloadRateSourceSchema>;

export const DesktopWorkloadRateSchema = z.object({
  perHour: z.number().positive(),
  durationMs: z.number().positive(),
  samples: z.number().int().positive(),
  source: DesktopWorkloadRateSourceSchema,
  modelKey: z.string().min(1).max(256),
  updatedAt: z.string(),
});
export type DesktopWorkloadRate = z.infer<typeof DesktopWorkloadRateSchema>;
export type DesktopWorkloadRatesMap = Record<string, DesktopWorkloadRate>;

const DesktopWorkloadRatesRecordSchema = z.record(z.string(), DesktopWorkloadRateSchema);

/** Converts a single-item duration in milliseconds to an items-per-hour rate, or null when out of bounds. */
export const rateFromDurationMs = (durationMs: number | null | undefined): number | null => {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs)) return null;
  if (durationMs < MIN_DURATION_MS || durationMs > MAX_DURATION_MS) return null;
  return Math.max(1, Math.round(3_600_000 / durationMs));
};

/** Parses stored per-workload Desktop rates from telemetry metadata, dropping malformed entries. */
export const parseDesktopWorkloadRates = (raw: unknown): DesktopWorkloadRatesMap => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const parsed = DesktopWorkloadRatesRecordSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const clean: DesktopWorkloadRatesMap = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const entry = DesktopWorkloadRateSchema.safeParse(value);
    if (entry.success) clean[key] = entry.data;
  }
  return clean;
};

/**
 * Records a workload rate measured during qualification. Keeps an established job-based rate for the
 * same model key so renewing or re-qualifying does not discard real throughput measurements.
 */
export const recordQualificationRate = (
  existing: DesktopWorkloadRatesMap,
  input: { workload: string; modelKey: string; durationMs: number; now?: string },
): DesktopWorkloadRatesMap | null => {
  const perHour = rateFromDurationMs(input.durationMs);
  if (perHour === null) return null;
  const previous = existing[input.workload];
  if (previous && previous.source === 'jobs' && previous.samples >= 3 && previous.modelKey === input.modelKey) {
    return null;
  }
  return {
    ...existing,
    [input.workload]: {
      perHour,
      durationMs: Math.round(input.durationMs * 100) / 100,
      samples: 1,
      source: 'qualification',
      modelKey: input.modelKey,
      updatedAt: input.now ?? new Date().toISOString(),
    },
  };
};

/**
 * Records a workload rate from a completed Desktop job. Uses an exact average for the first few jobs
 * and an exponential moving average thereafter, and signals when the updated map should be persisted.
 */
export const recordJobRate = (
  existing: DesktopWorkloadRatesMap,
  input: { workload: string; modelKey: string; durationMs: number; now?: string },
): { rates: DesktopWorkloadRatesMap; shouldPersist: boolean } | null => {
  const singlePerHour = rateFromDurationMs(input.durationMs);
  if (singlePerHour === null) return null;
  const previous = existing[input.workload];
  const sameJobSeries = previous && previous.source === 'jobs' && previous.modelKey === input.modelKey;
  const samples = sameJobSeries ? previous.samples + 1 : 1;
  const durationMs = sameJobSeries
    ? samples <= AVERAGE_WINDOW
      ? (previous.durationMs * previous.samples + input.durationMs) / samples
      : previous.durationMs * (1 - EMA_ALPHA) + input.durationMs * EMA_ALPHA
    : input.durationMs;
  const perHour = rateFromDurationMs(durationMs);
  if (perHour === null) return null;

  const shift = previous && previous.perHour > 0 ? Math.abs(perHour - previous.perHour) / previous.perHour : 1;
  const shouldPersist =
    samples <= IMMEDIATE_JOB_SAMPLES || samples % PERIODIC_JOB_SAMPLE_INTERVAL === 0 || shift >= SIGNIFICANT_RATE_SHIFT;

  return {
    rates: {
      ...existing,
      [input.workload]: {
        perHour,
        durationMs: Math.round(durationMs * 100) / 100,
        samples,
        source: 'jobs',
        modelKey: input.modelKey,
        updatedAt: input.now ?? new Date().toISOString(),
      },
    },
    shouldPersist,
  };
};

/**
 * Overall first-scan items per hour for a Desktop from its measured scan workloads (clip, face, ocr).
 * When all three are measured, combines their per-item times directly; when only CLIP is measured,
 * applies the same 4× full-scan factor that Setup uses for a server embedding timing.
 */
export const desktopScanPerHour = (rates: DesktopWorkloadRatesMap | null | undefined): number | null => {
  if (!rates) return null;
  const clip = rates.clip?.durationMs;
  const face = rates.face?.durationMs;
  const ocr = rates.ocr?.durationMs;
  if (!clip || !Number.isFinite(clip) || clip <= 0) return null;
  const hasFace = typeof face === 'number' && Number.isFinite(face) && face > 0;
  const hasOcr = typeof ocr === 'number' && Number.isFinite(ocr) && ocr > 0;
  const totalMs =
    hasFace && hasOcr ? clip + face + ocr : hasFace ? clip + face + clip : hasOcr ? clip * 2 + ocr : clip * 4;
  return Math.max(MIN_SCAN_PER_HOUR, Math.round(3_600_000 / totalMs));
};
