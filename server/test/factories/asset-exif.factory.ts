import type { Selectable } from 'kysely';
import type { AssetExifTable } from 'src/schema/tables/asset-exif.table.js';
import type { AssetExifLike } from 'test/factories/types.js';
import { factory } from 'test/small.factory.js';

const DEFAULT_LOCATION = {
  city: 'Austin',
  state: 'Texas',
  country: 'United States of America',
  latitude: 30.267334570570195,
  longitude: -97.78983353428207,
  altitude: null,
  gpsAccuracyM: null,
  gpsSpeed: null,
  imageDirection: null,
} as const;

const DEFAULT_CAMERA = {
  make: 'Google',
  model: 'Pixel 7',
  fNumber: 1.7,
  focalLength: 4.38,
  focalLengthIn35mm: null,
  iso: 947,
  exposureTime: null,
  exposureCompensation: null,
  exposureProgram: null,
  meteringMode: null,
  flash: null,
  whiteBalance: null,
  sceneCaptureType: null,
  focusDistance: null,
  shutterCount: null,
  lensMake: null,
  lensModel: null,
  lensSerialNumber: null,
  serialNumber: null,
} as const;

const DEFAULT_MEDIA_PROPERTIES = {
  exifImageHeight: 420,
  exifImageWidth: 42,
  fileSizeInByte: 69,
  orientation: '1',
  bitsPerSample: null,
  imageEncoding: null,
  colorspace: null,
  profileDescription: null,
  projectionType: null,
  fps: null,
  livePhotoCID: null,
  mediaKinds: null,
  autoStackId: null,
} as const;

function createAssetExifRow(overrides: AssetExifLike): Selectable<AssetExifTable> {
  return {
    assetId: factory.uuid(),
    updateId: factory.uuid(),
    updatedAt: factory.date(),
    dateTimeOriginal: factory.date(),
    estimatedDateTimeOriginal: null,
    modifyDate: factory.date(),
    timeZone: 'UTC-6',
    offsetTimeOriginal: null,
    offsetTime: null,
    description: '',
    rating: 4,
    tags: ['parent/child'],
    lockedProperties: [],
    software: null,
    artist: null,
    copyright: null,
    ...DEFAULT_LOCATION,
    ...DEFAULT_CAMERA,
    ...DEFAULT_MEDIA_PROPERTIES,
    ...overrides,
    title: overrides.title ?? null,
  };
}

export class AssetExifFactory {
  readonly #row: Selectable<AssetExifTable>;

  private constructor(row: Selectable<AssetExifTable>) {
    this.#row = row;
  }

  static from(overrides: AssetExifLike = {}): AssetExifFactory {
    return new AssetExifFactory(createAssetExifRow(overrides));
  }

  static create(overrides: AssetExifLike = {}) {
    return AssetExifFactory.from(overrides).build();
  }

  build(): Selectable<AssetExifTable> {
    return { ...this.#row };
  }
}
