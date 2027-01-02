import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import en from '$i18n/en.json';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import {
  loadBrand,
  loadPhotos,
  loadWorkspace,
  ratePhoto,
  saveWorkspace,
  type Photo,
  type Shoot,
} from '$lib/frameleaf/photography/api';
import {
  defaultPresentation,
  defaultWatermark,
  loadWorkflowSummaries,
  siteRequest,
  workflowRequest,
} from '$lib/frameleaf/photography/workflow-api';
import { railSession } from '$lib/frameleaf/rail-session.svelte';
import PhotographyWorkspace from './PhotographyWorkspace.svelte';

vi.mock('$app/navigation', () => ({ beforeNavigate: vi.fn(), goto: vi.fn() }));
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
  siteRequest: vi.fn(() => new Promise(() => {})),
  workflowRequest: vi.fn(() => new Promise(() => {})),
}));
vi.mock('@frameleaf/ui', async () => ({
  ...(await vi.importActual<typeof import('@frameleaf/ui')>('@frameleaf/ui')),
  toastManager: { primary: vi.fn(), danger: vi.fn() },
}));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { value: { prints: true, printStore: false } },
}));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: {
    authenticated: true,
    user: { id: 'owner', name: 'North Studio' },
    captureSession: () => () => true,
  },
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
    vi.mocked(loadBrand).mockReturnValue(new Promise(() => {}));
    railSession.reset();
    sdkMock.getAlbumRail.mockResolvedValue({ albums: [] });
    sdkMock.getDevelopStyle.mockResolvedValue({ availableEdits: 50, learnedEdits: null, trainedAt: null });
    sdkMock.getAssetDevelop.mockResolvedValue({ revisions: [] } as never);
  });

  it('leaves the Print Store out while the server does not offer it', async () => {
    render(PhotographyWorkspace);
    expect(await screen.findByRole('button', { name: 'Invoices' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Print Store' })).not.toBeInTheDocument();
  });

  it('says so when a saved Print Store address is opened before the server offers it', async () => {
    render(PhotographyWorkspace, { initialSection: 'print-store' });
    expect(await screen.findByText('The print store isn’t available yet', {}, { timeout: 10_000 })).toBeInTheDocument();
  }, 15_000);

  it('adds no main landmark of its own: the page layout has the one main (FL-2258)', async () => {
    const { container } = render(PhotographyWorkspace);
    await card();
    expect(container.querySelectorAll('main')).toHaveLength(0);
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

  it('lists Inquiries in the rail and opens it there or from a notification (FL-2116)', async () => {
    vi.mocked(siteRequest).mockResolvedValue({ inquiries: [] } as never);
    const { unmount } = render(PhotographyWorkspace);
    const rail = await screen.findByRole('navigation', { name: 'Clients' });
    await fireEvent.click(within(rail).getByRole('button', { name: 'Inquiries' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Inquiries' })).toBeInTheDocument();
    expect(await screen.findByText('Nothing here yet')).toBeInTheDocument();
    unmount();

    render(PhotographyWorkspace, { initialSection: 'inquiries' });
    expect(await screen.findByRole('heading', { level: 1, name: 'Inquiries' })).toBeInTheDocument();
  });

  it("moves a shoot's stage and the counters when its gallery was published on another page (FL-2116)", async () => {
    render(PhotographyWorkspace);
    await fireEvent.click(await card());
    const tabs = await screen.findByRole('navigation', { name: 'Shoot sections' });
    expect(screen.getByRole('combobox', { name: /^Stage/ })).toHaveValue('Imported');
    await fireEvent.click(within(tabs).getByRole('button', { name: 'Gallery' }));

    // published and a client invited, while the Gallery page was open
    const gallery = { shootId: 'shoot', published: true, submittedRounds: 0, invited: 1 };
    vi.mocked(loadWorkspace).mockResolvedValue({ revision: 'r1', shoots: [{ ...shoot, stage: 'Proofing' }] });
    vi.mocked(loadWorkflowSummaries).mockResolvedValue({ galleries: [gallery as never] });
    await fireEvent.click(
      within(screen.getByRole('navigation', { name: 'Shoot sections' })).getByRole('button', { name: 'Photographs' }),
    );
    const stage = screen.getByRole('combobox', { name: /^Stage/ });
    await waitFor(() => expect(stage).toHaveValue('Proofing'));
    // the gallery is out: the stage cannot go back before it
    expect(within(stage).getByRole('option', { name: 'Selected' })).toBeDisabled();
    expect(within(stage).getByRole('option', { name: 'Delivered' })).toBeEnabled();

    // saving something else leaves the stage out: this one came from the gallery, not from the photographer
    vi.mocked(saveWorkspace).mockResolvedValue({ revision: 'r2', shoots: [{ ...shoot, stage: 'Proofing' }] });
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_photography_save_details }));
    expect(vi.mocked(saveWorkspace).mock.lastCall![0].shoots[0].stage).toBeUndefined();
    await fireEvent.change(stage, { target: { value: 'Delivered' } });
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_photography_save_details }));
    expect(vi.mocked(saveWorkspace).mock.lastCall![0].shoots[0].stage).toBe('Delivered');

    await fireEvent.click(screen.getByRole('button', { name: 'All shoots' }));
    expect(await screen.findByRole('button', { name: /^Proofing Harbour portraits/ })).toBeInTheDocument();
    expect(screen.getByText('Awaiting selections').closest('div')).toHaveTextContent('1');
  });

  it('never saves a stage the gallery has since moved, after the brief was saved (FL-2116)', async () => {
    vi.mocked(loadWorkspace).mockResolvedValue({ revision: 'r1', shoots: [{ ...shoot, stage: 'Delivered' }] });
    vi.mocked(loadBrand).mockResolvedValue({
      revision: null,
      logoUnavailable: false,
      brand: { name: 'North' },
    } as never);
    vi.mocked(workflowRequest).mockResolvedValueOnce({
      revision: 'g1',
      shootId: 'shoot',
      config: { presentation: defaultPresentation, bundles: [], proofWatermark: defaultWatermark('North', true) },
      captures: [],
      chapters: [],
      presets: [],
      studioPresets: { revision: 's1', presets: [] },
      approvedVersions: [],
      pendingEdits: 0,
      recipients: [],
      rounds: [],
      orders: [],
      publication: null,
      ordering: 'chronological',
      approvals: [],
      receipts: [],
    } as never);
    render(PhotographyWorkspace);
    await fireEvent.click(await screen.findByRole('button', { name: /^Delivered Harbour portraits/ }));
    const tabs = await screen.findByRole('navigation', { name: 'Shoot sections' });
    await fireEvent.click(within(tabs).getByRole('button', { name: /^Intake/ }));
    await fireEvent.input(await screen.findByRole('textbox', { name: 'Client notes' }), { target: { value: 'Hi' } });

    // a new order was quoted meanwhile: the answer to the save has the shoot back at Proofing
    const moved = { revision: 'r2', shoots: [{ ...shoot, stage: 'Proofing' as const }] };
    vi.mocked(saveWorkspace).mockResolvedValue(moved);
    vi.mocked(loadWorkspace).mockResolvedValue(moved);
    await fireEvent.click(screen.getByRole('button', { name: 'Save brief' }));
    await waitFor(() => expect(saveWorkspace).toHaveBeenCalledTimes(1));
    await fireEvent.click(
      within(screen.getByRole('navigation', { name: 'Shoot sections' })).getByRole('button', { name: 'Photographs' }),
    );
    expect(await screen.findByRole('combobox', { name: /^Stage/ })).toHaveValue('Proofing');
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_photography_save_details }));
    expect(vi.mocked(saveWorkspace).mock.lastCall![0].shoots[0].stage).toBeUndefined();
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

    await fireEvent.click(
      within(screen.getByRole('group', { name: 'Eye check' })).getByRole('button', { name: /^Closed eyes/ }),
    );
    expect(grid()).toEqual(['Show two.CR3']);
  });

  describe('eye checks (FL-1637)', () => {
    const box = { x: 0.1, y: 0.2, width: 0.2, height: 0.3 };
    const eyes = (faces: Array<'closed' | 'soft' | 'open'>) => ({
      faceCount: faces.length,
      closedCount: faces.filter((face) => face === 'closed').length,
      softCount: faces.filter((face) => face === 'soft').length,
      unscoredCount: 0,
      quality: 0.5,
      faces: faces.map((face) => ({ closed: face === 'closed', soft: face === 'soft', checked: true, box })),
    });
    const grid = () =>
      screen.getAllByRole('button', { name: /^Show / }).map((button) => button.getAttribute('aria-label'));
    const chip = (name: string) =>
      within(screen.getByRole('group', { name: 'Eye check' })).getByRole('button', { name: new RegExp(`^${name}`) });

    beforeEach(() => {
      vi.mocked(loadPhotos).mockResolvedValue({
        photos: [
          { ...photo('one'), eyes: eyes(['closed', 'open']) },
          { ...photo('two'), eyes: eyes(['soft']) },
          { ...photo('three'), eyes: eyes(['open']) },
          { ...photo('four', -1), eyes: eyes(['closed']) },
          photo('five'),
        ],
        nextCursor: null,
      });
    });

    it('filters by one eye chip at a time, with counts, and shows every photo when the chip is chosen again', async () => {
      await open();
      expect(chip('Closed eyes')).toHaveTextContent('Closed eyes, 2');
      expect(chip('Soft eyes')).toHaveTextContent('Soft eyes, 1');
      expect(chip('All eyes open')).toHaveTextContent('All eyes open, 1');

      await fireEvent.click(chip('Closed eyes'));
      expect(grid()).toEqual(['Show one.CR3', 'Show four.CR3']);
      await fireEvent.click(chip('Soft eyes'));
      expect(chip('Closed eyes')).toHaveAttribute('aria-pressed', 'false');
      expect(chip('Soft eyes')).toHaveAttribute('aria-pressed', 'true');
      expect(grid()).toEqual(['Show two.CR3']);
      await fireEvent.click(chip('Soft eyes'));
      expect(grid()).toHaveLength(5);

      // each chip has its own empty state
      await fireEvent.click(screen.getByRole('button', { name: /^Selected/ }));
      await fireEvent.click(chip('All eyes open'));
      expect(screen.getByRole('heading', { name: 'No photo here has every eye open and sharp' })).toBeInTheDocument();
      await fireEvent.click(chip('Soft eyes'));
      expect(screen.getByRole('heading', { name: 'No soft eyes in this view' })).toBeInTheDocument();
    });

    it('draws a box on every face in Compare with E, and shows the legend only while the boxes are on', async () => {
      const { container } = render(PhotographyWorkspace);
      await fireEvent.click(await card());
      await screen.findByRole('button', { name: 'Show one.CR3' });
      await fireEvent.click(screen.getByRole('checkbox', { name: 'Select one.CR3' }));
      await fireEvent.click(screen.getByRole('checkbox', { name: 'Select two.CR3' }));
      await fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
      const dialog = await screen.findByRole('dialog', { name: 'Compare photographs' });
      const toggle = within(dialog).getByRole('button', { name: /^Eye check/ });
      expect(toggle).toHaveAttribute('aria-pressed', 'false');
      expect(within(dialog).queryByRole('list', { name: 'What the box colours mean' })).toBeNull();

      await fireEvent.keyDown(globalThis as unknown as Window, { key: 'e' });
      expect(toggle).toHaveAttribute('aria-pressed', 'true');
      expect(within(dialog).getByRole('list', { name: 'What the box colours mean' })).toBeInTheDocument();
      const boxes = [...container.ownerDocument.querySelectorAll<HTMLElement>('dialog .phw-eye-box')];
      expect(boxes.map((element) => element.dataset.eyes)).toEqual(['closed', 'open', 'soft']);
      expect(boxes[0].style.left).toBe('10.00%');
      expect(within(dialog).getByText('Face 1: Closed eyes · Face 2: Open, sharp')).toBeInTheDocument();
      // Shift E does not open the reject confirmation over Compare
      await fireEvent.keyDown(globalThis as unknown as Window, { key: 'E', shiftKey: true });
      expect(screen.queryByRole('dialog', { name: /with closed eyes/ })).toBeNull();
      // holding E down does not flicker the boxes
      await fireEvent.keyDown(globalThis as unknown as Window, { key: 'e', repeat: true });
      expect(toggle).toHaveAttribute('aria-pressed', 'true');

      await fireEvent.click(toggle);
      expect(toggle).toHaveAttribute('aria-pressed', 'false');
      expect(container.ownerDocument.querySelector('dialog .phw-eye-box')).toBeNull();
    });

    it('asks before rejecting closed eyes with Shift E, skips photos already rejected and deletes nothing', async () => {
      const { toastManager } = await import('@frameleaf/ui');
      await open();
      await fireEvent.keyDown(globalThis as unknown as Window, { key: 'E', shiftKey: true });
      const dialog = await screen.findByRole('dialog', { name: 'Reject 1 photo with closed eyes?' });
      expect(
        within(dialog).getByText(
          'From the photos in this view, every frame where someone’s eyes are closed is marked Rejected. Nothing is deleted, and frames where nobody’s eyes are closed are left alone.',
        ),
      ).toBeInTheDocument();
      // four.CR3 is already rejected
      expect(within(dialog).getByText('one.CR3')).toBeInTheDocument();
      expect(within(dialog).queryByText('four.CR3')).toBeNull();
      expect(within(dialog).getByText('Face 1: Closed eyes · Face 2: Open, sharp')).toBeInTheDocument();
      expect(ratePhoto).not.toHaveBeenCalled();

      await fireEvent.click(within(dialog).getByRole('button', { name: 'Reject 1 photo' }));
      expect(ratePhoto).toHaveBeenCalledTimes(1);
      expect(ratePhoto).toHaveBeenCalledWith('shoot', 'one', -1);
      expect(screen.getByRole('button', { name: 'Restore one.CR3' })).toHaveAttribute('aria-pressed', 'true');
      await waitFor(() =>
        expect(toastManager.primary).toHaveBeenCalledWith(
          '1 photo rejected. Restore any of them with the restore button on its photo.',
        ),
      );
      // nothing left to reject in this view
      expect(screen.getByRole('button', { name: 'Reject closed eyes…' })).toBeDisabled();
    });

    it('does not report a reject that could not be saved', async () => {
      const { toastManager } = await import('@frameleaf/ui');
      vi.mocked(ratePhoto).mockRejectedValueOnce(new Error('offline'));
      await open();
      await fireEvent.keyDown(globalThis as unknown as Window, { key: 'E', shiftKey: true });
      const dialog = await screen.findByRole('dialog', { name: 'Reject 1 photo with closed eyes?' });
      await fireEvent.click(within(dialog).getByRole('button', { name: 'Reject 1 photo' }));
      expect(await screen.findByText('Rating not saved.')).toBeInTheDocument();
      expect(toastManager.primary).not.toHaveBeenCalled();
    });

    it('does not count a failed reject as done when the photo was rated again meanwhile', async () => {
      const { toastManager } = await import('@frameleaf/ui');
      let fail: (error: Error) => void = () => {};
      vi.mocked(ratePhoto).mockImplementationOnce(() => new Promise<void>((_, reject) => (fail = reject)));
      const thumbnail = await open();
      await fireEvent.keyDown(globalThis as unknown as Window, { key: 'E', shiftKey: true });
      const dialog = await screen.findByRole('dialog', { name: 'Reject 1 photo with closed eyes?' });
      await fireEvent.click(within(dialog).getByRole('button', { name: 'Reject 1 photo' }));
      await fireEvent.click(thumbnail);
      await fireEvent.keyDown(thumbnail, { key: '3' });
      fail(new Error('offline'));
      await waitFor(() => expect(ratePhoto).toHaveBeenCalledWith('shoot', 'one', 3));
      expect(await screen.findByText('Ratings saved on your server')).toBeInTheDocument();
      expect(toastManager.primary).not.toHaveBeenCalled();
    });

    it('looks only at the selected photos when there is a selection', async () => {
      await open();
      await fireEvent.click(screen.getByRole('checkbox', { name: 'Select two.CR3' }));
      expect(screen.getByRole('button', { name: 'Reject closed eyes…' })).toBeDisabled();
      await fireEvent.click(screen.getByRole('checkbox', { name: 'Select one.CR3' }));
      await fireEvent.click(screen.getByRole('button', { name: 'Reject closed eyes…' }));
      const dialog = await screen.findByRole('dialog', { name: 'Reject 1 photo with closed eyes?' });
      expect(within(dialog).getByText(/^From the photos you selected,/)).toBeInTheDocument();
      await fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      expect(ratePhoto).not.toHaveBeenCalled();
    });
  });
});
