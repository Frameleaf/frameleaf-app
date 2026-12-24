import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import HolidayMessage, { visit } from './HolidayMessage.svelte';

// Reduced motion shows the finished card without canvas, which jsdom does not have.
vi.mock('$lib/frameleaf/motion', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/motion')>()),
  prefersReducedMotion: () => true,
}));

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
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation((() => ({
      createRadialGradient: () => ({ addColorStop: () => {} }),
      fillRect: () => {},
    })) as never);
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 25, 9) });
    sdkMock.updateHolidayMessage.mockResolvedValue(undefined as never);
  });

  afterEach(() => vi.useRealTimers());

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
    sdkMock.getHolidayMessage.mockResolvedValue({ show: false, playAgain: false, photos: [] });
    render(HolidayMessage);
    await waitFor(() => expect(sdkMock.getHolidayMessage).toHaveBeenCalledWith({ year: 2026 }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows the card, and remembers that it was seen when it is closed', async () => {
    sdkMock.getHolidayMessage.mockResolvedValue({ show: true, playAgain: false, photos: [] });
    render(HolidayMessage);
    expect(await screen.findByRole('dialog', { name: 'Merry Christmas from Frameleaf' })).toBeTruthy();
    expect(sdkMock.updateHolidayMessage).not.toHaveBeenCalled();

    await fireEvent.click(screen.getByText('Back to my library'));
    expect(sdkMock.updateHolidayMessage).toHaveBeenCalledWith({
      holidayMessageUpdateDto: { year: 2026, playAgain: false },
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('keeps the choice to play it again', async () => {
    sdkMock.getHolidayMessage.mockResolvedValue({ show: true, playAgain: false, photos: [] });
    render(HolidayMessage);
    await fireEvent.click(await screen.findByLabelText('Play this again when I open my library'));
    expect(sdkMock.updateHolidayMessage).toHaveBeenCalledWith({
      holidayMessageUpdateDto: { year: 2026, playAgain: true },
    });
  });

  it('leaves without a trace when the library is left before it is closed', async () => {
    sdkMock.getHolidayMessage.mockResolvedValue({ show: true, playAgain: false, photos: [] });
    const { unmount } = render(HolidayMessage);
    await screen.findByRole('dialog');
    unmount();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(sdkMock.updateHolidayMessage).not.toHaveBeenCalled();
  });
});
