<script lang="ts">
  import { formatDate } from '$lib/frameleaf/date-format';
  import { formatMoney } from '$lib/frameleaf/number-format';
  import { developLabel } from '$lib/frameleaf/develop-label';
  /**
   * The photography workspace: a photographer's shoots, each linked to an album they own, with
   * culling, client workflow, presentation and publishing.
   *
   * One noun, "shoot", everywhere. The rail holds Shoots, then the pages of one shoot under its name
   * (Intake & assembly, Client workflow, Orders & delivery, Gallery, Presentation), then the Studio
   * pages (Website, Watermarks, Branding) (approved design, 2026-11-04). The same shoot pages are tabs
   * under the shoot's strip (PhotographyShootTabs); a shoot page's header carries the shoot picker, so
   * the shoot stays open while moving between them and each page has one name (PhotographyStatus).
   *
   * Culling never stops: a rating shows at once and saves behind it, one tile at a time. A rating
   * that could not be saved puts that tile back and offers a retry on the tile. Click a photograph to
   * make it current, then arrows move (Up/Down by row), 1-5 rate, X rejects and 0 clears.
   *
   * Clients is opt-in (owner, October 28): while it is in the top bar the rail's foot offers
   * "Stop using Clients", which shows the introduction again; the page owns that action.
   */
  import { developFileUrl } from '$lib/frameleaf/develop-api';
  import { newRequestKey } from '$lib/frameleaf/request-key';
  import { goto } from '$app/navigation';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { t } from '$lib/frameleaf/american';
  import { Icon, toastManager } from '@frameleaf/ui';
  import {
    applyDevelopStyle,
    getDevelopStyle,
    undoDevelopStyle,
    type DevelopStyleBatchDto,
    AssetDevelopRevisionStatus,
    AssetMediaSize,
    getAssetDevelop,
    type AssetDevelopResponseDto,
  } from '@frameleaf/sdk';
  import {
    mdiArrowLeft,
    mdiCameraIris,
    mdiCameraOutline,
    mdiCheckAll,
    mdiChevronRight,
    mdiClipboardCheckOutline,
    mdiClockOutline,
    mdiClose,
    mdiEyeCheckOutline,
    mdiEyeOffOutline,
    mdiEyeOutline,
    mdiImport,
    mdiEmailOutline,
    mdiHeartOutline,
    mdiImageEditOutline,
    mdiImageMultipleOutline,
    mdiMagnify,
    mdiPaletteOutline,
    mdiPlus,
    mdiRestore,
    mdiShieldCheckOutline,
    mdiSort,
    mdiStar,
    mdiStarOutline,
    mdiTrayArrowDown,
    mdiTune,
  } from '@mdi/js';
  import PhotographyCampaigns from '$lib/components/frameleaf/PhotographyCampaigns.svelte';
  import PhotographyPaymentLinks from '$lib/components/frameleaf/PhotographyPaymentLinks.svelte';
  import PhotographyContracts from '$lib/components/frameleaf/PhotographyContracts.svelte';
  import PhotographyInvoices from '$lib/components/frameleaf/PhotographyInvoices.svelte';
  import PhotographyPayments from '$lib/components/frameleaf/PhotographyPayments.svelte';
  import PhotographyStyle from '$lib/components/frameleaf/PhotographyStyle.svelte';
  import PhotographyBranding from '$lib/components/frameleaf/PhotographyBranding.svelte';
  import PhotographyPublishing from '$lib/components/frameleaf/PhotographyPublishing.svelte';
  import PhotographyWorkflow from '$lib/components/frameleaf/PhotographyWorkflow.svelte';
  import PhotographyWatermarks from '$lib/components/frameleaf/PhotographyWatermarks.svelte';
  import PhotographyWebsite from '$lib/components/frameleaf/PhotographyWebsite.svelte';
  import PhotographyNativeSync from '$lib/components/frameleaf/PhotographyNativeSync.svelte';
  import PhotographyShootTabs, { type ShootTab } from '$lib/components/frameleaf/PhotographyShootTabs.svelte';
  import PhotographyThumb from '$lib/components/frameleaf/PhotographyThumb.svelte';
  import PhotographyEyeBadge, {
    eyeFaceState,
    eyeStateKeys,
  } from '$lib/components/frameleaf/PhotographyEyeBadge.svelte';
  import PhotographyEyeBoxes from '$lib/components/frameleaf/PhotographyEyeBoxes.svelte';
  import PhotographyStatus, {
    photographyErrorKey,
    shootSectionKeys,
    shootStageKeys,
    shootTypeKeys,
  } from '$lib/components/frameleaf/PhotographyStatus.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import PhotographyBulkGalleries from '$lib/components/frameleaf/PhotographyBulkGalleries.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import Skeleton from '$lib/components/frameleaf/Skeleton.svelte';
  import {
    closedEyesIn,
    eyeFilters,
    matchesEyes,
    loadBrand,
    loadPhotos,
    loadWorkspace,
    logoThumbnailUrl,
    ratePhoto,
    saveWorkspace,
    shootCover,
    shootStages,
    shootTypes,
    type Brand,
    type EyeFilter,
    type Photo,
    type PhotoEyes,
    type Shoot,
    type Workspace,
  } from '$lib/frameleaf/photography/api';
  import { isOwner } from '$lib/frameleaf/album-directory';
  import { look } from '$lib/frameleaf/look.svelte';
  import { menuName } from '$lib/frameleaf/menu-name';
  import { railSession } from '$lib/frameleaf/rail-session.svelte';
  import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
  import { isRawName } from '$lib/frameleaf/library-care';
  import { openClientPreview } from '$lib/frameleaf/photography/client-preview';
  import {
    clientsQuery,
    isShootSection,
    shootPages,
    studioPages,
    type ClientsPlace,
    type ClientsSection,
    type NextAction,
    type OrdersPart,
    type ShootSection,
  } from '$lib/frameleaf/photography/pages';
  import { loadWorkflowSummaries, type WorkflowSummary } from '$lib/frameleaf/photography/workflow-api';
  import { DURATION, ICON_SIZE } from '$lib/frameleaf/tokens';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl } from '$lib/utils';
  import { locale } from '$lib/stores/preferences.store';
  import { todayDateInput } from '$lib/frameleaf/photography/date-input';
  import '$lib/frameleaf/photography/workspace.css';

  type PhotoFilter = 'all' | 'selected' | 'edited';
  type ShootFilter = 'all' | 'active' | 'Proofing' | 'Delivered';
  const emptyDraft = (albumId = '') => ({
    name: '',
    client: '',
    type: shootTypes[0] as Shoot['type'],
    date: todayDateInput(),
    albumId,
  });
  /** A key press that belongs to a field, not to culling. */
  const typingInto = (target: EventTarget | null) =>
    target instanceof HTMLElement &&
    (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A'].includes(target.tagName));

  let {
    initialShoot,
    initialSection,
    initialPart,
    onRemoveFromTopBar,
    removing = false,
    onOwnMenuChange,
  }: {
    /** A shoot to open first: the RAW develop editor's way back (FL-420). */
    initialShoot?: string;
    /** `galleries`: the editor's Proof opens the shoot's galleries; `inquiries`: an inquiry notice's link (FL-2116). */
    initialSection?: ClientsSection;
    /** The half of Orders and Delivery to open in 2.0. */
    initialPart?: OrdersPart;
    /** Stop using Clients (the page shows its introduction again); omitted, the rail offers no such action. */
    onRemoveFromTopBar?: () => void;
    /** Removing is being saved. */
    removing?: boolean;
    /** Tells the page when 2.0's sidebar is drawn, which is the menu on a phone. */
    onOwnMenuChange?: (hasOwnMenu: boolean) => void;
  } = $props();
  /** Names of sections take capitals in 2.0. */
  const heading: typeof $menuName = $derived(look.isV2 ? $menuName : $t);

  /** FL-2555: shown once the server offers it, so the sidebar never leads to a page that says it isn't available. */
  const printStoreOffered = $derived(featureFlagsManager.value.prints && featureFlagsManager.value.printStore);
  // svelte-ignore state_referenced_locally
  let section = $state<ClientsSection>(
    initialSection && (initialShoot || !isShootSection(initialSection)) ? initialSection : 'shoots',
  );
  /** Which half of Orders and Delivery is open in 2.0. The page stays the same one, with what was typed on it. */
  // svelte-ignore state_referenced_locally
  let part = $state<OrdersPart>(initialPart ?? 'edit');
  let shootFilter = $state<ShootFilter>('all');
  let workspace = $state<Workspace>({ revision: null, shoots: [] });
  let workflowSummaries = $state<WorkflowSummary[]>([]);
  let summaryFailed = $state(false);
  const albums = $derived(railSession.listed());
  let loading = $state(true);
  let busy = $state(false);
  let error = $state('');
  let message = $state('');
  let search = $state('');
  let sort = $state('date');
  // svelte-ignore state_referenced_locally
  let activeId = $state<string | null>(initialShoot ?? null);
  /** The shoot opened last: the rail keeps its pages after going back to the list of shoots. */
  // svelte-ignore state_referenced_locally
  let lastShootId = $state<string | null>(initialShoot ?? null);
  let photos = $state<Photo[]>([]);
  let photoLoading = $state(false);
  let photoError = $state('');
  let nextCursor = $state<string | null>(null);
  let tab = $state<PhotoFilter>('all');
  // FL-891: the eye checks' filter and sort (the FL-821 culling mock); FL-1637: one eye chip at a time
  let eyeFilter = $state<EyeFilter | ''>('');
  let eyeSort = $state<'' | 'worst' | 'best'>('');
  /** FL-1637: the face boxes on Compare and the large preview (E). */
  let eyeBoxes = $state(false);
  let rejectClosedOpen = $state(false);
  let selected = $state<string[]>([]);
  let compareOpen = $state(false);
  let batchOpen = $state(false);
  let newOpen = $state(false);
  let bulkOpen = $state(false);
  let draft = $state(emptyDraft());
  let details = $state({ name: '', client: '', stage: shootStages[0] as Shoot['stage'] });
  let inspecting = $state<Photo | null>(null);
  let versions = $state<AssetDevelopResponseDto | null>(null);
  let versionError = $state('');
  let versionsLoading = $state(false);
  let styleBatch = $state<{ shootId: string; result: DevelopStyleBatchDto }>();
  let styleBusy = $state(false);
  let styleAvailable = $state(false);
  let styleRequest = $state<{ shootId: string; batchId: string; assetIds?: string[] }>();

  async function applyStyle(shootId: string) {
    if (!styleAvailable) {
      section = 'settings';
      return;
    }
    const assetIds = selected.length > 0 ? [...selected] : undefined;
    const sameAs = (ids?: string[]) => [...(ids ?? [])].sort().join(',') === [...(assetIds ?? [])].sort().join(',');
    // Only a retry of the same photographs reuses the batch; a new choice is a new batch.
    const request =
      styleRequest?.shootId === shootId && sameAs(styleRequest.assetIds)
        ? styleRequest
        : { shootId, batchId: newRequestKey(), assetIds };
    styleRequest = request;
    styleBusy = true;
    try {
      const result = await applyDevelopStyle({
        id: shootId,
        developStyleApplyDto: { batchId: request.batchId, assetIds: request.assetIds },
      });
      styleBatch = { shootId, result };
      styleRequest = undefined;
      if (inspecting) {
        void inspect(inspecting);
      }
    } catch {
      error = $t('frameleaf_photography_style_failed');
    } finally {
      styleBusy = false;
    }
  }

  async function undoStyle(batchId: string) {
    styleBusy = true;
    try {
      const result = await undoDevelopStyle({ id: batchId });
      if (result.remaining === 0) {
        styleBatch = undefined;
      } else {
        message = $t('frameleaf_photography_style_remaining', { values: { count: result.remaining } });
      }
      if (inspecting) {
        void inspect(inspecting);
      }
    } catch {
      error = $t('frameleaf_photography_style_failed');
    } finally {
      styleBusy = false;
    }
  }

  let grid = $state<HTMLElement>();
  let scroller = $state<HTMLElement>();
  let railNav = $state<HTMLElement>();
  // Phones show the rail as one row that scrolls sideways: keep the page you're on in view. The row is
  // measured again whenever its width changes, because the first measurement can come before the page
  // has its phone layout, which left "Shoots" cut off at the edge (FL-1870).
  $effect(() => {
    void section;
    void railShoot;
    const nav = railNav;
    if (!nav) {
      return;
    }
    const keepCurrentInView = () => {
      const current = nav.querySelector('[aria-current="page"]');
      if (!current || !matchMedia('(max-width: 600px)').matches) {
        return;
      }
      const row = nav.getBoundingClientRect();
      const item = current.getBoundingClientRect();
      nav.scrollLeft += item.left - row.left - (row.width - item.width) / 2;
    };
    keepCurrentInView();
    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(keepCurrentInView);
    observer.observe(nav);
    return () => observer.disconnect();
  });
  // Opening a shoot or another section starts at its top, not at the scroll offset the list had.
  $effect(() => {
    void activeId;
    void section;
    scroller?.scrollTo({ top: 0 });
  });
  let generation = 0;
  let persistRequest = 0;
  let detailGeneration = 0;
  let versionGeneration = 0;
  let disposed = false;

  // Ratings save behind the grid. `confirmed` is what the server last accepted for a photograph,
  // `turn` the latest request made for it; a failure rolls back only if nothing newer is waiting.
  let ratingGeneration = 0;
  let ratingsSaving = $state(0);
  let ratingFailed = $state<Record<string, number | null>>({});
  let justRated = $state<string[]>([]);
  const confirmed = new Map<string, number | null>();
  const turn = new Map<string, number>();
  const queue = new Map<string, Promise<unknown>>();

  const active = $derived(workspace.shoots.find(({ id }) => id === activeId));
  const listing = $derived(
    workspace.shoots
      .filter(
        (shoot) =>
          shootFilter === 'all' ||
          (shootFilter === 'active' ? shoot.stage !== 'Delivered' : shoot.stage === shootFilter),
      )
      .filter((shoot) => `${shoot.name} ${shoot.client} ${shoot.type}`.toLowerCase().includes(search.toLowerCase()))
      .sort((a, b) => (sort === 'name' ? a.name.localeCompare(b.name) : b.date.localeCompare(a.date))),
  );
  /** FL-891: by the worst face's eye quality; photos not checked yet keep their order after the checked ones. */
  const sortByEyes = (list: Photo[], order: '' | 'worst' | 'best') => {
    if (!order) {
      return list;
    }
    const sign = order === 'worst' ? 1 : -1;
    return list
      .map((photo, index) => ({ photo, index, quality: photo.eyes?.quality ?? null }))
      .sort((a, b) =>
        a.quality === null || b.quality === null
          ? (a.quality === null ? 1 : 0) - (b.quality === null ? 1 : 0) || a.index - b.index
          : sign * (a.quality - b.quality) || a.index - b.index,
      )
      .map(({ photo }) => photo);
  };
  const matches = (photo: Photo, filter: PhotoFilter) =>
    filter === 'all' ||
    (filter === 'selected' && (photo.rating ?? 0) >= 4) ||
    (filter === 'edited' && photo.rating !== -1 && !!photo.currentRevisionId);
  const visible = $derived(
    sortByEyes(
      photos.filter((photo) => matches(photo, tab) && matchesEyes(photo, eyeFilter)),
      eyeSort,
    ),
  );
  const eyesChecked = $derived(photos.some((photo) => photo.eyes));
  /** FL-1637: what Reject closed eyes would mark Rejected: from the selection, else from the photos in view. */
  const closedToReject = $derived(closedEyesIn(visible, photos, selected));
  const eyeCounts = $derived(
    Object.fromEntries(
      eyeFilters.map((filter) => [
        filter,
        photos.filter((photo) => matches(photo, tab) && matchesEyes(photo, filter)).length,
      ]),
    ) as Record<EyeFilter, number>,
  );
  const eyeFilterLabel = (filter: EyeFilter) =>
    filter === 'closed'
      ? $t('frameleaf_photography_eyes_closed')
      : filter === 'soft'
        ? $t('frameleaf_photography_eyes_soft_filter')
        : $t('frameleaf_photography_eyes_all_open');
  const eyeFilterIcons: Record<EyeFilter, string> = {
    closed: mdiEyeOffOutline,
    soft: mdiEyeOutline,
    open: mdiEyeCheckOutline,
  };
  /** "Face 1: Closed eyes · Face 2: Open, sharp", beside the boxes and in the reject list. */
  const eyeFaceList = (eyes: PhotoEyes | undefined) =>
    eyes
      ? eyes.faces
          .map((face, index) =>
            $t('frameleaf_photography_eyes_face_result', {
              values: { number: index + 1, state: $t(eyeStateKeys[eyeFaceState(face)]) },
            }),
          )
          .join(' · ')
      : $t('frameleaf_photography_eyes_not_checked');
  async function rejectClosed() {
    const ids = closedToReject.map(({ id }) => id);
    rejectClosedOpen = false;
    // The same reject as X and the Reject button: shown at once, saved behind the grid. The toast counts only the
    // saves that landed, each judged by its own result; a failed one is already back on its tile with Try again.
    const saved = (await Promise.all(rate(ids, -1))).filter(Boolean).length;
    if (saved > 0) {
      toastManager.primary($t('frameleaf_photography_eyes_rejected_toast', { values: { count: saved } }));
    }
  }
  const eyesChecking = $derived(photos.filter((photo) => (photo.eyes?.unscoredCount ?? 0) > 0).length);
  /** FL-420: what "Open in RAW editor" opens: the chosen RAW photographs, else every RAW one. */
  const rawPhotos = $derived(photos.filter((photo) => isRawName(photo.fileName)));
  const selectedIds = $derived(new Set(selected));
  const chosenRaw = $derived(rawPhotos.filter((photo) => selectedIds.has(photo.id)).map((photo) => photo.id));
  const availableAlbums = $derived(
    albums.filter(
      (album) =>
        isOwner(album, authManager.user.id) &&
        album.kind === 'album' &&
        !album.isSmart &&
        workspace.shoots.every((shoot) => shoot.albumId !== album.id),
    ),
  );
  const cover = (id: string) => getAssetMediaUrl({ id, size: AssetMediaSize.Thumbnail });
  /** While the eye boxes are on, the image the faces were found on, so a cropped edit cannot move them off the face. */
  const eyePreview = (id: string, faceSource: boolean) =>
    `${getAssetMediaUrl({ id, size: AssetMediaSize.Preview })}${faceSource ? '&faceSource=true' : ''}`;
  const dateLabel = (date: string) =>
    formatDate(new Date(`${date}T12:00:00`), { month: 'short', day: 'numeric', year: 'numeric' }, $locale);
  const failure = (cause: unknown) => $t(photographyErrorKey(cause));
  const photoFilters: readonly PhotoFilter[] = ['all', 'selected', 'edited'];
  const photoFilterLabel = (filter: PhotoFilter) =>
    filter === 'all'
      ? $t('frameleaf_photography_filter_all')
      : filter === 'selected'
        ? $t('frameleaf_photography_filter_selected')
        : $t('frameleaf_photography_filter_edited');
  const shootFilters: readonly ShootFilter[] = ['all', 'active', 'Proofing', 'Delivered'];
  const shootFilterLabel = (filter: ShootFilter) =>
    filter === 'all'
      ? $t('frameleaf_photography_shoots_all')
      : filter === 'active'
        ? $t('frameleaf_photography_shoots_active')
        : $t(shootStageKeys[filter]);
  const studioPage = $derived(studioPages.find(({ id }) => id === section));
  const title = $derived(
    studioPage
      ? $t(studioPage.name)
      : isShootSection(section)
        ? $t(shootSectionKeys[section])
        : (active?.name ?? $t('frameleaf_photography_shoots')),
  );
  const aboutShoot = (shoot: Shoot) => `${shoot.client} · ${$t(shootTypeKeys[shoot.type])} · ${dateLabel(shoot.date)}`;
  const lead = $derived([...studioPages, ...shootPages].find(({ id }) => id === section));
  const summaryFor = (id: string) => workflowSummaries.find((row) => row.shootId === id);
  /** The shoot whose pages the rail lists: the open one, else the one opened last, else the newest. */
  const railShoot = $derived(
    active ??
      workspace.shoots.find(({ id }) => id === lastShootId) ??
      [...workspace.shoots].sort((a, b) => b.date.localeCompare(a.date))[0],
  );
  /** A photo of the photographer's own for the branding preview: the open shoot's cover, else any. */
  const samplePhotoId = $derived(
    (active ? shootCover(active) : null) ?? workspace.shoots.map((shoot) => shootCover(shoot)).find(Boolean) ?? null,
  );

  /**
   * What the shoot needs next, from its client gallery's progress: the line on its card and the
   * "next steps" row. A lower rank needs the photographer sooner.
   */
  function nextAction(shoot: Shoot): NextAction {
    const summary = summaryFor(shoot.id);
    if (shoot.stage === 'Delivered') {
      return { label: $t('frameleaf_photography_next_delivered'), icon: mdiCheckAll, section: 'galleries', rank: 9 };
    }
    if (summary?.pendingEdits) {
      return {
        label: $t('frameleaf_photography_next_edit', { values: { count: summary.pendingEdits } }),
        icon: mdiImageEditOutline,
        section: 'orders',
        part: 'edit',
        rank: 0,
      };
    }
    if (summary?.unpaidOrders) {
      return {
        label: $t('frameleaf_photography_next_payment'),
        icon: mdiClipboardCheckOutline,
        section: 'orders',
        part: 'deliver',
        rank: 2,
      };
    }
    if (summary?.readyCount) {
      return { label: $t('frameleaf_photography_next_ready'), icon: mdiCheckAll, section: 'galleries', rank: 1 };
    }
    if (summary?.submittedRounds) {
      return {
        label: $t('frameleaf_photography_next_review'),
        icon: mdiHeartOutline,
        section: 'orders',
        part: 'edit',
        rank: 0,
      };
    }
    if (summary?.published && summary.invited === 0) {
      return { label: $t('frameleaf_photography_next_invite'), icon: mdiEmailOutline, section: 'galleries', rank: 1 };
    }
    if (summary?.published) {
      const due = summary.selectionDeadline
        ? ` · ${$t('frameleaf_photography_selections_due', { values: { date: formatDate(new Date(summary.selectionDeadline), undefined, $locale) } })}`
        : '';
      return {
        label: `${$t('frameleaf_photography_next_waiting')}${due}`,
        icon: mdiClockOutline,
        section: 'workflow',
        rank: 3,
      };
    }
    return shoot.assetCount
      ? {
          label: $t('frameleaf_photography_next_assemble'),
          icon: mdiImageMultipleOutline,
          section: 'intake',
          rank: 4,
        }
      : { label: $t('frameleaf_photography_next_import'), icon: mdiTrayArrowDown, section: 'intake', rank: 5 };
  }
  /** Up to three active shoots, the ones that need the photographer first. */
  const nextSteps = $derived(
    workspace.shoots
      .filter((shoot) => shoot.stage !== 'Delivered' && !shoot.unavailable)
      .map((shoot) => ({ shoot, action: nextAction(shoot) }))
      .sort((a, b) => a.action.rank - b.action.rank || b.shoot.date.localeCompare(a.shoot.date))
      .slice(0, 3),
  );
  const activeShoots = $derived(workspace.shoots.filter((shoot) => shoot.stage !== 'Delivered').length);
  /** Galleries a client has been invited to and has not sent selections from yet; a delivered one waits for nothing. */
  const awaitingSelections = $derived(
    workflowSummaries.filter(
      (row) =>
        row.published &&
        row.submittedRounds === 0 &&
        row.invited !== 0 &&
        workspace.shoots.find(({ id }) => id === row.shootId)?.stage !== 'Delivered',
    ).length,
  );
  const editingQueue = $derived(workflowSummaries.reduce((total, row) => total + (row.pendingEdits ?? 0), 0));
  /** Unpaid order totals by currency, or null while the server does not report amounts. */
  const outstanding = $derived.by(() => {
    if (workflowSummaries.length === 0 || workflowSummaries.some((row) => row.outstanding === undefined)) {
      return null;
    }
    const totals = new Map<string, number>();
    for (const row of workflowSummaries) {
      const currency = row.currency ?? 'USD';
      totals.set(currency, (totals.get(currency) ?? 0) + (row.outstanding ?? 0));
    }
    return [...totals];
  });
  /** `narrow`: the label already names the currency, so "$0.00" rather than "CA$0.00", as in the prototype. */
  const money = (amount: number, currency: string, narrow = false) => {
    try {
      return formatMoney(amount, currency, $locale, { currencyDisplay: narrow ? 'narrowSymbol' : 'symbol' });
    } catch {
      return `${amount / 100} ${currency}`;
    }
  };

  function resetRatings() {
    ratingGeneration++;
    ratingsSaving = 0;
    ratingFailed = {};
    justRated = [];
    confirmed.clear();
    turn.clear();
    queue.clear();
  }

  async function reload() {
    const current = ++generation;
    loading = true;
    error = '';
    try {
      const [stored, , summaries] = await Promise.all([
        loadWorkspace(),
        railSession.loadListed(),
        loadWorkflowSummaries().catch(() => null),
      ]);
      if (disposed || current !== generation) {
        return;
      }
      workspace = stored;
      workflowSummaries = summaries?.galleries ?? [];
      summaryFailed = !summaries;
      if (activeId) {
        await openShoot(activeId);
      }
    } catch (error_) {
      if (current === generation) {
        error = failure(error_);
      }
    } finally {
      if (current === generation) {
        loading = false;
      }
    }
  }

  /**
   * FL-2116: publishing, inviting and delivering on a shoot's pages move its stage and the counters above the
   * shoots. Reads them again behind what is on screen; anything newer (a save, a full reload) wins.
   */
  let progressRequest = 0;
  async function refreshProgress() {
    if (busy) {
      return;
    }
    const request = ++progressRequest;
    const current = generation;
    const save = persistRequest;
    try {
      const [stored, summaries] = await Promise.all([loadWorkspace(), loadWorkflowSummaries()]);
      if (disposed || busy || request !== progressRequest || current !== generation || save !== persistRequest) {
        return;
      }
      const before = active?.stage;
      workspace = stored;
      workflowSummaries = summaries.galleries;
      summaryFailed = false;
      if (active && details.stage === before) {
        details.stage = active.stage;
      }
    } catch {
      // What is on screen stays; opening Clients again reads it all.
    }
  }

  async function persist(shoots: Shoot[]) {
    if (busy) {
      return false;
    }
    const current = generation;
    const save = ++persistRequest;
    busy = true;
    error = '';
    message = '';
    try {
      // Only a stage the photographer changed: the one on screen may come from the gallery and be out of date (FL-2116).
      const stages = new Map(workspace.shoots.map(({ id, stage }) => [id, stage]));
      const saved = await saveWorkspace({
        revision: workspace.revision,
        shoots: shoots.map((shoot) => ({
          ...shoot,
          stage: stages.get(shoot.id) === shoot.stage ? undefined : shoot.stage,
        })),
      });
      if (disposed || current !== generation) {
        return false;
      }
      const before = active?.stage;
      workspace = saved;
      // As refreshProgress does: an untouched choice follows the gallery, or the next save would send the old one.
      if (active && details.stage === before) {
        details.stage = active.stage;
      }
      message = $t('frameleaf_photography_saved');
      return true;
    } catch (error_) {
      if (current === generation) {
        error = failure(error_);
      }
      return false;
    } finally {
      // Not tied to `generation`: a reload during the save must not leave the whole page disabled.
      if (save === persistRequest) {
        busy = false;
      }
    }
  }

  async function openShoot(id: string) {
    previewNote = null;
    activeId = id;
    const shoot = workspace.shoots.find((shoot) => shoot.id === id);
    if (!shoot) {
      activeId = null;
      if (isShootSection(section)) {
        section = 'shoots';
      }
      return;
    }
    lastShootId = id;
    details = { name: shoot.name, client: shoot.client, stage: shoot.stage };
    photos = [];
    nextCursor = null;
    selected = [];
    compareOpen = false;
    batchOpen = false;
    tab = 'all';
    eyeFilter = '';
    rejectClosedOpen = false;
    eyeSort = '';
    inspecting = null;
    versions = null;
    versionGeneration++;
    resetRatings();
    const current = ++detailGeneration;
    photoError = '';
    if (shoot.unavailable) {
      photoLoading = false;
      return;
    }
    photoLoading = true;
    try {
      const page = await loadPhotos(id);
      if (disposed || current !== detailGeneration) {
        return;
      }
      photos = page.photos;
      nextCursor = page.nextCursor;
    } catch (error_) {
      if (current === detailGeneration) {
        photoError = failure(error_);
      }
    } finally {
      if (current === detailGeneration) {
        photoLoading = false;
      }
    }
  }

  async function more() {
    if (!activeId || !nextCursor || photoLoading) {
      return;
    }
    const id = activeId;
    const current = detailGeneration;
    photoLoading = true;
    photoError = '';
    try {
      const page = await loadPhotos(id, nextCursor);
      if (disposed || current !== detailGeneration) {
        return;
      }
      const loaded = new Set(photos.map(({ id }) => id));
      photos = [...photos, ...page.photos.filter((photo) => !loaded.has(photo.id))];
      nextCursor = page.nextCursor;
    } catch (error_) {
      if (current === detailGeneration) {
        photoError = failure(error_);
      }
    } finally {
      if (current === detailGeneration) {
        photoLoading = false;
      }
    }
  }

  function closeShoot() {
    section = 'shoots';
    activeId = null;
    detailGeneration++;
    resetRatings();
    // After a failure, start over as before: it clears the message and reads everything again.
    void (error ? reload() : refreshProgress());
  }

  /** A tab under the shoot strip: Photographs is the open shoot itself, the rest are sections. */
  function openTab(tab: ShootTab) {
    section = tab === 'photos' ? 'shoots' : tab;
    if (tab === 'photos') {
      void refreshProgress();
    }
  }

  /** Opens a shoot straight into one of its sections (a next step, a card's action). */
  async function openShootAt(id: string, target: ClientsSection, half?: OrdersPart) {
    section = target;
    part = half ?? 'edit';
    await openShoot(id);
  }

  /** A shoot's page from the rail: of the open shoot, else of the shoot the rail names. */
  function openPage(page: ShootSection) {
    if (active) {
      section = page;
    } else if (railShoot) {
      void openShootAt(railShoot.id, page);
    }
  }

  /** 2.0's sidebar and the steps of a shoot. */
  function go(target: ClientsSection, half: OrdersPart = 'edit') {
    previewNote = null;
    if (target === 'shoots' && !active) {
      closeShoot();
    } else if (target === 'shoots') {
      openTab('photos');
    } else {
      part = half;
      section = target;
    }
  }

  /** The Client preview button in 2.0's shoot head; what it says when there is nothing to open. */
  let previewing = $state(false);
  let previewNote = $state<{ shoot: string; text: string; failed: boolean } | null>(null);
  async function preview(shoot: Shoot) {
    if (previewing) {
      return;
    }
    previewing = true;
    previewNote = null;
    const say = (text: string, failed: boolean) => {
      if (!disposed && activeId === shoot.id) {
        previewNote = { shoot: shoot.id, text, failed };
      }
    };
    try {
      if ((await openClientPreview(shoot.id, () => disposed)) === 'unpublished') {
        say($t('frameleaf_photography_client_preview_unpublished'), false);
      }
    } catch (error_) {
      say(failure(error_), true);
    } finally {
      previewing = false;
    }
  }

  /** What only 2.0 draws. Until it is here, and in the classic look, the page draws its classic self. */
  let parts = $state.raw<typeof import('$lib/frameleaf/look2-clients')>();
  $effect(() => {
    if (look.isV2 && !parts) {
      import('$lib/frameleaf/look2-clients')
        .then((loaded) => (parts = loaded))
        .catch(() => {
          // Offline, or an update replaced the file: the classic page still works.
        });
    }
  });
  const v2 = $derived(look.isV2 ? parts : undefined);
  $effect(() => {
    onOwnMenuChange?.(!!v2);
  });
  const subtitle = $derived(
    v2 && section === 'orders'
      ? $t(part === 'edit' ? 'frameleaf_clients2_edit_lead' : 'frameleaf_clients2_deliver_lead')
      : lead
        ? 'lead' in lead
          ? $t(lead.lead)
          : ''
        : active
          ? aboutShoot(active)
          : $t('frameleaf_photography_shoots_lead'),
  );
  /** The shoot whose own page is open in 2.0. */
  const v2Shoot = $derived(v2 && active && (section === 'shoots' || isShootSection(section)) ? active : undefined);

  /**
   * In 2.0 every page of Clients has its own address: opening one adds to the history, so Back and Reload work. A shoot
   * that is gone leaves none. `shown` is the address of the page on screen, `asked` the last one opened from outside.
   */
  const here = $derived(clientsQuery({ shoot: activeId ?? undefined, section, part }));
  // svelte-ignore state_referenced_locally
  let shown = here;
  // svelte-ignore state_referenced_locally
  let asked = here;
  let writing = $state(0);
  $effect(() => {
    if (!look.isV2 || here === shown) {
      return;
    }
    const last = new URLSearchParams(shown).get('shoot');
    const gone = !!last && untrack(() => workspace.shoots.every(({ id }) => id !== last));
    shown = here;
    untrack(() => writing++);
    void goto(`${Route.photography()}${here && `?${here}`}`, { reset: false, replace: gone })
      .catch(() => {})
      .finally(() => writing--);
  });
  // Back, Forward and a notification: the page follows the address. Not while this page's own is still on its way.
  $effect(() => {
    const next = clientsQuery({ shoot: initialShoot, section: initialSection ?? 'shoots', part: initialPart });
    if (writing > 0 || next === asked) {
      return;
    }
    asked = next;
    if (look.isV2 && next !== shown) {
      shown = next;
      untrack(() => follow({ shoot: initialShoot, section: initialSection ?? 'shoots', part: initialPart }));
    }
  });
  function follow(place: ClientsPlace) {
    previewNote = null;
    if (place.shoot && place.shoot !== activeId) {
      void openShootAt(place.shoot, place.section, place.part);
    } else if (place.shoot || place.section !== 'shoots') {
      part = place.part ?? 'edit';
      section = place.section;
    } else {
      closeShoot();
    }
  }

  function startShoot() {
    draft = emptyDraft(availableAlbums[0]?.id ?? '');
    newOpen = true;
  }

  async function create(event: SubmitEvent) {
    event.preventDefault();
    const shoot: Shoot = {
      ...draft,
      id: newRequestKey(),
      stage: 'Imported',
      unavailable: false,
      coverAssetId: null,
      assetCount: 0,
    };
    if (await persist([...workspace.shoots, shoot])) {
      newOpen = false;
      section = 'shoots';
      await openShoot(shoot.id);
    }
  }

  async function saveDetails(event: SubmitEvent) {
    event.preventDefault();
    if (
      active &&
      (await persist(workspace.shoots.map((shoot) => (shoot.id === activeId ? { ...shoot, ...details } : shoot))))
    ) {
      // The server never shows a stage behind the shoot's gallery (FL-2116).
      details.stage = active.stage;
    }
  }

  const showRating = (assetId: string, rating: number | null) => {
    photos = photos.map((photo) => (photo.id === assetId ? { ...photo, rating } : photo));
    if (inspecting?.id === assetId) {
      inspecting = { ...inspecting, rating };
    }
  };

  /**
   * Rates photographs at once and saves behind the grid. Requests for one photograph run in order;
   * a failure puts that tile back to what the server last accepted and offers a retry on the tile.
   */
  /** Shows the rating at once and queues each save; each returned promise says whether that photo's save landed. */
  function rate(ids: string[], rating: number | null): Promise<boolean>[] {
    if (!activeId) {
      return [];
    }
    const shootId = activeId;
    const current = ratingGeneration;
    message = '';
    // One pass over the grid for the whole selection, not one per photograph.
    const byId = new Map(photos.map((photo) => [photo.id, photo]));
    const rated = new Set<string>();
    const results: Promise<boolean>[] = [];
    for (const assetId of ids) {
      const photo = byId.get(assetId);
      if (!photo?.canRate) {
        continue;
      }
      if (!confirmed.has(assetId)) {
        confirmed.set(assetId, photo.rating);
      }
      const mine = (turn.get(assetId) ?? 0) + 1;
      turn.set(assetId, mine);
      rated.add(assetId);
      ratingsSaving++;
      const save = async () => {
        try {
          await ratePhoto(shootId, assetId, rating);
          if (!disposed && current === ratingGeneration) {
            confirmed.set(assetId, rating);
          }
          return true;
        } catch {
          if (!disposed && current === ratingGeneration && turn.get(assetId) === mine) {
            showRating(assetId, confirmed.get(assetId) ?? null);
            ratingFailed = { ...ratingFailed, [assetId]: rating };
          }
          return false;
        } finally {
          if (!disposed && current === ratingGeneration) {
            ratingsSaving--;
            if (ratingsSaving === 0 && Object.keys(ratingFailed).length === 0) {
              message = $t('frameleaf_photography_ratings_saved');
            }
          }
        }
      };
      const result = (queue.get(assetId) ?? Promise.resolve()).then(save);
      queue.set(assetId, result);
      results.push(result);
    }
    if (rated.size === 0) {
      return results;
    }
    photos = photos.map((photo) => (rated.has(photo.id) ? { ...photo, rating } : photo));
    if (inspecting && rated.has(inspecting.id)) {
      inspecting = { ...inspecting, rating };
    }
    if (Object.keys(ratingFailed).some((id) => rated.has(id))) {
      ratingFailed = Object.fromEntries(Object.entries(ratingFailed).filter(([id]) => !rated.has(id)));
    }
    justRated = [...justRated, ...rated];
    setTimeout(() => (justRated = justRated.filter((id) => !rated.has(id))), DURATION.slow);
    return results;
  }

  async function inspect(photo: Photo) {
    inspecting = photo;
    versions = null;
    versionError = '';
    const current = ++versionGeneration;
    versionsLoading = true;
    try {
      const saved = await getAssetDevelop({ id: photo.id });
      if (!disposed && current === versionGeneration) {
        versions = saved;
      }
    } catch (error_) {
      if (current === versionGeneration) {
        versionError = failure(error_);
      }
    } finally {
      if (current === versionGeneration) {
        versionsLoading = false;
      }
    }
  }

  /** Makes a photograph the current one: the keys act on it and its details show beside the grid. */
  function choose(photo: Photo) {
    selected = photo.canRate ? [photo.id] : [];
    void inspect(photo);
  }

  /** How many tiles share the first row, so Up and Down move by a row. */
  const columns = () => {
    const tiles = [...(grid?.querySelectorAll<HTMLElement>('.phw-photo') ?? [])];
    return Math.max(1, tiles.filter((tile) => tile.offsetTop === tiles[0]?.offsetTop).length);
  };

  function onCullingKey(event: KeyboardEvent) {
    if (
      section !== 'shoots' ||
      !active ||
      newOpen ||
      rejectClosedOpen ||
      bulkOpen ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey
    ) {
      return;
    }
    // Focus inside the grid (a clicked thumbnail, a star) still culls; any other control keeps its keys.
    const inGrid = event.target instanceof HTMLElement && !!event.target.closest('.phw-photo-grid');
    // FL-1637: E shows or hides the face boxes (in Compare too); Shift E asks before rejecting closed eyes.
    if (event.key.toLowerCase() === 'e') {
      const inField =
        event.target instanceof HTMLElement &&
        (event.target.isContentEditable || !!event.target.closest('input, textarea, select'));
      if ((inField && !inGrid) || event.repeat) {
        return;
      }
      if (!event.shiftKey) {
        event.preventDefault();
        eyeBoxes = !eyeBoxes;
      } else if (!compareOpen && closedToReject.length > 0) {
        event.preventDefault();
        rejectClosedOpen = true;
      }
      return;
    }
    if (compareOpen) {
      return;
    }
    if (!inGrid && typingInto(event.target)) {
      return;
    }
    const currentId = inspecting?.id ?? selected.at(-1);
    if (['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp'].includes(event.key)) {
      if (visible.length === 0) {
        return;
      }
      const index = visible.findIndex((photo) => photo.id === currentId);
      const step =
        event.key === 'ArrowRight'
          ? 1
          : event.key === 'ArrowLeft'
            ? -1
            : event.key === 'ArrowDown'
              ? columns()
              : -columns();
      const target = index === -1 ? 0 : index + step;
      const next = visible[target];
      event.preventDefault();
      if (!next) {
        return;
      }
      choose(next);
      void tick().then(() =>
        grid?.querySelector<HTMLElement>(`[data-photo-id="${CSS.escape(next.id)}"] .phw-open-photo`)?.focus(),
      );
    } else if (/^[0-5xX]$/.test(event.key)) {
      const targets = selected.length > 0 ? selected : inspecting?.canRate ? [inspecting.id] : [];
      if (targets.length === 0) {
        return;
      }
      event.preventDefault();
      void rate(targets, event.key.toLowerCase() === 'x' ? -1 : event.key === '0' ? null : Number(event.key));
    }
  }

  /** The studio's name and mark at the top of the rail (approved design, 2026-11-04); the account name until it loads. */
  let studio = $state<Pick<Brand, 'name' | 'logoInitials' | 'logoAssetId'> | null>(null);
  let studioLogoFailed = $state(false);
  async function loadStudio() {
    try {
      const { brand } = await loadBrand();
      if (!disposed) {
        studio = brand;
        studioLogoFailed = false;
      }
    } catch {
      // The rail keeps the account name; Branding shows the error where it can be fixed.
    }
  }
  let headerActions = $state<HTMLElement>();
  let lastSection: string | null = null;
  $effect(() => {
    // After Branding, show what was saved there.
    if (lastSection === 'branding' && section !== 'branding') {
      void loadStudio();
    }
    lastSection = section;
  });

  async function loadStyle() {
    const userId = authManager.user.id;
    try {
      const profile = await getDevelopStyle();
      if (!disposed && authManager.user.id === userId) {
        styleAvailable = profile.learnedEdits !== null;
      }
    } catch {
      if (!disposed && authManager.user.id === userId) {
        styleAvailable = false;
      }
    }
  }

  onMount(() => {
    void reload();
    void loadStyle();
    void loadStudio();
    return onLibraryAccessChange(() => {
      generation++;
      detailGeneration++;
      versionGeneration++;
      resetRatings();
      section = 'shoots';
      workspace = { revision: null, shoots: [] };
      workflowSummaries = [];
      summaryFailed = false;
      activeId = null;
      photos = [];
      inspecting = null;
      versions = null;
      styleBatch = undefined;
      styleRequest = undefined;
      styleAvailable = false;
      if (authManager.authenticated) {
        void loadStyle();
      }
      selected = [];
      compareOpen = false;
      batchOpen = false;
      busy = false;
      newOpen = false;
      draft = emptyDraft();
      details = { name: '', client: '', stage: 'Imported' };
      message = '';
      error = '';
      if (authManager.authenticated) {
        void reload();
      }
    }, authManager.user.id);
  });
  onDestroy(() => {
    disposed = true;
    generation++;
    detailGeneration++;
    versionGeneration++;
    ratingGeneration++;
  });
</script>

<svelte:window onkeydown={onCullingKey} />

{#snippet saveStatus()}
  <span class="phw-save">
    <PhotographyStatus
      state={busy || ratingsSaving > 0 ? 'saving' : message ? 'saved' : 'idle'}
      savingLabel={$t('frameleaf_photography_saving')}
      savedLabel={message}
    />
  </span>
{/snippet}
{#snippet studioMark()}
  <div class="phw-studio-brand">
    <span class="phw-brand-mark"
      >{#if studio?.logoAssetId && !studioLogoFailed}<img
          src={logoThumbnailUrl(studio.logoAssetId)}
          alt=""
          onerror={() => (studioLogoFailed = true)}
        />{:else if studio?.logoInitials}{studio.logoInitials}{:else}<Icon
          icon={mdiCameraIris}
          size="1.2rem"
          aria-hidden={true}
        />{/if}</span
    >
    <div>
      <strong>{studio?.name || authManager.user.name}</strong><small>{$t('frameleaf_photography')}</small>
    </div>
  </div>
{/snippet}

<div class="phw" class:fl2-clients={!!v2}>
  {#if v2}<v2.ClientsNav
      {section}
      prints={printStoreOffered}
      {busy}
      {removing}
      onOpen={(page) => (page === 'shoots' ? closeShoot() : go(page))}
      {onRemoveFromTopBar}
      studio={studioMark}
      bind:nav={railNav}
    />{:else}<aside class="phw-rail">
      <a class="phw-return" href={Route.photos()}
        ><Icon icon={mdiArrowLeft} size="1rem" aria-hidden={true} />{$t('frameleaf_photography_back_to_library')}</a
      >
      {@render studioMark()}
      <nav aria-label={$t('frameleaf_photography')} bind:this={railNav}>
        <button
          type="button"
          aria-current={section === 'shoots' ? 'page' : undefined}
          disabled={busy}
          onclick={closeShoot}
          ><Icon icon={mdiCameraOutline} size="1.2rem" aria-hidden={true} />{$t('frameleaf_photography_shoots')}</button
        >
        {#if railShoot}
          <p
            class="phw-rail-heading"
            title={$t('frameleaf_photography_pages_for', { values: { name: railShoot.name } })}
          >
            <Icon icon={mdiCameraOutline} size="0.8rem" aria-hidden={true} /><span>{railShoot.name}</span>
          </p>
          {#each shootPages as page (page.id)}
            <button
              type="button"
              aria-current={section === page.id ? 'page' : undefined}
              disabled={busy}
              onclick={() => openPage(page.id)}
              ><Icon icon={page.icon} size="1.2rem" aria-hidden={true} />{$t(shootSectionKeys[page.id])}</button
            >
          {/each}
        {/if}
        <p class="phw-rail-heading">{$t('frameleaf_photography_studio_heading')}</p>
        {#each studioPages.filter(({ id }) => id !== 'print-store' || printStoreOffered) as page (page.id)}
          <button
            type="button"
            aria-current={section === page.id ? 'page' : undefined}
            disabled={busy}
            onclick={() => (section = page.id)}
            ><Icon icon={page.icon} size="1.2rem" aria-hidden={true} />{$t(page.name)}</button
          >
        {/each}
      </nav>
      <div class="phw-rail-bottom">
        <Icon icon={mdiShieldCheckOutline} size="1.3rem" aria-hidden={true} />
        <p>
          {$t('frameleaf_photography_originals_local')}<small
            >{$t('frameleaf_photography_originals_local_detail')}</small
          >
        </p>
        <a href={Route.rawSupport()}
          >{$t('frameleaf_photography_raw_compatibility')}
          <Icon icon={mdiChevronRight} size="1rem" aria-hidden={true} /></a
        >
        {#if onRemoveFromTopBar}
          <button type="button" class="phw-remove-top-bar" disabled={removing} onclick={onRemoveFromTopBar}
            >{$t('frameleaf_clients_remove_from_top_bar')}
            <Icon icon={mdiChevronRight} size="1rem" aria-hidden={true} /></button
          >
        {/if}
      </div>
    </aside>{/if}
  <div class="phw-workspace">
    {#if !v2Shoot}<header class="phw-header">
        <div>
          {#if !v2}<span class="phw-breadcrumb">{$t('frameleaf_photography')}</span>{/if}
          <h1>{v2 ? $menuName(studioPage?.name ?? v2.shootPageName(section, part)) : title}</h1>
          {#if subtitle || !v2}<p>{subtitle}</p>{/if}
        </div>
        <div class="phw-header-actions" bind:this={headerActions}>
          {@render saveStatus()}
          <!-- A shoot's own page has no New shoot (approved design, 2026-11-04). With no shoots yet the
             empty state carries New shoot, so the header does not show a second one (FL-1870). -->
          {#if section === 'shoots' && !active && (loading || !!error || workspace.shoots.length > 0)}
            <Button
              disabled={loading || busy || !!error || workspace.shoots.every((shoot) => shoot.unavailable)}
              onclick={() => (bulkOpen = true)}
            >
              {$t('frameleaf_photography_bulk_title')}
            </Button>
            <Button variant="primary" disabled={loading || busy || !!error} onclick={startShoot}
              ><Icon icon={mdiPlus} size="1rem" aria-hidden={true} />{$t('frameleaf_photography_new_shoot')}</Button
            >{:else if isShootSection(section) && workspace.shoots.length > 0}<select
              class="phw-shoot-picker"
              aria-label={$t('frameleaf_photography_current_shoot')}
              value={activeId ?? ''}
              disabled={busy}
              onchange={(event) => openShoot(event.currentTarget.value)}
              >{#if !active}<option value="" disabled>{$t('frameleaf_photography_choose_shoot')}</option
                >{/if}{#each workspace.shoots as shoot (shoot.id)}<option value={shoot.id}>{shoot.name}</option
                >{/each}</select
            >{/if}
        </div>
      </header>{/if}
    {#if error}<InlineError
        compact
        message={error}
        onRetry={reload}
        retrying={loading}
        retryLabel={$t('frameleaf_photography_reload_shoots')}
      />{/if}
    <div class="phw-scroll" aria-busy={loading} bind:this={scroller}>
      <!-- 2.0: the top of a shoot scrolls with its page. -->
      {#if v2 && v2Shoot}<v2.ShootHead
          shoot={v2Shoot}
          shoots={workspace.shoots}
          about={aboutShoot(v2Shoot)}
          stage={$t(shootStageKeys[v2Shoot.stage])}
          {section}
          {part}
          lead={lead ? subtitle : undefined}
          next={v2Shoot.unavailable || summaryFailed ? null : nextAction(v2Shoot)}
          {busy}
          {previewing}
          status={saveStatus}
          onBack={closeShoot}
          onChoose={openShoot}
          onGo={go}
          onPreview={() => preview(v2Shoot)}
        />
        {#if previewNote?.shoot === v2Shoot.id}<div class="fl2-cl-note">
            <p role={previewNote.failed ? 'alert' : 'status'}>{previewNote.text}</p>
            {#if !previewNote.failed && section !== 'galleries'}<Button onclick={() => go('galleries')}
                >{$t('frameleaf_photography_section_gallery')}</Button
              >{/if}
          </div>{/if}
      {/if}
      {#if section === 'settings'}<PhotographyStyle onChanged={(learned) => (styleAvailable = learned)} />
      {:else if section === 'branding'}<PhotographyBranding
          photoId={samplePhotoId}
          onSaved={() => {
            void loadStudio();
            void reload();
          }}
          onDesignWatermark={() => (section = 'watermarks')}
        />
      {:else if section === 'watermarks'}<PhotographyWatermarks
          photoId={samplePhotoId}
          {headerActions}
          onBranding={() => (section = 'branding')}
        />
      {:else if section === 'publishing'}<PhotographyPublishing />
      {:else if section === 'website'}<PhotographyWebsite
          shoots={workspace.shoots}
          {headerActions}
          onEditBrand={() => (section = 'branding')}
        />
      {:else if section === 'contracts'}
        <PhotographyContracts />
      {:else if section === 'invoices'}
        <PhotographyInvoices />
      {:else if section === 'campaigns'}
        <PhotographyCampaigns shoots={workspace.shoots} />
      {:else if section === 'payments'}
        <PhotographyPayments studioName={studio?.name ?? ''} />
      {:else if section === 'print-store' && featureFlagsManager.value.prints}
        <!-- FL-1070: loaded when opened, like Bookings (bundle budget). -->
        {#await import('$lib/components/frameleaf/prints/PrintStore.svelte') then { default: PrintStore }}
          <PrintStore available={featureFlagsManager.value.printStore} />
        {/await}
      {:else if section === 'inquiries'}
        <!-- FL-2116: loaded when opened, like Bookings (bundle budget). -->
        {#await import('$lib/components/frameleaf/PhotographyInquiries.svelte') then { default: PhotographyInquiries }}
          <PhotographyInquiries />
        {/await}
      {:else if section === 'booking-types'}
        <!-- FL-1606: loaded when opened, so it isn't part of what /photography loads up front (bundle budget). -->
        {#await import('$lib/components/frameleaf/PhotographyBookings.svelte') then { default: PhotographyBookings }}
          <PhotographyBookings />
        {/await}
      {:else if section === 'payment-links'}
        <PhotographyPaymentLinks onSetUpPayments={() => (section = 'payments')} />
      {:else if isShootSection(section)}
        {#if active}{#key `${active.id}:${section}`}<PhotographyWorkflow
              shoot={active}
              panel={section === 'galleries' ? 'publishing' : section}
              part={v2 && part}
              bare={!!v2}
              onSection={openTab}
              onGalleries={() => (section = 'galleries')}
              onWatermarks={() => (section = 'watermarks')}
              onProgress={v2 &&
                (() => {
                  previewNote = null;
                  void refreshProgress();
                })}
              onSaveBrief={(brief) =>
                persist(workspace.shoots.map((shoot) => (shoot.id === active.id ? { ...shoot, ...brief } : shoot)))}
            />{/key}
        {:else if !loading}<EmptyState
            icon={mdiCameraOutline}
            title={$t('frameleaf_photography_choose_shoot')}
            message={$t('frameleaf_photography_choose_shoot_body')}
            action={{ label: $t('frameleaf_photography_shoots'), onClick: closeShoot }}
          />{/if}
      {:else if loading}
        <div class="phw-shoot-grid" role="status" aria-label={$t('frameleaf_photography_loading_shoots')}>
          {#each [0, 1, 2] as placeholder (placeholder)}<Skeleton variant="block" height="240px" />{/each}
        </div>
      {:else if active}
        {#if !v2}<div class="phw-shoot-top">
            <Button disabled={busy} onclick={closeShoot}
              ><Icon icon={mdiArrowLeft} size={ICON_SIZE.md} aria-hidden={true} />{$t(
                'frameleaf_photography_shoots_all',
              )}</Button
            >
            <div class="phw-stages" aria-label={$t('frameleaf_photography_shoot_progress')}>
              {#each shootStages as stage, index (stage)}<span class:done={index <= shootStages.indexOf(active.stage)}
                  ><i>{index + 1}</i>{$t(shootStageKeys[stage])}</span
                >{/each}
            </div>
          </div>
          <PhotographyShootTabs current="photos" onSection={openTab} />{/if}
        {#if active.unavailable}<EmptyState
            icon={mdiCameraOutline}
            title={$t('frameleaf_photography_album_unavailable')}
            message={$t('frameleaf_photography_album_unavailable_body')}
            action={{
              label: $t('frameleaf_photography_remove_shoot'),
              disabled: busy,
              onClick: () =>
                void persist(workspace.shoots.filter(({ id }) => id !== activeId)).then((saved) => {
                  if (saved) {
                    closeShoot();
                  }
                }),
            }}
          />
        {:else}<div class="phw-detail-layout">
            <section class="phw-contact-sheet">
              <div class="phw-contact-toolbar">
                <div class="phw-tabs" role="group" aria-label={$t('frameleaf_photography_photo_filter')}>
                  {#each photoFilters as name (name)}<button
                      type="button"
                      aria-pressed={tab === name}
                      onclick={() => {
                        tab = name;
                        selected = [];
                      }}
                      >{photoFilterLabel(name)}<small>{photos.filter((photo) => matches(photo, name)).length}</small
                      ></button
                    >{/each}
                </div>
                {#if active.albumId}<a class="phw-add-photos" href={Route.viewAlbum({ id: active.albumId })}
                    ><Icon icon={mdiImport} size="1.125rem" aria-hidden={true} />{$t(
                      'frameleaf_photography_add_photos_in_album',
                    )}</a
                  >{/if}
              </div>
              {#if eyesChecked}<div
                  class="phw-eye-tools"
                  role="group"
                  aria-label={$t('frameleaf_photography_eyes_tools')}
                >
                  <div class="phw-eye-chips" role="group" aria-label={$t('frameleaf_photography_eye_check')}>
                    {#each eyeFilters as filter (filter)}<Button
                        pressed={eyeFilter === filter}
                        onclick={() => {
                          eyeFilter = eyeFilter === filter ? '' : filter;
                          selected = [];
                        }}
                        ><Icon icon={eyeFilterIcons[filter]} size="1rem" aria-hidden={true} />{eyeFilterLabel(
                          filter,
                        )}<span class="sr-only">,&nbsp;</span><small>{eyeCounts[filter]}</small></Button
                      >{/each}
                  </div>
                  <label class="phw-eye-sort"
                    ><Icon icon={mdiSort} size="1rem" aria-hidden={true} /><select
                      aria-label={$t('frameleaf_photography_eyes_sort')}
                      bind:value={eyeSort}
                      ><option value="">{$t('frameleaf_photography_eyes_sort_capture')}</option><option value="worst"
                        >{$t('frameleaf_photography_eyes_sort_worst')}</option
                      ><option value="best">{$t('frameleaf_photography_eyes_sort_best')}</option></select
                    ></label
                  >
                  {#if eyesChecking > 0 && (eyeFilter || eyeSort)}<span class="phw-small" role="status"
                      >{$t('frameleaf_photography_eyes_checking', { values: { count: eyesChecking } })}</span
                    >{/if}
                  <span
                    class="phw-reject-closed"
                    title={closedToReject.length > 0
                      ? $t('frameleaf_photography_eyes_reject_shortcut')
                      : selected.length > 0
                        ? $t('frameleaf_photography_eyes_none_closed_selected')
                        : $t('frameleaf_photography_eyes_nothing_to_reject')}
                    ><Button disabled={closedToReject.length === 0} onclick={() => (rejectClosedOpen = true)}
                      ><Icon icon={mdiClose} size="1rem" aria-hidden={true} />{$t(
                        'frameleaf_photography_eyes_reject_closed',
                      )}</Button
                    ></span
                  >
                </div>{/if}
              <div class="phw-selection-tools">
                <label
                  ><input
                    type="checkbox"
                    aria-label={$t('frameleaf_photography_select_all_visible')}
                    disabled={visible.every((photo) => !photo.canRate)}
                    checked={visible.some((photo) => photo.canRate) &&
                      visible.filter((photo) => photo.canRate).every(({ id }) => selectedIds.has(id))}
                    onchange={(event) =>
                      (selected = event.currentTarget.checked
                        ? visible.filter((photo) => photo.canRate).map(({ id }) => id)
                        : [])}
                  />{selected.length > 0
                    ? $t('frameleaf_photography_selected_count', { values: { count: selected.length } })
                    : $t('frameleaf_photography_select_photos')}</label
                >{#if selected.length}<Button onclick={() => rate(selected, 4)}
                    >{$t('frameleaf_photography_keep')}</Button
                  ><Button onclick={() => rate(selected, -1)}>{$t('frameleaf_photography_reject')}</Button><Button
                    onclick={() => rate(selected, null)}>{$t('frameleaf_boards_rate_clear')}</Button
                  >{/if}
                {#if selected.length === 2}<Button onclick={() => (compareOpen = true)}
                    >{$t('frameleaf_photography_compare')}</Button
                  >{/if}
                {#if selected.length > 1}<Button onclick={() => (batchOpen = !batchOpen)} pressed={batchOpen}
                    >{$t('frameleaf_photography_batch_raw')}</Button
                  >{/if}
              </div>
              <p class="phw-small phw-keys-hint">
                {$t('frameleaf_photography_culling_hint')}
              </p>
              {#if batchOpen && selected.length > 1}<PhotographyNativeSync {photos} assetIds={selected} />{/if}
              {#if photoError}<InlineError
                  compact
                  message={photoError}
                  retrying={photoLoading}
                  onRetry={() => (photos.length > 0 ? more() : openShoot(active.id))}
                />{/if}
              <div class="phw-photo-grid" bind:this={grid}>
                {#each visible as photo (photo.id)}<article
                    class="phw-photo"
                    class:is-selected={selectedIds.has(photo.id) || inspecting?.id === photo.id}
                    class:is-rejected={photo.rating === -1}
                    data-photo-id={photo.id}
                  >
                    <div class="phw-photo-image">
                      <button
                        type="button"
                        class="phw-open-photo fl-no-press"
                        aria-label={$t('frameleaf_photography_inspect_photo', { values: { name: photo.fileName } })}
                        aria-current={inspecting?.id === photo.id ? 'true' : undefined}
                        onclick={() => choose(photo)}
                        ><PhotographyThumb src={cover(photo.id)} alt={photo.fileName} /></button
                      ><input
                        class="phw-photo-select"
                        type="checkbox"
                        aria-label={$t('frameleaf_photography_select_photo', { values: { name: photo.fileName } })}
                        disabled={!photo.canRate}
                        checked={selectedIds.has(photo.id)}
                        onchange={(event) =>
                          (selected = event.currentTarget.checked
                            ? [...selected, photo.id]
                            : selected.filter((id) => id !== photo.id))}
                      /><PhotographyEyeBadge eyes={photo.eyes} fileName={photo.fileName} /><span class="phw-raw"
                        >{photo.fileName.split('.').at(-1)?.toUpperCase()}{#if photo.stackCount > 1}
                          · {$t('frameleaf_photography_in_stack', { values: { count: photo.stackCount } })}{/if}</span
                      >{#if photo.currentRevisionId}<span class="phw-edited"
                          >{$t('frameleaf_photography_filter_edited')}</span
                        >{/if}
                    </div>
                    <div class="phw-photo-meta">
                      <span title={photo.fileName}>{photo.fileName}</span>
                      <div
                        class="phw-stars"
                        class:is-just-rated={justRated.includes(photo.id)}
                        role="group"
                        aria-label={$t('frameleaf_photography_rating_for', { values: { name: photo.fileName } })}
                      >
                        {#each [1, 2, 3, 4, 5] as rating (rating)}<button
                            type="button"
                            class="fl-no-press"
                            aria-label={$t('frameleaf_photography_rate_stars', {
                              values: { count: rating, name: photo.fileName },
                            })}
                            aria-pressed={photo.rating === rating}
                            disabled={!photo.canRate}
                            onclick={() => rate([photo.id], photo.rating === rating ? null : rating)}
                            ><Icon
                              icon={(photo.rating ?? 0) >= rating ? mdiStar : mdiStarOutline}
                              size="0.875rem"
                              aria-hidden={true}
                            /></button
                          >{/each}<button
                          type="button"
                          class="phw-reject fl-no-press"
                          aria-label={photo.rating === -1
                            ? $t('frameleaf_photography_restore_photo', { values: { name: photo.fileName } })
                            : $t('frameleaf_photography_reject_photo', { values: { name: photo.fileName } })}
                          aria-pressed={photo.rating === -1}
                          disabled={!photo.canRate}
                          onclick={() => rate([photo.id], photo.rating === -1 ? null : -1)}
                          ><Icon
                            icon={photo.rating === -1 ? mdiRestore : mdiClose}
                            size="0.875rem"
                            aria-hidden={true}
                          /></button
                        >
                      </div>
                      {#if Object.hasOwn(ratingFailed, photo.id)}
                        <p class="phw-rating-failed" role="alert">
                          {$t('frameleaf_photography_rating_not_saved')}
                          <button type="button" onclick={() => rate([photo.id], ratingFailed[photo.id])}
                            >{$t('frameleaf_error_retry')}</button
                          >
                        </p>
                      {/if}
                    </div>
                  </article>{/each}
              </div>
              {#if photoLoading}<div
                  class="phw-photo-grid"
                  role="status"
                  aria-label={$t('frameleaf_photography_loading_photos')}
                >
                  {#each [0, 1, 2, 3] as placeholder (placeholder)}<Skeleton variant="tile" />{/each}
                </div>{:else if visible.length === 0 && !photoError}<EmptyState
                  icon={mdiCameraOutline}
                  title={photos.length === 0
                    ? $t('frameleaf_photography_shoot_ready')
                    : eyeFilter === 'closed'
                      ? $t('frameleaf_photography_eyes_none_closed')
                      : eyeFilter === 'soft'
                        ? $t('frameleaf_photography_eyes_none_soft')
                        : eyeFilter === 'open'
                          ? $t('frameleaf_photography_eyes_none_open')
                          : tab === 'edited'
                            ? $t('frameleaf_photography_no_edited_photos')
                            : $t('frameleaf_photography_no_selected_photos')}
                  message={photos.length > 0
                    ? $t('frameleaf_photography_no_filtered_body')
                    : $t('frameleaf_photography_shoot_ready_body')}
                  secondaryAction={active.albumId
                    ? { label: $t('frameleaf_photography_open_album'), href: Route.viewAlbum({ id: active.albumId }) }
                    : undefined}
                />{/if}
              {#if nextCursor}<Button disabled={photoLoading} onclick={more}
                  >{$t('frameleaf_photography_load_more_photos')}</Button
                >{/if}
            </section>
            <aside class="phw-inspector">
              <div class="phw-inspector-cover" class:has-eye-boxes={eyeBoxes && !!inspecting?.eyes}>
                {#if inspecting || shootCover(active)}<PhotographyEyeBoxes eyes={inspecting?.eyes} on={eyeBoxes}
                    ><PhotographyThumb
                      src={eyeBoxes && inspecting?.eyes
                        ? eyePreview(inspecting.id, true)
                        : cover(inspecting?.id ?? shootCover(active)!)}
                      alt={inspecting?.fileName ?? active.name}
                      loading="eager"
                    /></PhotographyEyeBoxes
                  >{/if}
              </div>
              <div class="phw-inspector-body">
                {#if inspecting?.eyes}{@render eyeBoxToggle()}{#if eyeBoxes}<p class="phw-small">
                      {eyeFaceList(inspecting.eyes)}
                    </p>{/if}{/if}
                <h2>{heading('frameleaf_photography_shoot_details')}</h2>
                <form onsubmit={saveDetails}>
                  <label class="phw-field"
                    ><span>{$t('frameleaf_photography_shoot_name')}</span><input
                      required
                      maxlength="200"
                      bind:value={details.name}
                      disabled={busy}
                    /></label
                  ><label class="phw-field"
                    ><span>{$t('frameleaf_photography_client')}</span><input
                      required
                      maxlength="200"
                      bind:value={details.client}
                      disabled={busy}
                    /></label
                  ><label class="phw-field"
                    ><span>{$t('frameleaf_photography_stage')}</span><select bind:value={details.stage} disabled={busy}
                      >{#each shootStages as stage, index (stage)}<option
                          value={stage}
                          disabled={index < shootStages.indexOf('Proofing') && !!summaryFor(active.id)?.published}
                          >{$t(shootStageKeys[stage])}</option
                        >{/each}</select
                    ><small>{$t('frameleaf_photography_stage_hint')}</small></label
                  ><Button type="submit" disabled={busy || !!error}>{$t('frameleaf_photography_save_details')}</Button>
                </form>
                <dl class="phw-stats">
                  <div>
                    <dt>{$t('frameleaf_photography_stat_loaded')}</dt>
                    <dd>{photos.length}</dd>
                  </div>
                  <div>
                    <dt>{$t('frameleaf_photography_stat_kept')}</dt>
                    <dd>{photos.filter((photo) => (photo.rating ?? 0) >= 4).length}</dd>
                  </div>
                  <div>
                    <dt>{$t('frameleaf_photography_filter_edited')}</dt>
                    <dd>{photos.filter((photo) => photo.currentRevisionId && photo.rating !== -1).length}</dd>
                  </div>
                  <div>
                    <dt>{$t('frameleaf_photography_stat_rejected')}</dt>
                    <dd>{photos.filter((photo) => photo.rating === -1).length}</dd>
                  </div>
                </dl>
                {#if rawPhotos.length > 0}<a
                    class="phw-raw-editor fl-control primary"
                    href={Route.photographyDevelop({
                      shoot: active.id,
                      photo: inspecting && isRawName(inspecting.fileName) ? inspecting.id : undefined,
                      only: chosenRaw.length > 0 ? chosenRaw.join(',') : undefined,
                    })}
                    ><Icon icon={mdiTune} size="1rem" aria-hidden={true} />{chosenRaw.length > 0
                      ? $t('frameleaf_photography_open_raw_editor_count', { values: { count: chosenRaw.length } })
                      : $t('frameleaf_photography_open_raw_editor')}</a
                  >{:else if photos.length > 0}<p class="phw-small">{$t('frameleaf_photography_no_raw_photos')}</p>{/if}
                <Button disabled={styleBusy || photos.length === 0} onclick={() => applyStyle(active.id)}>
                  <Icon icon={mdiPaletteOutline} size="1rem" aria-hidden={true} />{$t(
                    'frameleaf_photography_style_apply',
                  )}
                </Button>
                {#if styleBatch?.shootId === active.id}
                  <p role="status">
                    {$t('frameleaf_photography_style_queued', { values: { count: styleBatch.result.versions.length } })}
                  </p>
                  {#if styleBatch.result.failed}<p role="alert">{$t('frameleaf_photography_style_failed')}</p>{/if}
                  {#if styleBatch.result.versions.length}
                    <Button disabled={styleBusy} onclick={() => undoStyle(styleBatch!.result.batchId)}
                      >{$t('undo')}</Button
                    >
                  {/if}
                {/if}
                {#if inspecting}<h3>{inspecting.fileName}</h3>
                  {#if active.albumId}<a
                      href={Route.viewAlbumAsset({ albumId: active.albumId, assetId: inspecting.id })}
                      >{$t('frameleaf_photography_open_photo_editor')}</a
                    >{/if}{#if versionsLoading}<p role="status">{$t('frameleaf_photography_loading_versions')}</p>
                  {:else if versionError}<InlineError
                      compact
                      message={versionError}
                      onRetry={() => inspect(inspecting!)}
                    />{:else if versions}<h3>{heading('frameleaf_photography_saved_versions')}</h3>
                    {#if versions.revisions.length === 0}<p>
                        {$t('frameleaf_photography_no_versions')}
                      </p>{/if}{#each versions.revisions as version (version.revision)}<p>
                        {version.label === 'My style'
                          ? $t('frameleaf_photography_style_label')
                          : (developLabel(version, $t) ??
                            $t('frameleaf_photography_version_number', {
                              values: { number: version.revision },
                            }))}{version.isCurrent ? ` · ${$t('frameleaf_photography_version_current')}` : ''}
                      </p>
                      {#if version.label === 'My style' && version.status === AssetDevelopRevisionStatus.Rendered}<img
                          class="max-w-full rounded-lg"
                          src={developFileUrl(inspecting.id, version.id)}
                          alt={$t('frameleaf_photography_style_label')}
                        />{/if}{/each}{/if}{/if}
                <p class="phw-small">
                  {$t(v2 ? 'frameleaf_clients2_inspector_hint' : 'frameleaf_photography_inspector_hint')}
                </p>
              </div>
            </aside>
          </div>{/if}
      {:else if !error}
        {#if workspace.shoots.length > 0}
          <div class="phx-metrics">
            <div>
              <small>{$t('frameleaf_photography_metric_active')}</small><strong>{activeShoots}</strong>
            </div>
            <div>
              <small>{$t('frameleaf_photography_metric_awaiting')}</small><strong
                >{summaryFailed ? '—' : awaitingSelections}</strong
              >
            </div>
            <div>
              <small>{$t('frameleaf_photography_metric_editing_queue')}</small><strong
                >{summaryFailed ? '—' : editingQueue}</strong
              >
            </div>
            {#if outstanding}<div>
                <small
                  >{outstanding.length === 1
                    ? $t('frameleaf_photography_metric_outstanding_currency', {
                        values: { currency: outstanding[0][0] },
                      })
                    : $t('frameleaf_photography_metric_outstanding')}</small
                ><strong
                  >{outstanding
                    .map(([currency, amount]) => money(amount, currency, outstanding.length === 1))
                    .join(' · ')}</strong
                >
              </div>{:else}<div>
                <small>{$t('frameleaf_photography_metric_unpaid')}</small><strong
                  >{summaryFailed ? '—' : workflowSummaries.reduce((total, row) => total + row.unpaidOrders, 0)}</strong
                >
              </div>{/if}
          </div>
          {#if summaryFailed}<InlineError
              compact
              message={$t('frameleaf_photography_summary_failed')}
              onRetry={reload}
              retrying={loading}
            />{/if}
          {#if nextSteps.length}<div class="phx-action-list">
              <div>
                <span class="phx-eyebrow">{$t('frameleaf_photography_next_steps_eyebrow')}</span>
                <h2>{$t('frameleaf_photography_next_steps_title')}</h2>
              </div>
              <div>
                {#each nextSteps as { shoot, action } (shoot.id)}<button
                    type="button"
                    disabled={busy}
                    onclick={() => openShootAt(shoot.id, action.section, action.part)}
                    ><Icon icon={action.icon} size="1.2rem" aria-hidden={true} /><span
                      ><strong>{shoot.name}</strong><small>{action.label}</small></span
                    ><Icon icon={mdiChevronRight} size="1rem" aria-hidden={true} /></button
                  >{/each}
              </div>
            </div>{/if}
          <div class="phw-tabs phd-project-filters" role="group" aria-label={$t('frameleaf_photography_shoot_status')}>
            {#each shootFilters as filter (filter)}<button
                type="button"
                aria-pressed={shootFilter === filter}
                onclick={() => (shootFilter = filter)}>{shootFilterLabel(filter)}</button
              >{/each}
          </div>
          <div class="phw-list-tools">
            <label class="phw-search"
              ><Icon icon={mdiMagnify} size="1.2rem" aria-hidden={true} /><input
                aria-label={$t('frameleaf_photography_search_shoots')}
                placeholder={$t('frameleaf_photography_search_shoots_placeholder')}
                bind:value={search}
              /></label
            ><select aria-label={$t('frameleaf_photography_sort_shoots')} bind:value={sort}
              ><option value="date">{$t('frameleaf_photography_sort_newest')}</option><option value="name"
                >{$t('frameleaf_photography_shoot_name')}</option
              ></select
            ><span>{$t('frameleaf_photography_shoot_count', { values: { count: listing.length } })}</span>
          </div>
        {/if}
        <div class="phw-shoot-grid">
          {#each listing as shoot (shoot.id)}{@const action = shoot.unavailable ? null : nextAction(shoot)}<button
              type="button"
              class="phw-shoot-card"
              onclick={() => openShoot(shoot.id)}
              ><div class="phw-shoot-image">
                {#if shootCover(shoot)}<PhotographyThumb src={cover(shootCover(shoot)!)} />{:else}<Icon
                    icon={mdiCameraOutline}
                    size="3rem"
                    aria-hidden={true}
                  />{/if}<span class="phw-status"
                  >{shoot.unavailable ? $t('frameleaf_photography_unavailable') : $t(shootStageKeys[shoot.stage])}</span
                >
              </div>
              <div class="phw-shoot-text">
                <strong>{shoot.name}</strong><span>{shoot.client}</span>
                {#if action}<small class="phx-card-action"
                    ><Icon icon={action.icon} size="0.875rem" aria-hidden={true} />{action.label}</small
                  >{/if}
                <footer>
                  <time datetime={shoot.date}>{dateLabel(shoot.date)}</time><span
                    >{shoot.assetCount === null
                      ? '—'
                      : $t('frameleaf_photography_photo_count', { values: { count: shoot.assetCount } })}
                    <Icon icon={mdiChevronRight} size="0.875rem" aria-hidden={true} /></span
                  >
                </footer>
              </div></button
            >{/each}
        </div>
        {#if listing.length === 0}<EmptyState
            icon={mdiCameraOutline}
            title={workspace.shoots.length > 0
              ? $t('frameleaf_photography_no_shoots_match')
              : $t('frameleaf_photography_shoots_start')}
            message={workspace.shoots.length > 0
              ? $t('frameleaf_photography_no_shoots_match_body')
              : $t('frameleaf_photography_shoots_start_body')}
            action={search
              ? { label: $t('frameleaf_photography_clear_search'), onClick: () => (search = '') }
              : workspace.shoots.length === 0
                ? { label: $t('frameleaf_photography_new_shoot'), icon: mdiPlus, onClick: startShoot, disabled: busy }
                : undefined}
          />{/if}
        <!-- Under a list of shoots only: beside the empty state it read as a stray line (FL-1870). -->
        {#if listing.length > 0}<div class="phw-list-footer">{$t('frameleaf_photography_list_footer')}</div>{/if}
      {/if}
    </div>
  </div>
  {#snippet eyeBoxToggle()}
    <div class="phw-eye-box-bar">
      <Button pressed={eyeBoxes} onclick={() => (eyeBoxes = !eyeBoxes)}
        ><Icon icon={eyeBoxes ? mdiEyeOutline : mdiEyeOffOutline} size="1rem" aria-hidden={true} />{$t(
          'frameleaf_photography_eye_check',
        )}<kbd>E</kbd></Button
      >
      {#if eyeBoxes}<ul class="phw-eye-box-legend" aria-label={$t('frameleaf_photography_eyes_legend')}>
          <li data-eyes="open">{$t('frameleaf_photography_eyes_open')}</li>
          <li data-eyes="soft">{$t('frameleaf_photography_eyes_soft')}</li>
          <li data-eyes="closed">{$t('frameleaf_photography_eyes_closed')}</li>
        </ul>{/if}
    </div>
  {/snippet}
  <Dialog title={$t('frameleaf_photography_compare_title')} closeLabel={$t('close')} bind:open={compareOpen} wide>
    {@render eyeBoxToggle()}
    <div class="phd-owner-compare">
      {#each photos.filter((photo) => selected.includes(photo.id)).slice(0, 2) as photo (photo.id)}
        <figure>
          <PhotographyEyeBoxes eyes={photo.eyes} on={eyeBoxes}
            ><img src={eyePreview(photo.id, eyeBoxes && !!photo.eyes)} alt={photo.fileName} /></PhotographyEyeBoxes
          >
          <figcaption>
            {photo.fileName}{#if active?.albumId}<a
                href={Route.viewAlbumAsset({ albumId: active.albumId, assetId: photo.id })}
                >{$t('frameleaf_photography_open_photo_editor')}</a
              >{/if}{#if eyeBoxes}<span class="phw-small">{eyeFaceList(photo.eyes)}</span>{/if}
          </figcaption>
        </figure>
      {/each}
    </div>
  </Dialog>
  <Dialog
    title={$t('frameleaf_photography_eyes_reject_title', { values: { count: closedToReject.length } })}
    closeLabel={$t('close')}
    bind:open={rejectClosedOpen}
  >
    <p>
      {selected.length > 0
        ? $t('frameleaf_photography_eyes_reject_body_selected')
        : $t('frameleaf_photography_eyes_reject_body_view')}
    </p>
    <ul class="phw-reject-list">
      {#each closedToReject as photo (photo.id)}<li>
          <PhotographyThumb src={cover(photo.id)} />
          <span><strong>{photo.fileName}</strong><small>{eyeFaceList(photo.eyes)}</small></span>
        </li>{/each}
    </ul>
    {#snippet actions()}
      <Button onclick={() => (rejectClosedOpen = false)}>{$t('cancel')}</Button>
      <Button variant="primary" initialFocus disabled={closedToReject.length === 0} onclick={rejectClosed}
        >{$t('frameleaf_photography_eyes_reject_confirm', { values: { count: closedToReject.length } })}</Button
      >
    {/snippet}
  </Dialog>

  <PhotographyBulkGalleries
    bind:open={bulkOpen}
    shoots={workspace.shoots.filter((shoot) => !shoot.unavailable)}
    onCreated={() => void reload()}
  />
  <Dialog
    title={$t('frameleaf_photography_new_shoot')}
    closeLabel={$t('close')}
    bind:open={newOpen}
    onRequestClose={() => {
      if (!busy) {
        newOpen = false;
      }
    }}
  >
    <form class="phw-new-shoot" onsubmit={create}>
      <label class="phw-field"
        ><span>{$t('frameleaf_photography_shoot_name')}</span><input
          required
          data-initial-focus
          maxlength="200"
          bind:value={draft.name}
          disabled={busy}
        /></label
      >
      <label class="phw-field"
        ><span>{$t('frameleaf_photography_client')}</span><input
          required
          maxlength="200"
          bind:value={draft.client}
          disabled={busy}
        /></label
      >
      <label class="phw-field"
        ><span>{$t('frameleaf_photography_shoot_type')}</span><select bind:value={draft.type} disabled={busy}
          >{#each shootTypes as type (type)}<option value={type}>{$t(shootTypeKeys[type])}</option>{/each}</select
        ></label
      >
      <label class="phw-field"
        ><span>{$t('frameleaf_photography_shoot_date')}</span><input
          required
          type="date"
          bind:value={draft.date}
          disabled={busy}
        /></label
      >
      <label class="phw-field"
        ><span>{$t('frameleaf_photography_source_album')}</span><select
          required
          bind:value={draft.albumId}
          disabled={busy}
          ><option value="" disabled>{$t('frameleaf_photography_choose_album')}</option
          >{#each availableAlbums as album (album.id)}<option value={album.id}>{album.albumName}</option>{/each}</select
        ></label
      >
      <p class="phw-small">
        {$t('frameleaf_photography_new_shoot_note')}
      </p>
      {#if availableAlbums.length === 0}<p>{$t('frameleaf_photography_no_albums')}</p>
        <a href={Route.newAlbum({ kind: 'album' })}>{$t('frameleaf_photography_create_album')}</a>{/if}
      {#if error}<p role="alert">{error}</p>{/if}
      <div class="phw-dialog-actions">
        <Button disabled={busy} onclick={() => (newOpen = false)}>{$t('cancel')}</Button><Button
          type="submit"
          variant="primary"
          disabled={busy || !draft.albumId}
          >{busy ? $t('frameleaf_photography_saving') : $t('frameleaf_photography_create_shoot')}</Button
        >
      </div>
    </form>
  </Dialog>
</div>

<style>
  /* PhotographyWorkspace.jsx `.phw-rail-bottom button`: a quiet text action under RAW compatibility. */
  .phw-remove-top-bar {
    display: flex;
    align-items: center;
    gap: var(--fl-space-1);
    min-height: 24px;
    margin-top: var(--fl-space-1);
    padding: var(--fl-space-1) 0;
    border: 0;
    border-radius: var(--fl-radius-xs);
    background: none;
    color: var(--fl-muted);
    font: inherit;
    font-size: var(--fl-font-micro);
    cursor: pointer;
  }
  .phw-remove-top-bar:hover:not(:disabled) {
    color: var(--fl-text);
  }
  .phw-remove-top-bar:focus-visible {
    outline: 2px solid var(--fl-accent);
    outline-offset: 2px;
  }
  .phw-remove-top-bar:disabled {
    cursor: default;
    opacity: 0.6;
  }
</style>
