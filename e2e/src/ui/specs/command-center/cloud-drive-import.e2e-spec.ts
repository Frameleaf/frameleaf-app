import { faker } from '@faker-js/faker';
import { BrowserContext, expect, Page, test } from '@playwright/test';
import { setupBaseMockApiRoutes } from 'src/ui/mock-network/base-network.js';

/**
 * Cloud-drive imports (FL-1016) against a mocked server: Settings, Import lists the drives, and one
 * drive's page goes Connect, Choose folders, Check, Import.
 *
 * - Connect a Nextcloud with an app password, tick a folder, wait for the check, read what will
 *   come in, import, and land on the finished page; then disconnect, which removes the connection
 *   only.
 * - A server that is not linked to a Frameleaf account says so before any sign-in window opens.
 * - The Import page and a connected drive fit a phone's width.
 *
 * The server's own test source (`fake`) is not a drive the web offers, so this flow is mocked; the
 * API is covered against the real server in `specs/server/api/import-connector.e2e-spec.ts`.
 */
const hub = '/user-settings?area=backup';
const now = '2026-11-14T03:10:00.000Z';

const counts = (values: Record<string, number> = {}) => ({
  failed: 0,
  files: 0,
  hiddenLocked: 0,
  imported: 0,
  importing: 0,
  inTrash: 0,
  items: 0,
  matched: 0,
  matchedOriginals: 0,
  newAssets: 0,
  ready: 0,
  rejected: 0,
  review: 0,
  skipped: 0,
  suggestedPairs: 0,
  unresolvedPairs: 0,
  ...values,
});

const runOf = (state: string, phase: string, values: Record<string, number> = {}) => ({
  id: 'run-1',
  name: 'Nextcloud',
  state,
  phase,
  action: null,
  operationId: null,
  processed: 0,
  total: null,
  error: null,
  errorCode: null,
  sources: [],
  albums: [{ folder: 'Photos', name: 'Photos', count: 2, selected: true, year: false }],
  options: { albums: true },
  counts: counts(values),
  createdAt: now,
  updatedAt: now,
});

const connectionOf = (overrides: Record<string, unknown> = {}) => ({
  id: 'connection-1',
  provider: 'webdav',
  displayName: 'Nextcloud (taylor on cloud.example.test)',
  status: 'active',
  roots: [],
  dailyCheck: false,
  lastScanAt: null,
  importedItems: 0,
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

type State = {
  linked: boolean;
  connection: Record<string, unknown> | null;
  run: Record<string, unknown> | null;
  created: Array<Record<string, unknown>>;
  deleted: string[];
  assetDeletes: number;
};

const setupDriveMocks = async (context: BrowserContext, seed: Partial<State> = {}) => {
  const state: State = {
    linked: true,
    connection: null,
    run: null,
    created: [],
    deleted: [],
    assetDeletes: 0,
    ...seed,
  };
  await context.route('**/api/assets', async (route) => {
    if (route.request().method() === 'DELETE') {
      state.assetDeletes += 1;
    }
    await route.fallback();
  });
  await context.route('**/api/import-connections**', async (route) => {
    const request = route.request();
    const method = request.method();
    const path = new URL(request.url()).pathname.replace(/^.*\/api\/import-connections/, '');
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });

    if (path === '/providers') {
      return json({ providers: ['webdav', 'dropbox', 'onedrive', 'google-drive'] });
    }
    if (path === '' && method === 'GET') {
      return json(state.connection ? [state.connection] : []);
    }
    if (path === '' && method === 'POST') {
      const body = request.postDataJSON() as Record<string, unknown>;
      state.created.push(body);
      state.connection = connectionOf({ displayName: body.displayName });
      return json(state.connection, 201);
    }
    if (path.endsWith('/sign-in') && method === 'GET') {
      return json({ available: state.linked, reason: state.linked ? null : 'not-linked', picks: false });
    }
    if (path.endsWith('/folders')) {
      return json({ folders: [{ path: 'Photos', name: 'Photos' }] });
    }
    if (path.endsWith('/roots')) {
      const { roots } = request.postDataJSON() as { roots: string[] };
      state.connection = { ...state.connection, roots };
      return json(state.connection);
    }
    if (path.endsWith('/scan')) {
      state.run = runOf('scanning', 'scanning', { files: 1 });
      return json(state.run);
    }
    if (path.endsWith('/runs')) {
      return json(state.run ? [state.run] : []);
    }
    if (path.endsWith('/items')) {
      return json({ items: [], total: 0, hiddenLocked: 0 });
    }
    if (path.endsWith('/import')) {
      state.run = runOf('importing', 'importing', { files: 3, items: 2, ready: 2 });
      return json(state.run);
    }
    if (path.endsWith('/runs/run-1')) {
      // Each look moves the work on one step, as a server at work would.
      const seen = state.run;
      if (seen?.state === 'scanning') {
        state.run = runOf('review', 'review', { files: 3, items: 2, ready: 2, rejected: 1 });
      } else if (seen?.state === 'importing') {
        state.run = runOf('completed', 'completed', { files: 3, items: 2, imported: 2, rejected: 1 });
        state.connection = { ...state.connection, importedItems: 2, lastScanAt: now };
      }
      return json(seen);
    }
    if (method === 'DELETE') {
      state.deleted.push(path.slice(1));
      state.connection = null;
      return route.fulfill({ status: 204 });
    }
    if (method === 'PATCH') {
      state.connection = { ...state.connection, ...(request.postDataJSON() as Record<string, unknown>) };
      return json(state.connection);
    }
    return json(state.connection);
  });
  return state;
};

const fitsItsWidth = async (page: Page) => {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
};

test.describe('Cloud-drive import (FL-1016)', () => {
  test.beforeEach(async ({ context }) => {
    await setupBaseMockApiRoutes(context, faker.string.uuid());
  });

  test('connects a Nextcloud, chooses a folder, reviews, imports and disconnects', async ({ context, page }) => {
    const state = await setupDriveMocks(context);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(hub);

    const drives = page.getByRole('region', { name: 'From a cloud drive' });
    await expect(drives.getByRole('link')).toHaveCount(4);
    await expect(page.getByRole('region', { name: 'Your connected drives' })).toHaveCount(0);
    // FL-1045, FL-1048: Flickr and chat exports have their own tiles.
    const services = page.getByRole('region', { name: 'From a photo service or chat app' });
    await expect(services.getByRole('link')).toHaveCount(2);

    await drives.getByRole('link', { name: /Nextcloud/ }).click();
    await expect(page).toHaveURL(/section=cloud-drive&source=webdav&step=connect/);
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Beta');

    // An app password is at least 8 characters.
    await page.getByLabel('Nextcloud address').fill('https://cloud.example.test');
    await page.getByLabel('Username').fill('taylor');
    await page.getByLabel('App password').fill('abc123');
    const connect = page.getByRole('button', { name: 'Test and connect' });
    await expect(connect).toBeDisabled();
    await page.getByLabel('App password').fill('abcd-efgh-ijkl');
    await connect.click();

    await expect(page).toHaveURL(/connection=connection-1&step=folders/);
    expect(state.created).toHaveLength(1);
    expect(state.created[0]).toMatchObject({ provider: 'webdav', credentials: { nextcloud: true } });

    await page.getByRole('checkbox', { name: 'Photos' }).check();
    await page.getByRole('button', { name: 'Check these folders' }).click();

    // The check is followed by itself; nothing is imported until the person says so.
    await expect(page).toHaveURL(/run=run-1/);
    const review = page.getByRole('region', { name: 'What will come in' });
    await expect(review).toBeVisible();
    await expect(page.getByText('Nothing is deleted at the source.').first()).toBeVisible();
    await page.getByRole('button', { name: 'Import 2 photos and videos' }).click();

    // The page asks every 2.5 seconds and the second answer says finished, just past the usual 5-second wait.
    await expect(page.getByRole('heading', { name: '2 photos and videos added' })).toBeVisible({ timeout: 15_000 });
    // The address opens the same finished import again.
    await page.reload();
    await expect(page.getByRole('heading', { name: '2 photos and videos added' })).toBeVisible();

    await page.getByRole('button', { name: 'Open this connection' }).click();
    await expect(page.getByRole('heading', { name: 'Nextcloud is connected' })).toBeVisible();
    await page.getByRole('button', { name: 'Disconnect…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Disconnect Nextcloud?' });
    await expect(dialog).toContainText('Nothing is deleted in Nextcloud.');
    await dialog.getByRole('button', { name: 'Disconnect', exact: true }).click();

    await expect(page).toHaveURL(/area=backup$/);
    expect(state.deleted).toEqual(['connection-1']);
    expect(state.assetDeletes).toBe(0);
  });

  test('an unlinked server asks to be linked before a Dropbox sign-in', async ({ context, page }) => {
    await setupDriveMocks(context, { linked: false });
    await page.goto(`${hub}&section=cloud-drive&source=dropbox&step=connect`);
    await expect(page.getByText('Link this server to a Frameleaf account first')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in with Dropbox' })).toBeDisabled();
  });

  test('the Import page and a connected drive fit a phone', async ({ context, page }) => {
    await setupDriveMocks(context, {
      connection: connectionOf({ roots: ['Photos'], importedItems: 2, lastScanAt: now, dailyCheck: true }),
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(hub);
    const connected = page.getByRole('region', { name: 'Your connected drives' });
    await expect(connected.getByRole('link', { name: 'Open Nextcloud' })).toBeVisible();
    await fitsItsWidth(page);

    await connected.getByRole('link', { name: 'Open Nextcloud' }).click();
    await expect(page.getByRole('heading', { name: 'Nextcloud is connected' })).toBeVisible();
    await expect(page.getByRole('switch', { name: 'Check for new photos daily' })).toBeVisible();
    await fitsItsWidth(page);
  });
});
