import { expect, Page, test } from '@playwright/test';
import { randomPreview } from 'src/ui/generators/timeline';
import { assetViewerUtils } from '../timeline/utils';
import { setupAssetViewerFixture } from './utils';

/**
 * FL-1832: on an iPad a tap on the photo during a slideshow hides the header, slideshow bar and arrows, and
 * a second tap or a swipe down brings them back. The `ui` project runs this in Chromium with touch on;
 * `PLAYWRIGHT_IPAD_WEBKIT=1 … --project=ui-ipad-webkit` runs it in WebKit with an iPad profile.
 * Playwright cannot make iPadOS's own gesture handling, so the touches iPadOS ends differently (a
 * `pointercancel` for a still finger, a finger that drifts a few points) are dispatched directly.
 */
test.use({ viewport: { width: 834, height: 1194 }, hasTouch: true });

const viewer = (page: Page) => page.locator('#frameleaf-asset-viewer');
const topBar = (page: Page) => page.getByTestId('asset-viewer-navbar-actions');
/** Viewer rewrite: Pause, Settings and End sit in a bar under the top bar while a slideshow runs. */
const slideshowBar = (page: Page) => page.getByTestId('slideshow-bar');
/** Frosted chrome fades its `::before` backdrop and children so the outer wrapper never creates a Backdrop Root. */
const expectFrostedChromeHidden = async (page: Page, selector: string) => {
  await expect(page.locator(`${selector} > :not([aria-hidden="true"])`).first()).toHaveCSS('opacity', '0');
  await expect.poll(() => page.locator(selector).evaluate((el) => getComputedStyle(el, '::before').opacity)).toBe('0');
};
const middle = (page: Page) => {
  const { width, height } = page.viewportSize()!;
  return { x: width / 2, y: height / 2 };
};

/** One touch on the photo, ended the way iPadOS may end it. */
const touch = (page: Page, path: { x: number; y: number }[], end: 'pointerup' | 'pointercancel') =>
  page.evaluate(
    ({ path, end }) => {
      const [first] = path;
      const target = document.elementFromPoint(first.x, first.y)!;
      const init = { bubbles: true, cancelable: true, pointerId: 1832, pointerType: 'touch', isPrimary: true };
      target.dispatchEvent(new PointerEvent('pointerdown', { ...init, clientX: first.x, clientY: first.y }));
      for (const point of path.slice(1)) {
        target.dispatchEvent(new PointerEvent('pointermove', { ...init, clientX: point.x, clientY: point.y }));
      }
      const last = path.at(-1)!;
      // iPadOS's cancel carries no position
      const at = end === 'pointercancel' ? { clientX: 0, clientY: 0 } : { clientX: last.x, clientY: last.y };
      target.dispatchEvent(new PointerEvent(end, { ...init, ...at }));
    },
    { path, end },
  );

test.describe('slideshow on a touch tablet', () => {
  const fixture = setupAssetViewerFixture(1832);

  test.beforeEach(async ({ context }) => {
    // The WebKit lane blocks the service worker, so the page asks for the images itself.
    await context.route('**/api/assets/*/thumbnail?size=*', async (route) =>
      route.fulfill({ status: 200, contentType: 'image/jpeg', body: await randomPreview(route.request().url(), 1.5) }),
    );
    // A minute per photo, so the slideshow stays on one item while the test taps.
    await context.addInitScript(() => localStorage.setItem('slideshow-delay', '60'));
  });

  const startSlideshow = async (page: Page) => {
    await page.goto(`/photos/${fixture.primaryAsset.id}`);
    await assetViewerUtils.waitForViewerLoad(page, fixture.primaryAsset);
    await topBar(page).getByRole('button', { name: 'Play slideshow' }).tap();
    await expect(slideshowBar(page).getByRole('button', { name: 'Pause slideshow' })).toBeVisible();
  };

  test('a tap hides the controls, a second tap or a swipe down shows them', async ({ page }) => {
    await startSlideshow(page);
    const { x, y } = middle(page);

    await page.evaluate(() =>
      document.addEventListener('pointerdown', (e) => (document.body.dataset.pointerType = e.pointerType), {
        once: true,
      }),
    );
    await page.touchscreen.tap(x, y);
    // the lane really sends touch input, not mouse events
    await expect(page.locator('body')).toHaveAttribute('data-pointer-type', 'touch');
    await expect(viewer(page)).toHaveClass(/chrome-hidden/);
    await expect(slideshowBar(page)).toHaveCSS('opacity', '0');
    await expectFrostedChromeHidden(page, '[data-viewer-chrome="header"] .fl-viewer-header');
    await expect(page.getByTestId('asset-viewer-navbar-actions')).toHaveCSS('opacity', '0');

    // taps 100 px apart, so the photo's double-tap zoom (32 px, 300 ms) never takes them
    await page.touchscreen.tap(x, y - 100);
    await expect(viewer(page)).not.toHaveClass(/chrome-hidden/);

    await page.touchscreen.tap(x, y + 100);
    await expect(viewer(page)).toHaveClass(/chrome-hidden/);
    await touch(
      page,
      [
        { x, y },
        { x, y: y + 40 },
        { x, y: y + 90 },
      ],
      'pointerup',
    );
    await expect(viewer(page)).not.toHaveClass(/chrome-hidden/);
    // the slideshow keeps playing throughout
    await expect(slideshowBar(page).getByRole('button', { name: 'Pause slideshow' })).toBeVisible();
  });

  test('a still touch that iPadOS ends with pointercancel is still a tap', async ({ page }) => {
    await startSlideshow(page);
    const { x, y } = middle(page);
    await touch(page, [{ x, y }], 'pointercancel');
    await expect(viewer(page)).toHaveClass(/chrome-hidden/);
    // a touch that moved before the cancel was a gesture, not a tap
    await touch(
      page,
      [
        { x, y },
        { x: x + 30, y },
      ],
      'pointercancel',
    );
    await expect(viewer(page)).toHaveClass(/chrome-hidden/);
  });

  test("a finger's few points of drift still taps; a drag does not", async ({ page }) => {
    await startSlideshow(page);
    const { x, y } = middle(page);
    await touch(
      page,
      [
        { x, y },
        { x: x + 5, y: y + 5 },
      ],
      'pointerup',
    );
    await expect(viewer(page)).toHaveClass(/chrome-hidden/);
    await touch(
      page,
      [
        { x, y },
        { x: x + 25, y },
      ],
      'pointerup',
    );
    await expect(viewer(page)).toHaveClass(/chrome-hidden/);
  });

  test('a mouse click on the photo still toggles', async ({ page }) => {
    await startSlideshow(page);
    const { x, y } = middle(page);
    await page.mouse.click(x, y);
    await expect(viewer(page)).toHaveClass(/chrome-hidden/);
    await page.mouse.click(x, y);
    await expect(viewer(page)).not.toHaveClass(/chrome-hidden/);
  });

  // FL-1833: a full-screen slideshow, with the browser's Fullscreen API and without it.
  test('the top bar takes a slideshow full screen and back', async ({ page }) => {
    await startSlideshow(page);
    await topBar(page).getByRole('button', { name: 'Enter full screen' }).tap();
    await expect(topBar(page).getByRole('button', { name: /^(Exit full screen|Show controls)$/ })).toBeAttached();
    // with the browser's own full screen the viewer is the full-screen element; the slideshow plays on
    const native = await page.evaluate(
      () => !!(document.fullscreenElement ?? (document as any).webkitFullscreenElement),
    );
    const { x, y } = middle(page);
    if (!native) {
      // refused: the viewer's own full screen tucks the controls away, and the control says so from then on
      await expect(viewer(page)).toHaveClass(/chrome-hidden/);
      await page.touchscreen.tap(x, y);
    }
    await expect(viewer(page)).not.toHaveClass(/chrome-hidden/);
    await topBar(page)
      .getByRole('button', { name: native ? 'Exit full screen' : 'Show controls' })
      .tap();
    await expect(
      topBar(page).getByRole('button', { name: native ? 'Enter full screen' : 'Hide controls' }),
    ).toBeVisible();
    await expect(slideshowBar(page).getByRole('button', { name: 'Pause slideshow' })).toBeVisible();
  });

  // Design section 6: where the page cannot go full screen, a photo's control is Hide controls.
  test("a browser without the Fullscreen API gets the viewer's own full screen, named Hide controls", async ({
    context,
    page,
  }) => {
    // as in a browser built on WebKit's embedded view, which may not offer element full screen
    await context.addInitScript(() => {
      Object.defineProperties(Document.prototype, {
        fullscreenEnabled: { get: () => false, configurable: true },
        webkitFullscreenEnabled: { get: () => false, configurable: true },
      });
    });
    await startSlideshow(page);
    await topBar(page).getByRole('button', { name: 'Hide controls' }).tap();
    await expect(viewer(page)).toHaveClass(/chrome-hidden/);
    await expect(slideshowBar(page)).toHaveCSS('opacity', '0');
    expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();

    // a tap brings the controls back, with Show controls among them
    const { x, y } = middle(page);
    await page.touchscreen.tap(x, y);
    await expect(viewer(page)).not.toHaveClass(/chrome-hidden/);
    await topBar(page).getByRole('button', { name: 'Show controls' }).tap();
    await expect(topBar(page).getByRole('button', { name: 'Hide controls' })).toBeVisible();
    await expect(slideshowBar(page).getByRole('button', { name: 'Pause slideshow' })).toBeVisible();
  });
});
