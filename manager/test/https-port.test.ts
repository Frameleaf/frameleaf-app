import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Operations } from '../src/operations.js';

const id = 'a'.repeat(12);
const NAMES = ['MANAGER_BIND_ADDRESS', 'FRAMELEAF_HOST_HTTPS_PORT'] as const;
let saved: (string | undefined)[];
let dir: string;
beforeEach(async () => {
  saved = NAMES.map((name) => process.env[name]);
  process.env.MANAGER_BIND_ADDRESS = '0.0.0.0';
  delete process.env.FRAMELEAF_HOST_HTTPS_PORT;
  dir = await mkdtemp(join(tmpdir(), 'manager-https-'));
  await writeFile(join(dir, 'compose.json'), JSON.stringify({
    services: { 'frameleaf-server': { environment: { TZ: 'UTC' }, ports: [{ target: 2283, published: '2283', host_ip: '0.0.0.0' }] } },
  }));
});
afterEach(async () => {
  NAMES.forEach((name, index) => {
    if (saved[index] === undefined) delete process.env[name];
    else process.env[name] = saved[index];
  });
  await rm(dir, { recursive: true, force: true });
});

function library(options: { free?: number[] | null; others?: string[]; running?: boolean; services?: unknown } = {}) {
  const values: Record<string, any> = {
    installation: { id, port: 2283 },
    'application-config': { environment: {}, settings: null, services: options.services ?? {} },
  };
  const container = (owner: string, port: string) => ({
    Id: owner, State: { Running: options.running ?? true },
    Config: { Labels: { 'app.frameleaf.manager': owner, 'com.docker.compose.service': 'frameleaf-server' } },
    HostConfig: { PortBindings: { x: [{ HostPort: port }] } },
  });
  const started: string[] = [];
  const operations = Object.assign(Object.create(Operations.prototype), {
    store: { get: (key: string) => values[key] ?? null, set: (key: string, value: unknown) => { values[key] = value; }, locked: () => null },
    docker: { inventory: async () => [container(id, '2283'), ...(options.others ?? []).map((port) => container('b'.repeat(12), port))] },
    probes: { hostFreePorts: async (ports: number[]) => (options.free === null ? null : ports.filter((p) => !options.free || options.free.includes(p))) },
    directory: () => dir,
    control: (kind: string) => { started.push(kind); },
  });
  const server = async () => JSON.parse(await readFile(join(dir, 'compose.json'), 'utf8')).services['frameleaf-server'];
  return { operations, values, started, server };
}

test('a running library without an HTTPS port gets one, and Start publishes it', async () => {
  const { operations, values, started, server } = library();
  assert.equal(await operations.enableHttps(), true);
  assert.equal(values.installation.httpsPort, 2443);
  assert.deepEqual(started, ['start']);
  assert.equal(await operations.applyHttpsPort(values.installation), true);
  const saved = await server();
  assert.deepEqual(saved.ports.map((p: any) => [p.published, p.target, p.host_ip]), [['2283', 2283, '0.0.0.0'], ['2443', 2443, '0.0.0.0']]);
  assert.deepEqual(saved.environment, { TZ: 'UTC', FRAMELEAF_HOST_HTTPS_PORT: '2443' });
  // The next Manager start finds it in place and recreates nothing.
  assert.equal(await operations.enableHttps(), true);
  assert.deepEqual(started, ['start']);
});

test('a port another container or host app uses is passed over', async () => {
  const { operations, values } = library({ others: ['2443'], free: [2443, 2445] });
  await operations.enableHttps();
  assert.equal(values.installation.httpsPort, 2445);
});

test('the port the administrator set is the one used', async () => {
  process.env.FRAMELEAF_HOST_HTTPS_PORT = '8443';
  const { operations, values, started, server } = library();
  await operations.enableHttps();
  assert.equal(values.installation.httpsPort, undefined);
  assert.deepEqual(started, ['start']);
  await operations.applyHttpsPort(values.installation);
  assert.deepEqual((await server()).ports.map((p: any) => [p.published, p.target]), [['2283', 2283], ['8443', 2443]]);

  delete process.env.FRAMELEAF_HOST_HTTPS_PORT;
  const own = library({ services: { 'frameleaf-server': { environment: { FRAMELEAF_EDGE_PORT: '9443' } } } });
  await own.operations.applyHttpsPort({ ...own.values.installation, httpsPort: 2443 });
  assert.deepEqual((await own.server()).ports.map((p: any) => [p.published, p.target]), [['2283', 2283], ['9443', 9443]]);
});

test('a port that is taken or can’t be checked leaves the library as it was', async () => {
  process.env.FRAMELEAF_HOST_HTTPS_PORT = '8443';
  for (const free of [[], null]) {
    const { operations, values, server } = library({ free });
    const before = await server();
    assert.equal(await operations.applyHttpsPort(values.installation), false);
    assert.deepEqual(await server(), before);
  }
  delete process.env.FRAMELEAF_HOST_HTTPS_PORT;
  const { operations, started } = library({ free: null });
  assert.equal(await operations.enableHttps(), true);
  assert.deepEqual(started, []);
});

test('nothing is published when turned off, on this machine only, or while the library is stopped', async () => {
  process.env.FRAMELEAF_HOST_HTTPS_PORT = '0';
  const off = library();
  assert.equal(await off.operations.enableHttps(), true);
  delete process.env.FRAMELEAF_HOST_HTTPS_PORT;
  process.env.MANAGER_BIND_ADDRESS = '127.0.0.1';
  assert.equal(await off.operations.enableHttps(), true);
  assert.deepEqual(off.started, []);
  process.env.MANAGER_BIND_ADDRESS = '0.0.0.0';
  const stopped = library({ running: false });
  await assert.rejects(stopped.operations.enableHttps(), { code: 'application_unavailable' });
  assert.deepEqual(stopped.started, []);
});
