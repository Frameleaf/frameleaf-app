import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import en from '$i18n/en.json';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { loadPhotos, loadWorkspace, ratePhoto, type Photo, type Shoot } from '$lib/frameleaf/photography/api';
import { loadWorkflowSummaries } from '$lib/frameleaf/photography/workflow-api';
import PhotographyWorkspace from './PhotographyWorkspace.svelte';

vi.mock('$lib/frameleaf/photography/api', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/photography/api')>()),
  loadWorkspace: vi.fn(),
  loadPhotos: vi.fn(),
  ratePhoto: vi.fn(),
  saveWorkspace: vi.fn(),
  // a section's own data stays loading: these tests look at the workspace around it
  loadBrand: vi.fn(() => new Promise(() => {})),
}));
vi.mock('$lib/frameleaf/photography/workflow-api', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/photography/workflow-api')>()),
  loadWorkflowSummaries: vi.fn(),
  workflowRequest: vi.fn(() => new Promise(() => {})),
}));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: { authenticated: true, user: { id: 'owner', name: 'North Studio' } },
}));

const shoot: Shoot = {
  id: 'shoot',
  albumId: 'album',
  name: 'Harbour portraits',
  client: 'Jamie',
  type: 'Portrait',
  date: '2026-10-02',
  stage: 'Imported',
  unavailable: false,
  coverAssetId: null,
  assetCount: 2,
};
const photo = (id: string, rating: number | null = null): Photo => ({
  id,
  fileName: `${id}.CR3`,
  rating,
  canRate: true,
  stackCount: 1,
  currentRevisionId: null,
});

/** The shoot's card in the list (its name follows the stage chip on the cover). */
const card = () => screen.findByRole('button', { name: /^Imported Harbour portraits/ });
const open = async () => {
  render(PhotographyWorkspace);
  await fireEvent.click(await card());
  return screen.findByRole('button', { name: 'Show one.CR3' });
};

describe('PhotographyWorkspace', () => {
  beforeAll(() => addMessages('dev', en));

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(loadWorkspace).mockResolvedValue({ revision: 'r1', shoots: [shoot] });
    vi.mocked(loadPhotos).mockResolvedValue({ photos: [photo('one'), photo('two')], nextCursor: null });
    vi.mocked(loadWorkflowSummaries).mockResolvedValue({ galleries: [] });
    vi.mocked(ratePhoto).mockResolvedValue();
    sdkMock.getAllAlbums.mockResolvedValue([]);
    sdkMock.getDevelopStyle.mockResolvedValue({ availableEdits: 50, learnedEdits: null, trainedAt: null });
    sdkMock.getAssetDevelop.mockResolvedValue({ revisions: [] } as never);
  });

  it('opens style settings when the studio has not learned a style', async () => {
    await open();
    await fireEvent.click(screen.getByRole('button', { name: 'Apply my style' }));
    expect(await screen.findByRole('button', { name: 'Learn my style' })).toBeEnabled();
    expect(sdkMock.applyDevelopStyle).not.toHaveBeenCalled();
  });

  it('applies a learned style to the selected photos and can undo that batch', async () => {
    sdkMock.getDevelopStyle.mockResolvedValue({ availableEdits: 60, learnedEdits: 60, trainedAt: null });
    sdkMock.applyDevelopStyle.mockResolvedValue({
      batchId: 'style-batch',
      versions: [{ id: 'version' }] as never,
      failed: 0,
    });
    sdkMock.undoDevelopStyle.mockResolvedValue({ removed: 1, remaining: 0 });
    await open();
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Select one.CR3' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Apply my style' }));
    await waitFor(() =>
      expect(sdkMock.applyDevelopStyle).toHaveBeenCalledWith({
        id: 'shoot',
        developStyleApplyDto: { batchId: expect.any(String), assetIds: ['one'] },
      }),
    );
    await fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    expect(sdkMock.undoDevelopStyle).toHaveBeenCalledWith({ id: 'style-batch' });
  });

  it("calls it a shoot everywhere: the rail groups a shoot's pages under its name, then the Studio pages", async () => {
    render(PhotographyWorkspace);
    expect(await screen.findByRole('button', { name: 'New shoot' })).toBeInTheDocument();
    expect(screen.queryByText(/project/i)).toBeNull();
    const rail = screen.getByRole('navigation', { name: 'Clients' });
    const pages = ['Intake & assembly', 'Client workflow', 'Orders & delivery', 'Gallery', 'Presentation'];
    // the shoot's pages join the rail once the shoots have loaded
    await within(rail).findByRole('button', { name: 'Intake & assembly' });
    for (const name of ['Shoots', ...pages, 'Website', 'Watermarks', 'Branding']) {
      expect(within(rail).getByRole('button', { name })).toBeInTheDocument();
    }
    // before a shoot is opened, the rail names the newest one
    expect(within(rail).getByTitle('Pages for Harbour portraits')).toHaveTextContent('Harbour portraits');
    expect(within(rail).getByText('Business')).toBeInTheDocument();

    await fireEvent.click(await card());
    const tabs = await screen.findByRole('navigation', { name: 'Shoot sections' });
    for (const name of ['Photographs', ...pages]) {
      expect(within(tabs).getByRole('button', { name })).toBeInTheDocument();
    }
    expect(within(tabs).getByRole('button', { name: 'Photographs' })).toHaveAttribute('aria-current', 'page');
    // a shoot's own page has no New shoot
    expect(screen.queryByRole('button', { name: 'New shoot' })).toBeNull();
    expect(screen.queryByText(/project/i)).toBeNull();

    await fireEvent.click(within(rail).getByRole('button', { name: 'Gallery' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Gallery' })).toBeInTheDocument();
    expect(within(rail).getByRole('button', { name: 'Gallery' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('combobox', { name: 'Current shoot' })).toHaveValue('shoot');
  });

  it('opens a shoot page from the rail for the shoot it names, without one open', async () => {
    render(PhotographyWorkspace);
    const rail = await screen.findByRole('navigation', { name: 'Clients' });
    await fireEvent.click(await within(rail).findByRole('button', { name: 'Orders & delivery' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Orders & delivery' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Current shoot' })).toHaveValue('shoot');
  });

  it('offers "Stop using Clients" at the rail foot only when the page passes it', async () => {
    const onRemoveFromTopBar = vi.fn();
    const view = render(PhotographyWorkspace);
    await screen.findByRole('button', { name: 'New shoot' });
    expect(screen.queryByRole('button', { name: /Stop using Clients/ })).toBeNull();
    view.unmount();

    render(PhotographyWorkspace, { onRemoveFromTopBar });
    await fireEvent.click(await screen.findByRole('button', { name: /Stop using Clients/ }));
    expect(onRemoveFromTopBar).toHaveBeenCalledOnce();
  });

  it("opens the shoot's RAW photos in the RAW editor, the chosen ones once some are chosen (FL-420)", async () => {
    vi.mocked(loadPhotos).mockResolvedValue({
      photos: [photo('one'), photo('two'), { ...photo('three'), fileName: 'three.JPG' }],
      nextCursor: null,
    });
    const thumbnail = await open();
    expect(screen.getByRole('link', { name: /RAW compatibility/ })).toHaveAttribute('href', '/raw-support');
    expect(await screen.findByRole('link', { name: 'Open in RAW editor' })).toHaveAttribute(
      'href',
      '/photography/develop?shoot=shoot',
    );
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Select two.CR3' }));
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Select three.JPG' }));
    // the JPEG is chosen too, but only RAW photos open in the RAW editor
    const chosen = screen.getByRole('link', { name: 'Open in RAW editor (1)' }).getAttribute('href');
    expect(chosen).toMatch(/^\/photography\/develop\?shoot=shoot(&photo=one)?&only=two$/);
    await fireEvent.click(thumbnail);
    expect(screen.getByRole('link', { name: /^Open in RAW editor \(\d\)$/ }).getAttribute('href')).toContain(
      'photo=one',
    );
  });

  it('opens the shoot it is given, at its galleries for Proof', async () => {
    render(PhotographyWorkspace, { initialShoot: 'shoot', initialSection: 'galleries' });
    expect(await screen.findByRole('heading', { level: 1, name: 'Gallery' })).toBeInTheDocument();
    expect(await screen.findByRole('combobox', { name: 'Current shoot' })).toHaveValue('shoot');
  });

  it('shows what each shoot needs next and opens the shoot at that section', async () => {
    vi.mocked(loadWorkflowSummaries).mockResolvedValue({
      galleries: [
        {
          shootId: 'shoot',
          revision: 'r',
          title: 'Harbour portraits',
          mode: 'select-before-editing',
          selectionDeadline: null,
          expiresAt: null,
          published: true,
          submittedRounds: 0,
          unpaidOrders: 1,
          readyCount: 0,
          pendingEdits: 0,
          outstanding: 2500,
          currency: 'CAD',
          invited: 1,
        },
      ],
    });
    render(PhotographyWorkspace);
    // the prototype's tiles: awaiting selections and the outstanding amount in the gallery's currency
    expect(await screen.findByText('Outstanding · CAD')).toBeInTheDocument();
    expect(screen.getByText('Awaiting selections').nextElementSibling).toHaveTextContent('1');
    const step = await screen.findByRole('button', { name: 'Harbour portraits Waiting for payment' });
    await fireEvent.click(step);
    expect(await screen.findByRole('heading', { level: 1, name: 'Orders & delivery' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Current shoot' })).toHaveValue('shoot');
  });

  it('rates at once after clicking a photo and pressing a number, without locking the grid', async () => {
    let finish: () => void = () => {};
    vi.mocked(ratePhoto).mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
    const thumbnail = await open();
    await fireEvent.click(thumbnail);
    await fireEvent.keyDown(thumbnail, { key: '4' });

    // shown before the server answers, and nothing is disabled while it saves
    expect(screen.getByRole('button', { name: '4 stars for one.CR3' })).toHaveAttribute('aria-pressed', 'true');
    expect(ratePhoto).toHaveBeenCalledWith('shoot', 'one', 4);
    expect(screen.getByRole('button', { name: '5 stars for two.CR3' })).toBeEnabled();
    expect(screen.getByText('Saving…')).toBeInTheDocument();

    // the arrow keys keep working with focus on the thumbnail; X rejects the next photo
    await fireEvent.keyDown(thumbnail, { key: 'ArrowRight' });
    await fireEvent.keyDown(thumbnail, { key: 'x' });
    expect(ratePhoto).toHaveBeenCalledWith('shoot', 'two', -1);
    expect(screen.getByRole('button', { name: 'Restore two.CR3' })).toHaveAttribute('aria-pressed', 'true');
    finish();
  });

  it('puts one tile back when its rating cannot be saved and offers a retry on the tile', async () => {
    vi.mocked(ratePhoto).mockRejectedValueOnce(new Error('offline'));
    const thumbnail = await open();
    await fireEvent.click(screen.getByRole('button', { name: '5 stars for one.CR3' }));
    expect(await screen.findByText('Rating not saved.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '5 stars for one.CR3' })).toHaveAttribute('aria-pressed', 'false');
    expect(thumbnail).toBeEnabled();

    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(ratePhoto).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('button', { name: '5 stars for one.CR3' })).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(screen.queryByText('Rating not saved.')).toBeNull());
  });

  it('appends the next page of a shoot without repeating a photograph already listed', async () => {
    vi.mocked(loadPhotos)
      .mockResolvedValueOnce({ photos: [photo('one'), photo('two')], nextCursor: 'next' })
      .mockResolvedValueOnce({ photos: [photo('two'), photo('three')], nextCursor: null });
    await open();
    await fireEvent.click(await screen.findByRole('button', { name: 'Load more photos' }));
    await screen.findByRole('button', { name: 'Show three.CR3' });
    expect(loadPhotos).toHaveBeenLastCalledWith('shoot', 'next');
    expect(screen.getAllByRole('button', { name: 'Show two.CR3' })).toHaveLength(1);
  });

  // FL-1906: the empty pages use the shared empty state
  it('shows the shared empty state for a shoot with no photos yet', async () => {
    vi.mocked(loadPhotos).mockResolvedValue({ photos: [], nextCursor: null });
    render(PhotographyWorkspace);
    await fireEvent.click(await card());
    const empty = await screen.findByTestId('frameleaf-empty-state');
    expect(within(empty).getByText(en.frameleaf_photography_shoot_ready)).toBeInTheDocument();
  });

  it('offers to remove a shoot whose album is gone from the shared empty state', async () => {
    vi.mocked(loadWorkspace).mockResolvedValue({ revision: 'r1', shoots: [{ ...shoot, unavailable: true }] });
    render(PhotographyWorkspace, { initialShoot: 'shoot' });
    const empty = await screen.findByTestId('frameleaf-empty-state');
    expect(within(empty).getByText(en.frameleaf_photography_album_unavailable)).toBeInTheDocument();
    expect(within(empty).getByRole('button', { name: en.frameleaf_photography_remove_shoot })).toBeEnabled();
  });

  it('marks closed and soft eyes, filters to closed eyes and sorts by eye quality (FL-891)', async () => {
    const eyes = (closed: number, soft: number, quality: number | null, unscored = 0) => ({
      faceCount: closed + soft + unscored + 1,
      closedCount: closed,
      softCount: soft,
      unscoredCount: unscored,
      quality,
      faces: [
        ...Array.from({ length: closed }, () => ({ closed: true, soft: false, checked: true })),
        ...Array.from({ length: soft }, () => ({ closed: false, soft: true, checked: true })),
        { closed: false, soft: false, checked: true },
        ...Array.from({ length: unscored }, () => ({ closed: false, soft: false, checked: false })),
      ],
    });
    vi.mocked(loadPhotos).mockResolvedValue({
      photos: [
        { ...photo('one'), eyes: eyes(0, 0, 0.9) },
        { ...photo('two'), eyes: eyes(1, 0, 0.2) },
        { ...photo('three'), eyes: eyes(0, 1, 0.5, 1) },
        photo('four'),
      ],
      nextCursor: null,
    });
    await open();
    const grid = () =>
      screen.getAllByRole('button', { name: /^Show / }).map((button) => button.getAttribute('aria-label'));

    // a badge only where a face has closed or soft eyes, with each face's result
    expect(screen.getByRole('button', { name: 'Closed eyes. Eye check for two.CR3' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Soft focus. Eye check for three.CR3' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Eye check for one.CR3/ })).toBeNull();
    expect(screen.getByText('Face 1 · Closed eyes')).toBeInTheDocument();
    expect(screen.getByText('Face 3 · Not checked yet')).toBeInTheDocument();

    await fireEvent.change(screen.getByRole('combobox', { name: 'Sort shoot photos' }), { target: { value: 'worst' } });
    // photos not checked yet stay after the checked ones
    expect(grid()).toEqual(['Show two.CR3', 'Show three.CR3', 'Show one.CR3', 'Show four.CR3']);
    expect(screen.getByText('Checking eyes in 1 photo…')).toHaveAttribute('role', 'status');
    await fireEvent.change(screen.getByRole('combobox', { name: 'Sort shoot photos' }), { target: { value: 'best' } });
    expect(grid()).toEqual(['Show one.CR3', 'Show three.CR3', 'Show two.CR3', 'Show four.CR3']);

    await fireEvent.click(screen.getByRole('button', { name: 'Closed eyes' }));
    expect(grid()).toEqual(['Show two.CR3']);
  });
});
