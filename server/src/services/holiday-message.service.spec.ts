import { MemoryShowLessKind, UserMetadataKey } from 'src/enum.js';
import { HolidayMessageService } from 'src/services/holiday-message.service.js';
import { HolidayCandidate, pickHolidayPhotos } from 'src/utils/holiday-photos.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const photo = (id: string, taken: string, tier = 0, merit = 3): HolidayCandidate => ({
  id,
  localDateTime: new Date(`${taken}Z`),
  tier,
  merit,
});

describe(HolidayMessageService.name, () => {
  let sut: HolidayMessageService;
  let mocks: ServiceMocks;

  const seen = (value: { year: number; playAgain: boolean }) =>
    mocks.user.getMetadata.mockResolvedValue([{ key: UserMetadataKey.HolidayMessage, value }] as never);

  beforeEach(() => {
    ({ sut, mocks } = newTestService(HolidayMessageService));
    mocks.user.getMetadata.mockResolvedValue([]);
    mocks.memory.getShowLess.mockResolvedValue([]);
    mocks.memory.getHolidayCandidates.mockResolvedValue([
      photo('new', '2024-12-25T09:00:00'),
      photo('old', '2019-12-25T09:00:00'),
      photo('middle', '2021-12-25T09:00:00'),
    ]);
  });

  it('plays the first time, with the photos oldest first', async () => {
    await expect(sut.get(authStub.user1, 2026)).resolves.toEqual({
      show: true,
      playAgain: false,
      photos: [
        { id: 'old', takenOn: '2019-12-25' },
        { id: 'middle', takenOn: '2021-12-25' },
        { id: 'new', takenOn: '2024-12-25' },
      ],
    });
  });

  it('stays quiet once seen, without reading any photos', async () => {
    seen({ year: 2026, playAgain: false });
    await expect(sut.get(authStub.user1, 2026)).resolves.toEqual({ show: false, playAgain: false, photos: [] });
    expect(mocks.memory.getHolidayCandidates).not.toHaveBeenCalled();
  });

  it('plays again for someone who asked, and a new holiday starts afresh', async () => {
    seen({ year: 2026, playAgain: true });
    await expect(sut.get(authStub.user1, 2026)).resolves.toMatchObject({ show: true, playAgain: true });
    await expect(sut.get(authStub.user1, 2027)).resolves.toMatchObject({ show: true, playAgain: false });
  });

  it('leaves out what the owner hides or asked memories to show less of, even with Locked open', async () => {
    const suppressedContent = {
      userId: authStub.user1.user.id,
      includeNsfw: true,
      tagIds: ['tag'],
      personIds: [],
      petIds: [],
      scope: 'owned' as const,
    };
    mocks.memory.getShowLess.mockResolvedValue([
      { kind: MemoryShowLessKind.Person, value: 'person', createdAt: new Date() },
      { kind: MemoryShowLessKind.Date, value: '12-24', createdAt: new Date() },
    ]);
    await sut.get({ ...authStub.user1, suppressedContent }, 2026);
    expect(mocks.memory.getHolidayCandidates).toHaveBeenCalledWith(
      authStub.user1.user.id,
      { hiddenContent: suppressedContent },
      { personIds: ['person'], petIds: [], dates: ['12-24'] },
      'holidays',
    );
  });

  it('looks at the rest of the past year only when holiday photos do not fill the ribbon', async () => {
    await sut.get(authStub.user1, 2026);
    expect(mocks.memory.getHolidayCandidates).toHaveBeenCalledTimes(2);

    mocks.memory.getHolidayCandidates.mockClear();
    mocks.memory.getHolidayCandidates.mockResolvedValue(
      Array.from({ length: 7 }, (_, index) => photo(String(index), `${2015 + index}-12-25T09:00:00`)),
    );
    await sut.get(authStub.user1, 2026);
    expect(mocks.memory.getHolidayCandidates).toHaveBeenCalledTimes(1);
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
    ).toEqual(['best', 'lunch', 'later']);
  });

  it('spreads over the years before taking more from one, and fills from December 25 outward', () => {
    const day = Array.from({ length: 6 }, (_, hour) => photo(`2024-${hour}`, `2024-12-25T1${hour}:00:00`, 0, 5));
    const picked = ids([
      ...day,
      photo('2019', '2019-12-25T09:00:00', 0, 3),
      photo('eve', '2022-12-24T19:00:00', 1, 9),
      photo('summer', '2026-07-01T12:00:00', 3, 9),
    ]);
    expect(picked).toHaveLength(7);
    expect(picked[0]).toBe('2019');
    expect(picked).not.toContain('eve');
    expect(ids([...day.slice(0, 2), photo('eve', '2022-12-24T19:00:00', 1, 9)])).toContain('eve');
  });
});
