import { BadRequestException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { AssetFileType, JobName, JobStatus, MemoryShowLessKind, UserMetadataKey } from 'src/enum.js';
import { HolidayMessageService } from 'src/services/holiday-message.service.js';
import { HolidayCandidate, HolidayShow, pickHolidayPhotos } from 'src/utils/holiday-photos.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const photo = (id: string, taken: string, tier = 0, merit = 3): HolidayCandidate => ({
  id,
  localDateTime: new Date(`${taken}Z`),
  tier,
  merit,
  x: 0.3,
  y: null,
});
const toDto = (id: string) => ({ id, x: 0.3, y: 0.4 });

describe(HolidayMessageService.name, () => {
  let sut: HolidayMessageService;
  let mocks: ServiceMocks;

  const owner = authStub.user1.user.id;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(HolidayMessageService));
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 24, 12) });
    mocks.user.getMetadata.mockResolvedValue([]);
    mocks.storage.checkFileExists.mockResolvedValue(true);
    mocks.storage.readdir.mockResolvedValue([]);
    mocks.memory.getHolidayShown.mockImplementation((_, __, ___, ids) => Promise.resolve(new Set(ids)));
    mocks.memory.getHolidayPicks.mockImplementation((_, __, ids) =>
      Promise.resolve(ids.map((id) => ({ id, x: 0.3, y: null }))),
    );
    mocks.assetJob.getForGenerateThumbnailJob.mockImplementation((id) =>
      Promise.resolve({ id, originalPath: `/original/${id}.jpg`, files: [] } as never),
    );
    mocks.memory.getShowLess.mockResolvedValue([]);
    mocks.memory.getHolidayMatches.mockResolvedValue([]);
    mocks.memory.getHolidayCandidates.mockResolvedValue([
      photo('new', '2024-12-25T09:00:00'),
      photo('old', '2019-12-25T09:00:00'),
      photo('middle', '2021-12-25T09:00:00'),
    ]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** What the last preparation saved. */
  const prepared = () =>
    mocks.user.upsertMetadata.mock.calls.findLast(([, { key }]) => key === UserMetadataKey.HolidayShow)?.[1]
      .value as HolidayShow;
  const prepare = async (force?: boolean) => {
    await expect(sut.handlePrepare({ id: owner, force })).resolves.toBe(JobStatus.Success);
    return prepared();
  };
  const ready = (value: Partial<HolidayShow> = {}, record?: { year: number; playAgain: boolean }) =>
    mocks.user.getMetadata.mockResolvedValue([
      {
        key: UserMetadataKey.HolidayShow,
        value: { season: 2026, version: 7, photos: ['a', 'b', 'c'].map((id) => toDto(id)), lines: {}, ...value },
      },
      ...(record ? [{ key: UserMetadataKey.HolidayMessage, value: record }] : []),
    ] as never);

  describe('preparing', () => {
    it('chooses the best photos and enhances each from its original', async () => {
      mocks.memory.getHolidayCandidates.mockResolvedValue([
        photo('good', '2024-12-25T09:00:00', 0, 3),
        photo('best', '2019-12-25T09:00:00', 0, 6),
        photo('better', '2021-12-25T09:00:00', 0, 5),
      ]);
      const show = await prepare();
      expect(show).toEqual({
        season: 2026,
        version: Date.now(),
        photos: [toDto('best'), toDto('better'), toDto('good')],
        lines: {},
        unfinished: false,
      });
      expect(mocks.media.decodeImage).toHaveBeenCalledWith('/original/best.jpg', expect.anything());
      expect(mocks.media.renderShowPhoto).toHaveBeenCalledTimes(3);
    });

    it("uses the owner's edited version, never the original behind it", async () => {
      mocks.assetJob.getForGenerateThumbnailJob.mockImplementation((id) =>
        Promise.resolve({
          id,
          originalPath: `/original/${id}.jpg`,
          files: [
            { type: AssetFileType.Preview, isEdited: false, path: `/preview/${id}.jpg` },
            { type: AssetFileType.Preview, isEdited: true, path: `/edited/${id}.jpg` },
          ],
        } as never),
      );
      await prepare();
      expect(
        mocks.media.decodeImage.mock.calls.map(([path]) => String(path)).toSorted((a, b) => a.localeCompare(b)),
      ).toEqual(['/edited/middle.jpg', '/edited/new.jpg', '/edited/old.jpg']);
    });

    it('falls back to the preview, and leaves out a photo that cannot be read at all', async () => {
      mocks.memory.getHolidayCandidates.mockResolvedValue(
        ['a', 'b', 'c', 'broken'].map((id, index) => photo(id, `${2020 + index}-12-25T09:00:00`)),
      );
      mocks.assetJob.getForGenerateThumbnailJob.mockImplementation((id) =>
        Promise.resolve({
          id,
          originalPath: `/original/${id}.jpg`,
          files: [{ type: AssetFileType.Preview, isEdited: false, path: `/preview/${id}.jpg` }],
        } as never),
      );
      mocks.media.decodeImage.mockImplementation((path) =>
        String(path).startsWith('/original') || String(path).includes('broken')
          ? Promise.reject(new Error('unreadable'))
          : Promise.resolve({ data: Buffer.from(''), info: {} } as never),
      );
      const { photos } = await prepare();
      expect(photos.map(({ id }) => id).toSorted()).toEqual(['a', 'b', 'c']);
    });

    it('runs once a season, unless an administrator asks again', async () => {
      ready();
      await expect(sut.handlePrepare({ id: owner })).resolves.toBe(JobStatus.Skipped);
      await prepare(true);

      vi.setSystemTime(new Date(2027, 11, 14, 12));
      await expect(sut.handlePrepare({ id: owner })).resolves.toBe(JobStatus.Skipped);
      vi.setSystemTime(new Date(2027, 11, 15, 12));
      expect((await prepare()).season).toBe(2027);
    });

    it('prepares it again when its files are gone', async () => {
      ready();
      mocks.storage.checkFileExists.mockResolvedValue(false);
      await prepare();
    });

    it('queues only the accounts without one, and all of them when asked again', async () => {
      const done = [{ key: UserMetadataKey.HolidayShow, value: { season: 2026 } }];
      mocks.user.getList.mockResolvedValue([
        { id: 'done', metadata: done },
        { id: 'missing', metadata: [] },
      ] as never);
      const queued = () => mocks.job.queueAll.mock.lastCall![0].map(({ data }) => (data as { id: string }).id);
      await sut.handlePrepare({});
      expect(queued()).toEqual(['missing']);
      await sut.handlePrepare({ force: true });
      expect(queued()).toEqual(['done', 'missing']);
    });

    it('starts when the server does, and not again when everyone has theirs', async () => {
      mocks.user.getList.mockResolvedValue([{ id: 'missing', metadata: [] }] as never);
      mocks.cron.create.mockReturnValue();
      sut.onBootstrap();
      await vi.waitFor(() =>
        expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.HolidayMessagePrepare, data: {} }),
      );
      expect(mocks.cron.create).toHaveBeenCalledWith(expect.objectContaining({ expression: '0 0 15 12 *' }));

      mocks.job.queue.mockClear();
      mocks.user.getList.mockResolvedValue([
        { id: 'done', metadata: [{ key: UserMetadataKey.HolidayShow, value: { season: 2026 } }] },
      ] as never);
      sut.onBootstrap();
      await new Promise((resolve) => setImmediate(resolve));
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('clears away the copies of an earlier season', async () => {
      mocks.storage.checkFileExists.mockResolvedValue(true);
      mocks.storage.readdir.mockResolvedValue(['old.jpg', 'last-year.jpg']);
      await prepare();
      expect(mocks.storage.unlinkDir.mock.calls.map(([path]) => basename(path))).toEqual(['last-year.jpg']);
    });

    it('leaves out what the owner hides or asked memories to show less of', async () => {
      mocks.memory.getShowLess.mockResolvedValue([
        { kind: MemoryShowLessKind.Person, value: 'person', createdAt: new Date() },
        { kind: MemoryShowLessKind.Date, value: '12-24', createdAt: new Date() },
      ]);
      await prepare();
      expect(mocks.memory.getHolidayCandidates).toHaveBeenCalledWith(
        owner,
        { hiddenContent: expect.objectContaining({ userId: owner, includeNsfw: false }) },
        { personIds: ['person'], petIds: [], dates: ['12-24'] },
        'holidays',
      );
    });

    it('looks at the rest of the past year only when holiday photos are too few', async () => {
      await prepare();
      expect(mocks.memory.getHolidayCandidates).toHaveBeenCalledTimes(2);

      mocks.memory.getHolidayCandidates.mockClear();
      mocks.memory.getHolidayCandidates.mockResolvedValue(
        Array.from({ length: 20 }, (_, index) => photo(String(index), `${2005 + index}-12-25T09:00:00`)),
      );
      await prepare();
      expect(mocks.memory.getHolidayCandidates).toHaveBeenCalledTimes(1);
    });
  });

  describe('photos for a line', () => {
    beforeEach(() => {
      mocks.machineLearning.clipCacheKey.mockResolvedValue(randomUUID() as never);
      mocks.machineLearning.encodeText.mockImplementation((_, text) => Promise.resolve(text));
    });

    it('uses one that clearly shows it, never the same one twice', async () => {
      mocks.memory.getHolidayMatches.mockImplementation((_, __, ___, { embedding }) =>
        Promise.resolve(
          embedding.includes('snowman')
            ? [photo('snow', '2020-01-01T09:00:00')]
            : embedding.includes('sledding')
              ? [photo('snow', '2020-01-01T09:00:00'), photo('hill', '2020-01-02T09:00:00')]
              : [],
        ),
      );
      expect((await prepare()).lines).toEqual({ snowman: toDto('snow'), sleigh: toDto('hill') });
    });

    it('never looks for someone asleep', async () => {
      await prepare();
      const phrases = mocks.machineLearning.encodeText.mock.calls.map(([, text]) => text);
      expect(phrases).toHaveLength(5);
      expect(phrases.join(' ')).not.toMatch(/sleep/);
    });

    it('goes without them when visual search fails', async () => {
      mocks.machineLearning.encodeText.mockRejectedValue(new Error('offline'));
      vi.useFakeTimers({ now: new Date(2026, 11, 24, 12) });
      const preparing = prepare();
      await vi.advanceTimersByTimeAsync(120_000);
      await expect(preparing).resolves.toMatchObject({ lines: {}, photos: { length: 3 }, unfinished: true });

      // The next start tries again.
      ready({ unfinished: true });
      mocks.machineLearning.encodeText.mockImplementation((_, text) => Promise.resolve(text));
      await expect(prepare()).resolves.toMatchObject({ unfinished: false });
    });
  });

  it('plays the first time, once its photos are prepared', async () => {
    ready();
    await expect(sut.get(authStub.user1, { year: 2026 })).resolves.toEqual({
      show: true,
      preparing: false,
      version: 7,
      playAgain: false,
      photos: ['a', 'b', 'c'].map((id, index) => ({ ...toDto(id), place: String(index) })),
      lines: {},
    });
    expect(mocks.job.queue).not.toHaveBeenCalled();
  });

  it('waits until they are prepared, and has them prepared', async () => {
    const waiting = { show: false, preparing: true, photos: [] };
    await expect(sut.get(authStub.user1, { year: 2026 })).resolves.toMatchObject(waiting);
    expect(mocks.job.queue).toHaveBeenCalledWith({
      name: JobName.HolidayMessagePrepare,
      data: { id: owner },
    });

    ready({ season: 2025 });
    await expect(sut.get(authStub.user1, { year: 2026 })).resolves.toMatchObject(waiting);
    ready();
    mocks.storage.checkFileExists.mockResolvedValue(false);
    await expect(sut.get(authStub.user1, { year: 2026 })).resolves.toMatchObject(waiting);
  });

  it('plays from the replay link after it was dismissed, and leaves the record alone', async () => {
    ready({}, { year: 2026, playAgain: false });
    await expect(sut.get(authStub.user1, { year: 2026, replay: true })).resolves.toMatchObject({ show: true });
    expect(mocks.user.upsertMetadata).not.toHaveBeenCalled();
  });

  it('stays quiet once seen, without looking at any photos', async () => {
    ready({}, { year: 2026, playAgain: false });
    await expect(sut.get(authStub.user1, { year: 2026 })).resolves.toMatchObject({
      show: false,
      preparing: false,
      photos: [],
    });
    expect(mocks.memory.getHolidayShown).not.toHaveBeenCalled();
  });

  it('plays again for someone who asked, and a new holiday starts afresh', async () => {
    ready({}, { year: 2026, playAgain: true });
    await expect(sut.get(authStub.user1, { year: 2026 })).resolves.toMatchObject({ show: true, playAgain: true });
    await expect(sut.get(authStub.user1, { year: 2027 })).resolves.toMatchObject({ show: true, playAgain: false });
  });

  it('drops a photo that was hidden or Locked after it was prepared', async () => {
    ready({
      photos: ['a', 'b', 'c', 'd'].map((id) => toDto(id)),
      lines: { snowman: toDto('gone') },
    });
    mocks.memory.getHolidayShown.mockResolvedValue(new Set(['a', 'c', 'd']));
    const message = await sut.get(authStub.user1, { year: 2026 });
    expect(message.photos.map(({ id }) => id)).toEqual(['a', 'c', 'd']);
    expect(message.lines).toEqual({});
    await expect(sut.getPhoto(authStub.user1, 'gone')).rejects.toBeInstanceOf(NotFoundException);
    await expect(sut.getPhoto(authStub.user1, 'a')).resolves.toMatchObject({ contentType: 'image/jpeg' });
  });

  it('serves only photos of the message', async () => {
    ready();
    await expect(sut.getPhoto(authStub.user1, 'another')).rejects.toBeInstanceOf(NotFoundException);
  });

  describe('changing a photo', () => {
    it('shows the chosen photo in its place, enhanced like the others', async () => {
      ready();
      const change = { place: '1', assetId: 'mine' };
      await expect(sut.changePhoto(authStub.user1, change)).resolves.toEqual({ ...toDto('mine'), place: '1' });
      expect(mocks.media.renderShowPhoto).toHaveBeenCalledTimes(1);
      expect(prepared().photos.map(({ id }) => id)).toEqual(['a', 'b', 'c']);

      ready({ picks: { ...prepared().picks, dad: toDto('dad') } });
      const message = await sut.get(authStub.user1, { year: 2026 });
      expect(message.photos.map(({ id }) => id)).toEqual(['a', 'mine', 'c']);
      expect(message.lines.dad?.id).toBe('dad');
      await expect(sut.getPhoto(authStub.user1, 'mine')).resolves.toBeDefined();
    });

    it('keeps the changes made before', async () => {
      ready({ picks: { dad: toDto('dad') } });
      await sut.changePhoto(authStub.user1, { place: 'grandma', assetId: 'mine' });
      expect(prepared().picks).toEqual({ dad: toDto('dad'), grandma: toDto('mine') });
    });

    it('goes back to the first photo when the chosen one is hidden or Locked', async () => {
      ready({ picks: { 1: toDto('mine') } });
      mocks.memory.getHolidayPicks.mockResolvedValue([]);
      const message = await sut.get(authStub.user1, { year: 2026 });
      expect(message.photos.map(({ id }) => id)).toEqual(['a', 'b', 'c']);
      await expect(sut.getPhoto(authStub.user1, 'mine')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('refuses a photo that may not be shown, one that cannot be read, and a place without a photo', async () => {
      ready();
      const refused = (place: string) =>
        expect(sut.changePhoto(authStub.user1, { place, assetId: 'mine' })).rejects.toBeInstanceOf(BadRequestException);
      await refused('7');
      mocks.media.decodeImage.mockRejectedValue(new Error('unreadable'));
      await refused('1');
      mocks.media.decodeImage.mockResolvedValue({ data: Buffer.from(''), info: {} } as never);
      mocks.memory.getHolidayPicks.mockResolvedValueOnce([{ id: 'mine', x: null, y: null }]).mockResolvedValue([]);
      await refused('1');
      expect(mocks.storage.unlinkDir).toHaveBeenCalledTimes(1); // Locked while it was enhanced: its copy goes
      await refused('1');
      expect(mocks.user.upsertMetadata).not.toHaveBeenCalled();
    });

    it('outlasts a new preparation this season, with its file, but not the next season', async () => {
      ready({ picks: { dad: toDto('mine') } });
      mocks.storage.readdir.mockResolvedValue(['mine.jpg', 'other.jpg']);
      expect((await prepare(true)).picks).toEqual({ dad: toDto('mine') });
      expect(mocks.storage.unlinkDir.mock.calls.map(([path]) => basename(path))).toEqual(['other.jpg']);

      vi.setSystemTime(new Date(2027, 11, 15, 12));
      expect((await prepare()).picks).toBeUndefined();
    });
  });

  it('remembers that it was seen', async () => {
    await sut.update(authStub.user1, { year: 2026, playAgain: true });
    expect(mocks.user.upsertMetadata).toHaveBeenCalledWith(authStub.user1.user.id, {
      key: UserMetadataKey.HolidayMessage,
      value: { year: 2026, playAgain: true },
    });
  });
});

describe(pickHolidayPhotos.name, () => {
  const ids = (photos: HolidayCandidate[]) => pickHolidayPhotos(photos).map(({ id }) => id);

  it('shows none when there are fewer than three', () => {
    expect(ids([photo('a', '2020-12-25T09:00:00'), photo('b', '2021-12-25T09:00:00')])).toEqual([]);
  });

  it('takes one photo of each moment', () => {
    expect(
      ids([
        photo('best', '2020-12-25T09:00:00', 0, 6),
        photo('burst', '2020-12-25T09:04:00', 0, 5),
        photo('lunch', '2020-12-25T13:00:00'),
        photo('later', '2021-12-25T09:00:00'),
      ]),
    ).toEqual(['best', 'later', 'lunch']);
  });

  it('spreads over the years before taking more from one, and fills from December 25 outward', () => {
    const day = Array.from({ length: 24 }, (_, hour) =>
      photo(`2024-${hour}`, `2024-12-25T${String(hour).padStart(2, '0')}:00:00`, 0, 5),
    );
    const picked = ids([
      ...day,
      photo('2019', '2019-12-25T09:00:00', 0, 4.5),
      photo('eve', '2022-12-24T19:00:00', 1, 9),
      photo('summer', '2026-07-01T12:00:00', 3, 9),
    ]);
    expect(picked).toHaveLength(20);
    expect(picked[1]).toBe('2019');
    expect(picked).not.toContain('eve');
    expect(ids([...day.slice(0, 2), photo('eve', '2022-12-24T19:00:00', 1, 9)])).toContain('eve');
  });
});
