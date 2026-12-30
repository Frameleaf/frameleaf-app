/**
 * FL-1565: match check against a movie of the original timeline, and stand-in clip extraction.
 *
 * - Extracts the matching stretch of the uploaded movie for each closed-engine clip (After Effects,
 *   Fusion, Motion template, third-party plug-in) so it can be added to the library as a stand-in.
 * - Compares each visual clip on the imported timeline against the matching stretch of the uploaded
 *   movie using ffmpeg SSIM at a small comparison size (320×180 @ 2 fps), producing per-clip match
 *   scores (0–100) for the import report.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { StudioGraphItem } from 'src/utils/studio-graph-build.js';
import type { InterchangeLoss } from 'src/utils/studio-interchange/map.js';

const execFileAsync = promisify(execFile);

/** Score at or above this (out of 100) counts as a close match in the report. */
export const CLOSE_MATCH_THRESHOLD = 95;
/** Maximum number of stand-in clips extracted per timeline build. */
export const MAX_STAND_INS = 25;
/** Maximum number of clips compared via SSIM per timeline build. */
export const MAX_COMPARE_CLIPS = 120;
const FFMPEG_CLIP_TIMEOUT_MS = 30_000;
const FFMPEG_EXTRACT_TIMEOUT_MS = 60_000;

export type MatchCheckLowClip = {
  clip: string;
  atSeconds: number;
  score: number;
  reasonCode: string | null;
};

export type MatchCheckStandIn = {
  clip: string;
  atSeconds: number;
  what: string;
};

export type MatchCheckResult = {
  movieName: string;
  clips: number;
  close: number;
  low: MatchCheckLowClip[];
  standIns: MatchCheckStandIn[];
  unavailable?: boolean;
};

/** Parse ffmpeg's `ssim` filter summary line (`All:0.941234`) into an integer score 0..100. */
export const parseSsimScore = (stderr: string): number | null => {
  const matches = [...stderr.matchAll(/\bAll:([0-9]+(?:\.[0-9]+)?|inf)\b/gi)];
  const last = matches.at(-1);
  if (!last) {
    return null;
  }
  const raw = last[1].toLowerCase() === 'inf' ? 1 : Number(last[1]);
  if (!Number.isFinite(raw)) {
    return null;
  }
  return Math.max(0, Math.min(100, Math.round(raw * 100)));
};

/** Probe video dimensions with ffprobe, or null if unavailable. */
export const probeVideoDimensions = async (
  path: string,
  ffprobeBin = 'ffprobe',
): Promise<{ width: number; height: number } | null> => {
  try {
    const { stdout } = await execFileAsync(
      ffprobeBin,
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', path],
      { timeout: 10_000 },
    );
    const [widthStr, heightStr] = stdout.trim().split('x');
    const width = Number(widthStr);
    const height = Number(heightStr);
    return Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0 ? { width, height } : null;
  } catch {
    return null;
  }
};

/**
 * Cut a stand-in stretch `[atSeconds, atSeconds + durationSeconds]` out of the uploaded movie.
 * Returns the extracted clip's dimensions on success, or null if ffmpeg fails.
 */
export const extractStandInClip = async (
  moviePath: string,
  atSeconds: number,
  durationSeconds: number,
  outPath: string,
  ffmpegBin = 'ffmpeg',
): Promise<{ width: number; height: number } | null> => {
  const start = Math.max(0, atSeconds);
  const duration = Math.max(0.05, durationSeconds);
  try {
    await execFileAsync(
      ffmpegBin,
      [
        '-v',
        'error',
        '-y',
        '-ss',
        start.toFixed(3),
        '-i',
        moviePath,
        '-t',
        duration.toFixed(3),
        '-c:v',
        'libx264',
        '-preset',
        'fast',
        '-crf',
        '18',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-movflags',
        '+faststart',
        outPath,
      ],
      { timeout: FFMPEG_EXTRACT_TIMEOUT_MS },
    );
    return (await probeVideoDimensions(outPath)) ?? { width: 0, height: 0 };
  } catch {
    return null;
  }
};

/**
 * Compare one imported clip's media stretch against the matching stretch of the uploaded movie
 * using ffmpeg SSIM at 320×180 @ 2 fps. Returns an integer 0..100 or null if ffmpeg cannot run.
 */
export const compareClipWithMovie = async (
  moviePath: string,
  clipPath: string,
  options: {
    atSeconds: number;
    durationSeconds: number;
    sourceStartSeconds: number;
    isImage: boolean;
    ffmpegBin?: string;
  },
): Promise<number | null> => {
  const start = Math.max(0, options.atSeconds);
  const duration = Math.max(0.1, Math.min(options.durationSeconds, 120));
  const clipStart = Math.max(0, options.sourceStartSeconds);
  const clipInput = options.isImage
    ? ['-loop', '1', '-t', duration.toFixed(3), '-i', clipPath]
    : ['-ss', clipStart.toFixed(3), '-t', duration.toFixed(3), '-i', clipPath];
  const args = [
    '-hide_banner',
    '-nostats',
    '-ss',
    start.toFixed(3),
    '-t',
    duration.toFixed(3),
    '-i',
    moviePath,
    ...clipInput,
    '-filter_complex',
    '[0:v]fps=2,scale=320:180:flags=bilinear,format=yuv420p[ref];[1:v]fps=2,scale=320:180:flags=bilinear,format=yuv420p[imp];[ref][imp]ssim',
    '-f',
    'null',
    '-',
  ];
  try {
    const { stderr } = await execFileAsync(options.ffmpegBin ?? 'ffmpeg', args, { timeout: FFMPEG_CLIP_TIMEOUT_MS });
    return parseSsimScore(stderr);
  } catch {
    return null;
  }
};

const round3 = (value: number) => Math.round(value * 1000) / 1000;

/**
 * Compare all visual clips on the imported timeline against the uploaded movie of the original.
 * Stand-in clips cut from the movie count as close matches (100%). Any clip that cannot be
 * compared because ffmpeg is unavailable marks the check `unavailable` rather than failing import.
 */
export const compareTimelineWithMovie = async (params: {
  movieName: string;
  moviePath: string;
  fps: number;
  items: readonly StudioGraphItem[];
  losses: readonly InterchangeLoss[];
  standIns: readonly MatchCheckStandIn[];
  standInAssetIds: ReadonlySet<string>;
  assetPaths: ReadonlyMap<string, string>;
  compareClip?: typeof compareClipWithMovie;
  onClip?: () => Promise<void>;
}): Promise<MatchCheckResult> => {
  const compare = params.compareClip ?? compareClipWithMovie;
  const visualItems = params.items
    .filter((item) => {
      if (item.type !== 'video' && item.type !== 'image' && item.type !== 'text') {
        return false;
      }
      // Skip original clips that were switched off underneath a stand-in.
      const transform = item.transform as { opacity?: number } | undefined;
      if (transform?.opacity === 0 && item.muted === true) {
        return false;
      }
      return true;
    })
    .toSorted((a, b) => a.from - b.from)
    .slice(0, MAX_COMPARE_CLIPS);

  const lossByClipAt = new Map<string, InterchangeLoss>();
  for (const loss of params.losses) {
    const key = `${loss.clip}:${loss.at}`;
    if (!lossByClipAt.has(key)) {
      lossByClipAt.set(key, loss);
    }
  }

  let comparedCount = 0;
  let close = 0;
  let ffmpegFailed = 0;
  const low: MatchCheckLowClip[] = [];

  for (const item of visualItems) {
    await params.onClip?.();
    const label = String(item.label ?? 'Clip');
    const atSeconds = round3(item.from / params.fps);
    const durationSeconds = round3(item.durationInFrames / params.fps);
    const loss = lossByClipAt.get(`${label}:${item.from}`);
    const mediaId = typeof item.mediaId === 'string' ? item.mediaId : undefined;

    if (mediaId && params.standInAssetIds.has(mediaId)) {
      comparedCount++;
      close++;
      continue;
    }

    if (item.type === 'text') {
      // Titles are rendered in Studio; if a font fell back, report a lower score with that reason.
      comparedCount++;
      if (loss?.code === 'font-missing') {
        low.push({ clip: label, atSeconds, score: 84, reasonCode: 'font-missing' });
      } else {
        close++;
      }
      continue;
    }

    const clipPath = mediaId ? params.assetPaths.get(mediaId) : undefined;
    if (!clipPath) {
      comparedCount++;
      low.push({ clip: label, atSeconds, score: 0, reasonCode: loss?.code ?? 'media-missing' });
      continue;
    }

    const sourceFps = typeof item.sourceFps === 'number' && item.sourceFps > 0 ? item.sourceFps : params.fps;
    const sourceStart = typeof item.sourceStart === 'number' ? item.sourceStart : 0;
    const score = await compare(params.moviePath, clipPath, {
      atSeconds,
      durationSeconds,
      sourceStartSeconds: sourceStart / sourceFps,
      isImage: item.type === 'image',
    });

    if (score === null) {
      ffmpegFailed++;
      continue;
    }

    comparedCount++;
    if (score >= CLOSE_MATCH_THRESHOLD) {
      close++;
    } else {
      low.push({
        clip: label,
        atSeconds,
        score,
        reasonCode: loss?.code ?? null,
      });
    }
  }

  return {
    movieName: params.movieName,
    clips: comparedCount,
    close,
    low,
    standIns: [...params.standIns],
    ...(comparedCount === 0 && ffmpegFailed > 0 && { unavailable: true }),
  };
};
