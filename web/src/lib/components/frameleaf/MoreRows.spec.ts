import { fireEvent, render, screen, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import FramesPicker from '$lib/components/frameleaf/frames/FramesPicker.svelte';
import { railSession } from '$lib/frameleaf/rail-session.svelte';

/** A list drawn a page at a time (`MoreRows`), as every long album picker draws. */
describe('a long picker', () => {
  let near: (() => void) | undefined;

  beforeEach(() => {
    near = undefined;
    railSession.reset();
    sdkMock.getAlbumStats.mockResolvedValue({ albums: [] });
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private seen: (entries: unknown[]) => void) {}
        observe(target: Element) {
          near = () => this.seen([{ target, isIntersecting: true }]);
        }
        unobserve() {}
        disconnect() {}
      },
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it('draws a page of rows, then more as its end is scrolled near, and reads covers for drawn rows only', async () => {
    const options = Array.from({ length: 250 }, (_, index) => ({ id: `a${index}`, name: `Album ${index}`, count: 1 }));
    render(FramesPicker, { label: 'Add', searchLabel: 'Find', options, chosen: [], onChange: vi.fn() });
    await fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    const rows = () => within(screen.getByRole('listbox')).getAllByRole('option');
    expect(rows()).toHaveLength(100);
    await vi.waitFor(() => expect(sdkMock.getAlbumStats).toHaveBeenCalledOnce());
    expect(sdkMock.getAlbumStats.mock.calls[0][0].albumStatsDto.albumIds).toHaveLength(100);

    for (const drawn of [200, 250]) {
      near!();
      await tick();
      expect(rows()).toHaveLength(drawn);
    }
    // a search looks through every album, drawn or not
    await fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'Album 249' } });
    expect(rows()).toHaveLength(1);
  });
});
