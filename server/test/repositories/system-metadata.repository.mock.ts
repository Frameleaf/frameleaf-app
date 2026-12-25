import { type Mocked, vi } from 'vitest';
import type { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import type { RepositoryInterface } from 'src/types.js';
import { clearConfigCache } from 'src/utils/config.js';

export function newSystemMetadataRepositoryMock(): Mocked<RepositoryInterface<SystemMetadataRepository>> {
  clearConfigCache();

  const mockRepo = {
    withConfigTransaction: vi.fn(),
    withConfigRead: vi.fn(),
    getEffectiveConfigEpoch: vi.fn().mockResolvedValue(null),
    get: vi.fn() as any,
    set: vi.fn(),
    setEntry: vi.fn(),
    deleteEntry: vi.fn(),
    deleteEntries: vi.fn(),
    mergeEntry: vi.fn().mockResolvedValue(true),
    setWhere: vi.fn().mockResolvedValue(true),
    setServed: vi.fn(),
    delete: vi.fn(),
    readFile: vi.fn(),
    startIntegrityRun: vi.fn(),
    updateIntegrityRun: vi.fn(),
    completeIntegrityRun: vi.fn(),
    clearIntegrityRun: vi.fn(),
    setModelDownloadKeyCheck: vi.fn(),
  } as Mocked<RepositoryInterface<SystemMetadataRepository>>;

  mockRepo.withConfigTransaction.mockImplementation((callback) => callback(mockRepo as never, undefined as never));

  return mockRepo;
}
