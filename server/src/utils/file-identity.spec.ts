import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isSameDirectoryEntry } from 'src/utils/file-identity.js';

describe('isSameDirectoryEntry (FL-2160)', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'file-identity-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('recognizes non-normalized spellings, symlinked parent folders, and file symlinks as one entry', async () => {
    const dir = join(root, 'real');
    const aliasDir = join(root, 'alias');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'photo.jpg');
    const fileLink = join(dir, 'kept-link.jpg');
    await writeFile(file, 'bytes');
    await symlink(dir, aliasDir);
    await symlink(file, fileLink);

    await expect(isSameDirectoryEntry(file, join(root, 'real', '.', 'photo.jpg'))).resolves.toBe(true);
    await expect(isSameDirectoryEntry(file, join(aliasDir, 'photo.jpg'))).resolves.toBe(true);
    await expect(isSameDirectoryEntry(file, fileLink)).resolves.toBe(true);
    await expect(isSameDirectoryEntry(fileLink, file)).resolves.toBe(true);
  });

  it('distinguishes separate hard links and separate files from aliased spellings', async () => {
    const dir = join(root, 'real');
    await mkdir(dir, { recursive: true });
    const first = join(dir, 'first.jpg');
    const hardlink = join(dir, 'hardlink.jpg');
    const separate = join(dir, 'separate.jpg');
    await writeFile(first, 'bytes');
    await link(first, hardlink);
    await writeFile(separate, 'bytes');

    await expect(isSameDirectoryEntry(first, hardlink)).resolves.toBe(false);
    await expect(isSameDirectoryEntry(first, separate)).resolves.toBe(false);
  });
});
