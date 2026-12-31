<script lang="ts">
  /**
   * The Studio route (FL-88, `STU-201`; project persistence FL-89, `STU-202`).
   *
   * Svelte owns everything outside the editor: it authenticates, resolves the handoff
   * selection, probes what the deployment can run, builds the typed command bridge, owns the
   * project session (load, lease, autosave, history, review) and guards navigation while a
   * draft is unsaved. The React editor, when it is part of the build, is mounted by
   * `StudioHost` into a single element and is handed data and callbacks only — never the
   * SDK, never a token, never the API base URL.
   */
  import { beforeNavigate, goto, replaceState } from '$app/navigation';
  import { formatFinishedTime } from '$lib/frameleaf/activity';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { locale, type Translations } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';
  import { locale as numberLocale } from '$lib/stores/preferences.store';
  import { toastManager } from '@frameleaf/ui';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import StudioBundleExportDialog from '$lib/components/frameleaf/StudioBundleExportDialog.svelte';
  import { deliverySubmission, exportSubmission, type DeliverySubmission } from '$lib/frameleaf/studio/export-batch';
  import StudioExportDialog, {
    type StudioDeliveryChoice,
    type StudioExportChoice,
  } from '$lib/components/frameleaf/StudioExportDialog.svelte';
  import StudioEditorImportNotes from '$lib/components/frameleaf/StudioEditorImportNotes.svelte';
  import StudioSendToEditorDialog from '$lib/components/frameleaf/StudioSendToEditorDialog.svelte';
  import StudioHost from '$lib/components/frameleaf/StudioHost.svelte';
  import NavigationBar from '$lib/components/shared-components/navigation-bar/NavigationBar.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { Route } from '$lib/route';
  import {
    restoredVersionIdsIn,
    toStudioAssets,
    toStudioRestoredAsset,
    withHdrSources,
    withSourceTimecodes,
  } from '$lib/frameleaf/studio/assets';
  import { createStudioSourceResolution, studioSourceJson } from '$lib/frameleaf/studio/source-resolution';
  import { createStudioBridge } from '$lib/frameleaf/studio/bridge';
  import { createStudioCutoutServices } from '$lib/frameleaf/studio/cutout';
  import { activitySession } from '$lib/frameleaf/activity-session.svelte';
  import { decideStudioDraft, studioDraftHeld, studioDraftResult } from '$lib/frameleaf/studio/draft-staging';
  import { createStudioEngineCommandHandlers, createStudioGraphHistory } from '$lib/frameleaf/studio/engine-commands';
  import { registerFrameStudioEngine } from '$lib/frameleaf/studio/frame-engine';
  import { createStudioBundleHandlers } from '$lib/frameleaf/studio/bundles';
  import { isStudioExportJobSettled, takeStudioOpening, type StudioExportJob } from '$lib/frameleaf/studio/chrome';
  import { exportJobWithFilm } from '$lib/frameleaf/studio/export-job';
  import { studioBundlePollMs } from '$lib/frameleaf/studio/project-library';
  import { createStudioRestorationHandlers } from '$lib/frameleaf/studio/restoration-jobs';
  import type { StudioRestoreFocus } from '$lib/components/frameleaf/StudioRestorePanel.svelte';
  import { createStudioCommandEnvelope, type StudioCommandPayloads } from '$lib/frameleaf/studio/commands';
  import { createStudioHostRefresh, type StudioHostSnapshot } from '$lib/frameleaf/studio/capabilities';
  import { loadStudioEngine, pinnedFreecutRevision } from '$lib/frameleaf/studio/engine-loader';
  import {
    emptyStudioCapabilities,
    type StudioAuthContext,
    type StudioWorkspaceMode,
    type StudioCommandEngine,
    type StudioDraftResult,
    type StudioHostServices,
    type StudioEditorScope,
    type StudioPublicationReceipt,
    type StudioReceiptPage,
    type StudioProjectHandle,
    type StudioProjectImportRef,
    type StudioWorkspaceView,
  } from '$lib/frameleaf/studio/host-contract';
  import {
    createStudioRetentionApi,
    loadStudioProjectImports,
    uploadStudioProjectFont,
    uploadStudioProjectImport,
  } from '$lib/frameleaf/studio/project-imports';
  import {
    onStudioImportSessionRetired,
    reconcileRetainedImports,
    submitRetainedImport,
  } from '$lib/frameleaf/studio/import-retention';
  import type { Rational } from '$lib/frameleaf/studio/rational-time';
  import {
    createStudioPreviewClient,
    createStudioPreviewRequestGate,
    idleStudioPreviewView,
    unsavedStudioPreviewView,
    type StudioPreviewClient,
    type StudioPreviewView,
  } from '$lib/frameleaf/studio/preview';
  import { createStudioPreviewTransport } from '$lib/frameleaf/studio/preview-transport';
  import {
    createStudioPreviewStream,
    offStudioStreamView,
    type StudioStreamView,
  } from '$lib/frameleaf/studio/preview-stream';
  import { createStudioPreviewStreamTransport } from '$lib/frameleaf/studio/preview-stream-transport';
  import { rational } from '$lib/frameleaf/studio/rational-time';
  import { coverAssetsOf, inCoverTurn, offerCover } from '$lib/frameleaf/studio/project-cover';
  import {
    addSequenceToGraph,
    duplicateSequenceInGraph,
    isEmptyStudioSequenceExport,
    listStudioProjectSequences,
    nextStudioSequenceName,
    removeSequenceFromGraph,
    renameSequenceInGraph,
    setActiveSequenceInGraph,
  } from '$lib/frameleaf/studio/sequences';
  import {
    createStudioProjectSession,
    isEmptyStudioExport,
    studioProjectSize,
    STUDIO_DRAFT_PROJECT_ID,
    type StudioProjectSessionState,
  } from '$lib/frameleaf/studio/project-session';
  import { createStudioLeasePresence } from '$lib/frameleaf/studio/lease-presence';
  import { saveStudioWork, studioUnsavedKey } from '$lib/frameleaf/studio/save-work';
  import { loadStudioWorkspace, saveStudioWorkspaceLayout } from '$lib/frameleaf/studio/workspace';
  import { readEditorContinuity, reportStudioPlayhead } from '$lib/frameleaf/editor-continuity';
  import { downloadBlob, getPeopleThumbnailUrl, getProfileImageUrl } from '$lib/utils';
  import {
    studioCaptionExportSidecars,
    studioCaptionLanguageTracks,
    studioCaptionSidecarName,
  } from '$lib/frameleaf/studio/caption-languages';
  import { createCloudCaptionServices, type StudioCloudCaptionRequest } from '$lib/frameleaf/studio/cloud-captions';
  import CloudJobDialog from '$lib/components/frameleaf/cloud/CloudJobDialog.svelte';
  import { estimateRange } from '$lib/frameleaf/cloud-jobs';
  import StudioCloudReceipts from '$lib/components/frameleaf/StudioCloudReceipts.svelte';
  import { getCloudManager } from '$lib/managers/get-cloud-manager.svelte';
  import { handleError } from '$lib/utils/handle-error';
  import { createStudioLibraryServices } from '$lib/frameleaf/studio/library-search';
  import { sessionAccess } from '$lib/frameleaf/session-access.svelte';
  import {
    type AssetResponseDto,
    type PersonResponseDto,
    AssetRestorationMode,
    MediaOperationDestination,
    MediaOperationStatus,
    createStudioCutout,
    createStudioExport,
    createStudioExportBatch,
    StudioDeliveryDestination,
    StudioDeliveryShape,
    StudioExportShape,
    LookWorkspace,
    getStudioCutout,
    getStudioCutoutSubjects,
    getMediaOperation,
    getStudioExports,
    resolveStudioProjectSource,
    getStudioRestoredVersion,
    isHttpError,
    StudioExportSubtitleMode,
    translateStudioCaptions,
    estimateStudioTranscription,
    getStudioTranscription,
    listMlDestinations,
    MlDestinationKind,
    updateStudioProject,
    type StudioRestoredVersionDto,
  } from '@frameleaf/sdk';
  import {
    studioKeepsHdrPicture,
    studioMixesHdrKinds,
    studioRenderRefusalFromError,
    studioRenderRefusalKey,
  } from '$lib/frameleaf/studio/render-output';
  import { openFileUploadDialog } from '$lib/utils/file-uploader';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  // The built Freecut editor (studio/adapters/web), when this deployment has it (FL-88). Without the
  // build the loader answers `not-built` and the unavailable state says so.
  registerFrameStudioEngine();

  // Null until the probe answers, so the host does not call an unknown deployment deficient.
  let hostSnapshot = $state<StudioHostSnapshot | null>(null);
  const capabilities = $derived(hostSnapshot?.capabilities ?? null);
  const renderEvidence = $derived(hostSnapshot?.renderEvidence ?? []);
  let online = $state(true);
  let dirty = $state(false);
  let accessLost = $state(false);
  let preview = $state<StudioPreviewView>(idleStudioPreviewView());
  let sessionState = $state<StudioProjectSessionState | null>(null);
  /** Project-file and restoration jobs this session handed to Activity (FL-91, FL-115). */
  let queuedJobs = $state(0);
  /** The card this project was opened from in the project list, for the opening screen. */
  const opening = takeStudioOpening(untrack(() => data.projectId));
  /** Where the engine's playhead is, for pinning review comments (`Studio.jsx:1759`). */
  let playhead = $state<Rational | null>(null);
  /** FL-1545: choosing an import note's time moves the engine's playhead there. */
  let seekRequest = $state<{ id: number; num: number; den: number } | null>(null);
  /** Open review comments on the project, for the Review button's count. */
  let unresolvedComments = $state(0);
  /**
   * The account's workspace layout (FL-91, `STU-204`), stored on the server rather than in
   * Freecut's workspace folder. Undefined until read; the engine then starts from its defaults.
   */
  let workspace = $state<StudioWorkspaceView | undefined>(undefined);

  /**
   * Accepted restorations in the bin (FL-115): the ones chosen with Use in Studio, and the ones a
   * reopened project already places. Each is its own version beside its original; one that was
   * discarded or has expired stays listed as unavailable so the project fails visibly.
   */
  let restoredVersions = $state<StudioRestoredVersionDto[]>(untrack(() => data.restoredVersions));
  const restoredName = (version: StudioRestoredVersionDto) =>
    $t(
      version.mode === AssetRestorationMode.SmoothMotion
        ? 'frameleaf_studio_restored_name_smooth_motion'
        : 'frameleaf_studio_restored_name',
      { values: { name: version.originalFileName } },
    );
  /**
   * FL-636: library items the person brought in from the bin's Library view, after the handoff
   * selection. They are offered exactly like handoff items, so the eligibility check still applies
   * (a Locked one drops out when the session locks) and the server grants each when it is placed.
   */
  let libraryAdded = $state<AssetResponseDto[]>([]);
  const libraryAssets = $derived(
    toStudioAssets([
      ...data.assets,
      ...libraryAdded.filter((added) => data.assets.every((asset) => asset.id !== added.id)),
    ]),
  );
  const assets = $derived(
    withSourceTimecodes(
      withHdrSources(
        [...libraryAssets, ...restoredVersions.map((version) => toStudioRestoredAsset(version, restoredName(version)))],
        // FL-97: a project that places an HDR original is an HDR project
        sessionState?.resources?.hdrSources,
        sessionState?.resources?.hdrProxySources,
      ),
      // FL-1930: each placed video's own start timecode, for the clip info
      sessionState?.resources?.sourceTimecodes,
    ),
  );
  /**
   * Files kept with this project rather than the library (FL-103 recordings, FL-105 imports). Only
   * the owner reads them, and only a stored project has any.
   */
  let projectImports = $state<StudioProjectImportRef[]>([]);
  let receiptPage = $state<StudioReceiptPage | null>(null);
  let receiptsOpen = $state(false);
  let receiptsUnavailable = $state(false);
  let receiptsBusy = $state(false);
  let receiptOperation = $state<string | null>(null);
  let receiptRequest = 0;
  let importOrigin: { scope: StudioEditorScope; controller: AbortController } | undefined;
  const pendingPublications = new Map<string, AbortController>();
  const cancelledPublications = new Set<string>();
  const isImportScopeCurrent = (scope: StudioEditorScope) =>
    !accessLost &&
    !forbidden &&
    authManager.authenticated &&
    authManager.user.id === scope.userId &&
    sessionState?.access === 'owner' &&
    project.id === scope.projectId &&
    (project.graphVersion ?? 0) === scope.graphVersion;
  const detachImports = () => {
    importOrigin?.controller.abort();
    importOrigin = undefined;
    for (const controller of pendingPublications.values()) {
      controller.abort();
    }
    pendingPublications.clear();
    cancelledPublications.clear();
    receiptRequest++;
    receiptsBusy = false;
    projectImports = [];
    receiptPage = null;
    receiptsOpen = false;
    receiptsUnavailable = false;
    receiptOperation = null;
  };
  const readReceipts = async (cursor?: string) => {
    const origin = importOrigin;
    if (!origin || !isImportScopeCurrent(origin.scope)) {
      return;
    }
    const request = ++receiptRequest;
    const current = () => !origin.controller.signal.aborted && isImportScopeCurrent(origin.scope);
    receiptsBusy = true;
    receiptOperation = null;
    try {
      const page = await reconcileRetainedImports(
        createStudioRetentionApi(origin.controller.signal),
        origin.scope,
        current,
        cursor,
      );
      if (current() && request === receiptRequest) {
        receiptPage = page;
        receiptsUnavailable = false;
        const imports = new Map(projectImports.map((item) => [item.id, item]));
        for (const receipt of page.items) {
          if (receipt.state === 'published' && receipt.imported) {
            imports.set(receipt.importId, receipt.imported);
          }
        }
        projectImports = [...imports.values()];
      }
    } catch {
      if (current() && request === receiptRequest) {
        receiptsUnavailable = true;
        // A failed page says nothing about absence or an older page's next cursor.
      }
    } finally {
      if (current() && request === receiptRequest) {
        receiptsBusy = false;
      }
    }
  };
  const cancelPublication = async (importId: string, publicationId: string, scope: StudioEditorScope) => {
    const origin = importOrigin;
    if (!origin || origin.controller.signal.aborted || !isImportScopeCurrent(scope)) {
      throw new Error('origin_retired');
    }
    cancelledPublications.add(publicationId);
    pendingPublications.get(publicationId)?.abort();
    const result = await createStudioRetentionApi(origin.controller.signal).cancel(
      scope.projectId,
      importId,
      publicationId,
    );
    if (origin.controller.signal.aborted || !isImportScopeCurrent(scope)) {
      throw new Error('origin_retired');
    }
    if (result.status === 'already-published' && result.receipt.imported) {
      const kept = result.receipt.imported;
      projectImports = [...projectImports.filter((item) => item.id !== kept.id), kept];
    }
    if (receiptPage) {
      receiptPage = {
        ...receiptPage,
        items: receiptPage.items.map((item) => (item.publicationId === publicationId ? result.receipt : item)),
      };
    }
    return result;
  };
  const onCancelPublication = async (receipt: StudioPublicationReceipt) => {
    const origin = importOrigin;
    if (!origin) {
      return;
    }
    try {
      const result = await cancelPublication(receipt.importId, receipt.publicationId, origin.scope);
      receiptOperation =
        result.status === 'already-published'
          ? $t('frameleaf_studio_receipts_already_published')
          : result.receipt.cleanupPending
            ? $t('frameleaf_studio_receipts_cancelled_cleanup')
            : $t('frameleaf_studio_receipts_state_cancelled');
    } catch {
      if (!origin.controller.signal.aborted && isImportScopeCurrent(origin.scope)) {
        receiptOperation = $t('frameleaf_studio_receipts_cancel_unknown');
      }
    }
  };
  $effect(() => {
    const scope = { projectId: project.id, userId: auth.userId, graphVersion: project.graphVersion ?? 0 };
    const owner = sessionState?.access === 'owner';
    const retired = accessLost || forbidden;
    untrack(() => {
      detachImports();
      if (scope.projectId === STUDIO_DRAFT_PROJECT_ID || !owner || retired) {
        return;
      }
      const controller = new AbortController();
      importOrigin = { scope, controller };
      // Canonical imports reload independently of receipt pagination or discovery availability.
      void loadStudioProjectImports(scope.projectId, controller.signal)
        .then((loaded) => {
          if (controller.signal.aborted || !isImportScopeCurrent(scope)) {
            return;
          }

          const loadedIds = new Set(loaded.map((item) => item.id));
          // Keep an acknowledged publication that raced this canonical list snapshot.
          projectImports = [...loaded, ...projectImports.filter((item) => !loadedIds.has(item.id))];
        })
        .catch(() => {
          // Missing canonical media stays visibly unresolved in the editor.
        });
      void readReceipts();
    });
    return () => untrack(detachImports);
  });

  /** The library selection only: what a Save as copy link carries in `?assets=`. */
  const libraryAssetIds = $derived(libraryAssets.map((asset) => asset.id));
  const handoffAssetIds = $derived([
    ...libraryAssetIds,
    ...data.restoredVersions.filter((version) => version.available).map((version) => version.mediaId),
  ]);
  const unavailableRestorations = $derived(
    restoredVersions
      .filter((version) => !version.available && version.unavailable)
      .map((version) => ({ name: restoredName(version), reason: version.unavailable! })),
  );

  const user = $derived(authManager.user);

  const auth = $derived<StudioAuthContext>({
    userId: user.id,
    name: user.name,
    avatarUrl: user.profileImagePath ? getProfileImageUrl(user) : null,
    // The shell's resolved locale, so the editor formats times the same way the rest of
    // the app does rather than following the browser when the person chose otherwise.
    locale: $locale ?? globalThis.navigator?.language ?? 'en',
    // FL-1822: numbers follow "Dates and numbers", as everywhere else in the app.
    numberLocale: $numberLocale === 'default' ? undefined : $numberLocale,
  });

  /**
   * One editor instance. The lease is held per instance, so two tabs of the same account are
   * two clients; the id is never persisted, because a reload is a new instance by design.
   */
  const clientId =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? crypto.randomUUID()
      : `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  /**
   * The project session (FL-89): durable storage, the immutable revision chain, the write
   * lease and autosave. `?project=` reopens a saved project; without it the host starts an
   * in-memory draft that the first save creates on the server.
   */
  const session = createStudioProjectSession({
    clientId,
    projectId: data.projectId,
    name: $t('frameleaf_studio_untitled_project'),
    engineRevision: pinnedFreecutRevision,
    presence: createStudioLeasePresence(clientId),
    onChange: (next) => {
      sessionState = next;
    },
  });

  const project = $derived<StudioProjectHandle>(
    sessionState?.project ?? {
      id: data.projectId ?? STUDIO_DRAFT_PROJECT_ID,
      name: $t('frameleaf_studio_untitled_project'),
      revision: 0,
      graphDigest: null,
      leaseEpoch: 0,
      leaseExpiresAt: null,
      graph: null,
      // Nothing may be written before the session has decided who holds the lease.
      hasLease: false,
    },
  );

  /*
   * A reopened project brings its restored versions back into the bin (FL-115). Each is asked for once;
   * the server answers with the same decision the resolver makes, so a discarded or expired one is
   * listed as unavailable and one that is not this account's never appears.
   */
  const askedRestorations = new Set(untrack(() => data.restoredVersions.map((version) => version.restorationId)));
  $effect(() => {
    const wanted = restoredVersionIdsIn(project.graph).filter((id) => !askedRestorations.has(id));
    if (wanted.length === 0) {
      return;
    }
    for (const id of wanted) {
      askedRestorations.add(id);
    }
    void Promise.allSettled(wanted.map((id) => getStudioRestoredVersion({ id }))).then((results) => {
      const found = results
        .filter((result): result is PromiseFulfilledResult<StudioRestoredVersionDto> => result.status === 'fulfilled')
        .map((result) => result.value);
      if (found.length > 0) {
        restoredVersions = [...restoredVersions, ...found];
      }
    });
  });

  const saveStatus = $derived(sessionState?.status ?? 'loading');
  const forbidden = $derived(saveStatus === 'forbidden');
  const hostUserId = untrack(() => user.id);
  const capabilityRefresh = createStudioHostRefresh({
    hasAccess: () => !accessLost && !forbidden && authManager.authenticated && user.id === hostUserId,
    onChange: (snapshot) => {
      hostSnapshot = snapshot;
    },
  });
  $effect(() => {
    if (accessLost || forbidden || !authManager.authenticated || user.id !== hostUserId) {
      untrack(() => capabilityRefresh.invalidate());
    }
  });

  /** Writes are refused while a conflict or a lost lease waits for the person's decision. */
  const writable = $derived(
    project.hasLease && saveStatus !== 'conflict' && saveStatus !== 'lease-lost' && saveStatus !== 'loading',
  );

  /**
   * The remote preview (FL-96). The host owns it: it holds the transport, the frame cache and
   * the revision binding, and hands the engine only the resulting view. The engine asks for a
   * frame with a `preview.request` envelope and never touches the API.
   *
   * Preview is bound to the project session's *stored* revision (FL-89): the request names the
   * project and that revision number, and the server reads the graph from storage and resolves
   * it for this account. Nothing the host invents, and no graph, travels with it. An unsaved
   * draft has no stored revision, so it has nothing to preview.
   */
  const storedRevision = $derived(
    project.id !== STUDIO_DRAFT_PROJECT_ID && project.revision > 0 ? project.revision : null,
  );

  const createPreviewClient = (): StudioPreviewClient => {
    const client = createStudioPreviewClient({
      transport: createStudioPreviewTransport(),
      onChange: (next) => {
        // A client retired for another project may still be settling; only the live one paints.
        if (client === previewClient) {
          preview = next;
        }
      },
    });
    return client;
  };

  let previewClient = createPreviewClient();
  const previewRequestGate = createStudioPreviewRequestGate();

  /**
   * Streamed playback (FL-96). The host owns the WebRTC session as it owns the frame client: the
   * editor's transport drives it (`reportTransport`), and the host's server preview panel shows it —
   * the picture while playing, the exact frame while paused. It opens by itself when the editor
   * cannot decode locally. Bound to the stored revision like every preview.
   */
  let stream = $state<StudioStreamView>(offStudioStreamView());
  let serverPreviewOpen = $state(false);
  let localPreviewWithoutWebGpu = $state(false);
  const streamClient = createStudioPreviewStream({
    transport: createStudioPreviewStreamTransport(),
    onChange: (next) => {
      stream = next;
    },
  });

  $effect(() => {
    const projectId = project.id;
    const revision = storedRevision;
    untrack(() =>
      streamClient.setTarget(
        revision === null
          ? null
          : {
              projectId,
              revision,
              quality: 'standard',
              viewportWidth: 1280,
              viewportHeight: 720,
            },
      ),
    );
  });

  $effect(() => {
    const enabled = serverPreviewOpen && capabilities?.previewStreamWorker === true && !accessLost && !forbidden;
    untrack(() => streamClient.setEnabled(enabled));
  });

  $effect(() => {
    const next = online;
    untrack(() => streamClient.setOnline(next));
  });

  /** Retire the client and everything it cached, and start a fresh one. */
  const resetPreview = (): Promise<void> => {
    previewRequestGate.next();
    const outgoing = previewClient;
    previewClient = createPreviewClient();
    preview = idleStudioPreviewView();
    return outgoing.dispose();
  };

  /**
   * Keep the preview on the session's stored revision. When autosave, a restore or a reload
   * moves the head, every cached frame of the previous revision is released and the one on
   * screen is labelled stale; when the project itself changes (save as copy), nothing cached
   * for the old project survives.
   */
  let previewProjectId: string | null = null;
  $effect(() => {
    const projectId = project.id;
    const revision = storedRevision;
    untrack(() => {
      // A draft's first save only gives it an id; nothing was ever previewed for the draft, and
      // the request that triggered the save may already be in flight on this client.
      const replaced =
        previewProjectId !== null && previewProjectId !== STUDIO_DRAFT_PROJECT_ID && previewProjectId !== projectId;
      if (replaced) {
        void resetPreview();
      }
      previewProjectId = projectId;
      if (revision !== null) {
        previewClient.revisionAdvanced(revision);
      }
    });
  });

  /**
   * The editor's bundle export dialog (FL-91). It opens from the header's Export bundle button, or
   * when the editor asks for an export without saying whether to include copies of owned media;
   * then the editor's command waits here for the answer.
   */
  let exportDialogOpen = $state(false);
  /** Not reactive: the resolver of the editor command waiting for the dialog, if one is. */
  let pendingExportChoice: ((includeMedia: boolean | null) => void) | null = null;

  const settleExportChoice = (choice: boolean | null): boolean => {
    const resolve = pendingExportChoice;
    pendingExportChoice = null;
    resolve?.(choice);
    return resolve !== null;
  };

  const askIncludeMedia = () =>
    new Promise<boolean | null>((resolve) => {
      // One question at a time: an older one still waiting is answered as cancelled.
      settleExportChoice(null);
      pendingExportChoice = resolve;
      exportDialogOpen = true;
    });

  // Closing the dialog any way but Export answers a waiting editor command with a cancel.
  $effect(() => {
    if (!exportDialogOpen) {
      settleExportChoice(null);
    }
  });

  /**
   * Portable bundles (FL-91). Both commands queue a durable job and leave the open graph alone: an
   * export writes the stored revision, an import creates a new project. The person follows either
   * in Activity.
   */
  const bundleHandlers = createStudioBundleHandlers({
    project: () => ({
      id: project.id,
      revision: storedRevision ?? 0,
      saved: storedRevision !== null,
    }),
    askIncludeMedia,
    onQueued: () => {
      queuedJobs += 1;
      toastManager.primary($t('frameleaf_studio_bundle_queued'));
    },
    onRefused: (messageKey) => toastManager.danger($t(messageKey)),
  });

  /**
   * Canonical commands (FL-92). The engine's command runtime applies them to the session's graph in
   * its own document, apart from the editor; the result is staged like any other draft. Every graph
   * this session replaced is kept for `history.undo` / `history.redo`.
   */
  const history = createStudioGraphHistory();
  let commandEngine: Promise<StudioCommandEngine | null> | null = null;
  const engineForCommands = () => {
    commandEngine ??= loadStudioEngine()
      .then((resolution) =>
        resolution.status === 'available' && resolution.module.createCommandEngine
          ? resolution.module.createCommandEngine()
          : null,
      )
      .catch(() => null)
      .then((engine) => {
        // A runtime that could not start is tried again on the next command, not remembered.
        if (!engine) {
          commandEngine = null;
        }
        return engine;
      });
    return commandEngine;
  };
  const releaseCommandEngine = () => {
    const pending = commandEngine;
    commandEngine = null;
    void pending?.then((engine) => engine?.dispose());
  };

  const engineHandlers = createStudioEngineCommandHandlers({
    origin: () => session,
    projectId: () => project.id,
    graph: () => project.graph,
    revision: () => project.revision,
    assets: () => assets,
    projectImports: () => projectImports,
    commitRelink: async (graph, revision) => {
      if (dirty) {
        throw new Error('Save the current editor edits before relinking through a command');
      }
      const projectId = project.id;
      const userId = authManager.user.id;
      const version = project.graphVersion ?? 0;
      const result = await session.commitEditorDraft(
        graph,
        revision,
        version,
        () =>
          authManager.authenticated &&
          authManager.user.id === userId &&
          project.id === projectId &&
          (project.graphVersion ?? 0) === version,
      );
      return result.status === 'saved';
    },
    stage: (graph, commandIds, envelopes) => session.stage(graph, commandIds, envelopes),
    restore: async (revision) => (await saveWork()) && session.restore(revision),
    engine: engineForCommands,
    history,
  });

  // A different project, or a reload that discarded the draft, starts a fresh history.
  let historyProjectId: string | null = null;
  $effect(() => {
    const id = project.id;
    untrack(() => {
      if (historyProjectId !== null && historyProjectId !== STUDIO_DRAFT_PROJECT_ID && historyProjectId !== id) {
        history.clear();
      }
      historyProjectId = id;
    });
  });

  /**
   * The Restore tab (FL-115, FL-162). A command naming Frameleaf Cloud opens it on that source, where
   * the job is estimated and confirmed on its own; Use in Studio adds a finished version to the bin.
   */
  let restoreRequest = $state<{ assetId: string | null; focus: StudioRestoreFocus; nonce: number } | null>(null);
  /**
   * Basic or Advanced (the approved Studio's header switch, FL-1822), remembered per project in this
   * browser. Basic is the start, as in the approved Studio; Advanced shows the editor's advanced tools.
   */
  // An unsaved draft is not remembered: a new project starts in Basic, and the draft's choice
  // carries over to the project its first save (or Save as copy) creates.
  const modeKey = $derived(project.id === STUDIO_DRAFT_PROJECT_ID ? null : `frameleaf.studio.mode.${project.id}`);
  let mode = $state<StudioWorkspaceMode>('basic');
  const storeMode = (key: string, value: StudioWorkspaceMode) => {
    try {
      globalThis.localStorage?.setItem(key, value);
    } catch {
      // A private window without storage keeps the choice for this page only.
    }
  };
  $effect(() => {
    const key = modeKey;
    untrack(() => {
      if (!key) {
        return;
      }
      let stored: string | null = null;
      try {
        stored = globalThis.localStorage?.getItem(key) ?? null;
      } catch {
        // Unreadable storage keeps the current choice.
      }
      if (stored === 'basic' || stored === 'advanced') {
        mode = stored;
      } else {
        storeMode(key, mode);
      }
    });
  });
  $effect(() => {
    const value = mode;
    const key = untrack(() => modeKey);
    if (key) {
      storeMode(key, value);
    }
  });

  const openRestore = (assetId: string | null, focus: StudioRestoreFocus) => {
    restoreRequest = { assetId, focus, nonce: (restoreRequest?.nonce ?? 0) + 1 };
  };
  const restorationHandlers = createStudioRestorationHandlers({
    graph: () => project.graph,
    revision: () => project.revision,
    cancel: (operationId) => activitySession.cancel(operationId),
    onQueued: () => {
      queuedJobs += 1;
      toastManager.primary($t('frameleaf_studio_restore_queued'));
    },
    onRefused: (messageKey) => toastManager.danger($t(messageKey)),
    onConfirmOnCloud: (assetId, focus) => openRestore(assetId, focus),
  });
  const onUseRestoration = async (restoration: { id: string }) => {
    if (restoredVersions.some((version) => version.restorationId === restoration.id)) {
      toastManager.primary($t('frameleaf_studio_restored_already_in_bin'));
      return;
    }
    try {
      const version = await getStudioRestoredVersion({ id: restoration.id });
      askedRestorations.add(version.restorationId);
      restoredVersions = [...restoredVersions, version];
      toastManager.primary($t('frameleaf_studio_restored_added', { values: { name: restoredName(version) } }));
    } catch (error) {
      handleError(error, $t('frameleaf_studio_restored_add_failed'));
    }
  };

  const bridge = createStudioBridge({
    context: () => ({
      revision: project.revision,
      hasLease: writable,
      hasAccess: !accessLost && !forbidden && authManager.authenticated,
      online,
      capabilities: capabilities ?? emptyStudioCapabilities(),
    }),
    // Implemented here: the engine's graph commands and history (FL-92), the preview pair (FL-96)
    // and the bundle pair (FL-91). Every other row stays a typed extension point owned by a later
    // story and is rejected as `not-implemented` rather than silently no-oped.
    handlers: {
      ...engineHandlers,
      'preview.request': async (envelope) => {
        const payload = envelope.payload as StudioCommandPayloads['preview.request'];
        const request = previewRequestGate.next();

        // The server renders stored revisions only. Edits still waiting for the autosave
        // debounce are stored first, so the frame shows what the person is looking at rather
        // than the revision before their last change. A failed save leaves its own status.
        // A document the server refused is not sent again by moving the playhead.
        const refused = sessionState?.status === 'error' && sessionState.hasDraft;
        if (writable && !refused) {
          await saveStudioWork({ session });
        }

        if (!previewRequestGate.isCurrent(request)) {
          return project.revision;
        }

        const revision = storedRevision;
        if (revision === null) {
          preview = unsavedStudioPreviewView();
          return project.revision;
        }

        previewClient.request({
          projectId: project.id,
          revision,
          time: payload.at,
          quality: payload.quality,
          viewportWidth: payload.viewportWidth,
          viewportHeight: payload.viewportHeight,
        });
        // Preview changes nothing about the project, so the revision the bridge reports back is
        // the one the editor already holds.
        return project.revision;
      },
      'preview.release': async () => {
        // Retired and replaced rather than only disposed, so a later request still renders.
        await resetPreview();
        return project.revision;
      },
      'project.exportBundle': async (envelope) => {
        // A bundle is made from the stored revision, so edits waiting for autosave go first.
        // A project this window may not write (put away, lease lost, conflict) exports what is stored.
        if (writable && !(await saveWork())) {
          toastManager.danger($t('frameleaf_studio_bundle_export_failed'));
          throw new Error('The newest edits are not stored');
        }
        return bundleHandlers['project.exportBundle'](envelope);
      },
      'project.importBundle': (envelope) => bundleHandlers['project.importBundle'](envelope),
      // FL-115 / FL-162: restoration and Smooth motion jobs, preview first; the graph is unchanged.
      'job.enqueueRestoration': (envelope) => restorationHandlers['job.enqueueRestoration'](envelope),
      'job.enqueueInterpolation': (envelope) => restorationHandlers['job.enqueueInterpolation'](envelope),
      'job.cancel': (envelope) => restorationHandlers['job.cancel'](envelope),
    },
  });

  /**
   * The editor's own saves (FL-89 autosave; FL-92's "replace graph" draft primitive). The same rules
   * as a command decide it: access, connectivity, then the lease. The server checks the envelope
   * again before it stores anything.
   */
  const stageDraft = (
    graph: unknown,
    commandIds: readonly string[],
    baseRevision?: number,
    graphVersion?: number,
  ): Promise<StudioDraftResult> => {
    // Offline, after a lost lease or in a conflict the session keeps the draft and sends it when the
    // connection or the lease is back; only a session that may not hold a draft refuses it.
    const decision = decideStudioDraft(
      {
        accessLost,
        forbidden,
        authenticated: authManager.authenticated,
        access: sessionState?.access ?? null,
        status: saveStatus,
        conflict: sessionState?.conflict,
      },
      graph,
    );
    if (!decision.stage) {
      return Promise.resolve(decision.result);
    }
    // An editor draft always says what it was loaded from; without that it is not judged at all, and
    // it is never staged as the host's own graph (FL-174).
    if (baseRevision === undefined || graphVersion === undefined) {
      return Promise.resolve({ status: 'rejected', reason: 'invalid' });
    }
    // The session keeps `project.graph` on the newest draft (in a conflict too, never the head), so
    // history records this edit against the draft's own previous graph.
    const before = project.graph;
    const outcome = session.stageEditor(
      graph,
      commandIds.length > 0 ? commandIds : ['editor.save'],
      baseRevision,
      graphVersion,
    );
    const result = studioDraftResult(outcome, session.state.hasDraft);
    if (result.status === 'staged' && before) {
      history.record(before, graph);
    }
    return Promise.resolve(result);
  };

  const sourceController = new AbortController();
  let sourceEpoch = $state(0);
  let sourceIdentity = '';
  const sourceAuthority = () => {
    const identity = studioSourceJson({
      project,
      imports: projectImports,
      assets,
      online,
      userId: authManager.user.id,
      authenticated: authManager.authenticated,
      accessLost,
      forbidden,
      dirty,
      status: sessionState?.status,
      hasDraft: sessionState?.hasDraft,
      resources: sessionState?.resources,
      access: sessionState?.access,
      conflict: sessionState?.conflict,
      withheld: sessionState?.withheld,
    });
    if (identity !== sourceIdentity) {
      sourceIdentity = identity;
      sourceEpoch += 1;
    }
    return {
      userId: authManager.user.id,
      project,
      sourceEpoch,
      generation: 0,
      online,
      eligible:
        authManager.authenticated &&
        !accessLost &&
        !forbidden &&
        !dirty &&
        sessionState?.access === 'owner' &&
        sessionState?.status === 'saved' &&
        !sessionState.hasDraft &&
        !sessionState.conflict &&
        !sessionState.withheld &&
        sessionState.resources?.complete === true,
    };
  };
  $effect(() => {
    sourceAuthority();
  });
  const resolveSource = createStudioSourceResolution({
    authority: sourceAuthority,
    signal: sourceController.signal,
    resolve: (id, studioSourceResolutionRequestDto, signal) =>
      resolveStudioProjectSource({ id, studioSourceResolutionRequestDto }, { signal }),
  });
  // FL-639: Cut out the subject. A completed cut-out's matte is a project file; reload the files first.
  const cutouts = createStudioCutoutServices({
    projectId: () => project.id,
    api: {
      subjects: (id, clipId) => getStudioCutoutSubjects({ id, clipId }),
      create: (id, studioCutoutCreateDto) => createStudioCutout({ id, studioCutoutCreateDto }),
      get: (id, cutoutId) => getStudioCutout({ id, cutoutId }),
    },
    // The same origin checks as the canonical import load: a sign-out, relock or Save as copy while
    // the files reload must not write one project's files into another's list.
    matteKept: async () => {
      const origin = importOrigin;
      if (!origin || !isImportScopeCurrent(origin.scope)) {
        throw new Error('origin_retired');
      }
      const loaded = await loadStudioProjectImports(origin.scope.projectId, origin.controller.signal);
      if (origin.controller.signal.aborted || !isImportScopeCurrent(origin.scope)) {
        throw new Error('origin_retired');
      }
      const loadedIds = new Set(loaded.map((item) => item.id));
      projectImports = [...loaded, ...projectImports.filter((item) => !loadedIds.has(item.id))];
      await tick();
    },
  });
  const libraryServices = createStudioLibraryServices({
    language: () => $locale ?? 'en',
    elevated: () => sessionAccess.isElevated,
    offered: () => assets,
    adopt: async (records) => {
      const known = new Set(libraryAdded.map((asset) => asset.id));
      libraryAdded = [...libraryAdded, ...records.filter((asset) => !known.has(asset.id))];
      await tick();
    },
    personThumbnailUrl: (id) => getPeopleThumbnailUrl({ id } as PersonResponseDto),
  });
  /** The saved project and clip priced for this Cloud confirmation. */
  let cloudCaptions = $state<{
    request: StudioCloudCaptionRequest;
    current: () => boolean;
    estimate: (modelSku: string | null) => ReturnType<typeof estimateStudioTranscription>;
    resolve: (id: string | null) => void;
    /** FL-1429: set when the person moves on to the next clip of a batch, so closing isn't stopping. */
    skipped?: boolean;
  } | null>(null);
  /**
   * FL-1429: the batch being confirmed. Each clip's estimate fills in as it arrives; once the person
   * stops, the rest are answered with nothing and never shown.
   */
  let captionBatch = $state<{
    id: string;
    estimates: Record<string, string>;
    outcomes: Record<string, 'sent' | 'skipped'>;
  } | null>(null);
  const stoppedCaptionBatches = new Set<string>();
  let cloudCaptionsOpen = $state(false);
  let cloudCaptionActive = false;
  let cloudCaptionAlive = true;
  let cloudReceiptsOpen = $state(false);
  let cloudReceiptOrigin = $state<string | null>(null);

  const findCloudDestination = async () =>
    (await listMlDestinations()).find((item) => item.kind === MlDestinationKind.FrameleafCloud);

  const confirmCloudCaptions = async (request: StudioCloudCaptionRequest, projectId: string) => {
    if (request.batch && stoppedCaptionBatches.has(request.batch.id)) {
      return null;
    }
    if (cloudCaptionActive || cloudCaptionsOpen || !authManager.authenticated || storedRevision === null) {
      return null;
    }
    const userId = authManager.user.id;
    const revision = storedRevision;
    const sameOwner = () => cloudCaptionAlive && authManager.authenticated && authManager.user.id === userId;
    const current = () =>
      sameOwner() &&
      !accessLost &&
      !forbidden &&
      sessionState?.access === 'owner' &&
      !sessionState.hasDraft &&
      project.id === projectId &&
      storedRevision === revision;
    if (!current()) {
      return null;
    }
    cloudCaptionActive = true;
    try {
      let destination = await findCloudDestination();
      if (!current()) {
        return null;
      }
      if (!destination) {
        // The sheet promises the price next, so this clip waits for it. Closing it sends nothing.
        const ready = await new Promise<boolean>((resolve) =>
          getCloudManager.open('processing', { onDone: () => resolve(true), onClosed: () => resolve(false) }),
        );
        if (!ready) {
          // Set-up opens once; the rest of a batch waits for the person to start again.
          if (request.batch) {
            stoppedCaptionBatches.add(request.batch.id);
          }
          return null;
        }
        if (!current()) {
          return null;
        }
        destination = await findCloudDestination();
        if (!current()) {
          return null;
        }
        if (!destination) {
          // The editor says these captions failed, rather than nothing happening.
          throw new Error('Frameleaf Cloud is not available after set-up');
        }
      }
      const destinationId = destination.id;
      const { batch } = request;
      if (batch && captionBatch?.id !== batch.id) {
        const listed = { id: batch.id, estimates: {}, outcomes: {} };
        captionBatch = listed;
        void estimateCaptionBatch(batch, projectId, destinationId, request.language, current);
      }
      return await new Promise<string | null>((resolve) => {
        cloudCaptions = {
          request,
          current,
          estimate: (modelSku) =>
            current()
              ? estimateStudioTranscription({
                  id: projectId,
                  studioTranscriptionEstimateDto: {
                    clipId: request.clipId,
                    language: request.language,
                    destinationId,
                    ...(modelSku && { modelSku }),
                  },
                })
              : Promise.reject(new DOMException('The Studio project changed.', 'AbortError')),
          resolve: (id) => resolve(sameOwner() ? id : null),
        };
        cloudCaptionsOpen = true;
      });
    } finally {
      cloudCaptionActive = false;
    }
  };

  /** Prices every clip of a batch for its list, one after another; the clip on show is priced by its dialog. */
  const estimateCaptionBatch = async (
    batch: NonNullable<StudioCloudCaptionRequest['batch']>,
    projectId: string,
    destinationId: string,
    language: string,
    current: () => boolean,
  ) => {
    for (const clip of batch.clips) {
      if (captionBatch?.id !== batch.id || stoppedCaptionBatches.has(batch.id) || !current()) {
        return;
      }
      try {
        const estimate = await estimateStudioTranscription({
          id: projectId,
          studioTranscriptionEstimateDto: { clipId: clip.clipId, language, destinationId },
        });
        if (captionBatch?.id === batch.id) {
          captionBatch.estimates[clip.clipId] = estimateRange(estimate.p50Usd, estimate.p90Usd);
        }
      } catch {
        // The clip's own dialog prices it again and says what went wrong.
      }
    }
  };

  const captionBatchSteps = (request: StudioCloudCaptionRequest) =>
    request.batch?.clips.map((clip, index) => {
      const outcome = captionBatch?.outcomes[clip.clipId];
      return {
        label: `${index + 1}. ${clip.name}`,
        value: outcome
          ? $t(
              outcome === 'sent'
                ? 'frameleaf_studio_cloud_captions_batch_sent'
                : 'frameleaf_studio_cloud_captions_batch_skipped',
            )
          : (captionBatch?.estimates[clip.clipId] ?? ''),
        current: index === request.batch?.index,
      };
    });

  $effect(() => {
    if (cloudCaptionsOpen && cloudCaptions && !cloudCaptions.current()) {
      cloudCaptionsOpen = false;
    }
  });

  const services: StudioHostServices = {
    ...libraryServices,
    resolveStudioProjectSource: resolveSource,
    ...cutouts,
    submitCommands: (envelopes) => bridge.submit(envelopes),
    stageDraft,
    commitEditorDraft: async (graph, baseRevision, scope) => {
      const current = () =>
        !accessLost &&
        !forbidden &&
        authManager.authenticated &&
        authManager.user.id === scope.userId &&
        project.id === scope.projectId &&
        (project.graphVersion ?? 0) === scope.graphVersion;
      if (!current()) {
        return { status: 'rejected', reason: 'The editor origin changed' };
      }
      const before = project.graph;
      const result = await session.commitEditorDraft(graph, baseRevision, scope.graphVersion, current);
      if (result.status === 'saved' && current() && before) {
        history.record(before, graph);
      }
      return result;
    },
    reloadProject: () => session.reload(),
    resolveAsset: (assetId) => assets.find((asset) => asset.id === assetId),
    notify: (message, tone) => {
      if (tone === 'error') {
        toastManager.danger(message);
      } else {
        toastManager.primary(message);
      }
    },
    navigate: (target) => {
      switch (target.kind) {
        case 'library': {
          void goto(Route.photos());
          break;
        }
        case 'activity': {
          // Bundle jobs (FL-91) are followed on the Activity page (FL-104).
          void goto(Route.activity());
          break;
        }
        case 'asset': {
          void goto(Route.viewAsset({ id: target.assetId }));
          break;
        }
      }
    },
    setDirty: (next) => {
      dirty = next;
    },
    reportFatal: (error) => {
      toastManager.danger(error instanceof Error ? error.message : $t('frameleaf_studio_error_body'));
    },
    reportPlayhead: (time) => {
      playhead = { num: time.num, den: time.den };
    },
    reportTransport: (state) => {
      streamClient.setTransport({
        playing: state.playing,
        time: rational(state.time.num, state.time.den),
        seek: state.seek,
      });
    },
    reportLocalPreviewSupport: (support) => {
      // Without WebCodecs the editor cannot show its own picture, and without WebGPU its picture
      // leaves out GPU effects (FL-96, FL-112): either way the server preview opens, and a missing
      // WebGPU stays named on the stage.
      if (!support.webCodecs || !support.webGpu) {
        serverPreviewOpen = true;
      }
      localPreviewWithoutWebGpu = !support.webGpu;
    },
    saveWorkspace: (layout) => saveStudioWorkspaceLayout(layout, pinnedFreecutRevision),
    // FL-103 / FL-105: a recording or a file imported in the editor is kept with the stored project.
    uploadProjectImport: async (upload) => {
      const origin = importOrigin;
      if (!origin || !isImportScopeCurrent(origin.scope)) {
        throw new Error('origin_retired');
      }
      const { scope } = origin;
      if (
        upload.scope &&
        (upload.scope.projectId !== scope.projectId ||
          upload.scope.userId !== scope.userId ||
          upload.scope.graphVersion !== scope.graphVersion)
      ) {
        throw new Error('origin_retired');
      }
      if (upload.processingProvenance && (!upload.publicationId || !upload.scope)) {
        throw new Error('publication_registration_required');
      }
      const publicationId = upload.publicationId;
      if (publicationId && (pendingPublications.has(publicationId) || cancelledPublications.has(publicationId))) {
        throw new Error('publication_already_submitted');
      }
      const controller = new AbortController();
      const abort = () => controller.abort();
      origin.controller.signal.addEventListener('abort', abort, { once: true });
      if (origin.controller.signal.aborted) {
        controller.abort();
      }
      if (publicationId) {
        pendingPublications.set(publicationId, controller);
      }
      const current = () =>
        !controller.signal.aborted &&
        isImportScopeCurrent(scope) &&
        (!publicationId || !cancelledPublications.has(publicationId));
      try {
        const kept = publicationId
          ? await submitRetainedImport(createStudioRetentionApi(controller.signal), scope, current, {
              ...upload,
              publicationId,
            })
          : await uploadStudioProjectImport(scope.projectId, upload, controller.signal);
        // A committed late response belongs to its original project; never trigger rollback/delete.
        if (current()) {
          projectImports = [...projectImports.filter((item) => item.id !== kept.id), kept];
        }
        return kept;
      } finally {
        origin.controller.signal.removeEventListener('abort', abort);
        if (publicationId && pendingPublications.get(publicationId) === controller) {
          pendingPublications.delete(publicationId);
        }
        if (!origin.controller.signal.aborted && isImportScopeCurrent(scope) && publicationId) {
          void readReceipts();
        }
      }
    },
    cancelProjectImportPublication: cancelPublication,
    // FL-1562: a font added in the title inspector is kept with the stored project.
    uploadProjectFont: async (upload) => {
      const origin = importOrigin;
      if (!origin || !isImportScopeCurrent(origin.scope)) {
        throw new Error('origin_retired');
      }
      const kept = await uploadStudioProjectFont(origin.scope.projectId, upload, origin.controller.signal);
      // A committed late response belongs to its original project, as for any import.
      if (!origin.controller.signal.aborted && isImportScopeCurrent(origin.scope)) {
        projectImports = [...projectImports.filter((item) => item.id !== kept.id), kept];
      }
      return kept;
    },
    // FL-641: caption lines, as text, translated on the processing order (this server, then home computers).
    translateCaptions: async (request) => {
      const { lines } = await translateStudioCaptions({
        id: project.id,
        studioCaptionTranslationCreateDto: request as Parameters<
          typeof translateStudioCaptions
        >[0]['studioCaptionTranslationCreateDto'],
      });
      return { lines };
    },
    // FL-1304: captions on Frameleaf Cloud, with the price shown first.
    ...createCloudCaptionServices({
      projectId: () => project.id,
      save: async () => {
        if (!authManager.authenticated) {
          return false;
        }
        const userId = authManager.user.id;
        const startingProject = project.id;
        await session.flush();
        return (
          authManager.authenticated &&
          authManager.user.id === userId &&
          (startingProject === STUDIO_DRAFT_PROJECT_ID || project.id === startingProject) &&
          storedRevision !== null &&
          sessionState?.hasDraft === false
        );
      },
      confirm: confirmCloudCaptions,
      read: (id, transcriptionId) => getStudioTranscription({ id, transcriptionId }),
    }),
    // The editor's own Export control opens the same dialog as the header's (FL-106).
    requestExport: () => {
      if (canExportVideo) {
        void openVideoExport();
      } else {
        toastManager.danger($t('frameleaf_studio_export_unavailable'));
      }
    },
    // The editor's Restore tab opens the same panel as the header's Restore (FL-1822), on the clip
    // chosen there, else the source it last showed, and not once the panel can't be used.
    requestRestore: (assetId) => {
      if (!accessLost && !forbidden) {
        // Another clip starts on Restore; what was asked for before belonged to the clip before.
        const same = assetId === null || assetId === restoreRequest?.assetId;
        openRestore(assetId ?? restoreRequest?.assetId ?? null, (same && restoreRequest?.focus) || 'restore');
      }
    },
  };

  /**
   * Back to the project list, where a film is opened from. The photo library stays one click away
   * in the top bar.
   */
  const onBack = () => void goto(Route.studioProjects());

  /**
   * Back to the quick editor that opened Studio (FL-113). Studio's playhead goes with the person, and
   * the draft they left there is waiting for them (`editor-continuity.ts`); the unsaved-work guard
   * still runs for anything Studio holds.
   */
  const returnTo = data.returnTo;
  const onBackToEditor = returnTo
    ? () => {
        reportStudioPlayhead(returnTo, playhead);
        void goto(`${Route.viewAsset({ id: returnTo })}?edit=1`);
      }
    : undefined;
  /**
   * The quick editor's draft is not what Studio shows (it opens the saved picture or clip). When one
   * is waiting for this item, Studio says so once, beside the way back. Read once, as Studio opens.
   */
  const quickEditWaiting = returnTo ? readEditorContinuity(returnTo) !== null : false;
  const onOpenActivity = () => void goto(Route.activity());

  /** Only an owner's saved project can be exported, so the header offers nothing otherwise. */
  const canExportBundle = $derived(
    storedRevision !== null && sessionState?.access === 'owner' && !accessLost && !forbidden,
  );
  const cloudReceiptScope = $derived(
    canExportBundle && authManager.authenticated ? `${authManager.user.id}:${project.id}` : null,
  );
  const onCloudReceipts = () => {
    cloudReceiptOrigin = cloudReceiptScope;
    cloudReceiptsOpen = true;
  };
  $effect(() => {
    if (cloudReceiptsOpen && cloudReceiptOrigin !== cloudReceiptScope) {
      cloudReceiptsOpen = false;
    }
  });
  const onExportBundle = () => {
    exportDialogOpen = true;
  };

  /**
   * The person chose Export. A waiting editor command takes the answer and carries on; otherwise the
   * header started it, and the choice travels as a `project.exportBundle` command through the same
   * bridge and handler, so both starts share one path to the export endpoint.
   */
  const onConfirmExport = async (includeMedia: boolean) => {
    const answered = settleExportChoice(includeMedia);
    exportDialogOpen = false;
    if (answered) {
      return;
    }
    const [result] = await bridge.submit([
      createStudioCommandEnvelope('project.exportBundle', { includeMedia }, project.revision),
    ]);
    // The handler shows its own refusals; the bridge's (offline, access) have not been shown yet.
    if (result?.status === 'rejected' && result.reason !== 'failed') {
      toastManager.danger($t(result.messageKey));
    }
  };

  /* Rename (`Studio.jsx:2590-2607`): the owner's, for a draft or a saved project. */
  const canRename = $derived(
    !accessLost && !forbidden && (project.id === STUDIO_DRAFT_PROJECT_ID || sessionState?.access === 'owner'),
  );
  const onRename = async (name: string) => {
    const renamed = await session.rename(name);
    if (!renamed) {
      toastManager.danger($t('frameleaf_studio_rename_failed'));
    }
    return renamed;
  };

  /* Review count (`Studio.jsx:2640-2643`): open comments, re-read when the head moves. */
  $effect(() => {
    const saved = storedRevision;
    if (saved === null) {
      unresolvedComments = 0;
      return;
    }
    void session
      .comments(0, 100)
      .then((page) => {
        unresolvedComments = page.items.filter((comment) => !comment.resolvedAt).length;
      })
      .catch(() => {
        unresolvedComments = 0;
      });
  });

  /* FL-2495: in 2.0 a project's cover follows the start of the film when it is saved (project-cover.ts). */
  type Cover = { projectId: string; set: string | null | undefined; refused: Set<string> };
  let cover: Cover = { projectId: '', set: null, refused: new Set() };
  // A picture is refused while it is in the trash. It can be restored in another tab, so it is offered again after a look there.
  const forgetRefusals = () => cover.refused.clear();
  $effect(() => {
    const [saved, status, access] = [sessionState?.lastSavedAt, sessionState?.status, sessionState?.access];
    if (!look.isV2 || !saved || status !== 'saved' || access !== 'owner' || storedRevision === null) {
      return;
    }
    const { id } = project;
    const pictures = untrack(() => coverAssetsOf(project.graph));
    void inCoverTurn(async () => {
      if (cover.projectId !== id) {
        cover = { projectId: id, set: null, refused: new Set() };
      }
      const now = cover;
      if (pictures.find((assetId) => !now.refused.has(assetId)) !== now.set) {
        now.set = await offerCover(pictures, now.refused, (thumbnailAssetId) =>
          updateStudioProject(
            { id, studioProjectUpdateDto: { thumbnailAssetId } },
            // One that is never answered may not hold up the next.
            { signal: AbortSignal.timeout(15_000) },
          ),
        );
      }
    });
  });

  /* Video export (FL-106 server; `Studio.jsx` ExportDialog): the owner's saved, writable project. */
  let videoExportOpen = $state(false);
  /** FL-1566: Send to another editor, opened from the export dialog. Owner only, for a saved project. */
  let sendBackOpen = $state(false);
  const canSendBack = $derived(
    sessionState?.access === 'owner' &&
      !accessLost &&
      !forbidden &&
      storedRevision !== null &&
      project.id !== STUDIO_DRAFT_PROJECT_ID,
  );
  $effect(() => {
    if (!canSendBack) {
      sendBackOpen = false;
    }
  });
  let exporting = $state(false);
  let pendingDeliveries = $state<DeliverySubmission | null>(null);
  /** The last single export asked for, until it is accepted: asking again reuses its key, so it renders once. */
  let pendingExport: DeliverySubmission | null = null;
  /** The delivery submission whose caption files were already saved (FL-1120). */
  let sidecarsSavedFor: DeliverySubmission | null = null;
  let deliveryResults = $state<{ shape: string; queued: boolean; error: string | null }[]>([]);
  /**
   * The newest export this session started, followed in the header until it is done: its progress,
   * then the way to the finished video. Activity keeps the full list; this is the one just asked for.
   */
  let exportJob = $state<StudioExportJob | null>(null);
  let exportTimer: ReturnType<typeof setTimeout> | undefined;
  const followExport = (id: string, attempt = 0) => {
    clearTimeout(exportTimer);
    exportTimer = setTimeout(
      () =>
        void (async () => {
          if (exportJob?.id !== id) {
            return;
          }
          try {
            const operation = await getMediaOperation({ id });
            const next: StudioExportJob =
              operation.status === MediaOperationStatus.Completed && !operation.resultAssetId && operation.projectId
                ? exportJobWithFilm(operation, (await getStudioExports({ id: operation.projectId })).items)
                : operation;
            if (exportJob?.id !== id) {
              return;
            }
            exportJob = next;
            if (isStudioExportJobSettled(next)) {
              return;
            }
          } catch {
            // A lost poll is asked again; the render carries on regardless on the server.
          }
          followExport(id, attempt + 1);
        })(),
      studioBundlePollMs(attempt),
    );
  };
  const onOpenExport = () => {
    if (exportJob?.resultAssetId) {
      void goto(Route.viewAsset({ id: exportJob.resultAssetId }));
    }
  };
  const canExportVideo = $derived(canExportBundle && writable);
  /** FL-641: the language names Studio shows, in the person's own language. */
  const captionLanguageName = (code: string) => {
    try {
      const name = new Intl.DisplayNames([$locale ?? 'en'], { type: 'language' }).of(code) ?? code;
      return name.charAt(0).toLocaleUpperCase() + name.slice(1);
    } catch {
      return code;
    }
  };
  /** FL-641: the other languages ticked "Subtitle track in the export", named for the export dialog. */
  const captionExportLanguages = $derived(
    studioCaptionLanguageTracks(project.graph)
      .filter((track) => track.subtitle)
      .map((track) => captionLanguageName(track.language)),
  );
  /**
   * FL-641: each ticked language travels with a video export as its own subtitle file (SRT), saved next
   * to it when the export is queued. The picture carries the language "In the picture".
   */
  const saveCaptionSidecars = (choice: StudioExportChoice) => {
    if (!choice.subtitleMode || choice.subtitleMode === StudioExportSubtitleMode.Off) {
      return;
    }
    const sidecars = studioCaptionExportSidecars(project.graph, choice.range);
    for (const sidecar of sidecars) {
      downloadBlob(
        new Blob([sidecar.srt], { type: 'application/x-subrip' }),
        studioCaptionSidecarName(project.name, sidecar.language),
      );
    }
    if (sidecars.length > 0) {
      const languages = sidecars.map((sidecar) => captionLanguageName(sidecar.language)).join(', ');
      toastManager.primary($t('frameleaf_studio_export_caption_languages_saved', { values: { languages } }));
    }
  };
  let stagedWaiters: Array<() => void> = [];
  $effect(() => {
    if (!dirty) {
      const waiting = stagedWaiters;
      stagedWaiters = [];
      for (const resolve of waiting) {
        resolve();
      }
    }
  });
  /** Resolves true once the editor's latest edit is staged with the session (or there is none): it stays dirty until then. */
  const editorStaged = (waitMs: number) =>
    new Promise<boolean>((resolve) => {
      if (!dirty) {
        resolve(true);
        return;
      }
      const done = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        stagedWaiters = stagedWaiters.filter((waiter) => waiter !== done);
        resolve(false);
      }, waitMs);
      stagedWaiters.push(done);
    });
  /** True once everything up to the editor's newest edit is stored. */
  const saveWork = () => saveStudioWork({ session, dirty: () => dirty, editorStaged });

  /**
   * FL-674: the dialog picks its options from what the server knows about the project's sources
   * (which are HDR, what is placed), so the latest edit is saved first: one the editor has marked but
   * not staged yet (it stages after a short pause) is waited for, then the draft is flushed. A save
   * that fails, or a session that can no longer write, leaves the dialog closed and says why.
   */
  let exportSequenceId = $state('main');
  const projectSequenceState = $derived(
    listStudioProjectSequences(project.graph, $t('frameleaf_studio_sequence_main')),
  );

  const stageSequenceGraph = (nextGraph: Record<string, unknown>) => {
    dirty = true;
    session.stageDraft(nextGraph);
  };

  const onSelectSequence = (sequenceId: string) => {
    stageSequenceGraph(setActiveSequenceInGraph(project.graph, sequenceId));
  };

  const onAddSequence = () => {
    const name = nextStudioSequenceName(projectSequenceState.sequences, (number) =>
      $t('frameleaf_studio_sequence_default_name', { values: { number } }),
    );
    const { graph: nextGraph } = addSequenceToGraph(project.graph, name);
    stageSequenceGraph(nextGraph);
  };

  const onRenameSequence = (sequenceId: string, name: string) => {
    stageSequenceGraph(renameSequenceInGraph(project.graph, sequenceId, name));
  };

  const onDuplicateSequence = (sequenceId: string) => {
    const duplicated = duplicateSequenceInGraph(project.graph, sequenceId);
    if (duplicated) {
      stageSequenceGraph(duplicated.graph);
    }
  };

  const onRemoveSequence = (sequenceId: string) => {
    const updated = removeSequenceFromGraph(project.graph, sequenceId);
    if (updated) {
      stageSequenceGraph(updated);
    }
  };

  const onExportSequence = (sequenceId: string) => {
    exportSequenceId = sequenceId;
    void openVideoExport();
  };

  const openVideoExport = async () => {
    if (!(await saveWork())) {
      toastManager.danger($t('frameleaf_studio_export_failed'));
      return;
    }
    if (!pendingDeliveries) {
      deliveryResults = [];
    }
    if (!projectSequenceState.sequences.some((s) => s.id === exportSequenceId)) {
      exportSequenceId = projectSequenceState.activeSequenceId;
    }
    videoExportOpen = true;
  };
  const shapeLabels: Record<string, Translations> = {
    original: 'frameleaf_studio_export_shape_original',
    landscape: 'frameleaf_studio_export_shape_landscape',
    vertical: 'frameleaf_studio_export_shape_vertical',
    square: 'frameleaf_studio_export_shape_square',
  };
  /** Shape names in words ("Vertical 9:16 and Square 1:1"), never the server's ids. */
  const listShapes = (shapes: string[]) => {
    const names = shapes.map((shape) => {
      const label = shapeLabels[shape] as Translations | undefined;
      return label ? $t(label) : shape;
    });
    try {
      return new Intl.ListFormat($locale ?? undefined, { style: 'long', type: 'conjunction' }).format(names);
    } catch {
      return names.join(', ');
    }
  };
  /** Keep a reviewed batch's key until admission is acknowledged so retries reuse accepted jobs. */
  const onExportVideo = async (choice: StudioExportChoice) => {
    exporting = true;
    try {
      if ((dirty || sessionState?.hasDraft) && !(await saveWork())) {
        toastManager.danger($t('frameleaf_studio_export_failed'));
        return;
      }
      const revision = storedRevision;
      if (revision === null) {
        return;
      }
      if (pendingDeliveries && !choice.deliveries) {
        throw new Error('studio_export_batch_changed');
      }
      if (choice.deliveries) {
        if (
          choice.reviewedRevision !== revision ||
          ![MediaOperationDestination.Local, MediaOperationDestination.Lan].includes(choice.destination)
        ) {
          toastManager.danger($t('frameleaf_studio_export_revision_changed'));
          return;
        }
        const reviewedRevision = choice.reviewedRevision;
        const originalSettings = (delivery: StudioDeliveryChoice) => {
          const settings: Partial<StudioDeliveryChoice> = { ...delivery };
          delete settings.shape;
          delete settings.framing;
          return { ...(settings as Omit<StudioDeliveryChoice, 'shape' | 'framing'>), destination: choice.destination };
        };
        const original = choice.deliveries.find((delivery) => delivery.shape === StudioExportShape.Original);
        const framed = choice.deliveries.filter((delivery) => delivery.shape !== StudioExportShape.Original);
        pendingDeliveries = deliverySubmission(
          project.id,
          {
            batch:
              framed.length > 0
                ? {
                    expectedRevision: reviewedRevision,
                    destination:
                      choice.destination === MediaOperationDestination.Local
                        ? StudioDeliveryDestination.Local
                        : StudioDeliveryDestination.Lan,
                    variants: framed.map((delivery) => ({
                      ...delivery,
                      shape:
                        delivery.shape === 'landscape'
                          ? StudioDeliveryShape.Landscape
                          : delivery.shape === 'vertical'
                            ? StudioDeliveryShape.Vertical
                            : StudioDeliveryShape.Square,
                    })),
                  }
                : null,
            // The batch API takes reframed shapes only; Original is an ordinary export beside it.
            original: original ? { ...originalSettings(original), expectedRevision: reviewedRevision } : null,
          },
          pendingDeliveries,
        );
        const items: { shape: string; operation: StudioExportJob | null; error: string | null }[] = [];
        if (pendingDeliveries.batch) {
          const batch = await createStudioExportBatch({
            id: project.id,
            studioExportBatchCreateDto: pendingDeliveries.batch,
          });
          items.push(
            ...batch.items.map((item) => ({
              shape: item.shape as string,
              operation: item.result?.operation ?? null,
              error: item.error,
            })),
          );
        }
        // A lost response for Original is rethrown only after the batch's outcome is shown and followed.
        let lostOriginal: unknown = null;
        if (pendingDeliveries.original) {
          try {
            const { operation } = await createStudioExport({
              id: project.id,
              studioExportCreateDto: pendingDeliveries.original,
            });
            items.unshift({ shape: StudioExportShape.Original, operation, error: null });
          } catch (error) {
            if (isHttpError(error)) {
              const refusal = studioRenderRefusalFromError(error.data);
              items.unshift({
                shape: StudioExportShape.Original,
                operation: null,
                error: $t(refusal ? studioRenderRefusalKey(refusal) : 'frameleaf_studio_export_failed'),
              });
            } else {
              // Keep the keys so trying again answers with the same export.
              lostOriginal = error;
            }
          }
        }
        deliveryResults = items.map((item) => ({ shape: item.shape, queued: !!item.operation, error: item.error }));
        const admitted = items.flatMap((item) => (item.operation ? [item.operation] : []));
        const last = admitted.at(-1);
        if (last) {
          exportJob = last;
          followExport(last.id);
        }
        // Retries reuse the same submission object, so its caption files download only once.
        if (admitted.length > 0 && sidecarsSavedFor !== pendingDeliveries) {
          sidecarsSavedFor = pendingDeliveries;
          saveCaptionSidecars(choice);
        }
        if (lostOriginal) {
          throw lostOriginal;
        }
        const refused = items.filter((item) => !item.operation);
        if (refused.length > 0) {
          toastManager.danger(
            $t('frameleaf_studio_export_batch_partial', {
              values: {
                started: admitted.length,
                total: items.length,
                shapes: listShapes(refused.map((item) => item.shape)),
              },
            }),
          );
        } else {
          toastManager.primary($t('frameleaf_studio_export_batch_queued', { values: { count: admitted.length } }));
          videoExportOpen = false;
          pendingDeliveries = null;
        }
        return;
      }
      pendingExport = exportSubmission(project.id, { ...choice, expectedRevision: revision }, pendingExport);
      const { operation } = await createStudioExport({
        id: project.id,
        studioExportCreateDto: pendingExport.original!,
      });
      pendingExport = null;
      videoExportOpen = false;
      exportJob = operation;
      followExport(operation.id);
      toastManager.primary($t('frameleaf_studio_export_queued', { values: { name: project.name } }));
      saveCaptionSidecars(choice);
    } catch (error) {
      if (error instanceof Error && error.message === 'studio_export_batch_changed') {
        pendingDeliveries = null;
        toastManager.danger($t('frameleaf_studio_export_batch_changed'));
        return;
      }
      // A 409 studio_export_unsupported names why no qualified render worker can take it (FL-42).
      const refusal = isHttpError(error) ? studioRenderRefusalFromError(error.data) : null;
      if (refusal) {
        toastManager.danger($t(studioRenderRefusalKey(refusal)));
      } else if (
        isHttpError(error) &&
        (error.data as { code?: unknown } | null)?.code === 'studio_export_sources_refused'
      ) {
        // FL-673: name why, rather than a generic failure.
        toastManager.danger($t('frameleaf_studio_export_sources_refused'));
      } else {
        handleError(error, $t('frameleaf_studio_export_failed'));
      }
    } finally {
      exporting = false;
    }
  };

  const onReload = () => {
    history.clear();
    void session.reload();
  };
  const onReacquire = () => void session.reacquire();
  const onTakeOver = () => void session.takeOver();
  const onSaveCopy = async () => {
    try {
      const id = await session.saveAsCopy($t('frameleaf_studio_copy_name', { values: { name: project.name } }));
      if (!id) {
        toastManager.danger($t('frameleaf_studio_copy_failed'));
        return;
      }
      // Same route, new project: the URL follows without re-running the load or remounting.
      await replaceState(
        Route.studio({
          projectId: id,
          assetIds: libraryAssetIds,
          restorationIds: data.restoredVersions.map((version) => version.restorationId),
        }),
        {},
      );
      toastManager.primary($t('frameleaf_studio_copy_saved'));
    } catch (error) {
      handleError(error, $t('frameleaf_studio_save_failed'));
    }
  };

  // An open project has no top bar in 2.0, and that is what notes the other pages (TopBar): without this, somebody
  // who came straight from Make a Movie would not find Studio in it.
  $effect(() => {
    if (look.isV2) {
      untrack(() => look.noteUsed(LookWorkspace.Studio));
    }
  });

  onMount(() => {
    online = globalThis.navigator?.onLine;
    void session.open();
    void loadStudioWorkspace().then((view) => {
      workspace = view;
    });

    const goOnline = () => {
      const reconnecting = !online;
      online = true;
      session.setOnline(true);
      if (reconnecting) {
        void capabilityRefresh.refresh();
      }
    };
    const goOffline = () => {
      capabilityRefresh.invalidate();
      online = false;
      session.setOnline(false);
    };
    addEventListener('online', goOnline);
    addEventListener('offline', goOffline);

    return () => {
      removeEventListener('online', goOnline);
      removeEventListener('offline', goOffline);
    };
  });

  $effect(() => {
    if (accessLost || forbidden) {
      videoExportOpen = false;
    }
  });

  // `onMount`, not `$effect`: `eventManager.on` reads and replaces the manager's listener list, so a
  // tracking effect would depend on its own subscription and re-run until Svelte stops it
  // (effect_update_depth_exceeded), leaving the page's later updates unapplied.
  onMount(() => {
    void capabilityRefresh.refresh();

    // Losing the session or relocking must clear private editor state immediately, not on
    // the next navigation: the host disposes the engine when it hears this, and the project
    // session gives the lease back and stops listening for responses.
    const lost = () => {
      capabilityRefresh.dispose();
      accessLost = true;
      detachImports();
      dirty = false;
      // Nothing may be exported for a session that no longer has the project.
      exportDialogOpen = false;
      videoExportOpen = false;
      pendingDeliveries = null;
      pendingExport = null;
      deliveryResults = [];
      settleExportChoice(null);
      clearTimeout(exportTimer);
      exportJob = null;
      void previewClient.dispose();
      preview = idleStudioPreviewView();
      // The streamed picture goes with the access, at once.
      void streamClient.dispose();
      history.clear();
      releaseCommandEngine();
      void session.dispose();
    };
    const unsubscribe = eventManager.on({
      AuthLogout: lost,
      SessionDelete: lost,
      SessionLocked: lost,
    });
    const detachRetirement = onStudioImportSessionRetired(lost);

    // A reload or tab close never reaches onDestroy, so give the lease back as the document goes:
    // otherwise the reloaded page (a new client) opens read-only behind its own old lease. A page
    // kept in the back/forward cache may come back alive, so it keeps its session.
    const leave = (event: PageTransitionEvent) => {
      if (event.persisted) {
        return;
      }

      detachImports();
      void session.dispose({ keepalive: true });
    };
    addEventListener('pagehide', leave);

    return () => {
      unsubscribe();
      detachRetirement();
      removeEventListener('pagehide', leave);
    };
  });

  onDestroy(() => {
    cloudCaptionAlive = false;
    cloudCaptions?.resolve(null);
    detachImports();
    sourceController.abort();
    clearTimeout(exportTimer);
    // A status read still in flight checks exportJob before following again, so the poll ends here.
    exportJob = null;
    capabilityRefresh.dispose();
    settleExportChoice(null);
    releaseCommandEngine();
    void previewClient.dispose();
    void streamClient.dispose();
    leaveTarget = null;
    void session.dispose();
  });

  /**
   * Leaving with unsaved work. The engine, or the session's draft, holds changes that are not stored
   * anywhere, so the navigation is held and the person is asked in the app's own dialog: stay, leave
   * without saving, or (when this window may write) save first and then leave.
   */
  let leaveOpen = $state(false);
  let leaveBusy = $state(false);
  /** Save and leave could not store everything; nothing was discarded. */
  let leaveFailed = $state(false);
  let leaveTarget: URL | null = null;
  /** Set once the person has decided, so the navigation they asked for is not held a second time. */
  let leaveDecided = false;
  beforeNavigate((navigation) => {
    if (leaveDecided || accessLost || forbidden) {
      return;
    }
    if (!dirty && !sessionState?.hasDraft) {
      return;
    }
    navigation.cancel();
    // Closing the tab or reloading can only be confirmed by the browser's own prompt.
    if (navigation.willUnload || !navigation.to) {
      return;
    }
    leaveTarget = navigation.to.url;
    leaveFailed = false;
    leaveOpen = true;
  });

  const leaveNow = async () => {
    const target = leaveTarget;
    leaveOpen = false;
    if (!target) {
      return;
    }
    leaveDecided = true;
    if (target.origin === location.origin) {
      await goto(target);
    } else {
      location.assign(target);
    }
  };
  const saveAndLeave = async () => {
    if (leaveBusy) {
      return;
    }
    const target = leaveTarget;
    leaveBusy = true;
    leaveFailed = false;
    try {
      const stored = await saveWork();
      // Closed meanwhile, or asked about another place: the person has not chosen to leave for this one.
      if (!leaveOpen || leaveTarget !== target) {
        return;
      }
      if (stored) {
        await leaveNow();
      } else if (forbidden || accessLost) {
        // The page says the project is gone; there is nothing left to ask about.
        leaveOpen = false;
      } else {
        leaveFailed = true;
      }
    } finally {
      leaveBusy = false;
    }
  };
</script>

<svelte:document onvisibilitychange={forgetRefusals} />

<!--
  The Frameleaf top bar stays above the editor, as on the prototype's Studio screen, so Library,
  Studio and Activity are one click away (FL-30). Studio has no library rail. Leaving through the
  bar goes through the same unsaved-work guard as any other navigation. In 2.0 (FL-2495) an open
  project has the whole window: its own bar leads back to the projects page, which keeps the top bar.
-->
{#if !look.isV2}
  <header>
    <NavigationBar onUploadClick={() => openFileUploadDialog()} hasRail={false} />
  </header>
{/if}

<!--
  `droppedAssetCount` keeps the handoff honest: items the person selected that this session
  cannot read are reported in the chrome rather than quietly missing from the bin.
  `onOpenActivity` follows the bundle jobs this session queued (FL-91) to Activity (FL-104).
  `accessLost` also covers a project this account can no longer read, so the forbidden state is
  shown and the engine disposed.
-->
{#if cloudCaptions}
  {@const quote = cloudCaptions}
  {#key quote}
    {@const batch = quote.request.batch}
    <CloudJobDialog
      bind:open={cloudCaptionsOpen}
      title={batch
        ? $t('frameleaf_studio_cloud_captions_batch_title', {
            values: { index: batch.index + 1, total: batch.clips.length },
          })
        : $t('frameleaf_studio_cloud_captions_title')}
      workName={$t('frameleaf_cloud_job_work_captions')}
      summary={quote.request.name}
      estimateWith={quote.estimate}
      canSubmit={quote.current}
      steps={captionBatchSteps(quote.request)}
      cancelLabel={batch ? $t('frameleaf_studio_cloud_captions_batch_stop') : undefined}
      onSkip={batch
        ? () => {
            quote.skipped = true;
            if (captionBatch?.id === batch.id) {
              captionBatch.outcomes[quote.request.clipId] = 'skipped';
            }
            cloudCaptionsOpen = false;
          }
        : undefined}
      onSubmitted={(job) => {
        quote.resolve(job.operationId);
        if (batch) {
          // The next clip's price follows; this job carries on in Activity.
          if (captionBatch?.id === batch.id) {
            captionBatch.outcomes[quote.request.clipId] = 'sent';
          }
          cloudCaptionsOpen = false;
        }
      }}
      onDismissed={() => {
        if (batch && !quote.skipped) {
          stoppedCaptionBatches.add(batch.id);
        }
        quote.resolve(null);
      }}
    />
  {/key}
{/if}

{#if cloudReceiptsOpen && cloudReceiptScope && cloudReceiptOrigin === cloudReceiptScope}
  {#key cloudReceiptScope}
    <StudioCloudReceipts bind:open={cloudReceiptsOpen} projectId={project.id} />
  {/key}
{/if}

{#snippet importNotes()}
  <StudioEditorImportNotes
    projectId={project.id}
    onGo={(seconds) => {
      seekRequest = { id: (seekRequest?.id ?? 0) + 1, num: Math.round(seconds * 1000), den: 1000 };
    }}
  />
{/snippet}

<StudioHost
  {project}
  {assets}
  {projectImports}
  {sourceEpoch}
  {handoffAssetIds}
  {auth}
  {capabilities}
  {renderEvidence}
  onRetry={() => capabilityRefresh.refresh()}
  onOpenSettings={user.isAdmin ? () => void goto(commandCenterUrl('editing', 'studio')) : undefined}
  {services}
  {onBack}
  {onBackToEditor}
  {quickEditWaiting}
  handoffPlayhead={data.at}
  {seekRequest}
  banner={sessionState?.access === 'owner' && sessionState.importedFromEditor ? importNotes : undefined}
  draftHeld={studioDraftHeld(sessionState?.status, sessionState?.hasDraft === true)}
  {onOpenActivity}
  onExportBundle={canExportBundle ? onExportBundle : undefined}
  onCloudReceipts={cloudReceiptScope ? onCloudReceipts : undefined}
  onImportRetention={sessionState?.access === 'owner' &&
  !accessLost &&
  !forbidden &&
  project.id !== STUDIO_DRAFT_PROJECT_ID
    ? () => {
        receiptsOpen = true;
        void readReceipts();
      }
    : undefined}
  onExport={canExportVideo
    ? () => {
        exportSequenceId = projectSequenceState.activeSequenceId;
        void openVideoExport();
      }
    : undefined}
  onRename={canRename ? onRename : undefined}
  sequences={projectSequenceState.sequences}
  activeSequenceId={projectSequenceState.activeSequenceId}
  {onSelectSequence}
  {onAddSequence}
  {onRenameSequence}
  {onDuplicateSequence}
  {onRemoveSequence}
  onExportSequence={canExportVideo ? onExportSequence : undefined}
  {workspace}
  {opening}
  {exportJob}
  onOpenExport={exportJob?.resultAssetId ? onOpenExport : undefined}
  {unresolvedComments}
  {playhead}
  {queuedJobs}
  dirty={dirty || (sessionState?.hasDraft ?? false)}
  accessLost={accessLost || forbidden}
  {preview}
  {stream}
  bind:serverPreviewOpen
  {localPreviewWithoutWebGpu}
  onStreamVideoSize={(width, height) => streamClient.reportVideoSize(width, height)}
  droppedAssetCount={data.unavailableAssetCount}
  {unavailableRestorations}
  onUseRestoration={accessLost || forbidden ? undefined : onUseRestoration}
  {restoreRequest}
  bind:mode
  unsupportedSources={sessionState?.resources?.unsupportedSources ?? []}
  {session}
  {saveWork}
  {saveStatus}
  conflict={sessionState?.conflict ?? null}
  access={sessionState?.access ?? null}
  {onReload}
  {onReacquire}
  {onTakeOver}
  {onSaveCopy}
/>

<StudioExportDialog
  bind:open={videoExportOpen}
  sequenceName={project.name}
  sequences={projectSequenceState.sequences}
  bind:selectedSequenceId={exportSequenceId}
  outputIntent={(() => {
    const cm = (
      project.graph as { metadata?: { colorManagement?: { workingRange?: string; workingSpace?: string } } } | null
    )?.metadata?.colorManagement;
    return cm?.workingRange === 'hdr' ||
      cm?.workingSpace === 'linear-bt709' ||
      cm?.workingSpace === 'davinci-wide-gamut'
      ? 'hdr'
      : 'sdr';
  })()}
  busy={exporting}
  {deliveryResults}
  retryPending={pendingDeliveries !== null}
  {renderEvidence}
  projectId={storedRevision === null ? null : project.id}
  revision={storedRevision}
  captionLanguages={captionExportLanguages}
  empty={exportSequenceId === 'main'
    ? isEmptyStudioExport(project.graph)
    : isEmptyStudioSequenceExport(project.graph, exportSequenceId)}
  graph={project.graph}
  projectSize={studioProjectSize(project.graph)}
  hdrPicture={studioKeepsHdrPicture(project.graph, sessionState?.resources)}
  mixedHdr={studioMixesHdrKinds(project.graph, sessionState?.resources)}
  onExport={(choice) => void onExportVideo(choice)}
  onSendBack={canSendBack ? () => (sendBackOpen = true) : undefined}
/>

{#if canSendBack}
  <StudioSendToEditorDialog bind:open={sendBackOpen} projectId={project.id} />
{/if}

{#if sessionState?.access === 'owner' && !accessLost && !forbidden && project.id !== STUDIO_DRAFT_PROJECT_ID}
  <!--
    The files Frameleaf made and kept with this project (restored and generated clips), newest first:
    what each one is called, when it was added and where it stands. Never an internal id.
  -->
  <Dialog bind:open={receiptsOpen} title={$t('frameleaf_studio_receipts_title')} closeLabel={$t('close')}>
    <section aria-label={$t('frameleaf_studio_receipts_title')} class="fl-import-receipts" aria-busy={receiptsBusy}>
      <p class="fl-import-receipts-note">{$t('frameleaf_studio_receipts_intro')}</p>
      {#if receiptsUnavailable}<p role="status">{$t('frameleaf_studio_receipts_unavailable')}</p>{/if}
      {#if receiptOperation}<p role="status">{receiptOperation}</p>{/if}
      {#if receiptPage}
        {#if receiptPage.items.length === 0}
          <p>{$t('frameleaf_studio_receipts_empty')}</p>
        {:else}
          <ul>
            {#each receiptPage.items as receipt (receipt.publicationId)}
              <li>
                <div class="fl-import-receipt-text">
                  <strong>{receipt.imported?.name ?? $t('frameleaf_studio_bundle_unnamed_source')}</strong>
                  <span class="fl-import-receipts-note">
                    <time datetime={receipt.createdAt}
                      >{formatFinishedTime(Date.parse(receipt.createdAt), $locale ?? undefined)}</time
                    >
                    ·
                    {#if receipt.state === 'registered'}{$t('frameleaf_studio_receipts_state_registered')}
                    {:else if receipt.state === 'preparing'}{$t('frameleaf_studio_receipts_state_preparing')}
                    {:else if receipt.state === 'published'}{$t('frameleaf_studio_receipts_state_published')}
                    {:else}{$t('frameleaf_studio_receipts_state_cancelled')}{/if}
                    {#if receipt.cleanupPending}{$t('frameleaf_studio_receipts_cleanup_pending')}{/if}
                  </span>
                </div>
                {#if receipt.state === 'registered' || receipt.state === 'preparing'}
                  <Button disabled={receiptsBusy} onclick={() => void onCancelPublication(receipt)}
                    >{$t('frameleaf_studio_receipts_cancel')}</Button
                  >
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
      {/if}
    </section>
    {#snippet actions()}
      {#if receiptPage?.nextCursor}
        <Button disabled={receiptsBusy} onclick={() => void readReceipts(receiptPage?.nextCursor ?? undefined)}
          >{$t('frameleaf_studio_receipts_older')}</Button
        >
      {/if}
      <Button disabled={receiptsBusy} onclick={() => void readReceipts()}
        >{$t('frameleaf_studio_receipts_refresh')}</Button
      >
    {/snippet}
  </Dialog>
{/if}

<!-- The host-side export dialog: the header's Export bundle and the editor's own export both ask here. -->
<StudioBundleExportDialog
  bind:open={exportDialogOpen}
  projectName={project.name}
  historicalLabels
  onConfirm={(includeMedia) => void onConfirmExport(includeMedia)}
/>

<Dialog bind:open={leaveOpen} title={$t('frameleaf_studio_leave_title')} closeLabel={$t('close')}>
  <p class="fl-studio-leave">{$t('frameleaf_studio_unsaved_confirm')}</p>
  {#if leaveFailed && (dirty || sessionState?.hasDraft)}
    <p class="fl-studio-leave fl-studio-leave-error" role="alert">{$t(studioUnsavedKey(saveStatus))}</p>
  {/if}
  {#snippet actions()}
    <Button initialFocus onclick={() => (leaveOpen = false)}>{$t('frameleaf_studio_leave_stay')}</Button>
    <Button variant="danger" disabled={leaveBusy} onclick={() => void leaveNow()}>
      {$t('frameleaf_studio_leave_discard')}
    </Button>
    {#if writable}
      <Button variant="primary" disabled={leaveBusy} onclick={() => void saveAndLeave()}>
        {$t('frameleaf_studio_leave_save')}
      </Button>
    {/if}
  {/snippet}
</Dialog>

<style>
  .fl-import-receipts {
    display: grid;
    gap: var(--fl-space-4);
    max-width: 36rem;
    margin-top: var(--fl-space-3);
    overflow-wrap: anywhere;
  }
  .fl-import-receipts p {
    margin: 0;
  }
  .fl-import-receipts-note {
    color: var(--fl-muted);
  }
  .fl-import-receipts ul {
    display: grid;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  /* One file a row: its name over when and how it stands, the one action at the end. */
  .fl-import-receipts li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-4);
    padding-block: var(--fl-space-3);
    border-top: 1px solid var(--fl-border);
  }
  .fl-import-receipt-text {
    display: grid;
    gap: var(--fl-space-1);
    min-width: 0;
  }
  .fl-import-receipt-text span {
    font-size: var(--fl-font-small);
  }
  .fl-studio-leave {
    margin: var(--fl-space-3) 0 0;
    max-width: 28rem;
    color: var(--fl-muted);
  }
  .fl-studio-leave-error {
    color: var(--fl-danger);
  }
</style>
