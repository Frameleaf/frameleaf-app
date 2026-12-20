import { type Mocked, vi } from 'vitest';
import type { CryptoRepository } from 'src/repositories/crypto.repository.js';
import type { RepositoryInterface } from 'src/types.js';

export function newCryptoRepositoryMock(): Mocked<RepositoryInterface<CryptoRepository>> {
  return {
    randomUUID: vi.fn().mockReturnValue('random-uuid'),
    randomBytes: vi.fn().mockReturnValue(Buffer.from('random-bytes', 'utf8')),
    randomBytesAsText: vi.fn().mockReturnValue(Buffer.from('random-bytes').toString('base64')),

    compareBcrypt: vi.fn().mockResolvedValue(true),
    hashBcrypt: vi.fn().mockImplementation((value: string) => Promise.resolve(`${value} (hashed)`)),
    hashSha256: vi.fn().mockImplementation((value: string) => Buffer.from(`${value} (hashed)`)),
    verifySha256: vi.fn().mockImplementation(() => true),
    hashSha1: vi.fn().mockImplementation((value: string | Buffer) => Buffer.from(`${value.toString()} (hashed)`)),
    serverKeyedHash: vi
      .fn()
      .mockImplementation((_directory: string, purpose: string, value: string) =>
        Promise.resolve(`${purpose}:${value} (keyed)`),
      ),

    hashFile: vi.fn().mockImplementation((filepath: string) => `${filepath} (file-hashed)`),
    hashFileMatching: vi.fn().mockImplementation((filepath: string) => Buffer.from(`${filepath} (file-hashed)`)),
    hashFileDigests: vi.fn().mockResolvedValue({
      sha1: Buffer.from('sha1'),
      sha256: Buffer.from('sha256'),
      sizeInBytes: 0,
    }),

    signJwt: vi.fn().mockReturnValue('mock-jwt-token'),
    verifyJwt: vi.fn().mockImplementation((token: string) => ({ verified: true, token })),
  };
}
