import type {
  AudioStreamInfo,
  BitrateDistribution,
  HlsCommandOptions,
  TranscodeCommand,
  VideoCodecSWConfig,
  VideoFormat,
  VideoInterfaces,
  VideoStreamInfo,
  VideoTuning,
} from 'src/types.js';
import {
  AUDIO_ENCODER,
  AV1_LEVELS,
  CodecLevel,
  H264_LEVELS,
  HEVC_LEVELS,
  SUPPORTED_HWA_CODECS,
} from 'src/constants.js';
import { ConfigFFmpegDto } from 'src/dtos/config.dto.js';
import {
  CQMode,
  ColorMatrix,
  ColorPrimaries,
  ColorTransfer,
  ToneMapping,
  TranscodeHardwareAcceleration,
  TranscodeTarget,
  VideoCodec,
} from 'src/enum.js';
import { isHdrTransfer } from 'src/utils/log-video.js';
import { AudioChannelPolicy, getDeliveryAudioChannelArgs } from 'src/utils/media-policy.js';
import { STITCHED_VIDEO_LABEL, VideoStitchGraph, toFilterComplex } from 'src/utils/video-360.js';

interface ColorTarget {
  primaries: string;
  transfer: string;
  matrix: string;
}

const BT709_TARGET: ColorTarget = {
  primaries: 'bt709',
  transfer: 'bt709',
  matrix: 'bt709',
};

const ENCODER_PRESET_LADDER = [
  'veryslow',
  'slower',
  'slow',
  'medium',
  'fast',
  'faster',
  'veryfast',
  'superfast',
  'ultrafast',
] as const;

const DEFAULT_HW_GOP_SIZE = 256;
const DEFAULT_QSV_BFRAMES = 7;
const DEFAULT_QSV_REFS = 5;
const VOD_TARGET_BITRATE_RATIO = 1.45;
const SAFE_FILTER_PATH_PATTERN = /^[\w./-]+$/;

const THUMBNAIL_SCENE_FILTERS = [
  'fps=12:start_time=0:eof_action=pass:round=down',
  'thumbnail=12',
  String.raw`select=gt(scene\,0.1)-eq(prev_selected_n\,n)+isnan(prev_selected_n)+gt(n\,20)`,
  'trim=end_frame=2',
  'reverse',
] as const;

/** A LUT path that requires no escaping inside an FFmpeg filter graph. */
export const isSafeFilterPath = (path: string): boolean => SAFE_FILTER_PATH_PATTERN.test(path);

export const isVideoRotated = (videoStream: VideoStreamInfo): boolean => Math.abs(videoStream.rotation) === 90;

export const isVideoVertical = (videoStream: VideoStreamInfo): boolean =>
  videoStream.height > videoStream.width || isVideoRotated(videoStream);

const roundDownToEven = (value: number): number => (value % 2 === 0 ? value : value - 1);

const targetsVideo = (target: TranscodeTarget): boolean =>
  target === TranscodeTarget.All || target === TranscodeTarget.Video;

const targetsAudio = (target: TranscodeTarget): boolean =>
  target === TranscodeTarget.All || target === TranscodeTarget.Audio;

const needsYuv420Conversion = (videoStream: VideoStreamInfo): boolean => !videoStream.pixelFormat.endsWith('420p');

const buildOpenClTonemapChain = (
  toneMapping: ToneMapping,
  colors: ColorTarget,
  targetDevice: 'qsv' | 'vaapi',
): string[] => {
  const params = [
    'desat=0',
    'format=nv12',
    `matrix=${colors.matrix}`,
    `primaries=${colors.primaries}`,
    `transfer=${colors.transfer}`,
    'range=pc',
    `tonemap=${toneMapping}`,
    'tonemap_mode=lum',
    'peak=100',
  ];
  return [
    'hwmap=derive_device=opencl',
    `tonemap_opencl=${params.join(':')}`,
    `hwmap=derive_device=${targetDevice}:reverse=1,format=${targetDevice}`,
  ];
};

const pickCodecLevel = (levels: CodecLevel[], frameUnits: number, rateUnits: number): CodecLevel =>
  levels.find((level) => frameUnits <= level.maxFrame && rateUnits <= level.maxRate) ?? levels.at(-1)!;

export const getOutputSize = (videoStream: VideoStreamInfo, targetRes: number): { width: number; height: number } => {
  const shortSide = Math.min(videoStream.height, videoStream.width);
  const longSide = Math.max(videoStream.height, videoStream.width);
  const scaledLongSide = roundDownToEven(Math.round(targetRes * (longSide / shortSide)));
  return isVideoVertical(videoStream)
    ? { width: targetRes, height: scaledLongSide }
    : { width: scaledLongSide, height: targetRes };
};

export const getCodecString = (codec: VideoCodec, width: number, height: number, fps: number): string => {
  switch (codec) {
    case VideoCodec.H264: {
      const macroblocks = Math.ceil(width / 16) * Math.ceil(height / 16);
      const level = pickCodecLevel(H264_LEVELS, macroblocks, macroblocks * fps);
      return `avc1.6400${level.token}`;
    }
    case VideoCodec.Hevc: {
      const pixels = width * height;
      const level = pickCodecLevel(HEVC_LEVELS, pixels, pixels * fps);
      return `hvc1.1.6.${level.token}.B0`;
    }
    case VideoCodec.Av1: {
      const pixels = width * height;
      const level = pickCodecLevel(AV1_LEVELS, pixels, pixels * fps);
      return `av01.0.${level.token}.08`;
    }
    default: {
      throw new Error(`Codec '${codec}' does not support HLS codec strings`);
    }
  }
};

export class BaseConfig implements VideoCodecSWConfig {
  readonly presets: string[] = [...ENCODER_PRESET_LADDER];
  /** Optional 360-degree stitch graph applied to equirectangular playback copies and thumbnails. */
  protected stitch?: VideoStitchGraph;

  protected constructor(
    protected config: ConfigFFmpegDto,
    protected tune: VideoTuning = { strictGop: false, lowLatency: false },
  ) {}

  static create(config: ConfigFFmpegDto, interfaces: VideoInterfaces, tune?: VideoTuning): VideoCodecSWConfig {
    if (config.accel === TranscodeHardwareAcceleration.Disabled) {
      return BaseConfig.createSoftwareBuilder(config, tune);
    }
    return BaseConfig.createHardwareBuilder(config, interfaces, tune);
  }

  /**
   * Builds a software transcode configuration for a 360-degree original stitched via `v360`.
   * The stream passed to `getCommand` describes the stitched frame rather than the raw input track.
   */
  static createStitched(config: ConfigFFmpegDto, stitch: VideoStitchGraph, tune?: VideoTuning): VideoCodecSWConfig {
    const swConfig: ConfigFFmpegDto = {
      ...config,
      accel: TranscodeHardwareAcceleration.Disabled,
      accelDecode: false,
    };
    const builder = BaseConfig.createSoftwareBuilder(swConfig, tune);
    builder.stitch = stitch;
    return builder;
  }

  private static createSoftwareBuilder(config: ConfigFFmpegDto, tune?: VideoTuning): BaseConfig {
    switch (config.targetVideoCodec) {
      case VideoCodec.H264: {
        return new H264Config(config, tune);
      }
      case VideoCodec.Hevc: {
        return new HEVCConfig(config, tune);
      }
      case VideoCodec.Vp9: {
        return new VP9Config(config, tune);
      }
      case VideoCodec.Av1: {
        return new AV1Config(config, tune);
      }
      default: {
        throw new Error(`Codec '${config.targetVideoCodec}' is unsupported`);
      }
    }
  }

  private static createHardwareBuilder(
    config: ConfigFFmpegDto,
    interfaces: VideoInterfaces,
    tune?: VideoTuning,
  ): VideoCodecSWConfig {
    const supportedCodecs = SUPPORTED_HWA_CODECS[config.accel];
    if (!supportedCodecs.includes(config.targetVideoCodec)) {
      throw new Error(
        `${config.accel.toUpperCase()} acceleration does not support codec '${config.targetVideoCodec.toUpperCase()}'. Supported codecs: ${supportedCodecs}`,
      );
    }

    switch (config.accel) {
      case TranscodeHardwareAcceleration.Nvenc: {
        return config.accelDecode
          ? new NvencHwDecodeConfig(config, interfaces, tune)
          : new NvencSwDecodeConfig(config, interfaces, tune);
      }
      case TranscodeHardwareAcceleration.Qsv: {
        return config.accelDecode
          ? new QsvHwDecodeConfig(config, interfaces, tune)
          : new QsvSwDecodeConfig(config, interfaces, tune);
      }
      case TranscodeHardwareAcceleration.Vaapi: {
        return config.accelDecode
          ? new VaapiHwDecodeConfig(config, interfaces, tune)
          : new VaapiSwDecodeConfig(config, interfaces, tune);
      }
      case TranscodeHardwareAcceleration.Rkmpp: {
        return config.accelDecode
          ? new RkmppHwDecodeConfig(config, interfaces, tune)
          : new RkmppSwDecodeConfig(config, interfaces, tune);
      }
      default: {
        throw new Error(`${config.accel.toUpperCase()} acceleration is unsupported`);
      }
    }
  }

  getCommand(
    target: TranscodeTarget,
    video: VideoStreamInfo,
    audio?: AudioStreamInfo,
    format?: VideoFormat,
  ): TranscodeCommand {
    const outputOptions: string[] = [
      ...this.getBaseOutputOptions(target, video, audio),
      ...this.getPresetOptions(),
      ...this.getBitrateOptions(),
      ...this.getEncoderOptions(),
      '-movflags',
      'faststart',
      '-fps_mode',
      'passthrough',
      '-v',
      'verbose',
    ];

    if (targetsVideo(target)) {
      const filters = this.getFilterOptions(video);
      if (this.stitch) {
        outputOptions.push('-filter_complex', toFilterComplex(this.stitch, filters));
      } else if (filters.length > 0) {
        outputOptions.push('-vf', filters.join(','));
      }
    }

    return {
      inputOptions: this.getBaseInputOptions(video, format),
      outputOptions,
      twoPass: this.eligibleForTwoPass(),
      progress: { frameCount: video.frameCount, percentInterval: 5 },
    };
  }

  getHlsCommand(options: HlsCommandOptions, video: VideoStreamInfo, audio?: AudioStreamInfo): string[] {
    const args: string[] = [...this.getBaseInputOptions(video)];
    if (options.seekSeconds) {
      args.push('-ss', String(options.seekSeconds));
    }

    const frameRate = `${options.packetCount * options.timeBase}/${options.totalDuration}`;
    args.push(
      '-nostdin',
      '-nostats',
      '-i',
      options.inputPath,
      ...this.getBaseOutputOptions(options.target, video, audio),
      ...this.getPresetOptions(),
      ...this.getBitrateOptions(),
      ...this.getEncoderOptions(),
      '-copyts',
      '-r',
      frameRate,
      '-avoid_negative_ts',
      'disabled',
      '-f',
      'hls',
      '-hls_time',
      String(options.segmentDuration),
      '-hls_list_size',
      '0',
      '-hls_segment_type',
      'fmp4',
      '-hls_fmp4_init_filename',
      options.initFilename,
      '-hls_segment_options',
      'movflags=+frag_discont',
      '-hls_flags',
      'temp_file',
      '-hls_segment_filename',
      options.segmentFilename,
      '-start_number',
      String(options.startSegment),
    );

    if (targetsVideo(options.target)) {
      const filters = this.getFilterOptions(video);
      if (filters.length > 0) {
        args.push('-vf', filters.join(','));
      }
    }

    args.push(options.playlistFilename);
    return args;
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  getBaseInputOptions(videoStream: VideoStreamInfo, format?: VideoFormat): string[] {
    return this.getInputThreadOptions();
  }

  getBaseOutputOptions(target: TranscodeTarget, videoStream: VideoStreamInfo, audioStream?: AudioStreamInfo): string[] {
    const encodeVideo = targetsVideo(target);
    const encodeAudio = targetsAudio(target);
    const videoCodec = encodeVideo ? this.getVideoCodec() : 'copy';
    const audioCodec = encodeAudio ? this.getAudioEncoder() : 'copy';
    const videoMap = this.stitch && videoCodec !== 'copy' ? STITCHED_VIDEO_LABEL : `0:${videoStream.index}`;

    const args: string[] = ['-c:v', videoCodec, '-c:a', audioCodec, '-map', videoMap, '-map_metadata', '-1'];

    if (audioStream) {
      args.push('-map', `0:${audioStream.index}`);
      if (encodeAudio) {
        args.push(...getDeliveryAudioChannelArgs(audioStream, this.getAudioChannelPolicy()));
      }
    }

    const bframes = this.getBFrames();
    if (bframes > -1) {
      args.push('-bf', String(bframes));
    }

    const refs = this.getRefs();
    if (refs > 0) {
      args.push('-refs', String(refs));
    }

    const gopSize = this.getGopSize();
    if (gopSize > 0) {
      args.push('-g', String(gopSize));
      if (this.tune.strictGop) {
        args.push('-keyint_min', String(gopSize));
      }
    }

    const isHevcOutput =
      this.config.targetVideoCodec === VideoCodec.Hevc && (videoCodec !== 'copy' || videoStream.codecName === 'hevc');
    if (isHevcOutput) {
      args.push('-tag:v', 'hvc1');
    }

    return args;
  }

  /** Channel layout policy for delivery proxies and HLS renditions; masters override with Preserve. */
  getAudioChannelPolicy(): AudioChannelPolicy {
    return AudioChannelPolicy.DownmixStereo;
  }

  getEncoderOptions(): string[] {
    return [];
  }

  getFilterOptions(videoStream: VideoStreamInfo): string[] {
    const filters: string[] = [];
    if (this.stitch) {
      filters.push(this.stitch.projection);
    }

    // Log LUT conversion incorporates scaling, gamut/curve conversion, and output pixel formatting.
    const logChain = this.getLogConversion(videoStream);
    if (logChain.length > 0) {
      filters.push(...logChain);
      return filters;
    }

    if (this.shouldScale(videoStream)) {
      filters.push(`scale=${this.getScaling(videoStream)}`);
    }

    const tonemapChain = this.getToneMapping(videoStream);
    if (tonemapChain.length > 0) {
      filters.push(...tonemapChain);
    } else if (needsYuv420Conversion(videoStream)) {
      filters.push('format=yuv420p');
    }

    return filters;
  }

  getPresetOptions(): string[] {
    return ['-preset', this.config.preset];
  }

  getBitrateOptions(): string[] {
    const bitrates = this.getBitrateDistribution();
    if (this.eligibleForTwoPass()) {
      return [
        '-b:v',
        `${bitrates.target}${bitrates.unit}`,
        '-minrate',
        `${bitrates.min}${bitrates.unit}`,
        '-maxrate',
        `${bitrates.max}${bitrates.unit}`,
      ];
    }

    const qualityFlag = this.useCQP() ? '-q:v' : '-crf';
    const qualityArgs = [qualityFlag, String(this.config.crf)];
    if (bitrates.max > 0) {
      return [
        ...qualityArgs,
        '-maxrate',
        `${bitrates.max}${bitrates.unit}`,
        '-bufsize',
        `${bitrates.max * 2}${bitrates.unit}`,
      ];
    }
    return qualityArgs;
  }

  getInputThreadOptions(): string[] {
    return [];
  }

  getOutputThreadOptions(): string[] {
    return this.config.threads > 0 ? ['-threads', String(this.config.threads)] : [];
  }

  eligibleForTwoPass(): boolean {
    return (
      this.config.twoPass && this.config.accel === TranscodeHardwareAcceleration.Disabled && this.isBitrateConstrained()
    );
  }

  getBitrateDistribution(): BitrateDistribution {
    const max = this.getMaxBitrateValue();
    const target = Math.ceil(max / VOD_TARGET_BITRATE_RATIO);
    const min = target / 2;
    const unit = this.getBitrateUnit();
    return { max, target, min, unit };
  }

  getTargetResolution(videoStream: VideoStreamInfo): number {
    const rawTarget =
      this.config.targetResolution === 'original'
        ? Math.min(videoStream.height, videoStream.width)
        : Number.parseInt(this.config.targetResolution);
    return roundDownToEven(rawTarget);
  }

  shouldScale(videoStream: VideoStreamInfo): boolean {
    const hasOddSide = videoStream.height % 2 !== 0 || videoStream.width % 2 !== 0;
    const exceedsTarget = Math.min(videoStream.height, videoStream.width) > this.getTargetResolution(videoStream);
    return hasOddSide || exceedsTarget;
  }

  shouldToneMap(videoStream: VideoStreamInfo): boolean {
    if (this.config.tonemap === ToneMapping.Disabled) {
      return false;
    }
    return (
      videoStream.colorTransfer === ColorTransfer.Smpte2084 || videoStream.colorTransfer === ColorTransfer.AribStdB67
    );
  }

  getScaling(videoStream: VideoStreamInfo, mult = 2): string {
    const targetRes = this.getTargetResolution(videoStream);
    return isVideoVertical(videoStream) ? `${targetRes}:-${mult}` : `-${mult}:${targetRes}`;
  }

  isBitrateConstrained(): boolean {
    return this.getMaxBitrateValue() > 0;
  }

  getBitrateUnit(): string {
    const maxBitrate = this.getMaxBitrateValue();
    return this.config.maxBitrate.trim().slice(String(maxBitrate).length) || 'k';
  }

  getMaxBitrateValue(): number {
    return Number.parseInt(this.config.maxBitrate) || 0;
  }

  getPresetIndex(): number {
    return this.presets.indexOf(this.config.preset);
  }

  getColors(): ColorTarget {
    return { ...BT709_TARGET };
  }

  getToneMapping(videoStream: VideoStreamInfo): string[] {
    const { primaries, transfer, matrix } = this.getColors();
    if (videoStream.dolbyVisionReshape && this.config.tonemap !== ToneMapping.Disabled) {
      // Profile 5 IPT-PQ-C2 streams require libplacebo reshaping alongside tone mapping.
      return [
        `libplacebo=apply_dolbyvision=true:tonemapping=${this.config.tonemap}:colorspace=${matrix}:color_primaries=${primaries}:color_trc=${transfer}:range=pc:format=yuv420p`,
      ];
    }
    if (!this.shouldToneMap(videoStream)) {
      return [];
    }

    return [
      `tonemapx=tonemap=${this.config.tonemap}:desat=0:p=${primaries}:t=${transfer}:m=${matrix}:r=pc:peak=100:format=yuv420p`,
    ];
  }

  /** Color range for Log-to-Rec.709 playback output; stills override with full range (`pc`). */
  getLogOutputRange(): 'tv' | 'pc' {
    return 'tv';
  }

  /**
   * Builds a CPU Log-to-Rec.709 filter chain using tetrahedral 3D LUT interpolation in 16-bit RGB.
   * PQ and HLG clips stay on the HDR tone-mapping path instead.
   */
  getLogConversion(
    videoStream: VideoStreamInfo,
    { scale = true, pixelFormat = 'yuv420p' }: { scale?: boolean; pixelFormat?: 'yuv420p' | 'nv12' } = {},
  ): string[] {
    const conversion = videoStream.logConversion;
    if (!conversion || isHdrTransfer(videoStream.colorTransfer)) {
      return [];
    }
    if (!isSafeFilterPath(conversion.lutPath)) {
      throw new Error(`Unsupported characters in LUT path ${conversion.lutPath}`);
    }

    const inputScaleArgs: string[] = [];
    if (scale && this.shouldScale(videoStream)) {
      inputScaleArgs.push(this.getScaling(videoStream));
    }
    inputScaleArgs.push(`in_color_matrix=${conversion.inputMatrix}`, `in_range=${conversion.inputRange}`);

    const range = this.getLogOutputRange();
    return [
      `scale=${inputScaleArgs.join(':')}`,
      'format=gbrp16le',
      `lut3d=file=${conversion.lutPath}:interp=tetrahedral`,
      `scale=out_color_matrix=bt709:out_range=${range}`,
      `format=${pixelFormat}`,
      `setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=${range}`,
    ];
  }

  getAudioEncoder(): string {
    return AUDIO_ENCODER[this.config.targetAudioCodec];
  }

  getVideoCodec(): string {
    // Explicit software encoder names prevent FFmpeg from picking hardware encoders when accel is disabled.
    switch (this.config.targetVideoCodec) {
      case VideoCodec.H264: {
        return 'libx264';
      }
      case VideoCodec.Hevc: {
        return 'libx265';
      }
      default: {
        return this.config.targetVideoCodec;
      }
    }
  }

  getBFrames(): number {
    return this.config.bframes;
  }

  getRefs(): number {
    return this.config.refs;
  }

  getGopSize(): number {
    return this.config.gopSize;
  }

  useCQP(): boolean {
    return this.config.cqMode === CQMode.Cqp;
  }
}

export class BaseHWConfig extends BaseConfig {
  protected device: string;

  constructor(
    protected override config: ConfigFFmpegDto,
    protected interfaces: VideoInterfaces,
    tune?: VideoTuning,
  ) {
    super(config, tune);
    this.device = this.getDevice(interfaces);
  }

  validateDevices(devices: string[]): string[] {
    if (devices.length === 0) {
      throw new Error('No /dev/dri devices found. If using Docker, make sure at least one /dev/dri device is mounted');
    }
    return devices.filter((device) => device.startsWith('renderD') || device.startsWith('card'));
  }

  getDevice({ dri }: VideoInterfaces): string {
    if (this.config.preferredHwDevice === 'auto') {
      const candidates = this.validateDevices(dri);
      if (candidates.length === 0) {
        throw new Error(
          'No /dev/dri renderD or card devices found. If using Docker, make sure a hardware render device is mounted',
        );
      }
      let chosen = candidates[0];
      for (let i = 1; i < candidates.length; i++) {
        if (chosen.localeCompare(candidates[i]) < 0) {
          chosen = candidates[i];
        }
      }
      return `/dev/dri/${chosen}`;
    }

    const deviceName = this.config.preferredHwDevice.replace('/dev/dri/', '');
    if (!dri.includes(deviceName)) {
      throw new Error(`Device '${deviceName}' does not exist. If using Docker, make sure this device is mounted`);
    }
    return `/dev/dri/${deviceName}`;
  }

  override getVideoCodec(): string {
    return `${this.config.targetVideoCodec}_${this.config.accel}`;
  }

  override getGopSize(): number {
    return this.config.gopSize > 0 ? this.config.gopSize : DEFAULT_HW_GOP_SIZE;
  }
}

export class ThumbnailConfig extends BaseConfig {
  constructor(
    config: ConfigFFmpegDto,
    private startTime = 0,
    /** Optional 360-degree stitch graph applied before thumbnail selection. */
    stitch?: VideoStitchGraph,
  ) {
    super(config);
    this.stitch = stitch;
  }

  static override create(
    config: ConfigFFmpegDto,
    interfacesOrStartTime: VideoInterfaces | number = 0,
  ): VideoCodecSWConfig {
    const startTime = typeof interfacesOrStartTime === 'number' ? interfacesOrStartTime : 0;
    return new ThumbnailConfig(config, startTime);
  }

  override getBaseInputOptions(videoStream: VideoStreamInfo, format?: VideoFormat): string[] {
    const args: string[] = [];
    if (this.startTime > 0) {
      args.push('-ss', String(this.startTime));
    } else if (format?.formatName !== 'mpegts') {
      args.push('-skip_frame', 'nointra');
    }
    args.push('-sws_flags', 'accurate_rnd+full_chroma_int');

    const metadataOverrides: string[] = [];
    if (videoStream.colorPrimaries === ColorPrimaries.Reserved) {
      metadataOverrides.push('colour_primaries=1');
    }
    if (videoStream.colorMatrix === ColorMatrix.Reserved) {
      metadataOverrides.push('matrix_coefficients=1');
    }
    if (videoStream.colorTransfer === ColorTransfer.Reserved) {
      metadataOverrides.push('transfer_characteristics=1');
    }
    if (metadataOverrides.length > 0) {
      args.push(`-bsf:${videoStream.index}`, `${videoStream.codecName}_metadata=${metadataOverrides.join(':')}`);
    }

    return args;
  }

  override getBaseOutputOptions(): string[] {
    const args = ['-fps_mode', 'vfr', '-frames:v', '1', '-update', '1'];
    if (this.stitch) {
      args.unshift('-map', STITCHED_VIDEO_LABEL);
    }
    return args;
  }

  override getFilterOptions(videoStream: VideoStreamInfo): string[] {
    return [...THUMBNAIL_SCENE_FILTERS, ...super.getFilterOptions(videoStream)];
  }

  override getPresetOptions(): string[] {
    return [];
  }

  override getBitrateOptions(): string[] {
    return [];
  }

  override eligibleForTwoPass(): boolean {
    return false;
  }

  override getScaling(videoStream: VideoStreamInfo): string {
    return `${super.getScaling(videoStream)}:flags=lanczos+accurate_rnd+full_chroma_int:out_range=pc`;
  }

  override getLogOutputRange(): 'tv' | 'pc' {
    return 'pc';
  }
}

export class H264Config extends BaseConfig {
  override getEncoderOptions(): string[] {
    const args = [...this.getOutputThreadOptions()];
    if (this.tune.strictGop) {
      args.push('-sc_threshold:v', '0');
    }
    if (this.config.threads === 1) {
      args.push('-x264-params', 'frame-threads=1:pools=none');
    }
    return args;
  }
}

export class HEVCConfig extends BaseConfig {
  override getEncoderOptions(): string[] {
    const args = [...this.getOutputThreadOptions()];
    const x265Params: string[] = [];
    if (this.tune.strictGop) {
      x265Params.push('no-scenecut=1', 'no-open-gop=1');
    }
    if (this.config.threads === 1) {
      x265Params.push('frame-threads=1', 'pools=none');
    }
    if (x265Params.length > 0) {
      args.push('-x265-params', x265Params.join(':'));
    }
    return args;
  }
}

export class VP9Config extends BaseConfig {
  override getPresetOptions(): string[] {
    // Cap at 5 so VP9 stays out of realtime mode where -crf and -threads are overridden.
    const cpuUsed = Math.min(this.getPresetIndex(), 5);
    return cpuUsed >= 0 ? ['-cpu-used', String(cpuUsed)] : [];
  }

  override getBitrateOptions(): string[] {
    const bitrates = this.getBitrateDistribution();
    if (bitrates.max > 0 && this.eligibleForTwoPass()) {
      return [
        '-b:v',
        `${bitrates.target}${bitrates.unit}`,
        '-minrate',
        `${bitrates.min}${bitrates.unit}`,
        '-maxrate',
        `${bitrates.max}${bitrates.unit}`,
      ];
    }

    const qualityFlag = this.useCQP() ? '-q:v' : '-crf';
    return [qualityFlag, String(this.config.crf), '-b:v', `${bitrates.max}${bitrates.unit}`];
  }

  override getEncoderOptions(): string[] {
    return ['-row-mt', '1', ...this.getOutputThreadOptions()];
  }

  override eligibleForTwoPass(): boolean {
    return this.config.twoPass;
  }
}

export class AV1Config extends BaseConfig {
  override getVideoCodec(): string {
    return 'libsvtav1';
  }

  override getPresetOptions(): string[] {
    // Offset by +4 so preset choices map onto the practical SVT-AV1 4..12 speed range.
    const svtPreset = this.getPresetIndex() + 4;
    return svtPreset >= 0 ? ['-preset', String(svtPreset)] : [];
  }

  override getBitrateOptions(): string[] {
    return ['-crf', String(this.config.crf)];
  }

  override getEncoderOptions(): string[] {
    const svtParams: string[] = [];
    if (this.tune.lowLatency) {
      svtParams.push('hierarchical-levels=3', 'lookahead=0', 'enable-tf=0');
    }
    if (this.config.threads > 0) {
      svtParams.push(`lp=${this.config.threads}`);
    }
    const bitrates = this.getBitrateDistribution();
    if (bitrates.max > 0) {
      svtParams.push(`mbr=${bitrates.max}${bitrates.unit}`);
    }
    return svtParams.length > 0 ? ['-svtav1-params', svtParams.join(':')] : [];
  }

  override eligibleForTwoPass(): boolean {
    return this.config.twoPass;
  }
}

export class NvencSwDecodeConfig extends BaseHWConfig {
  override getDevice(): string {
    return '0';
  }

  override getBaseInputOptions(): string[] {
    return ['-init_hw_device', `cuda=cuda:${this.device}`, '-filter_hw_device', 'cuda'];
  }

  override getBaseOutputOptions(
    target: TranscodeTarget,
    videoStream: VideoStreamInfo,
    audioStream?: AudioStreamInfo,
  ): string[] {
    const args: string[] = [
      '-tune',
      'hq',
      '-qmin',
      '0',
      '-rc-lookahead',
      '20',
      '-i_qfactor',
      '0.75',
      ...super.getBaseOutputOptions(target, videoStream, audioStream),
    ];
    if (this.getBFrames() > 0) {
      args.push('-b_ref_mode', 'middle', '-b_qfactor', '1.1');
    }
    if (this.config.temporalAQ) {
      args.push('-temporal-aq', '1');
    }
    return args;
  }

  override getFilterOptions(videoStream: VideoStreamInfo): string[] {
    const logChain = this.getLogConversion(videoStream, { scale: false, pixelFormat: 'nv12' });
    const filters = logChain.length > 0 ? [...logChain] : [...this.getToneMapping(videoStream)];
    filters.push('hwupload_cuda');
    if (this.shouldScale(videoStream)) {
      filters.push(`scale_cuda=${this.getScaling(videoStream)}:format=nv12`);
    }
    return filters;
  }

  override getPresetOptions(): string[] {
    const index = this.getPresetIndex();
    if (index < 0) {
      return [];
    }
    // NVENC presets run from p1 (fastest) to p7 (highest quality), inverting the preset ladder.
    const nvencPreset = 7 - Math.min(6, index);
    return ['-preset', `p${nvencPreset}`];
  }

  override getBitrateOptions(): string[] {
    const bitrates = this.getBitrateDistribution();
    if (bitrates.max > 0 && this.config.twoPass) {
      return [
        '-b:v',
        `${bitrates.target}${bitrates.unit}`,
        '-maxrate',
        `${bitrates.max}${bitrates.unit}`,
        '-bufsize',
        `${bitrates.target}${bitrates.unit}`,
        '-multipass',
        '2',
      ];
    }
    if (bitrates.max > 0) {
      return [
        '-cq:v',
        String(this.config.crf),
        '-maxrate',
        `${bitrates.max}${bitrates.unit}`,
        '-bufsize',
        `${bitrates.target}${bitrates.unit}`,
      ];
    }
    return ['-cq:v', String(this.config.crf)];
  }

  override getEncoderOptions(): string[] {
    const args = [...this.getOutputThreadOptions()];
    if (this.tune.strictGop) {
      args.push('-forced-idr', '1');
    }
    return args;
  }

  override getRefs(): number {
    const bframes = this.getBFrames();
    if (bframes > 0 && bframes < 3 && this.config.refs < 3) {
      return 0;
    }
    return this.config.refs;
  }
}

export class NvencHwDecodeConfig extends NvencSwDecodeConfig {
  override getBaseInputOptions(): string[] {
    return ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda', '-noautorotate', ...this.getInputThreadOptions()];
  }

  override getFilterOptions(videoStream: VideoStreamInfo): string[] {
    const filters: string[] = [];
    const tonemapChain = this.getToneMapping(videoStream);
    if (this.shouldScale(videoStream) || (tonemapChain.length === 0 && needsYuv420Conversion(videoStream))) {
      filters.push(`scale_cuda=${this.getScaling(videoStream)}`);
    }
    filters.push(...tonemapChain);
    if (filters.length > 0) {
      filters[filters.length - 1] = `${filters.at(-1)}:format=nv12`;
    }
    return filters;
  }

  override getToneMapping(videoStream: VideoStreamInfo): string[] {
    if (!this.shouldToneMap(videoStream)) {
      return [];
    }

    const { matrix, primaries, transfer } = this.getColors();
    const params = [
      'desat=0',
      `matrix=${matrix}`,
      `primaries=${primaries}`,
      'range=pc',
      `tonemap=${this.config.tonemap}`,
      'tonemap_mode=lum',
      `transfer=${transfer}`,
      'peak=100',
    ];
    return [`tonemap_cuda=${params.join(':')}`];
  }

  override getInputThreadOptions(): string[] {
    return ['-threads', '1'];
  }

  override getEncoderOptions(): string[] {
    return this.tune.strictGop ? ['-forced-idr', '1'] : [];
  }
}

export class QsvSwDecodeConfig extends BaseHWConfig {
  override getBaseInputOptions(): string[] {
    return ['-init_hw_device', `qsv=hw,child_device=${this.device}`, '-filter_hw_device', 'hw'];
  }

  override getBaseOutputOptions(
    target: TranscodeTarget,
    videoStream: VideoStreamInfo,
    audioStream?: AudioStreamInfo,
  ): string[] {
    const args = [...super.getBaseOutputOptions(target, videoStream, audioStream)];
    if (this.config.targetVideoCodec === VideoCodec.Vp9) {
      args.push('-low_power', '1');
    }
    return args;
  }

  override getFilterOptions(videoStream: VideoStreamInfo): string[] {
    const logChain = this.getLogConversion(videoStream, { scale: false, pixelFormat: 'nv12' });
    const filters = logChain.length > 0 ? [...logChain] : [...this.getToneMapping(videoStream)];
    filters.push('hwupload=extra_hw_frames=64');
    if (this.shouldScale(videoStream)) {
      filters.push(`scale_qsv=${this.getScaling(videoStream)}:mode=hq:format=nv12`);
    }
    return filters;
  }

  override getPresetOptions(): string[] {
    const index = this.getPresetIndex();
    if (index < 0) {
      return [];
    }
    return ['-preset', String(Math.min(6, index) + 1)];
  }

  override getBitrateOptions(): string[] {
    const qualityFlag = this.useCQP() ? '-q:v' : '-global_quality:v';
    const args = [qualityFlag, String(this.config.crf)];
    const bitrates = this.getBitrateDistribution();
    if (bitrates.max > 0) {
      // QSV enforces -maxrate with -global_quality only when paired with -b:v (QVBR mode).
      if (!this.useCQP()) {
        args.push('-b:v', `${bitrates.target}${bitrates.unit}`);
      }
      args.push('-maxrate', `${bitrates.max}${bitrates.unit}`, '-bufsize', `${bitrates.max * 2}${bitrates.unit}`);
    }
    return args;
  }

  override getBFrames(): number {
    return this.config.bframes < 0 ? DEFAULT_QSV_BFRAMES : this.config.bframes;
  }

  override getRefs(): number {
    return this.config.refs <= 0 ? DEFAULT_QSV_REFS : this.config.refs;
  }

  override useCQP(): boolean {
    return this.config.cqMode === CQMode.Cqp || this.config.targetVideoCodec === VideoCodec.Vp9;
  }

  override getScaling(videoStream: VideoStreamInfo): string {
    return super.getScaling(videoStream, 1);
  }

  override getEncoderOptions(): string[] {
    const args = [...this.getOutputThreadOptions()];
    if (this.tune.strictGop) {
      args.push('-idr_interval', '0');
    }
    return args;
  }
}

export class QsvHwDecodeConfig extends QsvSwDecodeConfig {
  override getBaseInputOptions(): string[] {
    return [
      '-hwaccel',
      'qsv',
      '-hwaccel_output_format',
      'qsv',
      '-async_depth',
      '4',
      '-noautorotate',
      '-qsv_device',
      this.device,
      ...this.getInputThreadOptions(),
    ];
  }

  override getFilterOptions(videoStream: VideoStreamInfo): string[] {
    const filters: string[] = [];
    const tonemapChain = this.getToneMapping(videoStream);
    if (tonemapChain.length === 0 && needsYuv420Conversion(videoStream)) {
      filters.push(`scale_qsv=${this.getScaling(videoStream)}:async_depth=4:mode=hq:format=nv12`);
    } else if (this.shouldScale(videoStream)) {
      filters.push(`scale_qsv=${this.getScaling(videoStream)}:async_depth=4:mode=hq`);
    }
    filters.push(...tonemapChain);
    return filters;
  }

  override getToneMapping(videoStream: VideoStreamInfo): string[] {
    if (!this.shouldToneMap(videoStream)) {
      return [];
    }
    return buildOpenClTonemapChain(this.config.tonemap, this.getColors(), 'qsv');
  }

  override getInputThreadOptions(): string[] {
    return ['-threads', '1'];
  }
}

export class VaapiSwDecodeConfig extends BaseHWConfig {
  override getBaseInputOptions(): string[] {
    return ['-init_hw_device', `vaapi=accel:${this.device}`, '-filter_hw_device', 'accel'];
  }

  override getFilterOptions(videoStream: VideoStreamInfo): string[] {
    const logChain = this.getLogConversion(videoStream, { scale: false, pixelFormat: 'nv12' });
    const filters = logChain.length > 0 ? [...logChain] : [...this.getToneMapping(videoStream)];
    filters.push('hwupload=extra_hw_frames=64');
    if (this.shouldScale(videoStream)) {
      filters.push(`scale_vaapi=${this.getScaling(videoStream)}:mode=hq:out_range=pc:format=nv12`);
    }
    return filters;
  }

  override getPresetOptions(): string[] {
    const index = this.getPresetIndex();
    if (index < 0) {
      return [];
    }
    return ['-compression_level', String(Math.min(6, index) + 1)];
  }

  override getBitrateOptions(): string[] {
    const bitrates = this.getBitrateDistribution();
    const args: string[] = [];

    if (this.config.targetVideoCodec === VideoCodec.Vp9) {
      args.push('-bsf:v', 'vp9_raw_reorder,vp9_superframe');
    }

    // VAAPI exposes either VBR bitrate capping or quality-driven RC modes, not both together.
    if (bitrates.max > 0) {
      args.push(
        '-b:v',
        `${bitrates.target}${bitrates.unit}`,
        '-maxrate',
        `${bitrates.max}${bitrates.unit}`,
        '-minrate',
        `${bitrates.min}${bitrates.unit}`,
        '-rc_mode',
        '3',
      );
    } else if (this.useCQP()) {
      args.push('-qp:v', String(this.config.crf), '-global_quality:v', String(this.config.crf), '-rc_mode', '1');
    } else {
      args.push('-global_quality:v', String(this.config.crf), '-rc_mode', '4');
    }

    return args;
  }

  override useCQP(): boolean {
    return this.config.cqMode !== CQMode.Icq || this.config.targetVideoCodec === VideoCodec.Vp9;
  }

  override getEncoderOptions(): string[] {
    const args = [...this.getOutputThreadOptions()];
    if (this.tune.strictGop) {
      args.push('-idr_interval', '0');
    }
    return args;
  }
}

export class VaapiHwDecodeConfig extends VaapiSwDecodeConfig {
  override getBaseInputOptions(): string[] {
    return [
      '-hwaccel',
      'vaapi',
      '-hwaccel_output_format',
      'vaapi',
      '-noautorotate',
      '-hwaccel_device',
      this.device,
      ...this.getInputThreadOptions(),
    ];
  }

  override getFilterOptions(videoStream: VideoStreamInfo): string[] {
    const filters: string[] = [];
    const tonemapChain = this.getToneMapping(videoStream);
    if (tonemapChain.length === 0 && needsYuv420Conversion(videoStream)) {
      filters.push(`scale_vaapi=${this.getScaling(videoStream)}:mode=hq:out_range=pc:format=nv12`);
    } else if (this.shouldScale(videoStream)) {
      filters.push(`scale_vaapi=${this.getScaling(videoStream)}:mode=hq:out_range=pc`);
    }
    filters.push(...tonemapChain);
    return filters;
  }

  override getToneMapping(videoStream: VideoStreamInfo): string[] {
    if (!this.shouldToneMap(videoStream)) {
      return [];
    }
    return buildOpenClTonemapChain(this.config.tonemap, this.getColors(), 'vaapi');
  }

  override getInputThreadOptions(): string[] {
    return ['-threads', '1'];
  }
}

export class RkmppSwDecodeConfig extends BaseHWConfig {
  override eligibleForTwoPass(): boolean {
    return false;
  }

  override getBaseInputOptions(): string[] {
    return [];
  }

  override getPresetOptions(): string[] {
    switch (this.config.targetVideoCodec) {
      case VideoCodec.H264: {
        return ['-level', '51'];
      }
      case VideoCodec.Hevc: {
        return ['-level', '153'];
      }
      default: {
        throw new Error(`Incompatible video codec for RKMPP: ${this.config.targetVideoCodec}`);
      }
    }
  }

  override getBitrateOptions(): string[] {
    const maxBitrate = this.getMaxBitrateValue();
    if (maxBitrate > 0) {
      return ['-rc_mode', 'AVBR', '-b:v', `${maxBitrate}${this.getBitrateUnit()}`];
    }
    return ['-rc_mode', 'CQP', '-qp_init', String(this.config.crf)];
  }

  override getVideoCodec(): string {
    return `${this.config.targetVideoCodec}_rkmpp`;
  }
}

export class RkmppHwDecodeConfig extends RkmppSwDecodeConfig {
  override getBaseInputOptions(): string[] {
    return ['-hwaccel', 'rkmpp', '-hwaccel_output_format', 'drm_prime', '-afbc', 'rga', '-noautorotate'];
  }

  override getFilterOptions(videoStream: VideoStreamInfo): string[] {
    if (this.shouldToneMap(videoStream)) {
      const { primaries, transfer, matrix } = this.getColors();
      const scaleP010 = `scale_rkrga=${this.getScaling(videoStream)}:format=p010:afbc=1:async_depth=4`;
      if (this.interfaces.mali) {
        return [
          scaleP010,
          'hwmap=derive_device=opencl:mode=read',
          `tonemap_opencl=format=nv12:r=pc:p=${primaries}:t=${transfer}:m=${matrix}:tonemap=${this.config.tonemap}:desat=0:tonemap_mode=lum:peak=100`,
          'hwmap=derive_device=rkmpp:mode=write:reverse=1',
          'format=drm_prime',
        ];
      }
      return [
        scaleP010,
        'hwdownload',
        'format=p010',
        `tonemapx=tonemap=${this.config.tonemap}:desat=0:p=${primaries}:t=${transfer}:m=${matrix}:r=pc:peak=100:format=yuv420p`,
        'hwupload',
      ];
    }
    if (this.shouldScale(videoStream)) {
      return [`scale_rkrga=${this.getScaling(videoStream)}:format=nv12:afbc=1:async_depth=4`];
    }
    return [];
  }
}

/**
 * Extracts a single unscaled PNG keyframe from a Live or Motion Photo clip at `timeMs`.
 * Input seeking preserves display-matrix autorotation, and HDR streams reuse thumbnail tone mapping.
 */
export function getKeyframeCommand(config: ConfigFFmpegDto, video: VideoStreamInfo, timeMs: number): TranscodeCommand {
  const tonemapFilters = new ThumbnailConfig({ ...config, targetResolution: 'original' }).getToneMapping(video);
  const outputOptions = [
    '-map',
    `0:${video.index}`,
    '-map_metadata',
    '-1',
    '-an',
    '-frames:v',
    '1',
    '-update',
    '1',
    '-c:v',
    'png',
  ];
  if (tonemapFilters.length > 0) {
    outputOptions.push('-vf', tonemapFilters.join(','));
  }

  return {
    inputOptions: ['-ss', (Math.max(0, timeMs) / 1000).toFixed(3)],
    outputOptions,
    twoPass: false,
    progress: { frameCount: 1, percentInterval: 100 },
  };
}
