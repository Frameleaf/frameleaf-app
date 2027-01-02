import { StorageCore } from 'src/cores/storage.core.js';
import { JobName, JobStatus, UserMetadataKey } from 'src/enum.js';
import { AutoStackService } from 'src/services/auto-stack.service.js';
import { AUTO_STACK_PAIR_VERSION } from 'src/utils/auto-stack.js';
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
    mocks.stack.createAutomatic.mockResolvedValue({ id: 'stack-1', joined: false });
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
      {
        id: 'a',
        originalFileName: 'a.jpg',
        fileCreatedAt: at(0),
        technicalScore: 0.5,
        aestheticScore: 0.5,
        eyeScore: 0.2,
      },
      {
        id: 'b',
        originalFileName: 'b.jpg',
        fileCreatedAt: at(0.5),
        technicalScore: 0.8,
        aestheticScore: 0.6,
        eyeScore: 0.9,
      },
      {
        id: 'c',
        originalFileName: 'c.jpg',
        fileCreatedAt: at(1),
        technicalScore: 0.6,
        aestheticScore: 0.5,
        eyeScore: 0.9,
      },
    ]);

    await sut.handleAutoStack({ userId });

    expect(mocks.stack.createAutomatic).toHaveBeenCalledWith(userId, ['b', 'a', 'c'], 1, expect.any(Function));
    expect(mocks.event.emit).toHaveBeenCalledWith('StackCreate', { stackId: 'stack-1', userId });
  });

  it('puts the best frame on top once scores arrive, unless the owner chose the top photo', async () => {
    setting(true);
    mocks.stack.getAutoPickedStacks.mockResolvedValue([{ id: 'stack-1', primaryAssetId: 'a', assetIds: ['a', 'b'] }]);
    mocks.stack.getAutoStackScores.mockResolvedValue([
      {
        id: 'a',
        originalFileName: 'a.jpg',
        fileCreatedAt: at(0),
        technicalScore: 0.1,
        aestheticScore: null,
        eyeScore: null,
      },
      {
        id: 'b',
        originalFileName: 'b.jpg',
        fileCreatedAt: at(1),
        technicalScore: 0.9,
        aestheticScore: null,
        eyeScore: null,
      },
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
        ids.map((id) => ({
          id,
          originalFileName: `${id}.jpg`,
          fileCreatedAt: at(0),
          technicalScore: null,
          aestheticScore: null,
          eyeScore: null,
        })),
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
        stackId: null,
        partitionKey: ':timeline:false',
      },
      {
        id: 'jpg-1',
        originalFileName: 'IMG_1001.JPG',
        originalPath: '/upload/IMG_1001.JPG',
        fileCreatedAt: at(0),
        libraryId: null,
        stackId: null,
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

  it('still pairs Apple Photos edits when rawJpeg is off and filenameSuffixes is empty (FL-2188)', async () => {
    setting(true, { rawJpeg: false, filenameSuffixes: [] });
    mocks.stack.getAutoStackPairCandidates.mockResolvedValue([
      {
        id: 'o',
        originalFileName: 'IMG_7.HEIC',
        originalPath: '/u/a',
        fileCreatedAt: new Date(0),
        libraryId: null,
        stackId: null,
        partitionKey: 'p',
      },
      {
        id: 'e',
        originalFileName: 'IMG_E7.HEIC',
        originalPath: '/u/b',
        fileCreatedAt: new Date(0),
        libraryId: null,
        stackId: null,
        partitionKey: 'p',
      },
    ]);

    await sut.handleAutoStack({ userId });

    expect(mocks.stack.createAutomatic).toHaveBeenCalledWith(
      userId,
      ['e', 'o'],
      AUTO_STACK_PAIR_VERSION,
      expect.any(Function),
    );
  });

  it("keeps the AAE beside a library photo as the shown edit's companion, as a copy (FL-2188)", async () => {
    setting(true);
    const file = (id: string, name: string) => ({
      id,
      originalFileName: name,
      originalPath: `/mnt/photos/trip/${name}`,
      fileCreatedAt: new Date(0),
      libraryId: 'lib',
      stackId: null,
      partitionKey: 'p',
    });
    mocks.stack.getAutoStackPairCandidates.mockResolvedValue([file('o', 'IMG_7.HEIC'), file('e', 'IMG_E7.HEIC')]);
    mocks.storage.readdir.mockResolvedValue(['IMG_7.HEIC', 'IMG_E7.HEIC', 'IMG_7.AAE']);
    mocks.storage.stat.mockResolvedValue({ size: 3 } as never);
    mocks.storage.readFile.mockResolvedValue(Buffer.from('aae'));

    await sut.handleAutoStack({ userId });

    expect(mocks.storage.readFile).toHaveBeenCalledWith('/mnt/photos/trip/IMG_7.AAE');
    const [target] = mocks.storage.createFile.mock.calls[0];
    expect(target).not.toContain('/mnt/photos');
    expect(mocks.asset.addAdjustmentCompanion).toHaveBeenCalledWith(userId, 'e', target, expect.any(Buffer), 3);
  });

  it('never keeps an AAE that links into media storage, and removes the copy when keeping it fails (FL-2188)', async () => {
    setting(true);
    const file = (id: string, name: string) => ({
      id,
      originalFileName: name,
      originalPath: `/mnt/photos/trip/${name}`,
      fileCreatedAt: new Date(0),
      libraryId: 'lib',
      stackId: null,
      partitionKey: 'p',
    });
    mocks.stack.getAutoStackPairCandidates.mockResolvedValue([file('o', 'IMG_7.HEIC'), file('e', 'IMG_E7.HEIC')]);
    mocks.storage.readdir.mockResolvedValue(['IMG_7.HEIC', 'IMG_E7.HEIC', 'IMG_7.AAE']);
    mocks.storage.stat.mockResolvedValue({ size: 3 } as never);
    mocks.storage.readFile.mockResolvedValue(Buffer.from('aae'));
    mocks.storage.realpath.mockResolvedValueOnce(`${StorageCore.getMediaLocation()}/upload/someone/secret.jpg`);

    await sut.handleAutoStack({ userId });
    expect(mocks.storage.readFile).not.toHaveBeenCalled();

    mocks.stack.createAutomatic.mockResolvedValue({ id: 'stack-2', joined: false });
    mocks.asset.addAdjustmentCompanion.mockRejectedValueOnce(new Error('db down'));
    await sut.handleAutoStack({ userId });
    const [target] = mocks.storage.createFile.mock.calls[0];
    expect(mocks.storage.unlink).toHaveBeenCalledWith(target);
  });

  describe('soon after an upload (FL-2188)', () => {
    const file = (id: string, name: string, seconds = 0) => ({
      id,
      originalFileName: name,
      originalPath: `/upload/${name}`,
      fileCreatedAt: at(seconds),
      libraryId: null,
      stackId: null,
      partitionKey: 'p',
    });

    it('queues a pairing run for an Apple-named photo or video, and nothing for other names', async () => {
      mocks.asset.getById.mockResolvedValueOnce({ id: 'e', ownerId: userId, originalFileName: 'IMG_E7.MOV' } as never);
      await sut.onMetadataExtracted({ assetId: 'e', userId });
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.AutoStack, data: { userId, assetId: 'e' } });

      mocks.job.queue.mockClear();
      mocks.asset.getById.mockResolvedValueOnce({
        id: 'x',
        ownerId: userId,
        originalFileName: 'DSC_0001.JPG',
      } as never);
      await sut.onMetadataExtracted({ assetId: 'x', userId });
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it("stacks the asset just added with its counterparts only, Apple's edit on top", async () => {
      setting(true);
      mocks.asset.getById.mockResolvedValue({ id: 'o', ownerId: userId, originalFileName: 'IMG_7.MOV' } as never);
      mocks.stack.getAppleEditPairCandidates.mockResolvedValue([file('o', 'IMG_7.MOV'), file('e', 'IMG_E7.MOV', 2)]);

      await expect(sut.handleAutoStack({ userId, assetId: 'o' })).resolves.toBe(JobStatus.Success);

      expect(mocks.stack.getAppleEditPairCandidates).toHaveBeenCalledWith(userId, 'o', [String.raw`IMG\_E7.%`]);
      expect(mocks.stack.getAutoStackPairCandidates).not.toHaveBeenCalled();
      expect(mocks.stack.getAutoStackCandidates).not.toHaveBeenCalled();
      expect(mocks.stack.createAutomatic).toHaveBeenCalledWith(
        userId,
        ['e', 'o'],
        AUTO_STACK_PAIR_VERSION,
        expect.any(Function),
      );
    });

    it('does nothing with the setting off, or for an asset no longer the owner’s', async () => {
      setting(false);
      await expect(sut.handleAutoStack({ userId, assetId: 'o' })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.stack.getAutomaticStackIds).not.toHaveBeenCalled();

      setting(true);
      mocks.asset.getById.mockResolvedValue({ id: 'o', ownerId: 'someone', originalFileName: 'IMG_7.HEIC' } as never);
      await expect(sut.handleAutoStack({ userId, assetId: 'o' })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.stack.getAppleEditPairCandidates).not.toHaveBeenCalled();
    });
  });

  describe('after the first run (FL-2529)', () => {
    let users: Record<string, any>;
    const scope = { hours: [at(0)], folders: [] };

    beforeEach(() => {
      users = {};
      mocks.systemMetadata.get.mockImplementation((() => Promise.resolve({ users })) as never);
      mocks.systemMetadata.setEntry.mockImplementation((_key, _field, id, value) => {
        users[id] = value;
        return Promise.resolve();
      });
      mocks.stack.getAutoStackScope.mockResolvedValue(scope);
      setting(true);
    });

    it('looks at every photo once, then only around those changed', async () => {
      await sut.handleAutoStack({ userId });
      expect(mocks.stack.getAutoStackPairCandidates).toHaveBeenLastCalledWith(userId, undefined);

      await sut.handleAutoStack({ userId });
      expect(mocks.stack.getAutoStackPairCandidates).toHaveBeenLastCalledWith(userId, scope);
      expect(mocks.stack.getAutoStackCandidates).toHaveBeenLastCalledWith(userId, expect.any(Number), scope);
      expect(mocks.stack.getAutoPairStacks).toHaveBeenLastCalledWith(userId, scope);
    });

    it('looks for no new stacks when nothing changed', async () => {
      await sut.handleAutoStack({ userId });
      mocks.stack.getAutoStackPairCandidates.mockClear();
      mocks.stack.getAutoStackScope.mockResolvedValue({ hours: [], folders: [] });
      await sut.handleAutoStack({ userId });
      expect(mocks.stack.getAutoStackPairCandidates).not.toHaveBeenCalled();
      expect(mocks.stack.getAutoPickedStacks).toHaveBeenCalledTimes(2);
    });

    it('looks at every photo again when the settings changed', async () => {
      await sut.handleAutoStack({ userId });
      setting(true, { filenameSuffixes: ['_new'] });
      await sut.handleAutoStack({ userId });
      expect(mocks.stack.getAutoStackPairCandidates).toHaveBeenLastCalledWith(userId, undefined);
    });

    it('looks again around a burst that could not be stacked', async () => {
      mocks.stack.getAutoStackCandidates.mockResolvedValue(
        ['a', 'b'].map((id, index) => ({
          id,
          fileCreatedAt: at(index),
          autoStackId: null,
          partitionKey: 'Canon:R5',
          prevSimilarity: 0.97,
        })),
      );
      mocks.stack.getAutoStackScores.mockRejectedValue(new Error('connection lost'));
      await sut.handleAutoStack({ userId });
      await sut.handleAutoStack({ userId });
      expect(mocks.stack.getAutoStackScope).toHaveBeenCalledWith(userId, expect.any(Date), ['a']);
    });
  });

  it('removes the other automatic stacks when one may not be changed', async () => {
    setting(false);
    mocks.stack.getAutomaticStackIds.mockResolvedValue(['auto-1', 'auto-2']);
    mocks.stack.deleteAll.mockRejectedValueOnce(new Error('edit_owner_session_required'));

    await expect(sut.handleAutoStack({ userId })).resolves.toBe(JobStatus.Success);
    expect(mocks.stack.deleteAll).toHaveBeenCalledTimes(2);
  });

  it('reports a failure to remove a stack, after the others', async () => {
    setting(false);
    mocks.stack.getAutomaticStackIds.mockResolvedValue(['auto-1', 'auto-2']);
    mocks.stack.deleteAll.mockRejectedValueOnce(new Error('connection lost'));

    await expect(sut.handleAutoStack({ userId })).rejects.toThrow('1 automatic stacks could not be removed');
    expect(mocks.stack.deleteAll).toHaveBeenCalledTimes(2);
  });

  it('removes only automatic stacks when the setting is off, without remembering them as unstacked', async () => {
    setting(false);
    mocks.stack.getAutomaticStackIds.mockResolvedValue(['auto-1', 'auto-2']);

    await sut.handleAutoStack({ userId });

    expect(mocks.stack.deleteAll).toHaveBeenCalledWith(['auto-1'], undefined, expect.any(Function), false);
    expect(mocks.stack.deleteAll).toHaveBeenCalledWith(['auto-2'], undefined, expect.any(Function), false);
    expect(mocks.stack.getAutoStackCandidates).not.toHaveBeenCalled();
    expect(mocks.stack.createAutomatic).not.toHaveBeenCalled();
  });
});
