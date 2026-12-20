import { getAssetOcr } from '@frameleaf/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assetCacheManager as ocrCache } from '$lib/managers/AssetCacheManager.svelte';
import { ocrManager as store, type OcrBoundingBox } from '$lib/stores/ocr.svelte';
import { deferredPromise } from '@test-data/deferred';

vi.mock('@frameleaf/sdk', () => ({ getAssetInfo: vi.fn(), getAssetOcr: vi.fn(), getFaces: vi.fn() }));

const sampleBox = (patch?: Partial<OcrBoundingBox>): OcrBoundingBox => ({
  id: '1',
  assetId: 'asset-123',
  x1: 0,
  y1: 0,
  x2: 100,
  y2: 0,
  x3: 100,
  y3: 50,
  x4: 0,
  y4: 50,
  boxScore: 0.95,
  textScore: 0.98,
  text: 'Hello World',
  ...patch,
});

const loadForAsset = async (assetId: string, boxes: OcrBoundingBox[]) => {
  vi.mocked(getAssetOcr).mockResolvedValue(boxes);
  await store.getAssetOcr(assetId);
  return boxes;
};

const resetOcrState = () => {
  vi.clearAllMocks();
  ocrCache.clearOcrCache();
  store.clear();
};

describe('ocrManager core behavior', () => {
  beforeEach(resetOcrState);

  it('starts empty with overlay disabled and hasOcrData false', () => {
    expect(store.data).toEqual([]);
    expect(store.showOverlay).toBe(false);
    expect(store.hasOcrData).toBe(false);
  });

  it('loads bounding boxes from the API and marks hasOcrData true', async () => {
    const boxes = await loadForAsset('asset-123', [sampleBox()]);
    expect(getAssetOcr).toHaveBeenCalledWith({ id: 'asset-123' });
    expect(store.data).toEqual(boxes);
    expect(store.hasOcrData).toBe(true);
  });

  it('keeps hasOcrData false when the API returns no boxes', async () => {
    await loadForAsset('asset-456', []);
    expect(store.data).toEqual([]);
    expect(store.hasOcrData).toBe(false);
  });

  it('reloads cleanly after an explicit clear', async () => {
    store.clear();
    expect(store.data).toEqual([]);
    const boxes = await loadForAsset('asset-789', [sampleBox()]);
    expect(store.data).toEqual(boxes);
    expect(store.hasOcrData).toBe(true);
  });

  it('deduplicates concurrent loads to the in-flight request', async () => {
    const firstBoxes = [sampleBox({ id: '1', text: 'First' })];
    const secondBoxes = [sampleBox({ id: '2', text: 'Second' })];
    const pending = deferredPromise<OcrBoundingBox[]>();
    vi.mocked(getAssetOcr).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(secondBoxes);
    const req1 = store.getAssetOcr('asset-1');
    const req2 = store.getAssetOcr('asset-2');
    pending.resolve(firstBoxes);
    await Promise.all([req1, req2]);
    // Concurrent reads share the first request until the store is cleared.
    expect(store.data).toEqual(firstBoxes);
  });

  it('handles failed OCR reads without rejecting callers', async () => {
    vi.mocked(getAssetOcr).mockRejectedValue(new Error('Network error'));
    // OCR read errors are handled by the store.
    await expect(store.getAssetOcr('asset-error')).resolves.toBeUndefined();
  });

  it('clears boxes, hides overlay, and permits subsequent loads', async () => {
    const first = await loadForAsset('asset-123', [sampleBox({ text: 'Test' })]);
    store.showOverlay = true;
    expect(store.hasOcrData).toBe(true);
    store.clear();
    expect(store.data).toEqual([]);
    expect(store.hasOcrData).toBe(false);
    expect(store.showOverlay).toBe(false);
    await loadForAsset('asset-123', first);
    expect(store.data).toEqual(first);
  });

  it('toggles showOverlay repeatedly between false and true', () => {
    expect(store.showOverlay).toBe(false);
    for (const expected of [true, false, true]) {
      store.toggleOcrBoundingBox();
      expect(store.showOverlay).toBe(expected);
    }
  });

  it('preserves data reference identity until new data is loaded', async () => {
    const before = store.data;
    expect(store.data).toBe(before);
    await loadForAsset('asset-123', [sampleBox({ text: 'Test' })]);
    expect(store.data).not.toBe(before);
  });
});

describe('document text (FL-63)', () => {
  beforeEach(resetOcrState);
  afterEach(() => {
    store.setDocumentText(null);
  });

  it('draws the owner’s corrections and leaves dismissed lines out', async () => {
    vi.mocked(getAssetOcr).mockResolvedValue([
      sampleBox({ id: 'corrected', text: 'T0TAL' }),
      sampleBox({ id: 'dismissed', text: 'noise' }),
      sampleBox({ id: 'untouched', text: 'Lake Agnes' }),
    ]);
    await store.getAssetOcr('asset-123');

    store.setDocumentText({
      assetId: 'asset-123',
      overrides: new Map<string, string | null>([
        ['corrected', 'TOTAL'],
        ['dismissed', null],
      ]),
    });

    expect(store.data.map((box) => [box.id, box.text])).toEqual([
      ['corrected', 'TOTAL'],
      ['untouched', 'Lake Agnes'],
    ]);
    expect(store.hasOcrData).toBe(true);
  });

  it('never applies one photo’s decisions to another photo', async () => {
    vi.mocked(getAssetOcr).mockResolvedValue([sampleBox({ id: 'line', text: 'Visible' })]);
    await store.getAssetOcr('asset-123');

    store.setDocumentText({ assetId: 'other-asset', overrides: new Map([['line', null]]) });

    expect(store.data.map((box) => box.text)).toEqual(['Visible']);
  });

  it('points at one region of one photo and forgets it when cleared', () => {
    store.setHighlight('asset-123', { x1: 0.1, y1: 0.1, x2: 0.4, y2: 0.1, x3: 0.4, y3: 0.2, x4: 0.1, y4: 0.2 });

    expect(store.highlight).toMatchObject({ assetId: 'asset-123', x1: 0.1, y3: 0.2 });

    store.clear();

    expect(store.highlight).toBeNull();
  });
});
