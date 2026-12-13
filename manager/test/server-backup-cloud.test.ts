import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test, { after, before } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { standIn as storageStandIn } from '../../packages/backup-core/test/s3-stand-in.js';
import { Cloud, CloudError, snapshotTranscript, uuidv7 } from '../src/cloud-link.js';
import { CloudBackup } from '../src/server-backup-cloud.js';
import { DEFAULT_SETTINGS, ServerBackup, vaultOf, type Run } from '../src/server-backup.js';
import { Store } from '../src/store.js';
import { parseRecoveryCode } from '@frameleaf/backup-core';
import { API, fixture, machine, standIn, thumbprint } from './cloud-stand-in.js';

// Two Managers, one Frameleaf Cloud account, one bucket: the first backs up, the second replaces it.
let root: string;
let storage: ReturnType<typeof storageStandIn>;
let cloud: ReturnType<typeof standIn>;
let key: string;
let code: string;
const stores: Store[] = [];
const at = (...names: string[]) => join(root, ...names);
const parts = (path: string) => path.split(sep).filter(Boolean);
const taxReturn = () => [...parts(at('server', 'documents', 'Tax')), 'Return 2025.xlsx'];

// The photo server on the same machine, linked to the same account, which vouches for its Manager.
const photoServer = { instanceId: uuidv7(), key: generateKeyPairSync('ed25519') };
const photoJwk = () => {
  const { x } = photoServer.key.publicKey.export({ format: 'jwk' });
  return { kty: 'OKP', crv: 'Ed25519', x: x! };
};
let vouched = 0;
async function vouch(machineInstanceId: string) {
  vouched++;
  const statement = { version: 1, parentInstanceId: photoServer.instanceId, machineInstanceId, issuedAt: new Date(cloud.state.now).toISOString(), signerKid: thumbprint(photoJwk()) };
  return { statement, signature: sign(null, Buffer.from(`frameleaf-backup-machine-attach-v1\n${JSON.stringify(statement)}`), photoServer.key.privateKey).toString('base64url') };
}
const machineIds = () => [...cloud.state.instances].filter(([, item]) => item.kind === 'backup-machine').map(([id]) => id);

function manager(name: string) {
  const store = new Store(at(name));
  stores.push(store);
  const link = new CloudBackup(store, new Cloud(API, { fetch: cloud.fetch, now: () => cloud.state.now, localStorage: true }), { version: machine.version, platform: machine.platform }, vouch);
  const service = new ServerBackup(store, { target: null, cloud: link, inside: (path) => path === at('server') || path.startsWith(at('server') + sep), always: [] });
  return { link, service };
}
let first: ReturnType<typeof manager>;
let second: ReturnType<typeof manager>;

async function finished(service: ServerBackup): Promise<Run> {
  for (let tries = 0; tries < 1500; tries++) {
    if (!service.view()?.running) return service.runs(1)[0]!;
    await sleep(20);
  }
  throw new Error('The run did not finish');
}
async function until(what: () => boolean) {
  for (let tries = 0; tries < 200 && !what(); tries++) await sleep(20);
  assert.ok(what());
}
async function link({ link }: ReturnType<typeof manager>) {
  const started = await link.startLink(machine.name);
  assert.equal(started.userCode, 'BCDF-GHJK');
  assert.equal(link.view().state, 'linking');
  assert.equal(await link.checkLink(), 'waiting');
  assert.equal(await link.checkLink(), 'linked');
  assert.deepEqual([link.view().state, link.view().account?.label], ['linked', 'Taylor household']);
}
const refused = (code: string) => (error: unknown) => (error as { code?: string }).code === code;
const sequences = () => cloud.state.chain.map((item) => item.sequence);

before(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'manager-server-backup-cloud-')));
  await mkdir(at('server', 'documents', 'Tax'), { recursive: true });
  await mkdir(at('server', 'restored'));
  await writeFile(at('server', 'documents', 'Tax', 'Return 2025.xlsx'), 'the numbers '.repeat(4000));
  await writeFile(at('server', 'documents', 'notes.txt'), 'remember the milk');
  const grant = await fixture('capability-repository-upload.json');
  storage = storageStandIn({ bucket: grant.bucket, accessKeyId: grant.capability.credentials.accessKeyId });
  storage.server.listen(0, '127.0.0.1');
  await once(storage.server, 'listening');
  cloud = standIn();
  cloud.state.instances.set(photoServer.instanceId, { jwk: photoJwk(), kind: 'server', linked: true, name: 'Family library' });
  cloud.state.storage = { endpoint: `http://127.0.0.1:${(storage.server.address() as { port: number }).port}` };
  first = manager('first');
  second = manager('second');
});
after(async () => {
  for (const store of stores) store.close();
  storage.server.closeAllConnections();
  storage.server.close();
  await rm(root, { recursive: true, force: true });
});

test('nothing runs until this Manager is linked and knows where to store', async () => {
  assert.equal(first.service.view()?.state, 'off');
  await first.service.turnOn({ ...DEFAULT_SETTINGS, folders: [at('server', 'documents')] });
  code = (await first.service.firstKey()).code;
  // Shown as the same FLRK code the photo app's recovery kit uses.
  assert.match(code, /^FLRK(-[0-9A-HJKMNP-TV-Z]{4}){12}-[0-9A-HJKMNP-TV-Z]{4}$/);
  key = parseRecoveryCode(code)!.toString('hex');
  await assert.rejects(first.service.backUp(), refused('server_backup_cloud_not_linked'));
  await link(first);
  await assert.rejects(first.service.backUp(), refused('server_backup_cloud_no_location'));
  assert.equal(cloud.state.lease, null);
  assert.deepEqual((await first.link.locations()).map((place) => place.locationId), ['loc-01']);
  await assert.rejects(first.link.setLocation('somewhere-else'), refused('server_backup_cloud_no_location'));
  // One place on offer: there is nothing to choose.
  await first.link.setLocation();
  assert.equal(first.link.view().locationId, 'loc-01');
});

test('a backup goes to Cloud storage under the run lease and joins the signed history', async () => {
  await first.service.backUp();
  assert.equal(cloud.state.lease?.operation, 'backup');
  const run = await finished(first.service);
  assert.equal(run.state, 'done', run.error ?? '');
  await until(() => cloud.state.lease === null);

  // Everything sits under the vault that follows from the recovery key, and nothing there can be read.
  const vault = vaultOf(key);
  assert.ok(storage.objects.size >= 4);
  for (const [name, body] of storage.objects) {
    assert.match(name, new RegExp(`^r/v1/${vault}/(config|[pis]/[0-9a-f-]+)$`));
    assert.ok(!body.includes('the numbers') && !body.includes('Return 2025'));
  }
  // Only short-lived credentials ever reached storage.
  assert.ok(storage.seen.every((request) => request.token === 'synthetic-session-token-example'));

  const snapshot = first.service.view()!.snapshots[0]!.key;
  const record = cloud.state.chain[0]!.record as { descriptor: { sequence: number; manifest: { objectKey: string; versionId: string } } };
  assert.deepEqual(sequences(), [1]);
  assert.equal(record.descriptor.manifest.objectKey, `r/v1/${vault}/${snapshot}`);
  assert.equal(record.descriptor.manifest.versionId, `version-of-r/v1/${vault}/${snapshot}`);
  assert.ok(cloud.state.calls.includes('POST api/v1/backup/runs'));
  // The photo server vouched for this Manager before the first credentials were asked for.
  assert.equal(cloud.state.parents.get(machineIds()[0]!), photoServer.instanceId);
  assert.ok(cloud.state.calls.indexOf('PUT api/v1/backup-machine/parent') < cloud.state.calls.indexOf('POST api/v4/backup/grant'));
});

test('a file comes back from Cloud storage, with no lease needed', async () => {
  const snapshot = first.service.view()!.snapshots[0]!.key;
  const listing = await first.service.browse({ snapshot, path: parts(at('server', 'documents', 'Tax')) });
  assert.deepEqual(listing.entries.map((entry) => entry.name), ['Return 2025.xlsx']);
  await first.service.restore({ snapshot, items: [taxReturn()], into: at('server', 'restored') });
  const run = await finished(first.service);
  assert.equal(run.state, 'done', run.error ?? '');
  assert.equal(await readFile(at('server', 'restored', 'Return 2025.xlsx'), 'utf8'), 'the numbers '.repeat(4000));
  assert.ok(!cloud.state.calls.slice(cloud.state.calls.lastIndexOf('POST api/v1/backup/runs')).includes('POST api/v4/backup/lease'));
});

test('a backup Cloud could not record is kept and recorded before the next one starts', async () => {
  cloud.state.refuseSnapshots = 1;
  await writeFile(at('server', 'documents', 'notes.txt'), 'remember the milk and the eggs');
  await first.service.backUp();
  const failed = await finished(first.service);
  assert.deepEqual([failed.state, failed.error], ['failed', 'cloud_record_failed']);
  assert.deepEqual([sequences(), first.link.view().unrecorded], [[1], true]);
  await until(() => cloud.state.lease === null);

  await first.service.backUp();
  assert.equal((await finished(first.service)).state, 'done');
  assert.deepEqual([sequences(), first.link.view().unrecorded], [[1, 2, 3], false]);
  await until(() => cloud.state.lease === null);
});

test('a scheduled backup that cannot start is in the history with its reason', async () => {
  cloud.state.entitled = false;
  const due = new Date(2026, 10, 18, 2, 0);
  await first.service.tick(due);
  const missed = first.service.runs(1)[0]!;
  assert.deepEqual([missed.state, missed.trigger, missed.error], ['failed', 'schedule', 'cloud_entitlement_missing_licence']);
  assert.equal(cloud.state.lease, null);
  cloud.state.entitled = true;
  // Once a day: the same minute does not start it again.
  await first.service.tick(due);
  assert.equal(first.service.view()?.running, null);
});

test('one run holds the lease at a time, and losing it is noticed within a beat', async () => {
  cloud.state.heartbeatAfterSec = 1;
  let lost = false;
  const session = await first.link.begin('backup', vaultOf(key), () => (lost = true));
  await assert.rejects(first.link.begin('backup', vaultOf(key)), (error) => error instanceof CloudError && error.code === 'lease-held');
  cloud.state.lease = null;
  await until(() => lost);
  await session.end();
  cloud.state.heartbeatAfterSec = 60;
});

test('a run cut off from Cloud for the lease’s whole life counts its lease as lost', async () => {
  cloud.state.heartbeatAfterSec = 1;
  cloud.state.leaseLifeMs = 1500;
  let lost = false;
  const session = await first.link.begin('backup', vaultOf(key), () => (lost = true));
  // Heartbeats that arrive keep it.
  await sleep(1200);
  assert.equal(lost, false);
  cloud.state.dropHeartbeats = true;
  await until(() => lost);
  cloud.state.dropHeartbeats = false;
  await session.end();
  cloud.state.heartbeatAfterSec = 60;
  cloud.state.leaseLifeMs = 300_000;
});

test('a run whose lease is lost is stopped at once, and the next run carries on', async () => {
  cloud.state.heartbeatAfterSec = 1;
  // Slow enough that the upload is still going when the lease goes.
  await writeFile(at('server', 'documents', 'big.bin'), randomBytes(400_000));
  first.service.setSettings({ ...DEFAULT_SETTINGS, folders: [at('server', 'documents')], limitMbps: 0.05 });
  await first.service.backUp();
  cloud.state.lease = null;
  const cut = await finished(first.service);
  assert.deepEqual([cut.state, cut.error], ['failed', 'cloud_lease_lost']);
  assert.deepEqual(sequences(), [1, 2, 3]);

  cloud.state.heartbeatAfterSec = 60;
  first.service.setSettings({ ...DEFAULT_SETTINGS, folders: [at('server', 'documents')] });
  await first.service.backUp();
  assert.equal((await finished(first.service)).state, 'done');
  assert.deepEqual(sequences(), [1, 2, 3, 4]);
  await until(() => cloud.state.lease === null);
});

test('a locked copy of the key can be kept in Cloud, and Cloud never sees the key', async () => {
  await assert.rejects(first.service.keepKeyCopy('too short'), refused('server_backup_passphrase_short'));
  await first.service.keepKeyCopy('correct horse battery staple');
  assert.ok(first.link.view().keyCopyAt);
  const stored = JSON.stringify([...cloud.state.escrows.values()]);
  assert.ok(!stored.includes(key) && !stored.includes(code.replaceAll('-', '')));
});

test('a replacement server takes the backups over once the owner approves, with the saved recovery key', async () => {
  await link(second);
  const [older] = await second.link.takeoverCandidates();
  assert.equal(older?.name, machine.name);
  await second.link.askTakeover(older!.instanceId);
  assert.equal((await second.link.checkTakeover()).status, 'pending');
  cloud.approve();
  assert.equal((await second.link.checkTakeover()).status, 'approved');
  assert.equal(second.link.view().takeover, null);

  // The older server's locked copy answers to its passphrase only; Cloud kept it through the takeover.
  await assert.rejects(second.service.adoptKeyCopy('not the passphrase'), refused('server_backup_passphrase_wrong'));
  assert.equal(second.service.view()!.snapshots.length, 0);
  await assert.rejects(second.service.adoptKey('not a key'));
  // A well-formed key that is not the old server's opens nothing, and is not kept.
  await assert.rejects(second.service.adoptKey('ab'.repeat(32)), refused('server_backup_key_wrong'));
  // Typed in as written down: lower case, spaces, and an O for a zero all read the same.
  await second.service.adoptKeyCopy('correct horse battery staple');
  // The same key, also typed in as written down: lower case, spaces, and an O for a zero all read the same.
  await second.service.adoptKey(code.toLowerCase().replaceAll('-', ' ').replaceAll('0', 'O'));
  await assert.rejects(second.service.adoptKey('ab'.repeat(32)), refused('server_backup_key_exists'));
  const snapshots = second.service.view()!.snapshots;
  assert.equal(snapshots.length, 4);
  await mkdir(at('server', 'replacement'));
  await second.service.restore({ snapshot: snapshots[0]!.key, items: [taxReturn()], into: at('server', 'replacement') });
  assert.equal((await finished(second.service)).state, 'done');
  assert.equal(await readFile(at('server', 'replacement', 'Return 2025.xlsx'), 'utf8'), 'the numbers '.repeat(4000));

  // The old installation is out.
  await assert.rejects(first.service.browse({ snapshot: snapshots[0]!.key, path: [] }), (error) => error instanceof CloudError && error.status === 401);

  // The replacement carries the same history on, under the older machine's id.
  await second.service.turnOn({ ...DEFAULT_SETTINGS, folders: [at('server', 'documents')] });
  await second.service.backUp();
  assert.equal((await finished(second.service)).state, 'done');
  assert.deepEqual(sequences(), [1, 2, 3, 4, 5]);
  // Vouched for once per Cloud id: once for the first Manager through all its backups, then again for the
  // replacement under the id it took over. (The one lost scheduled run asked too, after Cloud said no licence.)
  assert.equal(cloud.state.parents.get(older!.instanceId), photoServer.instanceId);
  assert.equal(cloud.state.calls.filter((call) => call === 'PUT api/v1/backup-machine/parent').length, vouched);
  assert.ok(vouched <= 3, String(vouched));
  assert.equal((cloud.state.chain[4]!.record as { descriptor: { instanceId: string } }).descriptor.instanceId, older!.instanceId);
  await until(() => cloud.state.lease === null);
});

test('deleting this server’s backups waits 30 days, stops backups, and can be called off', async () => {
  assert.equal(await second.link.purge(), null);
  await second.service.turnOn({ ...DEFAULT_SETTINGS, folders: [at('server', 'documents')] });
  const purge = await second.service.deleteBackups();
  assert.equal(purge.status, 'held');
  assert.ok(Date.parse(purge.holdUntil) - cloud.state.now >= 29 * 86_400_000);
  assert.equal(second.service.view()!.state, 'off');
  // Nothing is gone yet: restores still work during the hold.
  assert.deepEqual(sequences(), [1, 2, 3, 4, 5]);
  assert.equal((await second.link.purge())?.status, 'held');
  // Asking twice is the same request.
  assert.equal((await second.service.deleteBackups()).holdUntil, purge.holdUntil);
  assert.equal((await second.link.cancelPurge()).status, 'cancelled');
  assert.equal(await second.link.purge(), null);
});

test('disconnecting stops backups and keeps what is stored; connecting again brings it back with the same key', async () => {
  const usage = await second.link.usage();
  assert.equal(usage.bytesCurrent, 412e9);
  const { snapshots } = second.service.view()!;
  const before = cloud.state.instances.size;
  const state = stores.at(-1)!;
  state.set('server-backup', { ...state.get<object>('server-backup')!, damagedAtCheck: [`p/${'1'.repeat(32)}`] });
  await second.service.disconnect();
  // Damage found again after connecting again is news: the check that had found it no longer counts.
  assert.deepEqual(state.get<{ damagedAtCheck: string[] }>('server-backup')!.damagedAtCheck, []);
  const view = second.service.view()!;
  assert.deepEqual([view.state, view.cloud?.state, view.snapshots.length], ['off', 'unlinked', 0]);
  // Cloud saw the disconnect; nothing stored was touched.
  assert.ok([...cloud.state.instances.values()].every((item) => item.kind !== 'backup-machine' || !item.linked));
  assert.deepEqual(sequences(), [1, 2, 3, 4, 5]);
  await assert.rejects(second.service.disconnect(), refused('server_backup_cloud_not_linked'));
  // A disconnect whose answer was lost, retried after the token ran out: the identity no longer signs in,
  // and the local cleanup still finishes.
  await link(second);
  const machine = [...cloud.state.instances].findLast(([, item]) => item.kind === 'backup-machine')!;
  machine[1].linked = false;
  cloud.state.tokens.clear();
  cloud.state.now += 11 * 60_000;
  await second.service.disconnect();
  assert.equal(second.service.view()!.cloud?.state, 'unlinked');
  // Its identity is gone from disk too, so it can never be used again.
  await assert.rejects(readFile(at('second', 'server-backup-cloud.identity')), { code: 'ENOENT' });

  // The same Manager connects again, takes its own older backups over, and its own key opens them.
  await link(second);
  assert.equal(cloud.state.instances.size, before + 2);
  const [older] = await second.link.takeoverCandidates();
  await second.link.askTakeover(older!.instanceId);
  cloud.approve();
  assert.equal((await second.link.checkTakeover()).status, 'approved');
  // Its own key, typed as the older hex form across two lines, still reads.
  await second.service.adoptKey(`${key.slice(0, 32)}\n${key.slice(32)}`);
  assert.deepEqual(second.service.view()!.snapshots.map((item) => item.key), snapshots.map((item) => item.key));
});

test('turning the locked copy off deletes it from Cloud', async () => {
  await second.service.keepKeyCopy('another long passphrase');
  assert.equal(cloud.state.escrows.size, 1);
  await second.service.dropKeyCopy();
  assert.equal(cloud.state.escrows.size, 0);
  assert.equal(second.link.view().keyCopyAt, null);
});

test('a signed history that lost or swapped its newest backup is refused before a backup or restore uses it', async () => {
  await second.service.turnOn({ ...DEFAULT_SETTINGS, folders: [at('server', 'documents')] });
  const kept = cloud.state.chain.pop()!;
  await assert.rejects(second.service.backUp(), refused('server_backup_cloud_history_changed'));
  await until(() => cloud.state.lease === null);
  // The same number with another entry in its place.
  cloud.state.chain.push({ ...kept, digest: 'f'.repeat(64) });
  await assert.rejects(second.service.backUp(), refused('server_backup_cloud_history_changed'));
  await until(() => cloud.state.lease === null);
  cloud.state.chain[cloud.state.chain.length - 1] = kept;
  await second.service.backUp();
  assert.equal((await finished(second.service)).state, 'done');
  await until(() => cloud.state.lease === null);
  // An entry this machine never signed, added after the newest one it knows.
  const newest = cloud.state.chain.at(-1)!;
  const { descriptor, signature } = newest.record as { descriptor: { sequence: number; previousDigest: string | null }; signature: string };
  const next = { ...descriptor, sequence: descriptor.sequence + 1, previousDigest: newest.digest, snapshotId: 'not-signed-here' };
  const digest = createHash('sha256').update(snapshotTranscript(next as Parameters<typeof snapshotTranscript>[0])).digest('hex');
  cloud.state.chain.push({ snapshotId: 'not-signed-here', sequence: next.sequence, digest, record: { ...(newest.record as object), descriptor: next, signature, digest } });
  await assert.rejects(second.service.backUp(), refused('server_backup_cloud_history_changed'));
  await until(() => cloud.state.lease === null);
  cloud.state.chain.pop();
});

test('a newest backup missing from storage is refused when backups are opened', async () => {
  const newest = (cloud.state.chain.at(-1)!.record as { descriptor: { manifest: { objectKey: string } } }).descriptor.manifest.objectKey;
  assert.ok(newest.startsWith(`r/v1/${vaultOf(key)}/s/`));
  const body = storage.objects.get(newest)!;
  storage.objects.delete(newest);
  const older = second.service.view()!.snapshots.at(-1)!.key;
  await assert.rejects(second.service.browse({ snapshot: older, path: [] }), refused('server_backup_cloud_history_changed'));
  storage.objects.set(newest, body);
  assert.ok((await second.service.browse({ snapshot: older, path: [] })).entries.length > 0);
});
