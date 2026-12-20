import { type Mocked, vi } from 'vitest';
import type { MetadataRepository } from 'src/repositories/metadata.repository.js';
import type { RepositoryInterface } from 'src/types.js';

export function newMetadataRepositoryMock(): Mocked<RepositoryInterface<MetadataRepository>> {
  return {
    setMaxConcurrency: vi.fn(),
    teardown: vi.fn(),
    readTags: vi.fn(),
    readAllTags: vi.fn(),
    readJpegSignature: vi.fn(),
    readLogVideoTags: vi.fn().mockResolvedValue({}),
    writeTags: vi.fn(),
    extractBinaryTag: vi.fn(),
    inspectLocation: vi.fn(),
    sweepLocationFree: vi.fn(),
    writeLocationFreeCopy: vi.fn(),
    acquireLocationFreeOriginal: vi.fn(),
  };
}
