import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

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
const tool = (name: 'cjxl' | 'djxl', args: string[]) =>
  run(name, args, { timeout: TOOL_TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: true });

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
export const jxlRecompress = async (path: string): Promise<JxlRecompressed | null> => {
  let scratch: string | undefined;
  try {
    if (!(await isJpeg(path))) {
      return null;
    }
    scratch = await mkdtemp(join(tmpdir(), 'frameleaf-jxl-'));
    const jxl = join(scratch, 'stored.jxl');
    const back = join(scratch, 'back.jpg');
    await tool('cjxl', [path, jxl, '--lossless_jpeg=1', '--quiet']);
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
 * what was written with the catalog; a JPEG XL that cannot be turned back throws and leaves nothing.
 */
export const jxlReconstruct = async (jxl: string, destination: string): Promise<void> => {
  // `wx` first: never over something that is there (djxl itself would overwrite)
  await (await open(destination, 'wx', 0o600)).close();
  const scratch = await mkdtemp(join(tmpdir(), 'frameleaf-jxl-'));
  const back = join(scratch, 'back.jpg');
  try {
    await tool('djxl', [jxl, back, '--quiet']);
    const out = await open(destination, 'r+');
    try {
      for await (const part of createReadStream(back, { highWaterMark: 1024 * 1024 })) {
        await out.writeFile(part as Buffer);
      }
      await out.sync();
    } finally {
      await out.close();
    }
  } catch (error) {
    await rm(destination, { force: true });
    throw error;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
};
