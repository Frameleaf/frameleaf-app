import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  LOCKED_TEMP_NAME,
  lockedTempPath,
  pathsBeingReplaced,
  sealedOwnerKeyIdOrUnreadable,
  unreadableLockedKeyId,
} from 'src/utils/locked-backup.js';

describe('sealedOwnerKeyIdOrUnreadable (FL-1500)', () => {
  let folder: string;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'locked-backup-'));
  });
  afterEach(() => rm(folder, { recursive: true, force: true }));

  it('reports a header that does not parse', async () => {
    const path = join(folder, 'IMG_1.jpg');
    await writeFile(path, Buffer.concat([Buffer.from('FLLK', 'ascii'), Buffer.from('not a header')]));
    await expect(sealedOwnerKeyIdOrUnreadable(path)).resolves.toBe(unreadableLockedKeyId(path));
  });

  it('throws a filesystem error instead of calling the file unreadable', async () => {
    await expect(sealedOwnerKeyIdOrUnreadable(join(folder, 'gone.jpg'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('lockedTempPath', () => {
  it.each(['IMG_1.jpg', `${'写'.repeat(83)}.jpg`])(
    'names a temporary file that fits and that a backup traces back to %s',
    async (name) => {
      const folder = await mkdtemp(join(tmpdir(), 'locked-temp-'));
      try {
        const path = join(folder, name);
        const temporary = lockedTempPath(path);
        expect(Buffer.byteLength(basename(temporary))).toBeLessThanOrEqual(255);
        expect(basename(temporary)).toMatch(LOCKED_TEMP_NAME);
        await writeFile(temporary, '');
        await expect(pathsBeingReplaced([path, join(folder, 'other.jpg')])).resolves.toEqual(new Set([path]));
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    },
  );
});
