import { JobName, JobStatus, UserMetadataKey } from 'src/enum.js';
import { AutoStackService } from 'src/services/auto-stack.service.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 5, 12, 0, 0) + seconds * 1000);
const userId = 'user-1';

describe(AutoStackService.name, () => {
  let sut: AutoStackService;
  let mocks: ServiceMocks;

  const setting = (enabled: boolean) =>
    mocks.user.getMetadata.mockResolvedValue([
      { key: UserMetadataKey.Preferences, value: { autoStack: { enabled } } },
    ] as never);

  beforeEach(() => {
    ({ sut, mocks } = newTestService(AutoStackService));
    mocks.stack.getAutoStackCandidates.mockResolvedValue([]);
    mocks.stack.getAutoPickedStacks.mockResolvedValue([]);
    mocks.stack.create.mockResolvedValue({ id: 'stack-1' } as never);
  });

  it('queues a run for each account', async () => {
    mocks.user.getList.mockResolvedValue([{ id: 'a' }, { id: 'b' }] as never);
    await expect(sut.handleQueueAll()).resolves.toBe(JobStatus.Success);
    expect(mocks.job.queueAll).toHaveBeenCalledWith([
      { name: JobName.AutoStack, data: { userId: 'a' } },
      { name: JobName.AutoStack, data: { userId: 'b' } },
    ]);
  });

  it('stacks a burst automatically with the best frame on top', async () => {
    setting(true);
    mocks.stack.getAutoStackCandidates.mockResolvedValue(
      ['a', 'b', 'c'].map((id, index) => ({
        id,
        fileCreatedAt: at(index * 0.5),
        autoStackId: null,
        partitionKey: 'Canon:R5',
        prevSimilarity: 0.97,
      })),
    );
    mocks.stack.getAutoStackScores.mockResolvedValue([
      { id: 'a', fileCreatedAt: at(0), technicalScore: 0.5, aestheticScore: 0.5, eyeScore: 0.2 },
      { id: 'b', fileCreatedAt: at(0.5), technicalScore: 0.8, aestheticScore: 0.6, eyeScore: 0.9 },
      { id: 'c', fileCreatedAt: at(1), technicalScore: 0.6, aestheticScore: 0.5, eyeScore: 0.9 },
    ]);

    await sut.handleAutoStack({ userId });

    expect(mocks.stack.create).toHaveBeenCalledWith(
      { ownerId: userId, isAutomatic: true, autoVersion: 1 },
      ['b', 'a', 'c'],
      undefined,
      expect.any(Function),
    );
    expect(mocks.event.emit).toHaveBeenCalledWith('StackCreate', { stackId: 'stack-1', userId });
  });

  it('puts the best frame on top once scores arrive, unless the owner chose the top photo', async () => {
    setting(true);
    mocks.stack.getAutoPickedStacks.mockResolvedValue([{ id: 'stack-1', primaryAssetId: 'a', assetIds: ['a', 'b'] }]);
    mocks.stack.getAutoStackScores.mockResolvedValue([
      { id: 'a', fileCreatedAt: at(0), technicalScore: 0.1, aestheticScore: null, eyeScore: null },
      { id: 'b', fileCreatedAt: at(1), technicalScore: 0.9, aestheticScore: null, eyeScore: null },
    ]);

    await sut.handleAutoStack({ userId });

    expect(mocks.stack.update).toHaveBeenCalledWith(
      'stack-1',
      { primaryAssetId: 'b' },
      {},
      undefined,
      expect.any(Function),
    );
  });

  it('removes only automatic stacks when the setting is off, without remembering them as unstacked', async () => {
    setting(false);
    mocks.stack.getAutomaticStackIds.mockResolvedValue(['auto-1', 'auto-2']);

    await sut.handleAutoStack({ userId });

    expect(mocks.stack.deleteAll).toHaveBeenCalledWith(['auto-1', 'auto-2'], undefined, expect.any(Function), false);
    expect(mocks.stack.getAutoStackCandidates).not.toHaveBeenCalled();
    expect(mocks.stack.create).not.toHaveBeenCalled();
  });
});
