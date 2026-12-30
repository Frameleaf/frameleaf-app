import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { goto } from '$app/navigation';
import PrintsBookEditor from '$lib/components/frameleaf/prints/PrintsBookEditor.svelte';
import { PrintError, printsApi, type PrintCatalogue, type PrintProject } from '$lib/frameleaf/prints/api';
import { bookShape } from '$lib/frameleaf/prints/editors';
import en from '../../../../../../i18n/en.json';

vi.mock('$lib/frameleaf/prints/api', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/prints/api')>()),
  printsApi: { project: vi.fn(), saveProject: vi.fn(), quote: vi.fn() },
}));
const dialog = vi.hoisted(() => ({ props: {} as { open?: boolean; onUnlocked?: () => void } }));
vi.mock('$lib/components/frameleaf/LockedUnlockDialog.svelte', () => ({
  default: (_: unknown, props: typeof dialog.props) => void (dialog.props = props),
}));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/prints?view=book&project=b1') } }));
vi.mock('$app/navigation', () => ({ beforeNavigate: vi.fn(), goto: vi.fn() }));
// The library helpers are not needed here (and pull in the whole asset layer).
vi.mock('$lib/utils', () => ({ getAssetMediaUrl: () => '' }));
vi.mock('$lib/frameleaf/prints/pool', () => ({
  loadSourcePhotos: vi.fn(async () => []),
  loadPhotosById: vi.fn(async () => []),
}));

const catalogue = {
  sample: false,
  currency: 'CAD',
  layouts: [
    { id: 'hero', name: 'One photo across both pages', slots: [[0, 0, 100, 100]], text: false },
    {
      id: 'one-one',
      name: 'One photo on each page',
      slots: [
        [3, 6, 44, 88],
        [53, 6, 44, 88],
      ],
      text: false,
    },
  ],
  bookSizes: [
    {
      id: '28x21',
      label: '28 × 21 cm',
      covers: ['soft', 'hard'],
      softPrice: 3499,
      hardPrice: 4699,
      extraPagePrice: 75,
      fullPagePixels: 1650,
    },
    {
      id: '28x28',
      label: '28 × 28 cm',
      covers: ['hard'],
      softPrice: 5999,
      hardPrice: 5999,
      extraPagePrice: 99,
      fullPagePixels: 1650,
    },
  ],
  bookPages: { min: 24, max: 120, step: 2, included: 24 },
} as unknown as PrintCatalogue;

const project = (revision = 1): PrintProject =>
  ({
    id: 'b1',
    kind: 'book',
    title: 'Summer',
    source: { kind: 'album', id: 'a1', name: 'Summer in the Rockies' },
    revision,
    price: 4699,
    currency: 'CAD',
    left: 0,
    warnings: [],
    book: {
      sizeId: '28x21',
      cover: 'hard',
      pages: 24,
      coverId: 'p1',
      title: 'Summer',
      spreads: [{ id: 's1', layout: 'one-one', photoIds: ['p1', 'p2'], caption: '' }],
    },
  }) as unknown as PrintProject;

const props = () => ({
  catalogue,
  projectId: 'b1',
  route: { view: 'book' as const, project: 'b1' },
  go: vi.fn(),
  say: vi.fn(),
  onAddToBasket: vi.fn(),
  onChangeSource: vi.fn(),
});

beforeEach(() => {
  vi.clearAllMocks();
  addMessages('dev', en);
  vi.mocked(printsApi.project).mockResolvedValue(project());
  vi.mocked(printsApi.quote).mockRejectedValue(new PrintError('unreachable', 503));
});

describe('PrintsBookEditor', () => {
  it('asks for the PIN before a book without its Locked photos can be edited (FL-2513)', async () => {
    vi.mocked(printsApi.project).mockResolvedValue(project(0));
    render(PrintsBookEditor, props());
    await waitFor(() =>
      expect(goto).toHaveBeenCalledWith('/auth/pin-prompt?continue=%2Fprints%3Fview%3Dbook%26project%3Db1', {
        replaceState: true,
      }),
    );
    expect(screen.queryByText('Here’s your book')).not.toBeInTheDocument();
  });

  it('shows the laid-out book with its blank pages and the price', async () => {
    render(PrintsBookEditor, props());
    expect(await screen.findByText('Here’s your book')).toBeInTheDocument();
    expect(screen.getByText(/2 photos from “Summer in the Rockies” on 2 pages/)).toBeInTheDocument();
    expect(screen.getByText('2 photos fill 2 of 24 pages')).toBeInTheDocument();
    expect(screen.getByText('Pages 23–24 · blank')).toBeInTheDocument();
    expect(screen.getByText('Price').nextElementSibling).toHaveTextContent('CA$46.99');
  });

  it('asks for the PIN on the page when a photo is Locked while editing, and then saves the edits (FL-2513)', async () => {
    vi.mocked(printsApi.saveProject).mockRejectedValueOnce(new PrintError('request_failed', 401));
    render(PrintsBookEditor, props());
    await fireEvent.click(await screen.findByRole('radio', { name: /Soft cover/ }));
    await waitFor(() => expect(dialog.props.open).toBe(true), { timeout: 3000 });
    expect(goto).not.toHaveBeenCalled();
    vi.mocked(printsApi.saveProject).mockResolvedValue(project(2));
    dialog.props.onUnlocked!();
    await waitFor(() => expect(printsApi.saveProject).toHaveBeenCalledTimes(2));
    expect(vi.mocked(printsApi.saveProject).mock.calls[1][1].book?.cover).toBe('soft');
  });

  it('prices a change from the catalogue and saves it after a pause', async () => {
    vi.mocked(printsApi.saveProject).mockImplementation(async (_id, body) => ({
      ...project(body.revision + 1),
      book: body.book!,
      price: 3499,
    }));
    render(PrintsBookEditor, props());
    await fireEvent.click(await screen.findByRole('radio', { name: /Soft cover/ }));
    expect(screen.getByText('Price').nextElementSibling).toHaveTextContent('CA$34.99');
    await waitFor(() => expect(printsApi.saveProject).toHaveBeenCalled(), { timeout: 2000 });
    expect(vi.mocked(printsApi.saveProject).mock.calls[0][1]).toMatchObject({
      revision: 1,
      title: 'Summer',
      book: { cover: 'soft' },
    });
  });

  it('shows the saved book’s own quote over the catalogue’s estimate', async () => {
    vi.mocked(printsApi.quote).mockResolvedValue({ lines: [{ unitPrice: 4812 }] } as never);
    render(PrintsBookEditor, props());
    await waitFor(() => expect(screen.getByText('Price').nextElementSibling).toHaveTextContent('CA$48.12'));
    expect(vi.mocked(printsApi.quote).mock.calls[0][0].items).toEqual([
      { projectId: 'b1', productId: 'book', quantity: 1 },
    ]);
  });

  it('never shows a quote for a book that has changed since it was saved', async () => {
    let answer = (_: unknown) => {};
    vi.mocked(printsApi.quote).mockReturnValue(new Promise((resolve) => (answer = resolve)) as never);
    render(PrintsBookEditor, props());
    await fireEvent.click(await screen.findByRole('radio', { name: /Soft cover/ }));
    await fireEvent.click(screen.getByRole('radio', { name: /Hard cover/ }));
    answer({ lines: [{ unitPrice: 3601 }] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByText('Price').nextElementSibling).toHaveTextContent('CA$46.99');
  });

  it('offers a soft cover only where the size has one', async () => {
    render(PrintsBookEditor, props());
    await fireEvent.click(await screen.findByRole('radio', { name: /Soft cover/ }));
    await fireEvent.click(screen.getByRole('radio', { name: /28 × 28 cm/ }));
    expect(screen.queryByRole('radio', { name: /Soft cover/ })).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Hard cover/ })).toBeChecked();
    expect(screen.getByText('Price').nextElementSibling).toHaveTextContent('CA$59.99');
  });

  it('keeps a book’s own shape when its size is no longer in the catalogue', () => {
    expect(bookShape(catalogue, '28x21')).toBeCloseTo(28 / 21);
    expect(bookShape(catalogue, '30x30')).toBe(1);
  });

  it('opens a draft in a size no longer made, but does not sell it', async () => {
    const old = project();
    old.book!.sizeId = '30x30';
    vi.mocked(printsApi.project).mockResolvedValue(old);
    render(PrintsBookEditor, props());
    expect(await screen.findByText(en.frameleaf_prints_size_not_sold)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: en.frameleaf_prints_add_to_basket })).toBeDisabled();
    // The keyboard still reaches the sizes, though none of them is the book's.
    expect(screen.getByRole('radio', { name: /28 × 21 cm/ })).toHaveAttribute('tabindex', '0');
    expect(screen.getByRole('radio', { name: /28 × 21 cm/ })).not.toBeChecked();
    await fireEvent.click(screen.getByRole('radio', { name: /28 × 28 cm/ }));
    expect(screen.getByRole('button', { name: en.frameleaf_prints_add_to_basket })).toBeEnabled();
  });

  it('does not put a book in the basket that could not be saved', async () => {
    vi.mocked(printsApi.saveProject).mockRejectedValue(new PrintError('request_failed'));
    const given = props();
    render(PrintsBookEditor, given);
    await fireEvent.click(await screen.findByRole('radio', { name: /Soft cover/ }));
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_prints_add_to_basket }));
    await waitFor(() => expect(printsApi.saveProject).toHaveBeenCalled());
    expect(await screen.findByRole('button', { name: en.frameleaf_prints_try_again })).toBeInTheDocument();
    expect(given.onAddToBasket).not.toHaveBeenCalled();
  });

  it('stops and asks when the book was changed somewhere else', async () => {
    vi.mocked(printsApi.saveProject).mockRejectedValue(new PrintError('revision', 409));
    render(PrintsBookEditor, props());
    await fireEvent.click(await screen.findByRole('radio', { name: /Soft cover/ }));
    expect(
      await screen.findByText('This book was changed somewhere else', undefined, { timeout: 2000 }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Load the newer version' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Keep my changes' })).toBeInTheDocument();
  });
});
