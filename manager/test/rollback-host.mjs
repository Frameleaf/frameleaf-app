// FL-973 end to end: install the release before the newest, update to the newest, add photos and an album, then go
// back with Manager and check that the previous release serves the library as it was just before the update.
// Runs on a simulated host: one privileged docker:dind container with its own volumes, so the shared Docker
// engine's containers are never seen, stopped or touched by Manager.
//   HOST_KIND      unraid (default: Unraid layout, Manager as the Unraid template renders it) or docker (a plain Linux
//                  Docker host with a data pool at /mnt/tank, Manager given /mnt, as on TrueNAS or any Linux server)
//   MANAGER_IMAGE  Manager image on the outer engine (default frameleaf-manager:rollback-qa; build it with
//                  `docker build -f manager/Dockerfile -t frameleaf-manager:rollback-qa .`)
//   FROM_TAG / TO_TAG  releases to install and update to (default: the second newest and the newest Manager offers)
//   KEEP=1         leave the simulated host running for inspection
// Never run against a real server: everything here is created and removed by this script.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const KIND = process.env.HOST_KIND ?? 'unraid';
if (!['unraid', 'docker'].includes(KIND)) throw new Error(`HOST_KIND must be unraid or docker, not ${KIND}`);
const HOST = `fl-rollback-qa-${KIND}`;
const VOLUMES = [`${HOST}-docker`, `${HOST}-data`, `${HOST}-boot`];
const MANAGER_PORT = KIND === 'unraid' ? 22382 : 22482;
const APP_PORT = MANAGER_PORT + 1;
const MANAGER_IMAGE = process.env.MANAGER_IMAGE ?? 'frameleaf-manager:rollback-qa';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
// Where the host keeps everything Manager is given: Unraid's share tree, or one broad folder on a Linux host.
// Manager refuses a folder directly in a broad folder (/mnt/tank is a whole pool), so the Linux host has a pool too.
const BASE = KIND === 'unraid' ? '/mnt/user' : '/mnt/tank';
const STATE = KIND === 'unraid' ? `${BASE}/appdata/frameleaf-manager` : `${BASE}/frameleaf/manager`;
const FOLDERS = {
  media: `${BASE}/photos`,
  database: KIND === 'unraid' ? `${BASE}/appdata/frameleaf-databases` : `${BASE}/frameleaf/databases`,
  /** Chosen in setup on Unraid; a Linux host uses Manager's default beside its own folder. */
  backups: `${BASE}/appdata/frameleaf-backups`,
};
const report = { kind: KIND, startedAt: new Date().toISOString(), refusals: [], steps: [] };
const log = (...args) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...args);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const docker = (args, input) =>
  execFileSync('docker', args, { encoding: 'utf8', input, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'], maxBuffer: 1 << 26 });
/** Shell on the simulated host. */
const host = (script) => docker(['exec', '-i', HOST, 'sh', '-euc', script]);
const sh = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`;

async function step(name, work) {
  log(`▶ ${name}`);
  const started = Date.now();
  try {
    const result = await work();
    report.steps.push({ name, seconds: Math.round((Date.now() - started) / 1000), ok: true });
    return result;
  } catch (error) {
    report.steps.push({ name, seconds: Math.round((Date.now() - started) / 1000), ok: false, error: String(error?.message ?? error) });
    throw error;
  }
}
async function until(what, check, seconds = 300) {
  for (let i = 0; i < seconds; i += 2) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      if (error.fatal) throw error;
    }
    await sleep(2000);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A tiny distinct PNG per index (stdlib only). */
function png(seed) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const size = 64, row = Buffer.alloc(1 + size * 3);
  for (let x = 0; x < size; x++) row.set([(seed * 37) & 255, (seed * 11 + x) & 255, (255 - seed * 23) & 255], 1 + x * 3);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: size }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Frameleaf's own API through the host's published port. */
async function app(path, { token, method, body, form } = {}) {
  const response = await fetch(`http://127.0.0.1:${APP_PORT}/api/${path}`, {
    method: method ?? (body || form ? 'POST' : 'GET'),
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: form ?? (body ? JSON.stringify(body) : undefined),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method ?? 'POST/GET'} /api/${path} → ${response.status} ${text.slice(0, 500)}`);
  return text ? JSON.parse(text) : null;
}
let session = {};
/** Manager's API through the host's published port, with the Host header a browser on the LAN would send. */
function manager(path, body) {
  return new Promise((resolve, reject) => {
    const request = https.request(
      `https://127.0.0.1:${MANAGER_PORT}/manager-api/${path}`,
      {
        rejectUnauthorized: false,
        method: body ? 'POST' : 'GET',
        headers: {
          Host: 'tower.local:2282',
          Origin: 'https://tower.local:2282',
          'Content-Type': 'application/json',
          ...(session.cookie ? { Cookie: session.cookie, 'X-CSRF-Token': session.csrf } : {}),
        },
      },
      (response) => {
        let text = '';
        response.on('data', (c) => (text += c));
        response.on('end', () => {
          const parsed = response.headers['content-type']?.includes('json') ? JSON.parse(text) : text;
          resolve({ status: response.statusCode, headers: response.headers, body: parsed });
        });
      },
    );
    request.on('error', reject);
    request.end(body ? JSON.stringify(body) : undefined);
  });
}
/** Every Manager refusal is recorded: each one is a bug or a missing piece of documentation. */
async function call(path, body, { expect = [200, 201] } = {}) {
  let response = await manager(path, body);
  // Shared CI runners often find GitHub's anonymous hourly allowance used up by others: wait for it, once.
  const wait = rateLimitMinutes(response.body?.code, response.body?.detail);
  if (wait) {
    report.rateLimitWaits = (report.rateLimitWaits ?? 0) + 1;
    log(`  GitHub's hourly allowance is used up on this network address; waiting ${wait} minutes`);
    await sleep(wait * 60_000);
    response = await manager(path, body);
  }
  if (!expect.includes(response.status)) {
    report.refusals.push({ path, status: response.status, code: response.body?.code, detail: response.body?.detail });
    throw new Error(`${path} refused: ${response.status} ${JSON.stringify(response.body)}`);
  }
  return response.body;
}
/** Minutes until GitHub's anonymous allowance comes back, from Manager's refusal; null for any other refusal. */
function rateLimitMinutes(code, detail) {
  if (code !== 'release_service_unavailable' || !/hourly allowance/.test(detail ?? '')) return null;
  return Math.min(Number(/in about (\d+) minute/.exec(detail)?.[1] ?? 60), 60) + 1;
}
/**
 * Waits for a Manager operation to finish; a failed or interrupted one stops the run with its step and reason. One
 * that stopped only because GitHub's anonymous allowance ran out is resumed once the allowance is back.
 */
async function finished(id, what) {
  let last = '';
  let resumed = false;
  return until(
    what,
    async () => {
      const op = (await call('dashboard')).operations.find((o) => o.id === id);
      if (!op) return false;
      if (op.step !== last) log(`  step: ${(last = op.step)}`);
      if (['failed', 'interrupted'].includes(op.state)) {
        const wait = !resumed && rateLimitMinutes(op.error, op.detail);
        if (wait) {
          resumed = true;
          report.rateLimitWaits = (report.rateLimitWaits ?? 0) + 1;
          log(`  ${what} stopped at ${op.step}: GitHub's hourly allowance is used up; resuming in ${wait} minutes`);
          await sleep(wait * 60_000);
          await call('resume', { id });
          return false;
        }
        report.refusals.push({ path: `${what}:${op.step}`, code: op.error, detail: op.detail });
        throw Object.assign(new Error(`${what} failed at ${op.step}: ${op.error} ${op.detail ?? ''}`), { fatal: true });
      }
      // An update that could not go ahead puts the previous release back and ends complete with a reason.
      if (op.state === 'complete' && op.error) {
        report.refusals.push({ path: `${what}:cancelled`, code: op.error, detail: op.detail });
        throw Object.assign(new Error(`${what} was cancelled: ${op.error} ${op.detail ?? ''}`), { fatal: true });
      }
      return op.state === 'complete' && op;
    },
    3600,
  );
}
/** The release Frameleaf says it is, as major.minor.patch. */
async function served() {
  const v = await app('server/version');
  return `${v.major}.${v.minor}.${v.patch}`;
}
const bare = (tag) => tag.replace(/^frameleaf-v/, '').replace(/-.*$/, '');
/** Orders release tags by version; a `-N` rebuild comes after its plain tag. */
function compareVersions(a, b) {
  const parts = (tag) => {
    const [version, build] = tag.replace(/^frameleaf-v/, '').split('-');
    return [...version.split('.').map(Number), Number(build ?? 0) || 0];
  };
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}
/** SQL in the installed database container (found by its compose labels, not by name). */
const sql = (query) =>
  host(
    `id=$(docker ps -q --filter label=com.docker.compose.service=database --filter label=app.frameleaf.manager); ` +
      `docker exec -i "$id" sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -v ON_ERROR_STOP=1' <<'SQL'\n${query}\nSQL`,
  ).trim();

async function main() {
  // ---------- 1. The host ----------
  await step(`start simulated ${KIND} host (docker:dind)`, async () => {
    try {
      docker(['rm', '-f', '-v', HOST]);
    } catch {}
    for (const v of VOLUMES) {
      try {
        docker(['volume', 'rm', v]);
      } catch {}
      docker(['volume', 'create', v]);
    }
    docker([
      'run', '-d', '--privileged', '--name', HOST, '--hostname', 'Tower',
      '-e', 'DOCKER_TLS_CERTDIR=',
      '-v', `${HOST}-docker:/var/lib/docker`,
      '-v', `${HOST}-data:${BASE}`, // the shares (Unraid) or the data disk (Linux); not Docker's own disk
      '-v', `${HOST}-boot:/boot`,
      '-p', `127.0.0.1:${MANAGER_PORT}:2282`, '-p', `127.0.0.1:${APP_PORT}:2283`,
      'docker:dind',
      '--registry-mirror=https://mirror.gcr.io',
    ]);
    await until('inner Docker engine', () => host('docker info >/dev/null && echo ok').includes('ok'), 120);
  });
  if (KIND === 'unraid')
    await step('Unraid layout: docker.cfg and appdata', () =>
      host(`
        mkdir -p /boot/config/plugins/dockerMan/templates-user ${BASE}/appdata ${BASE}/system/docker
        cat > /boot/config/docker.cfg <<'EOF'
DOCKER_ENABLED="yes"
DOCKER_IMAGE_FILE="${BASE}/system/docker/docker.img"
DOCKER_APP_CONFIG_PATH="${BASE}/appdata/"
EOF
        touch "$(docker info --format '{{.DockerRootDir}}')/unraid-autostart"
      `),
    );

  // ---------- 2. Manager ----------
  await step(`load Manager image ${MANAGER_IMAGE}`, () => {
    execFileSync('sh', ['-c', `docker save ${sh(MANAGER_IMAGE)} | docker exec -i ${HOST} docker load`], { stdio: ['ignore', 'ignore', 'inherit'] });
  });
  await step(`Manager container (${KIND})`, async () => {
    let run;
    if (KIND === 'unraid') {
      run = renderTemplate(readFileSync(join(ROOT, 'packaging/nas/unraid/frameleaf-manager.xml.in'), 'utf8'), MANAGER_IMAGE);
    } else {
      // A plain Linux host: the broad folder /mnt holds a data pool, the way the TrueNAS compose maps /mnt.
      host(`mkdir -p ${STATE}`);
      run = [
        'run', '-d', '--name=Frameleaf', '--restart', 'unless-stopped',
        '--label', 'app.frameleaf.manager.role=controller', '--security-opt', 'no-new-privileges', '--cap-drop', 'ALL',
        '--cap-add', 'CHOWN', '--cap-add', 'DAC_OVERRIDE', '--cap-add', 'FOWNER',
        '-p', '2282:9443',
        '-e', 'MANAGER_BIND_ADDRESS=0.0.0.0', '-e', 'MANAGER_FOLDER_ROOT=/mnt', '-e', `MANAGER_DATA=${STATE}`,
        '-v', '/var/run/docker.sock:/var/run/docker.sock', '-v', '/proc/1/mountinfo:/run/frameleaf-host/mountinfo:ro',
        '-v', '/mnt:/mnt',
        MANAGER_IMAGE,
      ];
    }
    report.managerRun = run;
    host(`docker ${run.map(sh).join(' ')} >/dev/null`);
    await until('Manager status', async () => (await manager('status')).status === 200, 180);
  });
  await step('claim administrator', async () => {
    const response = await manager('claim', { name: 'Tower Admin', password: 'rollback qa manager password' });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    session = { cookie: response.headers['set-cookie'][0].split(';')[0], csrf: response.body.csrf };
  });

  // ---------- 3. Install the release before the newest ----------
  // Manager lists releases by publish date: order them by version, and take the newest and the newest of an
  // earlier version (a `-2` rebuild of the same version runs no library check and proves nothing here).
  const offered = (await call('releases')).map((r) => r.tag).sort((a, b) => compareVersions(b, a));
  const to = process.env.TO_TAG ?? offered[0];
  const from = process.env.FROM_TAG ?? offered.find((tag) => compareVersions(tag, to) < 0 && bare(tag) !== bare(to));
  assert.ok(from && to, `need two releases, Manager offers ${JSON.stringify(offered)}`);
  assert.ok(compareVersions(to, from) > 0 && bare(from) !== bare(to), `${to} must be a newer version than ${from}`);
  Object.assign(report, { from, to });
  const review = await step(`review a new library on ${from}`, async () => {
    const value = await call('review', {
      kind: 'install',
      name: 'Tower library',
      tag: from,
      mediaPath: FOLDERS.media,
      ...(KIND === 'unraid' ? { backupPath: FOLDERS.backups } : {}),
      databaseRoot: FOLDERS.database,
      port: 2283,
      ml: false,
      lifecycle: 'docker-only',
    });
    report.installChecks = value.checks;
    assert.ok(value.ready, `install review not ready: ${JSON.stringify(value.checks)}`);
    return value;
  });
  await step(`install ${from}`, async () => {
    const { id } = await call('install', { reviewId: review.id, key: randomUUID() });
    await finished(id, 'install');
    await until('Frameleaf API', async () => (await app('server/ping')).res === 'pong', 600);
    assert.equal(await served(), bare(from));
  });

  // ---------- 4. A library with photos and an album ----------
  const admin = { email: 'admin@tower.local', password: 'Rollback-QA-admin-1', name: 'Tower Admin' };
  let token;
  const upload = async (seed) => {
    const form = new FormData();
    form.set('assetData', new Blob([png(seed)], { type: 'image/png' }), `IMG_${2000 + seed}.png`);
    form.set('fileCreatedAt', new Date(Date.UTC(2024, seed % 12, 1)).toISOString());
    form.set('fileModifiedAt', new Date(Date.UTC(2024, seed % 12, 1)).toISOString());
    return (await app('assets', { token, form })).id;
  };
  const counts = async () => ({
    assets: Number(sql('SELECT count(*) FROM asset WHERE "deletedAt" IS NULL;')),
    albums: sql('SELECT coalesce(string_agg("albumName", \',\' ORDER BY "albumName"), \'\') FROM album;'),
  });
  const before = await step(`${from}: administrator, 4 photos, album "Before the update"`, async () => {
    await app('auth/admin-sign-up', { body: admin });
    token = (await app('auth/login', { body: { email: admin.email, password: admin.password } })).accessToken;
    const ids = [];
    for (let i = 0; i < 4; i++) ids.push(await upload(i));
    await app('albums', { token, body: { albumName: 'Before the update', assetIds: ids } });
    return counts();
  });
  report.before = before;
  assert.deepEqual(before, { assets: 4, albums: 'Before the update' });

  // ---------- 5. Update to the newest ----------
  await step(`update ${from} → ${to}`, async () => {
    const reviewed = await call('review-update', { tag: to });
    const { id } = await call('update', { id: reviewed.id, key: randomUUID() });
    await finished(id, 'update');
    await until(`Frameleaf ${bare(to)}`, async () => (await served()) === bare(to), 600);
    const { rollback } = await call('dashboard');
    report.offer = rollback;
    assert.equal(rollback?.to, from, `Go back is offered after the update: ${JSON.stringify(rollback)}`);
    assert.equal(rollback?.from, to);
  });
  await step(`${to}: 2 more photos and album "After the update"`, async () => {
    token = (await app('auth/login', { body: { email: admin.email, password: admin.password } })).accessToken;
    const ids = [await upload(10), await upload(11)];
    await app('albums', { token, body: { albumName: 'After the update', assetIds: ids } });
    assert.deepEqual(await counts(), { assets: 6, albums: 'After the update,Before the update' });
  });
  // The library check after the update (FL-954) found nothing on an untouched library, and Manager reads it.
  await step('library check after the update reaches Manager', async () => {
    const check = await until('library check', async () => (await call('dashboard')).rollback?.check, 180);
    report.check = check;
    assert.equal(check.state, 'ok', JSON.stringify(check));
  });

  // ---------- 6. Go back ----------
  const reviewed = await step(`review going back to ${from}`, async () => {
    const value = await call('review-rollback', {});
    report.rollbackReview = value;
    assert.equal(value.to, from);
    assert.equal(value.from, to);
    // What will be undone is counted before anything is confirmed.
    assert.equal(value.since?.uploads, 2, JSON.stringify(value.since));
    assert.equal(value.since?.albums, 1, JSON.stringify(value.since));
    return value;
  });
  const databasesBefore = host(`ls ${FOLDERS.database}`).trim().split('\n').filter(Boolean);
  await step(`go back to ${from}`, async () => {
    const { id } = await call('rollback', { id: reviewed.id, key: randomUUID() });
    const op = await finished(id, 'rollback');
    report.rollback = { completed: op.completed };
    assert.deepEqual(op.completed, ['download-images', 'stop-application', 'restore-database', 'start-previous']);
  });

  // ---------- 7. The previous release and the database from just before the update ----------
  await step(`assert ${from} serves the library as it was before the update`, async () => {
    await until(`Frameleaf ${bare(from)}`, async () => (await served()) === bare(from), 600);
    const after = await counts();
    report.after = after;
    assert.deepEqual(after, before);
    token = (await app('auth/login', { body: { email: admin.email, password: admin.password } })).accessToken;
    const albums = await app('albums', { token });
    assert.deepEqual(albums.map((a) => a.albumName), ['Before the update']);
    const dashboard = await call('dashboard');
    assert.equal(dashboard.installation.release, from);
    // One release back only: the offer is gone once used.
    assert.equal(dashboard.rollback, null);
    // Only one version ran: one server container, running the image the restored compose.json names.
    const servers = host(`docker ps -a --filter label=com.docker.compose.service=frameleaf-server --format '{{.Image}} {{.State}}'`)
      .trim().split('\n').filter(Boolean);
    report.servers = servers;
    assert.equal(servers.length, 1, servers.join('; '));
    assert.match(servers[0], / running$/);
    const compose = JSON.parse(host(`cat ${STATE}/stack/compose.json`));
    const image = host(`docker inspect --format '{{.Config.Image}}' $(docker ps -aq --filter label=com.docker.compose.service=frameleaf-server)`).trim();
    report.serverImage = image;
    assert.equal(image, compose.services['frameleaf-server'].image);
    // The newer release's database folder is kept, beside the restored one.
    const databasesAfter = host(`ls ${FOLDERS.database}`).trim().split('\n').filter(Boolean);
    report.databaseFolders = { before: databasesBefore, after: databasesAfter };
    for (const folder of databasesBefore) assert.ok(databasesAfter.includes(folder), `kept ${folder}`);
    assert.ok(databasesAfter.length > databasesBefore.length, 'restored into a new folder');
    // Photos uploaded since the update stay on the drive (Library care › Photos found on the drive adds them again).
    const files = Number(host(`find ${FOLDERS.media} -type f -name '*.png' | wc -l`).trim());
    report.mediaFiles = files;
    assert.ok(files >= 6, `uploads stay on the drive (${files} files)`);
  });
}

/** The Unraid template rendered the way dockerMan does, with this run's image. */
function renderTemplate(xml, image) {
  const attr = (tag, name) => new RegExp(`${name}="([^"]*)"`).exec(tag)?.[1] ?? '';
  const text = (name) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1] ?? '';
  const args = ['run', '-d', `--name=${text('Name')}`, `--net=${text('Network')}`, '--pids-limit', '2048'];
  args.push('-e', 'TZ=America/Edmonton', '-e', 'HOST_OS=Unraid', '-e', 'HOST_HOSTNAME=Tower', '-e', `HOST_CONTAINERNAME=${text('Name')}`);
  args.push('-l', 'net.unraid.docker.managed=dockerman', '-l', `net.unraid.docker.webui=${text('WebUI')}`);
  for (const [, tag, body] of xml.matchAll(/<Config ([^>]*)>([^<]*)<\/Config>/g)) {
    const type = attr(tag, 'Type'), target = attr(tag, 'Target'), mode = attr(tag, 'Mode');
    if (type === 'Port') args.push('-p', `${body}:${target}/${mode}`);
    else if (type === 'Variable') args.push('-e', `${target}=${body}`);
    else if (type === 'Path' && body) args.push('-v', `${body}:${target}:${mode}`);
  }
  args.push(...text('ExtraParams').split(/\s+/).filter(Boolean), image);
  return args;
}

let failed = false;
try {
  await main();
  log(`PASS: rollback on ${KIND}`);
} catch (error) {
  failed = true;
  report.error = String(error?.stack ?? error);
  console.error(error);
  try {
    report.managerLog = host('docker logs --tail 120 Frameleaf 2>&1');
  } catch {}
} finally {
  report.finishedAt = new Date().toISOString();
  const out = process.env.REPORT ?? join(process.env.RUNNER_TEMP ?? '/tmp', `rollback-${KIND}-report.json`);
  writeFileSync(out, JSON.stringify(report, null, 2));
  log(`report: ${out}`);
  if (report.refusals.length) log('refusals:', JSON.stringify(report.refusals, null, 2));
  if (!process.env.KEEP) {
    try {
      docker(['rm', '-f', '-v', HOST]);
      docker(['volume', 'rm', ...VOLUMES]);
    } catch {}
  } else log(`KEEP=1: inspect with  docker exec -it ${HOST} sh`);
  process.exitCode = failed ? 1 : 0;
}
