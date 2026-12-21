import { faker } from '@faker-js/faker';
import type { AssetOcrResponseDto } from '@frameleaf/sdk';
import { type BrowserContext } from '@playwright/test';

export type MockOcrBox = {
  text: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  x3: number;
  y3: number;
  x4: number;
  y4: number;
};

const DEFAULT_BOX_CONFIDENCE = 0.95;
const DEFAULT_TEXT_CONFIDENCE = 0.9;

export const createMockOcrData = (assetId: string, boxes: MockOcrBox[]): AssetOcrResponseDto[] =>
  boxes.map((region) => ({
    id: faker.string.uuid(),
    assetId,
    x1: region.x1,
    y1: region.y1,
    x2: region.x2,
    y2: region.y2,
    x3: region.x3,
    y3: region.y3,
    x4: region.x4,
    y4: region.y4,
    boxScore: DEFAULT_BOX_CONFIDENCE,
    textScore: DEFAULT_TEXT_CONFIDENCE,
    text: region.text,
  }));

export const setupOcrMockApiRoutes = async (
  context: BrowserContext,
  ocrDataByAssetId: Map<string, AssetOcrResponseDto[]>,
) => {
  await context.route('**/assets/*/ocr', (route, req) => {
    if (req.method() !== 'GET') {
      return route.fallback();
    }
    const parts = new URL(req.url()).pathname.split('/');
    const assetId = parts[parts.indexOf('assets') + 1];
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      json: ocrDataByAssetId.get(assetId) ?? [],
    });
  });
};
