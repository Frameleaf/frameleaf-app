import { AssetFileType, AssetType } from 'src/enum.js';
import { AssetFileFactory } from 'test/factories/asset-file.factory.js';
import { userStub } from 'test/fixtures/user.stub.js';

interface PersonThumbnailFixture {
  ownerId: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  oldHeight: number;
  oldWidth: number;
  type: AssetType;
  originalPath: string;
  exifOrientation: string;
  previewPath: string;
}

function createPersonThumbnailFixture(
  overrides: Partial<PersonThumbnailFixture> = {},
): Readonly<PersonThumbnailFixture> {
  return Object.freeze<PersonThumbnailFixture>({
    ownerId: userStub.admin.id,
    x1: 100,
    y1: 100,
    x2: 200,
    y2: 200,
    oldHeight: 500,
    oldWidth: 400,
    type: AssetType.Image,
    originalPath: '/original/path.jpg',
    exifOrientation: '1',
    previewPath: AssetFileFactory.create({ type: AssetFileType.Preview }).path,
    ...overrides,
  });
}

export const personThumbnailStub = {
  newThumbnailStart: createPersonThumbnailFixture({
    x1: 5,
    y1: 5,
    x2: 505,
    y2: 505,
    oldHeight: 2880,
    oldWidth: 2160,
  }),
  newThumbnailMiddle: createPersonThumbnailFixture(),
  newThumbnailEnd: createPersonThumbnailFixture({
    x1: 300,
    y1: 300,
    x2: 495,
    y2: 495,
    oldWidth: 500,
  }),
  rawEmbeddedThumbnail: createPersonThumbnailFixture({
    originalPath: '/original/path.dng',
  }),
  negativeCoordinate: createPersonThumbnailFixture({
    x1: -176,
    y1: -230,
    x2: 193,
    y2: 251,
    oldHeight: 1440,
    oldWidth: 2162,
  }),
  overflowingCoordinate: createPersonThumbnailFixture({
    x1: 2097,
    y1: 0,
    x2: 2171,
    y2: 152,
    oldHeight: 1440,
    oldWidth: 2162,
  }),
  videoThumbnail: createPersonThumbnailFixture({
    type: AssetType.Video,
    originalPath: '/original/path.mp4',
  }),
};
