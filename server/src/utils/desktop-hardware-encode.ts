import type { ConfigFFmpegDto } from 'src/dtos/config.dto.js';
import type { AudioStreamInfo, TranscodeCommand, VideoStreamInfo } from 'src/types.js';
import { TranscodeHardwareAcceleration, TranscodeTarget, VideoCodec } from 'src/enum.js';
import { DesktopTranscodeCommand, desktopTranscodeCommandAllowed } from 'src/utils/desktop-transcode.js';
import { BaseConfig, BaseHWConfig, NvencSwDecodeConfig, QsvSwDecodeConfig, getOutputSize } from 'src/utils/media.js';

/** The profile does not say which card is which; a computer with one card has it here. */
const VAAPI_DEVICE = 'renderD128';

/**
 * FL-2196: the same playback copy as the software command, made by one of a desktop's own encoders.
 * It decodes, scales and tone-maps on the processor exactly as the software command does, so only the
 * encoder's own options differ. Presets, GOP and reference choices are the ones this server uses for
 * the same encoder. Only options that Desktop 1.3.12 already accepts are used.
 */
class DesktopHardwareConfig extends BaseConfig {
  private family: string;
  /** This server's own configuration for the encoder, where it has one. */
  private own?: BaseHWConfig;

  constructor(
    config: ConfigFFmpegDto,
    private encoder: string,
    private video: VideoStreamInfo,
    /** VideoToolbox has no quality setting on an Intel Mac, only a bitrate. */
    private constantQuality: boolean,
  ) {
    super(config);
    this.family = encoder.split('_', 2)[1];
    const interfaces = { dri: [VAAPI_DEVICE], mali: false };
    const hardware = { ...config, preferredHwDevice: 'auto' };
    if (this.family === 'nvenc') {
      this.own = new NvencSwDecodeConfig({ ...hardware, accel: TranscodeHardwareAcceleration.Nvenc }, interfaces);
    } else if (this.family === 'qsv') {
      this.own = new QsvSwDecodeConfig({ ...hardware, accel: TranscodeHardwareAcceleration.Qsv }, interfaces);
    }
  }

  override getVideoCodec() {
    return this.encoder;
  }

  override eligibleForTwoPass() {
    return false;
  }

  override getBFrames() {
    return this.own?.getBFrames() ?? super.getBFrames();
  }

  override getRefs() {
    return this.own?.getRefs() ?? super.getRefs();
  }

  override getGopSize() {
    return this.config.gopSize > 0 ? this.config.gopSize : 256;
  }

  override getBaseInputOptions() {
    return this.family === 'vaapi' ? ['-vaapi_device', `/dev/dri/${VAAPI_DEVICE}`] : [];
  }

  override getFilterOptions(video: VideoStreamInfo) {
    const filters = super.getFilterOptions(video);
    // VAAPI encodes only frames that are already on the card, and takes them as nv12
    return this.family === 'vaapi'
      ? [...filters.filter((filter) => filter !== 'format=yuv420p'), 'format=nv12', 'hwupload']
      : filters;
  }

  override getPresetOptions() {
    const index = this.getPresetIndex();
    if (index < 0) {
      return [];
    }
    switch (this.family) {
      case 'nvenc': {
        return this.own!.getPresetOptions();
      }
      case 'qsv': {
        // the names of the 1 to 7 this server passes itself: Desktop 1.3.12 takes no number under 4
        return ['-preset', this.presets[Math.min(6, index)]];
      }
      case 'amf': {
        return ['-quality', index < 3 ? 'quality' : index < 6 ? 'balanced' : 'speed'];
      }
      default: {
        return [];
      }
    }
  }

  override getEncoderOptions(): string[] {
    switch (this.family) {
      case 'nvenc': {
        return ['-tune', 'hq', ...(this.config.temporalAQ ? ['-temporal-aq', '1'] : [])];
      }
      case 'qsv':
      case 'amf': {
        return ['-pix_fmt', 'nv12'];
      }
      default: {
        return [];
      }
    }
  }

  override getBitrateOptions() {
    const { crf } = this.config;
    const cap = this.capKbps();
    const limit = cap > 0 ? ['-maxrate', `${cap}k`, '-bufsize', `${cap * 2}k`] : [];
    // zero means "unset" to these encoders, so the best quality is 1
    const quality = String(Math.max(1, crf));
    switch (this.family) {
      case 'nvenc': {
        return ['-rc', 'vbr', '-cq', quality, '-b:v', '0', ...limit];
      }
      case 'qsv': {
        // QSV ignores -maxrate without -b:v, and constant QP takes no bitrate (see QsvSwDecodeConfig)
        return this.own!.useCQP()
          ? ['-q:v', quality, ...limit]
          : ['-global_quality', quality, ...(cap > 0 ? ['-b:v', `${this.targetKbps()}k`] : []), ...limit];
      }
      case 'videotoolbox': {
        // Its quality runs from 1 to 100, best last. Matched to CRF by measured similarity (SSIM) with
        // x264 and x265 at CRF 15 to 48 on Apple Silicon. With a limit it ignores the quality.
        return this.constantQuality && cap === 0
          ? ['-q:v', String(Math.min(100, Math.max(1, 111 - 2 * crf)))]
          : ['-b:v', `${this.targetKbps()}k`, ...limit];
      }
      case 'vaapi': {
        // It takes either a quality or a limit, and AV1 has no QP on the 0 to 51 scale
        return cap > 0 || this.config.targetVideoCodec === VideoCodec.Av1
          ? ['-rc_mode', 'VBR', '-b:v', `${this.targetKbps()}k`, ...limit]
          : ['-rc_mode', 'CQP', '-qp', quality];
      }
      default: {
        return cap > 0 || this.config.targetVideoCodec === VideoCodec.Av1
          ? ['-rc', 'vbr_peak', '-b:v', `${this.targetKbps()}k`, ...limit]
          : ['-rc', 'cqp', '-qp_i', quality, '-qp_p', quality];
      }
    }
  }

  private capKbps() {
    return this.getMaxBitrateValue() * (this.getBitrateUnit().toLowerCase().startsWith('m') ? 1000 : 1);
  }

  /**
   * The bitrate that stands for the chosen quality where an encoder only takes a bitrate: about
   * 0.1 bits a pixel for H.264 at CRF 23, and twice as much for every 6 steps better, as x264 does.
   */
  private targetKbps() {
    const { width, height } = this.shouldScale(this.video)
      ? getOutputSize(this.video, this.getTargetResolution(this.video))
      : this.video;
    const bitsPerPixel = this.config.targetVideoCodec === VideoCodec.H264 ? 0.1 : 0.06;
    const pixelsPerSecond = width * height * Math.min(this.video.frameRate || 30, 120);
    const wanted = (pixelsPerSecond * bitsPerPixel * 2 ** ((23 - this.config.crf) / 6)) / 1000;
    const cap = this.capKbps();
    return Math.max(1, Math.round(cap > 0 ? Math.min(wanted, cap / 1.45) : wanted));
  }
}

const FAMILIES: Partial<Record<VideoCodec, string[]>> = {
  [VideoCodec.H264]: ['videotoolbox', 'nvenc', 'qsv', 'vaapi', 'amf'],
  [VideoCodec.Hevc]: ['videotoolbox', 'nvenc', 'qsv', 'vaapi', 'amf'],
  [VideoCodec.Av1]: ['nvenc', 'qsv', 'vaapi', 'amf'],
};

/** The command an Intel Mac is sent for a VideoToolbox encoder. */
export const intelMacCommand = (encoder: string) => `${encoder}:intel`;

/**
 * Every hardware command this video could be made with, by encoder. The computer that claims the video
 * is sent the one for an encoder it reported. None when the picture is copied as it is.
 */
export const desktopHardwareCommands = (
  config: ConfigFFmpegDto,
  target: TranscodeTarget,
  video: VideoStreamInfo,
  audio?: AudioStreamInfo,
): Record<string, DesktopTranscodeCommand> => {
  const commands: Record<string, DesktopTranscodeCommand> = {};
  if (target !== TranscodeTarget.All && target !== TranscodeTarget.Video) {
    return commands;
  }
  const add = (key: string, encoder: string, constantQuality: boolean) => {
    const planned: TranscodeCommand = new DesktopHardwareConfig(config, encoder, video, constantQuality).getCommand(
      target,
      video,
      audio,
    );
    const { inputOptions, outputOptions } = planned;
    const command = { inputOptions, outputOptions, twoPass: false, frameCount: planned.progress.frameCount };
    if (desktopTranscodeCommandAllowed(command)) {
      commands[key] = command;
    }
  };
  for (const family of FAMILIES[config.targetVideoCodec] ?? []) {
    const encoder = `${config.targetVideoCodec}_${family}`;
    add(encoder, encoder, true);
    if (family === 'videotoolbox') {
      add(intelMacCommand(encoder), encoder, false);
    }
  }
  return commands;
};
