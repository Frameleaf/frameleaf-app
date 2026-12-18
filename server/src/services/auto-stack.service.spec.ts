import { JobName, JobStatus, UserMetadataKey } from 'src/enum.js';
import { AutoStackService } from 'src/services/auto-stack.service.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 5, 12, 0, 0) + seconds * 1000);
const userId = 'user-1';

describe(AutoStackService.name, () => {
  let sut: AutoStackService;
  let mocks: ServiceMocks;

  const setting = (enabled: boolean, extra: Record<string, unknown> = {}) =>
    mocks.user.getMetadata.mockResolvedValue([
      { key: UserMetadataKey.Preferences, value: { autoStack: { enabled, ...extra } } },
    ] as never);

  beforeEach(() => {
    ({ sut, mocks } = newTestService(AutoStackService));
    mocks.stack.getAutoStackCandidates.mockResolvedValue([]);
    mocks.stack.getAutoStackPairCandidates.mockResolvedValue([]);
    mocks.stack.getAutoPickedStacks.mockResolvedValue([]);
    mocks.stack.getAutoPairStacks.mockResolvedValue([]);
    mocks.stack.createAutomatic.mockResolvedValue({ id: 'stack-1' });
    mocks.stack.setAutoPrimary.mockResolvedValue(true);
    mocks.stack.deleteAll.mockResolvedValue();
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

    expect(mocks.stack.createAutomatic).toHaveBeenCalledWith(userId, ['b', 'a', 'c'], 1, expect.any(Function));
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

    expect(mocks.stack.setAutoPrimary).toHaveBeenCalledWith('stack-1', userId, 'b', expect.any(Function));
  });

  it('carries on when one burst cannot be stacked', async () => {
    setting(true);
    const frames = (prefix: string, start: number) =>
      [0, 1].map((index) => ({
        id: `${prefix}${index}`,
        fileCreatedAt: at(start + index),
        autoStackId: null,
        partitionKey: 'Canon:R5',
        prevSimilarity: 0.97,
      }));
    mocks.stack.getAutoStackCandidates.mockResolvedValue([...frames('a', 0), ...frames('b', 60)]);
    mocks.stack.getAutoStackScores.mockImplementation((ids: string[]) =>
      Promise.resolve(
        ids.map((id) => ({ id, fileCreatedAt: at(0), technicalScore: null, aestheticScore: null, eyeScore: null })),
      ),
    );
    mocks.stack.createAutomatic.mockRejectedValueOnce(new Error('edit_manual_stack_conflict'));

    await expect(sut.handleAutoStack({ userId })).resolves.toBe(JobStatus.Success);

    expect(mocks.stack.createAutomatic).toHaveBeenCalledTimes(2);
  });

  it('pairs RAW+JPEG and suffix-matched photos with autoVersion 2 respecting primary preference', async () => {
    setting(true, { rawJpeg: true, rawJpegPrimary: 'raw', filenameSuffixes: ['_edited'], preferSuffixOnTop: true });
    mocks.stack.getAutoStackPairCandidates.mockResolvedValue([
      {
        id: 'raw-1',
        originalFileName: 'IMG_1001.CR3',
        originalPath: '/upload/IMG_1001.CR3',
        fileCreatedAt: at(0),
        libraryId: null,
        partitionKey: ':timeline:false',
      },
      {
        id: 'jpg-1',
        originalFileName: 'IMG_1001.JPG',
        originalPath: '/upload/IMG_1001.JPG',
        fileCreatedAt: at(0),
        libraryId: null,
        partitionKey: ':timeline:false',
      },
    ]);

    await sut.handleAutoStack({ userId });

    expect(mocks.stack.createAutomatic).toHaveBeenCalledWith(userId, ['raw-1', 'jpg-1'], 2, expect.any(Function));
    expect(mocks.event.emit).toHaveBeenCalledWith('StackCreate', { stackId: 'stack-1', userId });
  });

  it('updates existing automatic pair stack primary when rawJpegPrimary changes', async () => {
    setting(true, { rawJpegPrimary: 'raw' });
    mocks.stack.getAutoPairStacks.mockResolvedValue([
      {
        id: 'pair-stack-1',
        primaryAssetId: 'jpg-1',
        assets: [
          { id: 'jpg-1', originalFileName: 'IMG_1001.JPG', fileCreatedAt: at(0) },
          { id: 'raw-1', originalFileName: 'IMG_1001.CR3', fileCreatedAt: at(0) },
        ],
      },
    ]);

    await sut.handleAutoStack({ userId });

    expect(mocks.stack.setAutoPrimary).toHaveBeenCalledWith('pair-stack-1', userId, 'raw-1', expect.any(Function));
  });

  it('skips pair candidate query when rawJpeg is off and filenameSuffixes is empty', async () => {
    setting(true, { rawJpeg: false, filenameSuffixes: [] });

    await sut.handleAutoStack({ userId });

    expect(mocks.stack.getAutoStackPairCandidates).not.toHaveBeenCalled();
  });

  it('removes only automatic stacks when the setting is off, without remembering them as unstacked', async () => {
    setting(false);
    mocks.stack.getAutomaticStackIds.mockResolvedValue(['auto-1', 'auto-2']);

    await sut.handleAutoStack({ userId });

    expect(mocks.stack.deleteAll).toHaveBeenCalledWith(['auto-1', 'auto-2'], undefined, expect.any(Function), false);
    expect(mocks.stack.getAutoStackCandidates).not.toHaveBeenCalled();
    expect(mocks.stack.createAutomatic).not.toHaveBeenCalled();
  });
});
