import { sha1 } from '@noble/hashes/legacy.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { createSHA1, createSHA256 } from 'hash-wasm';

const CHUNK_BYTE_SIZE = 5 * 1024 * 1024;

/** Hex digest length for SHA-1 checksums. */
export const SHA1_HEX_LENGTH = 40;

/** Hex digest length for SHA-256 checksums. */
export const SHA256_HEX_LENGTH = 64;

export type HashAlgorithm = 'SHA-1' | 'SHA-256';

type HashWorkerRequest = {
  file: File;
  algorithm?: HashAlgorithm;
  both?: boolean;
};

async function streamFileChunks(file: File, onChunk: (chunk: Uint8Array) => void): Promise<void> {
  for (let offset = 0; offset < file.size; offset += CHUNK_BYTE_SIZE) {
    const end = Math.min(offset + CHUNK_BYTE_SIZE, file.size);
    const bytes = await file.slice(offset, end).arrayBuffer();
    onChunk(new Uint8Array(bytes));
  }
}

export async function hashFileWasm(file: File, algorithm: HashAlgorithm = 'SHA-256'): Promise<string> {
  const instance = await (algorithm === 'SHA-1' ? createSHA1() : createSHA256());
  const hasher = instance.init();
  await streamFileChunks(file, (chunk) => hasher.update(chunk));
  return hasher.digest();
}

export async function hashFileJs(file: File, algorithm: HashAlgorithm = 'SHA-256'): Promise<string> {
  const hasher = algorithm === 'SHA-1' ? sha1.create() : sha256.create();
  await streamFileChunks(file, (chunk) => hasher.update(chunk));
  return bytesToHex(hasher.digest());
}

/** Computes a chunked file digest using hash-wasm with automatic pure-JS fallback. */
export async function hashFile(file: File, algorithm: HashAlgorithm = 'SHA-256'): Promise<string> {
  try {
    return await hashFileWasm(file, algorithm);
  } catch {
    return hashFileJs(file, algorithm);
  }
}

/**
 * FL-529: computes both SHA-256 and SHA-1 in a single chunked read for upload pre-check
 * matching against both SHA-256 and legacy SHA-1 records.
 */
export async function hashFileBoth(file: File): Promise<{ sha256: string; sha1: string }> {
  try {
    const [sha256Wasm, sha1Wasm] = await Promise.all([createSHA256(), createSHA1()]);
    sha256Wasm.init();
    sha1Wasm.init();
    await streamFileChunks(file, (chunk) => {
      sha256Wasm.update(chunk);
      sha1Wasm.update(chunk);
    });
    return { sha256: sha256Wasm.digest(), sha1: sha1Wasm.digest() };
  } catch {
    const sha256Js = sha256.create();
    const sha1Js = sha1.create();
    await streamFileChunks(file, (chunk) => {
      sha256Js.update(chunk);
      sha1Js.update(chunk);
    });
    return { sha256: bytesToHex(sha256Js.digest()), sha1: bytesToHex(sha1Js.digest()) };
  }
}

/** Selects SHA-1 or SHA-256 based on a reference checksum's hex length and hashes the file. */
export async function hashFileMatching(file: File, referenceHex: string): Promise<string> {
  const algorithm: HashAlgorithm = referenceHex.length === SHA1_HEX_LENGTH ? 'SHA-1' : 'SHA-256';
  return hashFile(file, algorithm);
}

const isHashWorkerRequest = (payload: unknown): payload is HashWorkerRequest =>
  typeof payload === 'object' &&
  payload !== null &&
  'file' in payload &&
  (payload as { file: unknown }).file instanceof File;

const WorkerScopeCtor = (globalThis as { WorkerGlobalScope?: new () => unknown }).WorkerGlobalScope;
const isDedicatedWorker = WorkerScopeCtor !== undefined && globalThis instanceof WorkerScopeCtor;

if (isDedicatedWorker) {
  addEventListener('message', (event: MessageEvent<File | HashWorkerRequest>) => {
    const payload = event.data;
    const file = isHashWorkerRequest(payload) ? payload.file : payload;
    const algorithm = isHashWorkerRequest(payload) ? payload.algorithm : undefined;
    const computeBoth = isHashWorkerRequest(payload) && Boolean(payload.both);

    const task = computeBoth ? hashFileBoth(file) : hashFile(file, algorithm);
    void task
      .then((result) => postMessage({ result }))
      .catch((error: unknown) => postMessage({ error: error instanceof Error ? error.message : String(error) }));
  });
}
