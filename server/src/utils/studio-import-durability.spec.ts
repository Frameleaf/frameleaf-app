import { link, mkdtemp, open, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  type KnownDigests,
  assertSameOwnedInode,
  carryDigest,
  digestOf,
  syncAncestors,
} from 'src/utils/studio-import-durability.js';

describe('digests read before the locks (FL-2211)', () => {
  const setup = async () => {
    const folder = await mkdtemp(join(tmpdir(), 'frameleaf-digest-'));
    onTestFinished(() => rm(folder, { recursive: true, force: true }));
    const path = join(folder, 'file');
    await writeFile(path, 'good');
    // whole seconds, so the times can be put back exactly
    await utimes(path, 1000, 1000);
    const handle = await open(path, 'r');
    onTestFinished(() => handle.close());
    const known: KnownDigests = new Map();
    const stat = () => handle.stat({ bigint: true });
    const digest = async () => digestOf(handle, await stat(), known);
    return { path, known, stat, digest, good: await digest() };
  };

  it('reads again a file rewritten with its times put back, even when its link count changed too', async () => {
    const { path, digest, good } = await setup();
    await writeFile(path, 'evil');
    await utimes(path, 1000, 1000);
    await link(path, `${path}.2`);
    expect(await digest()).not.toBe(good);
  });

  it('keeps a digest across our own link, and only one that was current before it', async () => {
    const { path, known, stat, good } = await setup();
    const [key] = known.keys();
    const before = await stat();
    await link(path, `${path}.2`);
    const after = await stat();
    carryDigest(before, after, known);
    expect(known.get(key)).toEqual({ sha256: good, ctimeNs: after.ctimeNs });

    await writeFile(path, 'evil');
    await utimes(path, 1000, 1000);
    const rewritten = await stat();
    await link(path, `${path}.3`);
    carryDigest(rewritten, await stat(), known);
    expect(known.get(key)!.ctimeNs).toBe(after.ctimeNs);
  });
});

describe('import namespace barriers (synthetic paths)', () => {
  it('includes new owner/project entries and stops at the first failed barrier', async () => {
    const seen: string[] = [];
    await expect(
      syncAncestors('/exports/o/p', '/exports', (path) => {
        seen.push(path);
        if (path === '/exports/o') throw new Error('directory_barrier_failed');
        return Promise.resolve();
      }),
    ).rejects.toThrow('directory_barrier_failed');
    expect(seen).toEqual(['/exports/o/p', '/exports/o']);
  });

  it('covers the complete ancestry including the anchor', async () => {
    const seen: string[] = [];
    await syncAncestors('/exports/o/p', '/exports', (path) => {
      seen.push(path);
      return Promise.resolve();
    });
    expect(seen).toEqual(['/exports/o/p', '/exports/o', '/exports']);
  });

  it.each(['/outside', '/exports/../other', 'relative'])(
    'refuses an outside or noncanonical path: %s',
    async (leaf) => {
      const seen: string[] = [];
      await expect(
        syncAncestors(leaf, '/exports', (path) => {
          seen.push(path);
          return Promise.resolve();
        }),
      ).rejects.toThrow();
      expect(seen).toEqual([]);
    },
  );

  it('syncs an anchor that is itself the leaf', async () => {
    const seen: string[] = [];
    await syncAncestors('/exports', '/exports', (path) => {
      seen.push(path);
      return Promise.resolve();
    });
    expect(seen).toEqual(['/exports']);
  });

  it.each([
    { dev: '9', ino: '2', size: 4 },
    { dev: '1', ino: '3', size: 4 },
    { dev: '1', ino: '2', size: 5 },
  ])('refuses foreign inode/device/size %j', (other) => {
    expect(() => assertSameOwnedInode({ dev: '1', ino: '2', size: 4 }, other)).toThrow('publication_identity_changed');
  });
});
