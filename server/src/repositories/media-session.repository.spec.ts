import { chmod, mkdtemp, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StorageCore } from 'src/cores/storage.core.js';
import { MediaSessionRepository } from 'src/repositories/media-session.repository.js';

describe(MediaSessionRepository.name, () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'frameleaf-session-key-'));
    vi.spyOn(StorageCore, 'getMediaLocation').mockReturnValue(directory);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });
  it('shares a private persisted key across repository instances and tightens broad permissions instead of refusing them', async () => {
    const session = { domains: ['example.org'], password: 'fixture-only' };
    const [a, b] = await Promise.all([
      new MediaSessionRepository().encrypt('owner', 'a', session),
      new MediaSessionRepository().encrypt('owner', 'b', session),
    ]);
    expect(await new MediaSessionRepository().decrypt('owner', 'a', a)).toEqual(session);
    expect(await new MediaSessionRepository().decrypt('owner', 'b', b)).toEqual(session);
    const key = join(directory, '.frameleaf-media', 'session.key');
    expect((await stat(key)).mode & 0o777).toBe(0o600);
    // FL-1961: a NAS share that loosens the folder and key must not lock the owner out of their sign-ins.
    await chmod(join(directory, '.frameleaf-media'), 0o777);
    await chmod(key, 0o666);
    expect(await new MediaSessionRepository().decrypt('owner', 'a', a)).toEqual(session);
    expect((await stat(key)).mode & 0o777).toBe(0o600);
    expect((await stat(join(directory, '.frameleaf-media'))).mode & 0o777).toBe(0o700);
  });
  it('refuses a symlink credential directory', async () => {
    await symlink(tmpdir(), join(directory, '.frameleaf-media'));
    await expect(new MediaSessionRepository().encrypt('owner', 'a', { domains: ['example.org'] })).rejects.toThrow();
  });
});
