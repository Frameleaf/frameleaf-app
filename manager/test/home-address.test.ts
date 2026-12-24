import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { HOST_NETWORK_SCRIPT, homeAddressOf } from '../src/home-address.js';
import { Operations } from '../src/operations.js';

test('Manager picks the address home devices reach the server at', () => {
  const host = { route: '192.168.1.10', addresses: ['127.0.0.1', '192.168.1.10', '172.17.0.1'] };
  assert.equal(homeAddressOf('0.0.0.0', host), '192.168.1.10');
  assert.equal(homeAddressOf('::', host), '192.168.1.10');
  assert.equal(homeAddressOf('192.168.1.20', null), '192.168.1.20', 'published on one address');
  assert.equal(homeAddressOf('::ffff:192.168.1.20', null), '192.168.1.20');
  assert.equal(homeAddressOf('127.0.0.1', host, '192.168.1.10'), null, 'published on this machine only');
  // The default route is a VPN: the address Manager was opened at, only when it is this host's own.
  const vpn = { route: '100.64.0.5', addresses: ['100.64.0.5', '192.168.1.10'] };
  assert.equal(homeAddressOf('0.0.0.0', vpn, '192.168.1.10'), '192.168.1.10');
  assert.equal(homeAddressOf('0.0.0.0', vpn, '192.168.1.99'), null, 'a reverse proxy on another machine');
  assert.equal(homeAddressOf('0.0.0.0', vpn, 'tower.local'), null);
  assert.equal(homeAddressOf('0.0.0.0', { route: '192.168.65.3', addresses: [] }), null, 'Docker Desktop VM');
  assert.equal(homeAddressOf('0.0.0.0', null, '192.168.1.10'), null);
});

test('the host network script prints the route and addresses', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ['-e', HOST_NETWORK_SCRIPT]);
  const host = JSON.parse(stdout);
  assert.ok(host.route === null || typeof host.route === 'string');
  assert.ok(host.addresses.includes('127.0.0.1'));
});

test('Manager reports the home address and published port from inside the server container', async () => {
  const id = 'a'.repeat(12);
  const container = (service: string, name: string) => ({
    Id: name, State: { Running: true },
    Config: { Labels: { 'app.frameleaf.manager': id, 'com.docker.compose.service': service } },
  });
  const calls: [string, string[]][] = [];
  const operations = Object.assign(Object.create(Operations.prototype), {
    store: { get: (key: string) => (key === 'installation' ? { id, port: 2290 } : null) },
    docker: {
      inventory: async () => [container('frameleaf-server', 'server'), container('frameleaf-lan-discovery', 'lan')],
      node: async (target: string, _script: string, args: string[] = []) => {
        calls.push([target, args]);
        return target === 'lan' ? '{"route":"192.168.1.10","addresses":["192.168.1.10"]}' : '';
      },
    },
  }) as Operations;
  const previous = process.env.MANAGER_BIND_ADDRESS;
  try {
    process.env.MANAGER_BIND_ADDRESS = '0.0.0.0';
    await operations.reportHomeAddress();
    assert.deepEqual(calls, [['lan', []], ['server', ['http://192.168.1.10:2290']]]);
    calls.length = 0;
    process.env.MANAGER_BIND_ADDRESS = '127.0.0.1';
    await operations.reportHomeAddress();
    assert.ok(!calls.some(([target]) => target === 'server'));
  } finally {
    if (previous === undefined) delete process.env.MANAGER_BIND_ADDRESS;
    else process.env.MANAGER_BIND_ADDRESS = previous;
  }
});
