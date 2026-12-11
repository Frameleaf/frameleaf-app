import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jxlRecompress, jxlReconstruct } from 'src/utils/cloud-backup-jxl.js';

const hasTools = (() => {
  try {
    execFileSync('cjxl', ['--version'], { stdio: 'ignore' });
    execFileSync('djxl', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const FIXTURES = join(import.meta.dirname, '../../test/fixtures');
const sha256 = (body: Buffer) => createHash('sha256').update(body).digest('hex');

/** Every JPEG among the server's fixtures: ordinary ones, and ones cameras and tools get wrong. */
const jpegs = async () =>
  (await readdir(FIXTURES, { recursive: true }))
    .filter((name) => /\.jpe?g$/i.test(name))
    .map((name) => join(FIXTURES, name))
    .toSorted();

/** FL-1033. Runs where `cjxl` and `djxl` are installed (the server image, a developer's machine). */
describe.skipIf(!hasTools)('lossless JPEG XL for Cloud Backup (FL-1033)', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'frameleaf-jxl-spec-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('brings every JPEG it stores as JPEG XL back byte for byte, and leaves the rest as they are', async () => {
    const stored: string[] = [];
    for (const path of await jpegs()) {
      const original = await readFile(path);
      const recon = await jxlRecompress(path);
      if (!recon) {
        // a JPEG the tools refuse or cannot give back exactly is stored as it is
        continue;
      }
      try {
        expect(recon.original).toEqual({ sha256: sha256(original), size: original.length });
        expect((await stat(recon.path)).size).toBeLessThan(original.length);
        const back = join(root, `back-${stored.length}.jpg`);
        await jxlReconstruct(recon.path, back);
        expect((await readFile(back)).equals(original)).toBe(true);
        // only this server can read the photo it brought back
        expect((await stat(back)).mode & 0o777).toBe(0o600);
        stored.push(path);
      } finally {
        await recon.cleanup();
      }
      // nothing of the work is left behind
      await expect(stat(recon.path)).rejects.toThrow(/ENOENT/);
    }
    // the ordinary ones at least: a baseline and a progressive JPEG
    expect(stored.some((path) => path.endsWith('baseline.jpg'))).toBe(true);
    expect(stored.some((path) => path.endsWith('progressive.jpg'))).toBe(true);
    // the original is never touched
    for (const path of stored) {
      expect((await stat(path)).size).toBeGreaterThan(0);
    }
  }, 120_000);

  it('stores what is not a JPEG as it is', async () => {
    const notJpeg = join(root, 'named.jpg');
    await writeFile(notJpeg, randomBytes(4096));
    await expect(jxlRecompress(notJpeg)).resolves.toBeNull();
    // starts like a JPEG and is not one
    const broken = join(root, 'broken.jpg');
    await writeFile(broken, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(4096)]));
    await expect(jxlRecompress(broken)).resolves.toBeNull();
    await expect(jxlRecompress(join(root, 'gone.jpg'))).resolves.toBeNull();
  });

  it('refuses a damaged JPEG XL and writes nothing', async () => {
    const path = (await jpegs()).find((name) => name.endsWith('baseline.jpg'))!;
    const recon = (await jxlRecompress(path))!;
    const damaged = join(root, 'damaged.jxl');
    const body = await readFile(recon.path);
    await recon.cleanup();
    await writeFile(damaged, body.subarray(0, Math.floor(body.length / 2)));
    const target = join(root, 'out.jpg');
    await expect(jxlReconstruct(damaged, target)).rejects.toThrow();
    await expect(stat(target)).rejects.toThrow(/ENOENT/);
    // never over something that is there
    await writeFile(target, 'mine');
    await expect(jxlReconstruct(damaged, target)).rejects.toThrow(/EEXIST/);
    expect((await readFile(target)).toString()).toBe('mine');
  });
});
