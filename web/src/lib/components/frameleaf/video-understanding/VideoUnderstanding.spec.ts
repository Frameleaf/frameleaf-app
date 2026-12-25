import { VideoUnderstandingState, type VideoUnderstandingResponseDto } from '@frameleaf/sdk';
import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages, init } from 'svelte-i18n';
import { getIntersectionObserverMock } from '$lib/__mocks__/intersection-observer.mock';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import {
  chapterAt,
  nextChapterStart,
  previousChapterStart,
  shownState,
  videoUnderstanding,
} from '$lib/frameleaf/video-understanding.svelte';
import en from '../../../../../../i18n/en.json';
import PersonInVideos from './PersonInVideos.svelte';
import SearchVideoHits from './SearchVideoHits.svelte';
import VideoUnderstandingInfo from './VideoUnderstandingInfo.svelte';

const navigation = vi.hoisted(() => ({ goto: vi.fn() }));
vi.mock('$app/navigation', async (original) => ({ ...(await original<object>()), ...navigation }));

const ASSET_ID = '00000000-0000-4000-8000-0000000000a1';
const PERSON_ID = '00000000-0000-4000-8000-0000000000b1';

const chapter = (id: string, startMs: number, endMs: number, title: string) => ({
  id,
  startMs,
  endMs,
  title,
  generatedTitle: title,
  caption: `${title} caption`,
  renamed: false,
});

const chapters = [
  chapter('c1', 0, 60_000, 'Arriving at the lake'),
  chapter('c2', 60_000, 150_000, 'Lunch on the dock'),
  chapter('c3', 150_000, 288_000, 'Swimming'),
];

const understood = (overrides: Partial<VideoUnderstandingResponseDto> = {}): VideoUnderstandingResponseDto => ({
  state: VideoUnderstandingState.Ready,
  enabled: true,
  progress: 1,
  durationMs: 288_000,
  readUpToMs: null,
  chapters,
  people: [
    {
      personId: PERSON_ID,
      clusterKey: null,
      name: 'Jamie',
      appearances: [
        { startMs: 12_000, endMs: 20_000 },
        { startMs: 100_000, endMs: 110_000 },
      ],
    },
    { personId: null, clusterKey: 'k1', name: null, appearances: [{ startMs: 5000, endMs: 9000 }] },
  ],
  ...overrides,
});

beforeAll(async () => {
  addMessages('en-US', en);
  await init({ fallbackLocale: 'en-US', initialLocale: 'en-US' });
  vi.stubGlobal('IntersectionObserver', getIntersectionObserverMock());
});

beforeEach(() => {
  sdkMock.getAssetInfo.mockReturnValue(new Promise(() => {}));
  videoUnderstanding.choose(ASSET_ID, null);
  sdkMock.getAssetFilmstrip.mockReturnValue(new Promise(() => {}));
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('chapter steps', () => {
  it('finds the playing chapter and the next one, dimming next on the last', () => {
    expect(chapterAt(chapters, 70_000)?.id).toBe('c2');
    expect(nextChapterStart(chapters, 70_000)).toBe(150_000);
    expect(nextChapterStart(chapters, 200_000)).toBeNull();
  });

  it('goes to the chapter start, or the chapter before in its first 3 seconds', () => {
    expect(previousChapterStart(chapters, 90_000)).toBe(60_000);
    expect(previousChapterStart(chapters, 61_000)).toBe(0);
    expect(previousChapterStart(chapters, 1000)).toBe(0);
    expect(previousChapterStart([], 1000)).toBeNull();
  });

  it('shows a server that does not read videos as not read yet', () => {
    expect(shownState(understood({ enabled: false }))).toBe(VideoUnderstandingState.Waiting);
  });
});

describe('the reading store', () => {
  it('asks again until the reading settles, then keeps it', async () => {
    const id = '00000000-0000-4000-8000-0000000000a2';
    sdkMock.getVideoUnderstanding.mockResolvedValueOnce(understood({ state: VideoUnderstandingState.Waiting }));
    await videoUnderstanding.load(id);
    sdkMock.getVideoUnderstanding.mockResolvedValueOnce(understood());
    await videoUnderstanding.load(id);
    await videoUnderstanding.load(id);
    expect(sdkMock.getVideoUnderstanding).toHaveBeenCalledTimes(2);
  });

  it('drops other videos after naming a face, and clears the choice when the player leaves', async () => {
    const other = '00000000-0000-4000-8000-0000000000a3';
    sdkMock.getVideoUnderstanding.mockResolvedValue(understood());
    await videoUnderstanding.load(ASSET_ID, true);
    await videoUnderstanding.load(other, true);
    sdkMock.nameVideoFace.mockResolvedValue({ personId: PERSON_ID, name: 'Jamie', created: false });
    const unbind = videoUnderstanding.bindPlayer(ASSET_ID, () => {});
    await videoUnderstanding.nameFace(ASSET_ID, 'k1', { personId: PERSON_ID });

    expect(videoUnderstanding.entry(other)).toBeUndefined();
    const people = videoUnderstanding.entry(ASSET_ID)?.data?.people ?? [];
    expect(people).toHaveLength(1);
    expect(people[0].appearances).toHaveLength(3);
    expect(videoUnderstanding.chosenIn(ASSET_ID)).toBe(PERSON_ID);

    unbind();
    expect(videoUnderstanding.chosenIn(ASSET_ID)).toBeNull();
    expect(videoUnderstanding.named).toBeNull();
  });
});

describe('VideoUnderstandingInfo', () => {
  it('lists the people and chapters of a read video', () => {
    render(VideoUnderstandingInfo, { assetId: ASSET_ID, data: understood(), canEdit: true });
    expect(screen.getByText('People in this video')).toBeInTheDocument();
    expect(screen.getByText('Jamie')).toBeInTheDocument();
    expect(screen.getByText('Who is this?')).toBeInTheDocument();
    expect(screen.getByText('Lunch on the dock')).toBeInTheDocument();
    expect(
      screen.getByText('Frameleaf wrote these titles and captions. Rename any title that isn’t right.'),
    ).toBeInTheDocument();
  });

  it('leaves out Chapters for a read video that has none, and naming for non-owners', () => {
    render(VideoUnderstandingInfo, { assetId: ASSET_ID, data: understood({ chapters: [] }), canEdit: false });
    expect(screen.queryByText('Chapters')).not.toBeInTheDocument();
    expect(
      screen.queryByText('Frameleaf wrote these titles and captions. Rename any title that isn’t right.'),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add a name' })).not.toBeInTheDocument();
  });

  it('says a short video has no chapters', () => {
    render(VideoUnderstandingInfo, {
      assetId: ASSET_ID,
      data: understood({ state: VideoUnderstandingState.Short, durationMs: 24_000, chapters: [] }),
      canEdit: true,
    });
    expect(
      screen.getByText('Chapters are made for videos of 2 minutes or more. This one is 0:24 long.'),
    ).toBeInTheDocument();
  });

  it('shows how far reading has got', () => {
    render(VideoUnderstandingInfo, {
      assetId: ASSET_ID,
      data: understood({ state: VideoUnderstandingState.Reading, progress: 0.4, readUpToMs: 115_000 }),
      canEdit: true,
    });
    expect(screen.getByText(/Read up to 1:55 of 4:48/)).toBeInTheDocument();
    expect(screen.getByText('More chapters appear as Frameleaf reads the rest.')).toBeInTheDocument();
  });

  it('offers Try again on a video that could not be read, to editors only', async () => {
    sdkMock.retryVideoUnderstanding.mockResolvedValue(understood({ state: VideoUnderstandingState.Waiting }));
    const view = render(VideoUnderstandingInfo, {
      assetId: ASSET_ID,
      data: understood({ state: VideoUnderstandingState.Failed, people: [], chapters: [] }),
      canEdit: true,
    });
    expect(screen.getByText('Couldn’t read this video')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(sdkMock.retryVideoUnderstanding).toHaveBeenCalledWith({ id: ASSET_ID });

    await view.rerender({ canEdit: false });
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });

  it('keeps showing what an earlier read found when another go fails', () => {
    render(VideoUnderstandingInfo, {
      assetId: ASSET_ID,
      data: understood({ state: VideoUnderstandingState.Failed }),
      canEdit: true,
    });
    expect(screen.getByText('Couldn’t read this video')).toBeInTheDocument();
    expect(screen.getByText('Lunch on the dock')).toBeInTheDocument();
  });

  it('renames a chapter and puts Frameleaf’s title back', async () => {
    sdkMock.updateVideoChapter.mockResolvedValue({ ...chapters[1], title: 'Picnic', renamed: true });
    render(VideoUnderstandingInfo, { assetId: ASSET_ID, data: understood(), canEdit: true });
    await fireEvent.click(screen.getByRole('button', { name: 'Rename chapter: Lunch on the dock' }));
    const input = screen.getByLabelText('Chapter title');
    await fireEvent.input(input, { target: { value: 'Picnic' } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(sdkMock.updateVideoChapter).toHaveBeenCalledWith({
      id: ASSET_ID,
      chapterId: 'c2',
      videoChapterUpdateDto: { title: 'Picnic' },
    });
  });
});

describe('PersonInVideos', () => {
  it('lists the videos a person is in with the times they appear', async () => {
    sdkMock.getPersonVideoAppearances.mockResolvedValue({
      items: [
        {
          assetId: ASSET_ID,
          durationMs: 288_000,
          fileCreatedAt: '2026-08-16T10:00:00.000Z',
          city: 'Lake Louise',
          originalFileName: 'Lake morning.mp4',
          appearances: [
            { startMs: 12_000, endMs: 20_000 },
            { startMs: 100_000, endMs: 110_000 },
            { startMs: 200_000, endMs: 210_000 },
          ],
        },
      ],
      hasNextPage: false,
      total: 1,
      remaining: 14,
      libraryVideoCount: 212,
    });
    render(PersonInVideos, { person: { id: PERSON_ID, name: 'Jamie' } });
    expect(await screen.findByText('Jamie appears at')).toBeInTheDocument();
    expect(screen.getByText('Lake morning')).toBeInTheDocument();
    expect(sdkMock.getAssetInfo).not.toHaveBeenCalled();
    expect(screen.getByText(/14 of 212 are left/)).toBeInTheDocument();
    expect(screen.getByText('+1')).toBeInTheDocument();
  });

  it('says when the person is in no video yet', async () => {
    sdkMock.getPersonVideoAppearances.mockResolvedValue({
      items: [],
      hasNextPage: false,
      total: 0,
      remaining: 0,
      libraryVideoCount: 3,
    });
    render(PersonInVideos, { person: { id: PERSON_ID, name: 'Jamie' } });
    expect(await screen.findByText('Jamie hasn’t been found in a video yet')).toBeInTheDocument();
  });

  it('offers Try again when the videos could not load', async () => {
    sdkMock.getPersonVideoAppearances.mockRejectedValue(new Error('offline'));
    render(PersonInVideos, { person: { id: PERSON_ID, name: 'Jamie' } });
    expect(await screen.findByText('Couldn’t load Jamie’s videos')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});

describe('SearchVideoHits', () => {
  it('shows a person in your videos and opens the video where they first appear', async () => {
    sdkMock.searchPerson.mockResolvedValue([{ id: PERSON_ID, name: 'Jamie' } as never]);
    sdkMock.getPersonVideoAppearances.mockResolvedValue({
      items: [
        {
          assetId: ASSET_ID,
          durationMs: 288_000,
          fileCreatedAt: '2026-08-16T10:00:00.000Z',
          city: null,
          originalFileName: 'Lake morning.mp4',
          appearances: [{ startMs: 12_000, endMs: 20_000 }],
        },
      ],
      hasNextPage: false,
      total: 1,
      remaining: 0,
      libraryVideoCount: 1,
    });
    render(SearchVideoHits, { query: 'jamie' });
    expect(await screen.findByText('Jamie in your videos')).toBeInTheDocument();
    expect(screen.getByText('Opens at 0:12')).toBeInTheDocument();
    expect(sdkMock.searchVideoScenes).not.toHaveBeenCalled();
  });

  it('shows matching scenes for other words, and nothing when none match', async () => {
    sdkMock.searchPerson.mockResolvedValue([]);
    sdkMock.searchVideoScenes.mockResolvedValue({
      items: [
        {
          assetId: ASSET_ID,
          chapterId: 'c2',
          startMs: 160_000,
          title: 'Cutting the cake',
          caption: 'Candles out',
          originalFileName: 'Birthday.mov',
          fileCreatedAt: '2026-08-16T10:00:00.000Z',
          city: 'Calgary',
        },
      ],
      remaining: 14,
    });
    const view = render(SearchVideoHits, { query: 'cake' });
    expect(await screen.findByText('Scenes in your videos')).toBeInTheDocument();
    expect(screen.getByText('Opens at 2:40')).toBeInTheDocument();
    expect(screen.getByText(/^Birthday · .*Calgary$/)).toBeInTheDocument();
    expect(screen.getByText(/still reading 14 of your videos/)).toBeInTheDocument();

    sdkMock.searchVideoScenes.mockResolvedValue({ items: [], remaining: 0 });
    await view.rerender({ query: 'nothing' });
    await waitFor(() => expect(screen.queryByTestId('search-video-hits')).not.toBeInTheDocument());
  });

  // FL-2283: the row follows the search's filters, as the grid does
  it('keeps to the search filter, and shows nothing when the filter only takes photos', async () => {
    const OTHER = '00000000-0000-4000-8000-0000000000a2';
    const scene = (assetId: string, chapterId: string, title: string, city: string) => ({
      assetId,
      chapterId,
      startMs: 10_000,
      title,
      caption: null,
      originalFileName: `${title}.mp4`,
      fileCreatedAt: '2026-09-30T10:00:00.000Z',
      city,
    });
    sdkMock.searchPerson.mockResolvedValue([]);
    sdkMock.searchVideoScenes.mockResolvedValue({
      items: [scene(ASSET_ID, 'c1', 'Rockies drive', 'Banff'), scene(OTHER, 'c2', 'Lake walk', 'Jasper')],
      remaining: 0,
    });
    sdkMock.searchAssets.mockResolvedValue({ assets: { items: [{ id: OTHER }] } } as never);
    const city = { city: { eq: 'Jasper' } };
    const view = render(SearchVideoHits, { query: 'campfire', filter: city });
    expect(await screen.findByText(/^Lake walk · .*Jasper$/)).toBeInTheDocument();
    expect(screen.queryByText(/Banff/)).not.toBeInTheDocument();
    expect(sdkMock.searchAssets).toHaveBeenCalledWith(
      {
        metadataSearchDto: {
          filter: {
            ...city,
            type: { eq: 'VIDEO' },
            or: [{ id: { eq: ASSET_ID } }, { id: { eq: OTHER } }],
          },
          size: 2,
        },
      },
      expect.anything(),
    );

    sdkMock.searchVideoScenes.mockClear();
    await view.rerender({ query: 'campfire', filter: { type: { eq: 'IMAGE' as never } } });
    await waitFor(() => expect(screen.queryByTestId('search-video-hits')).not.toBeInTheDocument());
    expect(sdkMock.searchVideoScenes).not.toHaveBeenCalled();
  });

  describe('past the first tiles', () => {
    const PAST = '00000000-0000-4000-8000-0000000000b1';
    const year = { takenAt: { gte: '2019-01-01T00:00:00.000Z' } } as never;
    const video = (assetId: string, originalFileName: string) => ({
      assetId,
      durationMs: 60_000,
      fileCreatedAt: '2019-08-16T10:00:00.000Z',
      city: null,
      originalFileName,
      appearances: [{ startMs: 12_000, endMs: 20_000 }],
    });
    const page = (items: ReturnType<typeof video>[], hasNextPage: boolean) => ({
      items,
      hasNextPage,
      total: 101,
      remaining: 3,
      libraryVideoCount: 200,
    });

    beforeEach(() => {
      sdkMock.getPersonVideoAppearances.mockReset();
      sdkMock.searchVideoScenes.mockReset();
      sdkMock.searchPerson.mockResolvedValue([{ id: PERSON_ID, name: 'Jamie' } as never]);
      // the filter keeps only PAST
      sdkMock.searchAssets.mockImplementation(
        ({ metadataSearchDto }) =>
          Promise.resolve({
            assets: {
              items: metadataSearchDto.filter?.or?.some(({ id }) => id?.eq === PAST) ? [{ id: PAST }] : [],
            },
          }) as never,
      );
    });

    it('reads on through a person’s videos until the filter keeps some', async () => {
      sdkMock.getPersonVideoAppearances.mockImplementation(({ page: number }) =>
        Promise.resolve(
          number === 1 ? page([video(ASSET_ID, 'New.mp4')], true) : page([video(PAST, 'Old lake.mp4')], number === 2),
        ),
      );
      render(SearchVideoHits, { query: 'jamie', filter: year });
      expect(await screen.findByText(/^Old lake/)).toBeInTheDocument();
      expect(screen.getByText(/still reading 3 of your videos/)).toBeInTheDocument();
      expect(sdkMock.getPersonVideoAppearances.mock.calls.map(([args]) => args)).toEqual([
        { id: PERSON_ID, page: 1, size: 24 },
        { id: PERSON_ID, page: 1, size: 100 },
        { id: PERSON_ID, page: 2, size: 100 },
        // the same video again, moved along by a new one: shown once
        { id: PERSON_ID, page: 3, size: 100 },
      ]);
    });

    it('asks for one small page when the filter drops nothing', async () => {
      sdkMock.getPersonVideoAppearances.mockResolvedValue(page([video(PAST, 'Old lake.mp4')], true));
      render(SearchVideoHits, { query: 'jamie', filter: year });
      expect(await screen.findByText(/^Old lake/)).toBeInTheDocument();
      expect(sdkMock.getPersonVideoAppearances.mock.calls).toEqual([[{ id: PERSON_ID, page: 1, size: 24 }]]);
    });

    it('asks for as many scenes as the server gives when the filter drops some', async () => {
      sdkMock.searchPerson.mockResolvedValue([]);
      sdkMock.searchVideoScenes.mockImplementation(({ limit }) =>
        Promise.resolve({
          items: Array.from({ length: limit ?? 24 }, (_, index) => ({
            assetId: index < 24 ? ASSET_ID : PAST,
            chapterId: `c${index}`,
            startMs: 10_000,
            title: `Scene ${index}`,
            caption: null,
            originalFileName: 'Lake.mp4',
            fileCreatedAt: '2019-08-16T10:00:00.000Z',
            city: null,
          })),
          remaining: 0,
        }),
      );
      render(SearchVideoHits, { query: 'campfire', filter: year });
      expect(await screen.findByText('Scene 24')).toBeInTheDocument();
      expect(screen.getAllByRole('listitem')).toHaveLength(24);
      expect(sdkMock.searchVideoScenes).toHaveBeenLastCalledWith({ query: 'campfire', limit: 100 });
    });
  });

  it('says when it could not look inside videos', async () => {
    sdkMock.searchPerson.mockRejectedValue(new Error('offline'));
    render(SearchVideoHits, { query: 'cake' });
    expect(await screen.findByText(/Couldn’t look inside your videos just now/)).toBeInTheDocument();
  });
});
