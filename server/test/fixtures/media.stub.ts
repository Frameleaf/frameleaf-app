import type { AudioStreamInfo, VideoFormat, VideoInfo, VideoStreamInfo } from 'src/types.js';
import {
  AacProfile,
  ColorMatrix,
  ColorPrimaries,
  ColorTransfer,
  DvProfile,
  DvSignalCompatibility,
  H264Profile,
  HevcProfile,
} from 'src/enum.js';

const QUICKTIME_FORMAT: VideoFormat = {
  formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
  formatLongName: 'QuickTime / MOV',
  duration: 0,
  bitrate: 0,
};

const MATROSKA_FORMAT: VideoFormat = {
  formatName: 'matroska,webm',
  formatLongName: 'Matroska / WebM',
  duration: 0,
  bitrate: 0,
};

const BASE_VIDEO_STREAM: VideoStreamInfo = {
  index: 0,
  width: 1920,
  height: 1080,
  codecName: 'hevc',
  profile: HevcProfile.Main,
  level: null,
  frameCount: 100,
  frameRate: 60,
  timeBase: 600,
  rotation: 0,
  bitrate: 0,
  pixelFormat: 'yuv420p',
  colorPrimaries: ColorPrimaries.Bt709,
  colorTransfer: ColorTransfer.Bt709,
  colorMatrix: ColorMatrix.Bt709,
  dvProfile: null,
  dvLevel: null,
  dvBlSignalCompatibilityId: null,
};

const BASE_AUDIO_STREAM: AudioStreamInfo = {
  index: 3,
  codecName: 'mp3',
  bitrate: 100,
  profile: null,
};

function makeVideoStream(overrides: Partial<VideoStreamInfo> = {}): VideoStreamInfo {
  return { ...BASE_VIDEO_STREAM, ...overrides };
}

function makeAudioStream(overrides: Partial<AudioStreamInfo> = {}): AudioStreamInfo {
  return { ...BASE_AUDIO_STREAM, ...overrides };
}

function makeFormat(overrides: Partial<VideoFormat> = {}): VideoFormat {
  return { ...QUICKTIME_FORMAT, ...overrides };
}

function makeVideoInfo(overrides: Partial<VideoInfo> = {}): Readonly<VideoInfo> {
  return Object.freeze<VideoInfo>({
    format: QUICKTIME_FORMAT,
    videoStreams: [BASE_VIDEO_STREAM],
    audioStreams: [BASE_AUDIO_STREAM],
    ...overrides,
  });
}

/** Fixtures shaped identically to `mediaRepository.probe()` outputs. */
export const videoInfoStub = {
  noVideoStreams: makeVideoInfo({ videoStreams: [] }),
  noAudioStreams: makeVideoInfo({ audioStreams: [] }),
  multipleVideoStreams: makeVideoInfo({
    videoStreams: [
      makeVideoStream({ index: 1, width: 400, frameCount: 2, bitrate: 101 }),
      makeVideoStream({ index: 0, width: 400, frameCount: 1, bitrate: 100 }),
      makeVideoStream({ index: 2, width: 400, codecName: 'h7000', frameCount: 3, bitrate: 99 }),
    ],
  }),
  multipleAudioStreams: makeVideoInfo({
    audioStreams: [
      makeAudioStream({ index: 2, bitrate: 102 }),
      makeAudioStream({ index: 1, bitrate: 101 }),
      makeAudioStream({ index: 0, bitrate: 100 }),
    ],
  }),
  noHeight: makeVideoInfo({
    videoStreams: [makeVideoStream({ height: 0, width: 400 })],
  }),
  videoStream2160p: makeVideoInfo({
    videoStreams: [makeVideoStream({ width: 3840, height: 2160, codecName: 'h264' })],
  }),
  videoStream40Mbps: makeVideoInfo({
    videoStreams: [makeVideoStream({ codecName: 'h264', bitrate: 40_000_000 })],
  }),
  videoStreamMTS: makeVideoInfo({
    format: makeFormat({
      formatName: 'mpegts',
      formatLongName: 'MPEG-TS (MPEG-2 Transport Stream)',
    }),
  }),
  videoStreamHDR: makeVideoInfo({
    videoStreams: [
      makeVideoStream({
        width: 480,
        height: 480,
        codecName: 'h264',
        profile: H264Profile.High10,
        pixelFormat: 'yuv420p10le',
        colorPrimaries: ColorPrimaries.Bt2020,
        colorMatrix: ColorMatrix.Bt2020Nc,
        colorTransfer: ColorTransfer.Smpte2084,
      }),
    ],
  }),
  videoStream10Bit: makeVideoInfo({
    videoStreams: [
      makeVideoStream({
        width: 480,
        height: 480,
        codecName: 'h264',
        profile: H264Profile.High10,
        pixelFormat: 'yuv420p10le',
      }),
    ],
  }),
  videoStream4K10Bit: makeVideoInfo({
    videoStreams: [
      makeVideoStream({
        width: 3840,
        height: 2160,
        codecName: 'h264',
        profile: H264Profile.High10,
        pixelFormat: 'yuv420p10le',
      }),
    ],
  }),
  videoStreamVertical2160p: makeVideoInfo({
    videoStreams: [
      makeVideoStream({
        width: 3840,
        height: 2160,
        codecName: 'h264',
        rotation: 90,
        profile: H264Profile.High,
      }),
    ],
  }),
  videoStreamOddHeight: makeVideoInfo({
    videoStreams: [
      makeVideoStream({
        width: 1586,
        height: 355,
        codecName: 'h264',
        profile: H264Profile.Main,
      }),
    ],
  }),
  videoStreamOddWidth: makeVideoInfo({
    videoStreams: [
      makeVideoStream({
        width: 355,
        height: 1586,
        codecName: 'h264',
        profile: H264Profile.Main,
      }),
    ],
  }),
  audioStreamAac: makeVideoInfo({
    audioStreams: [makeAudioStream({ index: 1, codecName: 'aac', profile: AacProfile.Lc })],
  }),
  audioStreamMp3: makeVideoInfo({
    audioStreams: [makeAudioStream({ index: 1, codecName: 'mp3' })],
  }),
  audioStreamOpus: makeVideoInfo({
    audioStreams: [makeAudioStream({ index: 1, codecName: 'opus' })],
  }),
  audioStreamUnknown: makeVideoInfo({
    audioStreams: [
      makeAudioStream({ index: 0, codecName: 'aac', bitrate: 100, profile: AacProfile.Lc }),
      makeAudioStream({ index: 1, codecName: 'unknown', bitrate: 200, profile: null }),
    ],
  }),
  matroskaContainer: makeVideoInfo({
    format: MATROSKA_FORMAT,
  }),
  videoStreamVp9: makeVideoInfo({
    videoStreams: [makeVideoStream({ codecName: 'vp9' })],
    format: MATROSKA_FORMAT,
  }),
  videoStreamH264: makeVideoInfo({
    videoStreams: [makeVideoStream({ codecName: 'h264' })],
  }),
  videoStreamAvi: makeVideoInfo({
    videoStreams: [makeVideoStream({ codecName: 'h264' })],
    format: makeFormat({
      formatName: 'avi',
      formatLongName: 'AVI (Audio Video Interleaved)',
    }),
  }),
  videoStreamReserved: makeVideoInfo({
    videoStreams: [
      makeVideoStream({
        colorPrimaries: ColorPrimaries.Reserved,
        colorMatrix: ColorMatrix.Reserved,
        colorTransfer: ColorTransfer.Reserved,
      }),
    ],
  }),
  videoStreamHDR10: makeVideoInfo({
    videoStreams: [
      makeVideoStream({
        width: 3840,
        height: 2160,
        codecName: 'hevc',
        profile: 2,
        level: 153,
        frameCount: 1208,
        frameRate: 59.94,
        bitrate: 64_000_000,
        pixelFormat: 'yuv420p10le',
        colorPrimaries: ColorPrimaries.Bt2020,
        colorMatrix: ColorMatrix.Bt2020Nc,
        colorTransfer: ColorTransfer.Smpte2084,
      }),
    ],
  }),
  videoStreamDolbyVision: makeVideoInfo({
    videoStreams: [
      makeVideoStream({
        width: 3840,
        height: 2160,
        codecName: 'hevc',
        profile: 2,
        level: 153,
        frameCount: 1299,
        frameRate: 59.94,
        bitrate: 53_500_000,
        pixelFormat: 'yuv420p10le',
        colorPrimaries: ColorPrimaries.Bt2020,
        colorMatrix: ColorMatrix.Bt2020Nc,
        colorTransfer: ColorTransfer.AribStdB67,
        dvProfile: DvProfile.Dvhe08,
        dvLevel: 10,
        dvBlSignalCompatibilityId: DvSignalCompatibility.Hlg,
      }),
    ],
  }),
};

interface SelectedStreams {
  videoStream: VideoStreamInfo & { timeBase: number };
  audioStream: AudioStreamInfo | null;
  format: VideoFormat;
}

function pickPrimaryStreams(info: VideoInfo): SelectedStreams {
  return {
    videoStream: (info.videoStreams[0] ?? null) as VideoStreamInfo & { timeBase: number },
    audioStream: info.audioStreams[0] ?? null,
    format: info.format,
  };
}

export const probeStub = Object.fromEntries(
  Object.entries(videoInfoStub).map(([name, info]) => [name, pickPrimaryStreams(info)]),
) as Record<keyof typeof videoInfoStub, SelectedStreams>;

export const eiffelTower = {
  originalPath: 'eiffel-tower.mp4',
  videoStream: {
    index: 0,
    width: 1080,
    height: 1920,
    rotation: 0,
    codecName: 'h264',
    profile: H264Profile.High,
    level: 40,
    frameCount: 557,
    frameRate: 24.90800484545907,
    timeBase: 90_000,
    bitrate: 5_128_622,
    pixelFormat: 'yuv420p',
    colorPrimaries: ColorPrimaries.Smpte170M,
    colorTransfer: ColorTransfer.Smpte170M,
    colorMatrix: ColorMatrix.Smpte170M,
    dvProfile: null,
    dvLevel: null,
    dvBlSignalCompatibilityId: null,
  },
  audioStream: {
    index: 1,
    codecName: 'aac',
    bitrate: 125_629,
    profile: AacProfile.Lc,
    channels: 2,
    channelLayout: 'stereo',
    sampleRate: 44_100,
  },
  packets: {
    totalDuration: 2_012_606,
    packetCount: 557,
    outputFrames: 557,
    keyframePts: [0, 462_502, 925_004, 1_210_454, 1_387_506, 1_542_878, 1_850_008],
    keyframeAccDuration: [3613, 466_115, 928_617, 1_214_067, 1_391_119, 1_546_491, 1_853_621],
    keyframeOwnDuration: [3613, 3613, 3613, 3613, 3613, 3614, 3613],
  },
  format: makeFormat({
    duration: 22_616,
    bitrate: 5_128_622,
  }),
};

export const waterfall = {
  originalPath: 'waterfall.mp4',
  videoStream: {
    index: 2,
    width: 3840,
    height: 2160,
    rotation: -90,
    codecName: 'hevc',
    profile: HevcProfile.Main,
    level: 156,
    frameCount: 309,
    frameRate: 29.82990198286792,
    timeBase: 90_000,
    bitrate: 43_363_499,
    pixelFormat: 'yuvj420p',
    colorPrimaries: ColorPrimaries.Bt709,
    colorTransfer: ColorTransfer.Bt709,
    colorMatrix: ColorMatrix.Bt709,
    dvProfile: null,
    dvLevel: null,
    dvBlSignalCompatibilityId: null,
  },
  audioStream: {
    index: 1,
    codecName: 'aac',
    bitrate: 191_878,
    profile: null,
    channels: 2,
    channelLayout: 'stereo',
    sampleRate: 48_000,
  },
  packets: {
    totalDuration: 932_286,
    packetCount: 309,
    outputFrames: 309,
    keyframePts: [0, 89_987, 179_974, 269_961, 359_948, 449_936, 539_923, 629_910, 725_166, 815_273, 905_295],
    keyframeAccDuration: [
      2999, 92_987, 182_974, 272_961, 362_948, 452_934, 542_922, 632_909, 728_175, 818_274, 908_296,
    ],
    keyframeOwnDuration: [2999, 3000, 3000, 3000, 3000, 2998, 2999, 2999, 3009, 3001, 3001],
  },
  format: makeFormat({
    duration: 10_359,
    bitrate: 43_363_499,
  }),
};

export const train = {
  originalPath: 'train.mov',
  videoStream: {
    index: 0,
    width: 1920,
    height: 1080,
    rotation: -90,
    codecName: 'hevc',
    profile: HevcProfile.Main10,
    level: 123,
    frameCount: 1229,
    frameRate: 56.53607298934294,
    timeBase: 600,
    bitrate: 12_595_191,
    pixelFormat: 'yuv420p10le',
    colorPrimaries: ColorPrimaries.Bt2020,
    colorTransfer: ColorTransfer.AribStdB67,
    colorMatrix: ColorMatrix.Bt2020Nc,
    dvProfile: DvProfile.Dvhe08,
    dvLevel: 5,
    dvBlSignalCompatibilityId: DvSignalCompatibility.Hlg,
  },
  audioStream: {
    index: 1,
    codecName: 'aac',
    bitrate: 175_477,
    profile: AacProfile.Lc,
    channels: 2,
    channelLayout: 'stereo',
    sampleRate: 44_100,
  },
  packets: {
    totalDuration: 13_043,
    packetCount: 1229,
    outputFrames: 1229,
    keyframePts: [
      0, 601, 1201, 1802, 2402, 3003, 3604, 4204, 4805, 5405, 6006, 6607, 7207, 7808, 8408, 9009, 9609, 10_210, 10_811,
      11_411, 12_062, 12_703,
    ],
    keyframeAccDuration: [
      10, 581, 1181, 1782, 2382, 2983, 3584, 4184, 4785, 5385, 5986, 6587, 7187, 7788, 8388, 8989, 9589, 10_190, 10_791,
      11_391, 12_022, 12_662,
    ],
    keyframeOwnDuration: [10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 11, 10, 10, 10, 10, 10, 10, 10, 10, 20, 20],
  },
  format: makeFormat({
    duration: 21_738,
    bitrate: 12_595_191,
  }),
};
