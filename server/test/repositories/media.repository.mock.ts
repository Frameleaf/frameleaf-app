import { type Mocked, vi } from 'vitest';
import type { MediaRepository } from 'src/repositories/media.repository.js';
import type { RepositoryInterface } from 'src/types.js';

const resolvedVoid = () => vi.fn().mockImplementation(() => Promise.resolve());

export function newMediaRepositoryMock(): Mocked<RepositoryInterface<MediaRepository>> {
  return {
    // Lifecycle
    onModuleInit: vi.fn(),
    onModuleDestroy: vi.fn().mockResolvedValue(undefined),

    // HDR & still encoding
    getHdrCodecCapabilities: vi.fn().mockResolvedValue(null),
    hasLibplacebo: vi.fn().mockResolvedValue(false),
    inspectImageEncoding: vi.fn().mockResolvedValue({
      dynamicRange: 'unknown',
      gainMap: 'none',
      referenceWhite: 203,
      reconstructionAvailable: false,
    }),
    decodeHdrImage: vi.fn(),
    encodeHdrImage: vi.fn(),
    exportPhotoStill: vi.fn(),
    generateHdrRenditions: vi.fn(),

    // Image decoding, thumbnails, & analysis
    decodeImage: vi.fn().mockResolvedValue({ data: Buffer.from(''), info: {} }),
    extract: vi.fn().mockResolvedValue(null),
    renderRaw: vi.fn(),
    generateThumbnail: resolvedVoid(),
    generateImageThumbnails: vi.fn().mockResolvedValue({
      info: { width: 0, height: 0, channels: 3 },
      thumbhash: Buffer.from(''),
      isTransparent: false,
    }),
    generatePersonThumbnail: vi.fn().mockResolvedValue({}),
    renderShowPhoto: resolvedVoid(),
    generateThumbhash: vi.fn().mockResolvedValue(Buffer.from('')),
    extractAssetPalette: vi.fn().mockResolvedValue({ swatches: [], hasTransparency: false }),
    getImageMetadata: vi.fn(),
    getOrientedSize: vi.fn().mockResolvedValue({ width: 0, height: 0 }),
    measureImageQuality: vi.fn().mockResolvedValue({
      mean: 0,
      contrast: 0,
      entropy: 0,
      sharpness: 0,
      thumbnailScore: 0,
    }),
    scoreThumbnailCandidate: vi.fn().mockResolvedValue(0),
    renderFontSpecimen: vi.fn().mockResolvedValue(Buffer.from('')),
    readFontFacts: vi.fn(),
    repairJpeg: vi.fn(),
    pictureSaved: vi.fn().mockResolvedValue(100),

    // EXIF & metadata utilities
    writeExif: resolvedVoid(),
    removeLocation: vi.fn().mockResolvedValue(true),
    copyTagGroup: resolvedVoid(),
    copyDownloadMetadata: vi.fn().mockResolvedValue(true),

    // Video probing & transcoding
    probe: vi.fn(),
    probeEmbeddedSubtitles: vi.fn(),
    inspectPlaybackCopy: vi.fn(),
    probeHdrMastering: vi.fn().mockResolvedValue([]),
    readContainerLogSignals: vi
      .fn()
      .mockResolvedValue({ sampleEntryLogTag: null, sonyCaptureGamma: null, sonyCaptureGamut: null }),
    ensureColorLut: vi
      .fn()
      .mockImplementation((fileName: string) => Promise.resolve(`/tmp/frameleaf-color-luts/${fileName}`)),
    compareVideoFrames: vi.fn().mockResolvedValue([]),
    countPackets: vi.fn().mockResolvedValue({
      packets: 0,
      hidden: 0,
      uneven: false,
      unordered: false,
      keyGap: 1,
    }),
    probePackets: vi.fn().mockResolvedValue({
      totalDuration: 0,
      packetCount: 0,
      outputFrames: 0,
      keyframePts: [],
      keyframeAccDuration: [],
      keyframeOwnDuration: [],
    }),
    transcode: vi.fn(),

    // Compositing, exports, & develop pipeline
    composeImageGrid: resolvedVoid(),
    composeFilmstrip: resolvedVoid(),
    filmstripFrameGrids: vi.fn().mockResolvedValue([]),
    writeCloudUpload: resolvedVoid(),
    writeStrippedStill: resolvedVoid(),
    renderDownloadJpeg: resolvedVoid(),
    renderScanCrop: vi.fn().mockResolvedValue({ width: 0, height: 0 }),
    renderDevelopGeometry: vi.fn().mockImplementation((data: Buffer, info: unknown) => Promise.resolve({ data, info })),
    encodeDevelopOutput: vi.fn().mockResolvedValue(Buffer.from('')),
    normalizeDevelopArtifact: vi.fn(),
    decodeDevelopArtifact: vi.fn(),
  };
}
