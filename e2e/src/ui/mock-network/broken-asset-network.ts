import { faker } from '@faker-js/faker';
import {
  AssetTypeEnum,
  AssetVisibility,
  ProcessingFailureStep,
  type AssetResponseDto,
  type ProcessingFailureResponseDto,
  type StackResponseDto,
} from '@frameleaf/sdk';
import { type BrowserContext, type Route } from '@playwright/test';
import { randomPreview, randomThumbnail } from 'src/ui/generators/timeline.js';

export type MockStack = {
  id: string;
  primaryAssetId: string;
  assets: AssetResponseDto[];
  brokenAssetIds: Set<string>;
  assetMap: Map<string, AssetResponseDto>;
};

const THUMBNAIL_URL_PATTERN = /\/api\/assets\/(?<assetId>[^/]+)\/thumbnail\?size=(?<size>preview|thumbnail)/;
const DEFAULT_WIDTH = 3000;
const DEFAULT_HEIGHT = 4000;

const respondJson = (route: Route, json: unknown) =>
  route.fulfill({ status: 200, contentType: 'application/json', json });

export const createMockStackAsset = (ownerId: string): AssetResponseDto => {
  const id = faker.string.uuid();
  const timestamp = new Date().toISOString();

  return {
    id,
    ownerId,
    owner: {
      id: ownerId,
      email: 'admin@example.com',
      name: 'Admin',
      profileImagePath: '',
      profileChangedAt: timestamp,
      avatarColor: 'blue' as never,
    },
    libraryId: `library-${ownerId}`,
    type: AssetTypeEnum.Image,
    originalPath: `/original/${id}.jpg`,
    originalFileName: `${id}.jpg`,
    originalMimeType: 'image/jpeg',
    thumbhash: null,
    fileCreatedAt: timestamp,
    fileModifiedAt: timestamp,
    localDateTime: timestamp,
    updatedAt: timestamp,
    createdAt: timestamp,
    isFavorite: false,
    isArchived: false,
    isTrashed: false,
    visibility: AssetVisibility.Timeline,
    duration: null,
    exifInfo: {
      make: null,
      model: null,
      exifImageWidth: DEFAULT_WIDTH,
      exifImageHeight: DEFAULT_HEIGHT,
      fileSizeInByte: null,
      orientation: null,
      dateTimeOriginal: timestamp,
      modifyDate: null,
      timeZone: null,
      lensModel: null,
      fNumber: null,
      focalLength: null,
      iso: null,
      exposureTime: null,
      latitude: null,
      longitude: null,
      city: null,
      country: null,
      state: null,
      description: null,
    },
    livePhotoVideoId: null,
    tags: [],
    people: [],
    stack: undefined,
    isOffline: false,
    hasMetadata: true,
    duplicateId: null,
    resized: true,
    checksum: faker.string.alphanumeric({ length: 28 }),
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT,
    isEdited: false,
  };
};

export const createMockStack = (
  primaryAssetDto: AssetResponseDto,
  additionalAssets: AssetResponseDto[],
  brokenAssetIds?: Set<string>,
): MockStack => {
  const id = faker.string.uuid();
  const assets = [primaryAssetDto, ...additionalAssets];
  const assetMap = new Map(assets.map((entry) => [entry.id, entry]));

  primaryAssetDto.stack = {
    id,
    assetCount: assets.length,
    primaryAssetId: primaryAssetDto.id,
  };

  return {
    id,
    primaryAssetId: primaryAssetDto.id,
    assets,
    brokenAssetIds: brokenAssetIds ?? new Set(additionalAssets.map((entry) => entry.id)),
    assetMap,
  };
};

const buildFailureRecords = (mockStack: MockStack): ProcessingFailureResponseDto[] =>
  [...mockStack.brokenAssetIds].map((assetId) => ({
    assetId,
    attempts: 3,
    cause: 'decode_failed',
    fileName: `${assetId}.jpg`,
    lastFailedAt: '2026-11-10T10:00:00.000Z',
    ownerId: mockStack.assetMap.get(assetId)?.ownerId ?? '',
    ownerName: 'Admin',
    quarantinedAt: null,
    step: ProcessingFailureStep.AssetGenerateThumbnails,
  }));

export const setupBrokenAssetMockApiRoutes = async (context: BrowserContext, mockStack: MockStack) => {
  await context.route('**/api/assets/*/image-enrichment', (route, req) => {
    if (req.method() !== 'GET') {
      return route.fallback();
    }
    const assetId = new URL(req.url()).pathname.split('/').at(-2)!;
    return respondJson(route, {
      assetId,
      description: { status: 'missing', appliedDescription: false, appliedTags: false },
      nsfwDetection: { status: 'missing', appliedTags: false, effectiveIsNsfw: false },
    });
  });

  await context.route('**/api/pets**', (route, req) =>
    req.method() === 'GET' ? respondJson(route, []) : route.fallback(),
  );

  await context.route('**/api/stacks/*', (route, req) => {
    if (req.method() !== 'GET') {
      return route.fallback();
    }
    const dto: StackResponseDto = {
      id: mockStack.id,
      primaryAssetId: mockStack.primaryAssetId,
      assets: mockStack.assets,
    };
    return respondJson(route, dto);
  });

  await context.route('**/api/assets/*', (route, req) => {
    if (req.method() !== 'GET') {
      return route.fallback();
    }
    const assetId = new URL(req.url()).pathname.split('/').at(-1);
    const found = assetId ? mockStack.assetMap.get(assetId) : undefined;
    return found ? respondJson(route, found) : route.fallback();
  });

  await context.route('**/api/assets/*/thumbnail?size=*', async (route, req) => {
    if (!route.request().serviceWorker()) {
      return route.continue();
    }
    const match = req.url().match(THUMBNAIL_URL_PATTERN);
    const assetId = match?.groups?.assetId;
    const size = match?.groups?.size;
    if (!assetId || !mockStack.assetMap.has(assetId)) {
      return route.fallback();
    }
    if (mockStack.brokenAssetIds.has(assetId)) {
      return route.fulfill({ status: 404 });
    }

    const asset = mockStack.assetMap.get(assetId)!;
    const ratio =
      (asset.exifInfo?.exifImageWidth ?? DEFAULT_WIDTH) / (asset.exifInfo?.exifImageHeight ?? DEFAULT_HEIGHT);
    const body = size === 'preview' ? await randomPreview(assetId, ratio) : await randomThumbnail(assetId, ratio);
    return route.fulfill({ status: 200, headers: { 'content-type': 'image/jpeg' }, body });
  });

  await context.route('**/api/assets/processing-failures*', (route) =>
    respondJson(route, buildFailureRecords(mockStack)),
  );
};
