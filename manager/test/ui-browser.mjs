// Built UI against explicit API fixtures. Real HTTPS/authentication has separate container coverage.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, extname, join } from 'node:path';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../ui/dist/', import.meta.url));
const server = createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, 'http://127.0.0.1');
    const path = resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname));
    if (!path.startsWith(root)) throw Error('invalid path');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    res.setHeader(
      'Content-Type',
      {
        '.html': 'text/html',
        '.js': 'text/javascript',
        '.css': 'text/css',
        '.svg': 'image/svg+xml',
        '.avif': 'image/avif',
      }[extname(path)] ?? 'application/octet-stream',
    );
    res.end(await readFile(path));
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
await page.addInitScript(() => Object.defineProperty(crypto, 'randomUUID', { value: undefined }));
const errors = [];
let expectedHttpErrors = 0;
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (e) => {
  if (e.type() === 'error') {
    if (expectedHttpErrors > 0 && /status of (?:40[19]|502)\b/u.test(e.text())) expectedHttpErrors--;
    else errors.push(e.text());
  }
});
const requests = [];
const source = {
  id: 'a'.repeat(64),
  project: 'family',
  product: 'Noodle Gallery',
  version: '3.1.0',
  summary: { assets: 24860, users: 4, albums: 126, databaseBytes: 1024 ** 3 },
  mounts: [
    { type: 'bind', source: '/fixture/media', target: '/data', readOnly: false },
    { type: 'bind', source: '/fixture/archive', target: '/archive', readOnly: true },
  ],
  database: { name: 'immich', host: 'database', port: 5432, credentials: 'configured' },
  configuration: [
    { icon: 'database', title: 'PostgreSQL 14', detail: 'Database: immich · vector', status: 'configured' },
    { icon: 'network', title: 'Database connection resolved', detail: 'database:5432 · Settings from database' },
  ],
  postgres: { major: 14, extensions: [{ name: 'vector' }] },
  settings: ['smtp'],
  environment: ['TZ'],
  settingsAuthority: 'database',
  unsupportedSettings: [],
};
const installation = {
  id: 'a'.repeat(12),
  name: 'Family library',
  project: 'frameleaf-' + 'a'.repeat(12),
  release: 'frameleaf-v3.2.0-1',
  port: 2283,
  ml: false,
  origin: 'new_import',
  mounts: source.mounts,
  databasePath: '/fixture/appdata/old',
  mayHaveWrittenMedia: true,
};
const dashboard = {
  csrf: 'fixture-csrf',
  administrator: { name: 'Owner' },
  host: {
    name: 'home-server',
    platform: 'linux/amd64',
    version: '28.4',
    available: true,
    memory: 16 * 1024 ** 3,
    processors: 8,
    acceleration: 'openvino',
  },
  backupRoot: '/fixture/backup',
  storageRoots: ['/fixture/media', '/fixture/new-drive'],
  databaseStorage: { suggestedPath: '/fixture/appdata', roots: ['/fixture/appdata'] },
  installation,
  operations: [],
  profile: null,
  onboardingFinished: false,
  appUrl: 'http://photos.example.test:2283',
  suggestedPort: 2286,
  installations: [
    { name: 'Family library', current: true, appPort: 2283, running: true },
    { name: 'Studio archive', current: false, managerUrl: 'https://photos.example.test:2284', appPort: 2285, running: true },
  ],
  services: [
    { id: 'b'.repeat(64), service: 'frameleaf-server', running: true, health: 'unknown' },
    { id: 'c'.repeat(64), service: 'database', running: true, health: 'healthy' },
  ],
  summary: source.summary,
  librarySetup: { phase: 'rescanning', rescanComplete: false, verificationPassed: false, canFinish: false },
};
// FL-1323: the Storage page's places, drives and suggestions.
const GB = 1024 ** 3;
const cachePool = { path: '/fixture', hostPath: '/fixture', name: 'Cache pool', label: 'Cache pool (NVMe SSD)', kind: 'nvme', speed: 'fast', freeBytes: 180 * GB, totalBytes: 500 * GB, base: '/fixture/appdata' };
let thumbnails = { path: '/fixture/media/thumbs', own: false, missing: false, bytes: 86 * GB, files: 412880 };
const storageUsage = () => ({
  media: { path: '/fixture/media', bytes: 1.85 * 1024 * GB },
  database: { path: '/fixture/appdata', bytes: 12 * GB },
  thumbnails,
  drives: [cachePool],
  suggestions: {
    database: null,
    thumbs: thumbnails.own
      ? null
      : {
          status: 'found',
          drive: cachePool,
          needBytes: 86 * GB,
          title: 'Suggested: Cache pool (NVMe SSD)',
          reason: 'It has 180 GB free, and thumbnails need about 86 GB. The timeline loads hundreds of small images at once, so large libraries scroll faster from an SSD or NVMe drive.',
          folder: '/fixture/appdata/frameleaf-thumbnails',
        },
  },
});
const thumbnailStarts = new Map();
const storageOperation = (id, kind, step, completed) => {
  dashboard.operations = [{ id, kind, state: 'running', step, completed, error: null, canStop: kind === 'move-thumbnails', canCancel: false }];
  return { id };
};
let backupAction = 'reuse',
  sources = [source],
  refused = [],
  failCredential = false,
  commonReview = null,
  photoAppSources = [],
  photoAppInspection = null,
  // FL-1317: the next review reports these problems once, then the server is ready.
  reviewProblems = null,
  reviewFails = false,
  // FL-1320 in the FL-1317 list: the first restore review finds the thumbnails drive gone.
  restoreThumbnailsGone = true,
  // FL-1321: what the Storage step learns about this server's drives, and the checks its review answers with.
  driveReport = null,
  drivesGate = null,
  storageChecks = null;
const okChecks = (restore = false) => [
  { id: 'docker', status: 'ok', facts: { version: '28.4' } },
  { id: 'room', status: 'ok', facts: { needed: 8 * 1024 ** 3, free: 31 * 1024 ** 3 } },
  { id: 'media', status: 'ok', facts: { free: 3 * 1024 ** 4 } },
  { id: 'database', status: 'ok', facts: { free: 200 * 1024 ** 3 } },
  ...(restore ? [] : [{ id: 'backups', status: 'ok', facts: { free: 3 * 1024 ** 4 } }, { id: 'manager', status: 'ok', facts: { free: 200 * 1024 ** 3 } }]),
  { id: 'port', status: 'ok', facts: { port: 2283 } },
  { id: 'downloads', status: 'ok' },
  { id: 'release', status: 'ok', facts: { tag: 'frameleaf-v3.2.1-1' } },
  { id: 'memory', status: 'ok', facts: { bytes: 32 * 1024 ** 3, ml: true } },
];
const snapshot = { id: 'd'.repeat(64), time: '2026-10-07T02:00:00Z' };
let snapshots = [snapshot];
const containerSettings = {
  'frameleaf-server': { environment: { TZ: 'America/Toronto' }, mounts: [{ source: '/fixture/archive', target: '/old-archive', readOnly: true }], memory: '4g' },
};
let failDashboard = false;
// Answers a scenario puts in place of the usual ones; one that throws answers 502 instead.
const answers = new Map();
await page.route('**/manager-api/**', async (route) => {
  const req = route.request(),
    path = new URL(req.url()).pathname.split('/').at(-1),
    body = req.postDataJSON();
  requests.push({ path, body, headers: req.headers() });
  let value;
  if (answers.has(path)) {
    try {
      value = await answers.get(path)(body);
    } catch (error) {
      expectedHttpErrors++;
      return route.fulfill({ status: error.message === 'sign_in_required' ? 401 : 502, contentType: 'application/json', body: JSON.stringify({ code: error.message }) });
    }
  } else if (path === 'status') value = { claimed: true };
  // This Manager has nowhere to back up to, so the workspace switch stays hidden.
  else if (path === 'server-backup') value = { state: 'unavailable' };
  else if (path === 'dashboard') {
    if (failDashboard) {
      failDashboard = false;
      return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ code: 'docker_unavailable' }) });
    }
    value = dashboard;
  }
  else if (path === 'sources') value = { sources, refused };
  else if (path === 'photo-app-sources') value = { sources: photoAppSources };
  else if (path === 'photo-app-capture') {
    const operation = {
      id: '7c0a3f52-5b8e-4a59-9d3e-2f0c1d4e5a6b', kind: 'import', state: 'running', step: 'capture-common-source',
      completed: [], error: null, createdAt: Date.now(), canCancel: false, photoApp: { kind: 'lychee', name: 'Lychee' },
    };
    dashboard.operations = [operation];
    value = { id: operation.id };
  } else if (path === 'photo-app-folder') {
    if (!body.path.startsWith('/fixture/media/'))
      return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ code: 'import_folder_outside_roots' }) });
    const operation = {
      id: '3b2a1c0d-9e8f-4a7b-8c6d-5e4f3a2b1c0d', kind: 'import', state: 'running', step: 'capture-common-source',
      completed: [], error: null, createdAt: Date.now(), canCancel: false, photoApp: { kind: 'ente', name: 'Ente Photos' },
    };
    dashboard.operations = [operation];
    value = { id: operation.id };
  } else if (path === 'photo-app-inspect') value = photoAppInspection;
  else if (path === 'photo-app-prepare')
    value = {
      id: body.operationId,
      approvalToken: '0d9b8c1e-2f3a-4b5c-8d7e-6f5a4b3c2d1e',
      downtime: 'Lychee stays stopped while your library is imported.',
      recovery: 'Lychee’s own data is unchanged.',
      commonImport: {
        source: 'lychee', version: '5.0.0', requiresBootstrap: false, requiredMediaBytes: 3 * 1024 ** 2,
        summary: { assets: 3, albums: 1, owners: 2 },
      },
    };
  else if (path === 'photo-app-cancel') {
    dashboard.operations = [];
    value = { cancelled: true };
  }
  else if (path === 'source-review')
    value = {
      source: sources.find((s) => s.id === body.sourceId),
      backup: { action: backupAction, takenAt: Date.now() - 3600000 },
    };
  else if (path === 'source-settings') {
    const settings = body.settings ?? { forkOnly: {}, oauth: { clientSecret: '[unchanged]' } };
    const current = sources.find((s) => s.id === body.sourceId);
    value = {
      settings,
      source: { ...current, unsupportedSettings: Object.keys(settings).filter((k) => k === 'forkOnly'), settingsEdited: !!body.settings },
    };
  } else if (path === 'storage')
    value = [
      { path: '/fixture/media', uses: ['media'], device: '1', totalBytes: 4 * 1024 ** 4, freeBytes: 3 * 1024 ** 4, availableBytes: 3 * 1024 ** 4, lowOnSpace: false, measurable: true },
      { path: '/fixture/imported/thumbs', uses: ['thumbnails'], device: null, totalBytes: null, freeBytes: null, availableBytes: null, lowOnSpace: null, measurable: false },
      // FL-1324: the database's drive is nearly full.
      { path: '/fixture/appdata', uses: ['database'], device: '2', totalBytes: 500 * GB, freeBytes: 1 * GB, availableBytes: 1 * GB, lowOnSpace: true, measurable: true },
    ];
  else if (path === 'backup-status')
    value = { configured: true, unlocked: true, keyAvailable: true, snapshots };
  else if (path === 'releases')
    value = [
      {
        tag: 'frameleaf-v3.2.1-1',
        publishedAt: '2026-10-07T01:00:00Z',
        notes: 'Verified release notes <script>never execute</script>\n<!-- Release notes generated using configuration in .github/release.yml -->\n**Full Changelog**: compare',
      },
      // Older than the running frameleaf-v3.2.0-1: never offered as an update.
      { tag: 'frameleaf-v3.1.0', publishedAt: '2026-10-06T01:00:00Z', notes: 'Older release' },
    ];
  else if (path === 'container-settings' && !body)
    value = { services: containerSettings };
  else if (path === 'logs')
    value = { logs: [...Array.from({ length: 200 }, (_, i) => `Mapped route ${i}`), 'Application ready\npassword=[redacted]'].join('\n') };
  else if (path === 'diagnostics')
    value = {
      checks: [
        { name: 'Docker', ok: true, detail: 'Docker 27.3.1, Compose 2.29.7, linux/amd64 (41 ms)' },
        { name: 'Server → database', ok: true, detail: 'PostgreSQL accepts connections.' },
        { name: 'Server → machine learning', ok: false, detail: 'Machine learning no answer (ECONNREFUSED)' },
        { name: 'Network discovery', ok: null, detail: 'Stopped: phones on the network will not find this library automatically.' },
      ],
    };
  else if (path === 'storage-usage') value = storageUsage();
  else if (path === 'review-move')
    value = { available: true, id: '019aa111-1111-7111-8111-111111111111', root: body.root, files: 2, bytes: 4096 };
  else if (path === 'review-thumbnail-move' && body.root === '/fixture/new-drive') {
    // A slow review of another folder, answered after its dialog was closed.
    await new Promise((done) => setTimeout(done, 1500));
    value = { available: true, id: '019aa111-1111-7111-8111-11111111111a', root: body.root, files: 7, bytes: 7 * GB };
  } else if (path === 'review-thumbnail-move')
    value = { available: true, id: '019aa111-1111-7111-8111-111111111113', root: body.root, files: 412880, bytes: 86 * GB };
  else if (path === 'move-thumbnails') {
    // Like Manager's request store: a key already seen gets the operation it started, never a second one.
    const started = thumbnailStarts.get(body.key);
    value = started ?? storageOperation('thumbnail-operation', 'move-thumbnails', 'move-freeze', ['move-stop-writers', 'move-checkpoint', 'move-fence-stack']);
    if (!started) {
      thumbnailStarts.set(body.key, value);
      // The move starts, but its answer is lost on the way back.
      return route.fulfill({ status: 502, contentType: 'text/html', body: '<html><body>Bad gateway</body></html>' });
    }
  }
  else if (path === 'review-thumbnails-home')
    value = { id: '019aa111-1111-7111-8111-111111111114', missing: thumbnails.path, folder: '/fixture/media/thumbs', assets: 412880 };
  else if (path === 'thumbnails-home') value = storageOperation('home-operation', 'thumbnails-home', 'thumbs-queue', ['thumbs-home-switch', 'start']);
  else if (path === 'move-library') {
    dashboard.operations = [
      {
        id: 'move-operation',
        kind: 'move-library',
        state: 'running',
        step: 'move-copy',
        completed: ['move-stop-writers', 'move-checkpoint', 'move-fence-stack', 'move-freeze'],
        error: null,
        canStop: true,
        canCancel: false,
      },
    ];
    value = { id: 'move-operation' };
  } else if (path === 'stop-move') {
    dashboard.operations[0].state = 'failed';
    dashboard.operations[0].error = 'media_move_cancelled';
    dashboard.operations[0].canCancel = true;
    dashboard.operations[0].canStop = false;
    value = { requested: true };
  } else if (path === 'review-rollback')
    value = {
      id: '019aa111-1111-7111-8111-111111111120',
      from: dashboard.rollback.from,
      to: dashboard.rollback.to,
      updatedAt: dashboard.rollback.updatedAt,
      since: { uploads: 6, libraryFiles: 0, albums: 2, names: 1 },
    };
  else if (path === 'rollback') {
    dashboard.rollback = null;
    dashboard.operations = [
      { id: 'rollback-operation', kind: 'rollback', state: 'running', step: 'restore-database', completed: ['download-images', 'stop-application'], error: null, createdAt: Date.now(), canCancel: false },
    ];
    value = { id: 'rollback-operation' };
  } else if (path === 'review-update')
    value = { id: 'update-review', from: installation.release, to: body.tag, recovery: 'Database only' };
  else if (path === 'review-restore' && restoreThumbnailsGone && !body.thumbnailFallback)
    value = {
      ready: false,
      host: 'unraid',
      port: 2283,
      checks: [
        { id: 'docker', status: 'ok', facts: { version: '28.4' } },
        { id: 'thumbnails', status: 'problem', code: 'thumbnail_folder_missing', facts: { missing: '/fixture/fast/thumbs', folder: '/fixture/media/thumbs' } },
        ...okChecks(true).slice(1),
      ],
    };
  else if (path === 'review-restore')
    value = {
      ...(body.thumbnailFallback && { thumbnailFallback: { missing: '/fixture/fast/thumbs', folder: '/fixture/media/thumbs' } }),
      ready: true,
      host: 'linux',
      checks: okChecks(true),
      id: 'restore-review',
      release: installation.release,
      mounts: installation.mounts,
      databaseStorage: { root: body.databaseRoot },
      replacesInstallation: true,
    };
  else if (path === 'drives') {
    // FL-1321: a slow drive scan can answer after setup has moved on.
    if (drivesGate) await drivesGate;
    value = driveReport;
  }
  else if (path === 'review' && storageChecks) {
    const checks = storageChecks(body);
    value = { ready: true, host: 'unraid', kind: 'install', checks, id: 'storage-review', tag: body.tag, databaseStorage: { root: body.databaseRoot }, requiredBytes: 3 * 1024 ** 3 };
  } else if (path === 'review' && reviewFails) {
    reviewFails = false;
    expectedHttpErrors++;
    return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ code: 'installation_already_exists' }) });
  } else if (path === 'review') {
    await new Promise((done) => setTimeout(done, 300));
    const problems = reviewProblems;
    reviewProblems = null;
    value = commonReview ?? (problems ? { ready: false, host: 'unraid', kind: body.kind, checks: problems } : {
      ready: true,
      host: 'linux',
      checks: okChecks(),
      id: 'install-review',
      tag: body.tag,
      databaseStorage: { root: body.databaseRoot },
      requiredBytes: 3 * 1024 ** 3,
      source: body.kind === 'import' ? source : null,
      backup: { action: backupAction },
      recovery: 'Database only; original media stays in place',
    });
  } else if (['control', 'update', 'restore', 'install', 'container-settings'].includes(path)) {
    const kind =
      path === 'control'
        ? body.action
        : path === 'container-settings'
          ? 'reconfigure'
        : path === 'install'
          ? dashboard.installation
            ? 'install'
            : requests.findLast((r) => r.path === 'review').body.kind
          : path;
    const operation = {
      id: 'operation-' + requests.length,
      kind,
      state: 'failed',
      step: kind === 'update' ? 'database-checkpoint' : kind === 'reconfigure' ? 'start' : 'download-images',
      completed: [],
      error: 'fixture_interruption',
      createdAt: Date.now(),
      canCancel: true,
    };
    dashboard.operations = [operation];
    value = { id: operation.id };
  } else if (path === 'resume') {
    dashboard.operations[0].state = 'complete';
    dashboard.operations[0].error = null;
    value = { id: body.id };
  } else if (path === 'recover') {
    dashboard.operations[0].state = 'complete';
    dashboard.operations[0].error = 'backup_cancelled';
    value = { sourceStopped: true };
  } else if (path === 'profile') {
    dashboard.profile = body;
    value = { saved: true };
  } else if (path === 'finish-setup') {
    assert.equal(dashboard.librarySetup.canFinish, true);
    dashboard.onboardingFinished = true;
    value = { complete: true };
  } else if (path === 'administrator') {
    if (failCredential)
      return route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'invalid_credentials' }),
      });
    dashboard.administrator.name = body.name;
    value = { csrf: 'rotated-csrf' };
    dashboard.csrf = value.csrf;
  } else if (path === 'diagnostics-report')
    // The first answer is a proxy's HTML error page; the next one is the report.
    return route.fulfill(
      requests.filter((r) => r.path === 'diagnostics-report').length === 1
        ? { status: 502, contentType: 'text/html', body: '<html><body>Bad gateway</body></html>' }
        : { contentType: 'text/plain', body: 'Frameleaf troubleshooting report\n' },
    );
  else if (['backup-key', 'export'].includes(path))
    return route.fulfill({
      contentType: 'application/octet-stream',
      headers: { 'Content-Disposition': 'attachment; filename="fixture-recovery.txt"' },
      body: 'synthetic recovery fixture',
    });
  else if (path === 'logout') value = { signedOut: true };
  else if (path === 'login') value = { csrf: dashboard.csrf };
  else throw Error('Unexpected API request: ' + path);
  await route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) });
});
const button = (name) => page.getByRole('button', { name, exact: true });
const mainButton = (name) => page.locator('main').getByRole('button', { name, exact: true });
// A step that can't go on says everything that is missing, each beside its part, and nothing is sent.
// Only what Manager asks for by itself every few seconds is left out of the count.
const sent = () => requests.filter((r) => !['status', 'dashboard', 'server-backup', 'server-backup-cloud-check', 'server-backup-cloud-takeover-check'].includes(r.path)).length;
const stopped = async (control, ...words) => {
  await page.locator('main[aria-busy="false"]').waitFor();
  const before = sent();
  await control.click();
  for (const text of words) await page.locator('[data-missed] > .missed-note', { hasText: text }).filter({ visible: true }).first().waitFor();
  assert.equal(await page.locator('.missed-note').count(), words.length);
  await page.waitForTimeout(400); // a request that starts late counts too
  assert.equal(sent(), before);
};
const BOX = 'Check the box to continue.';
const nav = async (name) => {
  // A menu item may carry a count badge (Updates · 1).
  await page.getByRole('navigation', { name: 'Manager' }).getByRole('button', { name: new RegExp(`^${name}( \\d+)?$`) }).click();
  await page.locator('main[aria-busy="false"]').waitFor();
  if (page.viewportSize().width <= 760) {
    await page.waitForFunction(() => {
      const sidebar = document.querySelector('.sidebar');
      return sidebar.getBoundingClientRect().right <= 0.5 && getComputedStyle(sidebar).visibility === 'hidden';
    });
  }
};
const refresh = async () => {
  await button('Refresh Manager').click();
  await page.locator('main[aria-busy="false"]').waitFor();
};
// Before anything is installed, setup runs in its own shell; its chapters return to the chooser.
const chooser = async () => {
  if (!(await page.locator('.setup-chapters').count())) return nav('Set Up Frameleaf');
  await page.locator('.setup-chapters').getByRole('button', { name: 'Choose How to Begin', exact: true }).click();
  await page.locator('main[aria-busy="false"]').waitFor();
};
const check = async (name, action) => {
  await action();
  assert.deepEqual(errors, [], name + ': browser errors');
  console.log('PASS ' + name);
};
const screenshot = async (name) => {
  if (process.env.MANAGER_SCREENSHOTS) {
    await mkdir(process.env.MANAGER_SCREENSHOTS, { recursive: true });
    await page.screenshot({ path: join(process.env.MANAGER_SCREENSHOTS, name + '.png') });
  }
};
try {
  await check('native first-run status directs setup to Desktop', async () => {
    const statusRoute = '**/manager-api/status';
    await page.route(statusRoute, (route) => route.fulfill({ json: { claimed: false, claimProofRequired: true } }));
    await page.goto(origin);
    await page.getByRole('heading', { name: 'Finish Setup in Frameleaf Desktop' }).waitFor({ timeout: 5000 });
    assert.equal(await button('Create administrator').count(), 0);
    assert.equal(await page.getByLabel('Password').count(), 0);
    await page.unroute(statusRoute);
  });
  await page.goto(origin);
  await check('full installed navigation, real counts, service states and themes', async () => {
    await page.getByRole('heading', { name: 'Family library', exact: true }).waitFor();
    assert.equal(await page.getByRole('navigation', { name: 'Manager' }).getByRole('button').count(), 9);
    assert.ok((await page.locator('.metric-grid').innerText()).includes('24,860'));
    await screenshot('overview-dark');
    await button('Toggle light or dark theme').click();
    await page.waitForTimeout(300); // the buttons fade to the light theme
    await screenshot('overview-light');
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
    await nav('Services');
    // FL-1407: an Unraid server set up from an earlier template is told the one change that turns External folders
    // on, and gets the folder picker once Manager sees /mnt. Other hosts see neither.
    const servicesWith = async (change) => {
      change();
      await page.reload();
      await page.locator('main[aria-busy="false"]').waitFor();
      await nav('Services');
    };
    assert.equal(await page.getByRole('heading', { name: 'External folders' }).count(), 0);
    await servicesWith(() => (dashboard.checkHost = 'unraid'));
    await page.getByText('Read Only - Slave', { exact: false }).waitFor();
    assert.equal(await mainButton('Add a folder…').count(), 0);
    await screenshot('services-external-folders-earlier-install');
    await servicesWith(() => (dashboard.externalFolders = { media: '/fixture/media', database: '/fixture/appdata', thumbs: null, backups: '/fixture/backup', manager: '/fixture/manager' }));
    await mainButton('Add a folder…').waitFor();
    assert.equal(await page.getByText('Read Only - Slave', { exact: false }).count(), 0);
    await servicesWith(() => {
      delete dashboard.checkHost;
      delete dashboard.externalFolders;
    });
    await mainButton('Logs').first().click();
    await page.getByText('password=[redacted]', { exact: false }).waitFor();
    // The newest lines are what an owner opens logs for.
    await page.waitForFunction(() => {
      const log = document.querySelector('pre.log');
      return log.scrollHeight > log.clientHeight && log.scrollTop + log.clientHeight >= log.scrollHeight - 2;
    });
    await page.getByRole('button', { name: 'Check connections' }).click();
    await page.getByText('Machine learning no answer (ECONNREFUSED)', { exact: true }).waitFor();
    assert.equal(await page.getByText('Problem', { exact: true }).count(), 1);
    await page.getByRole('button', { name: 'Check again' }).waitFor();
    assert.equal(
      await page.getByRole('link', { name: 'Post on the community ↗' }).getAttribute('href'),
      'https://frameleaf.app/help/community/c/bug-reports/9',
    );
    await screenshot('services-troubleshooting');
    expectedHttpErrors = 1;
    await page.getByRole('button', { name: 'Download report' }).click();
    await page.locator('#main').getByText('Manager sent an unexpected answer.', { exact: false }).waitFor();
    const report = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download report' }).click();
    assert.match((await report).suggestedFilename(), /^frameleaf-troubleshooting-\d{4}-\d{2}-\d{2}\.txt$/);
    await page.getByText('Report downloaded. Read it, then attach it to a post in Community › Bug reports.', { exact: true }).waitFor();
    assert.equal(requests.filter((r) => r.path === 'diagnostics-report').length, 2);
    await mainButton('Stop Frameleaf').click();
    assert.equal(await page.locator('dialog').isVisible(), true);
    await button('Cancel').click();
    // FL-1476: each service shows what was added to it and opens its tab on Containers.
    await page.locator('.service-extra').getByText('1 setting · 1 folder · 4 GB memory', { exact: true }).waitFor();
    await mainButton('Edit Frameleaf server settings').click();
    await page.getByRole('heading', { name: 'Containers', exact: true }).waitFor();
    assert.equal(await page.getByRole('tab', { selected: true }).innerText().then((t) => t.split('\n')[0].trim()), 'Frameleaf server');
    // Settings are pre-filled from the installed stack and listed by what they do.
    assert.equal(await page.locator('.cs-row').filter({ hasText: 'Time zone' }).locator('select').inputValue(), 'America/Toronto');
    assert.equal(await page.locator('.cs-folder input').first().inputValue(), '/old-archive');
    // Edit as text refuses Manager's own names line by line.
    await mainButton('Edit as text').click();
    await page.getByLabel('Settings as text').fill('TZ=UTC\nPOSTGRES_DB=nope');
    await page.getByText('Line 2: Manager sets POSTGRES_DB itself', { exact: false }).waitFor();
    await mainButton('Done').click();
    assert.equal(await page.getByLabel('Settings as text').isVisible(), true);
    await page.getByLabel('Settings as text').fill('TZ=UTC');
    await mainButton('Done').click();
    await page.locator('.cs-limits select').first().selectOption('');
    await screenshot('containers');
    const before = requests.length;
    await mainButton('Review and save…').click();
    const review = page.getByRole('dialog', { name: 'Save 2 changes?' });
    await review.getByText('America/Toronto → UTC', { exact: true }).waitFor();
    assert.equal(requests.length, before);
    await review.getByRole('button', { name: 'Save and restart' }).click();
    await page.getByRole('heading', { name: 'Applying container settings' }).waitFor();
    assert.deepEqual(requests.findLast((r) => r.path === 'container-settings').body.services['frameleaf-server'], {
      environment: { TZ: 'UTC' },
      mounts: [{ source: '/fixture/archive', target: '/old-archive', readOnly: true }],
    });
    await mainButton('Resume safely').click();
    await mainButton('Continue').click();
    await page.getByRole('heading', { name: 'Services', exact: true }).waitFor();
    await nav('Storage');
    const places = page.getByRole('list', { name: 'Where your library keeps its data' });
    assert.deepEqual(await places.getByRole('heading').allInnerTexts(), ['Photos and videos', 'Database', 'Thumbnails']);
    assert.ok((await places.innerText()).includes('86 GB used, with your photos and videos'));
    // FL-1324's low-space finding shows on the place whose drive it is.
    assert.ok((await places.getByRole('listitem').nth(1).innerText()).includes('Cache pool (NVMe SSD) · 180 GB free · Nearly full'));
    assert.ok(!(await places.getByRole('listitem').nth(0).innerText()).includes('Nearly full'));
    await screenshot('storage');
  });
  await check('installation switcher lists this server’s libraries and explains adding one', async () => {
    assert.match(await page.title(), /^Family library · Frameleaf Manager/);
    await button('Switch installation').click();
    const menu = page.getByRole('menu', { name: 'Frameleaf installations' });
    assert.equal(await menu.getByRole('menuitem').count(), 3);
    assert.equal(await menu.getByRole('menuitem', { name: /Studio archive/ }).getAttribute('href'), 'https://photos.example.test:2284');
    await screenshot('installation-switcher');
    await menu.getByRole('menuitem', { name: /Add installation/ }).click();
    await page.getByRole('heading', { name: 'Add Another Installation' }).waitFor();
    assert.ok((await page.locator('dialog').innerText()).includes('For example 2286'));
    await page.waitForTimeout(400); // dialog entrance animation
    await screenshot('add-installation');
    await button('Cancel').click();
  });
  await check('library move requires review and backup acknowledgement, then stops safely', async () => {
    await nav('Storage');
    await mainButton('Move…').first().click();
    await page.getByRole('dialog', { name: 'Choose a bigger drive' }).getByRole('button', { name: '/fixture/new-drive' }).click();
    const review = page.getByRole('dialog', { name: 'Move photos and videos' });
    await review.getByText('4 KB to copy').waitFor();
    await stopped(review.getByRole('button', { name: 'Move the library' }), BOX);
    await review.getByRole('checkbox', { name: /I have a separate backup/ }).check();
    await review.getByRole('button', { name: 'Move the library' }).click();
    await mainButton('Stop safely').waitFor();
    assert.equal(requests.findLast((r) => r.path === 'review-move').body.root, '/fixture/new-drive');
    await mainButton('Stop safely').click();
    await mainButton('Cancel safely').waitFor();
    assert.ok(requests.some((r) => r.path === 'stop-move'));
    dashboard.operations = [];
    await refresh();
  });
  await check('a review answered after its dialog closed never fills another move’s review', async () => {
    await nav('Storage');
    await mainButton('Choose another folder…').click();
    await page.getByRole('dialog', { name: 'Choose a folder for thumbnails' }).getByRole('button', { name: '/fixture/new-drive' }).click();
    const first = page.getByRole('dialog', { name: 'Change the thumbnails folder' });
    await first.getByText('Checking the folder…').waitFor();
    await first.getByRole('button', { name: 'Cancel' }).click();
    await mainButton('Move to Cache pool…').click();
    const review = page.getByRole('dialog', { name: 'Change the thumbnails folder' });
    await review.getByText('412,880 files · 86 GB to copy').waitFor();
    // The first folder's review arrives now; the open dialog keeps the folder it was opened for.
    await page.waitForTimeout(1800);
    assert.ok(requests.some((r) => r.path === 'review-thumbnail-move' && r.body.root === '/fixture/new-drive'));
    const text = await review.innerText();
    assert.ok(text.includes('412,880 files · 86 GB to copy') && text.includes('/fixture/appdata/frameleaf-thumbnails'));
    assert.ok(!text.includes('7 files') && !text.includes('/fixture/new-drive'));
    await review.getByRole('button', { name: 'Cancel' }).click();
  });
  await check('thumbnails move straight to the suggested drive, with the real file count in the review', async () => {
    await nav('Storage');
    await mainButton('Move to Cache pool…').click();
    const review = page.getByRole('dialog', { name: 'Change the thumbnails folder' });
    await review.getByText('412,880 files · 86 GB to copy').waitFor();
    assert.ok((await review.innerText()).includes('/fixture/appdata/frameleaf-thumbnails'));
    assert.equal(requests.findLast((r) => r.path === 'review-thumbnail-move').body.root, '/fixture/appdata/frameleaf-thumbnails');
    await screenshot('storage-move-thumbnails');
    expectedHttpErrors = 1;
    await review.getByRole('button', { name: 'Use this folder' }).click();
    await review.getByRole('alert').waitFor();
    // Trying again sends the same key, so Manager answers with the move it already started.
    await review.getByRole('button', { name: 'Use this folder' }).click();
    await page.getByRole('heading', { name: 'Moving thumbnails' }).waitFor();
    const starts = requests.filter((r) => r.path === 'move-thumbnails');
    assert.equal(starts.length, 2);
    assert.equal(starts[0].body.key, starts[1].body.key);
    const steps = await page.locator('ol.timeline li strong').allInnerTexts();
    assert.deepEqual(steps, ['Pause uploads and background work', 'Copy thumbnails', 'Check every file', 'Switch to the new folder', 'Start Frameleaf']);
    // A running thumbnail move can be stopped, then cancelled safely back to the original folder.
    await mainButton('Stop safely').click();
    await mainButton('Cancel safely').waitFor();
    assert.equal(requests.findLast((r) => r.path === 'stop-move').body.id, 'thumbnail-operation');
    dashboard.operations = [];
    await refresh();
  });
  await check('a missing thumbnail drive is named, checked again, and thumbnails can go back with the photos', async () => {
    // A thumbnails folder only Docker reaches is listed without a drive, in FL-1324's words.
    thumbnails = { path: '/fixture/imported/thumbs', own: true, missing: null, bytes: null, files: null };
    await nav('Storage');
    assert.ok(
      (await page.getByRole('list', { name: 'Where your library keeps its data' }).getByRole('listitem').nth(2).innerText()).includes(
        'Manager can’t check free space on this folder from here. Frameleaf still uses it as normal.',
      ),
    );
    thumbnails = { path: '/fixture/fast/thumbnails', own: true, missing: true, bytes: null, files: null };
    await nav('Overview');
    await nav('Storage');
    await page.getByRole('heading', { name: 'The thumbnail drive isn’t connected' }).waitFor();
    await mainButton('Check again').click();
    await mainButton('Check again').waitFor();
    assert.ok(requests.filter((r) => r.path === 'storage-usage').length >= 2);
    await screenshot('storage-thumbnails-missing');
    await mainButton('Put back with your photos…').click();
    const review = page.getByRole('dialog', { name: 'Put thumbnails back with your photos' });
    await review.getByText('412,880 thumbnails to make again').waitFor();
    assert.ok((await review.innerText()).includes('Your photos and videos are not touched.'));
    await review.getByRole('button', { name: 'Put back and rebuild' }).click();
    await page.getByRole('heading', { name: 'Putting thumbnails back with your photos' }).waitFor();
    assert.deepEqual(await page.locator('ol.timeline li strong').allInnerTexts(), ['Switch to your photos folder', 'Start Frameleaf', 'Queue new thumbnails']);
    thumbnails = { path: '/fixture/media/thumbs', own: false, missing: false, bytes: 86 * GB, files: 412880 };
    dashboard.operations = [];
    await refresh();
  });
  await check('backups, protected downloads and installed restore review', async () => {
    // A container setting left invalid on Containers never blocks a restore, which sends none.
    await nav('Containers');
    await mainButton('Edit as text').click();
    await page.getByLabel('Settings as text').fill('POSTGRES_DB=nope');
    await nav('Recovery Points');
    await page.getByText('Last recovery point', { exact: true }).waitFor();
    await mainButton('Export key').click();
    await page.getByLabel('Current Manager password').fill('fixture proof password');
    const download = page.waitForEvent('download');
    await button('Download').click();
    await download;
    assert.ok(requests.some((r) => r.path === 'backup-key' && r.body.password === 'fixture proof password'));
    await mainButton('Restore…').click();
    await mainButton('Choose a recovery point').click();
    await mainButton('Check this server').click();
    await page.getByRole('heading', { name: '1 thing to fix before restoring' }).waitFor();
    await page.getByRole('heading', { name: 'The thumbnails drive isn’t connected' }).waitFor();
    await mainButton('Keep thumbnails with your photos').click();
    await page.getByRole('heading', { name: 'This server is ready' }).waitFor();
    assert.equal(requests.findLast((r) => r.path === 'review-restore').body.thumbnailFallback, true);
    await mainButton('Review restore').click();
    await page.getByText('Thumbnails go back in the photos folder', { exact: true }).waitFor();
    // Another recovery point's missing thumbnails folder is checked again, never kept with the photos unasked.
    snapshots = [snapshot, { id: 'e'.repeat(64), time: '2026-10-06T02:00:00Z' }];
    await nav('Recovery Points');
    await mainButton('Restore…').first().click();
    await mainButton('Choose a recovery point').click();
    await page.getByRole('radio').last().check();
    await mainButton('Check this server').click();
    await page.getByRole('heading', { name: 'The thumbnails drive isn’t connected' }).waitFor();
    assert.equal(requests.findLast((r) => r.path === 'review-restore').body.thumbnailFallback, undefined);
    await mainButton('Keep thumbnails with your photos').click();
    await page.getByRole('heading', { name: 'This server is ready' }).waitFor();
    await mainButton('Back').click();
    await page.getByRole('radio').first().check();
    await mainButton('Check this server').click();
    await page.getByRole('heading', { name: 'The thumbnails drive isn’t connected' }).waitFor();
    assert.equal(requests.findLast((r) => r.path === 'review-restore').body.thumbnailFallback, undefined);
    snapshots = [snapshot];
    await mainButton('Keep thumbnails with your photos').click();
    await mainButton('Review restore').click();
    await stopped(mainButton('Restore database'), BOX);
    await page.getByRole('checkbox').check();
    assert.equal(await mainButton('Restore database').isEnabled(), true);
    await screenshot('restore-review');
    assert.equal(await page.locator('.nav-item.active > span').first().innerText(), 'Recovery Points');
  });
  await check('a problem the library check found after the update leads with going back, on Updates and Overview', async () => {
    // FL-973 with FL-954: the server's library check after the update found a drive away and fewer photos.
    dashboard.rollback = {
      from: installation.release,
      to: 'frameleaf-v3.1.9',
      updatedAt: Date.now() - 86_400_000,
      until: Date.now() + 13 * 86_400_000,
      check: {
        state: 'attention',
        findings: [
          { reason: 'drive-missing', path: '/mnt/disks/usb', name: 'Photos 2018–2020 (USB)', before: 3648, after: null },
          { reason: 'photos-fewer', path: null, name: null, before: 12000, after: 8352 },
        ],
      },
    };
    await nav('Updates');
    const card = page.locator('section.up-back');
    await card.getByText('Something looks different since the update', { exact: true }).waitFor();
    const text = await card.innerText();
    assert.ok(text.includes('3,648 photos and videos aren’t showing and “Photos 2018–2020 (USB)” can’t be reached.'), text);
    assert.ok(text.includes('Check that the drive is connected first'), text);
    assert.ok(!/immich/i.test(text));
    assert.equal(await card.getByRole('button', { name: 'Go back to 3.1.9…' }).isVisible(), true);
    await screenshot('rollback-offer-check-failed');
    await nav('Overview');
    await page.getByText('Something looks different since the update', { exact: true }).first().waitFor();
    dashboard.rollback = null;
  });
  await check('going back to the version before the last update reviews what is undone and asks to type go back', async () => {
    // FL-973: offered for 14 days after an update.
    dashboard.rollback = { from: installation.release, to: 'frameleaf-v3.1.9', updatedAt: Date.now() - 86_400_000, until: Date.now() + 13 * 86_400_000 };
    await nav('Updates');
    await page.getByText('Go back to 3.1.9', { exact: true }).waitFor();
    await screenshot('rollback-offer');
    await mainButton('Go back to 3.1.9…').click();
    const sheet = page.locator('dialog.rollback-sheet');
    await sheet.getByRole('heading', { name: 'Go back to Frameleaf 3.1.9?' }).waitFor();
    const text = await sheet.innerText();
    assert.ok(text.includes('6 photos and videos uploaded since the update'), text);
    assert.ok(text.includes('2 albums made and 1 name given to a face since the update'), text);
    assert.ok(!/immich/i.test(text));
    const go = sheet.getByRole('button', { name: 'Go back to 3.1.9', exact: true });
    await stopped(go, 'Type “go back” to continue.');
    await page.waitForTimeout(500); // the sheet's opening animation
    await screenshot('rollback-review');
    await sheet.getByRole('textbox').fill('go back');
    assert.equal(await go.isEnabled(), true);
    await go.click();
    await page.getByText('Put back the database from before the update').first().waitFor();
    assert.ok(requests.some((r) => r.path === 'rollback' && r.body.id === '019aa111-1111-7111-8111-111111111120'));
    await screenshot('rollback-running');
    dashboard.operations = [];
  });
  await check('eligible update notes, confirmation, interrupted operation, resume and activity', async () => {
    await nav('Updates');
    // FL-1476: the ready version leads, with its notes as text and the steps installing it takes.
    await page.getByRole('heading', { name: '3.2.1-1 is ready', exact: true }).waitFor();
    assert.equal(await page.locator('.nav-badge').innerText(), '1');
    const notes = await page.locator('main .up-notes').innerText();
    assert.ok(notes.includes('<script>never execute</script>') && notes.includes('Full Changelog: compare'));
    assert.ok(!notes.includes('<!--') && !notes.includes('**'));
    assert.equal(await page.locator('.up-steps li').count(), 4);
    await mainButton('Review this update').click();
    // FL-1870: the checked update opens straight in its confirmation, which lists what was checked.
    await page.getByRole('heading', { name: 'Install Frameleaf 3.2.1-1?', exact: true }).waitFor();
    assert.equal(requests.findLast((r) => r.path === 'review-update').body.tag, 'frameleaf-v3.2.1-1');
    await page.locator('dialog').getByText('A recovery point is made first', { exact: true }).waitFor();
    await page.locator('dialog').getByRole('button', { name: 'Install update', exact: true }).click();
    await mainButton('Resume safely').waitFor();
    assert.equal(await page.locator('.nav-item.active > span').first().innerText(), 'Updates');
    assert.equal(await page.getByRole('progressbar').getAttribute('value'), '0');
    await screenshot('interrupted-update');
    await mainButton('Resume safely').click();
    await mainButton('Continue').waitFor();
    await mainButton('Continue').click();
    await nav('Activity');
    await mainButton('Details').click();
    await mainButton('Continue').click();
    installation.release = 'frameleaf-v3.2.1-1';
    await refresh();
    await nav('Overview');
    await page.getByRole('heading', { name: 'Up to date', exact: true }).waitFor();
    assert.equal(await page.locator('.nav-badge').count(), 0);
    installation.release = 'frameleaf-v3.2.0-1';
  });
  await check('administrator errors clear password, editing and recovery procedure', async () => {
    await nav('Manager Settings');
    await mainButton('Edit account').click();
    failCredential = true;
    expectedHttpErrors = 1;
    await page.getByLabel('Current Manager password').fill('wrong password');
    await button('Save account').click();
    await page.locator('dialog').getByRole('alert').waitFor();
    assert.equal(await page.getByLabel('Current Manager password').inputValue(), '');
    failCredential = false;
    await page.getByLabel('Administrator name').fill('Changed owner');
    await page.getByLabel('Current Manager password').fill('fixture proof password');
    await button('Save account').click();
    await page.getByRole('button', { name: 'Local administrator menu' }).waitFor();
    assert.equal(dashboard.administrator.name, 'Changed owner');
    await mainButton('View procedure').click();
    await page.getByText('Keep the existing state folder', { exact: true }).waitFor();
    await button('Done').click();
    await mainButton('Export').click();
    await page.getByLabel('Current Manager password').fill('fixture proof password');
    const download = page.waitForEvent('download');
    await button('Download').click();
    await download;
  });
  await check('onboarding local profile, official QR/downloads and authoritative Finish gate', async () => {
    await nav('Overview');
    await mainButton('Continue setup').click();
    await page.getByLabel('First name').fill('Test');
    await page.getByLabel('Email address').fill('test@example.test');
    await mainButton('Continue without a Cloud account').click();
    await page.getByRole('heading', { name: 'Your Whole Library. In Your Pocket.' }).waitFor();
    assert.equal(await page.locator('.download-qr').count(), 2);
    await screenshot('downloads');
    await mainButton('Continue to library preparation').click();
    await stopped(mainButton('Finish setup'), 'Still waiting for the library: ', 'Still waiting for a phone to finish.');
    // An owner who would rather not wait can always skip; the server just runs.
    assert.equal(await mainButton('Skip and let the server run').isEnabled(), true);
    await screenshot('library-preparation');
    dashboard.librarySetup = { phase: 'complete', rescanComplete: true, verificationPassed: true, canFinish: true };
    await refresh();
    await mainButton('Finish setup').click();
    await mainButton('Open overview').waitFor();
    assert.equal(dashboard.onboardingFinished, true);
  });
  // Rendering fixtures only: no source discovery, capture or migration qualification is implied.
  await check('one source-configuration panel renders all ten families without PostgreSQL-specific fields', async () => {
    dashboard.installation = null;
    dashboard.operations = [];
    dashboard.onboardingFinished = false;
    await refresh();
    for (const [product, title] of [
      ['Immich', 'PostgreSQL 19'],
      ['PhotoPrism', 'MariaDB 11.4'],
      ['LibrePhotos', 'SQLite snapshot'],
      ['Photoview', 'SQLite snapshot'],
      ['Piwigo', 'MySQL 8'],
      ['Lychee', 'SQLite snapshot'],
      ['PiGallery2', 'SQLite snapshot'],
      ['Ente Photos', 'Decrypted staging export'],
      ['Nextcloud Photos / Memories', 'Decrypted staging export'],
      ['Synology Photos', 'Private exporter bundle'],
    ]) {
      sources = [{
        ...source, product, postgres: undefined, database: undefined,
        configuration: [{ icon: 'folder', title, detail: 'Synthetic setup summary' }],
      }];
      await chooser();
      await mainButton('Review import').click();
      await page.getByRole('heading', { name: `Review Your ${product} Installation`, exact: true }).waitFor();
      await page.getByText(title, { exact: true }).waitFor();
      assert.deepEqual(errors, [], product + ': configuration rendering');
    }
    sources = [source];
  });
  await check('Noodle Gallery review shows what comes across, what stays behind, and stops at a release it cannot read', async () => {
    // FL-1742: counted in the running source by Manager, in the FL-894 design.
    const gallery = {
      readable: true,
      counts: { spaces: 4, members: 11, memberships: 18, spacePhotos: 6120, people: 23, favourites: 1284, pets: 3 },
      spaces: [{ name: 'Family', members: 5, photos: 3410 }, { name: 'Soccer team', members: 6, photos: 250 }],
      notImported: ['albums linked to Spaces', 'user groups', 'video trims'],
    };
    dashboard.installation = null;
    dashboard.operations = [];
    dashboard.onboardingFinished = false;
    sources = [{ ...source, version: 'v5.11.1', gallery }];
    await refresh();
    await chooser();
    await page.getByRole('heading', { name: 'Bring your Noodle Gallery library Beta' }).waitFor();
    await mainButton('Review import').click();
    await page.getByRole('heading', { name: 'What Noodle Gallery adds Beta' }).waitFor();
    assert.match(await page.locator('.setup-eyebrow').innerText(), /^Import from Noodle Gallery · Step 1 of/iu);
    assert.deepEqual(await page.locator('.gip-carried li').evaluateAll((items) => items.map((item) => item.innerText.replaceAll('\n', ' | '))), [
      '4 | Spaces | 11 members · 6,120 photos across Spaces',
      '23 | People named in Spaces | Their names stay on each Space’s photos',
      '3 | Pets | Named pets, with the photos they are in',
      '1,284 | Favourites on shared photos | Everyone keeps their own, on shared photos too',
    ]);
    assert.equal(await page.locator('.gip-spaces li').first().isVisible(), false);
    await page.locator('.gip-spaces summary').click();
    assert.deepEqual(await page.locator('.gip-spaces li strong').allInnerTexts(), ['Family', 'Soccer team']);
    await page.getByText('And 2 more. Each Space becomes a shared space in Frameleaf', { exact: false }).waitFor();
    assert.deepEqual(await page.locator('.gip-behind strong').allInnerTexts(), ['Albums and libraries linked to a Space', 'User groups', 'Edits made in Gallery']);
    assert.equal(await page.getByText('Some Noodle Gallery features stay behind').count(), 0);
    await screenshot('import-gallery-review');
    assert.equal(await mainButton('Review library & settings').isDisabled(), false);
    // A Gallery with nothing of its own.
    sources = [{ ...source, version: 'v5.11.1', gallery: { readable: true, counts: Object.fromEntries(Object.keys(gallery.counts).map((name) => [name, 0])), spaces: [], notImported: [] } }];
    await chooser();
    await mainButton('Review import').click();
    await page.getByText('Nothing extra to bring', { exact: true }).waitFor();
    assert.equal(await page.locator('.gip-carried, .gip-behind').count(), 0);
    // A release the importer refuses: the import cannot go on until Gallery is updated and checked again.
    sources = [{ ...source, version: 'v5.9.0', gallery: { ...gallery, readable: false } }];
    await chooser();
    await mainButton('Review import').click();
    await page.getByRole('heading', { name: 'Manager can’t read this Noodle Gallery release yet' }).waitFor();
    await page.getByText('Release v5.9.0 stores its library in a way Manager doesn’t know.', { exact: false }).waitFor();
    await stopped(mainButton('Review library & settings'), 'Manager can’t read this release yet');
    await screenshot('import-gallery-unreadable');
    sources = [{ ...source, version: 'v5.11.1', gallery }];
    await mainButton('Check again').click();
    await page.getByRole('heading', { name: 'What Noodle Gallery adds Beta' }).waitFor();
    assert.equal(await mainButton('Review library & settings').isDisabled(), false);
    // Without counts (a source Manager could not count) the earlier notice still says what stays behind.
    sources = [source];
    await chooser();
    await mainButton('Review import').click();
    await page.getByText('Some Noodle Gallery features stay behind', { exact: true }).waitFor();
    await page.getByText('Manager couldn’t count what Noodle Gallery adds. It will check the release before anything is stopped', { exact: false }).waitFor();
    // After the import: what the importer reported, with a part it could not read.
    dashboard.installation = installation;
    dashboard.importedGallery = { counts: { ...gallery.counts, pets: null }, notImported: [...gallery.notImported, 'pets'] };
    await refresh();
    await nav('Overview');
    await mainButton('Continue setup').click();
    // Setup resumes where it stopped; "Your server is ready" is its first page.
    while (!(await page.getByRole('heading', { name: 'Your Import Is in Frameleaf' }).count())) await mainButton('Back').click();
    await page.getByText('Came across from Noodle Gallery', { exact: true }).waitFor();
    await page.getByText('Your accounts, albums, Spaces and settings are in Frameleaf.', { exact: false }).waitFor();
    assert.deepEqual((await page.locator('.gip-chips li').allInnerTexts()).map((text) => text.replaceAll(/\s+/gu, ' ')), ['4 Spaces', '23 People found in Gallery’s Spaces', '1,284 Favourites on shared photos']);
    await page.getByText('Pets could not be read, so they were left out.', { exact: true }).waitFor();
    await page.getByText('Nothing was deleted at the source. Your Noodle Gallery database is kept, stopped, for recovery.', { exact: true }).waitFor();
    await screenshot('import-gallery-done');
    delete dashboard.importedGallery;
    dashboard.installation = null;
    sources = [source];
    await refresh();
  });
  await check('single and multiple source import, backup reuse, missing backup and refused source', async () => {
    dashboard.installation = null;
    dashboard.operations = [];
    dashboard.onboardingFinished = false;
    await refresh();
    await chooser();
    await mainButton('Review import').click();
    await page.getByRole('heading', { name: 'Review your Noodle Gallery installation' }).waitFor();
    assert.doesNotMatch(await page.locator('main').innerText(), /Immich/u);
    await mainButton('Review library & settings').click();
    await page.getByRole('heading', { name: 'Your Library, in the Same Place' }).waitFor();
    assert.equal(await page.locator('.setup-chapters ul li').count(), 4);
    await page.getByRole('checkbox', { name: /reviewed the mappings/ }).check();
    await page.getByLabel('Library name', { exact: true }).fill('Family library');
    await page.getByRole('checkbox', { name: 'Docker or Unraid', exact: false }).check();
    await mainButton('Check this server').click();
    await page.getByRole('heading', { name: 'This server is ready' }).waitFor();
    await screenshot('import-checks');
    await mainButton('Review the switch').click();
    await page.getByText('Preflight passed', { exact: true }).waitFor();
    assert.doesNotMatch(await page.locator('main').innerText(), /Immich/u);
    await stopped(mainButton('Start import'), BOX);
    await page.getByRole('checkbox').check();
    await screenshot('import-cutover');
    await chooser();
    backupAction = 'create';
    sources = [source, { ...source, id: 'e'.repeat(64), project: 'another-library' }];
    await mainButton('Review import').click();
    await page.getByRole('heading', { name: 'Choose a Photo Installation' }).waitFor();
    assert.equal(await page.getByRole('radio').count(), 2);
    await page.getByRole('radio').last().check();
    await mainButton('Review library & settings').click();
    await page.getByRole('heading', { name: 'Your Library, in the Same Place' }).waitFor();
    assert.equal(await page.locator('.setup-chapters ul li').count(), 5);
    await page.getByRole('checkbox', { name: /reviewed the mappings/ }).check();
    await page.getByRole('checkbox', { name: 'Docker or Unraid', exact: false }).check();
    await mainButton('Review database backup').click();
    await page.getByRole('heading', { name: 'Back Up the Source Database' }).waitFor();
    sources = [{ ...source, settings: ['forkOnly', 'oauth'], unsupportedSettings: ['forkOnly'] }];
    await chooser();
    await mainButton('Review import').click();
    await mainButton('Review library & settings').click();
    await page.getByText('Settings require review', { exact: true }).waitFor();
    const editor = page.getByLabel('Settings JSON');
    await page.waitForFunction(() => document.querySelector('.settings-editor')?.value.includes('forkOnly'));
    assert.match(await editor.inputValue(), /\[unchanged\]/);
    await page.getByRole('checkbox', { name: /reviewed the mappings/ }).check();
    await page.getByRole('checkbox', { name: 'Docker or Unraid', exact: false }).check();
    await stopped(page.locator('.wizard-footer .button.primary'), 'Remove or rename the settings Frameleaf doesn’t recognize');
    await editor.fill('{"oauth":{"clientSecret":"[unchanged]"}}');
    await mainButton('Save settings').click();
    await page.getByText('Advanced settings · edited').waitFor();
    assert.equal(await page.getByText('Settings require review', { exact: true }).count(), 0);
    assert.equal(await page.locator('.wizard-footer .button.primary').isDisabled(), false);
    await editor.fill('{oops');
    await mainButton('Save settings').click();
    await page.getByText('Settings must be a JSON object', { exact: false }).first().waitFor();
    await page.getByLabel('Settings JSON').scrollIntoViewIfNeeded();
    await screenshot('import-advanced-settings');
    sources = [];
    refused = [{ code: 'unsupported_source' }];
    await chooser();
    await mainButton('Find installations').click();
    await page.getByText('(unsupported_source)').waitFor();
    assert.equal(await mainButton('Review import').count(), 0);
  });
  await check('new library native validation, configuration checks and reviewed install', async () => {
    await mainButton('Set up Frameleaf').click();
    await page.getByLabel(/^Media location/).selectOption('/fixture/media');
    // A detected GPU is named and turns machine learning on by default.
    await page.getByText('Intel GPU', { exact: true }).waitFor();
    assert.equal(await page.getByRole('checkbox', { name: 'Enable' }).isChecked(), true);
    if (process.env.MANAGER_SCREENSHOTS)
      await page
        .locator('section.card', { has: page.getByRole('heading', { name: 'Processing' }) })
        .screenshot({ path: join(process.env.MANAGER_SCREENSHOTS, 'install-processing.png') });
    // A second library on the same server starts on a free port and names the ports already in use.
    assert.equal(await page.getByLabel('Frameleaf port').inputValue(), '2286');
    await page.getByText('Studio archive uses port 2285.', { exact: false }).waitFor();
    if (process.env.MANAGER_SCREENSHOTS)
      await page
        .locator('section.card', { has: page.getByRole('heading', { name: 'Storage and Access' }) })
        .screenshot({ path: join(process.env.MANAGER_SCREENSHOTS, 'install-port.png') });
    await page.getByRole('checkbox', { name: 'Docker or Unraid', exact: false }).check();
    await page.getByLabel('Frameleaf port').fill('12');
    const count = requests.filter((r) => r.path === 'review').length;
    await mainButton('Check this server').click();
    assert.equal(requests.filter((r) => r.path === 'review').length, count);
    await page.getByLabel('Frameleaf port').fill('2283');
    // Advanced container settings reach the review as structured overrides; a bad line keeps the review local.
    await page.getByText('Advanced Container Settings', { exact: true }).click();
    const serverEnvironment = page.getByLabel('Environment variables').first();
    await serverEnvironment.fill('TZ=America/Toronto\nDB_PASSWORD=nope');
    await page.getByLabel('Memory limit').first().fill('4g');
    await mainButton('Check this server').click();
    await page.getByText('DB_PASSWORD is set by Manager', { exact: true }).waitFor();
    assert.equal(requests.filter((r) => r.path === 'review').length, count);
    await serverEnvironment.fill('TZ=America/Toronto');
    await screenshot('install-advanced');
    // FL-1317: every problem at once, problems first; a fix in place checks again.
    const twoProblems = [
      { id: 'docker', status: 'ok', facts: { version: '28.4' } },
      { id: 'media', status: 'ok', facts: { free: 3 * 1024 ** 4 } },
      { id: 'database', status: 'problem', code: 'insufficient_database_space' },
      { id: 'backups', status: 'ok', facts: { free: 3 * 1024 ** 4 } },
      { id: 'port', status: 'problem', code: 'port_in_use', facts: { port: 2283, free: 2287 } },
    ];
    reviewProblems = twoProblems;
    await mainButton('Check this server').click();
    // The slow server check shows it is still working.
    await page.getByRole('heading', { name: 'Checking this server' }).waitFor();
    assert.equal(await mainButton('Checking…').getAttribute('aria-busy'), 'true');
    await page.getByRole('heading', { name: '2 things to fix before installing' }).waitFor();
    assert.deepEqual(await page.locator('.check-issue h2').allInnerTexts(), ['Not enough room in the database folder', 'Port 2283 is in use']);
    assert.equal(await mainButton('Review installation').count(), 0);
    await mainButton('Check again').waitFor();
    await screenshot('install-checks-problems');
    // A recheck that can't finish returns to the step before the checks, never a Checking… screen with no way out.
    reviewFails = true;
    await mainButton('Check again').click();
    await page.getByRole('heading', { name: 'Give Your Library a Home' }).waitFor();
    assert.equal(await mainButton('Check this server').isEnabled(), true);
    reviewProblems = twoProblems;
    await mainButton('Check this server').click();
    await page.getByRole('heading', { name: '2 things to fix before installing' }).waitFor();
    await mainButton('Use port 2287').click();
    await page.getByRole('heading', { name: 'This server is ready' }).waitFor();
    assert.equal(requests.findLast((r) => r.path === 'review').body.port, 2287);
    // FL-1318: Docker's storage and downloads block; memory and Unraid's Docker tab are worth knowing. Problems first.
    await mainButton('Back').click();
    reviewProblems = [
      { id: 'docker', status: 'ok', facts: { version: '28.4' } },
      { id: 'room', status: 'problem', code: 'insufficient_docker_space', facts: { needed: 8 * 1024 ** 3, free: 3.1 * 1024 ** 3 } },
      { id: 'media', status: 'ok', facts: { free: 3 * 1024 ** 4 } },
      { id: 'port', status: 'ok', facts: { port: 2287 } },
      { id: 'downloads', status: 'problem', code: 'download_host_unreachable', detail: 'docker.io' },
      { id: 'memory', status: 'warning', code: 'low_memory', facts: { bytes: 4 * 1024 ** 3, ml: true } },
      { id: 'unraid', status: 'warning', code: 'dockerman_templates_unmapped' },
    ];
    await mainButton('Check this server').click();
    await page.getByRole('heading', { name: '2 things to fix before installing' }).waitFor();
    assert.deepEqual(await page.locator('.check-issue h2').allInnerTexts(), [
      'Not enough room in Docker’s storage',
      'Manager can’t reach Frameleaf’s downloads',
      'This server has 4 GB of memory',
      'Frameleaf won’t be editable from Unraid’s Docker tab',
    ]);
    await page.getByText('Frameleaf needs about 8 GB there, and only 3.1 GB is free.', { exact: true }).waitFor();
    await page.getByText('Raise Docker vDisk size to at least 40 GB, then turn Docker back on.', { exact: true }).waitFor();
    await screenshot('install-checks-host');
    // Turning off faces and smart search checks again without machine learning.
    await mainButton('Turn off faces and smart search').click();
    await page.getByRole('heading', { name: 'This server is ready' }).waitFor();
    assert.equal(requests.findLast((r) => r.path === 'review').body.ml, false);
    await mainButton('Back').click();
    await page.locator('.list-row', { hasText: 'Face recognition and smart search' }).locator('input[type=checkbox]').check({ force: true });
    await mainButton('Check this server').click();
    await page.getByRole('heading', { name: 'This server is ready' }).waitFor();
    assert.match(await page.locator('.check-fine li', { hasText: 'Room for Frameleaf' }).innerText(), /8 GB needed · 31 GB free/);
    await mainButton('Review installation').click();
    await screenshot('install-review');
    await page.getByText('On · Intel GPU', { exact: true }).waitFor();
    await page.getByText('1 variable · 4g memory', { exact: true }).waitFor();
    assert.equal(requests.findLast((r) => r.path === 'review').body.ml, true);
    assert.deepEqual(requests.findLast((r) => r.path === 'review').body.services, {
      'frameleaf-server': { environment: { TZ: 'America/Toronto' }, mounts: [], memory: '4g' },
    });
    await mainButton('Install Frameleaf').click();
    await mainButton('Resume safely').waitFor();
    assert.ok(requests.findLast((r) => r.path === 'install').body.key);
  });
  await check('narrow layouts, mobile navigation, focus and sign out', async () => {
    dashboard.operations = [];
    dashboard.installation = installation;
    await refresh();
    for (const width of [390, 768, 1024]) {
      await page.setViewportSize({ width, height: 844 });
      const menu = button('Toggle navigation');
      if (await menu.isVisible()) {
        await menu.click();
        await page.getByRole('navigation', { name: 'Manager' }).waitFor({ state: 'visible' });
        assert.equal(await menu.getAttribute('aria-expanded'), 'true');
      }
      await nav('Overview');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'H1');
      if (width <= 760) assert.equal(await menu.getAttribute('aria-expanded'), 'false');
      await screenshot('overview-' + width);
    }
    await button('Dismiss notification').click();
    await page.locator('#toast.visible').waitFor({ state: 'hidden' });
    await button('Local administrator menu').click();
    await page.getByRole('menu', { name: 'Local administrator' }).getByRole('menuitem', { name: 'Sign out', exact: true }).click();
    await mainButton('Sign in').waitFor();
  });
  await check('signing in shows Overview, never setup, when the server state is slow to load', async () => {
    // The dashboard answer fails once: the sign-in form stays until the installation is known.
    failDashboard = true;
    expectedHttpErrors++;
    await page.getByLabel('Password').fill('correct horse battery staple');
    await mainButton('Sign in').click();
    await page.getByRole('alert').waitFor();
    assert.equal(await page.getByRole('heading', { name: 'Choose How to Begin' }).count(), 0);
    await mainButton('Sign in').waitFor();
    await page.getByLabel('Password').fill('correct horse battery staple');
    await mainButton('Sign in').click();
    await page.getByText('at a glance').waitFor();
    assert.equal(await page.getByRole('heading', { name: 'Choose How to Begin' }).count(), 0);
  });
  await check('a session that ended says so in plain words on the sign-in page', async () => {
    answers.set('dashboard', () => {
      throw Error('sign_in_required');
    });
    await page.getByRole('banner').getByRole('button', { name: /^Refresh/ }).click();
    await mainButton('Sign in').waitFor();
    assert.match(await page.locator('main').getByRole('alert').innerText(), /Your session ended\. Sign in again to carry on\./);
    answers.delete('dashboard');
    await page.getByLabel('Password').fill('correct horse battery staple');
    await mainButton('Sign in').click();
    await page.getByText('at a glance').waitFor();
    assert.equal(await page.getByRole('alert').count(), 0);
  });
  await check('a captured library can approve only its current review while awaiting approval', async () => {
    dashboard.installation = null;
    dashboard.operations = [];
    sources = [source];
    refused = [];
    backupAction = 'reuse';
    commonReview = {
      id: '31e3b62f-d324-42fb-9010-6a4c8299e888',
      approvalToken: '61257d33-1ab0-40ba-8bc9-73400fd14fa0',
      downtime: 'The source stays stopped during import.',
      recovery: 'Manager verifies the original files before starting Frameleaf.',
      commonImport: {
        source: 'photoprism', version: 'fixture', requiresBootstrap: false, requiredMediaBytes: 4096,
        summary: { assets: 2, albums: 1, owners: 1, preservationDifferences: 1 },
      },
    };
    await page.goto(origin);
    await mainButton('Review import').click();
    await mainButton('Review library & settings').click();
    await page.getByRole('checkbox', { name: /reviewed the mappings/ }).check();
    await page.getByLabel('Library name', { exact: true }).fill('Captured library');
    await page.getByRole('checkbox', { name: 'Docker or Unraid', exact: false }).check();
    await mainButton('Check this server').click();
    await page.getByRole('heading', { name: 'Review Library Import', exact: true }).waitFor();
    const capture = { id: commonReview.id, kind: 'import', state: 'awaiting-review', completed: [], canCancel: true };
    dashboard.operations = [{ ...capture, id: 'another-capture' }];
    await refresh();
    await page.getByRole('checkbox', { name: 'I’ve reviewed the transfer and recovery information.' }).check();
    assert.equal(await mainButton('Start import').isDisabled(), true);
    dashboard.operations = [capture];
    await refresh();
    assert.equal(await mainButton('Start import').isEnabled(), true);
    await mainButton('Start import').click();
    await mainButton('Resume safely').waitFor();
    const approval = requests.findLast((r) => r.path === 'install').body;
    assert.equal(approval.reviewId, commonReview.id);
    assert.equal(approval.approvalToken, commonReview.approvalToken);
    commonReview = null;
  });
  await check('another photo app: Beta picker, untested notice, losses and accounts gate the review, prepare reaches Start import', async () => {
    dashboard.installation = null;
    dashboard.operations = [];
    commonReview = null;
    sources = [source];
    refused = [];
    photoAppSources = [
      { container: 'f'.repeat(64), kind: 'lychee', name: 'lychee', version: '5.0.0', database: 'sqlite', importable: true },
      { container: '9'.repeat(64), kind: 'nextcloud', name: 'nextcloud', version: '30.0.1', database: 'mysql', importable: false, reason: 'database_unsupported' },
    ];
    photoAppInspection = {
      format: 'frameleaf-library-import-inspection',
      source: { kind: 'lychee', version: '5.0.0' },
      tested: false,
      testedVersion: '6.6.0',
      summary: { owners: 2, assets: 3, albums: 1, files: 3, bytes: String(3 * 1024 ** 2) },
      owners: [
        { sourceId: '1', name: 'Ann', email: 'ann@example.test', assets: 2, restrictions: [] },
        { sourceId: '2', name: 'Bo', email: null, assets: 1, restrictions: ['second-factor-required'] },
      ],
      losses: [{ code: 'LYCHEE_TITLE_ARCHIVED', count: 2 }, { code: 'SOURCE_VERSION_UNTESTED', count: 1 }],
    };
    await page.goto(origin);
    // Offered beside the Immich-family import, for everyone, marked Beta.
    await mainButton('Review import').waitFor();
    const picker = page.locator('section.photo-apps');
    await picker.getByRole('heading', { name: 'Import from Another Photo App' }).waitFor();
    assert.equal(await picker.locator('.badge.warning').innerText(), 'Beta');
    assert.match(await picker.innerText(), /Imports from other apps are new/u);
    assert.match(await picker.innerText(), /Version 5\.0\.0 · SQLite/u);
    const nextcloud = picker.locator('.radio-card', { hasText: 'Nextcloud' });
    assert.equal(await nextcloud.getByRole('radio').isDisabled(), true);
    assert.match(await nextcloud.innerText(), /Nextcloud on MySQL isn't supported yet\./u);
    assert.ok(await nextcloud.evaluate((node) => node.classList.contains('unavailable')));
    assert.equal(await picker.getByRole('radio').first().isChecked(), true);
    assert.doesNotMatch(await picker.innerText(), /fence|snapshot|manifest/iu);
    await screenshot('photo-app-picker');
    // Choosing an app explains that it stops, then captures it with an idempotency key.
    await mainButton('Import from Lychee').click();
    await page.getByRole('heading', { name: 'Stop Lychee for the import?' }).waitFor();
    await page.locator('dialog').getByRole('button', { name: 'Stop Lychee and continue', exact: true }).click();
    await page.getByRole('heading', { name: 'Bringing your library to Frameleaf' }).waitFor();
    const capture = requests.findLast((r) => r.path === 'photo-app-capture').body;
    assert.equal(capture.container, 'f'.repeat(64));
    assert.ok(capture.key);
    await page.locator('ol.timeline').getByText('Stop the app and read its library', { exact: true }).waitFor();
    Object.assign(dashboard.operations[0], { state: 'awaiting-review', step: null, completed: ['capture-common-source'], canCancel: true });
    await refresh();
    await mainButton('Review what comes across').click();
    assert.equal(requests.findLast((r) => r.path === 'photo-app-inspect').body.operationId, dashboard.operations[0].id);
    // Untested version: a clear notice, nothing else until the owner chooses to continue.
    await page.getByRole('heading', { name: 'Review your Lychee library' }).waitFor();
    await page.getByText(
      "Lychee 5.0.0 hasn't been tested. Photos and albums should come across; anything that can’t will be listed. For best results, upgrade Lychee to 6.6.0 first.",
      { exact: true },
    ).waitFor();
    assert.equal(await mainButton('Check and review import').count(), 0);
    assert.equal(await mainButton('Cancel import').count(), 2);
    await screenshot('photo-app-untested');
    await mainButton('Continue anyway').click();
    const reviewButton = mainButton('Check and review import');
    await page.getByText('Photo titles won’t come across. Descriptions do.', { exact: true }).waitFor();
    await page.getByText('2 affected', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('Email for Ann').inputValue(), 'ann@example.test');
    await page.getByText('This account uses two-step sign-in in Lychee.', { exact: true }).waitFor();
    await page.getByLabel(/^Media location/).selectOption('/fixture/media');
    await page.getByRole('checkbox', { name: 'Docker or Unraid', exact: false }).check();
    await stopped(reviewButton, BOX, 'Check the box to import this account.', 'Fix this email address to continue.');
    await page.getByRole('checkbox', { name: 'I understand these details won’t come across to Frameleaf.' }).check();
    await page.getByText('Enter an email address for this account.', { exact: true }).waitFor();
    await stopped(reviewButton, 'Check the box to import this account.', 'Fix this email address to continue.');
    await page.getByLabel('Email for Bo').fill('ANN@example.test');
    await page.getByText('Each account needs its own email address.', { exact: true }).first().waitFor();
    await stopped(reviewButton, 'Fix this email address to continue.', 'Fix this email address to continue.', 'Check the box to import this account.');
    await page.getByLabel('Email for Bo').fill('not-an-email');
    await page.getByText('Enter a valid email address, like name@example.com.', { exact: true }).waitFor();
    await page.getByLabel('Email for Bo').fill('bo@example.test');
    await stopped(reviewButton, 'Check the box to import this account.');
    await page.getByRole('checkbox', { name: 'Import Bo’s account anyway' }).check();
    assert.equal(await reviewButton.isEnabled(), true);
    assert.doesNotMatch(await page.locator('main').innerText(), /fence|snapshot|manifest|loss code|LYCHEE_/iu);
    await screenshot('photo-app-review');
    // A cancel prompt can be dismissed without losing the review.
    await page.locator('.wizard-footer').getByRole('button', { name: 'Cancel import', exact: true }).click();
    await page.getByRole('heading', { name: 'Cancel This Import?' }).waitFor();
    await button('Keep import').click();
    assert.equal(requests.filter((r) => r.path === 'photo-app-cancel').length, 0);
    await reviewButton.click();
    const prepare = requests.findLast((r) => r.path === 'photo-app-prepare').body;
    assert.equal(prepare.operationId, dashboard.operations[0].id);
    assert.deepEqual(prepare.owners, [
      { sourceId: '1', email: 'ann@example.test' },
      { sourceId: '2', email: 'bo@example.test', acknowledgeRestrictions: true },
    ]);
    assert.deepEqual(prepare.approvedLossCodes, ['LYCHEE_TITLE_ARCHIVED', 'SOURCE_VERSION_UNTESTED']);
    assert.equal(prepare.review.mediaPath, '/fixture/media');
    assert.equal(prepare.review.tag, 'frameleaf-v3.2.1-1');
    assert.equal(prepare.review.port, 2283);
    // The prepared review is the same card every common import uses.
    await page.getByRole('heading', { name: 'Review Library Import', exact: true }).waitFor();
    await page.locator('main .badge', { hasText: 'Lychee 5.0.0' }).waitFor();
    await stopped(mainButton('Start import'), BOX);
    await page.getByRole('checkbox', { name: 'I’ve reviewed the transfer and recovery information.' }).check();
    await screenshot('photo-app-start');
    await mainButton('Start import').click();
    await mainButton('Resume safely').waitFor();
    const approval = requests.findLast((r) => r.path === 'install').body;
    assert.equal(approval.reviewId, prepare.operationId);
    assert.equal(approval.approvalToken, '0d9b8c1e-2f3a-4b5c-8d7e-6f5a4b3c2d1e');
  });
  await check('cancelling a captured photo-app import restarts the app', async () => {
    dashboard.operations = [{
      id: '5e4d3c2b-1a09-4f8e-9d7c-6b5a4f3e2d1c', kind: 'import', state: 'awaiting-review', step: null,
      completed: ['capture-common-source'], error: null, createdAt: Date.now(), canCancel: true,
      photoApp: { kind: 'lychee', name: 'Lychee' },
    }];
    await page.goto(origin);
    await mainButton('Review what comes across').waitFor();
    await mainButton('Cancel import').click();
    await page.locator('dialog').getByRole('button', { name: 'Cancel import', exact: true }).click();
    await page.getByRole('heading', { name: 'Choose How to Begin' }).waitFor();
    assert.equal(requests.findLast((r) => r.path === 'photo-app-cancel').body.operationId, '5e4d3c2b-1a09-4f8e-9d7c-6b5a4f3e2d1c');
    await page.getByText('is starting again.', { exact: false }).waitFor();
    photoAppSources = [];
  });
  await check('Ente Photos: the export-folder card explains the steps, then reads the folder into the same review', async () => {
    dashboard.installation = null;
    dashboard.operations = [];
    commonReview = null;
    photoAppSources = [];
    photoAppInspection = {
      format: 'frameleaf-library-import-inspection',
      source: { kind: 'ente', version: 'ente-cli' },
      tested: true,
      testedVersion: 'ente-cli-v0.4.2',
      summary: { owners: 1, assets: 5, albums: 3, files: 5, bytes: '6436' },
      owners: [{ sourceId: '1580559962386438', name: 'Ente account 1580559962386438', email: null, assets: 5, restrictions: [] }],
      losses: [{ code: 'ENTE_SHARED_FILE_NOT_IMPORTED', count: 2 }, { code: 'ENTE_SOURCE_METADATA_ARCHIVED', count: 1 }],
    };
    await page.goto(origin);
    const picker = page.locator('section.photo-apps');
    // Always offered, even with no other photo app on this server; nothing is chosen for the owner.
    await picker.getByRole('heading', { name: 'Import from Another Photo App' }).waitFor();
    const ente = picker.getByRole('radio', { name: /Ente Photos/u });
    assert.equal(await ente.isChecked(), false);
    await ente.check();
    await picker.getByText('ente photos export ente-export', { exact: true }).waitFor();
    await picker.getByText('ente photos file list --all --json > ente-export/ente-files.json', { exact: true }).waitFor();
    assert.match(await picker.innerText(), /never asks for your Ente password/u);
    assert.match(await picker.innerText(), /inside \/fixture\/media or \/fixture\/new-drive/u);
    assert.equal(await picker.getByRole('button', { name: /^Copy: /u }).count(), 2);
    const next = picker.getByRole('button', { name: 'Continue', exact: true });
    await stopped(next, 'Enter the folder that holds your export.');
    assert.doesNotMatch(await picker.innerText(), /fence|snapshot|manifest/iu);
    await screenshot('ente-steps');
    // A folder Manager can't reach says what to do, in words.
    await picker.getByRole('textbox', { name: /^Folder path/u }).fill('/elsewhere/ente-export');
    expectedHttpErrors = 1;
    await next.click();
    await page.getByRole('alert').getByText(/Manager can’t reach that folder\./u).waitFor();
    await picker.getByRole('textbox', { name: /^Folder path/u }).fill('/fixture/media/ente-export');
    await next.click();
    const folder = requests.findLast((r) => r.path === 'photo-app-folder').body;
    assert.equal(folder.kind, 'ente');
    assert.equal(folder.path, '/fixture/media/ente-export');
    assert.ok(folder.key);
    assert.equal(requests.filter((r) => r.path === 'photo-app-capture' && r.body.container === undefined).length, 0);
    await page.locator('ol.timeline').getByText('Read the export folder', { exact: true }).waitFor();
    Object.assign(dashboard.operations[0], { state: 'awaiting-review', step: null, completed: ['capture-common-source'], canCancel: true });
    await refresh();
    await page.getByText('Manager has read your export folder. Review what comes across before anything is imported.', { exact: true }).waitFor();
    await mainButton('Review what comes across').click();
    await page.getByRole('heading', { name: 'Review your Ente Photos library' }).waitFor();
    await page.getByText('Manager only reads your export folder and never changes it. Your Ente account isn’t touched.', { exact: true }).waitFor();
    await page.getByText('Photos and videos other people shared with you stay in their library. Only your own come across.', { exact: true }).waitFor();
    await page.locator('main .badge', { hasText: /^Ente Photos$/u }).waitFor();
    assert.equal(await page.getByLabel('Email for Ente account 1580559962386438').inputValue(), '');
    assert.doesNotMatch(await page.locator('main').innerText(), /ENTE_|ente-cli|stays stopped|fence|snapshot|manifest/iu);
    await screenshot('ente-review');
    await page.locator('.wizard-footer').getByRole('button', { name: 'Cancel import', exact: true }).click();
    await page.locator('dialog').getByText('Manager discards what it read. Nothing is imported, and your export folder stays as it is.', { exact: true }).waitFor();
    await page.locator('dialog').getByRole('button', { name: 'Cancel import', exact: true }).click();
    await page.getByText('Import cancelled. Your export folder is unchanged.', { exact: true }).waitFor();
    assert.equal(requests.findLast((r) => r.path === 'photo-app-cancel').body.operationId, '3b2a1c0d-9e8f-4a7b-8c6d-5e4f3a2b1c0d');
  });
  await check('FL-1321 Storage step: drive hints, the suggested database drive, Thumbnails choice and the one-press fix', async () => {
    const GB = 1024 ** 3;
    const cache = { path: '/mnt/cache', name: 'Cache pool', label: 'Cache pool (NVMe SSD)', kind: 'nvme', speed: 'fast', freeBytes: 180 * GB, base: '/mnt/cache/appdata' };
    const array = { path: '/mnt/user', name: 'Hard drive array', label: 'Hard drive array', kind: 'hdd', speed: 'slow', freeBytes: 2150 * GB, base: '/mnt/user' };
    driveReport = {
      drives: [cache, array],
      database: { status: 'found', drive: cache, title: 'Suggested: Cache pool (NVMe SSD)', reason: 'It has 180 GB free, and the database needs about 20 GB. Browsing and search read it constantly, so an SSD or NVMe drive makes them noticeably faster.', folder: '/mnt/cache/appdata/frameleaf-databases' },
      thumbs: { status: 'found', drive: cache, title: 'Suggested: Cache pool (NVMe SSD)', reason: 'It has 160 GB free after the database, and thumbnails need about 50 GB. The timeline loads hundreds of small images at once, so large libraries scroll faster from an SSD or NVMe drive.', folder: '/mnt/cache/appdata/frameleaf-thumbnails' },
    };
    const beforeDatabase = okChecks().findIndex((check) => check.id === 'database');
    storageChecks = (body) => [
      ...okChecks().slice(0, beforeDatabase),
      body.databaseRoot.startsWith('/mnt/user/')
        ? { id: 'database', status: 'warning', code: 'database_on_hard_drives', facts: { drive: 'Hard drive array', free: 2150 * GB, suggestion: '/mnt/cache/appdata/frameleaf-databases', suggestedDrive: 'Cache pool (NVMe SSD)', suggestedName: 'Cache pool', reason: driveReport.database.reason } }
        : { id: 'database', status: 'ok', facts: { drive: 'Cache pool (NVMe SSD)', free: 180 * GB } },
      body.thumbnailsPath ? { id: 'thumbnails', status: 'ok', facts: { path: body.thumbnailsPath, drive: 'Cache pool (NVMe SSD)', free: 180 * GB } } : { id: 'thumbnails', status: 'ok', facts: { withPhotos: true } },
      ...okChecks().slice(beforeDatabase + 1),
    ];
    const saved = { installation: dashboard.installation, folderSetup: dashboard.folderSetup };
    dashboard.installation = null;
    dashboard.folderSetup = {
      media: '/mnt/user/frameleaf-photos',
      database: '/mnt/user/appdata/frameleaf-databases',
      thumbs: null,
      backups: '/mnt/user/appdata/frameleaf-backups',
      manager: '/mnt/user/appdata/frameleaf-manager',
      fastDatabase: true,
    };
    try {
      await page.reload();
      await page.locator('main[aria-busy="false"]').waitFor();
      await mainButton('Set up Frameleaf').click();
      await page.getByRole('heading', { name: 'Give Your Library a Home' }).waitFor();
      // The step shows at once; the drive report fills in the hints and the suggested database folder when it arrives.
      await page.getByText('Cache pool (NVMe SSD) · 180 GB free').first().waitFor();
      // A new Unraid library: photos on the array, the database straight on the suggested fast pool.
      assert.equal(await page.getByLabel('Photos and videos').inputValue(), '/mnt/user/frameleaf-photos');
      assert.equal(await page.getByLabel('Database', { exact: true }).inputValue(), '/mnt/cache/appdata/frameleaf-databases');
      await page.getByText('Hard drive array · 2.1 TB free').first().waitFor();
      await page.getByText('Cache pool (NVMe SSD) · 180 GB free').first().waitFor();
      // Picking another folder brings back the one-press way to the suggestion.
      await page.getByLabel('Database', { exact: true }).fill('/mnt/user/appdata/frameleaf-databases');
      await mainButton('Use Cache pool').first().click();
      assert.equal(await page.getByLabel('Database', { exact: true }).inputValue(), '/mnt/cache/appdata/frameleaf-databases');
      // Thumbnails stay with the photos unless chosen; the faster drive opens its folder filled with the suggestion.
      assert.equal(await page.getByRole('radio', { name: /With your photos/ }).isChecked(), true);
      assert.equal(await page.getByLabel('Thumbnails folder').count(), 0);
      await page.getByText('On a faster drive', { exact: true }).click();
      assert.equal(await page.getByLabel('Thumbnails folder').inputValue(), '/mnt/cache/appdata/frameleaf-thumbnails');
      await screenshot('storage-step');
      // The checks warn about hard drives only because a faster drive is there, and fix it in one press.
      await page.getByLabel('Database', { exact: true }).fill('/mnt/user/appdata/frameleaf-databases');
      await mainButton('Check this server').click();
      await page.getByRole('heading', { name: 'The database is on hard drives' }).waitFor();
      assert.equal(requests.findLast((r) => r.path === 'review').body.thumbnailsPath, '/mnt/cache/appdata/frameleaf-thumbnails');
      await mainButton('Use Cache pool').click();
      await page.getByRole('heading', { name: 'This server is ready' }).waitFor();
      assert.equal(await page.getByRole('heading', { name: 'The database is on hard drives' }).count(), 0);
      assert.equal(requests.findLast((r) => r.path === 'review').body.databaseRoot, '/mnt/cache/appdata/frameleaf-databases');
      await page.locator('.check-fine li', { hasText: 'Thumbnails' }).getByText('Cache pool (NVMe SSD) · 180 GB free').waitFor();
      await mainButton('Review installation').click();
      await page.locator('.list-row', { hasText: 'Thumbnails' }).getByText('/mnt/cache/appdata/frameleaf-thumbnails').waitFor();
      // A drive report that answers after setup has moved on changes nothing that was checked.
      let release;
      drivesGate = new Promise((done) => (release = done));
      await page.locator('.wizard-footer').getByRole('button', { name: 'Back', exact: true }).click();
      await page.locator('.wizard-footer').getByRole('button', { name: 'Back', exact: true }).click();
      await chooser();
      await mainButton('Set up Frameleaf').click();
      await page.getByRole('heading', { name: 'Give Your Library a Home' }).waitFor();
      assert.equal(await page.getByText('Cache pool (NVMe SSD) · 180 GB free').count(), 0, 'no hints until the report arrives');
      // The default folder is the one a report would replace, so it shows whether a late answer still could.
      await page.getByLabel('Database', { exact: true }).fill('/mnt/user/appdata/frameleaf-databases');
      await mainButton('Check this server').click();
      await page.getByRole('heading', { name: 'This server is ready' }).waitFor();
      const checked = requests.findLast((r) => r.path === 'review').body.databaseRoot;
      assert.equal(checked, '/mnt/user/appdata/frameleaf-databases');
      // The held drives request is already out; let it answer, then let the page handle the answer before looking.
      assert.ok(requests.some((r) => r.path === 'drives'), 'the drive report was requested');
      const answered = page.waitForResponse((response) => response.url().endsWith('/manager-api/drives'));
      release();
      drivesGate = null;
      await (await answered).finished();
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => setTimeout(done, 0))));
      await mainButton('Review installation').click();
      await page.locator('.list-row', { hasText: /^\s*Database/ }).getByText(checked).waitFor();
      assert.equal(requests.findLast((r) => r.path === 'review').body.databaseRoot, checked);
    } finally {
      Object.assign(dashboard, saved);
      driveReport = storageChecks = null;
    }
  });
  await check('what Manager could not read is said so, and is never saved over', async () => {
    dashboard.installation = installation;
    dashboard.onboardingFinished = true;
    dashboard.operations = [];
    const fail = () => {
      throw Error('docker_unavailable');
    };
    dashboard.externalFolders = { media: '/fixture/media', database: '/fixture/appdata', thumbs: null, backups: '/fixture/backup', manager: '/fixture/manager' };
    answers.set('releases', fail);
    await page.goto(origin);
    await page.getByRole('navigation', { name: 'Manager' }).getByRole('button', { name: 'Services', exact: true }).waitFor();
    dashboard.autoUpdate = true;
    await refresh();
    await page.getByText('Manager installs updates by itself.').waitFor();
    await nav('Updates');
    await page.getByRole('heading', { name: 'Couldn’t check for updates' }).waitFor();
    assert.equal(await page.getByText('You’re on the latest version').count(), 0);
    answers.delete('releases');
    await mainButton('Check now').click();
    await page.getByRole('heading', { name: '3.2.1-1 is ready' }).waitFor();

    answers.set('container-settings', fail);
    await nav('Services');
    await page.getByText('Manager couldn’t read the stored settings, so they can’t be changed yet.').waitFor();
    assert.equal(await mainButton('Add a folder…').count(), 0);
    await mainButton('Edit Frameleaf server settings').click();
    await page.getByText('Couldn’t load the container settings').waitFor();
    answers.delete('container-settings');
    await mainButton('Try again').click();
    await page.getByText('Couldn’t load the container settings').waitFor({ state: 'detached' });
    // A mistake on another container's tab: Review and save… goes there and names it.
    await page.getByRole('tab', { name: /^Machine learning/ }).click();
    await mainButton('Edit as text').click();
    await page.getByRole('textbox', { name: 'Settings as text' }).fill('MACHINE_LEARNING_WORKERS=abc');
    await mainButton('Done').click();
    await page.getByRole('tab', { name: /^Database/ }).click();
    await stopped(mainButton('Review and save…'), 'Fix “Workers” in Machine learning before saving.');
    assert.equal(await page.getByRole('tab', { name: /^Machine learning/ }).getAttribute('aria-selected'), 'true');
    await page.getByRole('textbox', { name: 'Workers' }).fill('2');
    await page.locator('.missed-note').waitFor({ state: 'detached' });
    await mainButton('Review and save…').click();
    await page.locator('dialog[open]').waitFor();
    await page.keyboard.press('Escape');
    await mainButton('Discard').click();
    // A folder that was typed but not opened yet.
    answers.set('folders', () => ({ path: '/fixture', parent: null, folders: [], truncated: false }));
    await mainButton('Add a folder…').click();
    await page.getByText('No folders inside this one.').waitFor();
    await page.getByRole('textbox', { name: 'Folder path' }).fill('/fixture/other');
    await stopped(button('Use this folder'), 'Press Open to go to this folder first.');
    await button('Cancel').click();
    answers.delete('folders');
    await nav('Services');
    await mainButton('Add a folder…').waitFor();
    delete dashboard.externalFolders;
  });
  await check('Server Backup keeps its place when Manager stops answering, and shows only the chosen backup', async () => {
    const at = Date.now();
    const settings = { folders: ['/fixture/docs'], exclusions: [], schedule: { time: '02:00', stop: null }, limitMbps: null, retention: { keepLast: 3, keepDays: 90, keepMonthly: 12 } };
    const view = {
      state: 'on', cloud: { state: 'linked', account: { label: 'Alex', email: 'alex@example.test' }, locationId: 'one' }, settings, key: { saved: true, savedAt: at },
      folders: [{ kind: 'folder', path: '/fixture/docs', files: 2, bytes: 10 }], running: null,
      last: { state: 'done', at, error: null, completeAt: at, problems: 3 }, check: null, next: at, runs: [],
      snapshots: [{ key: 'new', time: at }, { key: 'old', time: at - 5 * 86_400_000 }],
    };
    const fail = () => {
      throw Error('docker_unavailable');
    };
    answers.set('server-backup', () => view);
    answers.set('server-backup-cloud-purge', () => ({ purge: null }));
    answers.set('server-backup-cloud-usage', () => ({ bytesCurrent: 1, allowanceBytes: 10 }));
    await page.goto(origin + '/?ws=backup');
    await page.getByText('3 files couldn’t be read and aren’t in this backup.').waitFor();
    await page.locator('.ws-item small:not(.sr-only)', { hasText: 'Needs a look' }).waitFor();
    // One poll without an answer leaves the page, and its polling, in place.
    answers.set('server-backup', fail);
    await page.waitForResponse((response) => response.url().endsWith('/server-backup') && response.status() === 502, { timeout: 20_000 });
    answers.set('server-backup', () => view);
    await page.waitForResponse((response) => response.url().endsWith('/server-backup') && response.ok(), { timeout: 20_000 });
    await page.locator('.ws-item small:not(.sr-only)', { hasText: 'Needs a look' }).waitFor();

    // A folder Manager refuses doesn't stay in the list.
    answers.set('server-backup-settings', fail);
    answers.set('folders', () => ({ path: '/fixture/refused', parent: '/fixture', folders: [], truncated: false }));
    await nav('Folders');
    await mainButton('Add a folder…').click();
    await button('Use this folder').click();
    await page.getByRole('alert').first().waitFor();
    assert.equal(await page.getByText('/fixture/refused', { exact: true }).count(), 0);

    // A warning about deletion stays until Manager confirms the backups are kept.
    answers.set('server-backup-cloud-purge', () => ({ purge: { status: 'held', holdUntil: '2027-01-20T00:00:00Z', cancellable: true } }));
    answers.set('server-backup-keep', fail);
    await page.goto(origin + '/?ws=backup');
    await nav('Settings');
    await mainButton('Keep my backups').click();
    await page.locator('main[aria-busy="false"]').waitFor();
    await mainButton('Keep my backups').waitFor();

    // One asked for in Frameleaf Cloud waits while Server Backup is on: Overview, the switch and the side panel say so.
    const held = { status: 'held', requestedBy: 'owner', holdUntil: '2027-01-20T00:00:00Z', cancellable: true };
    const overview = async (purge) => {
      answers.set('server-backup-cloud-purge', purge);
      await nav('Folders');
      const asked = page.waitForResponse((response) => response.url().endsWith('/server-backup-cloud-purge'));
      await nav('Overview');
      await asked;
      await page.waitForTimeout(200);
    };
    const status = page.locator('.inspector dl > div', { hasText: 'Status' }).locator('dd');
    const warning = page.locator('main .notice.warning', { hasText: 'backups will be deleted on' });
    await overview(() => ({ purge: held }));
    await warning.filter({ hasText: 'You asked for them to be deleted. Backups have stopped. Restores still work until then.' }).waitFor();
    assert.equal(await status.innerText(), 'Backups stopped');
    await page.locator('.ws-item small:not(.sr-only)', { hasText: 'Needs a look' }).waitFor();
    assert.equal(await page.locator('main').getByText('Next backup').count(), 0);
    // One that can't be stopped, or wasn't asked for, offers and claims neither.
    await overview(() => ({ purge: { ...held, requestedBy: 'cancellation', cancellable: false } }));
    await warning.waitFor();
    assert.equal(await page.getByText('You asked for them').count(), 0);
    assert.equal(await mainButton('Keep my backups').count(), 0);
    await overview(() => ({ purge: { ...held, status: 'purging', cancellable: false } }));
    await page.locator('main .notice.warning', { hasText: 'It can’t be stopped now.' }).waitFor();
    // Not readable: nothing new is said.
    await overview(fail);
    assert.equal(await warning.count(), 0);
    assert.equal(await page.getByText('It can’t be stopped now.').count(), 0);
    assert.equal(await status.innerText(), 'On');
    await overview(() => ({ purge: held }));
    answers.set('server-backup-keep', () => ({ ...view, purge: null }));
    await mainButton('Keep my backups').click();
    await warning.waitFor({ state: 'detached' });
    assert.equal(await status.innerText(), 'On');

    // A backup that can't be opened is asked for once, then on request.
    answers.set('server-backup-browse', fail);
    await nav('Restore');
    await page.getByText('This backup couldn’t be opened.').waitFor();
    const asked = () => requests.filter((r) => r.path === 'server-backup-browse').length;
    const before = asked();
    await page.waitForTimeout(1000);
    assert.equal(asked(), before, 'a failed browse is not repeated by itself');
    // The newest backup answers late, after the older one was chosen.
    let release;
    const gate = new Promise((done) => (release = done));
    const entry = (name) => ({ entries: [{ name, type: 'file', bytes: 1, modified: at }] });
    answers.set('server-backup-browse', async (body) => {
      if (body.snapshot === 'new') await gate;
      return entry(body.snapshot + '.txt');
    });
    await mainButton('Try again').click();
    await page.getByLabel('Backup date').selectOption('old');
    release();
    await page.getByText('old.txt').first().waitFor();
    assert.equal(await page.getByText('new.txt').count(), 0);
    answers.clear();
  });
  await check('every Server Backup step that can’t go on says why, and goes on once it can', async () => {
    const at = Date.now();
    const settings = { folders: [], exclusions: [], schedule: { time: '02:00', stop: null }, limitMbps: null, retention: { keepLast: 3, keepDays: 90, keepMonthly: 12 } };
    const account = { label: 'Alex', email: 'alex@example.test' };
    const view = (more = {}) => ({
      state: 'off', cloud: { state: 'linked', account, locationId: null }, settings, key: { saved: false, savedAt: null },
      folders: [], running: null, last: null, check: null, next: null, runs: [], snapshots: [], ...more,
    });
    const fail = () => {
      throw Error('cloud_unavailable');
    };
    const note = page.locator('.missed-note');
    const show = async (value, where = '') => {
      answers.set('server-backup', () => value);
      await page.goto(origin + '/?ws=backup' + where);
    };
    answers.set('server-backup-cloud-purge', () => ({ purge: null }));
    answers.set('server-backup-cloud-usage', () => ({ bytesCurrent: 1, allowanceBytes: 10 }));
    answers.set('server-backup-restored-settings', () => ({ restored: null }));

    // Connect: no code approved yet.
    answers.set('server-backup-cloud-link', () => view({ cloud: { state: 'linking', account: null, code: { approveAt: 'https://frameleaf.test/link', userCode: 'ABCD-EFGH', intervalSec: 60 } } }));
    await show(view({ cloud: { state: 'unlinked', account: null } }));
    await mainButton('Set up Server Backup').click();
    await page.getByText('ABCD-EFGH').waitFor();
    await stopped(mainButton('Continue'), 'Approve the code to continue.');

    // Connect: the places can't be loaded, then they can.
    answers.set('server-backup-cloud-locations', fail);
    await show(view());
    await mainButton('Set up Server Backup').click();
    await page.getByText('Couldn’t load where backups can be stored').waitFor();
    await stopped(mainButton('Continue'), 'Manager couldn’t load where backups can be stored.');
    await screenshot('server-backup-no-places');
    answers.set('server-backup-cloud-locations', () => ({ locations: [{ locationId: 'one', city: 'Toronto', country: 'Canada' }, { locationId: 'two', city: 'Ashburn', country: 'United States' }] }));
    await mainButton('Try again').click();
    await note.waitFor({ state: 'detached' });
    answers.set('server-backup-cloud-location', () => view({ cloud: { state: 'linked', account, locationId: 'one' } }));
    await mainButton('Continue').click();

    // Folders: the message goes when a folder is picked, not only when something is typed.
    await stopped(mainButton('Continue'), 'Add at least one folder to protect.');
    answers.set('folders', () => ({ path: '/fixture/docs', parent: '/fixture', folders: [], truncated: false }));
    await mainButton('Add a folder…').click();
    await button('Use this folder').click();
    await note.waitFor({ state: 'detached' });

    // The key has to be saved.
    answers.set('server-backup-first-key', () => ({ code: 'FLRK-FIXTURE' }));
    await mainButton('Continue').click();
    await page.getByText('FLRK-FIXTURE').waitFor();
    await stopped(mainButton('Continue'), BOX);
    await page.getByRole('checkbox').check();
    await note.waitFor({ state: 'detached' });
    await mainButton('Continue').click();
    await mainButton('Start first backup').waitFor();

    // Another server's backups: which server, then its key.
    const linked = { state: 'linked', account, locationId: 'one' };
    answers.set('server-backup-cloud-machines', () => ({ machines: [] }));
    await show(view({ cloud: linked }));
    await mainButton('Restore this server from a backup you already have').click();
    await page.getByText('No other server in this account has backups in Frameleaf Cloud.').waitFor();
    await stopped(mainButton('Ask to restore from it'), 'Choose a server first.');
    answers.set('server-backup-cloud-machines', () => ({ machines: [{ instanceId: 'old-server', name: 'basement-nas', lastBackupAt: at }] }));
    await show(view({ cloud: linked }));
    await mainButton('Restore this server from a backup you already have').click();
    await page.getByRole('radio').check(); // the only server is already chosen
    answers.set('server-backup-cloud-takeover', () => view({ cloud: { ...linked, takeover: true } }));
    answers.set('server-backup-cloud-takeover-check', () => ({ ...view({ cloud: linked }), takeover: 'approved' }));
    await mainButton('Ask to restore from it').click();
    await mainButton('Open the backups').waitFor({ timeout: 20_000 });
    await stopped(mainButton('Open the backups'), 'Enter the recovery key.');

    // The whole server, then single files.
    const stored = view({ cloud: linked, key: { saved: true, savedAt: at }, snapshots: [{ key: 'new', time: at }] });
    answers.set('server-backup-adopt-key', () => stored);
    answers.set('server-backup', () => stored);
    answers.set('server-backup-contents', () => ({ folders: [{ kind: 'folder', path: '/fixture/docs', files: 2, bytes: 10, reachable: true }] }));
    answers.set('server-backup-browse', () => ({ entries: [{ name: 'letter.txt', type: 'file', bytes: 1, modified: at }] }));
    await page.getByRole('textbox', { name: 'Recovery key' }).fill('FLRK-FIXTURE');
    await note.waitFor({ state: 'detached' });
    await mainButton('Open the backups').click();
    await page.getByRole('checkbox', { name: 'Restore /fixture/docs' }).uncheck();
    await stopped(page.locator('main').getByRole('button', { name: /^Restore \d/ }), 'Choose at least one folder to restore.');
    await page.getByRole('checkbox', { name: 'Restore /fixture/docs' }).check();
    await note.waitFor({ state: 'detached' });
    await mainButton('Choose individual files instead').click();
    await page.getByText('letter.txt').waitFor();
    await stopped(mainButton('Restore…'), 'Choose a file or folder to restore.');
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), 'Select letter.txt');

    // The locked copy of the key: everything the form refuses at once, then the two that differ.
    await show({ ...stored, state: 'on', settings: { ...settings, folders: ['/fixture/docs'] } });
    await nav('Recovery Key');
    await page.getByRole('checkbox', { name: 'Keep a locked copy in Frameleaf Cloud' }).click({ force: true });
    const save = page.locator('main form').filter({ hasText: 'The same passphrase again' }).locator('button.primary');
    await stopped(save, 'Choose a passphrase of at least 12 characters.', 'Enter the same passphrase again.', 'Enter your Manager password.');
    const secrets = page.locator('main form').filter({ hasText: 'The same passphrase again' }).locator('input');
    await secrets.nth(0).fill('a long passphrase');
    await secrets.nth(1).fill('another passphrase');
    await secrets.nth(2).fill('manager password');
    await stopped(save, 'Fix this to continue.');
    answers.clear();
  });
  assert.deepEqual(errors, []);
  console.log('All Manager browser checks passed.');
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
