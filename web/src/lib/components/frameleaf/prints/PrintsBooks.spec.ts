import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { goto } from '$app/navigation';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import PrintsBooks from '$lib/components/frameleaf/prints/PrintsBooks.svelte';
import { printsApi, type PrintCatalogue, type PrintProject } from '$lib/frameleaf/prints/api';
import { storeFixture } from '$lib/frameleaf/prints/design-store.fixture';
import en from '../../../../../../i18n/en.json';

const app = vi.hoisted(() => ({ page: { url: new URL('http://localhost/prints') } }));
vi.mock('$app/state', () => ({ page: app.page }));
vi.mock('$app/navigation', () => ({ beforeNavigate: vi.fn(), goto: vi.fn() }));
vi.mock('$lib/frameleaf/prints/api', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/prints/api')>()),
  printsApi: {
    store: vi.fn(() => Promise.reject(new Error('no store'))),
    design: vi.fn(),
    catalogue: vi.fn(),
    projects: vi.fn(() => Promise.resolve({ projects: [] })),
    orders: vi.fn(() => Promise.resolve({ orders: [] })),
    createProject: vi.fn(),
    project: vi.fn(),
    trashProject: vi.fn(),
    deleteProject: vi.fn(),
  },
}));

const catalogue = {
  sample: false,
  cloudLinked: true,
  currency: 'CAD',
  countryCode: 'CA',
  products: [{ id: 'prints', sizes: [{ price: 49 }] }],
  bookSizes: [{ id: '20x20', softPrice: 2999 }],
  calendarSizes: [{ id: 'a4', price: 1999 }],
} as unknown as PrintCatalogue;

const calendar = (revision: number) =>
  ({ id: 'cal-1', kind: 'calendar', title: 'Calendar', revision, trashedAt: null }) as unknown as PrintProject;

/** FL-2332: Make a calendar saves a draft at once; a visit that changes nothing must not leave it behind. */
describe('PrintsBooks', () => {
  beforeAll(() => addMessages('dev', en));

  beforeEach(() => {
    app.page.url = new URL('http://localhost/prints');
    vi.mocked(printsApi.catalogue).mockResolvedValue(catalogue);
    vi.mocked(printsApi.createProject).mockResolvedValue(calendar(1));
    vi.mocked(printsApi.trashProject).mockResolvedValue();
    vi.mocked(printsApi.deleteProject).mockResolvedValue();
    sdkMock.searchAssets.mockResolvedValue({ assets: { items: [{ id: 'photo-1' }] } } as never);
  });

  const startCalendar = async () => {
    const view = render(PrintsBooks);
    await fireEvent.click(await screen.findByRole('button', { name: en.frameleaf_prints_make_calendar }));
    await waitFor(() => expect(printsApi.createProject).toHaveBeenCalled());
    return view;
  };

  it('deletes a calendar started and left without a change (FL-2332)', async () => {
    vi.mocked(printsApi.project).mockResolvedValue(calendar(1));
    const { unmount } = await startCalendar();
    unmount();
    await waitFor(() => expect(printsApi.deleteProject).toHaveBeenCalledWith('cal-1'));
    expect(printsApi.trashProject).toHaveBeenCalledWith('cal-1');
  });

  it('keeps a calendar that was changed since it was started', async () => {
    vi.mocked(printsApi.project).mockResolvedValue(calendar(2));
    const { unmount } = await startCalendar();
    unmount();
    await waitFor(() => expect(printsApi.project).toHaveBeenCalledWith('cal-1'));
    expect(printsApi.trashProject).not.toHaveBeenCalled();
    expect(printsApi.deleteProject).not.toHaveBeenCalled();
  });

  it('says a saved design can’t be opened without the store, and tries again', async () => {
    vi.mocked(printsApi.store).mockRejectedValue(new Error('offline'));
    app.page.url = new URL('http://localhost/prints?view=design&project=p1');
    render(PrintsBooks);
    expect(await screen.findByText(en.frameleaf_prints_design_load_failed)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: en.frameleaf_prints_make_calendar })).toBeNull();
    vi.mocked(printsApi.store).mockClear();
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_error_retry }));
    expect(printsApi.store).toHaveBeenCalledTimes(1);
  });

  describe('with a print store', () => {
    beforeEach(() => {
      localStorage.clear();
      vi.mocked(goto).mockClear();
      vi.mocked(printsApi.store).mockImplementation((code) => Promise.resolve(storeFixture({ countryCode: code })));
      vi.mocked(printsApi.catalogue).mockImplementation((code) =>
        Promise.resolve({ ...catalogue, countryCode: code } as PrintCatalogue),
      );
    });

    it('opens on the shop, and the old home stays where there is none', async () => {
      const { unmount } = render(PrintsBooks);
      expect(await screen.findByRole('button', { name: /Photo mug/ })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: en.frameleaf_prints_make_calendar })).toBeNull();
      unmount();
      vi.mocked(printsApi.store).mockResolvedValue(storeFixture({ products: [] }));
      render(PrintsBooks);
      expect(await screen.findByRole('button', { name: en.frameleaf_prints_make_calendar })).toBeInTheDocument();
    });

    it('opens a book from an album in the designer, however late the store answers', async () => {
      app.page.url = new URL('http://localhost/prints?view=book&source=album:one');
      sdkMock.getAlbumInfo.mockResolvedValue({ albumName: 'Summer' } as never);
      vi.mocked(printsApi.createProject).mockResolvedValue({ ...calendar(1), id: 'book-1', kind: 'book' } as never);
      let answer = (_: ReturnType<typeof storeFixture>) => {};
      vi.mocked(printsApi.store).mockReturnValue(new Promise((resolve) => (answer = resolve)));
      render(PrintsBooks);
      await waitFor(() => expect(sdkMock.getAlbumInfo).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 20));
      answer(storeFixture());
      await waitFor(() => expect(goto).toHaveBeenCalledWith(expect.stringContaining('view=design'), expect.anything()));
    });

    it('goes to another product as a step Back returns from', async () => {
      const store = storeFixture();
      store.products.find(({ id }) => id === 'mug')!.category = 'wall';
      vi.mocked(printsApi.store).mockResolvedValue(store);
      app.page.url = new URL('http://localhost/prints?view=product&product=canvas');
      render(PrintsBooks);
      await fireEvent.click(await screen.findByRole('button', { name: /Photo mug/ }));
      expect(goto).toHaveBeenCalledWith(expect.stringContaining('product=mug'), { replace: false, reset: true });
    });

    it('changes the country everywhere and remembers it', async () => {
      localStorage.setItem('frameleaf-prints-country', 'CA');
      render(PrintsBooks);
      await screen.findByRole('button', { name: /Photo mug/ });
      await fireEvent.click(screen.getByRole('button', { name: /^Deliver to: Canada/ }));
      await fireEvent.click(await screen.findByRole('button', { name: /Germany/ }));
      await waitFor(() => expect(printsApi.store).toHaveBeenLastCalledWith('DE'));
      expect(printsApi.catalogue).toHaveBeenLastCalledWith('DE');
      expect(localStorage.getItem('frameleaf-prints-country')).toBe('DE');
      expect(await screen.findByRole('button', { name: /^Deliver to: Germany/ })).toBeInTheDocument();
    });
  });
});
