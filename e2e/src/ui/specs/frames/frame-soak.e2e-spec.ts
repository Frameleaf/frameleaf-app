import { faker } from '@faker-js/faker';
import { expect, test, type CDPSession, type Page } from '@playwright/test';
import { setupBaseMockApiRoutes } from 'src/ui/mock-network/base-network.js';

/**
 * FL-2047: a frame left running does not grow (FL-848 asks for 72 hours with less than 150 MB of growth).
 * The page's clock is driven, so hours take minutes; nights and the daily reload happen as they would.
 * Every run covers two hours. For all 72: `FRAME_SOAK_HOURS=72 pnpm run test:web:ui frame-soak`.
 */
const HOURS = Number(process.env.FRAME_SOAK_HOURS ?? 2);
const MAX_GROWTH_BYTES = 150 * 1024 * 1024;
/** Two slides on screen while they cross-fade and three preloaded, two photos each at most; one more slide in passing. */
const MAX_HELD_PHOTOS = 12;
const PHOTOS = 2000;
const PAGE_SIZE = 50;
const PHOTO_BYTES = 500_000;
const MINUTE = 60_000;

const photoId = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

type SoakWindow = typeof globalThis & { heldPhotos: Map<string, number> };

const setupFrameRoutes = async (page: Page) => {
  const context = page.context();
  await setupBaseMockApiRoutes(context, faker.string.uuid());
  await context.route('**/api/server/ping', (route) => route.fulfill({ json: { res: 'pong' } }));
  await context.route('**/api/frames/feed*', (route, request) => {
    const start = Number(new URL(request.url()).searchParams.get('cursor') ?? 0);
    const items = Array.from({ length: PAGE_SIZE }, (_, offset) => {
      const index = start + offset;
      // two upright photos in every ten, so some slides are pairs
      const isPortrait = index % 10 < 2;
      return {
        assetId: photoId(index),
        width: isPortrait ? 1080 : 1920,
        height: isPortrait ? 1920 : 1080,
        takenAt: '2023-07-01T10:00:00.000Z',
        caption: `Photo ${index}`,
        isPortrait,
        isFavorite: index % 7 === 0,
      };
    });
    return route.fulfill({ json: { items, nextCursor: String((start + PAGE_SIZE) % PHOTOS) } });
  });
  // a picture with the weight of a real preview
  const body =
    '<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080"><rect width="100%" height="100%" fill="teal"/>' +
    `<!--${'x'.repeat(PHOTO_BYTES)}--></svg>`;
  await context.route('**/api/assets/*/thumbnail*', (route) => route.fulfill({ contentType: 'image/svg+xml', body }));
};

/** The script heap after a collection, plus the pictures held by object URLs (which the heap does not count). */
const measure = async (page: Page, cdp: CDPSession) => {
  await cdp.send('HeapProfiler.collectGarbage');
  const { usedSize } = await cdp.send('Runtime.getHeapUsage');
  const held = await page.evaluate(() => (globalThis as SoakWindow).heldPhotos.values().toArray());
  return { bytes: usedSize + held.reduce((sum, size) => sum + size, 0), held: held.length };
};

test('frame mode does not grow while it runs', async ({ page }) => {
  test.setTimeout(MINUTE + HOURS * 30_000);
  await setupFrameRoutes(page);
  await page.addInitScript(() => {
    const held = new Map<string, number>();
    Object.assign(globalThis, { heldPhotos: held });
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (blob) => {
      const url = create(blob);
      held.set(url, (blob as Blob).size);
      return url;
    };
    URL.revokeObjectURL = (url) => {
      held.delete(url);
      revoke(url);
    };
  });
  await page.clock.install({ time: new Date('2026-12-10T12:00:00') });
  await page.goto('/frame');

  const photo = page.locator('[data-frame-state="playing"] img').last();
  const asleep = page.locator('[data-frame-state="asleep"]');
  const playFor = async (minutes: number) => {
    for (let minute = 0; minute < minutes; minute++) {
      const before = (await asleep.isVisible()) ? undefined : await photo.getAttribute('src');
      await page.clock.runFor(MINUTE);
      // the next photo loads in real time; a frame that has gone to sleep shows none
      if (before) {
        await expect
          .poll(async () => (await asleep.isVisible()) || (await photo.getAttribute('src')) !== before)
          .toBe(true);
      }
    }
  };

  await expect(photo).toHaveAttribute('src', /^blob:/);
  const cdp = await page.context().newCDPSession(page);
  await playFor(10);
  const start = await measure(page, cdp);

  for (let hour = 1; hour <= HOURS; hour++) {
    await playFor(hour === 1 ? 50 : 60);
    const { bytes, held } = await measure(page, cdp);
    expect(held, `photos held after ${hour} h`).toBeLessThanOrEqual(MAX_HELD_PHOTOS);
    expect(bytes - start.bytes, `growth after ${hour} h`).toBeLessThan(MAX_GROWTH_BYTES);
  }
});
