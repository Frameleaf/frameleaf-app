import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
import PrintsPhotoPicker from './PrintsPhotoPicker.svelte';

const answer = (names: string[], nextCursor: string | null = null) =>
  ({
    assets: {
      items: names.map((name) => ({
        id: name,
        originalFileName: `${name}.jpg`,
        type: 'IMAGE',
        width: 4000,
        height: 3000,
      })),
      nextCursor,
    },
  }) as never;

/** FL-2428: one box for names, file names and looks. */
describe('PrintsPhotoPicker', () => {
  let atEnd: (() => void) | undefined;
  const props = { title: 'Dad', month: 11, onPick: vi.fn(), onClose: vi.fn() };
  const shown = () => [...document.querySelectorAll('.pb-picker-grid button > span')].map((span) => span.textContent);
  const type = (value: string) => fireEvent.input(screen.getByRole('searchbox'), { target: { value } });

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
    atEnd = undefined;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
          atEnd = () => callback([{ isIntersecting: true }]);
        }
        observe() {}
        disconnect() {
          atEnd = undefined;
        }
      },
    );
    vi.spyOn(featureFlagsManager, 'value', 'get').mockReturnValue({ smartSearch: true } as never);
    sdkMock.searchFacets.mockResolvedValue({
      total: 1,
      facets: [{ fieldName: 'people', counts: [{ value: 'jamie', label: 'Jamie', count: 9 }] }],
    } as never);
    sdkMock.searchAssets.mockResolvedValue(answer(['newest']));
  });

  afterEach(() => vi.unstubAllGlobals());

  it('shows what is named first, then what looks like the words, each once', async () => {
    render(PrintsPhotoPicker, props);
    await waitFor(() => expect(shown()).toEqual(['newest']));
    sdkMock.searchAssets.mockResolvedValue(answer(['snow-1']));
    sdkMock.searchSmart.mockResolvedValue(answer(['snow-1', 'hill']));
    await type('snow');
    await waitFor(() => expect(shown()).toEqual(['snow-1', 'hill']));
  });

  it('keeps what it found by name when the search by looks fails', async () => {
    render(PrintsPhotoPicker, props);
    sdkMock.searchAssets.mockResolvedValue(answer(['snow-1']));
    sdkMock.searchSmart.mockRejectedValue(new Error('off'));
    await type('snow');
    await waitFor(() => expect(sdkMock.searchSmart).toHaveBeenCalled());
    await waitFor(() => expect(shown()).toEqual(['snow-1']));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('reads the next page at the end of the list, and keeps the photos when that fails', async () => {
    sdkMock.searchAssets.mockResolvedValueOnce(answer(['one'], 'page-2'));
    sdkMock.searchAssets.mockResolvedValueOnce(answer(['two'], 'page-3'));
    sdkMock.searchAssets.mockRejectedValueOnce(new Error('gone'));
    render(PrintsPhotoPicker, props);
    await waitFor(() => expect(atEnd).toBeDefined());
    atEnd!();
    await waitFor(() => expect(shown()).toEqual(['one', 'two']));
    expect(sdkMock.searchAssets.mock.lastCall![0].metadataSearchDto.cursor).toBe('page-2');
    await waitFor(() => expect(atEnd).toBeDefined());
    atEnd!();
    await screen.findByRole('alert');
    expect(shown()).toEqual(['one', 'two']);
  });

  it('narrows with the buttons', async () => {
    render(PrintsPhotoPicker, props);
    for (const name of ['Favorites', 'Jamie', 'December']) {
      const button = await screen.findByRole('button', { name });
      await fireEvent.click(button);
      expect(button.getAttribute('aria-pressed')).toBe('true');
    }
    await waitFor(() =>
      expect(sdkMock.searchAssets.mock.lastCall![0].metadataSearchDto.filter).toEqual({
        visibility: { in: ['timeline', 'archive'] },
        trashedAt: { eq: null },
        isFavorite: { eq: true },
        personIds: { all: ['jamie'] },
        or: expect.arrayContaining([{ localDateTime: expect.anything() }]),
      }),
    );
  });

  it('disables and explains a partner’s Locked photo while allowing own Locked photos (FL-2517)', async () => {
    const onPick = vi.fn();
    sdkMock.searchAssets.mockResolvedValue({
      assets: {
        items: [
          {
            id: 'partner-locked',
            originalFileName: 'partner-secret.jpg',
            type: 'IMAGE',
            width: 4000,
            height: 3000,
            visibility: 'locked',
            partnerLocked: true,
          },
          {
            id: 'own-locked',
            originalFileName: 'my-secret.jpg',
            type: 'IMAGE',
            width: 4000,
            height: 3000,
            visibility: 'locked',
          },
        ],
        nextCursor: null,
      },
    } as never);

    render(PrintsPhotoPicker, { ...props, onPick });
    await waitFor(() => expect(shown()).toEqual(['partner-secret', 'my-secret']));

    const partnerButton = screen.getByRole('button', { name: /partner-secret/ });
    expect(partnerButton).toBeDisabled();
    expect(partnerButton).toHaveTextContent('This is a partner’s Locked photo.');
    await fireEvent.click(partnerButton);
    expect(onPick).not.toHaveBeenCalled();

    const ownButton = screen.getByRole('button', { name: /my-secret/ });
    expect(ownButton).not.toBeDisabled();
    await fireEvent.click(ownButton);
    expect(onPick).toHaveBeenCalledWith([expect.objectContaining({ id: 'own-locked' })]);
  });

  it('disables a partner’s Locked photo in a book album pool (FL-2517)', async () => {
    const onPick = vi.fn();
    const pool = [
      {
        id: 'partner-locked',
        name: 'partner-secret',
        thumb: '/t1',
        image: '/i1',
        width: 4000,
        height: 3000,
        isVideo: false,
        partnerLocked: true,
        date: '2026-07-04',
        place: '',
      },
      {
        id: 'own-locked',
        name: 'my-secret',
        thumb: '/t2',
        image: '/i2',
        width: 4000,
        height: 3000,
        isVideo: false,
        date: '2026-07-04',
        place: '',
      },
    ];

    render(PrintsPhotoPicker, { ...props, pool, onPick });
    const partnerButton = screen.getByRole('button', { name: /partner-secret/ });
    expect(partnerButton).toBeDisabled();
    expect(partnerButton).toHaveTextContent('This is a partner’s Locked photo.');
    await fireEvent.click(partnerButton);
    expect(onPick).not.toHaveBeenCalled();

    const ownButton = screen.getByRole('button', { name: /my-secret/ });
    expect(ownButton).not.toBeDisabled();
    await fireEvent.click(ownButton);
    expect(onPick).toHaveBeenCalledWith([expect.objectContaining({ id: 'own-locked' })]);
  });
});
