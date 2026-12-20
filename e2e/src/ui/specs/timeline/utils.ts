import { expect, type Page } from '@playwright/test';
import type { TimelineAssetConfig } from 'src/ui/generators/timeline.js';

const ASSET_TILE_SELECTOR = '[data-testid="frameleaf-asset-tile"]';
const TIMELINE_SCROLLER_SELECTOR = '[data-testid="frameleaf-timeline"] .fl-timeline-scroll';
const POLL_WINDOW_MS = 10_000;
const POLL_INTERVAL_MS = 50;

type LibraryLayout = 'Timeline' | 'Browse' | 'Work';
type GroupingUnit = 'Years' | 'Months' | 'Days' | 'All';

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const padYearMonth = (yearMonth: string) => {
  const [yr, mo] = yearMonth.split('-', 2);
  return `${yr}-${mo.padStart(2, '0')}`;
};

export const poll = async <T>(
  page: Page,
  query: () => Promise<T>,
  callback?: (result: Awaited<T> | undefined) => boolean,
) => {
  const isDone = callback ?? ((value: Awaited<T> | undefined) => Boolean(value));
  const deadline = Date.now() + POLL_WINDOW_MS;
  let latest: Awaited<T> | undefined;

  while (!isDone(latest) && Date.now() < deadline) {
    try {
      latest = await query();
    } catch {
      // Transient DOM / navigation state while polling.
    }
    if (page.isClosed()) {
      return;
    }
    try {
      await page.waitForTimeout(POLL_INTERVAL_MS);
    } catch {
      return;
    }
  }

  return latest ?? (await query());
};

const tileById = (page: Page, assetId: string) => page.locator(`${ASSET_TILE_SELECTOR}[data-asset-id="${assetId}"]`);
const scrollerOf = (page: Page) => page.locator(TIMELINE_SCROLLER_SELECTOR);
const selectionRegion = (page: Page) => page.getByRole('region', { name: 'Selected items' });

export const thumbnailUtils = {
  locator: (page: Page) => page.locator(`[data-testid="frameleaf-timeline"] ${ASSET_TILE_SELECTOR}`),

  withAssetId: tileById,

  openButton: (page: Page, assetId: string) => tileById(page, assetId).locator('button').first(),

  selectButton: (page: Page, assetId: string) => tileById(page, assetId).getByRole('checkbox'),

  selectedAsset: (page: Page) => page.locator(`${ASSET_TILE_SELECTOR}:has(input[type="checkbox"]:checked)`),

  async clickAssetId(page: Page, assetId: string) {
    await thumbnailUtils.openButton(page, assetId).click();
  },

  async selectAssetId(page: Page, assetId: string) {
    await tileById(page, assetId).hover();
    await thumbnailUtils.selectButton(page, assetId).click();
  },

  async ensureSelected(page: Page, assetId: string) {
    const checkbox = thumbnailUtils.selectButton(page, assetId);
    await expect(async () => {
      if (!(await checkbox.isChecked())) {
        await thumbnailUtils.selectAssetId(page, assetId);
      }
      await expect(checkbox).toBeChecked({ timeout: 1000 });
      await expect(selectionRegion(page)).toContainText(/[1-9]\d* selected/, { timeout: 1000 });
      await page.waitForTimeout(250);
      await expect(checkbox).toBeChecked({ timeout: 100 });
    }).toPass();
  },

  async idsInViewport(page: Page) {
    return scrollerOf(page).evaluate((container, selector) => {
      const bounds = container.getBoundingClientRect();
      const visible: string[] = [];
      for (const node of container.querySelectorAll<HTMLElement>(selector)) {
        const rect = node.getBoundingClientRect();
        if (rect.height > 0 && rect.bottom > bounds.top && rect.top < bounds.bottom) {
          visible.push(node.dataset.assetId!);
        }
      }
      return visible;
    }, ASSET_TILE_SELECTOR);
  },

  favoriteBadge: (page: Page, assetId: string) =>
    tileById(page, assetId).locator('.fl-tile-badges').getByTitle('Favorite', { exact: true }),

  async expectThumbnailIsFavorite(page: Page, assetId: string) {
    await expect(thumbnailUtils.favoriteBadge(page, assetId)).toHaveCount(1);
  },

  async expectThumbnailIsNotFavorite(page: Page, assetId: string) {
    await expect(thumbnailUtils.favoriteBadge(page, assetId)).toHaveCount(0);
  },

  async someInViewport(page: Page, predicate: (assetId: string) => boolean) {
    const visibleIds = await thumbnailUtils.idsInViewport(page);
    return visibleIds.some(predicate);
  },

  activeAssetId: (page: Page) =>
    page.evaluate(() => {
      const focused = document.activeElement;
      return focused?.closest<HTMLElement>('[data-asset-id]')?.dataset.assetId;
    }),

  async expectTimelineHasOnScreenAssets(page: Page) {
    await expect.poll(() => thumbnailUtils.someInViewport(page, () => true)).toBe(true);
  },

  async expectInViewport(page: Page, assetId: string) {
    await expect.poll(() => thumbnailUtils.someInViewport(page, (candidate) => candidate === assetId)).toBe(true);
  },

  async expectBottomIsTimelineBottom(page: Page, assetId: string) {
    await expect
      .poll(async () => {
        const [tileRect, scrollerRect] = await Promise.all([
          tileById(page, assetId).boundingBox(),
          scrollerOf(page).boundingBox(),
        ]);
        return Math.abs(tileRect!.y + tileRect!.height - (scrollerRect!.y + scrollerRect!.height));
      })
      .toBeLessThan(2);
  },

  async expectTopIsTimelineTop(page: Page, assetId: string) {
    await expect
      .poll(async () => {
        const [tileRect, barRect] = await Promise.all([
          tileById(page, assetId).boundingBox(),
          page.getByTestId('frameleaf-results-toolbar').boundingBox(),
        ]);
        return Math.abs(tileRect!.y - (barRect!.y + barRect!.height));
      })
      .toBeLessThan(2);
  },
};

export const timelineUtils = {
  locator: scrollerOf,

  async waitForTimelineLoad(page: Page) {
    const container = scrollerOf(page);
    await expect(container).toHaveCount(1);
    await expect(container).toBeInViewport();
    await expect.poll(() => thumbnailUtils.locator(page).count()).toBeGreaterThan(0);
  },

  async getScrollTop(page: Page) {
    const readScroll = () => scrollerOf(page).evaluate((el) => el.scrollTop);
    await expect.poll(readScroll).toBeGreaterThan(0);
    return readScroll();
  },

  layoutButton: (page: Page, layout: LibraryLayout) =>
    page.getByRole('group', { name: 'Layout' }).getByRole('button', { name: layout, exact: true }),

  async setLayout(page: Page, layout: LibraryLayout) {
    const btn = timelineUtils.layoutButton(page, layout);
    await btn.click();
    await expect(btn).toHaveAttribute('aria-pressed', 'true');
  },

  grouping(page: Page) {
    const encoded = new URL(page.url()).searchParams.get('fl');
    return encoded ? (JSON.parse(encoded) as { grouping?: string }).grouping : undefined;
  },
};

export const groupingUtils = {
  button: (page: Page, mode: GroupingUnit) =>
    page.getByRole('group', { name: 'Timeline grouping' }).getByRole('button', { name: mode, exact: true }),

  async choose(page: Page, mode: GroupingUnit) {
    await groupingUtils.button(page, mode).click();
    await groupingUtils.expectMode(page, mode);
  },

  async expectMode(page: Page, mode: GroupingUnit) {
    await expect(groupingUtils.button(page, mode)).toHaveAttribute('aria-pressed', 'true');
  },

  groupHeadings: (page: Page) => page.getByTestId('frameleaf-group').getByRole('heading', { level: 2 }),

  cards: (page: Page) => page.getByTestId('frameleaf-timeline-cards').getByRole('listitem'),

  dayHeadings: (page: Page) => page.getByTestId('frameleaf-day-group').getByRole('heading', { level: 2 }),

  async tilesUnderHeadings(page: Page, headingSelector: string) {
    return scrollerOf(page).evaluate(
      (container, selectors) => {
        const bounds = container.getBoundingClientRect();
        const orderedHeadings = [...container.querySelectorAll<HTMLElement>(selectors.heading)]
          .map((el) => ({ label: el.textContent?.trim() ?? '', rect: el.getBoundingClientRect() }))
          .filter(({ rect }) => rect.height > 0)
          .toSorted((a, b) => a.rect.top - b.rect.top);

        return [...container.querySelectorAll<HTMLElement>(selectors.tile)]
          .map((el) => ({ id: el.dataset.assetId!, rect: el.getBoundingClientRect() }))
          .filter(({ rect }) => rect.height > 0 && rect.bottom > bounds.top && rect.top < bounds.bottom)
          .map(({ id, rect }) => ({
            id,
            heading: orderedHeadings.findLast((entry) => entry.rect.bottom <= rect.top + 1)?.label,
          }));
      },
      { tile: ASSET_TILE_SELECTOR, heading: headingSelector },
    );
  },
};

export const flowUtils = {
  async rowsOnScreen(page: Page) {
    return scrollerOf(page).evaluate((container, selector) => {
      const bounds = container.getBoundingClientRect();
      const grouped = new Map<number, { id: string; left: number; right: number }[]>();
      for (const el of container.querySelectorAll<HTMLElement>(selector)) {
        const rect = el.getBoundingClientRect();
        if (rect.height <= 0 || rect.top < bounds.top || rect.bottom > bounds.bottom) {
          continue;
        }
        const key = Math.round(rect.top);
        const list = grouped.get(key) ?? [];
        list.push({ id: el.dataset.assetId!, left: rect.left, right: rect.right });
        grouped.set(key, list);
      }
      return [...grouped.entries()]
        .toSorted(([topA], [topB]) => topA - topB)
        .map(([, items]) => items.toSorted((a, b) => a.left - b.left));
    }, ASSET_TILE_SELECTOR);
  },

  async placesOnScreen(page: Page) {
    return scrollerOf(page).evaluate((container, selector) => {
      const bounds = container.getBoundingClientRect();
      const coords: Record<string, { top: number; left: number; width: number }> = {};
      for (const el of container.querySelectorAll<HTMLElement>(selector)) {
        const rect = el.getBoundingClientRect();
        if (rect.height > 0 && rect.top >= bounds.top && rect.bottom <= bounds.bottom) {
          coords[el.dataset.assetId!] = { top: rect.top - bounds.top, left: rect.left, width: rect.width };
        }
      }
      return coords;
    }, ASSET_TILE_SELECTOR);
  },

  async skeletonsNear(page: Page, margin = 50) {
    return scrollerOf(page).evaluate((container, pad) => {
      const bounds = container.getBoundingClientRect();
      let count = 0;
      for (const el of container.querySelectorAll<HTMLElement>('[data-skeleton]')) {
        const rect = el.getBoundingClientRect();
        if (rect.height > 0 && rect.bottom >= bounds.top - pad && rect.top <= bounds.bottom + pad) {
          count++;
        }
      }
      return count;
    }, margin);
  },
};

export const scrubberUtils = {
  slider: (page: Page) => page.getByRole('slider', { name: 'Jump to a month' }),

  tick: (page: Page, yearMonth: string) =>
    page.locator(`[data-testid="frameleaf-year-scrubber"] [data-year-month="${yearMonth}"]`),

  async clickMonth(page: Page, yearMonth: string) {
    const [sliderRect, tickRect] = await Promise.all([
      scrubberUtils.slider(page).boundingBox(),
      scrubberUtils.tick(page, yearMonth).boundingBox(),
    ]);
    await page.mouse.click(sliderRect!.x + sliderRect!.width / 2, tickRect!.y + tickRect!.height / 2);
  },
};

export const assetViewerUtils = {
  locator: (page: Page) => page.locator('#frameleaf-asset-viewer'),

  async waitForViewerLoad(page: Page, asset: TimelineAssetConfig) {
    const previewPrefix = `/api/assets/${asset.id}/thumbnail?size=preview&c=${asset.thumbhash}`;
    const target = page
      .locator(`img[draggable="false"][src^="${previewPrefix}"]`)
      .or(page.locator(`video[poster^="${previewPrefix}"]`));
    await target.waitFor();
  },

  async expectActiveAssetToBe(page: Page, assetId: string) {
    await expect(
      poll(
        page,
        () => thumbnailUtils.activeAssetId(page),
        (current) => current === assetId,
      ),
    ).resolves.toBe(assetId);
  },
};

export const selectionBarUtils = {
  locator: selectionRegion,

  action: (page: Page, name: string) => selectionRegion(page).getByRole('button', { name, exact: true }),

  async menuAction(page: Page, name: string) {
    await selectionBarUtils.action(page, 'More actions').click();
    await page.getByRole('menu', { name: 'More actions' }).getByRole('menuitem', { name, exact: true }).click();
  },
};

const navigateAndWaitForTimeline = async (page: Page, destination: string) => {
  await page.goto(destination);
  await timelineUtils.waitForTimelineLoad(page);
};

export const pageUtils = {
  deepLinkPhotosPage: (page: Page, assetId: string) => navigateAndWaitForTimeline(page, `/photos?at=${assetId}`),
  openPhotosPage: (page: Page) => navigateAndWaitForTimeline(page, '/photos'),
  openFavorites: (page: Page) => navigateAndWaitForTimeline(page, '/favorites'),
  openAlbumPage: (page: Page, albumId: string) => navigateAndWaitForTimeline(page, `/albums/${albumId}`),
  openArchivePage: (page: Page) => navigateAndWaitForTimeline(page, '/archive'),
  deepLinkAlbumPage: (page: Page, albumId: string, assetId: string) =>
    navigateAndWaitForTimeline(page, `/albums/${albumId}?at=${assetId}`),

  async selectDay(page: Page, day: string) {
    const dayRegion = page.getByRole('region', { name: day, exact: true });
    await dayRegion.hover();
    await dayRegion.getByRole('checkbox', { name: `Select all in ${day}` }).click();
  },

  async pauseTestDebug() {
    console.log('NOTE: pausing test indefinitely for debug');
    await new Promise<never>(() => undefined);
  },
};
