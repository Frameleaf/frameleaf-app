import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { Backups, containerLockOwner } from '../src/backups.js';
import { KEPT_RECOVERY_POINTS, Operations } from '../src/operations.js';

// FL-1732: recovery points used to be kept forever; Manager keeps the newest few and lets the owner delete one.
const id = (n: number) => n.toString(16).padStart(64, '0');

async function fixture(count: number) {
  const directory = await mkdtemp(join(tmpdir(), 'manager-points-'));
  const store = new Store(directory);
  let points = Array.from({ length: count }, (_, n) => ({ id: id(n + 1), time: new Date(Date.UTC(2026, 0, count - n)).toISOString(), paths: ['/c'] }));
  const forgotten: string[][] = [];
  const backups = {
    list: async () => points,
    forget: async (ids: string[]) => {
      forgotten.push(ids);
      points = points.filter((p) => !ids.includes(p.id));
    },
  };
  const operations = new Operations(store, {} as never, {} as never, backups as never, [directory], {} as never);
  const cleanup = async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  };
  return { store, operations, forgotten, cleanup };
}

test('pruning keeps the newest recovery points plus the rollback point and an open operation’s point', async () => {
  const f = await fixture(9);
  try {
    // The rollback point (the 8th newest) is protected while rollback is offered.
    f.store.set('installation', { id: 'i', release: 'frameleaf-v2' });
    f.store.set('rollback-point', { update: 'u', previous: 'frameleaf-v1', installed: 'frameleaf-v2', installationId: 'i', snapshot: id(8), at: Date.now() });
    // A failed operation's checkpoint (the 7th newest) may still be needed to resume or cancel it.
    const { operation } = f.store.start('update', 'k', {});
    operation.state = 'failed';
    operation.receipts['database-checkpoint'] = id(7);
    f.store.save(operation);

    await f.operations.prune();
    assert.equal(KEPT_RECOVERY_POINTS, 5);
    assert.deepEqual(f.forgotten, [[id(6), id(9)]]);
    await f.operations.prune();
    assert.equal(f.forgotten.length, 1, 'nothing more to prune');

    await assert.rejects(f.operations.deleteRecoveryPoint(id(8)), /recovery_point_protected/);
    await f.operations.deleteRecoveryPoint(id(1));
    assert.deepEqual(f.forgotten[1], [id(1)]);
  } finally {
    await f.cleanup();
  }
});

test('forget refuses an unknown point and never overlaps a backup', async () => {
  const known = 'a'.repeat(64);
  const calls: string[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let begin!: () => void;
  const begun = new Promise<void>((resolve) => (begin = resolve));
  const execute = async (_binary: string, args: string[]) => {
    if (args.includes('snapshots'))
      return JSON.stringify(args.includes('--no-lock') ? [{ id: known, time: '2026-01-01T00:00:00Z', paths: ['/c'], tags: ['frameleaf-manager-database', 'frameleaf-canonical'] }] : []);
    calls.push(args.includes('backup') ? 'backup' : args.includes('forget') ? `forget ${args.slice(-2).join(' ')}` : args.find((a) => a === 'check') ?? '');
    if (args.includes('backup')) {
      begin();
      await held;
      return JSON.stringify({ message_type: 'summary', snapshot_id: 'b'.repeat(64) });
    }
    return '';
  };
  const directory = await mkdtemp(join(tmpdir(), 'manager-forget-'));
  try {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(directory, 'recovery.json'), JSON.stringify({ databaseFormat: 'frameleaf-canonical' }));
    const backups = new Backups('/repo', '/key', execute);
    await assert.rejects(backups.forget(['c'.repeat(64)]), /unknown_snapshot/);
    const snapshot = backups.snapshot(directory, 'operation');
    const forget = backups.forget([known]);
    // However slow the runner, the backup is running first; then a prune that doesn't wait gets time to show itself.
    await begun;
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(calls, ['backup'], 'the prune waits for the backup');
    release();
    await Promise.all([snapshot, forget]);
    assert.deepEqual(calls, ['backup', 'check', `forget --prune ${known}`]);
  } finally {
    await rm(directory, { recursive: true });
  }
});

// FL-1849: restic never ignores a lock by itself, so one left by a killed restic would refuse every later backup.
test('a repository lock nothing holds any more is removed; one a restic may still hold stays', async () => {
  const repository = await mkdtemp(join(tmpdir(), 'manager-locks-'));
  try {
    await mkdir(join(repository, 'locks'));
    await writeFile(join(repository, 'config'), '');
    const key = join(repository, 'key');
    await writeFile(key, 'key');
    const now = Date.now();
    const gone = spawnSync(process.execPath, ['-e', '']).pid!;
    const self = 'a'.repeat(12), before = 'b'.repeat(12), other = 'c'.repeat(12);
    const at = (age: number) => new Date(now - age).toISOString();
    const locks: Record<string, { time?: string; hostname?: string; pid?: number; exclusive?: boolean; fresh?: boolean; stays: boolean }> = {
      'an earlier container of this Manager': { time: at(60_000), hostname: before, pid: process.pid, exclusive: true, stays: false },
      'this container, killed here': { time: at(0), hostname: self, pid: gone, stays: false },
      'this container before it restarted': { time: at(performance.now() + 60_000), hostname: self, pid: process.pid, stays: false },
      'long expired, whoever made it': { time: at(31 * 60_000), hostname: other, pid: 1, stays: false },
      'another machine whose clock is wrong, still refreshed': { time: at(31 * 60_000), hostname: other, pid: 1, fresh: true, stays: true },
      'a copied state folder’s container, not ended here': { time: at(60_000), hostname: 'd'.repeat(12), pid: gone, stays: true },
      'another machine, still refreshed': { time: at(4 * 60_000), hostname: other, pid: gone, exclusive: true, stays: true },
      'a name several machines can share': { time: at(60_000), hostname: 'tower', pid: gone, stays: true },
      'this container, running': { time: at(0), hostname: self, pid: process.pid, stays: true },
      'unreadable': { stays: true },
    };
    const ids = Object.fromEntries(Object.keys(locks).map((name, n) => [id(n + 1), name]));
    for (const [lock, name] of Object.entries(ids)) {
      const path = join(repository, 'locks', lock), { time, fresh } = locks[name];
      await writeFile(path, '');
      if (time && !fresh) await utimes(path, new Date(time), new Date(time));
    }
    const calls: string[][] = [];
    const execute = async (_binary: string, args: string[]) => {
      calls.push(args.slice(args.indexOf('--json') + 1));
      if (!args.includes('lock')) return '';
      assert.ok(args.includes('--no-lock'), 'reading a lock takes none');
      const { stays: _, fresh: _fresh, ...lock } = locks[ids[args[args.indexOf('lock') + 1]]];
      return JSON.stringify(lock);
    };
    const asked: string[] = [];
    const owner = containerLockOwner(async (host) => { asked.push(host); return host === before; }, self);
    assert.equal(owner.host, self);
    assert.equal(containerLockOwner(undefined, 'tower').host, null);
    await new Backups(repository, key, execute as never, owner).initialize();
    const left = (await readdir(join(repository, 'locks'))).map((lock) => ids[lock]);
    assert.deepEqual(new Set(left), new Set(Object.keys(locks).filter((name) => locks[name].stays)));
    assert.ok(!asked.includes('tower') && !asked.includes(self));
    assert.deepEqual(calls.at(-1), ['cat', 'config'], 'checked before the repository is opened');
  } finally {
    await rm(repository, { recursive: true });
  }
});

test('locks are checked before a backup, a restore and a prune, and opening waits for a prune', async () => {
  const repository = await mkdtemp(join(tmpdir(), 'manager-locks-order-'));
  try {
    await mkdir(join(repository, 'locks'));
    await writeFile(join(repository, 'config'), '');
    const key = join(repository, 'key');
    await writeFile(key, 'key');
    const known = 'a'.repeat(64), calls: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let begin!: () => void;
    const begun = new Promise<void>((resolve) => (begin = resolve));
    const execute = async (_binary: string, args: string[]) => {
      if (args.includes('snapshots'))
        return JSON.stringify([{ id: known, time: '2026-01-01T00:00:00Z', paths: ['/c'], tags: ['frameleaf-manager-database', 'frameleaf-canonical'] }]);
      if (args.includes('lock')) {
        calls.push('lock');
        return JSON.stringify({ time: new Date().toISOString(), hostname: 'b'.repeat(12), pid: 1 });
      }
      calls.push(args.includes('forget') ? 'forget' : 'config');
      if (args.includes('forget')) {
        begin();
        await held;
      }
      return '';
    };
    const backups = new Backups(repository, key, execute as never, { host: null, ended: async () => true });
    await writeFile(join(repository, 'locks', 'd'.repeat(64)), '');
    const pruned = backups.forget([known]);
    const opened = backups.initialize();
    await begun;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(calls, ['lock', 'forget']);
    release();
    await Promise.all([pruned, opened]);
    assert.deepEqual(calls, ['lock', 'forget', 'config']);
  } finally {
    await rm(repository, { recursive: true });
  }
});
