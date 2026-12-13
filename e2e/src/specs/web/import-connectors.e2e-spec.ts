import { getAllAlbums, getAssetStatistics, type LoginResponseDto } from '@frameleaf/sdk';
import { expect, test } from '@playwright/test';
import { makeRandomImage } from 'src/generators.js';
import { asBearerAuth, utils } from 'src/utils.js';

/**
 * FL-1016: the cloud-drive screens against a real WebDAV server (`rclone serve webdav`,
 * docker-compose.webdav-fixture.yml, as `specs/server/api/import-webdav.e2e-spec.ts` uses it). Skipped
 * unless FRAMELEAF_E2E_WEBDAV=1, because the default stack does not start the fixture:
 *   FRAMELEAF_E2E_WEBDAV=1 pnpm exec playwright test --project=web import-connectors
 *
 * The screens' other states, and the drives that sign in through Frameleaf Cloud, are covered with a
 * mocked server in `src/ui/specs/command-center/cloud-drive-import.e2e-spec.ts`.
 */
const FROM_SPEC = 'http://127.0.0.1:2298';
const FROM_SERVER = 'http://host.docker.internal:2298/';
const USERNAME = 'frameleaf';
const PASSWORD = 'test-only-webdav-password';
const AUTH = `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`).toString('base64')}`;
const FOLDER = 'Screens';

const dav = (method: string, path: string, init: RequestInit = {}) =>
  fetch(`${FROM_SPEC}/${path}`, { ...init, method, headers: { authorization: AUTH, ...init.headers } });

const listing = async () => {
  const response = await dav('PROPFIND', `${FOLDER}/`, { headers: { depth: '1' } });
  const xml = await response.text();
  // The server writes a file's properties in any order.
  return xml
    .split(/<\/[^>]*response>/)
    .map((file) => file.match(/<[^/>]*(?:href|getetag|getlastmodified|getcontentlength)>[^<]*/g)?.toSorted());
};

test.describe('Import from a WebDAV server (FL-1016)', () => {
  test.skip(!process.env.FRAMELEAF_E2E_WEBDAV, 'needs docker-compose.webdav-fixture.yml');
  let admin: LoginResponseDto;

  test.beforeAll(async () => {
    utils.initSdk();
    await utils.resetDatabase();
    admin = await utils.adminSetup(); // only an administrator may allow a home-network address
    await dav('DELETE', `${FOLDER}/`);
    await dav('MKCOL', `${FOLDER}/`);
    for (const name of ['one.png', 'two.png']) {
      await dav('PUT', `${FOLDER}/${name}`, { body: new Uint8Array(makeRandomImage(16, 16)) });
    }
    await dav('PUT', `${FOLDER}/notes.txt`, { body: 'not a photo' });
  });

  test('connects, imports a folder as an album, and keeps the photos after Disconnect', async ({ context, page }) => {
    const auth = { headers: asBearerAuth(admin.accessToken) };
    const before = await listing();
    expect(before[0]).toBeDefined();

    await utils.setAuthCookies(context, admin.accessToken);
    await page.goto('/user-settings?area=backup');
    await page
      .getByRole('region', { name: 'From a cloud drive' })
      .getByRole('link', { name: /WebDAV/ })
      .click();
    await page.getByRole('button', { name: 'Another WebDAV server' }).click();
    await page.getByLabel('Server address').fill(FROM_SERVER);
    await page.getByLabel('Username').fill(USERNAME);

    // The server tries the sign-in before it keeps anything.
    await page.getByLabel('App password').fill('not-the-password');
    const connect = page.getByRole('button', { name: 'Test and connect' });
    await expect(connect).toBeDisabled();
    await page.getByRole('checkbox').check();
    await connect.click();
    await expect(page.getByLabel('App password')).toHaveAttribute('aria-invalid', 'true');
    await page.getByLabel('App password').fill(PASSWORD);
    await connect.click();

    await page.getByRole('checkbox', { name: FOLDER }).check();
    await page.getByRole('button', { name: 'Check these folders' }).click();
    await page.getByRole('button', { name: 'Import 2 photos and videos' }).click({ timeout: 45_000 });
    await expect(page.getByRole('heading', { name: '2 photos and videos added' })).toBeVisible({ timeout: 45_000 });

    // The album list counts in the background (FL-1297).
    const albums = async () => {
      const listed = await getAllAlbums({}, auth);
      return listed.map(({ albumName, assetCount }) => [albumName, assetCount]);
    };
    await expect.poll(albums, { timeout: 30_000 }).toEqual([[FOLDER, 2]]);

    await page.getByRole('button', { name: 'Open this connection' }).click();
    await page.getByRole('button', { name: 'Disconnect…' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Disconnect', exact: true }).click();
    await expect(page).toHaveURL(/area=backup$/);
    await expect(page.getByRole('region', { name: 'Your connected drives' })).toHaveCount(0);

    // The photos stay here, and nothing changed at the source.
    const { total } = await getAssetStatistics({}, auth);
    expect(total).toBe(2);
    expect(await listing()).toEqual(before);
  });
});
