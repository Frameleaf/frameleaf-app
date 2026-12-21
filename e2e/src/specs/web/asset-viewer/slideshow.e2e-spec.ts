import type { AssetMediaResponseDto, LoginResponseDto } from '@frameleaf/sdk';
import { expect, type Page, test } from '@playwright/test';
import { utils } from 'src/utils.js';

const topBar = (page: Page) => page.getByTestId('asset-viewer-navbar-actions');
const pauseControl = (page: Page) => topBar(page).getByRole('button', { name: 'Pause slideshow' });
const playControl = (page: Page) => topBar(page).getByRole('button', { name: 'Play slideshow' });
const viewerEl = (page: Page) => page.locator('#frameleaf-asset-viewer');
const settingsPanel = (page: Page) => page.getByRole('region', { name: 'Slideshow' });

test.describe('Viewer slideshow', () => {
  let owner: LoginResponseDto;
  let firstPhoto: AssetMediaResponseDto;

  const launchSlideshowFromMenu = async (page: Page) => {
    await page.goto(`/photos/${firstPhoto.id}`);
    await viewerEl(page).waitFor();
    await expect(playControl(page)).toBeEnabled();

    await page.getByRole('button', { name: /^More( actions)?$/ }).click();
    await page.getByRole('menuitem', { name: 'Viewer', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Play slideshow' }).click();
  };

  test.beforeAll(async () => {
    utils.initSdk();
    await utils.resetDatabase();
    owner = await utils.adminSetup();
    firstPhoto = await utils.createAsset(owner.accessToken);
    await utils.createAsset(owner.accessToken);
  });

  test('starts inline slideshow keeping viewer header and footer', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    await launchSlideshowFromMenu(page);

    await expect(pauseControl(page)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Close viewer' })).toBeVisible();
    await expect(page.getByTestId('slideshow-controls')).toHaveCount(0);
  });

  test('toggles playback between Pause and Play controls', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    await launchSlideshowFromMenu(page);

    await pauseControl(page).click();
    await expect(playControl(page)).toBeVisible();
    await playControl(page).click();
    await expect(pauseControl(page)).toBeVisible();
  });

  test('closes viewer and stops slideshow on Escape outside full screen', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    await launchSlideshowFromMenu(page);

    await expect(pauseControl(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(viewerEl(page)).toHaveCount(0);

    await page.goto(`/photos/${firstPhoto.id}`);
    await expect(playControl(page)).toBeVisible();
  });

  test('exits full screen and stops slideshow on first Escape, then closes viewer on second', async ({
    context,
    page,
  }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    await launchSlideshowFromMenu(page);
    const isFullscreen = () => page.evaluate(() => Boolean(document.fullscreenElement));

    await page.getByRole('button', { name: 'Enter full screen' }).click();
    await expect.poll(isFullscreen).toBe(true);
    await expect(pauseControl(page)).toBeVisible();

    await page.keyboard.press('Escape');
    await expect.poll(isFullscreen).toBe(false);
    await expect(playControl(page)).toBeVisible();
    await expect(viewerEl(page)).toBeVisible();

    await page.waitForTimeout(600);
    await page.keyboard.press('Escape');
    await expect(viewerEl(page)).toHaveCount(0);
  });

  test('renders non-modal slideshow settings with all five transition modes', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    await launchSlideshowFromMenu(page);

    const settingsBtn = page.getByRole('button', { name: 'Slideshow settings' });
    await settingsBtn.click();

    const panel = settingsPanel(page);
    await expect(panel).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(panel.getByLabel('Photo duration')).toBeFocused();
    await expect(panel.getByRole('checkbox', { name: 'Start again at the end' })).toBeVisible();
    await expect(panel.getByRole('checkbox', { name: 'Show progress bar' })).toBeChecked();
    await expect(panel.getByRole('switch')).toHaveCount(0);

    const transitionSelect = panel.getByLabel('Transition');
    await expect(transitionSelect).toHaveValue('fade');
    await expect(transitionSelect.locator('option')).toHaveText([
      'None',
      'Fade (default)',
      'Slide',
      'Ken Burns',
      'Memories',
    ]);

    await transitionSelect.selectOption('memories');
    expect(await page.evaluate(() => localStorage.getItem('slideshow-transition'))).toBe('"memories"');

    await panel.getByRole('button', { name: 'Close slideshow settings' }).click();
    await expect(panel).toHaveCount(0);
    await expect(settingsBtn).toBeFocused();
    await expect(pauseControl(page)).toBeVisible();
  });

  test('migrates boolean false transition storage value to None', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    await context.addInitScript(() => localStorage.setItem('slideshow-transition', 'false'));
    await launchSlideshowFromMenu(page);

    await page.getByRole('button', { name: 'Slideshow settings' }).click();
    await expect(settingsPanel(page).getByLabel('Transition')).toHaveValue('none');
  });

  test('keeps full screen opt-in when slideshow starts', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    await launchSlideshowFromMenu(page);

    await expect(pauseControl(page)).toBeVisible();
    expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();
    await expect(page.getByRole('button', { name: 'Enter full screen' })).toBeVisible();
  });

  test('dismisses slideshow settings on Escape while keeping playback active', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    await launchSlideshowFromMenu(page);

    await page.getByRole('button', { name: 'Slideshow settings' }).click();
    const panel = settingsPanel(page);
    await expect(panel).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(viewerEl(page)).toBeVisible();
    await expect(pauseControl(page)).toBeVisible();
  });

  test('keeps viewer chrome visible as slides advance automatically', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    await launchSlideshowFromMenu(page);

    await expect(page).not.toHaveURL(new RegExp(`/photos/${firstPhoto.id}$`), { timeout: 20_000 });
    await expect(viewerEl(page)).not.toHaveClass(/chrome-hidden/);
    await expect(pauseControl(page)).toBeVisible();
  });
});
