import type { AssetMediaResponseDto, LoginResponseDto } from '@frameleaf/sdk';
import { expect, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Socket } from 'socket.io-client';
import { testAssetDir, utils } from 'src/utils.js';
import { test, withAssetReadySetup } from 'src/web-test.js';

const sha256Hex = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

const wheelZoomCenter = async (page: Page) => {
  const viewport = page.viewportSize()!;
  await page.mouse.move(viewport.width / 2, viewport.height / 2);
  await page.mouse.wheel(0, -1);
};

const visiblePreview = (page: Page) => page.getByTestId('preview').filter({ visible: true });
const visibleOriginal = (page: Page) => page.getByTestId('original').filter({ visible: true });

test.describe('Photo viewer rendition loading', () => {
  let owner: LoginResponseDto;
  let jpegAsset: AssetMediaResponseDto;
  let nefAsset: AssetMediaResponseDto;
  let socket: Socket;
  let jpegChecksum: string;

  test.beforeAll(
    withAssetReadySetup(async (signal) => {
      utils.initSdk();
      await utils.resetDatabase();
      owner = await utils.adminSetup();

      const jpegBytes = await readFile(join(testAssetDir, 'formats/jpeg/el_torcal_rocks.jpeg'));
      jpegChecksum = sha256Hex(jpegBytes);
      jpegAsset = await utils.createAsset(owner.accessToken, {
        assetData: { filename: 'el_torcal_rocks.jpeg', bytes: jpegBytes },
      });

      const nefBytes = await readFile(join(testAssetDir, 'formats/raw/Nikon/D80/glarus.nef'));
      nefAsset = await utils.createAsset(owner.accessToken, {
        assetData: { filename: 'glarus.nef', bytes: nefBytes },
      });

      const readyJpeg = await utils.waitForAssetReady(owner.accessToken, jpegAsset.id, { signal });
      expect(readyJpeg.imageEncoding?.dynamicRange).toBe('sdr');
      expect(readyJpeg.isEdited).toBe(false);

      await utils.waitForAssetReady(owner.accessToken, nefAsset.id, { signal });
      socket = await utils.connectWebsocket(owner.accessToken);
    }),
  );

  test.afterAll(() => {
    utils.disconnectWebsocket(socket);
  });

  test.beforeEach(async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    await page.waitForLoadState('networkidle');
  });

  test('streams native original bytes when zooming a browser-compatible JPEG', async ({ context, page }) => {
    await page.goto(`/photos/${jpegAsset.id}`);
    await expect(visiblePreview(page)).toHaveAttribute('src', /.+/);

    const originalFetch = context.waitForEvent('response', {
      predicate: (res) => new URL(res.url()).pathname.endsWith(`/assets/${jpegAsset.id}/original`),
    });

    await wheelZoomCenter(page);

    const res = await originalFetch;
    expect(res.status()).toBe(200);
    expect(res.request().redirectedFrom()?.url()).toMatch(/thumbnail\?.*size=fullsize/);
    expect(sha256Hex(await res.body())).toBe(jpegChecksum);

    const fullImg = visibleOriginal(page);
    await expect(fullImg).toHaveAttribute('src', /thumbnail\?.*size=fullsize/);
    await expect(fullImg).toBeVisible();
    await expect(fullImg).toHaveJSProperty('complete', true);
    expect(await fullImg.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  });

  test('serves fullsize rendition when zooming a RAW camera file', async ({ page }) => {
    await page.goto(`/photos/${nefAsset.id}`);
    await expect(visiblePreview(page)).toHaveAttribute('src', /.+/);

    const fullsizeFetch = page.waitForResponse((res) => res.url().includes('fullsize'));
    await wheelZoomCenter(page);
    await fullsizeFetch;

    await expect(visibleOriginal(page)).toHaveAttribute('src', /fullsize/);
  });

  test('hits the IMG element directly at the preview center for context-menu actions', async ({ page }) => {
    await page.goto(`/photos/${jpegAsset.id}`);
    const preview = visiblePreview(page);
    await expect(preview).toHaveAttribute('src', /.+/);

    const rect = (await preview.boundingBox())!;
    const hitTag = await page.evaluate(({ cx, cy }) => document.elementFromPoint(cx, cy)?.tagName, {
      cx: rect.x + rect.width / 2,
      cy: rect.y + rect.height / 2,
    });
    expect(hitTag).toBe('IMG');
  });
});
