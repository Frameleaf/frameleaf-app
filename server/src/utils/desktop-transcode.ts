import { join } from 'node:path';
import type { VideoInfo } from 'src/types.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { StorageFolder, SystemMetadataKey } from 'src/enum.js';
import { DesktopAssistancePolicyRegistry, householdDevices } from 'src/utils/desktop-assistance-policy.js';

/** Not a `SystemMetadataKey` member: `enum.ts` is hashed into the schema catalog, and this adds no schema. */
export const DESKTOP_TRANSCODE_PRESENCE_KEY = 'frameleaf-desktop-transcode-presence' as SystemMetadataKey;
export const DESKTOP_TRANSCODE_LEASE_MS = 120_000;
/** A desktop that has not asked for a conversion for this long is not waited for. */
export const DESKTOP_TRANSCODE_PRESENCE_MS = DESKTOP_TRANSCODE_LEASE_MS + 30_000;
/** After a desktop attempt ends, the job that follows encodes here instead of offering the video again. */
export const DESKTOP_TRANSCODE_FALLBACK_MS = 60 * 60 * 1000;
export const DESKTOP_TRANSCODE_MIN_OUTPUT_BYTES = 1024 ** 3;
/** An uploaded file waits this long for its job to validate it; the desktop has stopped renewing the lease. */
export const DESKTOP_TRANSCODE_VALIDATION_MS = 60 * 60 * 1000;

/** Written one device at a time with `setEntry`, so desktops never overwrite each other. */
export type DesktopTranscodePresence = { devices?: Record<string, { ownerId: string; at: string }> };

export type DesktopTranscodeSource = {
  locked: boolean;
  /** Any 360° projection, stitched or already equirectangular. */
  spherical: boolean;
  cinemaRaw: boolean;
  dolbyVision: boolean;
  logConversion: boolean;
};

/** Why this video stays on the server; undefined when a desktop may convert it. */
export const desktopTranscodeRefusal = (source: DesktopTranscodeSource) => {
  if (source.locked) return 'locked';
  if (source.spherical) return 'spherical';
  if (source.cinemaRaw) return 'cinema-raw';
  if (source.dolbyVision) return 'dolby-vision';
  // The conversion's filter names a colour file on this server.
  if (source.logConversion) return 'log-conversion';
};

const CLAIMANT_PREFIX = 'desktop:';
/** How a desktop is named on what it holds. The epoch means a claim never survives its authorization changing. */
export const desktopTranscodeClaimant = (deviceId: string, authorizationEpoch: number) =>
  `${CLAIMANT_PREFIX}${deviceId}:${authorizationEpoch}`;
export const desktopTranscodeClaimantDevice = (claimedBy: string | null | undefined) =>
  claimedBy?.startsWith(CLAIMANT_PREFIX) ? claimedBy.slice(CLAIMANT_PREFIX.length).split(':', 1)[0] : undefined;

/** FL-1761: an administrator turned playback copies on for this computer. Off until then. */
export const desktopTranscodeEnabled = (policy: DesktopAssistancePolicyRegistry | null | undefined, deviceId: string) =>
  !!policy?.transcodeEnabledDevices?.includes(deviceId);

/** Turned on, on the separate household video list, and still in the household. */
export const desktopTranscodesEveryone = (
  policy: DesktopAssistancePolicyRegistry | null | undefined,
  deviceId: string,
) =>
  !!policy &&
  desktopTranscodeEnabled(policy, deviceId) &&
  householdDevices(policy).has(deviceId) &&
  !!policy.household?.transcodeDevices?.includes(deviceId);

/** Only a computer turned on: its own account's videos, and everyone's only on the household video list. */
export const desktopMayTranscode = (
  policy: DesktopAssistancePolicyRegistry | null | undefined,
  device: { id: string; ownerId: string },
  videoOwnerId: string,
) =>
  desktopTranscodeEnabled(policy, device.id) &&
  (device.ownerId === videoOwnerId || desktopTranscodesEveryone(policy, device.id));

export const hasDesktopForTranscode = (
  presence: DesktopTranscodePresence | null | undefined,
  policy: DesktopAssistancePolicyRegistry | null | undefined,
  videoOwnerId: string,
  now = Date.now(),
) =>
  Object.entries(presence?.devices ?? {}).some(
    ([id, { ownerId, at }]) =>
      now - new Date(at).getTime() < DESKTOP_TRANSCODE_PRESENCE_MS &&
      desktopMayTranscode(policy, { id, ownerId }, videoOwnerId),
  );

/** What the server planned, frozen when the video is offered, so a later settings change cannot refuse the file. */
export type DesktopTranscodeExpectation = {
  durationSeconds: number;
  /** Null when the plan keeps the stream's own codec and the source named none. */
  videoCodec: string | null;
  shortSide: number;
  aspect: number;
  hasAudio: boolean;
  audioCodec: string | null;
};

/** A desktop's file is untrusted: why it is not the planned playback copy, or undefined when it is. */
export const desktopTranscodeOutputProblem = (info: VideoInfo, expected: DesktopTranscodeExpectation) => {
  const [video] = info.videoStreams;
  if (!video) return 'no-video';
  if (expected.videoCodec && video.codecName !== expected.videoCodec) return 'video-codec';
  const short = Math.min(video.width, video.height);
  const long = Math.max(video.width, video.height);
  // Encoders round to even sizes.
  if (short <= 0 || Math.abs(short - expected.shortSide) > 2) return 'dimensions';
  if (Math.abs(long / short - expected.aspect) > expected.aspect * 0.02) return 'aspect';
  const allowance = Math.max(1, expected.durationSeconds * 0.02);
  if (Math.abs(info.format.duration - expected.durationSeconds) > allowance) return 'duration';
  const [audio] = info.audioStreams;
  if (expected.hasAudio && !audio) return 'audio-missing';
  if (!expected.hasAudio && audio) return 'audio-unexpected';
  if (expected.hasAudio && expected.audioCodec && audio.codecName !== expected.audioCodec) return 'audio-codec';
};

/** The most a desktop may upload: a bad result cannot fill the disk. */
export const desktopTranscodeMaxOutputBytes = (sourceBytes: number) =>
  Math.max(sourceBytes * 2, DESKTOP_TRANSCODE_MIN_OUTPUT_BYTES);

export const DESKTOP_TRANSCODE_HW_FAILURE_CODE = 'hardware_encode_failed' as const;

export const DESKTOP_TRANSCODE_HARDWARE_ENCODERS = new Set([
  'h264_videotoolbox',
  'hevc_videotoolbox',
  'h264_nvenc',
  'hevc_nvenc',
  'av1_nvenc',
  'h264_qsv',
  'hevc_qsv',
  'av1_qsv',
  'h264_vaapi',
  'hevc_vaapi',
  'av1_vaapi',
  'h264_amf',
  'hevc_amf',
  'av1_amf',
] as const);

export type DesktopTranscodeCommand = {
  inputOptions: string[];
  outputOptions: string[];
  twoPass: boolean;
  frameCount: number;
};

/* The same list as the desktop's `transcode_args.rs`, which refuses a whole command over one option it does
 * not know: what is checked here is what Desktop 1.3.12 and newer run. Change both sides together, and never
 * send an option that released desktops refuse. */
const MAX_OPTIONS = 96;
const whole = (low: number, high: number) => (value: string) =>
  /^(?:0|[1-9]\d{0,6})$/.test(value) && Number(value) >= low && Number(value) <= high;
const oneOf =
  (...values: string[]) =>
  (value: string) =>
    values.includes(value);
const bitrate = (value: string) => /^(?:0|[1-9]\d{0,6})(?:\.\d{1,3})?[kKmM]?$/.test(value);
const stream = (value: string) => value.startsWith('0:') && whole(0, 1024)(value.slice(2));
const params = (value: string, allowed: (key: string, item: string) => boolean) => {
  const pairs = value.split(':').map((pair) => [pair.split('=', 1)[0], pair.slice(pair.indexOf('=') + 1)]);
  return (
    value.split(':').every((pair) => pair.includes('=')) &&
    new Set(pairs.map(([key]) => key)).size === pairs.length &&
    pairs.every(([key, item]) => allowed(key, item))
  );
};
const FILTERS: Record<string, (options: string) => boolean> = {
  scale: (value) => {
    const sides = value.split(':');
    return sides.length === 2 && sides.filter((side) => whole(2, 16_384)(side)).length === 1 && sides.includes('-2');
  },
  format: oneOf('yuv420p', 'nv12', 'p010'),
  scale_vaapi: (value) => /^[\w:=-]{1,64}$/.test(value),
  tonemapx: (value) =>
    /^tonemap=(?:hable|mobius|reinhard):desat=0:p=bt709:t=bt709:m=bt709:r=pc:peak=100:format=yuv420p$/.test(value),
};
/** Each filter once. None of them can name a file. */
const filters = (value: string) => {
  const steps = value.split(',').map((step) => {
    const at = step.indexOf('=');
    return at === -1 ? { name: step, options: null } : { name: step.slice(0, at), options: step.slice(at + 1) };
  });
  return (
    new Set(steps.map(({ name }) => name)).size === steps.length &&
    steps.every(({ name, options }) =>
      options === null ? name === 'hwupload' : Object.hasOwn(FILTERS, name) && FILTERS[name](options),
    )
  );
};
const INPUT_OPTIONS: Record<string, (value: string) => boolean> = {
  '-hwaccel': oneOf('cuda', 'qsv', 'videotoolbox', 'vaapi', 'd3d11va', 'dxva2', 'auto'),
  '-hwaccel_output_format': oneOf('cuda', 'qsv', 'vaapi', 'videotoolbox_vld', 'nv12', 'p010'),
  '-vaapi_device': (value) => /^\/dev\/dri\/renderD1[2-9]\d$/.test(value),
};
const X264_PRESETS = ['veryslow', 'slower', 'slow', 'medium', 'fast', 'faster', 'veryfast', 'superfast', 'ultrafast'];
const flag = oneOf('0', '1');
const OUTPUT_OPTIONS: Record<string, (value: string) => boolean> = {
  '-c:v': oneOf('libx264', 'libx265', 'vp9', 'libsvtav1', 'copy', ...DESKTOP_TRANSCODE_HARDWARE_ENCODERS),
  '-c:a': oneOf('aac', 'libopus', 'mp3', 'pcm_s16le', 'copy'),
  '-map': stream,
  '-map_metadata': oneOf('-1'),
  '-ac': whole(1, 8),
  '-bf': whole(0, 16),
  '-refs': whole(1, 16),
  '-g': whole(1, 100_000),
  '-keyint_min': whole(1, 100_000),
  '-tag:v': oneOf('hvc1'),
  '-preset': (value) => X264_PRESETS.includes(value) || /^p[1-7]$/.test(value) || whole(4, 12)(value),
  '-tune': oneOf('hq', 'll', 'ull'),
  '-rc': oneOf('vbr', 'cbr', 'constqp', 'cqp', 'vbr_peak'),
  '-rc_mode': oneOf('CQP', 'CBR', 'VBR'),
  '-quality': oneOf('speed', 'balanced', 'quality'),
  '-profile:v': oneOf('main', 'high', 'main10'),
  '-pix_fmt': oneOf('yuv420p', 'nv12', 'p010le'),
  '-allow_sw': flag,
  '-realtime': flag,
  '-look_ahead': flag,
  '-spatial-aq': flag,
  '-temporal-aq': flag,
  '-cq': whole(0, 51),
  '-qp': whole(0, 52),
  '-qp_i': whole(0, 52),
  '-qp_p': whole(0, 52),
  '-global_quality': whole(1, 51),
  '-cpu-used': whole(0, 5),
  '-crf': whole(0, 100),
  '-q:v': whole(0, 100),
  '-b:v': bitrate,
  '-minrate': bitrate,
  '-maxrate': bitrate,
  '-bufsize': bitrate,
  '-threads': whole(1, 1024),
  '-row-mt': oneOf('1'),
  '-sc_threshold:v': oneOf('0'),
  '-movflags': oneOf('faststart'),
  '-fps_mode': oneOf('passthrough'),
  '-v': oneOf('verbose'),
  '-vf': filters,
  '-x264-params': oneOf('frame-threads=1:pools=none'),
  '-x265-params': (value) =>
    params(value, (key, item) =>
      ['no-scenecut=1', 'no-open-gop=1', 'frame-threads=1', 'pools=none'].includes(`${key}=${item}`),
    ),
  '-svtav1-params': (value) =>
    params(value, (key, item) => {
      switch (key) {
        case 'hierarchical-levels': {
          return item === '3';
        }
        case 'lookahead':
        case 'enable-tf': {
          return item === '0';
        }
        case 'lp': {
          return whole(1, 1024)(item);
        }
        case 'mbr': {
          return bitrate(item);
        }
        default: {
          return false;
        }
      }
    }),
};

const pairs = (options: readonly string[]) =>
  Array.from({ length: options.length / 2 }, (_, index) => [options[index * 2], options[index * 2 + 1]] as const);

/**
 * A hardware encoder must be given its own preset names and a quality or bitrate of its own: an option left
 * over from the software command makes it fail, or ignore the quality the person chose.
 */
const hardwareOptionsFit = (encoder: string, input: Map<string, string>, output: Map<string, string>) => {
  if (['-crf', '-x264-params', '-x265-params', '-svtav1-params'].some((name) => output.has(name))) return false;
  const preset = output.get('-preset');
  const has = (...names: string[]) => names.some((name) => output.has(name));
  switch (encoder.split('_', 2)[1]) {
    case 'nvenc': {
      return (preset === undefined || /^p[1-7]$/.test(preset)) && has('-cq', '-qp', '-b:v');
    }
    case 'qsv': {
      return (
        (preset === undefined || X264_PRESETS.slice(0, 7).includes(preset)) && has('-global_quality', '-q:v', '-b:v')
      );
    }
    case 'videotoolbox': {
      return preset === undefined && has('-q:v', '-b:v');
    }
    case 'vaapi': {
      const uploads = !!output.get('-vf')?.split(',').includes('hwupload');
      return preset === undefined && has('-qp', '-b:v') && input.has('-vaapi_device') && uploads;
    }
    default: {
      return preset === undefined && has('-qp_i', '-b:v');
    }
  }
};

/** Whether a desktop runs this command: every option, and the shape of its value, is on the list. */
export const desktopTranscodeCommandAllowed = ({
  inputOptions,
  outputOptions,
}: Pick<DesktopTranscodeCommand, 'inputOptions' | 'outputOptions'>): boolean => {
  if (inputOptions.length > 12 || outputOptions.length > MAX_OPTIONS) return false;
  if (inputOptions.length % 2 !== 0 || outputOptions.length % 2 !== 0) return false;
  const known = (list: Record<string, (value: string) => boolean>, options: readonly string[]) =>
    pairs(options).every(([name, value]) => Object.hasOwn(list, name) && list[name](value));
  if (!known(INPUT_OPTIONS, inputOptions) || !known(OUTPUT_OPTIONS, outputOptions)) return false;
  const input = new Map(pairs(inputOptions));
  const single = pairs(outputOptions).filter(([name]) => name !== '-map');
  const output = new Map(single);
  const maps = outputOptions.length / 2 - single.length;
  // nothing is given twice, except the one or two streams to keep
  if (input.size !== inputOptions.length / 2 || output.size !== single.length || maps < 1 || maps > 2) return false;
  const encoder = output.get('-c:v');
  if (!encoder || !output.has('-c:a')) return false;
  return !DESKTOP_TRANSCODE_HARDWARE_ENCODERS.has(encoder as never) || hardwareOptionsFit(encoder, input, output);
};

/**
 * Undoes what servers before FL-2196 planned: a software command with a hardware encoder's name in it. An offer
 * queued by one of them may still be waiting.
 */
export const stripDesktopHardwareTranscodeArgsToSoftware = (
  command: DesktopTranscodeCommand,
  targetCodec?: string | null,
): DesktopTranscodeCommand => {
  const swCodec =
    targetCodec?.toLowerCase() === 'hevc' || targetCodec?.toLowerCase() === 'h265'
      ? 'libx265'
      : targetCodec?.toLowerCase() === 'av1'
        ? 'libsvtav1'
        : 'libx264';
  const HW_PARAM_FLAGS_WITH_OPTIONAL_VALUE = new Set([
    '-rc_mode',
    '-cq',
    '-spatial-aq',
    '-temporal-aq',
    '-allow_sw',
    '-realtime',
    '-qp',
    '-b_ref_mode',
    '-look_ahead',
    '-async_depth',
    '-global_quality',
  ]);
  const HW_PRESET_RE = /^(?:p[1-7]|hp|hq|bd|ll|llhq|llhp|lossless|losslesshp|balanced|speed|quality)$/i;
  const HW_TUNE_RE = /^(?:hq|ll|ull|lossless)$/i;
  const stripHwFlags = (opts: readonly string[], isOutput: boolean): string[] => {
    const out: string[] = [];
    for (let i = 0; i < opts.length; i++) {
      const token = opts[i];
      if (
        ['-hwaccel', '-hwaccel_output_format', '-vaapi_device', '-init_hw_device', '-filter_hw_device'].includes(token)
      ) {
        i += 1;
        continue;
      }
      if (HW_PARAM_FLAGS_WITH_OPTIONAL_VALUE.has(token)) {
        if (opts[i + 1] && !opts[i + 1].startsWith('-')) {
          i += 1;
        }
        continue;
      }
      if (isOutput && token === '-preset' && opts[i + 1] && HW_PRESET_RE.test(opts[i + 1])) {
        i += 1;
        continue;
      }
      if (isOutput && token === '-tune' && opts[i + 1] && HW_TUNE_RE.test(opts[i + 1])) {
        i += 1;
        continue;
      }
      if (isOutput && ['-c:v', '-vcodec', '-c:v:0'].includes(token) && opts[i + 1]) {
        const candidate = opts[i + 1];
        out.push(token, DESKTOP_TRANSCODE_HARDWARE_ENCODERS.has(candidate as never) ? swCodec : candidate);
        i += 1;
        continue;
      }
      if (isOutput && ['-vf', '-filter:v', '-filter:v:0'].includes(token) && opts[i + 1]) {
        const cleanedChain = opts[i + 1]
          .split(',')
          .map((part) => part.trim())
          .filter(
            (part) =>
              part.length > 0 &&
              !part.startsWith('hwupload') &&
              !part.startsWith('scale_vaapi') &&
              part !== 'format=nv12' &&
              part !== 'format=p010',
          )
          .map((part) => part.replace(/^scale_vaapi=/, 'scale='))
          .join(',');
        if (cleanedChain) {
          out.push(token, cleanedChain);
        }
        i += 1;
        continue;
      }
      out.push(token);
    }
    return out;
  };
  return {
    inputOptions: stripHwFlags(command.inputOptions, false),
    outputOptions: stripHwFlags(command.outputOptions, true),
    twoPass: command.twoPass,
    frameCount: command.frameCount,
  };
};

export const selectDesktopHardwareVideoEncoder = (
  targetCodec: string | null,
  reportedEncoders: readonly string[] | undefined,
): string | null => {
  if (!reportedEncoders || reportedEncoders.length === 0) {
    return null;
  }
  const normalized = (targetCodec ?? 'h264').toLowerCase();
  // No desktop encodes VP9 in hardware, and another codec would not be the planned copy.
  const family = { h264: 'h264', hevc: 'hevc', h265: 'hevc', av1: 'av1' }[normalized];
  if (!family) {
    return null;
  }
  const priority = [`${family}_videotoolbox`, `${family}_nvenc`, `${family}_qsv`, `${family}_vaapi`, `${family}_amf`];
  return priority.find((candidate) => reportedEncoders.includes(candidate)) ?? null;
};

export const desktopTranscodeStagingFolder = (ownerId: string, operationId: string) =>
  // Not under encoded-video: the integrity and found-files scans treat what they find there as library files.
  join(StorageCore.getFolderLocation(StorageFolder.Exports, ownerId), 'desktop-transcodes', operationId);
