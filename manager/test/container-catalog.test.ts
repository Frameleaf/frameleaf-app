// FL-1538: the Containers page's ranges must be ones the server starts with.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { CATALOG, catalogEntry, effectiveEnvironment, fromApi, nameStatus, toApi, valueIssue } from '../ui/src/container-catalog.js';
import { JOB_CAPACITY_LIMIT } from '../../server/src/queue/configuration.js';
import { parseRecoveryRoots } from '../../server/src/utils/media-health-roots.js';
import { DEFAULT_SHUTDOWN_DEADLINE_SECONDS, DEFAULT_SHUTDOWN_GRACE_SECONDS } from '../../server/src/utils/shutdown.js';

test('Jobs at once stops at the server’s job capacity limit, with a plain message', () => {
  assert.equal(catalogEntry('FRAMELEAF_JOB_CAPACITY')?.max, JOB_CAPACITY_LIMIT);
  assert.equal(valueIssue('FRAMELEAF_JOB_CAPACITY', String(JOB_CAPACITY_LIMIT)), null);
  assert.equal(valueIssue('FRAMELEAF_JOB_CAPACITY', String(JOB_CAPACITY_LIMIT + 1)), `Between 1 and ${JOB_CAPACITY_LIMIT}.`);
});

// Every variable the server or machine learning reads is either offered in “Add a setting” or listed here as left
// out on purpose, so a new one can't be forgotten and a removed one can't linger.
const repo = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const LEFT_OUT = [
  // Manager sets these, or they would break the containers it writes
  /^DB_/, /_(CONFIG_FILE|MEDIA_LOCATION|HOST|PORT|STUDIO_WORKER|STUDIO_WORKER_TRUST_DIR)$/, /^MACHINE_LEARNING_(CACHE_FOLDER|TEST_FULL)$/,
  // secrets: anyone who can open Manager can read these settings
  /_(TOKEN|SECRET)$/,
  // facts baked into the image, and names that no longer do anything
  /^FRAMELEAF_(BUILD|REPOSITORY|SOURCE)(_|$)/, /^IMMICH_/, /^FRAMELEAF_ANDROID_(RELEASE_URL|APP_ID|SIGNING_SHA256)$/,
  // development, test fixtures and other ways of running Frameleaf
  /^FRAMELEAF_(ENV|CLOUD_URL|PUSH_URL|ACME_DIRECTORY_URL|LICENSE_EXTRA_JWKS_FILE|IDENTITY_DIR|EDGE_BIND|ALLOW_SETUP|HELMET_FILE)$/,
  /^FRAMELEAF_(WORKERS_(INCLUDE|EXCLUDE)|ALLOW_EXTERNAL_PLUGINS|PLUGINS_INSTALL_FOLDER)$/, /^NO_COLOR$/,
  // links for people who run Frameleaf for others
  /^FRAMELEAF_(IOS_APP_URL|ANDROID_STORE_URL|DOCS_URL|SUPPORT_URL|BUG_FEATURE_URL)$/,
  // low-level machine learning tuning and settings that aren't one value
  /^MACHINE_LEARNING_(MODEL_SOURCE_URL|MODEL_TTL_POLL_S|WORKER_TIMEOUT|HTTP_KEEPALIVE_TIMEOUT_S|MODEL_INTER_OP_THREADS|MODEL_ARENA)$/,
  /^MACHINE_LEARNING_(PRELOAD|MAX_BATCH_SIZE|IMAGE_DESCRIPTION|NSFW_DETECTION)$/,
];
const mlSettings = [...repo('machine-learning/frameleaf_ml/config.py').split('class Settings(')[1].split('@property')[0].matchAll(/^ {4}([a-z_]+): /gm)].map(
  ([, field]) => `MACHINE_LEARNING_${field.toUpperCase()}`,
);

test('every variable Frameleaf reads is offered or left out on purpose', () => {
  const server = [...repo('server/src/utils/environment-schema.ts').matchAll(/^ {2,4}([A-Z][A-Z0-9_]+): /gm)].map(([, name]) => name);
  assert.ok(server.length > 40 && mlSettings.length > 20);
  const missing = [...server, ...mlSettings].filter((name) => !catalogEntry(name) && !LEFT_OUT.some((pattern) => pattern.test(name)));
  assert.deepEqual(missing, []);
});

test('every setting offered is one Frameleaf still reads', () => {
  const files = readdirSync(new URL('../../server/src', import.meta.url), { recursive: true, encoding: 'utf8' }).filter(
    (file) => file.endsWith('.ts') && !file.endsWith('.spec.ts'),
  );
  const source = [...files.map((file) => repo(`server/src/${file}`)), repo('machine-learning/frameleaf_ml/gunicorn_conf.py')].join('\n');
  const gone = CATALOG.map(({ name }) => name).filter((name) => name !== 'TZ' && !mlSettings.includes(name) && !source.includes(name));
  assert.deepEqual(gone, []);
});

test('UPLOAD_LOCATION and other Compose variables lead to the page that changes them', () => {
  for (const [name, page] of [['UPLOAD_LOCATION', 'storage'], ['DB_DATA_LOCATION', 'storage'], ['FRAMELEAF_PORT', 'settings'], ['IMMICH_VERSION', 'updates']] as const) {
    const status = nameStatus(name, 'frameleaf-server');
    assert.equal(status.status, 'elsewhere', name);
    assert.equal(status.page, page, name);
  }
});

test('values that stop the server from starting are refused', () => {
  const grace = 'FRAMELEAF_SHUTDOWN_GRACE_SECONDS';
  const deadline = 'FRAMELEAF_SHUTDOWN_DEADLINE_SECONDS';
  assert.equal(catalogEntry(grace)!.default, String(DEFAULT_SHUTDOWN_GRACE_SECONDS));
  assert.equal(catalogEntry(deadline)!.default, String(DEFAULT_SHUTDOWN_DEADLINE_SECONDS));
  assert.match(valueIssue(grace, '30')!, /Raise that first/);
  assert.equal(valueIssue(grace, '30', [[deadline, '40']]), null);
  assert.match(valueIssue(deadline, '20', [[grace, '30']])!, /which is 30 seconds/);
  assert.equal(valueIssue(grace, '5.5'), null);
  assert.equal(valueIssue('FRAMELEAF_JOB_CAPACITY', '2.5'), 'A whole number.');
  assert.match(valueIssue('FRAMELEAF_LOCAL_URL', '')!, /An address/);
  assert.equal(valueIssue('FRAMELEAF_LOCAL_URL', 'http://192.168.1.10:2283'), null);
});

test('recovery folders take labels and semicolons, as the server reads them', () => {
  const name = 'FRAMELEAF_RECOVERY_ROOTS';
  assert.equal(valueIssue(name, 'Old drive=/old;/second'), null);
  assert.match(valueIssue(name, '/old,/second')!, /semicolon/);
  assert.match(valueIssue(name, 'Old=relative')!, /inside the container/);
  for (const value of ['Root=/', '/old/..', 'First=/old;Second=/old/.', 'First=/old/a=foo/../x;Second=/old/x', '/old;/old/']) {
    assert.throws(() => parseRecoveryRoots(value), value);
    assert.ok(valueIssue(name, value), value);
  }
});

test('a labelled recovery folder that is also a shared folder is listed once and keeps its label', () => {
  const name = 'FRAMELEAF_RECOVERY_ROOTS';
  const mount = { source: '/mnt/old', target: '/old', readOnly: true };
  const draft = fromApi({ environment: { [name]: 'Old=/old;/other' }, mounts: [mount] });
  assert.equal(draft.mounts[0].purpose, 'recovery');
  assert.deepEqual(effectiveEnvironment(draft), [[name, 'Old=/old;/other']]);
  assert.deepEqual(fromApi(toApi(draft)), draft);
  // An unlabelled one is shown on the folder only, and comes back when saved.
  const plain = fromApi({ environment: { [name]: '/old' }, mounts: [mount] });
  assert.deepEqual(plain.environment, []);
  assert.deepEqual(effectiveEnvironment(plain), [[name, '/old']]);
});

test('an old-prefix name Manager does not know is described as the stack will get it', () => {
  const passed = nameStatus('IMMICH_SOMETHING_ELSE', 'frameleaf-server');
  assert.equal(passed.status, 'unknown');
  assert.match(passed.message!, /passes it as FRAMELEAF_SOMETHING_ELSE/);
  assert.match(nameStatus('IMMICH_MANAGER_URL', 'frameleaf-server').message!, /sets FRAMELEAF_MANAGER_URL itself, so this line is left out/);
  assert.match(nameStatus('SOMETHING_ELSE_ENTIRELY', 'frameleaf-server').message!, /passed to the container as it is/);
});
