import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, readlink, rm, symlink, chmod, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
const require = createRequire(import.meta.url);
const { freeze, copy, verify, compare, manifestLines, withoutMode } = require('../media-copy.cjs');

async function fixture(run: (source: string, destination: string, manifest: string, cancel: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'manager-media-move-'));
  const source = join(root, 'source'),
    destination = join(root, 'destination');
  await mkdir(source);
  await mkdir(destination);
  try {
    await run(source, destination, join(root, 'manifest.json'), join(root, 'cancel'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('copy independently verifies all bytes and preserves POSIX metadata and empty directories', async () => {
  await fixture(async (source, destination, manifest, cancel) => {
    await mkdir(join(source, 'empty'));
    await writeFile(join(source, '写真\n name.jpg'), 'original');
    await writeFile(join(source, 'zero'), '');
    await chmod(join(source, 'zero'), 0o640);
    await utimes(join(source, 'zero'), 100000, 100000);
    const before = await freeze(source, manifest);
    await copy(source, destination, manifest, cancel);
    await verify(source, destination, manifest);
    assert.equal(before.files, 2);
    assert.equal(before.bytes, 8);
    assert.equal(await readFile(join(source, '写真\n name.jpg'), 'utf8'), 'original');
    assert.equal((await stat(join(destination, 'zero'))).mode & 0o777, 0o640);
    assert.equal((await stat(join(destination, 'zero'))).mtimeMs, 100000000);
    assert.ok((await stat(join(destination, 'empty'))).isDirectory());
  });
});
test('source links are refused without following them', async () => {
  await fixture(async (source, _destination, manifest) => {
    await symlink('/outside-the-authorized-library', join(source, 'link'));
    await assert.rejects(freeze(source, manifest), /unsupported_media_entry/);
  });
});
test("Frameleaf's landmark-icon link is copied as a link, at the thumbnails root or in a library's thumbs (FL-2050)", async () => {
  for (const prefix of ['', 'thumbs/']) {
    await fixture(async (source, destination, manifest, cancel) => {
      await mkdir(join(source, prefix, '.landmark-icons', 'v1'), { recursive: true });
      await writeFile(join(source, prefix, '.landmark-icons', 'v1', 'icons.json'), '{}');
      await symlink('v1', join(source, prefix, '.landmark-icons', 'current'));
      await freeze(source, manifest);
      await copy(source, destination, manifest, cancel);
      // A retry copies over the link already in the destination.
      await copy(source, destination, manifest, cancel);
      await verify(source, destination, manifest);
      assert.equal(await readlink(join(destination, prefix, '.landmark-icons', 'current')), 'v1');
      assert.equal(await readFile(join(destination, prefix, '.landmark-icons', 'current', 'icons.json'), 'utf8'), '{}');
      await rm(join(destination, prefix, '.landmark-icons', 'current'));
      await symlink('v2', join(destination, prefix, '.landmark-icons', 'current'));
      await assert.rejects(verify(source, destination, manifest), /media_copy_mismatch/);
    });
  }
});
test('any other link, or the landmark-icon link aimed outside its folder, is still refused', async () => {
  for (const [path, target] of [
    ['.landmark-icons/current', '/outside-the-authorized-library'],
    ['.landmark-icons/current', '../thumbs'],
    ['.landmark-icons/current', '..'],
    ['.landmark-icons/other', 'v1'],
    ['current', 'v1'],
    ['library/.landmark-icons/current', 'v1'],
  ]) {
    await fixture(async (source, _destination, manifest) => {
      await mkdir(join(source, path, '..', 'v1'), { recursive: true });
      await symlink(target, join(source, path));
      await assert.rejects(freeze(source, manifest), /unsupported_media_entry/, `${path} -> ${target}`);
    });
  }
});
test('a changed permission mode refuses verification where the filesystem keeps modes', async () => {
  await fixture(async (source, destination, manifest, cancel) => {
    await writeFile(join(source, 'photo.jpg'), 'original');
    await chmod(join(source, 'photo.jpg'), 0o640);
    await freeze(source, manifest);
    await copy(source, destination, manifest, cancel);
    await chmod(join(destination, 'photo.jpg'), 0o604);
    await assert.rejects(verify(source, destination, manifest), /media_copy_mismatch/);
  });
});
test('a destination that ignores chmod (UGOS ugacl) is found by the probe, which leaves nothing behind (FL-2151)', async () => {
  await fixture(async (source, destination, manifest, cancel) => {
    await writeFile(join(source, 'photo.jpg'), 'original');
    await freeze(source, manifest);
    // The probe's chmod is ignored, as on UGOS; cp itself runs in its own process.
    const fs = require('node:fs/promises');
    const ignored = mock.method(fs, 'chmod', async () => {});
    try {
      await copy(source, destination, manifest, cancel);
    } finally {
      ignored.mock.restore();
    }
    assert.deepEqual(await readdir(destination), ['photo.jpg'], 'the probe file is removed');
    await stat(join(manifest, '..', 'modes-not-kept'));
    await verify(source, destination, manifest);
    // A destination that keeps modes clears the marker again.
    await copy(source, destination, manifest, cancel);
    await assert.rejects(stat(join(manifest, '..', 'modes-not-kept')), { code: 'ENOENT' });
  });
});
test("the probe never touches a copied entry of its name, and a retry clears a probe left behind (FL-2151)", async () => {
  await fixture(async (source, destination, manifest, cancel) => {
    await mkdir(join(source, '.frameleaf-mode-probe'));
    await writeFile(join(source, '.frameleaf-mode-probe', 'photo.jpg'), 'original');
    await writeFile(join(source, '.frameleaf-mode-probe-00112233aabbccdd'), 'copied');
    await freeze(source, manifest);
    await copy(source, destination, manifest, cancel);
    // An interrupted probe's file is left behind; the retry removes it and keeps the copied entries.
    await writeFile(join(destination, '.frameleaf-mode-probe-ffeeddccbbaa9988'), '');
    await copy(source, destination, manifest, cancel);
    await verify(source, destination, manifest);
    assert.deepEqual((await readdir(destination)).sort(), ['.frameleaf-mode-probe', '.frameleaf-mode-probe-00112233aabbccdd']);
  });
});
test('without the mode, every other field is still compared exactly (FL-2151)', async () => {
  // On UGOS the modes differ while getfacl matches; on Linux getfacl shows the mode, so the manifest stands in.
  await fixture(async (source, _destination, manifest) => {
    await writeFile(join(source, 'photo.jpg'), 'original');
    await freeze(source, manifest);
    const original = await readFile(manifest, 'utf8');
    const rewrite = (change: (entry: any) => void) =>
      writeFile(
        manifest,
        original
          .split('\n')
          .map((line) => {
            if (!line) return line;
            const entry = JSON.parse(line);
            change(entry);
            return JSON.stringify(entry);
          })
          .join('\n'),
      );
    await rewrite((entry) => (entry.mode = entry.directory ? 0o70 : 0));
    await compare(source, manifest, 'media_copy_mismatch', withoutMode);
    await assert.rejects(compare(source, manifest, 'media_copy_mismatch'), /media_copy_mismatch/);
    for (const field of ['sha256', 'uid', 'mtime']) {
      await rewrite((entry) => {
        entry.mode = 0;
        if (entry[field] !== undefined) entry[field] = field === 'uid' ? entry.uid + 1 : '0';
      });
      await assert.rejects(compare(source, manifest, 'media_copy_mismatch', withoutMode), /media_copy_mismatch/, field);
    }
  });
});
test('without the mode, what Linux derives from it is left out too, and named ACL entries are not', () => {
  // getfacl and getfattr as the Linux helper records them.
  const line = (mode: number, acl: string[], attributes: string[]) =>
    JSON.stringify({ path: 'photo.jpg', mode, uid: 1000, metadata: { acl: acl.join('\n'), attributes: attributes.join('\n') }, sha256: 'a' });
  const kept = line(0o640, ['user::rw-', 'user:1001:r--', 'group::r--', 'mask::r--', 'other::---'], ['system.posix_acl_access=0x01', 'user.note=0x61']);
  const forced = line(0o777, ['user::rwx', 'user:1001:r--', 'group::rwx', 'mask::rwx', 'other::rwx'], ['system.posix_acl_access=0x02', 'user.note=0x61']);
  assert.equal(withoutMode(kept), withoutMode(forced));
  const masked = line(0o640, ['user::rw-', 'user:1001:rw-\t#effective:r--', 'group::r--', 'mask::r--', 'other::---'], ['user.note=0x61']);
  assert.equal(withoutMode(masked), withoutMode(kept), 'the same real access');
  const widened = line(0o777, ['user::rwx', 'user:1001:rw-', 'group::rwx', 'mask::rwx', 'other::rwx'], ['user.note=0x61']);
  assert.notEqual(withoutMode(masked), withoutMode(widened), 'a wider mask must not let a named user write');
  const other = line(0o777, ['user::rwx', 'user:1001:-w-', 'group::rwx', 'mask::rwx', 'other::rwx'], ['user.note=0x61']);
  assert.notEqual(withoutMode(kept), withoutMode(other), 'a named entry that changed is still a difference');
  assert.notEqual(withoutMode(kept), withoutMode(forced.replace('0x61', '0x62')), 'so is any other attribute');
});
test('FL-2191: a fresh start needs only the bytes to arrive, can be cancelled, and refuses links it would lose', async () => {
  await fixture(async (source, destination, manifest, cancel) => {
    await writeFile(join(manifest, '..', 'start-fresh'), '');
    await mkdir(join(source, 'versions'));
    await writeFile(join(source, 'versions', 'master.tif'), 'the only copy');
    await chmod(join(source, 'versions', 'master.tif'), 0o640);
    await freeze(source, manifest);
    await writeFile(cancel, 'stop');
    await assert.rejects(copy(source, destination, manifest, cancel), /media_move_cancelled/);
    await rm(cancel);
    // A drive that keeps no owner, mode or time still gets the file.
    const fs = require('node:fs/promises');
    const refused = ['chmod', 'chown', 'utimes'].map((name) => mock.method(fs, name as 'chmod', async () => Promise.reject(new Error('EPERM'))));
    try {
      assert.deepEqual(await copy(source, destination, manifest, cancel), { files: 1, bytes: 13 });
    } finally {
      for (const method of refused) method.mock.restore();
    }
    assert.equal(await readFile(join(destination, 'versions', 'master.tif'), 'utf8'), 'the only copy');
    await writeFile(join(destination, 'versions', 'master.tif'), 'the only c0py');
    await assert.rejects(verify(source, destination, manifest), /media_copy_mismatch/);
    await rm(manifest);
    await symlink('/elsewhere', join(source, 'link'));
    await assert.rejects(freeze(source, manifest), /unsupported_media_entry/);
  });
});
test('FL-2191: a fresh start keeps the access lists of the old folder, not those of the new one', { skip: process.platform !== 'linux' }, async () => {
  await fixture(async (source, destination, manifest, cancel) => {
    const list = (path: string) => execFileSync('getfacl', ['-c', '-p', '-n', '--', path], { encoding: 'utf8' });
    await writeFile(join(manifest, '..', 'start-fresh'), '');
    await mkdir(join(source, 'versions'));
    await writeFile(join(source, 'versions', 'master.tif'), 'the only copy');
    execFileSync('setfacl', ['-m', 'u:12346:r--', '--', join(source, 'versions', 'master.tif')]);
    execFileSync('setfacl', ['-d', '-m', 'u:12345:rwx', '--', destination]);
    await freeze(source, manifest);
    await copy(source, destination, manifest, cancel);
    for (const path of ['', 'versions', 'versions/master.tif']) assert.equal(list(join(destination, path)), list(join(source, path)), path);
  });
});
test('changed source or destination bytes and unexpected files refuse verification', async () => {
  await fixture(async (source, destination, manifest, cancel) => {
    await writeFile(join(source, 'photo'), 'original');
    await freeze(source, manifest);
    await copy(source, destination, manifest, cancel);
    await writeFile(join(destination, 'photo'), 'damaged');
    await assert.rejects(verify(source, destination, manifest), /media_copy_mismatch/);
    await copy(source, destination, manifest, cancel);
    await writeFile(join(destination, 'extra'), 'unexpected');
    await assert.rejects(verify(source, destination, manifest), /media_copy_mismatch/);
    await rm(join(destination, 'extra'));
    await writeFile(join(source, 'photo'), 'modified');
    await assert.rejects(copy(source, destination, manifest, cancel), /media_source_changed/);
  });
});
test('cancellation preserves the original and retry can finish an incomplete owned destination', async () => {
  await fixture(async (source, destination, manifest, cancel) => {
    await writeFile(join(source, 'photo'), 'original');
    await freeze(source, manifest);
    await writeFile(cancel, 'stop');
    await assert.rejects(copy(source, destination, manifest, cancel), /media_move_cancelled/);
    assert.equal(await readFile(join(source, 'photo'), 'utf8'), 'original');
    await rm(cancel);
    await writeFile(join(destination, 'photo'), 'partial');
    await copy(source, destination, manifest, cancel);
    await verify(source, destination, manifest);
  });
});
test('destination symlinks refuse copying rather than writing through them', async () => {
  await fixture(async (source, destination, manifest, cancel) => {
    await writeFile(join(source, 'photo'), 'original');
    await freeze(source, manifest);
    await symlink(join(source, 'photo'), join(destination, 'photo'));
    await assert.rejects(copy(source, destination, manifest, cancel), /unsupported_media_entry/);
    assert.equal(await readFile(join(source, 'photo'), 'utf8'), 'original');
  });
});

test('extended attributes must survive the copy and changed attributes refuse verification', async () => {
  await fixture(async (source, destination, manifest, cancel) => {
    const from = join(source, 'photo'),
      to = join(destination, 'photo');
    await writeFile(from, 'original');
    const set = (path: string, value: string) =>
      process.platform === 'linux'
        ? execFileSync('setfattr', ['-n', 'user.frameleaf', '-v', value, '--', path])
        : execFileSync('/usr/bin/xattr', ['-w', 'com.frameleaf.fixture', value, path]);
    set(from, 'retained');
    await freeze(source, manifest);
    await copy(source, destination, manifest, cancel);
    await verify(source, destination, manifest);
    set(to, 'changed');
    await assert.rejects(verify(source, destination, manifest), /media_copy_mismatch/);
  });
});

test('an ACL change at the destination refuses verification', async () => {
  await fixture(async (source, destination, manifest, cancel) => {
    const from = join(source, 'photo'),
      to = join(destination, 'photo');
    await writeFile(from, 'original');
    const set = (path: string, read: boolean) =>
      process.platform === 'linux'
        ? execFileSync('setfacl', ['-m', `u:12345:${read ? 'r' : 'w'}--`, '--', path])
        : execFileSync('/bin/chmod', ['+a', `everyone allow ${read ? 'read' : 'write'}`, path]);
    set(from, true);
    await freeze(source, manifest);
    await copy(source, destination, manifest, cancel);
    await verify(source, destination, manifest);
    set(to, false);
    await assert.rejects(verify(source, destination, manifest), /media_copy_mismatch/);
  });
});

// FL-1849: the helper has 512 MB, and a library of a million files must not need more than one of ten.
test('freezing and verifying a large library holds no list of its files', { timeout: 120_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'manager-media-large-'));
  try {
    const script = `
      const fs = require('node:fs/promises'), child = require('node:child_process'), { Readable } = require('node:stream');
      child.execFileSync = () => '';
      const real = { lstat: fs.lstat, readdir: fs.readdir, open: fs.open };
      const synthetic = (path) => path.startsWith('/synthetic');
      const at = { dev: 1n, nlink: 1n, mode: 0o640n, uid: 1n, gid: 1n, mtimeNs: 1n, ctimeNs: 1n };
      const stat = (path, file) => ({ ...at, ino: BigInt(path.length), size: file ? 5n : 0n,
        isSymbolicLink: () => false, isDirectory: () => !file, isFile: () => file });
      fs.lstat = async (path, options) => synthetic(path) ? stat(path, path.endsWith('.jpg')) : real.lstat(path, options);
      fs.readdir = async (path) => path === '/synthetic'
        ? Array.from({ length: 60 }, (_, n) => 'folder-' + String(n).padStart(4, '0'))
        : Array.from({ length: 1000 }, (_, n) => 'a-long-enough-photo-name-'.repeat(4) + String(n).padStart(6, '0') + '.jpg');
      fs.open = async (path, ...rest) => synthetic(path)
        ? { stat: async () => stat(path, true), createReadStream: () => [Buffer.from('photo')], close: async () => {} }
        : real.open(path, ...rest);
      const { freeze, verify } = require(${JSON.stringify(join(import.meta.dirname, '../media-copy.cjs'))});
      const manifest = ${JSON.stringify(join(root, 'manifest.json'))};
      (async () => {
        const frozen = await freeze('/synthetic', manifest);
        await freeze('/synthetic', manifest);
        const verified = await verify('/synthetic', '/synthetic', manifest);
        process.stdout.write(JSON.stringify([frozen, verified]));
      })();`;
    const output = execFileSync(process.execPath, ['--max-old-space-size=24', '-e', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    assert.deepEqual(JSON.parse(output), Array(2).fill({ files: 60_000, bytes: 300_000 }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a move frozen by an earlier Manager resumes, and any file name reads back', async () => {
  await fixture(async (source, destination, manifest, cancel) => {
    await writeFile(join(source, 'one two \nthree.jpg'), 'original');
    await writeFile(join(source, 'zero'), '');
    const frozen = await freeze(source, manifest);
    const lines: string[] = [];
    for await (const line of manifestLines(manifest)) lines.push(line);
    assert.equal(lines.length, 3);
    // Earlier Managers wrote one JSON array.
    await writeFile(manifest, `[${lines.join(',')}]`);
    assert.deepEqual(await freeze(source, manifest), frozen);
    await copy(source, destination, manifest, cancel);
    assert.deepEqual(await verify(source, destination, manifest), frozen);
    // A file that went missing is found even when it is the last one.
    await rm(join(destination, 'zero'));
    await assert.rejects(verify(source, destination, manifest), /media_copy_mismatch/);
    // A manifest cut short is never taken for a whole one.
    await writeFile(manifest, lines.slice(0, 2).join('\n') + '\n' + lines[2].slice(0, 20));
    await assert.rejects(verify(source, destination, manifest), /media_source_changed/);
    await writeFile(manifest, lines.slice(0, 2).join('\n') + '\n');
    await assert.rejects(verify(source, destination, manifest), /media_source_changed/);
  });
});
