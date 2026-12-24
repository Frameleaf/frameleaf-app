import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
import HolidayPhotos from './HolidayPhotos.svelte';

// The drawings are made as the module loads, and jsdom cannot draw.
vi.hoisted(() => vi.stubGlobal('Path2D', class {}));

const photo = (id: string, place: string) => ({ id, place, x: 0.5, y: 0.4 });

/** FL-2426: the photos of the holiday message, to swap any for another. */
describe('HolidayPhotos', () => {
  const props = {
    message: {
      show: true,
      preparing: false,
      version: 7,
      playAgain: false,
      photos: ['a', 'b', 'c'].map((id, index) => photo(id, String(index))),
      lines: { snowman: photo('snow', 'snowman') },
    },
    srcOf: ({ id }: { id: string }) => `/${id}`,
    onChange: vi.fn(),
    onPlay: vi.fn(),
    onClosed: vi.fn(),
  };
  const pictureOf = (name: string) => screen.getByRole('button', { name }).querySelector('img')!.getAttribute('src');
  const swap = async (name: string) => {
    await fireEvent.click(screen.getByRole('button', { name }));
    await fireEvent.click(await screen.findByRole('button', { name: /beach/ }));
  };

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
  });

  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(featureFlagsManager, 'value', 'get').mockReturnValue({ smartSearch: false } as never);
    const beach = { id: 'mine', originalFileName: 'beach.jpg', type: 'IMAGE', width: 4000, height: 3000 };
    sdkMock.searchAssets.mockResolvedValue({ assets: { items: [beach], nextCursor: null } } as never);
    sdkMock.searchFacets.mockResolvedValue({ facets: [], total: 1 } as never);
  });

  it('shows what each line has, or the photo that stands in for it', () => {
    render(HolidayPhotos, props);
    expect(pictureOf('Snowmen')).toBe('/snow');
    // The story's own choice: 9 + 5 for Dad, round 14 prints of 3 photos.
    expect(pictureOf('Dad')).toBe('/a');
    expect(pictureOf('The best gift')).toBe('/a');
    expect(pictureOf('Photo 3')).toBe('/c');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Play with new photos' }).disabled).toBe(true);
  });

  it('swaps a photo, tells the story, and plays it with the new one', async () => {
    sdkMock.changeHolidayPhoto.mockResolvedValue(photo('mine', 'dad'));
    render(HolidayPhotos, props);
    await swap('Dad');
    expect(sdkMock.searchAssets).toHaveBeenCalledWith({
      metadataSearchDto: expect.objectContaining({
        filter: { type: { eq: 'IMAGE' }, visibility: { eq: 'timeline' }, trashedAt: { eq: null } },
      }),
    });
    expect(sdkMock.changeHolidayPhoto).toHaveBeenCalledWith({
      holidayPhotoChangeDto: { place: 'dad', assetId: 'mine' },
    });
    await waitFor(() => expect(pictureOf('Dad')).toBe('/mine'));
    expect(props.onChange.mock.lastCall![0].lines).toEqual({
      snowman: photo('snow', 'snowman'),
      dad: photo('mine', 'dad'),
    });

    await fireEvent.click(screen.getByRole('button', { name: 'Play with new photos' }));
    await waitFor(() => expect(props.onPlay).toHaveBeenCalledTimes(1));
    expect(props.onClosed).toHaveBeenCalledTimes(1);
  });

  it('swaps one of the numbered photos in its place', async () => {
    sdkMock.changeHolidayPhoto.mockResolvedValue(photo('mine', '1'));
    render(HolidayPhotos, props);
    await swap('Photo 2');
    await waitFor(() => expect(pictureOf('Photo 2')).toBe('/mine'));
    expect(props.onChange.mock.lastCall![0].photos.map(({ id }: { id: string }) => id)).toEqual(['a', 'mine', 'c']);
  });

  it('keeps the old photo and says so when the new one is refused', async () => {
    sdkMock.changeHolidayPhoto.mockRejectedValue(new Error('refused'));
    render(HolidayPhotos, props);
    await swap('Dad');
    expect(await screen.findByText("That photo can't be used. Choose another one.")).toBeTruthy();
    expect(pictureOf('Dad')).toBe('/a');
    expect(props.onChange).not.toHaveBeenCalled();
  });

  it('closes without playing', async () => {
    render(HolidayPhotos, props);
    await fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(props.onClosed).toHaveBeenCalled());
    expect(props.onPlay).not.toHaveBeenCalled();
  });
});
