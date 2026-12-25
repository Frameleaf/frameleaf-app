import { cloneDeep } from 'lodash-es';
import type { SystemConfig } from 'src/dtos/config.dto.js';
import type { QueueExecution } from 'src/queue/types.js';
import { queueExecution } from 'src/queue/context.js';
import { JobDependencyUnavailable } from 'src/queue/dependency.js';
import { WildlifeService } from 'src/services/wildlife.service.js';
import { mlDestinationStub } from 'test/fixtures/ml-destination.stub.js';
import { systemConfigStub } from 'test/fixtures/system-config.stub.js';
import { type ServiceMocks, newTestService } from 'test/utils.js';

const makeExecution = (signal = new AbortController().signal): QueueExecution => ({
  claim: { data: {}, safeToRetry: true } as never,
  signal,
  progress: vi.fn(),
  progressUnits: 0,
  buffering: false,
  adoptions: [],
  followups: [],
});

describe('WildlifeService', () => {
  let sut: WildlifeService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(WildlifeService));
    const config = cloneDeep(systemConfigStub.machineLearningEnabled) as SystemConfig;
    config.machineLearning.clip.wildlife = { enabled: true, scope: 'all' };
    mocks.systemMetadata.get.mockResolvedValue(config as never);
    mocks.machineLearning.clipCacheKey.mockResolvedValue('producer-v1');
    mocks.search.getWildlifeRecords.mockResolvedValue(new Map());
    vi.spyOn(sut as any, 'selectClipTextDestination').mockResolvedValue({
      destinationId: mlDestinationStub.local.id,
      kind: mlDestinationStub.local.kind,
      endpoint: { url: 'http://ml:3003', assertAuthority: vi.fn() },
    });
  });

  it('deduplicates concurrent queued vocabulary encodes and batches prompts via encodeTextBatch', async () => {
    const { promise: batchPromise, resolve: resolveBatch } = Promise.withResolvers<string[]>();
    mocks.machineLearning.encodeTextBatch.mockImplementation((_selection, prompts) =>
      batchPromise.then((res) => (res.length === prompts.length ? res : prompts.map(() => '[1,0,0]'))),
    );

    const execA = makeExecution();
    const execB = makeExecution();
    const callA = queueExecution.run(execA, () => sut.nameAsset('asset-a', '[1,0,0]'));
    const callB = queueExecution.run(execB, () => sut.nameAsset('asset-b', '[1,0,0]'));

    // Flush microtasks so both jobs reach the shared in-flight vocabulary encode.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mocks.machineLearning.encodeTextBatch).toHaveBeenCalledTimes(1);
    expect(mocks.machineLearning.encodeText).not.toHaveBeenCalled();

    resolveBatch([]);
    await Promise.all([callA, callB]);
    expect(mocks.machineLearning.encodeTextBatch).toHaveBeenCalledTimes(1);
  });

  it('propagates JobDependencyUnavailable deferral to waiters sharing a failed vocabulary encode', async () => {
    mocks.machineLearning.clipCacheKey.mockResolvedValue('producer-v2-defer');
    const { promise: pendingBatch, reject: rejectBatch } = Promise.withResolvers<string[]>();
    mocks.machineLearning.encodeTextBatch.mockImplementation(() => pendingBatch);

    const execA = makeExecution();
    const execB = makeExecution();
    const callA = queueExecution.run(execA, () => sut.nameAsset('asset-a', '[1,0,0]'));
    const callB = queueExecution.run(execB, () => sut.nameAsset('asset-b', '[1,0,0]'));

    await new Promise((resolve) => setTimeout(resolve, 10));
    rejectBatch(new JobDependencyUnavailable('destination-capacity'));

    await expect(callA).rejects.toBeInstanceOf(JobDependencyUnavailable);
    await expect(callB).rejects.toBeInstanceOf(JobDependencyUnavailable);
    expect(execB.dependencyReason).toBe('destination-capacity');
  });
});
