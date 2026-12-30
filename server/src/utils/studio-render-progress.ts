import { MediaOperationKind, MediaOperationStatus, RenderWorkerRefusalReason } from 'src/enum.js';

export type StudioRenderStage = 'preparing' | 'rendering' | 'finalising';
export type StudioRenderReport = { stage: StudioRenderStage; unit?: 'frames' };
type Sample = { at: number; frames: number };
export type StudioRenderMeasurement = {
  attempt: number;
  stage: StudioRenderStage;
  unit: 'frames' | null;
  processed: number;
  total: number | null;
  lastProgressAt: number;
  samples: Sample[];
};
const STAGES: StudioRenderStage[] = ['preparing', 'rendering', 'finalising'];
const finiteCount = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const measurementOf = (value: unknown): StudioRenderMeasurement | undefined => {
  const stored = value as StudioRenderMeasurement | undefined;
  return stored &&
    finiteCount(stored.attempt) &&
    STAGES.includes(stored.stage) &&
    finiteCount(stored.processed) &&
    (stored.total === null || finiteCount(stored.total)) &&
    (stored.unit === 'frames' || stored.unit === null) &&
    Number.isFinite(stored.lastProgressAt) &&
    Math.abs(stored.lastProgressAt) <= 8.64e15 &&
    Array.isArray(stored.samples) &&
    stored.samples.length <= 8 &&
    stored.samples.every(
      (sample, index) =>
        sample &&
        Number.isFinite(sample.at) &&
        Math.abs(sample.at) <= 8.64e15 &&
        finiteCount(sample.frames) &&
        (index === 0 || (sample.at > stored.samples[index - 1].at && sample.frames > stored.samples[index - 1].frames)),
    )
    ? stored
    : undefined;
};

/**
 * A claim attempt owns its measurements; duplicates cannot refresh the last meaningful progress. The total may
 * grow: an HDR10 film that can't take its brightness values in place is drawn a second time.
 */
export const advanceStudioRenderProgress = (
  previous: unknown,
  attempt: number,
  report: StudioRenderReport,
  processed: number,
  total: number | null,
  now: number,
): StudioRenderMeasurement | null => {
  if (!finiteCount(processed) || (total !== null && (!finiteCount(total) || processed > total))) return null;
  const stored = measurementOf(previous);
  const prior = stored?.attempt === attempt ? stored : undefined;
  const unit = report.unit ?? null;
  const sameCursor = prior?.stage === report.stage && prior?.unit === unit;
  // A report without a total keeps the one that is known, or a smaller one could follow it.
  if (total === null && sameCursor && prior.total !== null && processed <= prior.total) total = prior.total;
  if (
    prior &&
    (STAGES.indexOf(report.stage) < STAGES.indexOf(prior.stage) ||
      now < prior.lastProgressAt ||
      (sameCursor &&
        (processed < prior.processed || (total !== null && prior.total !== null && total < prior.total))) ||
      (prior.stage === report.stage && prior.unit === 'frames' && unit !== 'frames'))
  )
    return null;
  const changed = !prior || !sameCursor || processed > prior.processed;
  const samples = sameCursor && prior.total === total ? [...prior.samples] : [];
  if (
    report.stage === 'rendering' &&
    unit === 'frames' &&
    (samples.length === 0 || (processed > samples.at(-1)!.frames && now > samples.at(-1)!.at))
  ) {
    samples.push({ at: now, frames: processed });
  }
  return {
    attempt,
    stage: report.stage,
    unit,
    processed,
    total,
    lastProgressAt: changed ? now : prior!.lastProgressAt,
    samples: samples.slice(-8),
  };
};

export const studioRenderProgressOf = (operation: {
  kind: string;
  status: string;
  attempt: number;
  result: Record<string, unknown> | null;
}) => {
  if (operation.kind !== MediaOperationKind.StudioExport) return null;
  const stored = measurementOf(operation.result?.studioRenderProgress);
  const measurement = stored?.attempt === operation.attempt ? stored : undefined;
  const stage: StudioRenderStage =
    operation.status === MediaOperationStatus.Validating
      ? 'finalising'
      : [MediaOperationStatus.Preparing, MediaOperationStatus.Queued].includes(operation.status as MediaOperationStatus)
        ? 'preparing'
        : (measurement?.stage ?? 'rendering');
  const first = measurement?.samples[0];
  const last = measurement?.samples.at(-1);
  const rate =
    operation.status === MediaOperationStatus.Rendering &&
    stage === 'rendering' &&
    measurement &&
    measurement.samples.length >= 3 &&
    first &&
    last &&
    last.at - first.at >= 2000 &&
    last.frames > first.frames
      ? (last.frames - first.frames) / ((last.at - first.at) / 1000)
      : null;
  return {
    stage,
    lastProgressAt: measurement ? new Date(measurement.lastProgressAt).toISOString() : null,
    framesPerSecond: rate,
    remainingRenderSeconds:
      rate && measurement?.total !== null && measurement?.total !== undefined
        ? Math.max(0, (measurement.total - measurement.processed) / rate)
        : null,
  };
};

const EXPORT_FAILURE_GUIDANCE = new Map<string, string>([
  [
    'bundled_effects_need_gpu',
    'This project uses effects, transitions or blend modes that the machine-learning container could not draw. Ask your administrator to update that container, or remove them, then export again from Studio.',
  ],
  ['bundled_missing_media', 'Relink the missing media in Studio and confirm source access, then export again.'],
  [
    'bundled_no_audio',
    'Check the timeline audio and mute settings. Add audible audio, or choose a video export, then export again from Studio.',
  ],
  ['bundled_empty_timeline', 'Add a clip to the timeline before exporting again from Studio.'],
  ['bundled_invalid_range', 'Choose an export range within the timeline, then export again from Studio.'],
  [
    'bundled_captions_changed',
    'The captions changed after this export was queued. Save the project, review the captions, then export again from Studio.',
  ],
  [
    'bundled_captions_unsupported',
    'Review the caption mode and format. Use burned-in captions or a supported SDR video format, or remove subtitle items for an HDR export without captions, then export again from Studio.',
  ],
  [
    'bundled_subtitles_unsupported',
    'Review the caption mode and format. Use burned-in captions or a supported SDR video format, or remove subtitle items for an HDR export without captions, then export again from Studio.',
  ],
  [
    'bundled_hdr_unsupported',
    'For an HDR picture, choose MP4 with HEVC Main10 on a qualified HDR worker, then export again from Studio.',
  ],
  [
    'bundled_hdr_resolution',
    'Export an HDR master at the project size and original shape, or choose an SDR video format for a different size or shape.',
  ],
  [
    'bundled_invalid_mastering',
    'Review the HDR mastering display settings used to grade the project, then export again from Studio.',
  ],
  [
    'bundled_hdr_mastering_exceeded',
    'The picture exceeds the declared HDR mastering display. Review the grading and mastering display settings, then export again.',
  ],
  [
    'bundled_hdr_master_failed',
    'The HDR master could not be completed or verified. Check the worker’s HDR encoder support and export settings, then export again from Studio.',
  ],
  [
    'bundled_lottie_dependencies',
    'A Lottie animation reads images or fonts stored outside its file. Embed them in the animation, or export with a dedicated render worker.',
  ],
  [
    'bundled_inputs_too_large',
    'Choose a worker with a larger input size limit, or reduce the project’s source media, then export again from Studio.',
  ],
  [
    'bundled_invalid_graph',
    'This project could not be read. Open it in Studio, check that it plays and save it, then export again.',
  ],
  [
    'bundled_unsupported_item',
    'This project uses a kind of clip that this render worker cannot draw. Remove that clip, or export with a dedicated render worker.',
  ],
  [
    'bundled_unsupported_resource',
    'This project uses a kind of file that this render worker cannot read. Remove it from the project, or export with a dedicated render worker.',
  ],
  [
    'bundled_hdr_needs_gpu',
    'This render worker could not draw the HDR picture. Choose an SDR video format, or export with another render worker.',
  ],
  [
    'bundled_font_missing',
    'A title uses a font that this export did not include. Open the project in Studio, choose the title’s font again and save, then export again.',
  ],
  [
    'bundled_font_refused',
    'A font used by this project changed or could not be read. Export again from Studio. If it stops again, choose another font for the title.',
  ],
  [
    'bundled_unsupported_source',
    'A clip uses media from outside your library. Add that file to the library and relink the clip, then export again from Studio.',
  ],
  [
    'bundled_stalled',
    'The export got stuck: nothing moved for an hour, so it was stopped. Export again from Studio. If it gets stuck again, restart the render worker.',
  ],
  [
    RenderWorkerRefusalReason.WallClockExceeded,
    'The export took longer than the render worker allows. Choose a shorter range or a smaller size, then export again from Studio.',
  ],
]);

/** FL-2117: the only codes that mean the render worker itself is the problem. */
const WORKER_FAILURES: ReadonlySet<string> = new Set([
  'bundled_worker_stopped',
  'worker_lost',
  'lease_expired',
  'device_lost',
  RenderWorkerRefusalReason.InvalidCredential,
  RenderWorkerRefusalReason.WorkerRevoked,
  RenderWorkerRefusalReason.SessionExpired,
  RenderWorkerRefusalReason.ConformanceStale,
  RenderWorkerRefusalReason.ConformanceReplayed,
  RenderWorkerRefusalReason.EngineDigestMismatch,
  RenderWorkerRefusalReason.SoftwareRenderer,
  RenderWorkerRefusalReason.DestinationMismatch,
  RenderWorkerRefusalReason.WorkerMismatch,
  RenderWorkerRefusalReason.ScopeExceeded,
  RenderWorkerRefusalReason.DestinationUnavailable,
]);

/** Worker error text can contain paths or credentials. Only fixed, actionable copy leaves the server. */
export const studioExportFailure = (code: string | null): string => {
  const guidance = EXPORT_FAILURE_GUIDANCE.get(code ?? '');
  if (guidance) return guidance;
  if (code && WORKER_FAILURES.has(code)) {
    return 'The render worker stopped or cannot be reached. Check that it is running, then export again from Studio.';
  }
  if (
    code &&
    /(?:(?:source|input|media|project).*(?:changed|unavailable|missing|access)|manifest_incomplete)/.test(code)
  ) {
    return 'Check that the project and its sources are still available, then export again from Studio.';
  }
  if (code && /(?:too_large|storage|output_limit|output_bytes|quota)/.test(code)) {
    return 'Check available storage and the export size limits, then export again from Studio.';
  }
  if (code && /(?:unsupported|unqualified|needs_10bit|reframe_|gpu_memory_insufficient)/.test(code)) {
    return 'The render worker cannot make a film with these export settings. Choose another format, size or shape, then export again from Studio.';
  }
  if (code === 'studio_export_publish_failed') {
    return 'The film was made but could not be saved to your library. Check that the library storage has free space and can be written to, then export again from Studio.';
  }
  return 'The export stopped before it was finished. Export again from Studio. If it stops again, the server log says why.';
};
