import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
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
  workflowRequest,
  type Workflow,
} from '$lib/frameleaf/photography/workflow-api';
import { railSession } from '$lib/frameleaf/rail-session.svelte';
import PhotographyWorkspace from '../PhotographyWorkspace.svelte';

vi.mock('$app/navigation', () => ({ beforeNavigate: vi.fn(), goto: vi.fn() }));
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
  siteRequest: vi.fn(() => new Promise(() => {})),
  workflowRequest: vi.fn(),
}));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({ featureFlagsManager: { value: { prints: true } } }));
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
  // the sidebar's Business group is Money and Your Studio, and a shoot's pages left it
  frameleaf_photography_studio_heading: 'frameleaf_clients2_group_studio',
  frameleaf_photography_pages_for: 'frameleaf_photography_current_shoot',
};

const setLook = (v2: boolean) => vi.spyOn(look, 'isV2', 'get').mockReturnValue(v2);
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

/** Walks today's rail and tabs, or 2.0's sidebar and steps, and gathers every message on every page of a shoot. */
const walk = async (v2: boolean) => {
  setLook(v2);
  const view = render(PhotographyWorkspace, { onRemoveFromTopBar: vi.fn() });
  await waitFor(() => expect(document.querySelector('.phw-shoot-card')).not.toBeNull());
  await waitFor(() => expect(!!document.querySelector('.fl2-clients')).toBe(v2));
  const all = shown();
  const add = () => {
    for (const key of shown()) {
      all.add(key);
    }
  };
  await fireEvent.click(
    [...document.querySelectorAll('.phw-shoot-card')].find((card) => card.textContent?.includes(shoot.name))!,
  );
  await waitFor(() => expect(document.querySelectorAll('.phw-photo')).toHaveLength(2));
  for (const box of document.querySelectorAll<HTMLElement>('.phw-photo-select')) {
    await fireEvent.click(box);
  }
  add();
  const open = async (button: Element) => {
    await fireEvent.click(button);
    await settle();
    add();
  };
  if (v2) {
    for (const step of shootSteps.keys()) {
      await open(document.querySelectorAll('.fl2-cl-steps button')[step]);
      for (const page of document.querySelectorAll('.fl2-cl-pages button').keys()) {
        await open(document.querySelectorAll('.fl2-cl-pages button')[page]);
      }
    }
  } else {
    for (const index of shootPages.keys()) {
      await open(document.querySelectorAll('.phx-project-nav button')[index + 1]);
    }
  }
  // then every page about the business: today's rail has them after the shoots and the shoot's pages
  const pages = v2 ? '.fl2-cl-side nav button' : '.phw-rail nav button';
  const first = v2 ? 1 : document.querySelectorAll(pages).length - studioPages.length;
  for (let index = first; index < document.querySelectorAll(pages).length; index++) {
    await open(document.querySelectorAll(pages)[index]);
  }
  view.unmount();
  return all;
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
    vi.mocked(workflowRequest).mockImplementation(() => Promise.resolve(structuredClone(workflow)) as never);
    railSession.reset();
    sdkMock.getAlbumRail.mockResolvedValue({ albums: [] });
    sdkMock.getDevelopStyle.mockResolvedValue({ availableEdits: 50, learnedEdits: null, trainedAt: null });
    sdkMock.getAssetDevelop.mockResolvedValue({ revisions: [] } as never);
  });
  afterEach(() => vi.restoreAllMocks());

  describe('nothing is lost', () => {
    beforeAll(() => addMessages('dev', Object.fromEntries(keys.map((key) => [key, `⟦${key}⟧`]))));

    it("says everything today's pages say", async () => {
      const today = await walk(false);
      const v2 = await walk(true);
      // the walk really reached the pages: each has far more messages than its frame
      expect(today.size).toBeGreaterThan(200);
      const inV2 = new Set([...v2, ...Object.keys(renamed)]);
      expect([...today].filter((key) => !inV2.has(key))).toEqual([]);
      for (const key of Object.values(renamed)) {
        expect(v2).toContain(key);
      }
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
      expect(await screen.findByText(/^Publish the proofs in Galleries first/)).toBeInTheDocument();
      await fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
      expect(screen.queryByText(/^Publish the proofs in Galleries first/)).toBeNull();
    });

    it('stays on the same page, with what was typed, when the look changes', async () => {
      const v2 = setLook(false);
      render(PhotographyWorkspace, { initialShoot: 'shoot', initialSection: 'galleries' });
      await fireEvent.input(await screen.findByRole('textbox', { name: 'Recipient name' }), {
        target: { value: 'Nora' },
      });
      v2.mockReturnValue(true);
      expect(screen.getByRole('textbox', { name: 'Recipient name' })).toHaveValue('Nora');
    });
  });
});
