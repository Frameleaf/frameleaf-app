import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  type ChunkerParams,
  type Snapshot,
  type Source,
  type Store,
  Repository,
  S3Error,
  backup,
  find,
  memoryStore,
  prune,
  readFile,
  retain,
  s3Store,
  verify,
} from '../src/index.js';

const chunker: ChunkerParams = { min: 1024, avg: 4096, max: 16_384 };
const packTarget = 64 * 1024;
const rootKey = randomBytes(32);
const DAY = 86_400_000;
const everything = { policy: { keepLast: 1, keepDays: 0, keepMonthly: 0 }, minAgeDays: 0, packTarget };

function noise(length: number, seed: number) {
  const out = Buffer.alloc(length);
  let state = seed >>> 0;
  for (let index = 0; index < length; index++) {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    out[index] = state & 0xff;
  }
  return out;
}

/** A flat folder made of buffers. */
const folder = (files: Record<string, Buffer>): Source => ({
  async list() {
    return Object.entries(files).map(([name, body]) => ({
      name,
      type: 'file' as const,
      mode: 0o644,
      uid: 0,
      gid: 0,
      mtime: 0,
      size: body.length,
      key: createHash('sha256').update(body).digest('hex'),
    }));
  },
  async *read(path) {
    yield files[path[0]!]!;
  },
});

const content = async (repository: Repository, snapshot: Snapshot, name: string) => {
  const parts: Buffer[] = [];
  for await (const chunk of readFile(repository, (await find(repository, snapshot, [name]))!)) {
    parts.push(chunk);
  }
  return Buffer.concat(parts);
};

const first = { 'a-small.bin': noise(10_000, 1), 'b-old.bin': noise(200_000, 2), 'c-keep.bin': noise(60_000, 3) };
const second = {
  'a-small.bin': first['a-small.bin'],
  'c-keep.bin': first['c-keep.bin'],
  'd-new.bin': noise(30_000, 4),
};

/** Two backups: the second no longer has the large file. */
async function twoBackups() {
  const store = memoryStore();
  const repository = await Repository.init(store, { rootKey, chunker });
  const a = await backup(repository, folder(first), { packTarget });
  const b = await backup(repository, folder(second), { packTarget });
  return { store, repository, a, b };
}

const size = (store: { objects: Map<string, Buffer> }) =>
  [...store.objects.values()].reduce((sum, body) => sum + body.length, 0);

const copy = (store: { objects: Map<string, Buffer> }) => {
  const clone = memoryStore();
  for (const [key, body] of store.objects) {
    clone.objects.set(key, Buffer.from(body));
  }
  return clone;
};

const whole = async (store: Store, snapshotKey: string) => {
  const repository = await Repository.open(store, { rootKey });
  const report = await verify(repository, { readPack: () => true });
  expect(report).toMatchObject({ missing: [], damagedPacks: [], damagedSnapshots: [] });
  const snapshot = await repository.readSnapshot(snapshotKey);
  for (const [name, body] of Object.entries(second)) {
    expect((await content(repository, snapshot, name)).equals(body)).toBe(true);
  }
  return report;
};

describe('retain', () => {
  const now = new Date('2026-11-17T12:00:00Z');
  const at = (time: string) => ({ key: time, time });
  it('keeps recent backups, then the newest of each month, and always the last few', () => {
    const snapshots = [
      at('2025-09-01T02:00:00Z'),
      at('2026-06-10T02:00:00Z'),
      at('2026-07-01T02:00:00Z'),
      at('2026-07-20T02:00:00Z'),
      at('2026-11-12T02:00:00Z'),
      at('2026-11-13T02:00:00Z'),
      at('2026-11-15T02:00:00Z'),
      at('2026-11-16T02:00:00Z'),
      at('2026-11-17T02:00:00Z'),
    ];
    expect([...retain(snapshots, { keepLast: 1, keepDays: 3, keepMonthly: 6 }, now)].sort()).toEqual([
      '2026-06-10T02:00:00Z',
      '2026-07-20T02:00:00Z',
      '2026-11-13T02:00:00Z',
      '2026-11-15T02:00:00Z',
      '2026-11-16T02:00:00Z',
      '2026-11-17T02:00:00Z',
    ]);
  });

  it('never empties a repository, even with a clock set years ahead', () => {
    const snapshots = [at('2026-11-15T02:00:00Z'), at('2026-11-16T02:00:00Z'), at('not a date')];
    const kept = retain(snapshots, { keepLast: 1, keepDays: 0, keepMonthly: 0 }, new Date('2040-01-01T00:00:00Z'));
    expect([...kept].sort()).toEqual(['not a date']);
    expect(
      retain(snapshots.slice(0, 2), { keepLast: 0, keepDays: 0, keepMonthly: 0 }, new Date('2040-01-01T00:00:00Z'))
        .size,
    ).toBe(1);
  });
});

describe('prune', () => {
  it('removes an old backup and the data only it needed; what is left restores exactly', async () => {
    const { store, repository, a, b } = await twoBackups();
    const before = size(store);
    const report = await prune(repository, { ...everything, now: new Date(Date.now() + DAY) });

    expect(report).toMatchObject({ keptSnapshots: 1, removedSnapshots: [a.key] });
    expect(report.deletedPacks).toBeGreaterThanOrEqual(3);
    expect(report.repackedPacks).toBeGreaterThanOrEqual(1);
    expect(before - size(store)).toBeGreaterThan(180_000);
    expect((await store.list('i/')).length).toBe(1);
    await whole(store, b.key);

    // The next backup of the same files sends nothing and still finds everything.
    const again = await backup(await Repository.open(store, { rootKey }), folder(second), { packTarget });
    expect(again.snapshot.stats.storedBytes).toBe(0);
    expect(again.unchanged).toBe(3);
  });

  it('leaves packs younger than the minimum age alone', async () => {
    const { store, repository, a, b } = await twoBackups();
    const packs = (await store.list('p/')).length;
    const report = await prune(repository, { policy: everything.policy, now: new Date(Date.now() + DAY) });
    expect(report).toMatchObject({ removedSnapshots: [a.key], deletedPacks: 0, repackedPacks: 0 });
    expect((await store.list('p/')).length).toBe(packs);
    await whole(store, b.key);
  });

  it('refuses to thin a repository in which a kept backup is missing a piece', async () => {
    const { store, repository, b } = await twoBackups();
    const snapshot = await repository.readSnapshot(b.key);
    const chunk = (await find(repository, snapshot, ['d-new.bin']))!.chunks![0]!;
    await store.delete(repository.index.get(chunk)!.pack);
    await expect(prune(repository, { ...everything, now: new Date(Date.now() + DAY) })).rejects.toThrow();
    expect((await repository.listSnapshots()).length).toBe(2);
  });

  it('is safe to stop at any step: every remaining backup stays whole, and a second run finishes the job', async () => {
    const { store, b } = await twoBackups();
    const now = new Date(Date.now() + DAY);
    let finished = false;
    for (let stopAt = 1; !finished; stopAt++) {
      expect(stopAt).toBeLessThan(200);
      const attempt = copy(store);
      let changes = 0;
      const dying: Store = {
        get: (key, range) => attempt.get(key, range),
        list: (prefix) => attempt.list(prefix),
        // From the chosen step on, nothing more reaches storage: the process is gone.
        put: (key, body) => (++changes >= stopAt ? Promise.reject(new Error('stopped')) : attempt.put(key, body)),
        delete: (key) => (++changes >= stopAt ? Promise.reject(new Error('stopped')) : attempt.delete(key)),
      };
      await prune(await Repository.open(dying, { rootKey }), { ...everything, now }).then(
        () => (finished = true),
        (error: Error) => expect(error.message).toBe('stopped'),
      );
      await whole(attempt, b.key);
      await prune(await Repository.open(attempt, { rootKey }), { ...everything, now });
      await whole(attempt, b.key);
      expect((await attempt.list('s/')).map((object) => object.key)).toEqual([b.key]);
    }
  });

  it('only says what it would remove when asked for a dry run', async () => {
    const { store, repository, a } = await twoBackups();
    const before = [...store.objects.keys()].toSorted();
    const now = new Date(Date.now() + DAY);
    const told: string[] = [];
    const onRemove = (key: string) => void told.push(key);
    const preview = await prune(repository, { ...everything, now, dryRun: true, onRemove });
    expect(told).toEqual([]);

    expect([...store.objects.keys()].toSorted()).toEqual(before);
    expect(preview).toMatchObject({ keptSnapshots: 1, removedSnapshots: [a.key] });
    const done = await prune(await Repository.open(store, { rootKey }), { ...everything, now, onRemove });
    expect(told).toEqual([a.key]);
    expect(done).toMatchObject({
      removedSnapshots: preview.removedSnapshots,
      deletedPacks: preview.deletedPacks,
      repackedPacks: preview.repackedPacks,
    });
    // The estimate leaves out only the few bytes each new pack adds for itself.
    expect(preview.freedBytes).toBeGreaterThanOrEqual(done.freedBytes);
    expect(preview.freedBytes - done.freedBytes).toBeLessThan(4096);
  });

  it('keeps what the caller chooses, and the newest backup whatever it chooses', async () => {
    const { store, repository, a, b } = await twoBackups();
    const now = new Date(Date.now() + DAY);
    const seen: string[][] = [];
    const kept = await prune(repository, {
      minAgeDays: 0,
      packTarget,
      now,
      keep: (snapshots) => {
        seen.push(snapshots.map((snapshot) => snapshot.key));
        return [a.key, 's/000000000099-0000000000000000'];
      },
    });
    // The older one was asked for, the newest is kept anyway, and a name that is not a backup counts for nothing.
    expect(seen).toEqual([[a.key, b.key]]);
    expect(kept).toMatchObject({ keptSnapshots: 2, removedSnapshots: [] });

    const emptied = await prune(await Repository.open(store, { rootKey }), {
      minAgeDays: 0,
      packTarget,
      now,
      keep: () => [],
    });
    expect(emptied).toMatchObject({ keptSnapshots: 1, removedSnapshots: [a.key] });
    await whole(store, b.key);
  });
});

describe('verify', () => {
  it('passes a healthy repository and names what is missing or damaged', async () => {
    const { store, repository, a, b } = await twoBackups();
    expect(await verify(repository, { readPack: () => true })).toMatchObject({
      snapshots: 2,
      missing: [],
      damagedPacks: [],
      damagedSnapshots: [],
      packsRead: (await store.list('p/')).length,
    });

    // Remove a pack the newer backup needs, and change one byte in another pack.
    const newer = await repository.readSnapshot(b.key);
    const gone = repository.index.get((await find(repository, newer, ['d-new.bin']))!.chunks![0]!)!.pack;
    const hurt = (await store.list('p/')).map((object) => object.key).find((key) => key !== gone)!;
    await store.delete(gone);
    const damaged = store.objects.get(hurt)!;
    damaged[5] = damaged[5]! ^ 1;
    const sealed = store.objects.get(a.key)!;
    sealed[20] = sealed[20]! ^ 1;

    const report = await verify(repository, { readPack: () => true });
    expect(report.damagedPacks).toEqual([hurt]);
    expect(report.missing.length).toBeGreaterThan(0);
    expect(report.damagedSnapshots).toEqual([a.key]);
    expect(report.snapshots).toBe(1);
  });
});

describe('a check that does not finish, or finds damage', () => {
  it('reports its steps and stops when told to', async () => {
    const { store, repository } = await twoBackups();
    const steps: number[] = [];
    const packs = (await store.list('p/')).length;
    await verify(repository, { readPack: () => true, onProgress: ({ done, total }) => (steps.push(done), expect(total).toBe(2 + packs)) });
    expect(steps).toEqual(Array.from({ length: 2 + packs }, (_, index) => index));

    const stop = new AbortController();
    await expect(
      verify(repository, { signal: stop.signal, readPack: () => true, onProgress: ({ done }) => done === 2 && stop.abort() }),
    ).rejects.toThrow('aborted');
    expect(await store.list('d/')).toEqual([]);
  });

  it('does not call a pack damaged when storage could not be reached', async () => {
    const { store, repository } = await twoBackups();
    const get = store.get.bind(store);
    // Whole packs only: the folder lists read before them still answer.
    store.get = (key, range) => (key.startsWith('p/') && !range ? Promise.reject(new S3Error('unreachable', null, null)) : get(key, range));
    await expect(verify(repository, { readPack: () => true })).rejects.toThrow('unreachable');
    expect(await store.list('d/')).toEqual([]);
  });

  /** A repository seen through S3, so errors are the ones Cloud storage really gives. */
  const overS3 = async (held: Map<string, Buffer>, credentials: () => Promise<{ accessKeyId: string; secretAccessKey: string }>, refuses = (_key: string) => false) => {
    const server = createServer((request, response) => {
      const url = new URL(request.url!, 'http://storage');
      if (refuses(decodeURIComponent(url.pathname.slice('/bucket/'.length)))) {
        return response.writeHead(403).end('<Error><Code>AccessDenied</Code></Error>');
      }
      if (url.searchParams.has('list-type')) {
        const keys = [...held.keys()].filter((key) => key.startsWith(url.searchParams.get('prefix') ?? '')).sort();
        return response.end(`<ListBucketResult>${keys.map((key) => `<Contents><Key>${key}</Key><Size>${held.get(key)!.length}</Size><LastModified>2026-01-01T00:00:00Z</LastModified></Contents>`).join('')}</ListBucketResult>`);
      }
      const body = held.get(decodeURIComponent(url.pathname.slice('/bucket/'.length)));
      if (!body) return response.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>');
      const [, from, to] = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? '') ?? [];
      const start = from ? Number(from) : to ? Math.max(0, body.length - Number(to)) : 0;
      if (request.headers.range && start >= body.length) return response.writeHead(416).end('<Error><Code>InvalidRange</Code></Error>');
      return response.writeHead(200).end(body.subarray(start, from && to ? Number(to) + 1 : undefined));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    onTestFinished(() => void server.close());
    return s3Store({ endpoint: `http://127.0.0.1:${port}`, region: 'x', bucket: 'bucket', credentials, retryDelaysMs: [] });
  };
  const allowed = { accessKeyId: 'a', secretAccessKey: 'b' };

  it('does not call a pack damaged when the credentials for reading it are refused', async () => {
    const { store } = await twoBackups();
    let refuse = false;
    const remote = await overS3(store.objects, () => (refuse ? Promise.reject(new Error('cloud_unreachable')) : Promise.resolve(allowed)));
    const repository = await Repository.open(remote, { rootKey });
    const found: string[] = [];
    const check = verify(repository, { readPack: () => true, onDamage: (pack) => found.push(pack), onProgress: ({ done }) => (refuse = done >= 2) });
    await expect(check).rejects.toThrow('cloud_unreachable');
    expect(found).toEqual([]);
  });

  it('does not call a pack damaged when storage refuses to hand it over', async () => {
    const { store } = await twoBackups();
    let refuse = false;
    const remote = await overS3(store.objects, () => Promise.resolve(allowed), (key) => refuse && key.startsWith('p/'));
    const repository = await Repository.open(remote, { rootKey });
    const found: string[] = [];
    const check = verify(repository, { readPack: () => true, onDamage: (pack) => found.push(pack), onProgress: ({ done }) => (refuse = done >= 2) });
    await expect(check).rejects.toMatchObject({ status: 403, code: 'AccessDenied' });
    expect(found).toEqual([]);
  });

  it('takes a pack cut short to nothing as damage, and the check goes on', async () => {
    const { store, repository: before, b } = await twoBackups();
    const chunk = (await find(before, await before.readSnapshot(b.key), ['c-keep.bin']))!.chunks![0]!;
    const hurt = before.index.get(chunk)!.pack;
    store.objects.set(hurt, Buffer.alloc(0));
    // One no index mentions, as a stopped run leaves behind: its trailer is asked for while the index loads.
    store.objects.set(`p/${'0'.repeat(32)}`, Buffer.alloc(0));
    const repository = await Repository.open(await overS3(store.objects, () => Promise.resolve(allowed)), { rootKey });
    const report = await verify(repository, { readPack: () => true, recordDamage: false });
    expect(report.damagedPacks).toContain(hurt);
    expect(report.unsafe).toBeGreaterThan(0);
  });

  it('ends when the drive is gone, instead of calling every pack damaged', async () => {
    const { store, repository } = await twoBackups();
    const check = verify(repository, { readPack: () => true, onProgress: ({ done }) => done === 2 && store.objects.clear() });
    await expect(check).rejects.toThrow('No such object: config');
  });

  it('finds a folder list that does not open, and the next backup stores it again', async () => {
    const { store, repository, b } = await twoBackups();
    const { pack, offset } = repository.index.get((await repository.readSnapshot(b.key)).tree)!;
    const body = store.objects.get(pack)!;
    body[offset + 20] = body[offset + 20]! ^ 1;
    const report = await verify(repository);
    expect(report).toMatchObject({ damagedPacks: [pack], missing: [], damageRecorded: true });
    expect(report.unsafe).toBeGreaterThan(0);

    const later = await Repository.open(store, { rootKey });
    const c = await backup(later, folder(second), { packTarget });
    expect(await verify(later)).toMatchObject({ damagedPacks: [], missing: [], unsafe: 0 });
    for (const [name, bytes] of Object.entries(second)) {
      expect((await content(later, c.snapshot, name)).equals(bytes)).toBe(true);
    }
  });

  it('counts what is in a pack the caller knows to be damaged', async () => {
    const { repository, b } = await twoBackups();
    const known = repository.index.get((await find(repository, await repository.readSnapshot(b.key), ['c-keep.bin']))!.chunks![0]!)!.pack;
    expect((await verify(repository, { knownDamaged: [known] })).unsafe).toBeGreaterThan(0);
    expect((await verify(repository)).unsafe).toBe(0);
  });

  it('counts pieces only a damaged pack holds until a new backup has stored them again', async () => {
    const { store, repository, b } = await twoBackups();
    const newer = await repository.readSnapshot(b.key);
    const hurt = repository.index.get((await find(repository, newer, ['c-keep.bin']))!.chunks![0]!)!.pack;
    const body = store.objects.get(hurt)!;
    body[5] = body[5]! ^ 1;
    expect((await verify(repository, { readPack: () => true })).unsafe).toBeGreaterThan(0);
    // Remembered by a later check that reads no pack at all.
    expect((await verify(repository)).unsafe).toBeGreaterThan(0);
    await backup(repository, folder({ ...first, ...second }), { packTarget });
    expect((await verify(repository, { readPack: () => true })).unsafe).toBe(0);
  });

  it('a newest backup that no longer opens does not stop the next one', async () => {
    const { store, repository, a, b } = await twoBackups();
    const sealed = store.objects.get(b.key)!;
    sealed[20] = sealed[20]! ^ 1;
    const c = await backup(repository, folder(second), { packTarget });
    expect(c.snapshot).toMatchObject({ seq: 3, parent: a.key });
    expect((await content(repository, c.snapshot, 'd-new.bin')).equals(second['d-new.bin'])).toBe(true);
  });
});

describe('damaged packs', () => {
  /** Changes one byte of what a piece is stored as. */
  const spoil = (store: { objects: Map<string, Buffer> }, { pack, offset }: { pack: string; offset: number }) => {
    const body = store.objects.get(pack)!;
    body[offset + 20] = body[offset + 20]! ^ 1;
  };
  const restores = async (store: Store, key: string, files: Record<string, Buffer>) => {
    const repository = await Repository.open(store, { rootKey });
    await repository.loadIndex();
    const snapshot = await repository.readSnapshot(key);
    for (const [name, body] of Object.entries(files)) {
      expect((await content(repository, snapshot, name)).equals(body)).toBe(true);
    }
  };

  it('a backup stores a folder list again when it finds it damaged itself, before any check has', async () => {
    const { store, repository, b } = await twoBackups();
    spoil(store, repository.index.get((await repository.readSnapshot(b.key)).tree)!);
    const c = await backup(await Repository.open(store, { rootKey }), folder(second), { packTarget });
    await restores(store, c.key, second);
    expect(await verify(await Repository.open(store, { rootKey }))).toMatchObject({ newestComplete: true, unsafe: 0 });
  });

  it('a backup stores a large file’s chunk list again when its pack is damaged, even while the list still opens', async () => {
    const files = { 'large.bin': noise(8_000_000, 7) };
    const store = memoryStore();
    const repository = await Repository.init(store, { rootKey, chunker });
    const a = await backup(repository, folder(files), { packTarget });
    const [list] = (await find(repository, a.snapshot, ['large.bin']))!.lists!;
    const { pack } = repository.index.get(list!)!;
    const b = await backup(repository, folder(files), { packTarget, knownDamaged: [pack] });
    expect(repository.index.get((await find(repository, b.snapshot, ['large.bin']))!.lists![0]!)!.pack).not.toBe(pack);
    expect(await verify(repository, { knownDamaged: [pack] })).toMatchObject({ newestComplete: true, unsafe: 0 });
  });

  it('a backup that finds damage part-way also stores again what it had already reused from that pack', async () => {
    const files = { 'a.bin': noise(8_000_000, 7), 'b.bin': noise(8_000_000, 8), 'c.bin': noise(50_000, 9) };
    const store = memoryStore();
    const repository = await Repository.init(store, { rootKey, chunker });
    const a = await backup(repository, folder(files), { packTarget: 64 * 1024 * 1024 });
    const listOf = async (name: string) => repository.index.get((await find(repository, a.snapshot, [name]))!.lists![0]!)!;
    expect((await listOf('a.bin')).pack).toBe((await listOf('b.bin')).pack);
    spoil(store, await listOf('b.bin'));
    let restarts = 0;
    const b = await backup(repository, folder(files), { packTarget, onRestart: () => restarts++ });
    expect(restarts).toBe(1);
    expect(b.snapshot.stats).toMatchObject({ files: 3, bytes: 16_050_000 });
    expect(await verify(await Repository.open(store, { rootKey }))).toMatchObject({ newestComplete: true });
    await restores(store, b.key, files);
  });

  it('a restore reads the piece stored again even when the damage could not be noted', async () => {
    const { store, repository, b } = await twoBackups();
    const hurt = repository.index.get((await repository.readSnapshot(b.key)).tree)!;
    spoil(store, hurt);
    // No room for notes, and a listing that names the newest index first.
    let newest = Date.now();
    const times = new Map<string, Date>();
    const noNotes: Store = {
      ...store,
      put: (key, body) => {
        times.set(key, new Date((newest += 1000)));
        return key.startsWith('d/') ? Promise.reject(new Error('refused')) : store.put(key, body);
      },
      list: async (prefix) =>
        (await store.list(prefix)).map((object) => ({ ...object, modified: times.get(object.key) ?? object.modified })).toReversed(),
    };
    // Told at once, so a run that is stopped right after has said it too.
    const stop = new AbortController();
    const unnoted: string[] = [];
    const onUnnoted = (pack: string) => {
      unnoted.push(pack);
      stop.abort();
    };
    const stopped = backup(await Repository.open(noNotes, { rootKey }), folder(second), { packTarget, signal: stop.signal, onUnnoted });
    await expect(stopped).rejects.toThrow();
    expect(unnoted).toEqual([hurt.pack]);
    const c = await backup(await Repository.open(noNotes, { rootKey }), folder(second), { packTarget });
    expect(await store.list('d/')).toEqual([]);
    await restores(noNotes, c.key, second);
  });

  it('tells damage only an older backup has from damage in the newest', async () => {
    const { store, repository, a, b } = await twoBackups();
    const old = (await find(repository, a.snapshot, ['b-old.bin']))!.chunks!;
    spoil(store, repository.index.get(old[Math.floor(old.length / 2)]!)!);
    const older = await verify(repository, { readPack: () => true, recordDamage: false });
    expect(older.newestComplete).toBe(true);
    expect(older.unsafe).toBeGreaterThan(0);
    // Backing up again can't bring the older one back, and the newest stays complete.
    await backup(repository, folder(second), { packTarget, knownDamaged: older.damagedPacks });
    const again = await verify(repository, { knownDamaged: older.damagedPacks });
    expect(again.newestComplete).toBe(true);
    expect(again.unsafe).toBeGreaterThan(0);

    const kept = (await find(repository, b.snapshot, ['c-keep.bin']))!.chunks![0]!;
    spoil(store, repository.index.get(kept)!);
    expect((await verify(repository, { readPack: () => true, recordDamage: false })).newestComplete).toBe(false);
  });

  it('are noted by verify, stored again by the next backup, and removed by prune once nothing needs them', async () => {
    const { store, repository, b } = await twoBackups();
    const newer = await repository.readSnapshot(b.key);
    const hurt = repository.index.get((await find(repository, newer, ['c-keep.bin']))!.chunks![0]!)!.pack;
    const damaged = store.objects.get(hurt)!;
    damaged[5] = damaged[5]! ^ 1;

    const report = await verify(repository, { readPack: () => true });
    expect(report.damagedPacks).toEqual([hurt]);
    expect(report.damageRecorded).toBe(true);
    expect(await store.list('d/')).toHaveLength(1);
    // Checking again notes nothing new.
    await verify(repository, { readPack: () => true });
    expect(await store.list('d/')).toHaveLength(1);

    // A later run, in a new process, knows the pack is damaged and does not point the new backup at it.
    const later = await Repository.open(store, { rootKey });
    await later.loadIndex();
    expect([...later.suspectPacks]).toEqual([hurt]);
    const c = await backup(later, folder(second), { packTarget });
    expect(c.snapshot.stats.storedBytes).toBeGreaterThan(0);
    const reopened = await Repository.open(store, { rootKey });
    await reopened.loadIndex();
    const snapshot = await reopened.readSnapshot(c.key);
    for (const [name, body] of Object.entries(second)) {
      for (const id of (await find(reopened, snapshot, [name]))!.chunks ?? []) {
        expect(reopened.index.get(id)!.pack).not.toBe(hurt);
      }
      expect((await content(reopened, snapshot, name)).equals(body)).toBe(true);
    }

    // Nothing kept needs the damaged pack any more: prune deletes it, and its note with it.
    await prune(reopened, everything);
    expect(store.objects.has(hurt)).toBe(false);
    expect(await store.list('d/')).toEqual([]);
  });

  it('still lend their healthy pieces to a restore when nothing else holds them', async () => {
    const { store, repository, b } = await twoBackups();
    const newer = await repository.readSnapshot(b.key);
    const chunk = (await find(repository, newer, ['c-keep.bin']))!.chunks![0]!;
    await repository.recordDamagedPacks([repository.index.get(chunk)!.pack]);
    const later = await Repository.open(store, { rootKey });
    await later.loadIndex();
    // Not reused by a backup, but still read: most of a damaged pack usually opens.
    expect(later.holds(chunk)).toBe(false);
    expect((await content(later, await later.readSnapshot(b.key), 'c-keep.bin')).equals(second['c-keep.bin'])).toBe(true);
  });
});

describe('a backup that cannot go on', () => {
  it('ends when storage fails, instead of calling the file unreadable', async () => {
    const store = memoryStore();
    const failing: Store = {
      ...store,
      put: (key, body) => (key.startsWith('p/') ? Promise.reject(new Error('disk full')) : store.put(key, body)),
    };
    const repository = await Repository.open(await Repository.init(store, { rootKey, chunker }).then(() => failing), {
      rootKey,
    });
    await expect(backup(repository, folder(first), { packTarget })).rejects.toThrow('disk full');
    expect(await store.list('s/')).toEqual([]);
  });

  it('keeps what it stored when it is stopped, so the next run sends none of it again', async () => {
    const store = memoryStore();
    const repository = await Repository.init(store, { rootKey, chunker });
    const stop = new AbortController();
    const inner = folder(first);
    const source: Source = {
      list: (path) => inner.list(path),
      read: (path) => (path[0] === 'c-keep.bin' && stop.abort(), inner.read(path)),
    };
    const stopped = await backup(repository, source, { packTarget, signal: stop.signal }).catch(
      (error: Error) => error,
    );
    expect((stopped as Error).name).toBe('AbortError');
    expect(await store.list('s/')).toEqual([]);
    expect((await store.list('p/')).length).toBeGreaterThan(2);

    const reopened = await Repository.open(store, { rootKey });
    const resumed = await backup(reopened, folder(first), { packTarget });
    expect(resumed.snapshot.stats.storedBytes).toBeLessThan(80_000);
    expect((await content(reopened, resumed.snapshot, 'b-old.bin')).equals(first['b-old.bin'])).toBe(true);
  });
});
