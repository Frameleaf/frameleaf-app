import { Injectable } from '@nestjs/common';
import { compare, hash } from 'bcrypt';
import jwt from 'jsonwebtoken';
import { createHash, createHmac, createPublicKey, createVerify, randomBytes, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { link, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { verifyImportedPassword } from 'src/library-import/passwords.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { advanceExecutionProgress, executionSignal } from 'src/utils/execution-signal.js';

export const SERVER_HMAC_KEY_FILE = 'server-hmac.key';

const HMAC_SECRET_LENGTH = 32;
const SHA256_DIGEST_LENGTH = 32;
const HARD_LINK_UNSUPPORTED_CODES = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV']);
const FSYNC_UNSUPPORTED_CODES = new Set(['EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP']);

const readOptionalKeyFile = async (targetPath: string): Promise<Buffer | null> => {
  try {
    return await readFile(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw error;
  }
};

const readVerifiedKeyFile = async (targetPath: string): Promise<Buffer> => {
  const bytes = await readOptionalKeyFile(targetPath);
  if (bytes?.length === HMAC_SECRET_LENGTH) {
    return bytes;
  }
  throw new Error(`The server key ${targetPath} could not be read back`);
};

const stageNewKeyFile = async (targetPath: string): Promise<{ tempPath: string; secret: Buffer }> => {
  const tempPath = `${targetPath}.${randomBytes(6).toString('hex')}.tmp`;
  const secret = randomBytes(HMAC_SECRET_LENGTH);
  const fileHandle = await open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);

  try {
    await fileHandle.writeFile(secret);
    await fileHandle.sync().catch((error: NodeJS.ErrnoException) => {
      if (!FSYNC_UNSUPPORTED_CODES.has(error.code ?? '')) {
        throw error;
      }
    });
  } catch (error) {
    await fileHandle.close().catch(() => {});
    await unlink(tempPath).catch(() => {});
    throw error;
  }

  await fileHandle.close();
  return { tempPath, secret };
};

const installInitialKeyFile = async (targetPath: string, tempPath: string, secret: Buffer): Promise<Buffer> => {
  try {
    await link(tempPath, targetPath);
    return secret;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    if (code !== 'EEXIST' && !HARD_LINK_UNSUPPORTED_CODES.has(code)) {
      throw error;
    }
    if (code === 'EEXIST' || (await readOptionalKeyFile(targetPath))) {
      return readVerifiedKeyFile(targetPath);
    }
    await rename(tempPath, targetPath);
    return readVerifiedKeyFile(targetPath);
  }
};

const resolveServerHmacKey = async (directory: string, onKeyReplaced: (filePath: string) => void): Promise<Buffer> => {
  const keyPath = join(directory, SERVER_HMAC_KEY_FILE);
  await mkdir(directory, { recursive: true, mode: 0o700 });

  const existing = await readOptionalKeyFile(keyPath);
  if (existing?.length === HMAC_SECRET_LENGTH) {
    return existing;
  }

  const { tempPath, secret } = await stageNewKeyFile(keyPath);
  try {
    if (existing) {
      await rename(tempPath, keyPath);
      onKeyReplaced(keyPath);
      return await readVerifiedKeyFile(keyPath);
    }
    return await installInitialKeyFile(keyPath, tempPath, secret);
  } finally {
    await unlink(tempPath).catch(() => {});
  }
};

@Injectable()
export class CryptoRepository {
  private readonly cachedHmacKeys = new Map<string, Promise<Buffer>>();

  randomUUID(): string {
    return randomUUID();
  }

  randomBytes(size: number) {
    return randomBytes(size);
  }

  randomBytesAsText(bytes: number) {
    return randomBytes(bytes).toString('base64').replaceAll(/\W/g, '');
  }

  hashBcrypt(data: string | Buffer, saltOrRounds: string | number) {
    return hash(data, saltOrRounds);
  }

  async compareBcrypt(data: string | Buffer, encrypted: string) {
    if (typeof data === 'string') {
      const matchedImported = await verifyImportedPassword(data, encrypted);
      if (matchedImported !== undefined) {
        return matchedImported;
      }
    }
    return compare(data, encrypted);
  }

  hashSha256(value: string | Buffer) {
    return createHash('sha256').update(value).digest();
  }

  hashSha1(value: string | Buffer): Buffer {
    return createHash('sha1').update(value).digest();
  }

  verifySha256(value: string, encryptedValue: string, publicKey: string) {
    const keyObject = createPublicKey({
      key: Buffer.from(publicKey, 'base64'),
      type: 'spki',
      format: 'pem',
    });

    const verifier = createVerify('SHA256');
    verifier.update(value);
    verifier.end();

    return verifier.verify(keyObject, Buffer.from(encryptedValue, 'base64'));
  }

  async hashFile(
    filepath: string | Buffer,
    algorithm: 'sha1' | 'sha256' = 'sha1',
    signal?: AbortSignal,
  ): Promise<Buffer> {
    const hasher = createHash(algorithm);
    const consumer = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        hasher.update(chunk);
        advanceExecutionProgress(chunk.length);
        callback();
      },
    });

    await pipeline(createReadStream(filepath), consumer, { signal: signal ?? executionSignal() });
    return hasher.digest();
  }

  async hashFileDigests(
    filepath: string | Buffer,
    options: { signal?: AbortSignal; onProgress?: (bytes: number) => void } = {},
  ): Promise<{ sha1: Buffer; sha256: Buffer; sizeInBytes: number }> {
    const sha1Hasher = createHash('sha1');
    const sha256Hasher = createHash('sha256');
    let totalBytes = 0;

    const consumer = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        totalBytes += chunk.length;
        sha1Hasher.update(chunk);
        sha256Hasher.update(chunk);
        advanceExecutionProgress(chunk.length);
        options.onProgress?.(chunk.length);
        callback();
      },
    });

    await pipeline(createReadStream(filepath), consumer, { signal: options.signal ?? executionSignal() });
    return {
      sha1: sha1Hasher.digest(),
      sha256: sha256Hasher.digest(),
      sizeInBytes: totalBytes,
    };
  }

  hashFileMatching(filepath: string | Buffer, reference: Buffer): Promise<Buffer> {
    const algorithm = reference.length === SHA256_DIGEST_LENGTH ? 'sha256' : 'sha1';
    return this.hashFile(filepath, algorithm);
  }

  async serverKeyedHash(directory: string, purpose: string, value: string): Promise<string> {
    let keyPromise = this.cachedHmacKeys.get(directory);
    if (!keyPromise) {
      keyPromise = resolveServerHmacKey(directory, (keyFile) => {
        LoggingRepository.create(CryptoRepository.name).warn(
          `The server key ${keyFile} was damaged and has been replaced. Shared links must be unlocked with their password again, and sign-in rate-limit counters start over.`,
        );
      });
      this.cachedHmacKeys.set(directory, keyPromise);
      void keyPromise.catch(() => this.cachedHmacKeys.delete(directory));
    }

    const secret = await keyPromise;
    return createHmac('sha256', secret).update(`${purpose}\0${value}`).digest('base64url');
  }

  signJwt(payload: string | object | Buffer, secret: string, options?: jwt.SignOptions): string {
    // eslint-disable-next-line import-x/no-named-as-default-member
    return jwt.sign(payload, secret, { algorithm: 'HS256', ...options });
  }

  verifyJwt<T = any>(token: string, secret: string): T {
    // eslint-disable-next-line import-x/no-named-as-default-member
    return jwt.verify(token, secret, { algorithms: ['HS256'] }) as T;
  }
}
