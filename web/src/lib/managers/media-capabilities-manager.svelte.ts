export type Level = {
  videoCodec?: string;
  width: number;
  height: number;
  bitrate: number;
  frameRate: number;
};

export const DEFAULT_DECODING_INFO: MediaCapabilitiesDecodingInfo = {
  powerEfficient: true,
  smooth: true,
  supported: true,
  keySystemAccess: null,
};

const WARMUP_LEVELS: readonly Level[] = [
  { videoCodec: 'av01.0.04M.08', width: 854, height: 480, bitrate: 1_000_000, frameRate: 60 },
  { videoCodec: 'hvc1.1.6.L90.B0', width: 854, height: 480, bitrate: 1_200_000, frameRate: 60 },
  { videoCodec: 'avc1.64001e', width: 854, height: 480, bitrate: 2_500_000, frameRate: 60 },
  { videoCodec: 'av01.0.08M.08', width: 1280, height: 720, bitrate: 2_000_000, frameRate: 60 },
  { videoCodec: 'hvc1.1.6.L93.B0', width: 1280, height: 720, bitrate: 2_500_000, frameRate: 60 },
  { videoCodec: 'avc1.64001f', width: 1280, height: 720, bitrate: 5_000_000, frameRate: 60 },
  { videoCodec: 'av01.0.09M.08', width: 1920, height: 1080, bitrate: 4_000_000, frameRate: 60 },
  { videoCodec: 'hvc1.1.6.L120.B0', width: 1920, height: 1080, bitrate: 4_500_000, frameRate: 60 },
  { videoCodec: 'avc1.640028', width: 1920, height: 1080, bitrate: 8_000_000, frameRate: 60 },
  { videoCodec: 'av01.0.12M.08', width: 2560, height: 1440, bitrate: 7_000_000, frameRate: 60 },
  { videoCodec: 'hvc1.2.4.L150.B0', width: 2560, height: 1440, bitrate: 8_000_000, frameRate: 60 },
  { videoCodec: 'avc1.640032', width: 2560, height: 1440, bitrate: 16_000_000, frameRate: 60 },
];

const selectLowestBitratePerHeight = (
  levels: Level[],
  infos: MediaCapabilitiesDecodingInfo[],
  predicate: (info: MediaCapabilitiesDecodingInfo) => boolean,
): Set<number> => {
  const bestByHeight = new Map<number, number>();

  for (let index = 0; index < levels.length; index += 1) {
    if (!predicate(infos[index])) {
      continue;
    }

    const { height, bitrate } = levels[index];
    const currentIndex = bestByHeight.get(height);
    if (currentIndex === undefined || bitrate < levels[currentIndex].bitrate) {
      bestByHeight.set(height, index);
    }
  }

  return new Set(bestByHeight.values());
};

class MediaCapabilitiesManager {
  #cache = new Map<string, Promise<MediaCapabilitiesDecodingInfo>>();

  init(): void {
    // Query every codec tier (including H.264) directly so platforms without hardware/codec support report accurately (FL-203).
    for (const level of WARMUP_LEVELS) {
      this.#cache.set(this.#buildCacheKey(level), this.#probeDecodingInfo(level));
    }
  }

  async efficientLevels(levels: Level[]): Promise<Set<number>> {
    const decodingInfos = await Promise.all(levels.map((level) => this.decodingInfo(level)));

    const powerEfficient = selectLowestBitratePerHeight(levels, decodingInfos, (info) => info.powerEfficient);
    if (powerEfficient.size > 0) {
      return powerEfficient;
    }

    // Fall back to software-decodable renditions when hardware acceleration is unavailable (FL-203).
    const supported = selectLowestBitratePerHeight(levels, decodingInfos, (info) => info.supported);
    if (supported.size > 0) {
      return supported;
    }

    // Keep all levels if none report supported so playback can surface a concrete decoder error (FL-203).
    return new Set(levels.map((_, index) => index));
  }

  decodingInfo(level: Level): Promise<MediaCapabilitiesDecodingInfo> {
    const key = this.#buildCacheKey(level);
    const cached = this.#cache.get(key);
    if (cached) {
      return cached;
    }

    const probe = this.#probeDecodingInfo(level);
    this.#cache.set(key, probe);
    return probe;
  }

  async #probeDecodingInfo(level: Level): Promise<MediaCapabilitiesDecodingInfo> {
    try {
      return await navigator.mediaCapabilities.decodingInfo({
        type: 'media-source',
        video: {
          contentType: `video/mp4; codecs="${level.videoCodec}"`,
          width: level.width,
          height: level.height,
          bitrate: level.bitrate,
          framerate: level.frameRate,
        },
      });
    } catch {
      return DEFAULT_DECODING_INFO;
    }
  }

  #buildCacheKey({ videoCodec, width, height, frameRate }: Level): string {
    const shortSide = Math.min(width, height);
    const fpsBucket = Math.trunc(frameRate / 61) * 60;
    return `${videoCodec}|${shortSide}|${fpsBucket}`;
  }
}

export const mediaCapabilitiesManager = new MediaCapabilitiesManager();
// eslint-disable-next-line unicorn/no-top-level-side-effects
mediaCapabilitiesManager.init();
