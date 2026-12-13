import type { FrameFeedResponseDto, FrameItemDto } from '@frameleaf/sdk';
import { fireEvent, render, screen } from '@testing-library/svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import FrameMode from '$lib/components/frameleaf/frames/FrameMode.svelte';
import { FrameImageCache, frameFavorites } from '$lib/frameleaf/frame-mode';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { userAdminFactory } from '@test-data/factories/user-factory';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/utils', async (original) => ({
  ...(await original<typeof import('$lib/utils')>()),
  getAssetMediaUrl: ({ id }: { id: string }) => `/photo/${id}`,
}));

/** FL-2047: the whole of frame mode, with the feed, the pictures and the browser's cache stood in for. */
describe('FrameMode', () => {
  const user = 'anna';
  const item = (id: string, isFavorite?: boolean): FrameItemDto => ({
    assetId: id,
    width: 4,
    height: 3,
    takenAt: '2023-07-01T10:00:00',
    caption: null,
    isPortrait: false,
    isFavorite,
  });

  const stores = new Map<string, Map<string, Response>>();
  /** What the server answers for a photo; 200 unless said. */
  const answers = new Map<string, number>();
  let serverAnswer = 200;

  beforeEach(() => {
    // midday, so the frame is awake
    vi.useFakeTimers({ now: new Date('2026-12-10T12:00:00Z') });
    stores.clear();
    answers.clear();
    serverAnswer = 200;
    localStorage.clear();
    authManager.setUser(userAdminFactory.build({ id: user }));
    vi.stubGlobal('caches', {
      open: (name: string) => {
        const store = stores.get(name) ?? new Map<string, Response>();
        stores.set(name, store);
        return Promise.resolve({
          put: (url: string, response: Response) => Promise.resolve(void store.set(url, response)),
          match: (url: string) => Promise.resolve(store.get(url)?.clone()),
          delete: (url: string) => Promise.resolve(store.delete(url)),
        });
      },
      keys: () => Promise.resolve([...stores.keys()]),
      delete: (name: string) => Promise.resolve(stores.delete(name)),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        const id = url.split('/').at(-1)!;
        const status = answers.get(id) ?? serverAnswer;
        // the picture's type names the photo, and so does its object URL
        return Promise.resolve(
          status === 200
            ? new Response('x', { status, headers: { 'content-type': `image/${id}` } })
            : new Response(null, { status }),
        );
      }),
    );
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => `blob:${(blob as Blob).type}`);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  const settle = () => vi.advanceTimersByTimeAsync(10);
  const press = async (key: string) => {
    await fireEvent.keyDown(globalThis as unknown as Window, { key });
    await settle();
  };
  const shown = (container: HTMLElement) =>
    [...container.querySelectorAll<HTMLImageElement>('img.fr-photo')].at(-1)?.src.replace('blob:image/', '');
  const feed = (...items: FrameItemDto[]) => sdkMock.getFrameFeed.mockResolvedValue({ items, nextCursor: null });
  /** A photo this frame saved on an earlier visit. */
  const save = async (id: string) => {
    const cache = new FrameImageCache(user);
    await cache.load(item(id), `/photo/${id}`);
    cache.release();
    vi.mocked(URL.createObjectURL).mockClear();
  };
  const drawn = () => vi.mocked(URL.createObjectURL).mock.results.map(({ value }) => value as string);

  it('goes from saved photos to the feed when the server answers, past a refused first photo', async () => {
    await save('saved');
    sdkMock.getFrameFeed.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const { container } = render(FrameMode);
    await settle();
    expect(shown(container)).toBe('saved');
    expect(screen.getByText('frameleaf_frame_offline_title')).toBeInTheDocument();

    answers.set('a', 403);
    feed(item('a'), item('b'));
    await vi.advanceTimersByTimeAsync(2100);
    expect(shown(container)).toBe('b');
    expect(screen.queryByText('frameleaf_frame_offline_title')).not.toBeInTheDocument();
    expect(drawn()).not.toContain('blob:image/a');
  });

  it('never brings a refused photo back from its saved copy when stepping back while the server fails', async () => {
    await save('b');
    answers.set('b', 403);
    feed(item('a'), item('b'), item('c'));
    const { container } = render(FrameMode);
    await settle();
    expect(shown(container)).toBe('a');
    await press('ArrowRight');
    expect(shown(container)).toBe('c');

    answers.clear();
    serverAnswer = 503;
    await press('ArrowLeft');
    expect(shown(container)).toBe('a');
    expect(drawn()).not.toContain('blob:image/b');
  });

  it('skips refused photos in a row', async () => {
    for (const id of ['b', 'c', 'd']) {
      answers.set(id, 403);
    }
    feed(...['a', 'b', 'c', 'd', 'e'].map((id) => item(id)));
    const { container } = render(FrameMode);
    await settle();
    expect(shown(container)).toBe('a');
    await press('ArrowRight');
    expect(shown(container)).toBe('e');
  });

  it('carries on after a reload with the photo it showed, for what was left of its turn', async () => {
    // a fresh answer each time, as from the server
    const answer = (...ids: string[]) =>
      sdkMock.getFrameFeed.mockImplementation(() =>
        Promise.resolve({ items: ids.map((id) => item(id)), nextCursor: 'next' }),
      );
    answer('a', 'b', 'c', 'd');
    const first = render(FrameMode);
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(shown(first.container)).toBe('b');
    first.unmount();

    // ranked anew meanwhile; 'a' was shown and 'b' is on screen
    answer('d', 'a', 'b', 'c');
    await vi.advanceTimersByTimeAsync(30_000);
    const { container, unmount } = render(FrameMode);
    await settle();
    expect(shown(container)).toBe('b');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(shown(container)).toBe('d');
    unmount();

    // a turn that ran out while the page was away ends at once
    await vi.advanceTimersByTimeAsync(120_000);
    const last = render(FrameMode);
    await settle();
    expect(shown(last.container)).toBe('c');
  });

  it('starts the heart from the feed, whatever this frame remembers', async () => {
    frameFavorites.write(user, ['b']);
    feed(item('a', true), item('b', false));
    const { container } = render(FrameMode);
    await settle();
    // kept for saved photos while offline
    expect(frameFavorites.read(user)).toEqual(['a']);
    await fireEvent.click(container.querySelector('.fr-frame')!);
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_frame_unfavorite' }));
    await settle();
    expect(sdkMock.updateAsset).toHaveBeenCalledExactlyOnceWith({ id: 'a', updateAssetDto: { isFavorite: false } });
    expect(screen.getByRole('button', { name: 'frameleaf_frame_favorite' })).toBeInTheDocument();

    await press('ArrowRight');
    expect(shown(container)).toBe('b');
    expect(screen.getByRole('button', { name: 'frameleaf_frame_favorite' })).toBeInTheDocument();
  });

  it('keeps a heart given here while an older answer of the feed was on its way', async () => {
    let answer!: (page: FrameFeedResponseDto) => void;
    sdkMock.getFrameFeed
      .mockResolvedValueOnce({ items: ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => item(id, false)), nextCursor: 'next' })
      .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const { container } = render(FrameMode);
    await settle();
    expect(sdkMock.getFrameFeed).toHaveBeenCalledTimes(2);
    await fireEvent.click(container.querySelector('.fr-frame')!);
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_frame_favorite' }));
    await settle();
    answer({ items: [item('a', false)], nextCursor: null });
    await settle();
    expect(screen.getByRole('button', { name: 'frameleaf_frame_unfavorite' })).toBeInTheDocument();
    expect(frameFavorites.read(user)).toEqual(['a']);
  });

  describe('as a paired frame (FL-858)', () => {
    const refused = (status: number) => Object.assign(new Error('refused'), { status });

    it('reads its own feed and photos with its token, with nothing that needs an account', async () => {
      sdkMock.getPairedFrameFeed.mockResolvedValue({ items: [item('a')], nextCursor: null });
      const { container } = render(FrameMode, { paired: { token: 'secret', onGone: vi.fn() } });
      await settle();
      expect(container.querySelectorAll('img.fr-photo')).toHaveLength(1);
      expect(sdkMock.getFrameFeed).not.toHaveBeenCalled();
      expect(sdkMock.getPairedFrameFeed).toHaveBeenCalledWith(
        expect.objectContaining({ xFrameleafFrameToken: 'secret' }),
        expect.anything(),
      );
      expect(fetch).toHaveBeenCalledWith(
        expect.stringMatching(/\/frames\/v1\/assets\/a\/image\?size=preview$/),
        expect.objectContaining({ headers: { 'x-frameleaf-frame-token': 'secret' } }),
      );
      await press('x');
      expect(screen.getByRole('button', { name: 'frameleaf_frame_next' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'frameleaf_frame_favorite' })).not.toBeInTheDocument();
    });

    it('forgets its saved photos and says it was removed on 410, and only not paired on 401', async () => {
      for (const [status, removed] of [
        [410, true],
        [401, false],
      ] as const) {
        sdkMock.getPairedFrameFeed.mockRejectedValue(refused(status));
        const onGone = vi.fn();
        localStorage.setItem('frameleaf-frame-saved:paired', '[]');
        const { unmount } = render(FrameMode, { paired: { token: 'secret', onGone } });
        await settle();
        expect(onGone).toHaveBeenCalledExactlyOnceWith(removed);
        expect(localStorage.getItem('frameleaf-frame-saved:paired')).toBeNull();
        unmount();
      }
    });

    it('asks every five minutes how to look, and stops then when it was removed', async () => {
      sdkMock.getPairedFrameFeed.mockResolvedValue({ items: [item('a')], nextCursor: null });
      const onGone = vi.fn();
      render(FrameMode, { paired: { token: 'secret', onGone } });
      await settle();
      sdkMock.getPairedFrameLook.mockRejectedValue(refused(410));
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      expect(onGone).toHaveBeenCalledWith(true);
    });

    it('says it can’t show photos, and keeps its token, when the access of whoever paired it ended', async () => {
      sdkMock.getPairedFrameFeed.mockRejectedValue(
        Object.assign(refused(403), { data: { code: 'frame_access_ended' } }),
      );
      const onGone = vi.fn();
      render(FrameMode, { paired: { token: 'secret', onGone } });
      await settle();
      expect(screen.getByText('frameleaf_frame_error_title')).toBeInTheDocument();
      expect(onGone).not.toHaveBeenCalled();
    });

    it('shows the photos refused with the feed once the server lets it in again', async () => {
      sdkMock.getPairedFrameLook.mockRejectedValue(refused(403));
      sdkMock.getPairedFrameFeed.mockRejectedValue(refused(403));
      answers.set('image?size=preview', 403);
      sdkMock.getPairedFrameFeed.mockResolvedValueOnce({ items: [item('a')], nextCursor: null });
      const { container } = render(FrameMode, { paired: { token: 'secret', onGone: vi.fn() } });
      await settle();
      expect(container.querySelector('img.fr-photo')).toBeNull();
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      expect(screen.getByText('frameleaf_frame_away_title')).toBeInTheDocument();

      answers.clear();
      sdkMock.getPairedFrameFeed.mockResolvedValue({ items: [item('a')], nextCursor: null });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(container.querySelectorAll('img.fr-photo')).toHaveLength(1);
    });

    it('says it is away from home when the server lets it in only there', async () => {
      sdkMock.getPairedFrameFeed.mockRejectedValue(refused(403));
      render(FrameMode, { paired: { token: 'secret', onGone: vi.fn() } });
      await settle();
      expect(screen.getByText('frameleaf_frame_away_title')).toBeInTheDocument();
    });
  });
});
