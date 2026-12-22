import { camelCase, upperFirst } from 'lodash-es';
import { spawn } from 'node:child_process';
import type { FfprobeData, FfprobeStream } from 'fluent-ffmpeg';
import type { ProbeOptions, VideoInfo, VideoPacketInfo } from 'src/types.js';
import {
  AacProfile,
  Av1Profile,
  ColorMatrix,
  ColorPrimaries,
  ColorTransfer,
  DvProfile,
  DvSignalCompatibility,
  H264Profile,
  HevcProfile,
} from 'src/enum.js';
import { superviseMediaProcess } from 'src/queue/process-lifetime.js';
import { type PacketFacts, packetSummary } from 'src/utils/cloud-ml-job.js';
import { executionSignal } from 'src/utils/execution-signal.js';
import { parseFfprobeColorRange } from 'src/utils/media-policy.js';
import { tryParseRational } from 'src/utils/rational-time.js';
import { sourceTimecodeOf } from 'src/utils/source-timecode.js';

/**
 * FL-1489: PostgreSQL signed 32-bit `integer` ceiling. Values exceeding this are invalid
 * measurements from damaged containers and must be treated as absent.
 */
const POSTGRES_INT_MAX = 2_147_483_647;
const MAX_PROBE_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_CHARS = 65_536;

export const FFMPEG_PROTOCOL_WHITELIST = 'file,pipe';

export const DISALLOWED_MEDIA_FORMATS = new Set(['hls', 'applehttp', 'concat', 'dash', 'imf', 'sdp', 'rtsp', 'rtp']);

export const isDisallowedMediaFormat = (formatName?: string): boolean =>
  Boolean(
    formatName &&
    formatName
      .toLowerCase()
      .split(',')
      .some((part) => DISALLOWED_MEDIA_FORMATS.has(part.trim())),
  );

export const assertSafeMediaFormat = (formatName?: string): void => {
  if (isDisallowedMediaFormat(formatName)) {
    throw new Error(`Unsupported media container format: ${formatName}`);
  }
};

const withProtocolWhitelist = (options: string[]): string[] =>
  options.some((option) => option === '-protocol_whitelist' || option.startsWith('-protocol_whitelist '))
    ? options
    : ['-protocol_whitelist', FFMPEG_PROTOCOL_WHITELIST, ...options];

const pascalCase = (value: string) => upperFirst(camelCase(value.toLowerCase()));

// ============================================================================
// Bounded Media Subprocess Runners
// ============================================================================

export interface BoundedProcessOptions {
  command: string;
  args: string[];
  signal?: AbortSignal;
  deadlineMs?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  stdoutLimitMessage?: string;
  stderrLimitMessage?: string;
  stderrTailChars?: number;
  exitErrorMessage: (code: number | null, stderr: string) => string;
}

export const runBoundedMediaProcess = (options: BoundedProcessOptions): Promise<Buffer> => {
  options.signal?.throwIfAborted();
  const child = spawn(options.command, options.args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const lifetime = superviseMediaProcess(child, {
    signal: options.signal,
    deadlineMs: options.deadlineMs,
  });

  const chunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let stderr = '';
  let spawnError: Error | undefined;
  const stderrTailLimit = options.stderrTailChars ?? MAX_STDERR_CHARS;

  child.stdout.on('data', (chunk: Buffer) => {
    stdoutBytes += chunk.length;
    if (options.maxStdoutBytes !== undefined && stdoutBytes > options.maxStdoutBytes) {
      lifetime.stop(new Error(options.stdoutLimitMessage ?? 'Media process output exceeds its resource limit'));
      return;
    }
    chunks.push(chunk);
  });

  child.stderr.on('data', (chunk: Buffer) => {
    stderrBytes += chunk.length;
    if (options.maxStderrBytes !== undefined && stderrBytes > options.maxStderrBytes) {
      lifetime.stop(new Error(options.stderrLimitMessage ?? 'Media process diagnostics exceed their resource limit'));
      return;
    }
    if (stderrTailLimit > 0) {
      stderr = (stderr + chunk.toString()).slice(-stderrTailLimit);
    }
  });

  child.on('error', (error) => {
    spawnError = error;
  });

  return new Promise((resolve, reject) => {
    child.once('close', (code) => {
      const error = lifetime.error() ?? spawnError;
      if (error || code !== 0) {
        return reject(error ?? new Error(options.exitErrorMessage(code, stderr)));
      }
      resolve(Buffer.concat(chunks));
    });
  });
};

export const runLineStreamedFfprobe = <T>(
  args: string[],
  signal: AbortSignal | undefined,
  handlers: {
    onLine: (line: string, controls: { progress: (units: number) => void; stop: (error: Error) => void }) => void;
    onComplete: () => T;
  },
): Promise<T> => {
  signal?.throwIfAborted();
  const child = spawn('ffprobe', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const lifetime = superviseMediaProcess(child, { signal });

  let stderr = '';
  let remainder = '';
  let failure: Error | undefined;

  const controls = {
    progress: (units: number) => lifetime.progress(units),
    stop: (error: Error) => {
      failure = error;
      lifetime.stop(error);
    },
  };

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-MAX_STDERR_CHARS);
  });

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    const lines = chunk.split('\n');
    lines[0] = remainder + lines[0];
    remainder = lines.pop() as string;
    for (const line of lines) {
      handlers.onLine(line, controls);
    }
  });

  return new Promise<T>((resolve, reject) => {
    child.on('error', (error) => {
      failure = error;
    });
    child.on('close', (code) => {
      const activeError = lifetime.error() ?? failure;
      if (activeError) {
        return reject(activeError);
      }
      if (code !== 0) {
        return reject(new Error(`ffprobe exited with code ${code}: ${stderr.trim()}`));
      }
      try {
        handlers.onLine(remainder, controls);
        if (failure) {
          return reject(failure);
        }
        resolve(handlers.onComplete());
      } catch (error) {
        reject(error);
      }
    });
  });
};

// ============================================================================
// FFprobe Execution & Stream Parsing
// ============================================================================

export const probeFfprobeData = async (
  input: string,
  options: string[],
  signal = executionSignal(),
): Promise<FfprobeData> => {
  const stdout = await runBoundedMediaProcess({
    command: 'ffprobe',
    args: [
      '-v',
      'error',
      ...withProtocolWhitelist(['-show_streams', '-show_format', '-of', 'json', ...options]),
      input,
    ],
    signal,
    maxStdoutBytes: MAX_PROBE_STDOUT_BYTES,
    stdoutLimitMessage: 'Media probe output exceeds its resource limit',
    exitErrorMessage: (code, stderr) => `ffprobe exited with code ${code}: ${stderr}`,
  });

  const data = JSON.parse(stdout.toString()) as FfprobeData;
  if (!Array.isArray(data.streams) || !data.format) {
    throw new Error('Media probe returned an invalid result');
  }
  assertSafeMediaFormat(data.format.format_name);

  for (const stream of data.streams) {
    const sideData = (stream as FfprobeStream & { side_data_list?: Record<string, unknown>[] }).side_data_list;
    if (sideData) {
      for (const entry of sideData) {
        Object.assign(stream, entry);
      }
    }
  }
  return data;
};

/** Whether ffprobe's display matrix (three `offset: a b c` rows) has negative determinant (mirrored). */
const isMirroredMatrix = (matrix: unknown): boolean => {
  if (typeof matrix !== 'string') {
    return false;
  }
  const rows = matrix
    .trim()
    .split('\n')
    .map((row) => row.replace(/^.*:/, '').trim().split(/\s+/).map(Number));
  return rows.length >= 2 && rows[0][0] * rows[1][1] < rows[0][1] * rows[1][0];
};

const parseOptionalInt = (value: string | number | undefined): number | null => {
  const parsed = Number.parseInt(value as string);
  return Number.isNaN(parsed) || Math.abs(parsed) > POSTGRES_INT_MAX ? null : parsed;
};

const parseIntOrZero = (value: string | number | undefined): number => parseOptionalInt(value) ?? 0;

const parseFloatOrZero = (value: string | number | undefined): number =>
  // eslint-disable-next-line unicorn/prefer-number-coercion
  Number.parseFloat(value as string) || 0;

const parseStartTime = (value: unknown): number | null => {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};

const parseChannelLayout = (value: unknown): string | null => {
  const layout = value === undefined || value === null ? '' : String(value);
  return layout === '' || layout === 'unknown' ? null : layout;
};

const parseStreamDuration = (stream: FfprobeStream): number | null => {
  const stated = stream.duration === undefined || stream.duration === 'N/A' ? NaN : Number(stream.duration);
  if (Number.isFinite(stated) && stated >= 0) {
    return stated;
  }
  const tags = (stream.tags ?? {}) as Record<string, unknown>;
  const tag = tags.DURATION ?? tags.duration;
  const match = typeof tag === 'string' ? /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(tag.trim()) : null;
  if (!match) {
    return null;
  }
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
};

const parseRational = (value: string | undefined): { num: number; den: number } | null => {
  if (!value) {
    return null;
  }
  const [num, den = 1] = value.split('/').map(Number);
  return num && den ? { num, den } : null;
};

const parseFrameRate = (value: string | undefined): number | null => {
  const rational = parseRational(value);
  return rational ? rational.num / rational.den : null;
};

const parseDar = (dar: string | undefined): number => {
  if (!dar) {
    return 0;
  }
  const [darW, darH] = dar.split(':').map(Number);
  return darW && darH ? darW / darH : 0;
};

const parseEnumValue = <E extends Record<string, number | string>>(enumObj: E, value?: string) =>
  value ? ((enumObj[pascalCase(value)] as Extract<E[keyof E], number> | undefined) ?? null) : null;

const parseVideoProfile = (codec?: string, profile?: string) => {
  switch (codec) {
    case 'h264': {
      return parseEnumValue(H264Profile, profile);
    }
    case 'h265':
    case 'hevc': {
      return parseEnumValue(HevcProfile, profile);
    }
    case 'av1': {
      return parseEnumValue(Av1Profile, profile);
    }
    default: {
      return null;
    }
  }
};

const compareStreams = (a: FfprobeStream, b: FfprobeStream): number => {
  const defaultDiff = (b.disposition?.default ?? 0) - (a.disposition?.default ?? 0);
  if (defaultDiff !== 0) {
    return defaultDiff;
  }
  return parseIntOrZero(b.bit_rate) - parseIntOrZero(a.bit_rate);
};

export const mapFfprobeToVideoInfo = (results: FfprobeData, options?: ProbeOptions): VideoInfo => ({
  format: {
    formatName: results.format.format_name,
    formatLongName: results.format.format_long_name,
    timecode: sourceTimecodeOf(results as Parameters<typeof sourceTimecodeOf>[0]),
    duration: parseFloatOrZero(results.format.duration),
    bitrate: parseIntOrZero(results.format.bit_rate),
  },
  videoStreams: results.streams
    .filter((stream) => stream.codec_type === 'video' && !stream.disposition?.attached_pic)
    .sort(compareStreams)
    .map((stream) => {
      const height = parseIntOrZero(stream.height);
      const dar = parseDar(stream.display_aspect_ratio);
      return {
        index: stream.index,
        height,
        width: dar ? Math.round(height * dar) : parseIntOrZero(stream.width),
        codedWidth: parseIntOrZero(stream.width),
        codecName: stream.codec_name === 'h265' ? 'hevc' : (stream.codec_name ?? null),
        profile: parseVideoProfile(stream.codec_name, stream.profile as string | undefined) ?? null,
        level: parseOptionalInt(stream.level),
        frameCount: parseIntOrZero(options?.countFrames ? stream.nb_read_packets : stream.nb_frames),
        frameRate: parseFrameRate(stream.avg_frame_rate ?? stream.r_frame_rate),
        timeBase: parseRational(stream.time_base)?.den ?? null,
        timeBaseRational: tryParseRational(stream.time_base),
        frameRateRational: tryParseRational(stream.avg_frame_rate ?? stream.r_frame_rate),
        nominalFrameRateRational: tryParseRational(stream.r_frame_rate),
        duration: parseStreamDuration(stream),
        startTime: parseStartTime(stream.start_time),
        rotation: parseIntOrZero(stream.rotation),
        ...(isMirroredMatrix(stream.displaymatrix) && { mirrored: true }),
        bitrate: parseIntOrZero(stream.bit_rate),
        pixelFormat: stream.pix_fmt || 'yuv420p',
        colorPrimaries: parseEnumValue(ColorPrimaries, stream.color_primaries) ?? ColorPrimaries.Unknown,
        colorMatrix: parseEnumValue(ColorMatrix, stream.color_space) ?? ColorMatrix.Unknown,
        colorTransfer: parseEnumValue(ColorTransfer, stream.color_transfer) ?? ColorTransfer.Unknown,
        colorRange: parseFfprobeColorRange(stream.color_range),
        dvProfile: parseOptionalInt(stream.dv_profile) as DvProfile | null,
        dvLevel: parseOptionalInt(stream.dv_level),
        dvBlSignalCompatibilityId: parseOptionalInt(
          stream.dv_bl_signal_compatibility_id,
        ) as DvSignalCompatibility | null,
        projection: typeof stream.projection === 'string' ? stream.projection : null,
      };
    }),
  audioStreams: results.streams
    .filter((stream) => stream.codec_type === 'audio')
    .sort(compareStreams)
    .map((stream) => ({
      index: stream.index,
      codecName: stream.codec_name ?? null,
      profile: stream.codec_name === 'aac' ? parseEnumValue(AacProfile, stream.profile as string | undefined) : null,
      bitrate: parseIntOrZero(stream.bit_rate),
      channels: parseOptionalInt(stream.channels),
      channelLayout: parseChannelLayout(stream.channel_layout),
      sampleRate: parseOptionalInt(stream.sample_rate),
      duration: parseStreamDuration(stream),
      startTime: parseStartTime(stream.start_time),
    })),
  dataStreams: results.streams
    .filter((stream) => stream.codec_type === 'data')
    .map((stream) => ({
      index: stream.index,
      codecTag: typeof stream.codec_tag_string === 'string' ? stream.codec_tag_string : null,
      handlerName: typeof stream.tags?.handler_name === 'string' ? stream.tags.handler_name : null,
    })),
});

// ============================================================================
// Packet Scanning & CFR Frame Estimation
// ============================================================================

export const probeInputFormatName = async (input: string, signal = executionSignal()): Promise<string | undefined> => {
  const stdout = await runBoundedMediaProcess({
    command: 'ffprobe',
    args: [
      '-v',
      'error',
      '-protocol_whitelist',
      FFMPEG_PROTOCOL_WHITELIST,
      '-show_entries',
      'format=format_name',
      '-of',
      'json',
      input,
    ],
    signal,
    deadlineMs: 10_000,
    maxStdoutBytes: 65_536,
    stdoutLimitMessage: 'Media probe output exceeds its resource limit',
    exitErrorMessage: (code, stderr) => `ffprobe exited with code ${code}: ${stderr}`,
  });
  const parsed = JSON.parse(stdout.toString()) as { format?: { format_name?: string } };
  return parsed.format?.format_name;
};

export const countStreamPackets = (
  input: string,
  streamIndex: number,
  signal: AbortSignal | undefined = executionSignal(),
): Promise<Required<PacketFacts>> => {
  const summary = packetSummary();
  return runLineStreamedFfprobe(
    [
      '-v',
      'error',
      '-protocol_whitelist',
      FFMPEG_PROTOCOL_WHITELIST,
      '-select_streams',
      String(streamIndex),
      '-show_entries',
      'stream=has_b_frames:packet=pts_time,dts_time,flags',
      '-of',
      'csv=p=1',
      input,
    ],
    signal,
    {
      onLine: (line, controls) => {
        if (line) {
          summary.add(line);
          controls.progress(1);
        }
      },
      onComplete: () => summary.done(),
    },
  );
};

/* Ported from https://code.ffmpeg.org/FFmpeg/FFmpeg/src/commit/5c44245878e235ae64fe87fb9877644856d33d1d/fftools/ffmpeg_filter.c
 * SPDX-License-Identifier: LGPL-2.1-or-later
 * Copyright (c) FFmpeg authors and contributors — https://ffmpeg.org/
 * Modifications: TS port operating on probe-derived packet metadata rather than decoded AVFrames. */
const computeCfrOutputFrames = (packets: { pts: number; duration: number }[], slotsPerTick: number): number => {
  packets.sort((a, b) => a.pts - b.pts);
  const firstPts = packets[0].pts;
  let outputFrames = 0;
  let nextPts = 0;
  const history = [0, 0, 0];

  for (const packet of packets) {
    const syncIpts = (packet.pts - firstPts) * slotsPerTick;
    const duration = packet.duration * slotsPerTick;
    let delta0 = syncIpts - nextPts;
    const delta = delta0 + duration;

    if (delta0 < 0 && delta > 0) {
      delta0 = 0;
    }

    let nb = 1;
    let nbPrev = 0;
    if (delta < -1.1) {
      nb = 0;
    } else if (delta > 1.1) {
      nb = Math.round(delta);
      if (delta0 > 1.1) {
        nbPrev = Math.round(delta0 - 0.6);
      }
    }
    outputFrames += nb;
    nextPts += nb;
    history[2] = history[1];
    history[1] = history[0];
    history[0] = nbPrev;
  }

  const median = history.sort((a, b) => a - b)[1];
  return outputFrames + median;
};

const isUniformPresentationCadence = (packets: { pts: number; duration: number }[]): number | null => {
  const basePts = packets[0].pts;
  const cadence = packets[0].duration;
  for (let index = 0; index < packets.length; index++) {
    const offset = index * cadence;
    const expectedPts = basePts + offset;
    const packet = packets[index];
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(expectedPts) ||
      packet.duration !== cadence ||
      packet.pts !== expectedPts
    ) {
      return null;
    }
  }
  return cadence;
};

export const probeStreamPackets = (
  input: string,
  streamIndex: number,
  options?: { maxPackets?: number; signal?: AbortSignal; onProgress?: () => void; framePts?: boolean },
): Promise<VideoPacketInfo | null> => {
  if (options?.maxPackets !== undefined && (!Number.isSafeInteger(options.maxPackets) || options.maxPackets <= 0)) {
    throw new Error('Invalid media packet probe limit');
  }

  const maxPackets = options?.maxPackets ?? Infinity;
  let scannedPackets = 0;
  let totalDuration = 0;
  const keyframePts: number[] = [];
  const keyframeAccDuration: number[] = [];
  const keyframeOwnDuration: number[] = [];
  const postDiscard: { pts: number; duration: number }[] = [];
  let startPts: number | null = null;
  let firstDuration: number | null = null;
  let variableFrameRate = false;
  let presentationValid = true;

  return runLineStreamedFfprobe(
    [
      '-v',
      'error',
      '-protocol_whitelist',
      FFMPEG_PROTOCOL_WHITELIST,
      '-select_streams',
      String(streamIndex),
      '-show_entries',
      'packet=pts,duration,flags',
      '-of',
      'csv=p=0',
      input,
    ],
    options?.signal ?? executionSignal(),
    {
      onLine: (line, controls) => {
        if (!line) {
          return;
        }
        if (++scannedPackets > maxPackets) {
          controls.stop(new Error('Media packet probe exceeds its resource limit'));
          return;
        }
        const [ptsStr, durationStr, flags] = line.split(',', 3);
        const pts = Number.parseInt(ptsStr);
        const statedDuration = Number.parseInt(durationStr);
        // FL-1489: reject unsigned 64-bit wraparound durations from malformed Matroska tracks.
        const duration = statedDuration > POSTGRES_INT_MAX ? NaN : statedDuration;

        if (
          flags?.[1] !== 'D' &&
          (!/^-?\d+$/.test(ptsStr) ||
            !/^\d+$/.test(durationStr) ||
            !flags ||
            !Number.isSafeInteger(pts) ||
            !Number.isSafeInteger(duration) ||
            duration <= 0 ||
            !Number.isSafeInteger(pts + duration))
        ) {
          presentationValid = false;
        }
        if (Number.isNaN(pts) || Number.isNaN(duration) || !flags) {
          return;
        }

        controls.progress(1);
        options?.onProgress?.();
        if (startPts === null || pts < startPts) {
          startPts = pts;
        }
        if (firstDuration === null) {
          firstDuration = duration;
        } else if (duration !== firstDuration) {
          variableFrameRate = true;
        }

        totalDuration += duration;
        if (flags[1] !== 'D') {
          postDiscard.push({ pts, duration });
        }
        if (flags[0] === 'K') {
          keyframePts.push(pts);
          keyframeAccDuration.push(totalDuration);
          keyframeOwnDuration.push(duration);
        }
      },
      onComplete: () => {
        if (postDiscard.length === 0) {
          return null;
        }

        const outputFrames = computeCfrOutputFrames(postDiscard, postDiscard.length / totalDuration);
        const presentationCadenceTicks = presentationValid ? isUniformPresentationCadence(postDiscard) : null;

        let presentation: VideoPacketInfo['presentation'] = null;
        if (presentationValid) {
          let minPts = Infinity;
          let maxEnd = -Infinity;
          for (const packet of postDiscard) {
            if (packet.pts < minPts) minPts = packet.pts;
            const end = packet.pts + packet.duration;
            if (end > maxEnd) maxEnd = end;
          }
          presentation = { startPts: minPts, endPts: maxEnd };
        }

        return {
          presentation,
          presentationCadenceTicks,
          totalDuration,
          packetCount: postDiscard.length,
          outputFrames,
          keyframePts,
          keyframeAccDuration,
          keyframeOwnDuration,
          startPts: startPts ?? 0,
          variableFrameRate,
          ...(options?.framePts && { framePts: postDiscard.map(({ pts }) => pts).sort((a, b) => a - b) }),
        };
      },
    },
  );
};
