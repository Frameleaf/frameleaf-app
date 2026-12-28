import {
  chromium,
  expect,
  test,
  type BrowserContext,
  type Page,
} from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttp, type RequestListener } from 'node:http';
import { createServer as createHttps } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * FL-2476: a home server at a plain address, its secure one beside it, and the browser's own rules
 * about reaching them. The browser is told both names are this computer.
 */
const HOME = '192.168.1.10';
const NAME = '192-168-1-10.abc123.frameleaf.net';
const key = 'synthetic-capture-key';

test('a home address signs in at its secure one, says when that is blocked, and moves there later', async ({}, testInfo) => {
  const temp = await mkdtemp(join(tmpdir(), 'frameleaf-secure-'));
  let localHttps: { suffix: string; port: number } | null = null;
  const seen: string[] = [];
  const answer =
    (scheme: string): RequestListener =>
    (req, res) => {
      if (req.headers['x-api-key']) seen.push(`${scheme} ${req.url}`);
      const reply = {
        '/api/server/config': { frameleaf: { localHttps } },
        '/api/server/ping': { res: 'pong' },
        '/api/capture/capabilities': {
          version: 1,
          captureSupported: true,
          serverId: 'fixture-server',
          userId: '11111111-1111-4111-8111-111111111111',
          userName: 'Taylor',
          maxFileBytes: 104857600,
        },
        '/api/capture/catalog': { albums: [], tags: [] },
      }[req.url!];
      res.writeHead(reply ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply ?? {}));
    };
  const pem = ['key.pem', 'cert.pem'].map((name) => join(temp, name));
  execFileSync(
    'openssl',
    `req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=${NAME} -keyout ${pem[0]} -out ${pem[1]}`.split(
      ' ',
    ),
    { stdio: 'ignore' },
  );
  const http = createHttp(answer('http'));
  const https = createHttps(
    { key: await readFile(pem[0]), cert: await readFile(pem[1]) },
    answer('https'),
  );
  let context: BrowserContext | undefined;
  try {
    for (const server of [http, https])
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const port = (http.address() as AddressInfo).port;
    const suffix = 'abc123.frameleaf.net';
    const secure = { suffix, port: (https.address() as AddressInfo).port };
    const extension = join(temp, 'extension');
    await cp(resolve(import.meta.dirname, '../dist'), extension, {
      recursive: true,
    });
    const file = join(extension, 'manifest.json');
    const manifest = JSON.parse(await readFile(file, 'utf8'));
    // Native permission prompts are a separate browser gate, so both addresses are granted here.
    manifest.host_permissions = [`http://${HOME}/*`, `https://${NAME}/*`];
    await writeFile(file, JSON.stringify(manifest));
    context = await chromium.launchPersistentContext(join(temp, 'profile'), {
      channel: 'chromium',
      headless: true,
      args: [
        `--disable-extensions-except=${extension}`,
        `--load-extension=${extension}`,
        `--host-resolver-rules=MAP ${HOME} 127.0.0.1, MAP ${NAME} 127.0.0.1`,
        '--ignore-certificate-errors',
      ],
    });
    const worker =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent('serviceworker'));
    const url = `chrome-extension://${new URL(worker.url()).hostname}/options.html`;
    const page = await context.newPage();
    await page.goto(url);
    const signIn = async (on: Page) => {
      await on.getByLabel('Server address').fill(`${HOME}:${port}`);
      await on.getByRole('button', { name: 'Sign in', exact: true }).click();
    };

    // No secure address: the switch is the way on, and the form says so.
    await signIn(page);
    await expect(
      page.getByText('This server has no secure address yet.'),
    ).toBeVisible();

    // It has one the network blocks.
    localHttps = { suffix, port: 1 };
    await signIn(page);
    await expect(
      page.getByText('The secure address didn’t answer'),
    ).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('blocked.png') });

    // It answers: the next press is for the secure address, when that isn't allowed yet.
    localHttps = secure;
    await page.evaluate(() => {
      chrome.permissions.contains = (async () => false) as never;
    });
    await signIn(page);
    await expect(
      page.getByText('Your server has a secure address'),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continue' })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('continue.png') });
    expect(seen).toEqual([]);

    // What the sign-in there says is shown (this server is too old for it).
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(
      page.getByText('This server can’t sign in from the browser yet'),
    ).toBeVisible();

    // Signed in without HTTPS, from before the server had a secure address.
    localHttps = null;
    await page
      .getByRole('switch', { name: /Allow a local server without HTTPS/ })
      .check();
    await page.getByRole('button', { name: 'Use a key instead' }).click();
    await page.getByLabel('Key from Frameleaf', { exact: true }).fill(key);
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(
      page.getByRole('heading', { name: 'Settings', exact: true }),
    ).toBeVisible();
    expect(seen.every((item) => item.startsWith('http '))).toBe(true);

    // The server gets its secure address: Settings offers it, and one press moves there.
    localHttps = secure;
    await page.reload();
    await expect(
      page.getByRole('button', { name: 'Use the secure address' }),
    ).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('settings.png') });
    seen.length = 0;
    await page.getByRole('button', { name: 'Use the secure address' }).click();
    await expect(
      page.getByText(`${NAME}:${secure.port}`).first(),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Use the secure address' }),
    ).toHaveCount(0);
    expect(seen[0]).toBe('https /api/capture/capabilities');
    expect(seen.every((item) => item.startsWith('https '))).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('moved.png') });
  } finally {
    await context?.close();
    http.close();
    https.close();
    await rm(temp, { recursive: true, force: true });
  }
});
