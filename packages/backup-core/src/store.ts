import { link, mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { randomBytes } from 'node:crypto';

export interface StoredObject {
  key: string;
  size: number;
  modified: Date;
}

/** `end` is exclusive. `suffix` reads that many bytes from the end. */
export type ByteRange = { start: number; end: number } | { suffix: number };

/**
 * Where a repository keeps its objects. Objects are written once and never changed.
 * ponytail: `put` takes the whole object in memory (packs are about 64 MiB). The S3 store sends packs as
 * multipart parts; widen this to a stream when that lands.
 */
/** Objects are written once. Storing under a name that is taken is refused, so nothing is ever replaced. */
export class ObjectExistsError extends Error {
  override name = 'ObjectExistsError';
  constructor(readonly key: string) {
    super(`This object is already stored: ${key}`);
  }
}

export interface Store {
  /** Storage that keeps versions says which one this write made; a signed record of a backup names it. */
  put(key: string, body: Buffer): Promise<{ versionId: string | null }>;
  get(key: string, range?: ByteRange): Promise<Buffer>;
  list(prefix: string): Promise<StoredObject[]>;
  delete(key: string): Promise<void>;
}

const slice = (body: Buffer, range?: ByteRange) =>
  !range
    ? body
    : 'suffix' in range
      ? body.subarray(Math.max(0, body.length - range.suffix))
      : body.subarray(range.start, range.end);

export function memoryStore(): Store & { objects: Map<string, Buffer> } {
  const objects = new Map<string, Buffer>();
  const written = new Map<string, Date>();
  return {
    objects,
    async put(key, body) {
      if (objects.has(key)) {
        throw new ObjectExistsError(key);
      }
      objects.set(key, Buffer.from(body));
      written.set(key, new Date());
      return { versionId: null };
    },
    async get(key, range) {
      const body = objects.get(key);
      if (!body) {
        // As a folder on disk answers.
        throw Object.assign(new Error(`No such object: ${key}`), { code: 'ENOENT' });
      }
      return Buffer.from(slice(body, range));
    },
    async list(prefix) {
      return [...objects]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, body]) => ({ key, size: body.length, modified: written.get(key) ?? new Date(0) }));
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

/** What a drive answers when it cannot make hard links. */
const NO_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

/** A folder on disk: for tests, and for backing up to a local drive. */
export function dirStore(root: string): Store {
  const path = (key: string) => {
    if (!/^[\w-]+(\/[\w-]+)*$/.test(key)) {
      throw new Error(`Not a repository object name: ${key}`);
    }
    return join(root, ...key.split('/'));
  };
  return {
    async put(key, body) {
      const target = path(key);
      await mkdir(dirname(target), { recursive: true });
      // Written beside the target and flushed to disk first, so a crash or a power cut never leaves half
      // an object under its real name.
      const temporary = `${target}.${randomBytes(6).toString('hex')}.part`;
      try {
        const file = await open(temporary, 'wx', 0o600);
        try {
          await file.writeFile(body);
          await file.sync();
        } finally {
          await file.close();
        }
        // Linked into place, not renamed: a link fails when the name is taken, so nothing is ever replaced.
        await link(temporary, target).catch(async (error: NodeJS.ErrnoException) => {
          if (error.code === 'EEXIST') {
            throw new ObjectExistsError(key);
          }
          // Only a drive that can't make links at all (exFAT, some network shares) gets the fallback; any
          // other failure is passed on. There is no rename that refuses to replace, so it looks first, and
          // only "not there" counts as free. This leans on the format's rule of one writer per repository;
          // it was chosen over writing straight to the name, which a power cut could leave half written.
          if (!NO_LINKS.has(error.code ?? '')) {
            throw error;
          }
          const taken = await stat(target).catch((failure: NodeJS.ErrnoException) => {
            if (failure.code === 'ENOENT') {
              return null;
            }
            throw failure;
          });
          if (taken) {
            throw new ObjectExistsError(key);
          }
          await rename(temporary, target);
        });
      } finally {
        await rm(temporary, { force: true });
      }
      const folder = await open(dirname(target), 'r').catch(() => null);
      await folder?.sync().catch(() => undefined);
      await folder?.close();
      return { versionId: null };
    },
    async get(key, range) {
      const file = await open(path(key), 'r');
      try {
        const { size } = await file.stat();
        const start = !range ? 0 : 'suffix' in range ? Math.max(0, size - range.suffix) : range.start;
        const end = !range || 'suffix' in range ? size : Math.min(size, range.end);
        const total = Math.max(0, end - start);
        const buffer = Buffer.alloc(total);
        let offset = 0;
        while (offset < total) {
          const { bytesRead } = await file.read(buffer, offset, total - offset, start + offset);
          if (bytesRead === 0) {
            throw new Error(`Unexpected EOF reading ${key} (${offset}/${total} bytes)`);
          }
          offset += bytesRead;
        }
        return buffer;
      } finally {
        await file.close();
      }
    },
    async list(prefix) {
      // Only a folder that isn't there yet is empty. Any other failure is passed on: reading "nothing
      // stored" from a drive that could not be read would let a new repository be started over an old one.
      const missing = (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') {
          return null;
        }
        throw error;
      };
      // "Not there" is asked of the root alone. The same answer from deeper down, while walking, is a failure.
      if (!(await stat(root).catch(missing))) {
        return [];
      }
      const names = await readdir(root, { recursive: true });
      const found: StoredObject[] = [];
      for (const name of names) {
        const key = name.split(sep).join('/');
        if (!key.startsWith(prefix) || key.endsWith('.part')) {
          continue;
        }
        // A name that was just listed and cannot be looked at is a failure, not an absence: leaving a
        // snapshot out of a listing would let a prune remove what that snapshot needs. A reader that
        // lists while a prune is deleting can meet this, and reads again.
        const info = await stat(join(root, name));
        if (info.isFile()) {
          found.push({ key, size: info.size, modified: info.mtime });
        }
      }
      return found;
    },
    async delete(key) {
      await rm(path(key), { force: true });
    },
  };
}
