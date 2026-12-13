import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { executionSignal } from 'src/utils/execution-signal.js';

/**
 * FL-1033: Cloud Backup can store a JPEG original as JPEG XL made with `cjxl --lossless_jpeg=1`, which
 * keeps everything needed to write the very same JPEG file again and is about a fifth smaller. The
 * catalog still records the original's SHA-256 and size; `transform` says the stored bytes are the JPEG XL
 * and must be turned back with `djxl` before they are compared. Nothing here ever touches the original.
 */
export const JXL_JPEG_RECON = 'jxl-jpeg-recon';

/**
 * Off unless `FRAMELEAF_CLOUD_BACKUP_JXL=true`.
 * ponytail: an environment switch until the Cloud Backup setting has an approved design; a backup made
 * with it on needs this version or newer to restore its JPEGs.
 */
export const cloudBackupJxlEnabled = () => process.env.FRAMELEAF_CLOUD_BACKUP_JXL === 'true';

const run = promisify(execFile);
/** A 100 MP JPEG takes a few seconds; anything slower is left as it is. */
const TOOL_TIMEOUT_MS = 120_000;
/** Stopping the backup stops the tool too. */
const tool = (name: 'cjxl' | 'djxl', args: string[]) =>
  run(name, args, { timeout: TOOL_TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: true, signal: executionSignal() });
/**
 * ponytail: two threads, so a first backup of a large library with this on leaves the server room for its
 * other work; raise it, or lower cjxl's effort, if that first run is too slow.
 */
const CJXL_THREADS = '--num_threads=2';

/**
 * True when djxl ran and refused the stored bytes: they are not a JPEG XL it can turn back. A missing
 * tool, a full disk or a timeout is this server's trouble, not damage to the backup.
 */
export const isJxlRefusal = (error: unknown) => typeof (error as { code?: unknown })?.code === 'number';

export const sha256OfFile = async (path: string) => {
  const hash = createHash('sha256');
  let size = 0;
  for await (const part of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
    hash.update(part as Buffer);
    size += (part as Buffer).length;
  }
  return { sha256: hash.digest('hex'), size };
};

const isJpeg = async (path: string) => {
  const file = await open(path, 'r');
  try {
    const head = Buffer.alloc(3);
    const { bytesRead } = await file.read(head, 0, 3, 0);
    return bytesRead === 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  } finally {
    await file.close();
  }
};

export type JxlRecompressed = {
  /** The JPEG XL to store. */
  path: string;
  /** The JPEG it was made from and turns back into, byte for byte. */
  original: { sha256: string; size: number };
  cleanup: () => Promise<void>;
};

/**
 * A JPEG as JPEG XL, proven before it is used: the JPEG XL is turned back into a JPEG here and that must
 * hash to what the file on disk hashes to. Null whenever that cannot be shown (not a JPEG, a JPEG the
 * tools refuse, the tools missing, a file that changed meanwhile, no saving): the caller stores the file
 * as it is.
 */
export const jxlRecompress = async (path: string, scratchRoot = tmpdir()): Promise<JxlRecompressed | null> => {
  let scratch: string | undefined;
  try {
    if (!(await isJpeg(path))) {
      return null;
    }
    // under the backup run's own scratch folder, which it clears, so a crash leaves nothing behind for good
    scratch = await mkdtemp(join(scratchRoot, 'frameleaf-jxl-'));
    const jxl = join(scratch, 'stored.jxl');
    const back = join(scratch, 'back.jpg');
    await tool('cjxl', [path, jxl, '--lossless_jpeg=1', CJXL_THREADS, '--quiet']);
    await tool('djxl', [jxl, back, '--quiet']);
    const [original, again, stored] = await Promise.all([sha256OfFile(path), sha256OfFile(back), stat(jxl)]);
    await rm(back, { force: true });
    if (original.sha256 !== again.sha256 || original.size !== again.size || stored.size >= original.size) {
      await rm(scratch, { recursive: true, force: true });
      return null;
    }
    const folder = scratch;
    return { path: jxl, original, cleanup: () => rm(folder, { recursive: true, force: true }) };
  } catch {
    if (scratch) {
      await rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
    return null;
  }
};

/**
 * Turns a stored JPEG XL back into its JPEG at `destination`, which must not exist. The caller compares
 * what was written with the catalog; a JPEG XL that cannot be turned back throws and leaves nothing. djxl
 * writes beside `destination`, on the same disk, so nothing of the photo is left anywhere else.
 */
export const jxlReconstruct = async (jxl: string, destination: string): Promise<void> => {
  // `wx` first: never over something that is there (djxl itself would overwrite)
  await (await open(destination, 'wx', 0o600)).close();
  // djxl writes the format its output file is named for
  const back = `${destination}.djxl.jpg`;
  try {
    // made 0600 before djxl writes into it, so the photo is never readable by others, not even while decoding
    await (await open(back, 'wx', 0o600)).close();
    await tool('djxl', [jxl, back, '--quiet']);
    const written = await open(back, 'r');
    try {
      await written.sync();
    } finally {
      await written.close();
    }
    await rename(back, destination);
  } catch (error) {
    await rm(destination, { force: true });
    throw error;
  } finally {
    await rm(back, { force: true });
  }
};
