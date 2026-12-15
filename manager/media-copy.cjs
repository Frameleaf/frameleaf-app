// Runs only inside the isolated Manager-image helper; source is mounted read only.
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { join, dirname } = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');

function extendedMetadata(path) {
  const run = (program, args) =>
    execFileSync(program, args, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  if (process.platform === 'linux')
    return {
      acl: run('getfacl', ['-c', '-p', '-n', '--', path]),
      attributes: run('getfattr', ['-d', '-m', '-', '-e', 'hex', '--absolute-names', '--', path])
        .split('\n')
        .filter((line) => line && !line.startsWith('#'))
        .join('\n'),
    };
  return {
    acl: run('/bin/ls', ['-ldne', path])
      .split('\n')
      .filter((line) => /^ \d+:/.test(line))
      .join('\n'),
    attributes: run('/usr/bin/xattr', [path])
      .split('\n')
      .filter(Boolean)
      .sort()
      .map((name) => [name, run('/usr/bin/xattr', ['-px', name, path]).replaceAll(/\s/g, '')]),
  };
}

/**
 * FL-2050: the one link Frameleaf makes itself, the landmark-icon pack's `current` pointer (FL-355), at the
 * thumbnails folder's root or in the library's own `thumbs`. It names a sibling folder, so it stays inside the copy
 * and is copied as a link; any other link, or this one aimed anywhere else, is still refused.
 */
async function knownLink(relative, path) {
  if (!/^(thumbs\/)?\.landmark-icons\/current$/.test(relative)) return undefined;
  const target = await fs.readlink(path);
  return /^[^/]+$/.test(target) && target !== '.' && target !== '..' ? target : undefined;
}

/** Walks the folder in a fixed order, handing each entry on as one line, so no library's size is held in memory. */
async function inventory(root, each = () => {}) {
  const total = { files: 0, bytes: 0 };
  const device = (await fs.lstat(root, { bigint: true })).dev;
  async function visit(relative) {
    const path = relative ? join(root, relative) : root;
    const before = await fs.lstat(path, { bigint: true });
    const link = before.isSymbolicLink() && before.dev === device ? await knownLink(relative, path) : undefined;
    if (link !== undefined) {
      // Only its target is compared: a link's own mode, owner and times are not kept alike by every cp.
      await each(JSON.stringify({ path: relative, link }));
      return;
    }
    if (
      before.dev !== device ||
      before.isSymbolicLink() ||
      !(before.isDirectory() || before.isFile()) ||
      (before.isFile() && before.nlink !== 1n)
    )
      throw new Error('unsupported_media_entry');
    const entry = {
      path: relative,
      directory: before.isDirectory(),
      mode: Number(before.mode & 0o7777n),
      uid: Number(before.uid),
      gid: Number(before.gid),
      mtime: before.mtimeNs.toString(),
      size: before.isFile() ? Number(before.size) : 0,
    };
    entry.metadata = extendedMetadata(path);
    if (before.isFile()) {
      const file = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const opened = await file.stat({ bigint: true });
        if (opened.ino !== before.ino || opened.dev !== before.dev) throw new Error('media_source_changed');
        const hash = createHash('sha256');
        for await (const bytes of file.createReadStream({ autoClose: false })) hash.update(bytes);
        entry.sha256 = hash.digest('hex');
        const after = await file.stat({ bigint: true });
        if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs)
          throw new Error('media_source_changed');
      } finally {
        await file.close();
      }
    }
    if (!entry.directory) total.files++;
    total.bytes += entry.size;
    await each(JSON.stringify(entry));
    if (before.isDirectory()) {
      for (const name of (await fs.readdir(path)).sort()) await visit(relative ? join(relative, name) : name);
      const after = await fs.lstat(path, { bigint: true });
      if (after.ino !== before.ino || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs)
        throw new Error('media_source_changed');
    }
  }
  await visit('');
  return total;
}
/** The manifest's entries, one line each. An earlier Manager froze them as one JSON array. */
async function* manifestLines(manifest) {
  const file = await fs.open(manifest, 'r');
  try {
    const first = await file.read(Buffer.alloc(1), 0, 1, 0);
    if (first.bytesRead && first.buffer[0] === 0x5b) {
      for (const entry of JSON.parse(await file.readFile('utf8'))) yield JSON.stringify(entry);
      return;
    }
    // Not readline: it also splits at the line separators a file name may hold.
    let pending = '';
    for await (const text of file.createReadStream({ start: 0, encoding: 'utf8', autoClose: false })) {
      const lines = (pending + text).split('\n');
      pending = lines.pop();
      yield* lines;
    }
    // Every line is written with its end; anything after the last one is not a whole manifest.
    if (pending) throw new Error('media_source_changed');
  } finally {
    await file.close();
  }
}
const withoutMode = (line) => {
  const { mode, ...rest } = JSON.parse(line);
  return JSON.stringify(rest);
};
/** The marker, beside the manifest, that the destination's filesystem sets its own permission modes. */
const modesNotKept = (manifest) => join(dirname(manifest), 'modes-not-kept');
const PROBE = /^\.frameleaf-mode-probe-[0-9a-f]{16}$/;
/**
 * FL-2151: UGOS (Btrfs with ugacl) and similar ACL filesystems set their own permission modes whatever chmod asks for,
 * so cp's preserved modes read back differently while bytes, owners, times and ACLs match. Whether this destination
 * keeps a mode is tested on a scratch file, never on the copy.
 */
async function keepsModes(destination, manifest) {
  // A probe left by an interrupted run is removed; a copied entry of the same shape is in the manifest and kept.
  const listed = new Set();
  for await (const line of manifestLines(manifest)) {
    const { path } = JSON.parse(line);
    if (PROBE.test(path)) listed.add(path);
  }
  for (const name of await fs.readdir(destination))
    if (PROBE.test(name) && !listed.has(name)) await fs.unlink(join(destination, name));
  // A new random name, created exclusively, so the probe never lands on a copied entry.
  const probe = join(destination, `.frameleaf-mode-probe-${randomBytes(8).toString('hex')}`);
  await fs.writeFile(probe, '', { flag: 'wx', mode: 0o600 });
  try {
    for (const mode of [0o640, 0o000, 0o755]) {
      await fs.chmod(probe, mode);
      if (Number((await fs.lstat(probe)).mode & 0o7777) !== mode) return false;
    }
    return true;
  } finally {
    await fs.rm(probe, { force: true });
  }
}
/** The folder must be exactly the manifest's entries, in order; `ignoreMode` leaves out only each entry's mode. */
async function compare(root, manifest, difference, ignoreMode = false) {
  const expected = manifestLines(manifest);
  const same = ignoreMode ? (a, b) => withoutMode(a) === withoutMode(b) : (a, b) => a === b;
  try {
    const total = await inventory(root, async (line) => {
      const next = await expected.next();
      if (next.done || !same(next.value, line)) throw new Error(difference);
    });
    if (!(await expected.next()).done) throw new Error(difference);
    return total;
  } finally {
    await expected.return();
  }
}
async function freeze(source, manifest) {
  try {
    await fs.stat(manifest);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await fs.rm(manifest + '.partial', { force: true });
    const file = await fs.open(manifest + '.partial', 'wx', 0o600);
    let total;
    try {
      let pending = '';
      total = await inventory(source, async (line) => {
        pending += line + '\n';
        if (pending.length < 65_536) return;
        await file.appendFile(pending);
        pending = '';
      });
      await file.appendFile(pending);
      await file.sync();
    } finally {
      await file.close();
    }
    await fs.rename(manifest + '.partial', manifest);
    return total;
  }
  return compare(source, manifest, 'media_source_changed');
}
async function exists(path) {
  try {
    await fs.stat(path);
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}
async function copy(source, destination, manifest, cancel) {
  if (await exists(cancel)) throw new Error('media_move_cancelled');
  await compare(source, manifest, 'media_source_changed');
  // Refuse links/special files before cp sees a partially copied destination.
  await inventory(destination);
  if (await keepsModes(destination, manifest)) await fs.rm(modesNotKept(manifest), { force: true });
  else await fs.writeFile(modesNotKept(manifest), '');
  const args = process.platform === 'linux' ? ['-a', '--preserve=all', '--'] : ['-a', '--'];
  const child = spawn('cp', [...args, source + '/.', destination], { stdio: 'ignore', shell: false });
  let stopped = false;
  const timer = setInterval(async () => {
    try {
      if (await exists(cancel)) {
        stopped = true;
        child.kill('SIGTERM');
      }
    } catch {
      stopped = true;
      child.kill('SIGTERM');
    }
  }, 250);
  try {
    await new Promise((resolve, reject) => {
      child.once('error', () => reject(new Error('media_copy_failed')));
      child.once('close', (code) =>
        stopped
          ? reject(new Error('media_move_cancelled'))
          : code === 0
            ? resolve()
            : reject(new Error('media_copy_failed')),
      );
    });
    if (await exists(cancel)) throw new Error('media_move_cancelled');
    const total = await verify(source, destination, manifest);
    for await (const line of manifestLines(manifest)) {
      const entry = JSON.parse(line);
      if (entry.link !== undefined) continue;
      const file = await fs.open(join(destination, entry.path), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        await file.sync();
      } finally {
        await file.close();
      }
    }
    return total;
  } finally {
    clearInterval(timer);
  }
}
async function verify(source, destination, manifest) {
  const total = await compare(source, manifest, 'media_source_changed');
  // Only where the copy step found the filesystem can't keep modes; every other field is still compared exactly.
  await compare(destination, manifest, 'media_copy_mismatch', await exists(modesNotKept(manifest)));
  return total;
}
module.exports = { freeze, copy, verify, compare, manifestLines, measure: (source) => inventory(source) };
if (require.main === module) {
  const action = process.argv[2];
  if (!['measure', 'freeze', 'copy', 'verify'].includes(action)) throw new Error('invalid_media_copy_action');
  const source = '/source',
    destination = '/destination',
    manifest = '/state/manifest.json',
    cancel = '/state/cancel';
  (action === 'measure'
    ? inventory(source)
    : action === 'freeze'
      ? freeze(source, manifest)
      : module.exports[action](source, destination, manifest, cancel)
  )
    .then((result) => process.stdout.write(JSON.stringify(result)))
    .catch((error) => {
      const safe = [
        'unsupported_media_entry',
        'media_source_changed',
        'media_copy_mismatch',
        'media_move_cancelled',
        'media_copy_failed',
      ];
      process.stdout.write(
        JSON.stringify({ error: safe.includes(error.message) ? error.message : 'media_copy_failed' }),
      );
    }); // filenames and filesystem errors remain private
}
