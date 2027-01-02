import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import PrintsProjectCard from '$lib/components/frameleaf/prints/PrintsProjectCard.svelte';
import PrintsProjects from '$lib/components/frameleaf/prints/PrintsProjects.svelte';
import { confirmFrameleaf } from '$lib/frameleaf/confirm';
import { printsApi, type PrintCatalogue, type PrintProject } from '$lib/frameleaf/prints/api';
import { storeFixture } from '$lib/frameleaf/prints/design-store.fixture';
import en from '../../../../../../i18n/en.json';

vi.mock('$lib/frameleaf/prints/api', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/prints/api')>()),
  printsApi: { projects: vi.fn(), trashProject: vi.fn(), restoreProject: vi.fn(), deleteProject: vi.fn() },
}));
vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf: vi.fn(() => Promise.resolve(true)) }));
vi.mock('$lib/utils', () => ({ getAssetMediaUrl: () => '' }));

const catalogue = { bookSizes: [], calendarSizes: [{ id: 'a4', label: 'A4' }] } as unknown as PrintCatalogue;
const trashed = {
  id: 'cal-1',
  kind: 'calendar',
  title: 'Calendar 2027',
  revision: 1,
  price: 1999,
  currency: 'CAD',
  updatedAt: '2026-12-20T10:00:00.000Z',
  trashedAt: '2026-12-21T10:00:00.000Z',
  calendar: { sizeId: 'a4', year: 2027, months: [] },
} as unknown as PrintProject;

/** FL-2332: drafts moved to trash can be found, restored, or deleted permanently. */
describe('PrintsProjects trash', () => {
  beforeAll(() => addMessages('dev', en));

  beforeEach(() => {
    vi.mocked(printsApi.projects).mockImplementation((inTrash) =>
      Promise.resolve({ projects: inTrash ? [trashed] : [] }),
    );
    vi.mocked(printsApi.restoreProject).mockResolvedValue({ ...trashed, trashedAt: null } as PrintProject);
    vi.mocked(printsApi.deleteProject).mockResolvedValue();
  });

  it('shows a design’s price in the currency of its store', async () => {
    const [product] = storeFixture().products;
    const design = {
      ...trashed,
      kind: 'design',
      trashedAt: null,
      productId: product.id,
      calendar: null,
      design: { document: { productId: product.id, variantId: product.variants[0].id, turned: false, sides: [] } },
    } as unknown as PrintProject;
    render(PrintsProjectCard, { project: design, store: storeFixture(), catalogue: { ...catalogue, currency: 'EUR' } });
    expect(screen.getByText(/CA\$65\.00/)).toBeInTheDocument();
  });

  const openTrash = async (say = vi.fn()) => {
    render(PrintsProjects, { catalogue, go: vi.fn(), say, onAddToBasket: vi.fn() });
    await fireEvent.click(await screen.findByRole('button', { name: en.trash }));
    await screen.findByText('Calendar 2027');
    expect(printsApi.projects).toHaveBeenLastCalledWith(true);
    return say;
  };

  it('deletes a trashed draft permanently after asking', async () => {
    const say = await openTrash();
    await fireEvent.click(screen.getByRole('button', { name: en.delete_permanently }));
    await waitFor(() => expect(printsApi.deleteProject).toHaveBeenCalledWith('cal-1'));
    expect(confirmFrameleaf).toHaveBeenCalledWith(expect.objectContaining({ danger: true }));
    await waitFor(() => expect(screen.queryByText('Calendar 2027')).toBeNull());
    expect(say).toHaveBeenCalledWith('Calendar 2027 deleted permanently.');
  });

  it('restores a trashed draft, and does not offer to open it from the trash', async () => {
    await openTrash();
    expect(screen.queryByRole('button', { name: en.frameleaf_prints_continue })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: en.restore }));
    await waitFor(() => expect(printsApi.restoreProject).toHaveBeenCalledWith('cal-1'));
    await waitFor(() => expect(screen.queryByText('Calendar 2027')).toBeNull());
  });
});
