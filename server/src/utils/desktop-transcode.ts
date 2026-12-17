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

const ALLOWED_CONTAINER_FORMATS = new Set(['mp4', 'mov', 'matroska', 'webm', 'm4v', 'mp4v', 'mpegts']);
const NETWORK_PROTOCOL_RE = /(?:^|[=,\s])(?:https?|rtmp|rtsp|tcp|udp|pipe|concat|subfile|file|data|ftp|gopher|lavfi):/i;
const DISALLOWED_FILTER_EXPR_RE =
  /(?:^|[,;\s[\]])(?:movie|amovie|subtitles|ass|drawtext|sendcmd|zmq|textfile)\s*(?:=|:|$)/i;
const FILTER_TEXTFILE_RE = /(?:^|[,:\s])textfile\s*=/i;
const ALLOWED_SAFE_FILTERS = new Set([
  'scale',
  'format',
  'hwupload',
  'scale_vaapi',
  'tonemapx',
  'fps',
  'setsar',
  'setdar',
  'transpose',
  'yadif',
  'bwdif',
  'pad',
  'crop',
  'zscale',
  'colorspace',
  'null',
]);
const SAFE_VAAPI_FILTER_RE = /^(?:format=(?:nv12|p010)(?:,hwupload)?(?:,scale_vaapi=[a-zA-Z0-9_:=-]+)?)$/;
const VAAPI_DEVICE_RE = /^\/dev\/dri\/renderD1[2-9][0-9]$/;

const stripQuotes = (value: string): string => value.trim().replaceAll(/^['"]|['"]$/g, '');

const validateFilterChain = (rawFilter: string, encoder: string | null): string | null => {
  const normalized = stripQuotes(rawFilter);
  if (
    NETWORK_PROTOCOL_RE.test(normalized) ||
    DISALLOWED_FILTER_EXPR_RE.test(normalized) ||
    FILTER_TEXTFILE_RE.test(normalized)
  ) {
    return 'disallowed_video_filter';
  }
  const statements = normalized.split(';');
  for (const statement of statements) {
    const chain = statement.trim();
    if (!chain) continue;
    const steps = chain.split(',');
    for (const step of steps) {
      const cleaned = step
        .trim()
        // Strip leading and trailing pad labels like `[0:v]` or `[out]`.
        .replaceAll(/^(?:\[[^\]]+\]\s*)+|(?:\s*\[[^\]]+\])+$/g, '')
        .trim();
      if (!cleaned) continue;
      const filterName = cleaned.split(/[=:\s]/, 1)[0]?.toLowerCase() ?? '';
      if (!ALLOWED_SAFE_FILTERS.has(filterName)) {
        return 'disallowed_video_filter';
      }
    }
  }
  if (encoder?.endsWith('_vaapi') && !SAFE_VAAPI_FILTER_RE.test(normalized)) {
    return 'unsafe_vaapi_filter';
  }
  return null;
};

export const validateDesktopHardwareTranscodeArgs = (
  args: readonly string[],
  reportedEncoders?: readonly string[],
): { ok: true; encoder: string | null } | { ok: false; reason: string } => {
  let encoder: string | null = null;
  // Pass 1: resolve video encoder regardless of option order so `-vf` before `-c:v` cannot bypass VAAPI/HW checks.
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    const eqIndex = token.indexOf('=');
    const key = eqIndex === -1 ? token : token.slice(0, eqIndex);
    const inlineValue = eqIndex === -1 ? undefined : token.slice(eqIndex + 1);
    const next = inlineValue ?? args[i + 1];
    if (NETWORK_PROTOCOL_RE.test(token)) {
      return { ok: false, reason: 'disallowed_network_protocol' };
    }
    if (['-c:v', '-vcodec', '-c:v:0', '-codec:v'].includes(key) && next) {
      encoder = next;
      const isSw = ['libx264', 'libx265', 'libsvtav1', 'copy'].includes(next);
      const isHw = DESKTOP_TRANSCODE_HARDWARE_ENCODERS.has(next as never);
      if (!isSw && !isHw) {
        return { ok: false, reason: 'unsupported_video_encoder' };
      }
      if (isHw && reportedEncoders && !reportedEncoders.includes(next)) {
        return { ok: false, reason: 'encoder_not_available_on_desktop' };
      }
    }
  }
  // Pass 2: validate container formats, filter graphs, protocols, and VAAPI device paths.
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    const eqIndex = token.indexOf('=');
    const key = eqIndex === -1 ? token : token.slice(0, eqIndex);
    const inlineValue = eqIndex === -1 ? undefined : token.slice(eqIndex + 1);
    const next = inlineValue ?? args[i + 1];
    if (key === '-f' && next && !ALLOWED_CONTAINER_FORMATS.has(next.toLowerCase())) {
      return { ok: false, reason: 'disallowed_container_format' };
    }
    if (['-vf', '-filter:v', '-filter:v:0', '-filter_complex', '-lavfi', '-filter', '-af'].includes(key) && next) {
      const problem = validateFilterChain(next, encoder);
      if (problem) return { ok: false, reason: problem };
    }
    if (key === '-vaapi_device' && (!next || !VAAPI_DEVICE_RE.test(next))) {
      return { ok: false, reason: 'invalid_vaapi_device' };
    }
  }
  return { ok: true, encoder };
};

export const stripDesktopHardwareTranscodeArgsToSoftware = (
  command: { inputOptions: string[]; outputOptions: string[]; twoPass: boolean; frameCount: number },
  targetCodec?: string | null,
): { inputOptions: string[]; outputOptions: string[]; twoPass: boolean; frameCount: number } => {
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
  const family = normalized === 'hevc' || normalized === 'h265' ? 'hevc' : normalized === 'av1' ? 'av1' : 'h264';
  const priority = [`${family}_videotoolbox`, `${family}_nvenc`, `${family}_qsv`, `${family}_vaapi`, `${family}_amf`];
  return priority.find((candidate) => reportedEncoders.includes(candidate)) ?? null;
};

export const desktopTranscodeStagingFolder = (ownerId: string, operationId: string) =>
  // Not under encoded-video: the integrity and found-files scans treat what they find there as library files.
  join(StorageCore.getFolderLocation(StorageFolder.Exports, ownerId), 'desktop-transcodes', operationId);
