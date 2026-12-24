import type { HolidayMessageResponseDto } from '@frameleaf/sdk';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import HolidayMessage, { visit } from './HolidayMessage.svelte';

// Reduced motion shows the finished card without the scenes, which need a real canvas.
vi.mock('$lib/frameleaf/motion', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/motion')>()),
  prefersReducedMotion: () => true,
}));

const message = (values: Partial<HolidayMessageResponseDto> = {}): HolidayMessageResponseDto => ({
  show: true,
  preparing: false,
  version: 7,
  playAgain: false,
  photos: [],
  lines: {},
  ...values,
});

/** FL-2415: once a holiday over the library, and again only for someone who asks. */
describe('HolidayMessage', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.open = true;
    };
    HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
      this.open = false;
    };
    HTMLCanvasElement.prototype.getContext = vi.fn() as never;
    vi.stubGlobal('Path2D', class {});
  });

  beforeEach(() => {
    vi.resetAllMocks();
    visit.playedFor = undefined;
    vi.spyOn(navigator, 'webdriver', 'get').mockReturnValue(false);
    // Accepts whatever is drawn on it.
    const context: unknown = new Proxy(() => context, { get: (_, name) => (name === 'width' ? 100 : context) });
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(context as never);
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 25, 9) });
    sdkMock.updateHolidayMessage.mockResolvedValue(undefined as never);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    history.replaceState(null, '', '/');
  });

  it('does not even ask outside December 20 to 26', async () => {
    for (const day of [new Date(2026, 11, 19), new Date(2026, 11, 27), new Date(2027, 6, 25)]) {
      vi.setSystemTime(day);
      render(HolidayMessage);
    }
    expect(sdkMock.getHolidayMessage).not.toHaveBeenCalled();
  });

  it('stays out of the way of browser tests', async () => {
    vi.spyOn(navigator, 'webdriver', 'get').mockReturnValue(true);
    render(HolidayMessage);
    expect(sdkMock.getHolidayMessage).not.toHaveBeenCalled();
  });

  it('stays away once seen', async () => {
    sdkMock.getHolidayMessage.mockResolvedValue(message({ show: false }));
    render(HolidayMessage);
    await waitFor(() => expect(sdkMock.getHolidayMessage).toHaveBeenCalledWith({ year: 2026 }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('is not shown while its photos are being prepared, and asks again when the library is next opened', async () => {
    sdkMock.getHolidayMessage.mockResolvedValue(message({ show: false, preparing: true }));
    const { unmount } = render(HolidayMessage);
    await waitFor(() => expect(sdkMock.getHolidayMessage).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog')).toBeNull();
    unmount();
    sdkMock.getHolidayMessage.mockResolvedValue(message());
    render(HolidayMessage);
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('waits on its envelope, and asks again another day when left unopened', async () => {
    sdkMock.getHolidayMessage.mockResolvedValue(message());
    render(HolidayMessage);
    expect(await screen.findByRole('dialog', { name: 'A message from Santa' })).toBeTruthy();
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();

    await fireEvent.click(screen.getByText('Not now'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sdkMock.updateHolidayMessage).not.toHaveBeenCalled();
  });

  it('plays when opened, and remembers that it was seen when it is closed', async () => {
    sdkMock.getHolidayMessage.mockResolvedValue(message());
    render(HolidayMessage);
    await fireEvent.click(await screen.findByText('Open'));
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
    expect(sdkMock.updateHolidayMessage).not.toHaveBeenCalled();

    await fireEvent.click(screen.getByText('Back to my library'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sdkMock.updateHolidayMessage).toHaveBeenCalledWith({
      holidayMessageUpdateDto: { year: 2026, playAgain: false },
    });
  });

  it('keeps the choice to play it again', async () => {
    sdkMock.getHolidayMessage.mockResolvedValue(message());
    render(HolidayMessage);
    await fireEvent.click(await screen.findByText('Open'));
    await fireEvent.click(screen.getByLabelText('Play this again when I open my library'));
    expect(sdkMock.updateHolidayMessage).toHaveBeenCalledWith({
      holidayMessageUpdateDto: { year: 2026, playAgain: true },
    });
  });

  it('plays from its link on any day, and then leaves next year alone', async () => {
    vi.setSystemTime(new Date(2027, 6, 25));
    history.replaceState(null, '', '/photos?holiday');
    sdkMock.getHolidayMessage.mockResolvedValue(message());
    const { unmount } = render(HolidayMessage);
    await fireEvent.click(await screen.findByText('Open'));
    expect(sdkMock.getHolidayMessage).toHaveBeenCalledWith({ year: 2027, replay: true });
    expect(screen.getByText('Play this again when I open my library').closest('label')!.hidden).toBe(true);
    await fireEvent.click(screen.getByText('Back to my library'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sdkMock.updateHolidayMessage).not.toHaveBeenCalled();

    // Coming back from a photo is the same visit.
    unmount();
    render(HolidayMessage);
    expect(sdkMock.getHolidayMessage).toHaveBeenCalledTimes(1);
  });

  it('waits for the photos when opened from its link', async () => {
    history.replaceState(null, '', '/photos?holiday');
    sdkMock.getHolidayMessage.mockResolvedValueOnce(message({ show: false, preparing: true }));
    sdkMock.getHolidayMessage.mockResolvedValue(message());
    render(HolidayMessage);
    expect(await screen.findByRole('dialog', undefined, { timeout: 4500 })).toBeTruthy();
    expect(sdkMock.getHolidayMessage).toHaveBeenCalledTimes(2);
  });

  it('leaves without a trace when the library is left before it is closed', async () => {
    sdkMock.getHolidayMessage.mockResolvedValue(message());
    const { unmount } = render(HolidayMessage);
    await screen.findByRole('dialog');
    unmount();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(sdkMock.updateHolidayMessage).not.toHaveBeenCalled();
  });
});
