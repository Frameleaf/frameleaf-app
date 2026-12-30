import { render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { addMessages } from 'svelte-i18n';
import en from '$i18n/en.json';
import { PhotographyError } from '$lib/frameleaf/photography/errors';
import {
  galleryRequest,
  searchGallerySelfie,
  galleryMedia,
  galleryFile,
  openGallerySession,
  defaultPresentation,
  type GuestGallery,
} from '$lib/frameleaf/photography/workflow-api';
import { galleryPrintsApi, type GalleryPrintProducts } from '$lib/frameleaf/prints/api';
import PhotographyClient from './PhotographyClient.svelte';

vi.mock('$lib/frameleaf/photography/workflow-api', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/photography/workflow-api')>()),
  galleryRequest: vi.fn(),
  searchGallerySelfie: vi.fn(),
  galleryMedia: vi.fn(),
  galleryFile: vi.fn(),
  openGallerySession: vi.fn(),
}));
vi.mock('$lib/frameleaf/prints/api', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/prints/api')>()),
  galleryPrintsApi: { products: vi.fn(), createOrder: vi.fn() },
}));
const flags = vi.hoisted(() => ({ prints: true }));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({ featureFlagsManager: { value: flags } }));
const view: GuestGallery = {
  revision: 'loaded',
  title: 'The wedding collection',
  mode: 'select-before-editing',
  checkoutAvailable: false,
  chapters: [],
  photos: [
    {
      id: 'capture',
      number: 7,
      chapterId: null,
      status: 'selected',
      previewUrl: '/never-direct',
      thumbnailUrl: '/never-direct',
      canDownload: false,
      approvalRevisionId: null,
      blockedReason: 'order',
    },
  ],
  recipient: { id: 'recipient', name: 'Jamie', canDownload: false },
  choices: [],
  notes: [],
  rounds: [],
  orders: [],
  publication: { id: 'published', status: 'ready', completed: 1, total: 1, error: null },
  presentation: defaultPresentation,
  pricing: {
    currency: 'CAD',
    includedCount: 1,
    additionalPrice: 2500,
    collectionPrice: null,
    bundles: [],
    terms: 'Studio terms',
    selectionDeadline: null,
  },
  brand: {
    name: 'North Studio',
    tagline: 'Portraits & weddings',
    email: '',
    phone: '',
    color: '#577059',
    background: '#f5f3ed',
    textColor: '#263329',
    font: 'editorial',
    logoUrl: null,
  },
};
beforeAll(() => addMessages('dev', en));
/** Coming back to the tab reloads the gallery (the page has no Refresh button, as in the prototype). */
const returnToTab = () => document.dispatchEvent(new Event('visibilitychange'));
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(galleryRequest).mockReset();
  vi.mocked(galleryFile).mockReset();
  vi.mocked(galleryMedia).mockReset();
  sessionStorage.clear();
  history.replaceState(null, '', '/photography/gallery/shoot');
  sessionStorage.setItem(
    'photography-gallery:shoot',
    JSON.stringify({ session: 'scoped', expiresAt: new Date(Date.now() + 60_000).toISOString() }),
  );
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:protected-pixels');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  vi.mocked(galleryMedia).mockResolvedValue(new Blob(['jpeg'], { type: 'image/jpeg' }));
  vi.mocked(galleryRequest).mockResolvedValue(structuredClone(view));
  vi.mocked(galleryPrintsApi.products).mockRejectedValue(new Error('not offered'));
});
it('saves the actual scoped capture choices and current server revision without exposing a source URL', async () => {
  render(PhotographyClient, { galleryId: 'shoot' });
  await screen.findByText('The wedding collection');
  await fireEvent.click(screen.getByRole('button', { name: 'Add photo 7 to favourites' }));
  // no Save button to find: the favourite saves by itself a moment later, with a quiet status
  expect(screen.queryByRole('button', { name: /Save/ })).toBeNull();
  expect(screen.getByText('Saving…')).toBeInTheDocument();
  await waitFor(
    () =>
      expect(galleryRequest).toHaveBeenCalledWith('shoot', 'scoped', '/choices', 'PUT', {
        expectedRevision: 'loaded',
        captureIds: ['capture'],
        notes: [],
      }),
    { timeout: 3000 },
  );
  expect(await screen.findByText('Saved')).toBeInTheDocument();
  expect(document.querySelector('img[src="/never-direct"]')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Download' })).toBeNull();
  expect(galleryMedia).toHaveBeenCalledWith('shoot', 'capture', 'preview', 'scoped');
});
it('saves at once in a request that outlives the page when the tab is hidden with unsaved choices', async () => {
  render(PhotographyClient, { galleryId: 'shoot' });
  await screen.findByText('The wedding collection');
  await fireEvent.click(screen.getByRole('button', { name: 'Add photo 7 to favourites' }));
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  try {
    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() =>
      expect(galleryRequest).toHaveBeenCalledWith(
        'shoot',
        'scoped',
        '/choices',
        'PUT',
        { expectedRevision: 'loaded', captureIds: ['capture'], notes: [] },
        { keepalive: true },
      ),
    );
  } finally {
    visibility.mockRestore();
  }
});
it('drops protected images and the stored session when the server revokes access', async () => {
  render(PhotographyClient, { galleryId: 'shoot' });
  await screen.findByRole('img', { name: 'Photo 7' });
  vi.mocked(galleryRequest).mockRejectedValueOnce(
    Object.assign(new Error('Gallery access has ended.'), { status: 403 }),
  );
  returnToTab();
  await screen.findByRole('alert');
  expect(screen.queryByRole('img', { name: 'Photo 7' })).toBeNull();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:protected-pixels');
  expect(sessionStorage.getItem('photography-gallery:shoot')).toBeNull();
});
it('keeps the session and the saved favourites when the deadline refuses a late favourite (FL-1769)', async () => {
  render(PhotographyClient, { galleryId: 'shoot' });
  await screen.findByRole('img', { name: 'Photo 7' });
  vi.mocked(galleryRequest).mockRejectedValueOnce(new PhotographyError('selection_closed', 409));
  await fireEvent.click(screen.getByRole('button', { name: 'Add photo 7 to favourites' }));
  // the refused favourite is taken back and the saved ones are sent again; access stays open
  await waitFor(
    () =>
      expect(galleryRequest).toHaveBeenLastCalledWith('shoot', 'scoped', '/choices', 'PUT', {
        expectedRevision: 'loaded',
        captureIds: [],
        notes: [],
      }),
    { timeout: 3000 },
  );
  expect(await screen.findByRole('alert')).toHaveTextContent(en.frameleaf_photography_error_collection_changed);
  expect(screen.getByRole('img', { name: 'Photo 7' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Add photo 7 to favourites' })).toBeInTheDocument();
  expect(sessionStorage.getItem('photography-gallery:shoot')).not.toBeNull();
});
it('opens an invitation without a password step when the gallery has no password', async () => {
  history.replaceState(null, '', '/photography/gallery/shoot#invitation=token');
  vi.mocked(openGallerySession).mockResolvedValue({
    session: 'fresh',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  render(PhotographyClient, { galleryId: 'shoot' });
  expect(await screen.findByText('The wedding collection')).toBeInTheDocument();
  expect(openGallerySession).toHaveBeenCalledWith('shoot', 'token', '');
  expect(screen.queryByLabelText('Gallery password')).toBeNull();
  expect(galleryRequest).toHaveBeenCalledWith('shoot', 'fresh');
  // the studio's header and the cover the prototype shows
  expect(screen.getByRole('link', { name: 'Gallery' })).toBeInTheDocument();
  expect(screen.getByText('Your private gallery')).toBeInTheDocument();
  expect(location.hash).toBe('');
});
it('asks for the password only when the gallery answers that it needs one', async () => {
  history.replaceState(null, '', '/photography/gallery/shoot#invitation=token');
  vi.mocked(openGallerySession)
    .mockResolvedValueOnce({ passwordRequired: true, brand: view.brand })
    .mockResolvedValueOnce({ session: 'fresh', expiresAt: new Date(Date.now() + 60_000).toISOString() });
  render(PhotographyClient, { galleryId: 'shoot' });
  const field = await screen.findByLabelText('Gallery password');
  // the entrance already carries the studio's name
  expect(screen.getByRole('link', { name: 'North Studio' })).toBeInTheDocument();
  await fireEvent.input(field, { target: { value: 'cedar-light' } });
  await fireEvent.click(screen.getByRole('button', { name: 'Open gallery' }));
  expect(await screen.findByText('The wedding collection')).toBeInTheDocument();
  expect(openGallerySession).toHaveBeenLastCalledWith('shoot', 'token', 'cedar-light');
});
it('shows the bundles, the full collection, when to pay and when the photographs are ready', async () => {
  const pricing = {
    ...view.pricing,
    bundles: [{ count: 10, price: 15_000 }],
    collectionPrice: 40_000,
    paymentTiming: 'before-editing' as const,
    turnaroundDays: 14,
  };
  vi.mocked(galleryRequest).mockResolvedValue({ ...structuredClone(view), pricing });
  const { unmount } = render(PhotographyClient, { galleryId: 'shoot' });
  expect(await screen.findByText('10 photo bundle · CA$150.00')).toBeInTheDocument();
  expect(screen.getByText('Full collection · CA$400.00')).toBeInTheDocument();
  expect(screen.getByText('Payment before editing')).toBeInTheDocument();
  expect(screen.getByText('Ready within 14 days of your order')).toBeInTheDocument();
  expect(document.querySelectorAll('.pc-package-lines li')).toHaveLength(4);
  unmount();
  // nothing to pay and no days given: neither is mentioned
  vi.mocked(galleryRequest).mockResolvedValue({
    ...structuredClone(view),
    pricing: { ...view.pricing, additionalPrice: 0, paymentTiming: 'before-editing', turnaroundDays: 0 },
  });
  render(PhotographyClient, { galleryId: 'shoot' });
  await screen.findByText('The wedding collection');
  expect(document.querySelector('.pc-package-lines')).toBeNull();
});
it.each([
  ['a gallery published before clients could read them', {}, 'sell-by-photo'],
  ['finished photographs', { paymentTiming: 'after-approval', turnaroundDays: 14 }, 'edited-delivery'],
] as const)('says nothing about bundles, payment or days for %s', async (_, terms, mode) => {
  const pricing = { ...view.pricing, bundles: [{ count: 10, price: 15_000 }], collectionPrice: 40_000, ...terms };
  vi.mocked(galleryRequest).mockResolvedValue({ ...structuredClone(view), mode, pricing });
  render(PhotographyClient, { galleryId: 'shoot' });
  await screen.findByText('The wedding collection');
  expect(document.querySelector('.pc-package-lines')).toBeNull();
  expect(screen.queryByText(/photo bundle|Full collection|Payment |Ready within/)).toBeNull();
});
it('requires acceptance of the quoted amount and terms before offering payment', async () => {
  const order = {
    id: 'order',
    recipientId: 'recipient',
    roundId: 'round',
    captureIds: ['capture'],
    status: 'quoted',
    currency: 'CAD',
    total: 2500,
    terms: 'Confirmed price',
    paymentTiming: 'before-editing',
    createdAt: new Date().toISOString(),
    acceptedAt: null,
    readyCount: 0,
    editingBlocked: true,
    items: [],
    pricing: { includedCount: 0, additionalPrice: 2500, collectionPrice: null, bundles: [], option: 'package' },
  };
  vi.mocked(galleryRequest).mockResolvedValueOnce({ ...structuredClone(view), orders: [order] });
  render(PhotographyClient, { galleryId: 'shoot' });
  const accept = await screen.findByRole('button', { name: 'Accept order & terms' });
  expect(screen.queryByRole('button', { name: 'Pay securely' })).toBeNull();
  await fireEvent.click(accept);
  await waitFor(() =>
    expect(galleryRequest).toHaveBeenCalledWith('shoot', 'scoped', '/orders/order/accept', 'POST', {
      expectedRevision: 'loaded',
    }),
  );
});

it('retains existing image annotations when saving a changed selection', async () => {
  const annotation = { x: 0.2, y: 0.3, width: 0.25, height: 0.2, text: 'Soften this area' };
  vi.mocked(galleryRequest).mockResolvedValueOnce({
    ...structuredClone(view),
    notes: [{ captureId: 'capture', text: 'Warm finish', annotations: [annotation] }],
  });
  render(PhotographyClient, { galleryId: 'shoot' });
  await screen.findByText('The wedding collection');
  await fireEvent.click(screen.getByRole('button', { name: 'Add photo 7 to favourites' }));
  await waitFor(
    () =>
      expect(galleryRequest).toHaveBeenCalledWith('shoot', 'scoped', '/choices', 'PUT', {
        expectedRevision: 'loaded',
        captureIds: ['capture'],
        notes: [{ captureId: 'capture', text: 'Warm finish', annotations: [annotation] }],
      }),
    { timeout: 3000 },
  );
});
it('requests only the exact entitled selected outputs in a ZIP', async () => {
  const output = (id: string, kind: 'print' | 'web', canDownload: boolean) => ({
    id,
    label: kind,
    kind,
    revisionId: 'approved',
    approved: true,
    clientApprovalRequired: false,
    ready: true,
    renderStatus: 'ready' as const,
    branded: false,
    exportSpec: { format: 'jpeg' as const, quality: 90 as const, maxEdge: kind === 'print' ? 65_535 : 2048 },
    url: '/not-used',
    approvalPreviewUrl: null,
    canDownload,
    blockedReason: canDownload ? null : ('payment' as const),
  });
  const configured = {
    ...structuredClone(view),
    photos: [
      {
        ...view.photos[0],
        canDownload: true,
        outputs: [output('print-id', 'print', true), output('web-id', 'web', true), output('blocked-id', 'web', false)],
      },
    ],
  };
  vi.mocked(galleryRequest)
    .mockResolvedValueOnce(configured)
    .mockResolvedValueOnce({ id: 'zip-id' } as never);
  vi.mocked(galleryFile).mockResolvedValue(new Blob(['zip'], { type: 'application/zip' }));
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  render(PhotographyClient, { galleryId: 'shoot' });
  await screen.findByText('Choose your files');
  const sizes = screen.getAllByRole('checkbox');
  const web = sizes.find((element) => element.parentElement?.textContent?.includes('2048px'))!;
  await fireEvent.click(web);
  await fireEvent.click(screen.getByRole('button', { name: 'Download selected files' }));
  await waitFor(() =>
    expect(galleryRequest).toHaveBeenCalledWith('shoot', 'scoped', '/zip', 'POST', {
      outputs: [
        { captureId: 'capture', outputId: 'print-id' },
        { captureId: 'capture', outputId: 'web-id' },
      ],
    }),
  );
  expect(galleryFile).toHaveBeenCalledWith('shoot', 'scoped', '/zip/zip-id', true);
  expect(screen.queryByText('blocked-id')).toBeNull();

  const print = sizes.find((element) => element.parentElement?.textContent?.includes('Full resolution'))!;
  await fireEvent.click(web);
  await fireEvent.click(print);
  expect(screen.getByRole('button', { name: 'Download selected files' })).toBeDisabled();
  expect(web).not.toBeChecked();
  expect(print).not.toBeChecked();
  await fireEvent.click(web);
  vi.mocked(galleryRequest).mockResolvedValueOnce({ id: 'web-only' } as never);
  await fireEvent.click(screen.getByRole('button', { name: 'Download selected files' }));
  await waitFor(() =>
    expect(galleryRequest).toHaveBeenLastCalledWith('shoot', 'scoped', '/zip', 'POST', {
      outputs: [{ captureId: 'capture', outputId: 'web-id' }],
    }),
  );
  expect(web).toBeChecked();
  expect(print).not.toBeChecked();
  expect(galleryFile).toHaveBeenLastCalledWith('shoot', 'scoped', '/zip/web-only', true);
});

it('replaces cached proofs only when the live published generation changes', async () => {
  const old = { ...structuredClone(view), publishedGenerationId: 'live-old' };
  const pending = { ...old, publication: { ...old.publication!, id: 'pending-new', status: 'pending' as const } };
  const ready = {
    ...pending,
    publishedGenerationId: 'live-new',
    publication: { ...pending.publication, status: 'ready' as const },
  };
  vi.mocked(galleryRequest).mockResolvedValueOnce(old).mockResolvedValueOnce(pending).mockResolvedValueOnce(ready);
  render(PhotographyClient, { galleryId: 'shoot' });
  await screen.findByRole('img', { name: 'Photo 7' });
  await waitFor(() => expect(galleryMedia).toHaveBeenCalledTimes(2));
  returnToTab();
  await waitFor(() => expect(galleryRequest).toHaveBeenCalledTimes(2));
  await tick();
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  expect(galleryMedia).toHaveBeenCalledTimes(2);
  returnToTab();
  await waitFor(() => expect(galleryMedia).toHaveBeenCalledTimes(4));
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:protected-pixels');
});

it('keeps an exact historical preview when an earlier ordinary preview finishes late', async () => {
  let finishOrdinary!: (blob: Blob) => void;
  const ordinary = new Promise<Blob>((resolve) => {
    finishOrdinary = resolve;
  });
  const configured = structuredClone(view);
  configured.presentation = { ...configured.presentation, coverTreatment: 'quiet' };
  configured.photos[0].outputs = [
    {
      id: 'old-edit',
      label: 'Earlier edit',
      kind: 'print',
      revisionId: 'old-revision',
      approved: false,
      clientApprovalRequired: true,
      ready: false,
      renderStatus: 'awaiting-approval',
      branded: false,
      exportSpec: { format: 'jpeg', quality: 90, maxEdge: 65_535 },
      url: '/not-used',
      approvalPreviewUrl: '/protected-exact-preview',
      canDownload: false,
      blockedReason: 'approval',
    },
  ];
  vi.mocked(galleryRequest).mockResolvedValue(configured);
  vi.mocked(galleryMedia).mockImplementation(async (_gallery, _capture, kind) =>
    kind === 'preview' ? ordinary : new Blob(['thumb']),
  );
  const historical = new Blob(['old-edit'], { type: 'image/jpeg' });
  vi.mocked(galleryFile).mockResolvedValue(historical);
  vi.mocked(URL.createObjectURL).mockImplementation((blob) =>
    blob === historical ? 'blob:historical' : 'blob:ordinary',
  );
  render(PhotographyClient, { galleryId: 'shoot' });
  await fireEvent.click(await screen.findByRole('button', { name: 'View photo 7' }));
  await fireEvent.click(await screen.findByRole('button', { name: 'Review Earlier edit' }));
  const dialog = screen.getByRole('dialog');
  await waitFor(() =>
    expect(within(dialog).getByRole('img', { name: 'Photo 7' }).getAttribute('src')).toBe('blob:historical'),
  );
  finishOrdinary(new Blob(['ordinary'], { type: 'image/jpeg' }));
  await tick();
  expect(within(dialog).getByRole('img', { name: 'Photo 7' }).getAttribute('src')).toBe('blob:historical');
});

it('uses the saved explicit block order across pagination and keeps filtered-empty blocks empty', async () => {
  const configured = structuredClone(view);
  configured.photos = Array.from({ length: 100 }, (_, index) => ({
    ...view.photos[0],
    id: `capture-${index + 1}`,
    number: index + 1,
  }));
  configured.presentation = {
    ...configured.presentation,
    coverTreatment: 'quiet',
    blocks: [
      {
        id: 'pair',
        type: 'pair',
        chapterId: null,
        selection: 'explicit',
        captureIds: ['capture-100', 'capture-3'],
        text: '',
      },
      { id: 'empty', type: 'grid', chapterId: null, selection: 'explicit', captureIds: [], text: '' },
    ],
  };
  vi.mocked(galleryRequest).mockResolvedValue(configured);
  render(PhotographyClient, { galleryId: 'shoot' });
  await screen.findByRole('button', { name: 'View photo 100' });
  expect(
    screen.getAllByRole('button', { name: /^View photo/ }).map((button) => button.getAttribute('aria-label')),
  ).toEqual(['View photo 100', 'View photo 3']);
  await waitFor(() => expect(galleryMedia).toHaveBeenCalledWith('shoot', 'capture-100', 'thumbnail', 'scoped'));
});

// The first render builds 1500 output checkboxes (~1.3 s locally), so loaded CI runners exceed the 5 s default.
// A second ZIP part needs more than 1000 files, so the workload cannot shrink.
const largeGalleryTimeout = 20_000;

it.each([false, true])(
  'offers explicit bounded ZIP parts for 1500 photographs (outputs: %s)',
  async (outputs) => {
    const configured = structuredClone(view);
    configured.photos = Array.from({ length: 1500 }, (_, index) => ({
      ...view.photos[0],
      id: `capture-${index}`,
      number: index + 1,
      canDownload: true,
      ...(outputs && {
        outputs: [
          {
            id: `output-${index}`,
            label: 'Print',
            kind: 'print' as const,
            revisionId: 'approved',
            approved: true,
            clientApprovalRequired: false,
            ready: true,
            renderStatus: 'ready' as const,
            branded: false,
            exportSpec: { format: 'jpeg' as const, quality: 90 as const, maxEdge: 65_535 },
            url: '/not-used',
            approvalPreviewUrl: null,
            canDownload: true,
            blockedReason: null,
          },
        ],
      }),
    }));
    vi.mocked(galleryRequest)
      .mockResolvedValueOnce(configured)
      .mockResolvedValueOnce({ id: 'part-two' } as never);
    vi.mocked(galleryFile).mockResolvedValue(new Blob(['zip'], { type: 'application/zip' }));
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    render(PhotographyClient, { galleryId: 'shoot' });
    await fireEvent.click(
      await screen.findByRole('button', { name: 'Download part 2 (500 files)' }, { timeout: largeGalleryTimeout }),
    );
    await waitFor(() =>
      expect(galleryRequest).toHaveBeenCalledWith(
        'shoot',
        'scoped',
        '/zip',
        'POST',
        outputs
          ? {
              outputs: configured.photos
                .slice(1000)
                .map((photo) => ({ captureId: photo.id, outputId: photo.outputs![0].id })),
            }
          : { captureIds: configured.photos.slice(1000).map((photo) => photo.id) },
      ),
    );
    expect(galleryFile).toHaveBeenCalledWith('shoot', 'scoped', '/zip/part-two', true);
  },
  largeGalleryTimeout,
);
it('loads both comparison previews together and drops a reply for an earlier comparison', async () => {
  const second = { ...view.photos[0], id: 'second', number: 8 };
  vi.mocked(galleryRequest).mockResolvedValue({ ...structuredClone(view), photos: [view.photos[0], second] });
  render(PhotographyClient, { galleryId: 'shoot' });
  await screen.findByText('The wedding collection');
  const pending: ((blob: Blob) => void)[] = [];
  vi.mocked(galleryMedia).mockImplementation((_gallery, _id, kind) =>
    kind === 'preview'
      ? new Promise((resolve) => {
          pending.push(resolve);
        })
      : Promise.resolve(new Blob(['jpeg'], { type: 'image/jpeg' })),
  );
  await fireEvent.click(screen.getByRole('checkbox', { name: 'Compare photo 7' }));
  await fireEvent.click(screen.getByRole('checkbox', { name: 'Compare photo 8' }));
  vi.mocked(galleryMedia).mockClear();
  const compare = screen.getAllByRole('button', { name: 'Compare' })[0];
  await fireEvent.click(compare);
  // Both previews are requested before either answers.
  expect(galleryMedia).toHaveBeenCalledWith('shoot', 'capture', 'preview', 'scoped');
  expect(galleryMedia).toHaveBeenCalledWith('shoot', 'second', 'preview', 'scoped');
  const stale = pending.splice(0);
  await fireEvent.click(compare);
  vi.mocked(URL.createObjectURL).mockClear();
  for (const resolve of stale) {
    resolve(new Blob(['old'], { type: 'image/jpeg' }));
  }
  await tick();
  await tick();
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  for (const resolve of pending) {
    resolve(new Blob(['new'], { type: 'image/jpeg' }));
  }
  await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledTimes(2));
});
// FL-1906: a preview that fails says so in its place, with Try again, instead of loading for ever.
it('says an opened photograph did not load and loads it again from Try again', async () => {
  render(PhotographyClient, { galleryId: 'shoot' });
  await screen.findByText('The wedding collection');
  vi.mocked(galleryMedia).mockRejectedValueOnce(new Error('offline'));
  await fireEvent.click(screen.getByRole('button', { name: 'View photo 7' }));
  const dialog = await screen.findByRole('dialog');
  const failed = await within(dialog).findByTestId('frameleaf-inline-error');
  expect(failed).toHaveTextContent(en.frameleaf_photography_error_generic);
  expect(within(dialog).queryByText(en.frameleaf_photography_client_loading_photo)).toBeNull();
  await fireEvent.click(within(failed).getByRole('button', { name: en.frameleaf_error_retry }));
  expect(await within(dialog).findByRole('img', { name: 'Photo 7' })).toBeInTheDocument();
  expect(within(dialog).queryByTestId('frameleaf-inline-error')).toBeNull();
});
it('says which side of a comparison did not load and retries that side alone', async () => {
  const second = { ...view.photos[0], id: 'second', number: 8 };
  vi.mocked(galleryRequest).mockResolvedValue({ ...structuredClone(view), photos: [view.photos[0], second] });
  render(PhotographyClient, { galleryId: 'shoot' });
  await screen.findByText('The wedding collection');
  await fireEvent.click(screen.getByRole('checkbox', { name: 'Compare photo 7' }));
  await fireEvent.click(screen.getByRole('checkbox', { name: 'Compare photo 8' }));
  vi.mocked(galleryMedia).mockImplementation((_gallery, id, kind) =>
    kind === 'preview' && id === 'second'
      ? Promise.reject(new Error('offline'))
      : Promise.resolve(new Blob(['jpeg'], { type: 'image/jpeg' })),
  );
  await fireEvent.click(screen.getAllByRole('button', { name: 'Compare' })[0]);
  const dialog = await screen.findByRole('dialog');
  const failed = await within(dialog).findByTestId('frameleaf-inline-error');
  expect(within(dialog).getByRole('img', { name: 'Photo 7' })).toBeInTheDocument();
  expect(within(dialog).queryByText(en.loading)).toBeNull();
  vi.mocked(galleryMedia).mockClear();
  vi.mocked(galleryMedia).mockResolvedValue(new Blob(['jpeg'], { type: 'image/jpeg' }));
  await fireEvent.click(within(failed).getByRole('button', { name: en.frameleaf_error_retry }));
  expect(await within(dialog).findByRole('img', { name: 'Photo 8' })).toBeInTheDocument();
  expect(galleryMedia).toHaveBeenCalledTimes(1);
  expect(galleryMedia).toHaveBeenCalledWith('shoot', 'second', 'preview', 'scoped');
});
it('shows the studio welcome and stops at the selection limit', async () => {
  const limited = structuredClone(view);
  limited.pricing.selectionLimit = 1;
  limited.welcomeMessage = 'Take your time, Jamie.';
  limited.photos.push({ ...limited.photos[0], id: 'second', number: 8 });
  vi.mocked(galleryRequest).mockResolvedValue(limited);
  render(PhotographyClient, { galleryId: 'shoot' });
  expect(await screen.findByText('Take your time, Jamie.')).toBeInTheDocument();
  expect(screen.getByText(/Choose up to 1/)).toBeInTheDocument();
  await fireEvent.click(screen.getByRole('button', { name: 'Add photo 7 to favourites' }));
  await fireEvent.click(screen.getByRole('button', { name: 'Add photo 8 to favourites' }));
  expect(await screen.findByText(/You can choose up to 1 photograph/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Add photo 8 to favourites' })).toHaveAttribute('aria-pressed', 'false');
});

it('shows selfie search only when enabled for the guest', async () => {
  render(PhotographyClient, { galleryId: 'shoot' });
  await screen.findByText('The wedding collection');
  expect(screen.queryByRole('button', { name: 'Find my photos' })).toBeNull();
});
it('keeps the selfie filter across the viewer while preserving favourites and notes', async () => {
  const collection = structuredClone(view);
  collection.selfieSearch = true;
  collection.photos.push({ ...collection.photos[0], id: 'other', number: 8 });
  collection.notes = [{ captureId: 'capture', text: 'Keep this note' }];
  vi.mocked(galleryRequest).mockResolvedValue(collection);
  vi.mocked(searchGallerySelfie).mockResolvedValue({ captureIds: ['capture', 'inaccessible'] });
  render(PhotographyClient, { galleryId: 'shoot' });
  await fireEvent.click(await screen.findByRole('button', { name: 'Find my photos' }));
  const sheet = screen.getByRole('dialog', { name: 'Find my photos' });
  await fireEvent.change(within(sheet).getByLabelText('Upload a selfie'), {
    target: { files: [new File(['selfie'], 'me.jpg', { type: 'image/jpeg' })] },
  });
  expect(within(sheet).getByRole('button', { name: 'Find my photos' })).toBeDisabled();
  await fireEvent.click(within(sheet).getByRole('checkbox'));
  await fireEvent.click(within(sheet).getByRole('button', { name: 'Find my photos' }));
  await screen.findByText('1 photo of you');
  expect(screen.queryByRole('button', { name: 'View photo 8' })).toBeNull();
  await fireEvent.click(screen.getByRole('button', { name: 'View photo 7' }));
  const viewer = screen.getByRole('dialog', { name: 'No. 007' });
  expect(within(viewer).getByRole('textbox')).toHaveValue('Keep this note');
  await fireEvent.click(within(viewer).getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'No. 007' })).toBeNull());
  expect(screen.getByText('1 photo of you')).toBeInTheDocument();
  await fireEvent.click(screen.getByRole('button', { name: 'Add photo 7 to favourites' }));
  expect(screen.getByRole('button', { name: 'Remove photo 7 from favourites' })).toBeInTheDocument();
  await fireEvent.click(screen.getByRole('button', { name: 'Show all photos' }));
  expect(screen.getByRole('button', { name: 'View photo 8' })).toBeInTheDocument();
});

describe('Buy prints (FL-1070)', () => {
  const products: GalleryPrintProducts = {
    available: true,
    sample: true,
    currency: 'CAD',
    taxRate: 0.05,
    photos: [{ captureId: 'capture', number: 7 }],
    products: [
      {
        id: 'prints',
        name: 'Prints',
        blurb: 'Photo paper',
        optionLabel: 'Finish',
        sizes: [
          {
            id: '13x18',
            label: '13 × 18 cm',
            long: 18,
            short: 13,
            options: [{ id: 'lustre', label: 'Lustre', price: 399 }],
          },
        ],
      },
    ],
    shippingSpeeds: [
      {
        id: 'standard',
        name: 'Standard',
        note: 'Tracked',
        price: 900,
        arrivesFrom: '2026-12-21',
        arrivesTo: '2026-12-24',
      },
    ],
    countries: ['Canada'],
  };
  beforeAll(() => addMessages('dev', en));

  it('hides Buy prints when the gallery does not sell prints', async () => {
    vi.mocked(galleryPrintsApi.products).mockResolvedValue({ ...products, available: false, photos: [], products: [] });
    render(PhotographyClient, { galleryId: 'shoot' });
    await screen.findByRole('img', { name: 'Photo 7' });
    await waitFor(() => expect(galleryPrintsApi.products).toHaveBeenCalledWith('shoot', 'scoped'));
    expect(screen.queryByRole('button', { name: en.frameleaf_clients_print_buy_prints })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'View photo 7' }));
    const viewer = screen.getByRole('dialog', { name: 'No. 007' });
    expect(within(viewer).queryByRole('button', { name: en.frameleaf_clients_print_buy_a_print })).toBeNull();
  });

  it('hides Buy prints when the print products can’t be loaded', async () => {
    render(PhotographyClient, { galleryId: 'shoot' });
    await screen.findByRole('img', { name: 'Photo 7' });
    await waitFor(() => expect(galleryPrintsApi.products).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: en.frameleaf_clients_print_buy_prints })).toBeNull();
  });

  it('sells a print of an opened photograph at the client’s price only', async () => {
    vi.mocked(galleryPrintsApi.products).mockResolvedValue(structuredClone(products));
    render(PhotographyClient, { galleryId: 'shoot' });
    expect(await screen.findByRole('button', { name: en.frameleaf_clients_print_buy_prints })).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'View photo 7' }));
    const viewer = screen.getByRole('dialog', { name: 'No. 007' });
    await fireEvent.click(within(viewer).getByRole('button', { name: en.frameleaf_clients_print_buy_a_print }));
    const dialog = await screen.findByRole('dialog', { name: en.frameleaf_clients_print_buy_a_print });
    expect(within(dialog).getAllByText('CA$3.99').length).toBeGreaterThan(0);
    expect(within(dialog).getByRole('radio', { name: /13 × 18 cm/ })).toBeInTheDocument();
    // the studio's side of the price never reaches the client
    expect(dialog.textContent).not.toMatch(/lab cost|markup|frameleaf fee|you keep|margin|_cost|_fee|_keep/i);
  });
});

describe('the photograph viewer (FL-2116)', () => {
  const open = async (patch: Partial<GuestGallery['presentation']> = {}) => {
    const second = { ...view.photos[0], id: 'second', number: 8 };
    vi.mocked(galleryRequest).mockResolvedValue({
      ...structuredClone(view),
      photos: [view.photos[0], second],
      presentation: { ...defaultPresentation, ...patch },
    });
    render(PhotographyClient, { galleryId: 'shoot' });
    await fireEvent.click(await screen.findByRole('button', { name: 'View photo 7' }));
    return screen.findByRole('dialog');
  };

  it('names a photograph as the grid does and wears the gallery’s look', async () => {
    const dialog = await open({ palette: 'charcoal' });
    expect(within(dialog).getByRole('heading', { name: 'No. 007' })).toBeInTheDocument();
    expect(dialog).toHaveAttribute('data-theme', 'dark');
  });

  it('says Photo 7 on a light dialog when the gallery hides numbers', async () => {
    const dialog = await open({ palette: 'ivory', showNumbers: false });
    expect(within(dialog).getByRole('heading', { name: 'Photo 7' })).toBeInTheDocument();
    expect(dialog).toHaveAttribute('data-theme', 'light');
  });

  it('moves between photographs with the arrow keys as soon as it opens', async () => {
    const dialog = await open();
    // Not the note field, where an arrow key moves the cursor.
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    expect(document.activeElement).not.toBe(within(dialog).getByRole('textbox'));
    await fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
    expect(await screen.findByRole('dialog', { name: 'No. 008' })).toBeInTheDocument();
    await fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' });
    expect(await screen.findByRole('dialog', { name: 'No. 007' })).toBeInTheDocument();
  });
});
it('downloads the whole finished collection from the tray at the foot (FL-2512)', async () => {
  const output = (id: string, canDownload: boolean) => ({
    id,
    label: 'print',
    kind: 'print',
    revisionId: 'approved',
    approved: true,
    clientApprovalRequired: false,
    ready: true,
    renderStatus: 'ready' as const,
    branded: false,
    exportSpec: { format: 'jpeg' as const, quality: 90 as const, maxEdge: 65_535 },
    url: '/not-used',
    approvalPreviewUrl: null,
    canDownload,
    blockedReason: canDownload ? null : ('payment' as const),
  });
  vi.mocked(galleryRequest)
    .mockResolvedValueOnce({
      ...structuredClone(view),
      photos: [{ ...view.photos[0], canDownload: true, outputs: [output('one', true), output('unpaid', false)] }],
    } as never)
    .mockResolvedValueOnce({ id: 'all' } as never);
  vi.mocked(galleryFile).mockResolvedValue(new Blob(['zip'], { type: 'application/zip' }));
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  render(PhotographyClient, { galleryId: 'shoot' });
  await screen.findByText('Choose your files');
  // what is ticked for "Download selected files" does not matter here
  await fireEvent.click(screen.getAllByRole('checkbox').at(-1)!);
  await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_photography_client_tray_download }));
  await waitFor(() =>
    expect(galleryRequest).toHaveBeenCalledWith('shoot', 'scoped', '/zip', 'POST', {
      outputs: [{ captureId: 'capture', outputId: 'one' }],
    }),
  );
  expect(galleryFile).toHaveBeenCalledWith('shoot', 'scoped', '/zip/all', true);
});
it('names the browser tab after the gallery and the studio (FL-2512)', async () => {
  render(PhotographyClient, { galleryId: 'shoot' });
  await screen.findByText('The wedding collection');
  await waitFor(() => expect(document.title).toBe('The wedding collection · North Studio'));
});
it('offers only the chapters that hold photographs (FL-2512)', async () => {
  const chapter = (id: string, title: string) => ({ id, title, description: '' });
  vi.mocked(galleryRequest).mockResolvedValue({
    ...structuredClone(view),
    chapters: [chapter('a', 'Ceremony'), chapter('b', 'Dinner')],
    presentation: { ...defaultPresentation, showChapters: true },
    photos: [{ ...view.photos[0], chapterId: 'a' }],
  } as never);
  render(PhotographyClient, { galleryId: 'shoot' });
  expect(await screen.findByRole('button', { name: /Ceremony/ })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Dinner/ })).toBeNull();
});
