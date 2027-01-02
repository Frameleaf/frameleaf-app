import { LookDesign } from '@frameleaf/sdk';
import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages, locale } from 'svelte-i18n';
import { goto } from '$app/navigation';
import en from '$i18n/en.json';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { clientsGroups, shootSteps, stepAt } from '$lib/frameleaf/look2-clients-pages';
import { look } from '$lib/frameleaf/look.svelte';
import { loadPhotos, loadWorkspace, ratePhoto, type Photo, type Shoot } from '$lib/frameleaf/photography/api';
import { shootPages, studioPages } from '$lib/frameleaf/photography/pages';
import {
  defaultPresentation,
  defaultWatermark,
  galleryPreviewSession,
  loadWorkflowSummaries,
  siteRequest,
  workflowRequest,
  type Workflow,
} from '$lib/frameleaf/photography/workflow-api';
import { railSession } from '$lib/frameleaf/rail-session.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import ClientsShellFixture from '@test-data/components/ClientsShellFixture.svelte';
import PhotographyWorkspace from '../PhotographyWorkspace.svelte';

vi.mock('$lib/components/shared-components/navigation-bar/NavigationBar.svelte', async () => ({
  menuButtonId: 'top-menu-button',
  default: (await import('@test-data/components/MockMenuButton.svelte')).default,
}));
vi.mock('$lib/components/shared-components/side-bar/UserSidebar.svelte', async () => ({
  default: (await import('@test-data/components/MockLibraryRail.svelte')).default,
}));
vi.mock('$app/navigation', () => ({
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(),
  goto: vi.fn(() => Promise.resolve()),
}));
vi.mock('$lib/frameleaf/photography/api', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/photography/api')>()),
  loadWorkspace: vi.fn(),
  loadPhotos: vi.fn(),
  ratePhoto: vi.fn(),
  loadBrand: vi.fn(() =>
    Promise.resolve({ revision: null, logoUnavailable: false, brand: { name: 'North Studio', logoInitials: 'NS' } }),
  ),
  loadLogos: vi.fn().mockResolvedValue({ logos: [], nextCursor: null }),
}));
vi.mock('$lib/frameleaf/photography/workflow-api', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/photography/workflow-api')>()),
  loadWorkflowSummaries: vi.fn(),
  galleryPreviewSession: vi.fn(),
  siteRequest: vi.fn(),
  workflowRequest: vi.fn(),
}));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { value: { prints: true, printStore: true } },
}));
vi.mock('$lib/managers/server-config-manager.svelte', () => ({
  serverConfigManager: { value: { externalDomain: '' } },
}));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: {
    authenticated: true,
    preferences: {},
    user: { id: 'owner', name: 'North Studio' },
    captureSession: () => () => true,
  },
}));

const shoot: Shoot = {
  id: 'shoot',
  albumId: 'album',
  name: 'the harbour portraits',
  client: 'jamie',
  type: 'Portrait',
  date: '2026-10-02',
  stage: 'Proofing',
  unavailable: false,
  coverAssetId: null,
  assetCount: 2,
};
const other: Shoot = { ...shoot, id: 'other', name: 'Winter wedding', date: '2026-01-02', stage: 'Imported' };
const eyes = { faceCount: 1, closedCount: 1, softCount: 0, unscoredCount: 1, quality: 0.1, faces: [] };
const photo = (id: string): Photo => ({
  id,
  fileName: `${id}.CR3`,
  rating: null,
  canRate: true,
  stackCount: 2,
  currentRevisionId: 'edit',
  eyes,
});
const capture = {
  id: 'capture',
  number: 1,
  assetId: 'asset',
  assetIds: ['asset', 'raw'],
  fileName: 'photo.CR3',
  camera: 'Camera',
  capturedAt: null,
  offsetSeconds: 0,
  photographer: 'Avery',
  chapterId: null,
  position: 0,
  withheld: false,
  rating: 4,
  isRaw: true,
  eligible: true,
  exclusion: null,
  processing: 'ready',
  proofRevisionId: null,
  approvedRevisionId: null,
  state: 'approval-requested',
};
const order = (status: string) => ({
  id: status,
  recipientId: 'jamie',
  roundId: 'round',
  captureIds: ['capture'],
  items: [{ captureId: 'capture', approved: false, ready: false }],
  status,
  total: 7550,
  currency: 'CAD',
  paymentTiming: status === 'settled' ? 'before-editing' : 'after-approval',
  terms: 'Two rounds.',
  editingBlocked: false,
  createdAt: '2026-10-03T00:00:00.000Z',
});
const output = { key: 'web', label: 'Web', kind: 'web', maxEdge: 2048, watermark: null };
const workflow = {
  revision: 'r',
  shootId: 'shoot',
  config: {
    title: 'Portraits',
    mode: 'select-before-editing',
    paymentTiming: 'before-editing',
    currency: 'CAD',
    includedCount: 1,
    additionalPrice: 2500,
    collectionPrice: 30_000,
    bundles: [{ count: 5, price: 9000 }],
    terms: '',
    selectionDeadline: null,
    expiresAt: null,
    maxSelections: 20,
    turnaroundDays: 7,
    downloadOutputs: [output],
    proofWatermark: defaultWatermark('North Studio', true),
    webWatermark: null,
    downloadWatermark: null,
    presentation: {
      ...defaultPresentation,
      blocks: [{ id: 'b', type: 'grid', chapterId: null, text: '', captureIds: [] }],
    },
  },
  captures: [capture, { ...capture, id: 'failed', number: 2, processing: 'failed', assetIds: ['two'] }],
  chapters: [{ id: 'chapter', title: 'Portraits', description: '', position: 0, coverCaptureId: null }],
  presets: [{ id: 'p', name: 'Before', createdAt: '' }],
  studioPresets: { revision: 's', presets: [{ id: 'sp', name: 'Weddings' }] },
  approvedVersions: [{ captureId: 'capture', revisionId: 'v', approvedAt: '2026-10-03T00:00:00.000Z' }],
  pendingEdits: 1,
  recipients: ['jamie', 'lee'].map((id) => ({
    id,
    name: id,
    email: null,
    revoked: id === 'lee',
    canProof: true,
    canDownload: id === 'lee',
    passwordProtected: false,
    captureIds: null,
    choices: ['capture'],
    expiresAt: '2027-01-01T00:00:00.000Z',
  })),
  rounds: [
    {
      id: 'round',
      recipientId: 'jamie',
      captureIds: ['capture'],
      createdAt: '2026-10-03T00:00:00.000Z',
      notes: [{ captureId: 'capture', text: 'Lighter?', annotations: [{ text: 'here' }] }],
    },
  ],
  orders: ['quoted', 'accepted', 'settled', 'free', 'refunded', 'cancelled'].map((status) => order(status)),
  publication: { id: 'x', status: 'failed', completed: 1, total: 2, error: 'x', failedCaptureId: null },
  ordering: 'chronological',
  approvals: [],
  receipts: [
    { id: 'r', orderId: 'settled', action: 'settle', reference: 'bank', createdAt: '2026-10-03T00:00:00.000Z' },
  ],
} as unknown as Workflow;

const site = {
  revision: 's1',
  url: 'https://x/studio/north',
  inquiries: [],
  site: {
    enabled: false,
    template: 'editorial',
    colours: 'brand',
    coverFocal: 50,
    cover: null,
    sections: [{ id: 'cover', on: true }],
    title: 'North Studio',
    about: '',
    contact: '',
    collections: [],
    packages: [],
    testimonials: [],
    faq: [],
    trustedBy: [],
    booking: true,
    bookingAfter: 'services',
    slug: 'north',
    domain: '',
    seoTitle: '',
    seoDescription: '',
  },
} as never;

const keys = Object.keys(en);
/** Every message on screen and in the names of things: each one is its own key in the test's language. */
const shown = () => {
  const words = [document.body.textContent ?? ''];
  for (const element of document.body.querySelectorAll('*')) {
    for (const name of ['aria-label', 'title', 'placeholder', 'alt']) {
      words.push(element.getAttribute(name) ?? '');
    }
  }
  return new Set([...words.join(' ').matchAll(/⟦(\w+)⟧/g)].map(([, key]) => key));
};
/** Names 2.0 has another word for, or says in another place. Anything else today's pages say must be in 2.0. */
const renamed = {
  // the shoot's pages are four steps: Photos, Client Picks, Edit, Deliver
  frameleaf_photography_section_photos: 'photos',
  frameleaf_photography_section_intake: 'frameleaf_clients2_page_arrange',
  frameleaf_photography_section_workflow: 'frameleaf_clients2_step_picks',
  frameleaf_photography_section_orders: 'frameleaf_photography_flow_deliver',
  // sentences that name those steps
  frameleaf_photography_inspector_hint: 'frameleaf_clients2_inspector_hint',
  frameleaf_photography_orders_lead: 'frameleaf_clients2_deliver_lead',
  // the sidebar's Business group is Money and Your Studio, and a shoot's pages left it
  frameleaf_photography_studio_heading: 'frameleaf_clients2_group_studio',
  frameleaf_photography_pages_for: 'frameleaf_photography_current_shoot',
};

/**
 * Said on another page of 2.0: today's rail names a shoot's pages everywhere and 2.0 in the shoot; the way back from
 * a shoot is "Shoots", and "All shoots" is the filter it always was. How many captures a shoot has is the first line of
 * Add and Arrange, not of each of its pages.
 */
const elsewhere = [
  'frameleaf_photography_section_gallery',
  'frameleaf_photography_section_presentation',
  'frameleaf_photography_shoots_all',
  'frameleaf_photography_capture_count',
  'frameleaf_photography_eligible_proof_count',
];

/** The real choice, as the switch in Settings makes it; the account's save never answers here. */
const setLook = (v2: boolean) => void look.set({ design: v2 ? LookDesign.V2 : LookDesign.Classic });
/** A watermark's preview says that it is on its way; how long that takes is not what these pages are compared for. */
const loading = ['frameleaf_photography_wm_rendering', 'frameleaf_photography_wm_preparing_preview'];
const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 30));
  await waitFor(() => expect(loading.filter((key) => shown().has(key))).toEqual([]), { timeout: 10_000 });
};

/** Walks today's rail and tabs, or 2.0's sidebar and steps, and gathers the messages of each page. */
const walk = async (v2: boolean) => {
  setLook(v2);
  const view = render(PhotographyWorkspace, { onRemoveFromTopBar: vi.fn() });
  await waitFor(() => expect(document.querySelector('.phw-shoot-card')).not.toBeNull());
  await waitFor(() => expect(!!document.querySelector('.fl2-clients')).toBe(v2));
  const pages = new Map([['shoots', shown()]]);
  const open = async (id: string, button: Element) => {
    await fireEvent.click(button);
    await settle();
    // Edit and Deliver are together what Orders and Delivery is today
    pages.set(id, new Set([...(pages.get(id) ?? []), ...shown()]));
  };
  await fireEvent.click(
    [...document.querySelectorAll('.phw-shoot-card')].find((card) => card.textContent?.includes(shoot.name))!,
  );
  await waitFor(() => expect(document.querySelectorAll('.phw-photo')).toHaveLength(2));
  for (const box of document.querySelectorAll<HTMLElement>('.phw-photo-select')) {
    await fireEvent.click(box);
  }
  pages.set('photos', shown());
  if (v2) {
    for (const [index, step] of shootSteps.entries()) {
      await open(step.pages[0].section, document.querySelectorAll('.fl2-cl-steps button')[index]);
      for (const [chip, page] of step.pages.slice(1).entries()) {
        await open(page.section, document.querySelectorAll('.fl2-cl-pages button')[chip + 1]);
      }
    }
  } else {
    for (const [index, { id }] of shootPages.entries()) {
      await open(id, document.querySelectorAll('.phx-project-nav button')[index + 1]);
    }
  }
  // then every page about the business
  const order = v2 ? clientsGroups.flatMap((group) => group.pages).slice(1) : studioPages.map(({ id }) => id);
  const nav = () => [...document.querySelectorAll(v2 ? '.fl2-cl-side nav button' : '.phw-rail nav button')];
  for (const [index, id] of order.entries()) {
    await open(id, nav()[nav().length - order.length + index]);
  }
  view.unmount();
  return pages;
};

describe('Clients in Frameleaf 2.0', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(loadWorkspace).mockResolvedValue({ revision: 'r1', shoots: [shoot, other] });
    vi.mocked(loadPhotos).mockResolvedValue({ photos: [photo('one'), photo('two')], nextCursor: 'more' });
    vi.mocked(loadWorkflowSummaries).mockResolvedValue({
      galleries: [
        {
          shootId: 'shoot',
          published: true,
          submittedRounds: 1,
          invited: 1,
          pendingEdits: 0,
          unpaidOrders: 1,
        } as never,
      ],
    });
    vi.mocked(ratePhoto).mockResolvedValue();
    sdkMock.updateMyPreferences.mockReturnValue(new Promise(() => {}));
    vi.mocked(siteRequest).mockResolvedValue(site);
    vi.mocked(workflowRequest).mockImplementation(() => Promise.resolve(structuredClone(workflow)) as never);
    railSession.reset();
    sdkMock.getAlbumRail.mockResolvedValue({ albums: [] });
    sdkMock.getDevelopStyle.mockResolvedValue({ availableEdits: 50, learnedEdits: null, trainedAt: null });
    sdkMock.getAssetDevelop.mockResolvedValue({ revisions: [] } as never);
  });
  afterEach(() => vi.restoreAllMocks());

  describe('nothing is lost', () => {
    beforeAll(() => addMessages('dev', Object.fromEntries(keys.map((key) => [key, `⟦${key}⟧`]))));

    it("says on each page everything today's page says", async () => {
      const today = await walk(false);
      const v2 = await walk(true);
      expect([...v2.keys()].sort()).toEqual([...today.keys()].sort());
      const lost: Record<string, string[]> = {};
      for (const [page, words] of today) {
        const missing = new Set(words);
        for (const key of [...v2.get(page)!, ...Object.keys(renamed), ...elsewhere]) {
          missing.delete(key);
        }
        if (missing.size > 0) {
          lost[page] = [...missing];
        }
      }
      expect(lost).toEqual({});
      const everywhere = new Set([...v2.values()].flatMap((words) => [...words]));
      expect([...Object.values(renamed), ...elsewhere].filter((key) => !everywhere.has(key))).toEqual([]);
      // the walk really reached the pages, each with its own content
      expect(today.get('website')).toContain('frameleaf_studio_site_template');
      expect(new Set([...today.values()].flatMap((words) => [...words])).size).toBeGreaterThan(250);
    }, 60_000);
  });

  describe('its pages', () => {
    beforeAll(() => addMessages('dev', en));

    it('has every page about the business in exactly one group, and every page of a shoot in a step', () => {
      const grouped = clientsGroups.flatMap(({ pages }) => pages);
      expect([...grouped].sort()).toEqual(['shoots', ...studioPages.map(({ id }) => id)].sort());
      const stepped = shootSteps.flatMap(({ pages }) => pages.map(({ section }) => section));
      expect(new Set(stepped)).toEqual(new Set(['shoots', ...shootPages.map(({ id }) => id)]));
      expect(stepAt('orders', 'edit')?.id).toBe('edit');
      expect(stepAt('orders', 'deliver')?.id).toBe('deliver');
      expect(stepAt('galleries', 'edit')?.id).toBe('picks');
      expect(stepAt('contracts', 'edit')).toBeUndefined();
    });

    it('opens a shoot on its own page, with the name as it was typed, and goes on to what it needs next', async () => {
      setLook(true);
      render(PhotographyWorkspace);
      await fireEvent.click(await screen.findByRole('button', { name: /^Proofing the harbour portraits/ }));
      expect(await screen.findByRole('heading', { level: 1, name: 'the harbour portraits' })).toBeInTheDocument();
      const steps = screen.getByRole('navigation', { name: 'Shoot sections' });
      expect(within(steps).getByRole('button', { name: 'Photos' })).toHaveAttribute('aria-current', 'page');

      // an unpaid order is settled under Deliver
      await fireEvent.click(screen.getByRole('button', { name: /^Next/ }));
      expect(within(steps).getByRole('button', { name: 'Deliver' })).toHaveAttribute('aria-current', 'page');
      const reference = await screen.findByRole('textbox', { name: /^Reference for a payment/ });
      expect(screen.queryByRole('heading', { name: 'Selection rounds' })).toBeNull();

      // Edit and Deliver are one page: what was typed is still there after a look at the other
      await fireEvent.input(reference, { target: { value: 'Transfer 12' } });
      await fireEvent.click(within(steps).getByRole('button', { name: 'Edit' }));
      expect(screen.getByRole('heading', { name: 'Selection rounds' })).toBeInTheDocument();
      expect(screen.queryByRole('textbox', { name: /^Reference for a payment/ })).toBeNull();
      await fireEvent.click(within(steps).getByRole('button', { name: 'Deliver' }));
      expect(screen.getByRole('textbox', { name: /^Reference for a payment/ })).toHaveValue('Transfer 12');
      expect(workflowRequest).toHaveBeenCalledTimes(1);

      await fireEvent.click(screen.getByRole('button', { name: 'Shoots', current: false }));
      expect(await screen.findByRole('heading', { level: 1, name: 'Shoots' })).toBeInTheDocument();
    });

    it('is the only menu on a phone, holds the keyboard while open, and closes on the page chosen (FL-2499)', async () => {
      vi.mocked(matchMedia).mockImplementation(
        (query: string) =>
          ({
            matches: query.includes('max-width: 700px'),
            media: query,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          }) as unknown as MediaQueryList,
      );
      (authManager.preferences as unknown as { clients: object }).clients = { enabled: true };
      setLook(false);
      const view = render(ClientsShellFixture);
      // The classic look has no menu of its own here: the Library's is the one that opens.
      expect(await screen.findByText('Library rail')).toBeInTheDocument();
      setLook(true);
      await waitFor(() => expect(document.querySelector('.fl2-cl-side')).not.toBeNull());
      await waitFor(() => expect(screen.queryByText('Library rail')).toBeNull());

      const button = screen.getByRole('button', { name: 'Main menu' });
      const side = document.querySelector<HTMLElement>('.fl2-cl-side')!;
      expect(within(side).getByRole('link', { name: 'RAW compatibility' })).toBeInTheDocument();
      expect(within(side).getByRole('button', { name: 'Stop using Clients' })).toBeInTheDocument();
      const openMenu = async () => {
        await fireEvent.click(button);
        await waitFor(() => expect(side).toHaveClass('is-open'));
        await waitFor(() => expect(side).toContainElement(document.activeElement as HTMLElement));
      };

      await openMenu();
      // Tab past the last control comes back to the first.
      const first = document.activeElement;
      side.querySelector<HTMLElement>('[data-focus-trap="end"]')!.focus();
      expect(document.activeElement).toBe(first);
      await fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      expect(side).not.toHaveClass('is-open');
      expect(button).toHaveFocus();

      await openMenu();
      await fireEvent.click(within(side).getByRole('button', { name: 'Bookings' }));
      expect(await screen.findByRole('heading', { level: 1, name: 'Bookings' })).toBeInTheDocument();
      expect(side).not.toHaveClass('is-open');
      view.unmount();
    });

    it('opens another shoot from the name, on the same step', async () => {
      setLook(true);
      render(PhotographyWorkspace, { initialShoot: 'shoot', initialSection: 'galleries' });
      const chips = await screen.findByRole('group', { name: 'Client picks' });
      const picker = screen.getByRole('combobox', { name: 'Current shoot' });
      expect(within(chips).getByRole('button', { name: 'Gallery' })).toHaveAttribute('aria-pressed', 'true');
      await fireEvent.change(picker, { target: { value: 'other' } });
      expect(await screen.findByRole('heading', { level: 1, name: 'Winter wedding' })).toBeInTheDocument();
      expect(within(chips).getByRole('button', { name: 'Gallery' })).toHaveAttribute('aria-pressed', 'true');
    });

    it('says when there is nothing to preview yet, and forgets it on the next page', async () => {
      setLook(true);
      vi.spyOn(globalThis, 'open').mockReturnValue(null);
      vi.mocked(galleryPreviewSession).mockRejectedValue(Object.assign(new Error('nothing'), { status: 409 }));
      render(PhotographyWorkspace, { initialShoot: 'shoot' });
      await fireEvent.click(await screen.findByRole('button', { name: 'Client preview' }));
      expect(await screen.findByText(/^Publish the proofs in Gallery first/)).toBeInTheDocument();
      await fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
      expect(screen.queryByText(/^Publish the proofs in Gallery first/)).toBeNull();
    });

    it('keeps a preview message with its shoot, and leads from it to the Gallery', async () => {
      setLook(true);
      vi.spyOn(globalThis, 'open').mockReturnValue(null);
      vi.mocked(galleryPreviewSession).mockRejectedValue(Object.assign(new Error('nothing'), { status: 409 }));
      render(PhotographyWorkspace, { initialShoot: 'shoot' });
      await fireEvent.click(await screen.findByRole('button', { name: 'Client preview' }));
      await screen.findByText(/^Publish the proofs in Gallery first/);
      await fireEvent.click(screen.getByRole('button', { name: 'Shoots', current: false }));
      await fireEvent.click(await screen.findByRole('button', { name: /^Imported Winter wedding/ }));
      expect(await screen.findByRole('heading', { level: 1, name: 'Winter wedding' })).toBeInTheDocument();
      expect(screen.queryByText(/^Publish the proofs in Gallery first/)).toBeNull();

      await fireEvent.click(screen.getByRole('button', { name: 'Client preview' }));
      await screen.findByText(/^Publish the proofs in Gallery first/);
      await fireEvent.click(screen.getByRole('button', { name: 'Gallery' }));
      expect(await screen.findByRole('heading', { name: 'Gallery settings' })).toBeInTheDocument();
    });

    it('does not guess what a shoot needs next when that could not be read', async () => {
      setLook(true);
      vi.mocked(loadWorkflowSummaries).mockRejectedValue(new Error('offline'));
      render(PhotographyWorkspace, { initialShoot: 'shoot' });
      await screen.findByRole('heading', { level: 1, name: 'the harbour portraits' });
      expect(screen.queryByRole('button', { name: /^Next/ })).toBeNull();
    });

    it('gives each page its address, and follows one that is opened from outside', async () => {
      setLook(true);
      const { rerender } = render(PhotographyWorkspace);
      await fireEvent.click(await screen.findByRole('button', { name: /^Proofing the harbour portraits/ }));
      const opened = (address: string) =>
        waitFor(() => expect(goto).toHaveBeenLastCalledWith(address, { reset: false, replace: false }));
      await opened('/photography?shoot=shoot');
      await fireEvent.click(screen.getByRole('button', { name: 'Deliver' }));
      await opened('/photography?shoot=shoot&section=deliver');
      await fireEvent.click(screen.getByRole('button', { name: 'Invoices' }));
      await opened('/photography?section=invoices');
      vi.mocked(goto).mockClear();

      // Back: the page follows, and writes no address of its own
      await rerender({ initialShoot: 'shoot', initialSection: 'orders', initialPart: 'edit' });
      expect(await screen.findByRole('heading', { name: 'Selection rounds' })).toBeInTheDocument();
      await rerender({ initialShoot: undefined, initialSection: 'shoots', initialPart: undefined });
      expect(await screen.findByRole('heading', { level: 1, name: 'Shoots' })).toBeInTheDocument();
      await settle();
      expect(goto).not.toHaveBeenCalled();
    });

    it("leaves the address alone in today's look", async () => {
      setLook(false);
      render(PhotographyWorkspace);
      await fireEvent.click(await screen.findByRole('button', { name: /^Proofing the harbour portraits/ }));
      await settle();
      expect(goto).not.toHaveBeenCalled();
    });

    describe('while a gallery is being prepared', () => {
      const at = (status: string) => ({ ...workflow, publication: { ...workflow.publication, status } }) as Workflow;
      const summaries = () => vi.mocked(loadWorkflowSummaries).mock.calls.length;
      const reads = () => vi.mocked(workflowRequest).mock.calls.length;
      beforeEach(() => {
        setLook(true);
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      });
      afterEach(() => void vi.useRealTimers());

      it('follows it to the end, once, and what was typed meanwhile can be saved', async () => {
        vi.mocked(workflowRequest).mockResolvedValue(at('rendering'));
        render(PhotographyWorkspace, { initialShoot: 'shoot', initialSection: 'galleries' });
        const limit = await screen.findByRole('spinbutton', { name: 'Selection limit' });
        await fireEvent.change(limit, { target: { value: '33' } });
        const before = summaries();
        vi.mocked(workflowRequest).mockResolvedValue(at('ready'));
        vi.advanceTimersByTime(5000);
        await waitFor(() => expect(summaries()).toBe(before + 1));
        const asked = reads();
        vi.advanceTimersByTime(30_000);
        await settle();
        expect(reads()).toBe(asked);
        expect(summaries()).toBe(before + 1);
        expect(limit).toHaveValue(33);

        // the server keeps the revision while it prepares, so this is no change from elsewhere
        await fireEvent.click(screen.getByRole('button', { name: 'Save gallery settings' }));
        expect(workflowRequest).toHaveBeenLastCalledWith('shoot', '/config', 'PUT', {
          expectedRevision: 'r',
          config: expect.objectContaining({ maxSelections: 33 }),
        });
      });

      it('leaves a change from another window to be noticed when saving', async () => {
        vi.mocked(workflowRequest).mockResolvedValue(at('rendering'));
        render(PhotographyWorkspace, { initialShoot: 'shoot', initialSection: 'galleries' });
        const limit = await screen.findByRole('spinbutton', { name: 'Selection limit' });
        await fireEvent.change(limit, { target: { value: '33' } });
        const before = summaries();
        vi.mocked(workflowRequest).mockResolvedValue({ ...at('ready'), revision: 'from elsewhere' });
        vi.advanceTimersByTime(5000);
        await waitFor(() => expect(summaries()).toBe(before + 1));
        await fireEvent.click(screen.getByRole('button', { name: 'Save gallery settings' }));
        expect(workflowRequest).toHaveBeenLastCalledWith(
          'shoot',
          '/config',
          'PUT',
          expect.objectContaining({ expectedRevision: 'r' }),
        );
      });

      it('stops when preparing failed, and when the page closes', async () => {
        vi.mocked(workflowRequest).mockResolvedValue(at('queued'));
        const { unmount } = render(PhotographyWorkspace, { initialShoot: 'shoot', initialSection: 'galleries' });
        await screen.findByRole('spinbutton', { name: 'Selection limit' });
        const before = summaries();
        vi.mocked(workflowRequest).mockResolvedValue(at('failed'));
        vi.advanceTimersByTime(5000);
        await waitFor(() => expect(summaries()).toBe(before + 1));
        let asked = reads();
        vi.advanceTimersByTime(30_000);
        expect(reads()).toBe(asked);
        unmount();

        vi.mocked(workflowRequest).mockResolvedValue(at('queued'));
        const again = render(PhotographyWorkspace, { initialShoot: 'shoot', initialSection: 'galleries' });
        await screen.findByRole('spinbutton', { name: 'Selection limit' });
        again.unmount();
        asked = reads();
        vi.advanceTimersByTime(30_000);
        expect(reads()).toBe(asked);
      });
    });

    it('names sections with capitals in English 2.0 only', async () => {
      addMessages('en', en);
      await locale.set('en');
      try {
        setLook(true);
        const { unmount } = render(PhotographyWorkspace, { initialShoot: 'shoot', initialSection: 'orders' });
        expect(await screen.findByRole('heading', { name: 'Selection Rounds' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Client Picks' })).toBeInTheDocument();
        unmount();
        setLook(false);
        render(PhotographyWorkspace, { initialShoot: 'shoot', initialSection: 'orders' });
        expect(await screen.findByRole('heading', { name: 'Selection rounds' })).toBeInTheDocument();
      } finally {
        await locale.set('dev');
      }
    });

    it('stays on the same page, with what was typed, when the look changes', async () => {
      setLook(false);
      render(PhotographyWorkspace, { initialShoot: 'shoot', initialSection: 'galleries' });
      await fireEvent.input(await screen.findByRole('textbox', { name: 'Recipient name' }), {
        target: { value: 'Nora' },
      });
      expect(document.querySelector('.fl2-clients')).toBeNull();
      setLook(true);
      await waitFor(() => expect(document.querySelector('.fl2-clients')).not.toBeNull());
      expect(screen.getByRole('textbox', { name: 'Recipient name' })).toHaveValue('Nora');
    });
  });
});
