// FL-2118: open the editor page that was just built (`adapter.mjs build`) in Chromium and load every
// font its styles declare. Each must come back as a font: the fault was a dead path that the app
// answered with a page, so the editor silently fell back to another typeface.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(new URL('../engine/package.json', import.meta.url))('playwright');
const root = fileURLToPath(new URL('../../web/static/studio-engine/', import.meta.url));
const origin = 'http://studio.test';
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.ttf': 'font/ttf' };

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  const fontAnswers = [];
  page.on('response', (response) => {
    if (response.request().resourceType() === 'font') fontAnswers.push([response.url(), response.headers()['content-type']]);
  });
  // Like the app: a file of the build as itself, any other address as the app's page.
  await page.route(`${origin}/**`, async (route) => {
    const file = path.join(root, decodeURIComponent(new URL(route.request().url()).pathname).replace(/^\/studio-engine\//, ''));
    const body = file.startsWith(root) ? await readFile(file).catch(() => null) : null;
    await route.fulfill(
      body
        ? { body, contentType: types[path.extname(file)] ?? 'application/octet-stream' }
        : { body: '<!doctype html><title>Frameleaf</title>', contentType: 'text/html' },
    );
  });
  await page.goto(`${origin}/studio-engine/editor.html`, { waitUntil: 'load' });
  const early = fontAnswers.map(([url]) => url).filter((url) => url.endsWith('.ttf'));
  const faces = await page.evaluate(async () => {
    const declared = [...document.fonts];
    await Promise.allSettled(declared.map((face) => face.load()));
    return declared.map((face) => ({ family: face.family, weight: face.weight, status: face.status }));
  });
  for (const [url, type] of fontAnswers) if (!url.startsWith('data:')) assert.match(type ?? '', /^font\//, `${url} is not served as a font`);
  assert.deepEqual(faces.filter((face) => face.status !== 'loaded'), []);
  const weights = (family) =>
    [...new Set(faces.filter((face) => face.family.replaceAll('"', '') === family).map((face) => face.weight))].sort();
  assert.deepEqual(weights('Frameleaf Inter'), ['400', '500', '600']);
  // FL-2511: the title fonts a render draws with, none of them fetched before a title uses it.
  assert.deepEqual(early, []);
  for (const family of ['Inter', 'Inter Tight', 'Playfair Display', 'Space Grotesk'])
    assert.deepEqual(weights(family), ['400', '500', '600', '700'], family);
  for (const family of ['Anton', 'Bebas Neue']) assert.deepEqual(weights(family), ['400'], family);
  console.log(`Editor page fonts: ${faces.length} loaded`);
} finally {
  await browser.close();
}
