// Runs only inside the isolated Manager-image helper; source is mounted read only.
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { join, dirname } = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { createReadStream, createWriteStream } = require('node:fs');
const { pipeline } = require('node:stream/promises');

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

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** Where the server keeps a photo's thumbnails: its owner's folder, two levels of two letters, perhaps one job's attempt. */
const THUMBNAIL_FOLDER = new RegExp(String.raw`^${UUID}/[^/]{2}/[^/]{2}(/\.attempts/[^/]+/[^/]+)?$`);
/** A thumbnail, preview or full-size copy of an original, as the server's StorageCore.getImagePath names it. */
const THUMBNAIL = new RegExp(
  String.raw`^(${UUID})[_-](?:thumbnail|preview|fullsize|hdr_preview|hdr_fullsize)\.(?:jpeg|webp|jxl|tiff)$`,
);
const TIMELINE_CACHE = new RegExp(String.raw`^\.${UUID}-timeline$`);
/**
 * Whether Frameleaf makes this entry of a thumbnails folder again by itself. The folder also holds files with no
 * other copy (uploaded developed versions, generative edits, restorations, creator pictures, captions, restored
 * versions), so this names only what is certainly made again and everything else counts as worth keeping: a kind of
 * file added later is copied, never lost. `keep` holds the photos whose thumbnails can't be made again.
 */
function madeAgain(folder, entry, keep) {
  if (!folder)
    return entry.isDirectory() ? entry.name === '.landmark-icons' : entry.isFile() && entry.name === '.frameleaf';
  if (!THUMBNAIL_FOLDER.test(folder)) return false;
  if (entry.isDirectory()) return TIMELINE_CACHE.test(entry.name);
  const thumbnail = entry.isFile() && THUMBNAIL.exec(entry.name);
  return !!thumbnail && !keep.has(thumbnail[1]);
}
/**
 * FL-2191: starting fresh on a new thumbnails folder copies only what can't be made again. Manager leaves the photos
 * whose thumbnails must come too (their original is missing, say) in this file, one id a line; without the file
 * everything is copied.
 */
async function startsFresh(state) {
  try {
    return new Set((await fs.readFile(join(state, 'start-fresh'), 'utf8')).split('\n').filter(Boolean));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

/**
 * Walks the folder in a fixed order, handing each entry on as one line, so no library's size is held in memory.
 * With `fresh`, entries hold only what that copy keeps, and a folder is listed only once something in it is; with
 * its `keep`, what Frameleaf makes again is left out.
 */
async function inventory(root, each = () => {}, fresh) {
  const total = { files: 0, bytes: 0 };
  const device = (await fs.lstat(root, { bigint: true })).dev;
  const folders = [];
  async function list(line) {
    for (const folder of folders.splice(0)) await each(folder.line);
    await each(line);
  }
  async function visit(relative) {
    const path = relative ? join(root, relative) : root;
    const before = await fs.lstat(path, { bigint: true });
    const link = before.isSymbolicLink() && before.dev === device ? await knownLink(relative, path) : undefined;
    if (link !== undefined) {
      // Only its target is compared: a link's own mode, owner and times are not kept alike by every cp.
      await list(JSON.stringify({ path: relative, link }));
      return;
    }
    if (
      before.dev !== device ||
      before.isSymbolicLink() ||
      !(before.isDirectory() || before.isFile()) ||
      (before.isFile() && before.nlink !== 1n && !fresh)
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
    if (!fresh) entry.metadata = extendedMetadata(path);
    else if (entry.directory) delete entry.mtime;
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
    if (fresh && relative && entry.directory) folders.push({ relative, line: JSON.stringify(entry) });
    else await list(JSON.stringify(entry));
    if (before.isDirectory()) {
      const names = fresh?.keep
        ? (await fs.readdir(path, { withFileTypes: true }))
            .filter((item) => !madeAgain(relative, item, fresh.keep))
            .map((item) => item.name)
        : await fs.readdir(path);
      for (const name of names.sort()) await visit(relative ? join(relative, name) : name);
      if (folders.at(-1)?.relative === relative) folders.pop();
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
/**
 * An entry without its mode, nor what Linux derives from the mode: getfacl's base entries and mask, and the stored
 * form of the same ACL. What a named user or group may really do (its entry within the mask) is still compared.
 */
const withoutMode = (line) => {
  const { mode, ...rest } = JSON.parse(line);
  if (typeof rest.metadata?.attributes === 'string') {
    const mask = /^mask::(\S+)/m.exec(rest.metadata.acl)?.[1] ?? 'rwx';
    rest.metadata = {
      acl: rest.metadata.acl
        .split('\n')
        .filter((entry) => !/^(user::|group::|other::|mask::)/.test(entry))
        .map((entry) =>
          entry
            .replace(/\s*#effective:.*$/, '')
            .replace(/^((?:user|group):[^:]+:)(\S+)$/, (_, who, rights) => who + [...rights].map((right) => (mask.includes(right) ? right : '-')).join('')),
        )
        .join('\n'),
      attributes: rest.metadata.attributes
        .split('\n')
        .filter((attribute) => !attribute.startsWith('system.posix_acl_access='))
        .join('\n'),
    };
  }
  return JSON.stringify(rest);
};
/** What a fresh start's copy must match: every file's bytes. Owners, access and times are kept where the drive can. */
const contentOnly = (line) => {
  const { path, link, directory, size, sha256 } = JSON.parse(line);
  return JSON.stringify({ path, link, directory, size, sha256 });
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
/** The folder must be exactly the manifest's entries, in order; `reduce` leaves out what need not match. */
async function compare(root, manifest, difference, reduce = (line) => line, fresh = undefined) {
  const expected = manifestLines(manifest);
  try {
    const total = await inventory(root, async (line) => {
      const next = await expected.next();
      if (next.done || reduce(next.value) !== reduce(line)) throw new Error(difference);
    }, fresh);
    if (!(await expected.next()).done) throw new Error(difference);
    return total;
  } finally {
    await expected.return();
  }
}
async function freeze(source, manifest) {
  const keep = await startsFresh(dirname(manifest));
  const fresh = keep && { keep };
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
      }, fresh);
      await file.appendFile(pending);
      await file.sync();
    } finally {
      await file.close();
    }
    await fs.rename(manifest + '.partial', manifest);
    return total;
  }
  return compare(source, manifest, 'media_source_changed', undefined, fresh);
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
/**
 * Gives a copy the original's access list, in place of any the new folder hands down, so nobody the old folder kept
 * out can read it. Best effort: a drive with another kind of access list (NFSv4, say) keeps its own rules.
 */
function copyAccess(from, to, directory) {
  if (process.platform !== 'linux') return;
  try {
    const acl = execFileSync('getfacl', ['-c', '-p', '-n', '--', from], { stdio: ['ignore', 'pipe', 'ignore'] });
    execFileSync('setfacl', [...(directory ? ['-k'] : []), '--set-file=-', '--', to], { input: acl, stdio: ['pipe', 'ignore', 'ignore'] });
  } catch {}
}
/** Copies a fresh start's files one by one, so a drive that can't keep an owner, a mode or a time still gets every file. */
async function copyListed(source, destination, manifest, signal) {
  for await (const line of manifestLines(manifest)) {
    signal.throwIfAborted();
    const entry = JSON.parse(line);
    const to = join(destination, entry.path);
    if (entry.link !== undefined) {
      await fs.rm(to, { force: true });
      await fs.symlink(entry.link, to);
      continue;
    }
    if (entry.directory) await fs.mkdir(to, { recursive: true });
    else await pipeline(createReadStream(join(source, entry.path)), createWriteStream(to), { signal });
    await fs.chown(to, entry.uid, entry.gid).catch(() => {});
    await fs.chmod(to, entry.mode).catch(() => {});
    copyAccess(join(source, entry.path), to, entry.directory);
    if (!entry.directory) {
      const time = Number(BigInt(entry.mtime) / 1_000_000n) / 1000;
      await fs.utimes(to, time, time).catch(() => {});
    }
  }
}
async function copy(source, destination, manifest, cancel) {
  if (await exists(cancel)) throw new Error('media_move_cancelled');
  if (await startsFresh(dirname(manifest))) return copyFresh(source, destination, manifest, cancel);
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
    return await settled(source, destination, manifest);
  } finally {
    clearInterval(timer);
  }
}
async function copyFresh(source, destination, manifest, cancel) {
  await compare(source, manifest, 'media_source_changed', undefined, { keep: await startsFresh(dirname(manifest)) });
  // Refuse links/special files before anything is written over a partial copy.
  await inventory(destination, undefined, {});
  const stop = new AbortController();
  const timer = setInterval(
    () => exists(cancel).then((found) => found && stop.abort(), () => stop.abort()),
    250,
  );
  try {
    await copyListed(source, destination, manifest, stop.signal).catch(() => {
      throw new Error(stop.signal.aborted ? 'media_move_cancelled' : 'media_copy_failed');
    });
    if (await exists(cancel)) throw new Error('media_move_cancelled');
    return await settled(source, destination, manifest);
  } finally {
    clearInterval(timer);
  }
}
/** The finished copy, checked against the manifest and written through to the drive. */
async function settled(source, destination, manifest) {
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
}
async function verify(source, destination, manifest) {
  const keep = await startsFresh(dirname(manifest));
  if (keep) {
    const total = await compare(source, manifest, 'media_source_changed', undefined, { keep });
    await compare(destination, manifest, 'media_copy_mismatch', contentOnly, {});
    return total;
  }
  const total = await compare(source, manifest, 'media_source_changed');
  // Only where the copy step found the filesystem can't keep modes; every other field is still compared exactly.
  await compare(destination, manifest, 'media_copy_mismatch', (await exists(modesNotKept(manifest))) ? withoutMode : undefined);
  return total;
}
async function measure(source, state) {
  const keep = await startsFresh(state);
  return inventory(source, undefined, keep && { keep });
}
module.exports = { freeze, copy, verify, compare, manifestLines, withoutMode, measure };
if (require.main === module) {
  const action = process.argv[2];
  if (!['measure', 'freeze', 'copy', 'verify'].includes(action)) throw new Error('invalid_media_copy_action');
  const source = '/source',
    destination = '/destination',
    manifest = '/state/manifest.json',
    cancel = '/state/cancel';
  (action === 'measure'
    ? measure(source, '/state')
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
