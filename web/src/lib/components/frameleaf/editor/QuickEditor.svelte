<script lang="ts" module>
  import { formatDateTime } from '$lib/frameleaf/date-format';
  import { locale } from '$lib/stores/preferences.store';
  import type { EditorSettings } from '$lib/frameleaf/editor-draft';
  import { colourOf, withColour } from '$lib/frameleaf/photo-colour';

  /** The editor was opened from its own strip. */
  let focusStrip = false;
  /** Copy settings / Paste settings works across photos for the life of the page. */
  let settingsClipboard = $state<EditorSettings | null>(null);
  let colourClipboard = $state.raw<ReturnType<typeof colourOf>>({});
</script>

<script lang="ts">
  import { developLabel } from '$lib/frameleaf/develop-label';
  /**
   * The full-screen, media-aware quick editor (FL-113).
   *
   * Ported from `design/frameleaf/template/src/Editor.jsx` (QuickEditor). Photos open on Adjust
   * with a histogram and the Light, Color, Effects and Detail groups, presets, and a draggable
   * crop with straighten, quarter turns and flips. Clips open VideoQuickEditor, the video half of
   * the same prototype editor.
   *
   * The stage shows the server's rendered preview of the current recipe as soon as it arrives
   * and says when it is still rendering; until then it shows the original with the prototype's
   * CSS approximation. Geometry is drawn on the stage so crop drags stay immediate and never
   * re-request a render. Save version stores the recipe as a new revision and renders an
   * edited master on the server; the original file is never changed.
   */
  import { goto } from '$app/navigation';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import '$lib/frameleaf/tokens.css';
  import './editor.css';
  import { focusTrap } from '$lib/actions/focus-trap';
  import CropOverlay from '$lib/components/frameleaf/editor/CropOverlay.svelte';
  import DevelopGroup from '$lib/components/frameleaf/editor/DevelopGroup.svelte';
  import EverydayAdjust from '$lib/components/frameleaf/editor/EverydayAdjust.svelte';
  import EditorMenu, { type EditorMenuItem } from '$lib/components/frameleaf/editor/EditorMenu.svelte';
  import EditorSlider from '$lib/components/frameleaf/editor/EditorSlider.svelte';
  import Histogram from '$lib/components/frameleaf/editor/Histogram.svelte';
  import MaskOverlay from '$lib/components/frameleaf/editor/MaskOverlay.svelte';
  import RedactOverlay from '$lib/components/frameleaf/editor/RedactOverlay.svelte';
  import RedactPanel from '$lib/components/frameleaf/editor/RedactPanel.svelte';
  import GenerateExtendStage from '$lib/components/frameleaf/editor/GenerateExtendStage.svelte';
  import GeneratePanel from '$lib/components/frameleaf/editor/GeneratePanel.svelte';
  import GeneratePlaceOverlay from '$lib/components/frameleaf/editor/GeneratePlaceOverlay.svelte';
  import { GenerateSession } from '$lib/components/frameleaf/editor/generate-session.svelte';
  import MaskPanel from '$lib/components/frameleaf/editor/MaskPanel.svelte';
  import PresetStrip from '$lib/components/frameleaf/editor/PresetStrip.svelte';
  import RestorationCompare from '$lib/components/frameleaf/editor/RestorationCompare.svelte';
  import RestorationPanel, {
    type RestorationCompareRequest,
  } from '$lib/components/frameleaf/editor/RestorationPanel.svelte';
  import RoundTripPanel from '$lib/components/frameleaf/editor/RoundTripPanel.svelte';
  import UserPresets from '$lib/components/frameleaf/editor/UserPresets.svelte';
  import NativeRawEditor from '$lib/components/frameleaf/editor/NativeRawEditor.svelte';
  import { isRawName } from '$lib/frameleaf/library-care';
  import VideoQuickEditor from '$lib/components/frameleaf/editor/VideoQuickEditor.svelte';
  import { discardWithUndo } from '$lib/components/frameleaf/editor/discarded-draft';
  import {
    clearRender,
    markRenderReady,
    setRenderProgress,
  } from '$lib/components/frameleaf/editor/pending-render.svelte';
  import { ICON_SIZE } from '$lib/frameleaf/tokens';
  import { mediaQueryManager } from '$lib/stores/media-query-manager.svelte';
  import {
    ASPECTS,
    DEVELOP_GROUPS,
    DEVELOP_KEYS,
    FULL_RECT,
    SOCIAL_PRESETS,
    aspectRatioValue,
    autoToneApplied,
    autoToneCleared,
    autoToneOf,
    cssFilterFor,
    developDefaults,
    fitCropRect,
    isCompareKey,
    isTextEntryTarget,
    presetFor,
    developSourceSize,
    restoredAspect,
    rotateAspect,
    rotateRect,
    straightenScale,
    toneKey,
    type AspectId,
    type CropRect,
    type DevelopGroupId,
    type DevelopValues,
  } from '$lib/frameleaf/develop';
  import {
    PREVIEW_DEBOUNCE_MS,
    developFileUrl,
    followDevelop,
    requestDevelopPreview,
    saveDevelopVersion,
    type PreviewResult,
  } from '$lib/frameleaf/develop-api';
  import { look } from '$lib/frameleaf/look.svelte';
  import { readingKey } from '$lib/frameleaf/reading-direction';
  import type { SyncGroupId } from '$lib/frameleaf/editor-sync';
  import { toastUndo } from '$lib/frameleaf/toast';
  import { perspectiveTransform } from '$lib/frameleaf/perspective';
  import {
    anyRevisionBusy,
    changeDraft,
    draftBase,
    rebaseDraft,
    replayDraft,
    createDraft,
    geometryIsDefault,
    initialRecipe,
    isRevisionBusy,
    normalizeRecipe,
    openingRecipe,
    pickSettings,
    RECIPE_VERSION,
    redoDraft,
    resetGeometry,
    sameRecipe,
    toServerRecipe,
    undoDraft,
    type EditorDraft,
    type EditorRecipe,
  } from '$lib/frameleaf/editor-draft';
  import {
    carriedMaskCount,
    flipMask,
    maskIsActive,
    presetSettingsFrom,
    rotateMask,
    shortChecksum,
    tonePreviewRecipe,
    type EditorMask,
  } from '$lib/frameleaf/photo-tools';
  import {
    addRedactStroke,
    recipeStrokePoints,
    REDACT_DEFAULT_RADIUS,
    REDACT_DEFAULT_STRENGTH,
    undoRedactStroke,
    type RedactStroke,
    type RedactStyle,
  } from '$lib/frameleaf/redact';
  import { nativePublicationState } from '$lib/frameleaf/native-editor-state';
  import { isVideoAsset } from '$lib/frameleaf/viewer-media';
  import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
  import { formatCount } from '$lib/frameleaf/number-format';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import {
    AssetDevelopFileKind,
    AssetDevelopPreset,
    AssetDevelopRevisionKind,
    AssetDevelopRevisionStatus,
    AssetMediaSize,
    cancelAssetDevelopRender,
    dismissRotationSuggestions,
    getAssetDevelop,
    getAssetRotationSuggestion,
    isHttpError,
    renderAssetDevelopRevision,
    revertAssetDevelop,
    type AssetDevelopResponseDto,
    type AssetDevelopRevisionResponseDto,
    type AssetGenerativeEditResponseDto,
    type AssetResponseDto,
    type RotationSuggestionItemDto,
  } from '@frameleaf/sdk';
  import { Icon, Theme as AppTheme, themeManager, toastManager } from '@frameleaf/ui';
  import {
    mdiAutoFix,
    mdiCheck,
    mdiClose,
    mdiCloseCircleOutline,
    mdiChevronLeft,
    mdiChevronRight,
    mdiCompare,
    mdiCompareHorizontal,
    mdiContentCopy,
    mdiContentDuplicate,
    mdiCreation,
    mdiCropRotate,
    mdiDotsVertical,
    mdiFlipHorizontal,
    mdiFlipVertical,
    mdiHdr,
    mdiHdrOff,
    mdiHistory,
    mdiImageFilterVintage,
    mdiImageOutline,
    mdiOpenInApp,
    mdiPlay,
    mdiRaw,
    mdiRedo,
    mdiRestore,
    mdiRotateLeft,
    mdiRotateRight,
    mdiTune,
    mdiUndo,
    mdiVectorEllipse,
  } from '@mdi/js';
  import { onDestroy, onMount, untrack, type Snippet } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import {
    clearEditorContinuity,
    continuityBase,
    keepEditorContinuity,
    readEditorContinuity,
    resumeEditorContinuity,
    saveEditorContinuity,
  } from '$lib/frameleaf/editor-continuity';
  import { imageViewingPreference } from '$lib/frameleaf/viewer-preferences';
  import { getPrivateBrowserStateGeneration } from '$lib/frameleaf/private-browser-state';
  import type { Translations } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';

  type Tool = 'adjust' | 'crop' | 'masks' | 'presets' | 'enhance' | 'generate' | 'versions';

  let {
    asset,
    onClose,
    onRendered,
    onReopen,
    photos = [],
    onOpen,
  }: {
    asset: AssetResponseDto;
    /** `refreshAsset` is true when a saved version changed what the viewer should show. */
    onClose: (refreshAsset?: boolean) => void;
    onRendered?: (assetId: string) => void;
    /**
     * Opens the editor on this item again, for Undo after Cancel or Escape. Without it, discarded
     * edits are only announced.
     */
    onReopen?: (assetId: string) => void;
    /** The person's own items around this one, for the strip in Advanced (2.0). */
    photos?: TimelineAsset[];
    /** Goes to another of `photos` with the editor open. `changed` is true when a version saved here is on show now. */
    onOpen?: (assetId: string, changed: boolean) => void;
  } = $props();

  const isVideo = isVideoAsset(asset);
  /*
   * `asset` follows the viewer, also after this editor has gone: code that runs later must not take the next photo
   * for this one.
   */
  // svelte-ignore state_referenced_locally
  const { id: assetId, ownerId } = asset;
  let nativeOpen = $state(isRawName(asset.originalFileName));
  const privateStateGeneration = getPrivateBrowserStateGeneration();
  const appTheme = $derived(themeManager.value === AppTheme.Dark ? 'dark' : 'light');
  const originalPreviewUrl = $derived(
    getAssetMediaUrl({
      id: assetId,
      size: AssetMediaSize.Preview,
      cacheKey: asset.thumbhash,
      edited: false,
      dynamicRange: asset.imageEncoding?.dynamicRange === 'hdr' ? $imageViewingPreference : undefined,
    }),
  );
  const thumbnailUrl = getAssetMediaUrl({
    id: assetId,
    size: AssetMediaSize.Thumbnail,
    cacheKey: asset.thumbhash,
    edited: false,
  });

  /*
   * FL-83 (E-9, owner decision 2026-09-27): the prototype's photo rail, Adjust, Crop, Enhance and
   * Presets (`Editor.jsx:56-65`). Enhance holds restoration and upscaling, as the prototype's
   * "Enhance & upscale" (`Editor.jsx:1826-1930`). Masks (selective adjustments, FL-64) are part of
   * adjusting, so they open from the Adjust panel and keep Adjust selected in the rail.
   */
  const tools: { id: Tool; label: Translations; icon: string }[] = [
    { id: 'adjust', label: 'frameleaf_editor_tool_adjust', icon: mdiTune },
    { id: 'crop', label: 'frameleaf_editor_tool_crop', icon: mdiCropRotate },
    { id: 'enhance', label: 'frameleaf_editor_tool_enhance', icon: mdiAutoFix },
    // FL-828: Generate (FL-787 mock), with the Redact brush for now; the other tools come with FL-945
    { id: 'generate', label: 'frameleaf_editor_tool_generate', icon: mdiCreation },
    { id: 'presets', label: 'frameleaf_editor_tool_presets', icon: mdiImageFilterVintage },
  ];
  const masksTool = { id: 'masks', label: 'frameleaf_editor_tool_masks', icon: mdiVectorEllipse } as const;
  const versionsTool = { id: 'versions', label: 'frameleaf_editor_tool_versions', icon: mdiHistory } as const;

  /* Frameleaf 2.0 (FL-2490) ----------------------------------------------- */
  /** Only 2.0 draws these, so the classic editor never downloads them. */
  let look2 = $state.raw<typeof import('$lib/frameleaf/look2-editor')>();
  if (look.isV2) {
    void import('$lib/frameleaf/look2-editor').then((parts) => (look2 = parts));
  }
  const everyday = $derived(look.isV2 && !look.isAdvanced);
  const WHITE_BALANCES: [Translations, number, number][] = [
    ['frameleaf_develop_as_shot', 0, 0],
    ['frameleaf_magic_light_day', 6, 3],
    ['frameleaf_edit2_tungsten', -28, 4],
  ];
  let openColour = $state({ curve: false, mixer: false });
  /**
   * VIEWER-P5 (Editor.jsx:2112-2149, `.ed-wide`): on a wide window the top bar carries Copy, Paste,
   * Revert, Versions and Open in Studio as labelled tools; below 1101px they fold into More.
   */
  const wideTopBar = new MediaQuery('min-width: 1101px');
  const inlineActions = $derived(wideTopBar.current && !look.isV2);
  /** Advanced on a wide window keeps the presets and versions open beside the photo. */
  const leftColumn = $derived(wideTopBar.current && look.isAdvanced);

  /** The rail tool a panel belongs to: Masks and Versions open from Adjust and the top bar unless they have their own. */
  const railTool = (id: Tool): Tool => (railTools.some((item) => item.id === id) ? id : 'adjust');
  // Versions is the top-bar popover (Editor.jsx:1924-1943); its full list opens in the panel.
  const panelLabel = (id: Tool): Translations => {
    if (id === 'versions') {
      return 'frameleaf_editor_tool_versions';
    }
    if (id === 'masks') {
      return 'frameleaf_editor_tool_masks';
    }
    return tools.find((item) => item.id === id)!.label;
  };

  /* Draft --------------------------------------------------------------- */
  let draft = $state<EditorDraft>(createDraft());
  let opened = $state<EditorRecipe>(initialRecipe());
  let draftReady = $state(false);
  const recipe = $derived(draft.recipe);
  const values = $derived(Object.fromEntries(DEVELOP_KEYS.map((key) => [key, recipe[key]])) as DevelopValues);
  const dirty = $derived(!sameRecipe(recipe, opened));
  const hdrSource = $derived(asset.imageEncoding?.dynamicRange === 'hdr' && !isRawName(asset.originalFileName));
  const change = (patch: Partial<EditorRecipe>) => {
    if (leftColumn) {
      // the stage goes back to the edit being made
      versionCompare = null;
    }
    draft = changeDraft(draft, patch);
  };

  /** What Auto last set, so the button shows as on until one of those sliders moves. */
  let auto = $state<Partial<DevelopValues> | null>(null);
  const applyAuto = async () => {
    if (autoToneApplied(values, auto)) {
      change(autoToneCleared());
      return;
    }
    try {
      // the stage may show the edit, so Auto reads the original itself
      const image = new Image();
      image.src = originalPreviewUrl;
      await image.decode();
      auto = autoToneOf(image);
      change(auto ?? {});
    } catch (error) {
      handleError(error, $t('frameleaf_editor_preview_error'));
    }
  };
  /** The photo's Tone Curve and Color Mixer. An HDR render leaves both out; the recipe keeps them. */
  const colour = $derived(colourOf(recipe));
  const coloured = $derived(!!(colour.curve || colour.hsl));
  /** Only 2.0's stage waits for the server's picture of them. */
  const colourOnStage = $derived(look.isV2 && coloured);

  /* Server state --------------------------------------------------------- */
  let develop = $state<AssetDevelopResponseDto | null>(null);
  let sourceRevisionId = $state<string | undefined>();
  let developError = $state<string | null>(null);
  let saving = $state(false);
  let stopFollowing: (() => void) | undefined;
  let saveChangedCurrent = false;
  /**
   * FL-431: the current version this edit started from, sent as the save precondition so a save
   * never silently replaces a version another device made current meanwhile. Only this editor's
   * own versions (saved, re-rendered, imported or made current here) move it; undefined until loaded.
   */
  let baseCurrentRevisionId: string | null | undefined;
  const ownRevisionIds = new Set<string>();
  $effect(() => {
    const current = develop?.currentRevisionId;
    if (current && ownRevisionIds.has(current)) {
      baseCurrentRevisionId = current;
    }
  });

  const revisions = $derived(develop?.revisions ?? []);
  const busyRevision = $derived(revisions.find((revision) => isRevisionBusy(revision.status)));
  /**
   * FL-2111: Save version needs something to save: a recipe other than the one opened, or a deliberate
   * return to it when the newest version holds something else (a saved edit this server cannot show yet).
   * A version made by Generate or another app has no settings, so leaving it shows only in the source.
   */
  const canSave = $derived.by(() => {
    if (currentRevision?.kind === AssetDevelopRevisionKind.External && sourceRevisionId !== currentRevision.id) {
      // unless that is saved already and only waits to be made
      const from = revisions.find(({ id }) => id === sourceRevisionId);
      const saved =
        from && from.status !== AssetDevelopRevisionStatus.Rendered && sameRecipe(recipe, normalizeRecipe(from.recipe));
      return !saved;
    }
    if (dirty || draft.undo.length === 0) {
      return dirty;
    }
    const last = Math.max(...revisions.map(({ revision }) => revision));
    const newest = revisions.find(({ revision }) => revision === last);
    // FL-2285: a rendered version that is not on show was set aside (Show this version), so it takes nothing over.
    if (!newest || (newest.status === AssetDevelopRevisionStatus.Rendered && !newest.isCurrent)) {
      return false;
    }
    return !sameRecipe(recipe, normalizeRecipe(newest.recipe));
  });
  const currentRevision = $derived(revisions.find((revision) => revision.id === develop?.currentRevisionId));

  /** The editor has closed: an answer still on its way must not start a poller nothing would stop. */
  let destroyed = false;
  const follow = () => {
    // While Studio waits on a version, its own poller is the one running and must not be replaced.
    if (destroyed || studioAfter) {
      return;
    }
    stopFollowing?.();
    stopFollowing = followDevelop(
      assetId,
      (next) => {
        const finished = develop?.revisions.filter(
          (before) =>
            isRevisionBusy(before.status) &&
            !isRevisionBusy(next.revisions.find((after) => after.id === before.id)?.status ?? before.status),
        );
        develop = next;
        for (const before of finished ?? []) {
          const after = next.revisions.find((revision) => revision.id === before.id);
          if (after?.status === AssetDevelopRevisionStatus.Rendered) {
            saveChangedCurrent = true;
            // a Generate try is shown in its panel; it is a version only once saved
            if (!(tool === 'generate' && after.software === 'Frameleaf Generate')) {
              toastManager.primary($t('frameleaf_editor_version_rendered', { values: { revision: after.revision } }));
            }
          } else if (after?.status === AssetDevelopRevisionStatus.Failed) {
            toastManager.danger(
              $t('frameleaf_editor_version_failed', { values: { revision: after.revision, error: after.error ?? '' } }),
            );
          }
        }
      },
      { onError: (error) => handleError(error, $t('frameleaf_editor_versions_error')) },
    );
  };

  /** What the editor opens on, with the crop shape it was framed with. */
  const startingRecipe = (from: Parameters<typeof openingRecipe>[0]): EditorRecipe => {
    const opening = openingRecipe(from, hdrSource);
    return { ...opening, aspect: restoredAspect(opening, developSourceSize(asset)) };
  };

  /** The base of a draft left before the versions had loaded: it goes on top of whatever they hold. */
  const NOT_LOADED = 'not-loaded';
  onMount(async () => {
    if (isVideo) {
      return;
    }
    try {
      const loaded = await getAssetDevelop({ id: assetId });
      if (destroyed) {
        return;
      }
      develop = loaded;
      baseCurrentRevisionId = loaded.currentRevisionId ?? null;
      sourceRevisionId = loaded.currentRevisionId ?? undefined;
      let start = startingRecipe(loaded);
      const kept = readEditorContinuity(assetId);
      if (kept?.sourceRevisionId && kept.base !== draftBase(ownerId, start)) {
        // The draft goes on from a version this editor saved, which is not the one on show yet.
        const made = loaded.revisions.find(({ id }) => id === kept.sourceRevisionId);
        const newest = Math.max(...loaded.revisions.map(({ revision }) => revision));
        if (made && made.status !== AssetDevelopRevisionStatus.Rendered && made.revision === newest) {
          const from = startingRecipe({ currentRevisionId: made.id, revisions: [made] });
          if (kept.base === draftBase(ownerId, from)) {
            start = from;
            sourceRevisionId = made.id;
            ownRevisionIds.add(made.id);
          }
        }
      }
      const early = draft;
      draft = rebaseDraft(early, start, false);
      opened = start;
      // FL-113: back from Studio (or a reload) with the draft the person left, when it was built on
      // the version the editor has now (App.jsx keeps one edit across the editor and Studio).
      // A draft kept before bases were canonical (an update while the tab was open) is still taken up.
      const plainBase = continuityBase({ ownerId, edit: start });
      const resumed = resumeEditorContinuity<EditorDraft>(
        assetId,
        kept && [plainBase, NOT_LOADED].includes(kept.base) ? kept.base : draftBase(ownerId, start),
      );
      if (resumed.status === 'resumed') {
        // what was changed while the versions loaded goes on top of the draft, one undo away
        const left = { ...resumed.draft, recipe: normalizeRecipe(resumed.draft.recipe, false) };
        draft = replayDraft(early, kept?.base === NOT_LOADED ? rebaseDraft(left, start, false) : left);
        // A draft left on the earlier Restore tool resumes on Enhance, where restoration now lives.
        const resumedTool = resumed.tool === 'restore' ? 'enhance' : resumed.tool;
        if (tools.some((item) => item.id === resumedTool) || resumedTool === 'versions' || resumedTool === 'masks') {
          tool = resumedTool as Tool;
        }
        toastManager.primary($t('frameleaf_editor_continuity_resumed'));
      } else if (resumed.status === 'stale') {
        toastManager.primary($t('frameleaf_editor_continuity_stale'));
      }
      draftReady = true;
      if (anyRevisionBusy(loaded.revisions)) {
        follow();
      }
    } catch (error) {
      if (destroyed) {
        return;
      }
      const message = $t('frameleaf_editor_versions_error');
      developError = message;
      handleError(error, message);
    }
  });

  onDestroy(() => {
    generate.dispose();
    destroyed = true;
    stopFollowing?.();
    previewAbort?.abort();
    clearTimeout(previewTimer);
    serverPreview?.revoke();
  });

  /* Server preview ------------------------------------------------------- */
  let serverPreview = $state<(PreviewResult & { key: string }) | null>(null);
  let previewPending = $state(false);
  let previewFailed = $state(false);
  let previewAbort: AbortController | undefined;
  let previewTimer: ReturnType<typeof setTimeout> | undefined;

  const identityTone = $derived(
    DEVELOP_KEYS.every((key) => recipe[key] === 0) &&
      presetFor(recipe.preset).id === AssetDevelopPreset.Original &&
      !colourOnStage &&
      recipe.masks.every((mask) => !maskIsActive(mask)) &&
      // any Redact operation, painted here or drawn as a region elsewhere, needs the server's render
      recipe.redactions.every((item) => !item.enabled),
  );
  const hdrEditing = $derived([3, 4, 5, 6].includes(recipe.version));
  // Redact edits ordinary (version 1) recipes; HDR versions keep their pinned renderers
  const railTools = $derived.by(() => {
    const offered = tools.filter((item) => item.id !== 'generate' || recipe.version === RECIPE_VERSION);
    if (!look.isV2) {
      return offered;
    }
    const presets = offered.filter((item) => item.id === 'presets');
    const [adjust, crop, ...others] = offered.filter((item) => item.id !== 'presets');
    return everyday
      ? [adjust, ...presets, crop, ...others]
      : [adjust, crop, masksTool, ...others, ...(leftColumn ? [] : [...presets, versionsTool])];
  });
  $effect(() => {
    if (leftColumn && (tool === 'presets' || tool === 'versions')) {
      tool = 'adjust';
    }
  });
  // a version loaded from the Versions menu can be HDR while Generate is open: go back to Adjust
  $effect(() => {
    if (tool === 'generate' && recipe.version !== RECIPE_VERSION) {
      tool = 'adjust';
    }
  });
  const currentToneKey = $derived(toneKey(toServerRecipe(recipe)) + (hdrEditing ? $imageViewingPreference : ''));
  const previewMatches = $derived((!hdrEditing && identityTone) || serverPreview?.key === currentToneKey);

  $effect(() => {
    if (isVideo || nativeOpen) {
      clearTimeout(previewTimer);
      previewAbort?.abort();
      previewPending = false;
      return;
    }
    const key = currentToneKey;
    const identity = identityTone;
    const dynamicRange = hdrEditing ? $imageViewingPreference : undefined;
    const request = tonePreviewRecipe(toServerRecipe(untrack(() => recipe)));
    clearTimeout(previewTimer);
    previewAbort?.abort();
    if (identity && !hdrEditing) {
      previewPending = false;
      previewFailed = false;
      if (look.isV2 && untrack(() => serverPreview)) {
        // an older edit must not flash on the stage when a curve or color mix is made next
        untrack(() => serverPreview?.revoke());
        serverPreview = null;
      }
      return;
    }
    if (untrack(() => serverPreview?.key) === key) {
      previewPending = false;
      previewFailed = false;
      return;
    }
    previewPending = true;
    previewFailed = false;
    const controller = new AbortController();
    previewAbort = controller;
    previewTimer = setTimeout(
      () =>
        void (async () => {
          try {
            const result = await requestDevelopPreview(assetId, request, 1280, controller.signal, dynamicRange);
            if (!result) {
              return;
            }
            if (controller.signal.aborted) {
              // Superseded just as it arrived: nothing will show this image, so free it.
              result.revoke();
              return;
            }
            serverPreview?.revoke();
            serverPreview = { ...result, key };
            previewPending = false;
          } catch (error) {
            if (!controller.signal.aborted) {
              previewPending = false;
              previewFailed = true;
              handleError(error, $t('frameleaf_editor_preview_error'));
            }
          }
        })(),
      PREVIEW_DEBOUNCE_MS,
    );
  });

  /* Stage ---------------------------------------------------------------- */
  let tool = $state<Tool>('adjust');

  /* Redact (FL-828) -------------------------------------------------------- */
  let redactStyle = $state<RedactStyle>('blur');
  let redactStrength = $state(REDACT_DEFAULT_STRENGTH);
  let redactRadius = $state(REDACT_DEFAULT_RADIUS);
  let redactFull = $state(false);
  const redactStroke = (stroke: RedactStroke) => {
    const wire = toServerRecipe(recipe);
    const otherCleanup = (Array.isArray(wire.cleanup) ? wire.cleanup : []).filter(
      (op: { method?: unknown }) => op?.method !== 'redact',
    ).length;
    const next = addRedactStroke(recipe.redactions, stroke, {
      style: redactStyle,
      strength: redactStrength,
      otherCleanup,
      points: recipeStrokePoints(wire),
      newId: () => `r-${crypto.randomUUID().slice(0, 8)}`,
    });
    redactFull = next === null;
    if (next) {
      change({ redactions: next });
    }
  };

  /** On the way to another photo: from here on only unsaved edits are kept, and they wait there. */
  let leaving = false;
  // Keep the real editor draft recoverable after a reload; the saved server recipe remains authoritative.
  $effect(() => {
    if (!draftReady || isVideo || privateStateGeneration !== getPrivateBrowserStateGeneration()) {
      return;
    }
    if (dirty || (!leaving && (draft.undo.length > 0 || draft.redo.length > 0))) {
      saveEditorContinuity({ ...draftRecord(), ...(leaving && { setAside: true as const }) });
    } else {
      clearEditorContinuity(assetId);
    }
  });
  /* Restoration (FL-115) ------------------------------------------------- */
  // Clips are edited by VideoQuickEditor, which takes the dialog's keys (Editor.jsx:1080-1104).
  let videoQuickEditor = $state<VideoQuickEditor>();
  // The before-and-after the restoration panel asked the stage to show. Cleared with the tool.
  let restorationCompare = $state<RestorationCompareRequest | null>(null);
  // Prototype RestorePanel "Loupe" (Studio.jsx:1634).
  let restorationLoupe = $state(false);
  const restoring = $derived(tool === 'enhance');
  $effect(() => {
    if (!restoring) {
      restorationCompare = null;
    }
  });

  let before = $state(false);
  let split = $state(false);
  // Holding compare on a photo shows the untouched original, geometry included, like Apple
  // Photos (Editor.jsx:658-660). Split view keeps the edited framing.
  const showingOriginal = $derived(before && !split);
  // A held compare key or pointer can lose its release when the window loses focus
  // (Editor.jsx:627-637).
  $effect(() => {
    if (!before) {
      return;
    }
    const release = () => (before = false);
    addEventListener('blur', release);
    document.addEventListener('visibilitychange', release);
    return () => {
      removeEventListener('blur', release);
      document.removeEventListener('visibilitychange', release);
    };
  });
  let splitAt = $state(0.5);
  let dragRect = $state<CropRect | null>(null);
  let dragging = $state(false);
  let canvasEl = $state<HTMLDivElement>();
  let afterImage = $state<HTMLImageElement>();
  let imageTick = $state(0);
  let stage = $state({ w: 0, h: 0 });
  let openGroups = $state<Record<DevelopGroupId, boolean>>({ light: true, color: true, effects: false, detail: false });
  let announce = $state('');

  $effect(() => {
    const element = canvasEl;
    if (!element) {
      return;
    }
    const update = () => {
      const box = element.getBoundingClientRect();
      if (box.width !== stage.w || box.height !== stage.h) {
        stage = { w: box.width, h: box.height };
      }
    };
    update();
    // Every supported browser has ResizeObserver; without one the first measurement stands.
    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  });

  const filterInfo = $derived(cssFilterFor(recipe));
  const rect = $derived(dragRect ?? recipe.crop);
  const cropping = $derived(tool === 'crop');
  /** The Generate version saved last, until the versions are read again. */
  let savedGenerated = $state<AssetDevelopRevisionResponseDto | null>(null);
  /**
   * The version the editor goes on from when its pixels are not the original's (made by Generate or another app): the
   * stage shows it as made, at its own size, also after the editor is opened again.
   */
  const externalBase = $derived(
    [savedGenerated, ...(develop?.revisions ?? [])].find(
      (revision) =>
        !!sourceRevisionId &&
        revision?.id === sourceRevisionId &&
        revision.kind === AssetDevelopRevisionKind.External &&
        revision.hasPreview,
    ) ?? null,
  );
  /** FL-2111: nothing to revert while the original is on screen. */
  const isOriginal = $derived(!externalBase && sameRecipe(recipe, openingRecipe(null, hdrSource)));
  // A browser filter cannot draw a curve or color mix: the last server preview stays until the next one arrives.
  const serverShown = $derived(
    (!identityTone || hdrEditing) && !!serverPreview && (previewMatches || hdrEditing || colourOnStage),
  );
  const settled = $derived(previewMatches || hdrEditing || (colourOnStage && serverShown));
  // ponytail: an External base is shown as made; adjusting on top of it still renders from the original
  const baseShown = $derived(!!externalBase && !serverShown && !showingOriginal);
  // FL-2228: the recipe's crop and rotation apply to the original, never to a saved version's size.
  const originalSize = $derived(developSourceSize(asset));
  const source = $derived(
    baseShown && externalBase?.width && externalBase.height
      ? { w: externalBase.width, h: externalBase.height }
      : originalSize,
  );

  /* Generate (FL-945) ------------------------------------------------------ */
  // svelte-ignore state_referenced_locally
  const generate = new GenerateSession({ id: assetId, width: asset.width ?? 0, height: asset.height ?? 0 }, () =>
    follow(),
  );
  let generateOpen = false;
  $effect(() => {
    const open = tool === 'generate' && !isVideo;
    if (open && !generateOpen) {
      generate.load().catch((error: unknown) => handleError(error, $t('frameleaf_generate_error')));
    }
    if (!open && generateOpen) {
      // another tool: a try still running is stopped, and tries that were not saved are discarded once it ends, so
      // none stays the working version
      generate.close().catch((error: unknown) => handleError(error, $t('frameleaf_generate_error')));
    }
    generateOpen = open;
  });
  /** A try kept by Save: it is the working version, and this editor goes on from it. */
  const generatedSaved = (edit: AssetGenerativeEditResponseDto) => {
    savedGenerated = edit.revision ?? null;
    ownRevisionIds.add(edit.revisionId);
    baseCurrentRevisionId = edit.revisionId;
    saveChangedCurrent = true;
    if (destroyed) {
      onRendered?.(assetId);
    }
    if (edit.revision) {
      loadRevision(edit.revision);
    }
    toastManager.primary(
      $t('frameleaf_generate_saved', { values: { name: edit.revision?.label || $t('frameleaf_generate_result') } }),
    );
  };
  const saveGenerated = async () => {
    try {
      const edit = await generate.save();
      if (edit) {
        generatedSaved(edit);
      }
    } catch (error) {
      handleError(error, $t('frameleaf_generate_error'));
    }
  };
  const generateResult = $derived(
    tool === 'generate' && generate.phase === 'result' && generate.shownEdit?.revision
      ? generate.shownEdit.revision
      : null,
  );
  /* Zoom (Advanced in 2.0) ------------------------------------------------- */
  const ZOOMS = [1, 1.5, 2, 4];
  let zoom = $state(1);
  let pan = $state({ x: 0, y: 0 });
  const zoomable = $derived(look.isAdvanced && !cropping && tool !== 'generate');
  const near = $derived(zoomable ? zoom : 1);
  $effect(() => {
    // back to the middle at another size, and when a tool shows the whole photo
    void near;
    pan = { x: 0, y: 0 };
  });
  const beginPan = (event: PointerEvent) => {
    if (near === 1 || !frame || event.button || (event.target as Element).closest('button, [role="slider"]')) {
      return;
    }
    const from = { x: event.clientX - pan.x, y: event.clientY - pan.y };
    const limit = { x: frame.fw / 2, y: frame.fh / 2 };
    const held = (value: number, most: number) => Math.max(-most, Math.min(most, value));
    const move = (e: PointerEvent) => {
      if (e.pointerId === event.pointerId) {
        pan = { x: held(e.clientX - from.x, limit.x), y: held(e.clientY - from.y, limit.y) };
      }
    };
    const end = (e: PointerEvent) => {
      if (e.pointerId === event.pointerId) {
        for (const [name, listener] of [
          ['pointermove', move],
          ['pointerup', end],
          ['pointercancel', end],
        ] as const) {
          removeEventListener(name, listener);
        }
      }
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', end);
    addEventListener('pointercancel', end);
  };

  const frame = $derived.by(() => {
    if (!stage.w || !stage.h) {
      return null;
    }
    const rotated = !showingOriginal && recipe.rotation % 180 !== 0;
    const ow = rotated ? source.h : source.w;
    const oh = rotated ? source.w : source.h;
    const view = cropping || showingOriginal ? FULL_RECT : rect;
    const scale = Math.min(stage.w / (ow * view.w), stage.h / (oh * view.h)) * near;
    const fw = ow * scale;
    const fh = oh * scale;
    return {
      fw,
      fh,
      rotated,
      dx: (view.x + view.w / 2 - 0.5) * fw - pan.x,
      dy: (view.y + view.h / 2 - 0.5) * fh - pan.y,
    };
  });

  const frameStyle = (kind: 'before' | 'after') => {
    if (!frame) {
      return '';
    }
    const { fw, fh, dx, dy } = frame;
    let top = 0;
    let right = 0;
    let bottom = 0;
    let left = 0;
    if (!cropping && !showingOriginal) {
      top = rect.y * fh;
      left = rect.x * fw;
      right = (1 - rect.x - rect.w) * fw;
      bottom = (1 - rect.y - rect.h) * fh;
    }
    if (split) {
      const frameLeft = stage.w / 2 - fw / 2 - dx;
      const splitX = Math.max(0, Math.min(fw, splitAt * stage.w - frameLeft));
      if (kind === 'after') {
        left = Math.max(left, splitX);
      } else {
        right = Math.max(right, fw - splitX);
      }
    }
    const clip = top || right || bottom || left ? `inset(${top}px ${right}px ${bottom}px ${left}px)` : 'none';
    return `width:${fw}px;height:${fh}px;margin-left:${-fw / 2}px;margin-top:${-fh / 2}px;transform:translate(${-dx}px, ${-dy}px);clip-path:${clip}`;
  };
  const mediaStyle = (plain: boolean) => {
    if (!frame) {
      return '';
    }
    const width = frame.rotated ? frame.fh : frame.fw;
    const height = frame.rotated ? frame.fw : frame.fh;
    const filter = plain || settled ? 'none' : filterInfo.filter;
    // the keystone correction applies to the turned and mirrored frame, before the straighten
    const keystone = perspectiveTransform(recipe.perspective, frame.fw, frame.fh);
    const transform = showingOriginal
      ? 'translate(-50%, -50%) scale(1, 1) rotate(0deg)'
      : `translate(-50%, -50%) ${keystone} scale(${recipe.flipHorizontal ? -1 : 1}, ${recipe.flipVertical ? -1 : 1}) rotate(${recipe.rotation}deg)`;
    return `width:${width}px;height:${height}px;transform:${transform};filter:${filter}`;
  };
  const straightenStyle = $derived.by(() => {
    if (!frame) {
      return '';
    }
    return showingOriginal
      ? 'transform:rotate(0deg) scale(1)'
      : `transform:rotate(${recipe.straighten}deg) scale(${straightenScale(frame.fw, frame.fh, recipe.straighten)})`;
  });
  const windowStyle = $derived(
    frame
      ? `left:${rect.x * frame.fw}px;top:${rect.y * frame.fh}px;width:${rect.w * frame.fw}px;height:${rect.h * frame.fh}px`
      : '',
  );
  const afterSrc = $derived.by(() => {
    if (serverShown && serverPreview) {
      return serverPreview.url;
    }
    if (externalBase) {
      return developFileUrl(assetId, externalBase.id, AssetDevelopFileKind.Preview, externalBase.renderedAt);
    }
    return originalPreviewUrl;
  });
  const cropFrame = $derived(
    frame
      ? { width: frame.fw, height: frame.fh, left: stage.w / 2 - frame.fw / 2, top: stage.h / 2 - frame.fh / 2 }
      : null,
  );
  const aspectRatio = $derived(frame ? aspectRatioValue(recipe.aspect, frame.fw, frame.fh) : null);
  const orientedSource = $derived(frame?.rotated ? { w: source.h, h: source.w } : source);

  /* Crop, orientation and presets ------------------------------------------ */
  const chooseAspect = (id: AspectId) => {
    if (!frame) {
      return;
    }
    const ratio = aspectRatioValue(id, frame.fw, frame.fh);
    change({ aspect: id, crop: id === 'Free' ? recipe.crop : fitCropRect(ratio, frame.fw, frame.fh) });
  };
  // Masks turn and mirror with the frame, like the crop, so they stay on the same content (FL-64).
  // The frame is always turned before it is mirrored (stage and renderer alike), so with one
  // mirror applied a clockwise turn moves the drawn frame's content counter-clockwise.
  const rotate = (clockwise: boolean) => {
    const drawn = recipe.flipHorizontal === recipe.flipVertical ? clockwise : !clockwise;
    change({
      rotation: (recipe.rotation + (clockwise ? 90 : 270)) % 360,
      crop: rotateRect(recipe.crop, drawn),
      aspect: rotateAspect(recipe.aspect),
      masks: recipe.masks.map((mask) => rotateMask(mask, drawn)),
    });
  };

  /* FL-958: Sideways photo rotation suggestion for the open photo ---------- */
  let rotationSuggestion = $state<RotationSuggestionItemDto | null>(null);
  let rotationSuggestionBusy = $state(false);
  $effect(() => {
    const id = asset.id;
    let current = true;
    rotationSuggestion = null;
    if (isVideoAsset(asset)) {
      return;
    }
    void getAssetRotationSuggestion({ id })
      .then((res) => {
        if (current) {
          rotationSuggestion = res.suggestion ?? null;
        }
      })
      .catch(() => {
        if (current) {
          rotationSuggestion = null;
        }
      });
    return () => {
      current = false;
    };
  });

  const rotationSuggestionDirection = $derived.by(() => {
    const deg = rotationSuggestion?.degrees;
    if (deg === 90) {
      return $t('frameleaf_rotation_degrees_90');
    }
    if (deg === 180) {
      return $t('frameleaf_rotation_degrees_180');
    }
    return $t('frameleaf_rotation_degrees_270');
  });

  const applySuggestedRotation = () => {
    if (!rotationSuggestion) {
      return;
    }
    const turns = Math.round((((rotationSuggestion.degrees % 360) + 360) % 360) / 90);
    for (let i = 0; i < turns; i++) {
      rotate(true);
    }
    const id = rotationSuggestion.assetId;
    rotationSuggestion = null;
    void dismissRotationSuggestions({ rotationSuggestionActionDto: { assetIds: [id] } }).catch(() => {});
  };

  const dismissSuggestedRotation = async () => {
    if (!rotationSuggestion) {
      return;
    }
    rotationSuggestionBusy = true;
    try {
      await dismissRotationSuggestions({
        rotationSuggestionActionDto: { assetIds: [rotationSuggestion.assetId] },
      });
      rotationSuggestion = null;
    } catch {
      rotationSuggestion = null;
    } finally {
      rotationSuggestionBusy = false;
    }
  };
  const flip = (axis: 'h' | 'v') =>
    change(
      axis === 'h'
        ? {
            flipHorizontal: !recipe.flipHorizontal,
            crop: { ...recipe.crop, x: 1 - recipe.crop.x - recipe.crop.w },
            masks: recipe.masks.map((mask) => flipMask(mask, 'h')),
          }
        : {
            flipVertical: !recipe.flipVertical,
            crop: { ...recipe.crop, y: 1 - recipe.crop.y - recipe.crop.h },
            masks: recipe.masks.map((mask) => flipMask(mask, 'v')),
          },
    );

  /* Masks, presets and version comparison (FL-64) -------------------------- */
  let selectedMaskId = $state<string | null>(null);
  let dragMask = $state<EditorMask | null>(null);
  const selectedMask = $derived(dragMask ?? recipe.masks.find((mask) => mask.id === selectedMaskId) ?? null);
  $effect(() => {
    if (selectedMaskId && recipe.masks.every((mask) => mask.id !== selectedMaskId)) {
      selectedMaskId = recipe.masks[0]?.id ?? null;
    }
  });
  const commitMask = (next: EditorMask) =>
    change({ masks: recipe.masks.map((mask) => (mask.id === next.id ? next : mask)) });
  const currentSettings = $derived(presetSettingsFrom(pickSettings(recipe)));

  let moreMenu = $state<EditorMenu>();
  let versionCompare = $state<RestorationCompareRequest | null>(null);
  // Another tool, or a finished Generate result, takes the stage back.
  $effect(() => {
    // eslint-disable-next-line @typescript-eslint/no-unused-expressions
    [tool, generateResult?.id];
    versionCompare = null;
  });
  const step = (to: typeof undoDraft) => {
    if (leftColumn) {
      versionCompare = null;
    }
    draft = to(draft);
  };
  const compareVersion = (revision: AssetDevelopRevisionResponseDto) => {
    versionCompare = versionCompare?.after.includes(revision.id)
      ? null
      : {
          before: originalPreviewUrl,
          after: developFileUrl(assetId, revision.id, AssetDevelopFileKind.Preview, revision.renderedAt),
          isVideo: false,
          beforeLabel: $t('frameleaf_editor_version_original'),
          afterLabel:
            developLabel(revision, $t) ??
            $t('frameleaf_editor_version_number', { values: { revision: revision.revision } }),
        };
  };
  const onImported = (revision: AssetDevelopRevisionResponseDto) => {
    ownRevisionIds.add(revision.id);
    develop = {
      assetId,
      currentRevisionId: develop?.currentRevisionId ?? null,
      revisions: [revision, ...(develop?.revisions ?? []).filter((item) => item.id !== revision.id)],
    };
    follow();
  };
  const allAdjustDefault = $derived(DEVELOP_KEYS.every((key) => recipe[key] === 0));
  const currentPreset = $derived(presetFor(recipe.preset));

  const beginSplit = (event: PointerEvent) => {
    event.preventDefault();
    const box = canvasEl?.getBoundingClientRect();
    if (!box) {
      return;
    }
    const target = event.currentTarget as HTMLElement;
    const pointerId = event.pointerId;
    const move = (e: PointerEvent) => {
      if (e.pointerId === pointerId) {
        splitAt = Math.max(0.04, Math.min(0.96, (e.clientX - box.left) / box.width));
      }
    };
    const end = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) {
        return;
      }
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', end);
      target.removeEventListener('pointercancel', end);
    };
    try {
      target.setPointerCapture(pointerId);
    } catch {
      // best effort
    }
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', end);
    target.addEventListener('pointercancel', end);
  };

  /* Top bar actions ------------------------------------------------------- */
  const draftRecord = () => ({
    assetId,
    kind: 'photo' as const,
    draft: $state.snapshot(draft),
    base: develop ? draftBase(ownerId, opened) : NOT_LOADED,
    ...(sourceRevisionId && { sourceRevisionId }),
    tool,
    playhead: { num: 0, den: 1 },
  });
  /** The record, before the versions came too: an older draft may be waiting then, and these edits go on top of it. */
  const waitingRecord = () => {
    const older = draftReady ? null : readEditorContinuity<EditorDraft>(assetId);
    return {
      ...draftRecord(),
      ...(older && {
        ...older,
        draft: replayDraft($state.snapshot(draft) as EditorDraft, {
          ...older.draft,
          recipe: normalizeRecipe(older.draft.recipe, false),
        }),
      }),
    };
  };
  /**
   * Cancel and Escape close at once, as the prototype does; nothing was written. Unsaved edits are
   * not lost with them: the toast that says they were discarded offers Undo, which reopens the
   * editor on the same draft (see `discarded-draft.ts`).
   */
  let discardedRecord: ReturnType<typeof waitingRecord> | undefined;
  const cancel = () => {
    focusStrip = false;
    keepFollowing();
    // FL-1771: edits a save already on its way holds are not discarded: that version is still made
    const discarded = dirty && !(saving && savingRecipe && sameRecipe(recipe, savingRecipe));
    const record =
      discarded && onReopen && privateStateGeneration === getPrivateBrowserStateGeneration() ? waitingRecord() : null;
    if (draftReady) {
      clearEditorContinuity(assetId);
    } else {
      keepEditorContinuity(assetId);
    }
    draftReady = false;
    if (record && onReopen) {
      discardedRecord = record;
      discardWithUndo(record, $t('frameleaf_editor_edits_discarded'), onReopen);
    } else if (discarded) {
      toastManager.primary($t('frameleaf_editor_edits_discarded'));
    }
    onClose(saveChangedCurrent);
  };
  /**
   * Open in Studio keeps the draft (FL-113; App.jsx `openStudio` only switches screens): Studio
   * opens the saved photo, and the draft waits here until the person returns. With unsaved edits
   * that is said in so many words as Studio opens, because Studio does not show them.
   */
  const openStudio = () => {
    const carrying = dirty || draft.undo.length > 0 || draft.redo.length > 0;
    if (privateStateGeneration === getPrivateBrowserStateGeneration() && carrying) {
      saveEditorContinuity(waitingRecord());
    }
    if (dirty) {
      toastManager.primary($t('frameleaf_editor_studio_edits_waiting'));
    }
    const pending = pendingOwn();
    if (pending) {
      // Studio shows the saved photo, so it waits for the version just saved here.
      announce = $t('frameleaf_editor_studio_finishing');
      toastManager.primary(announce);
      finishThenStudio(pending.id);
      return;
    }
    onClose(saveChangedCurrent);
    void goto(Route.studio({ assetIds: [assetId], returnTo: assetId }));
  };
  const revertDraft = () => {
    sourceRevisionId = undefined;
    // The same Original the editor opens on: an HDR photo's carries its HDR policy.
    change({ opaqueRecipe: undefined, ...openingRecipe(null, hdrSource) });
  };
  const copySettings = () => {
    settingsClipboard = pickSettings(recipe);
    colourClipboard = $state.snapshot(colour);
    toastManager.primary($t('frameleaf_editor_settings_copied'));
  };
  const pasteSettings = () => {
    if (!settingsClipboard) {
      return;
    }
    change({ ...settingsClipboard, ...(look.isV2 && withColour(recipe.opaqueRecipe, colourClipboard)) });
    toastManager.primary($t('frameleaf_editor_settings_pasted'));
  };
  /** The version being finished before Studio opens on it ("Save version, then open in Studio"). */
  let studioAfter = $state<string | null>(null);
  /** The recipe the save on its way holds. */
  let savingRecipe: EditorRecipe | undefined;
  const postVersion = (savedRecipe: EditorRecipe) =>
    saveDevelopVersion(assetId, savedRecipe, sourceRevisionId, baseCurrentRevisionId);
  const isVersionConflict = (error: unknown) =>
    isHttpError(error) &&
    error.status === 409 &&
    (error.data as { code?: unknown } | undefined)?.code === 'develop_current_revision_changed';
  /** Whether what became current is this editor's own version, finished since the last look at the server. */
  const ownVersionLanded = async () => {
    // a failed look is reported with the conflict itself
    const latest = ownRevisionIds.size > 0 ? await getAssetDevelop({ id: assetId }).catch(() => null) : null;
    const current = latest?.currentRevisionId;
    if (!latest || !current || current === baseCurrentRevisionId || !ownRevisionIds.has(current)) {
      return false;
    }
    develop = latest;
    baseCurrentRevisionId = current;
    saveChangedCurrent = true;
    return true;
  };
  const saveVersion = async (thenStudio = false) => {
    if (saving || studioAfter) {
      return;
    }
    saving = true;
    // What this save holds: an edit made while it is on its way stays unsaved, and shows as unsaved.
    const savedRecipe = $state.snapshot(recipe) as EditorRecipe;
    savingRecipe = savedRecipe;
    const hdr = hdrSource;
    try {
      const { revision, saveOnly } = await postVersion(savedRecipe).catch(async (error) => {
        if (isVersionConflict(error) && (await ownVersionLanded())) {
          return postVersion(savedRecipe);
        }
        throw error;
      });
      // What the server wrote is what the next edit builds on, and what a draft is matched against later.
      const written = {
        ...openingRecipe({ currentRevisionId: revision.id, revisions: [revision] }, hdr),
        aspect: savedRecipe.aspect,
      };
      const settle = (one: EditorRecipe) => (sameRecipe(one, savedRecipe) ? { ...written, aspect: one.aspect } : one);
      const settled = {
        recipe: settle(recipe),
        undo: draft.undo.map((one) => settle(one)),
        redo: draft.redo.map((one) => settle(one)),
      };
      if (destroyed) {
        // Closed while saving. Edits made after pressing Save wait on the version it made; the rest is saved.
        const after = { draft: settled, base: draftBase(ownerId, written), sourceRevisionId: revision.id };
        const left = readEditorContinuity<EditorDraft>(assetId);
        if (left && left.base === draftBase(ownerId, opened)) {
          if (sameRecipe(settled.recipe, written)) {
            clearEditorContinuity(assetId);
          } else if (privateStateGeneration === getPrivateBrowserStateGeneration()) {
            saveEditorContinuity({ ...left, ...after });
          }
        }
        if (discardedRecord) {
          Object.assign(discardedRecord, after);
        }
        // The version exists, so its render is still reported, but this closed editor must not close
        // whatever is open now or take the person to Studio.
        if (!saveOnly) {
          followAfterClose(revision.id, assetId);
        }
        return;
      }
      ownRevisionIds.add(revision.id);
      develop = {
        assetId,
        currentRevisionId: develop?.currentRevisionId ?? null,
        revisions: [revision, ...(develop?.revisions ?? []).filter((item) => item.id !== revision.id)],
      };
      draft = settled;
      opened = written;
      sourceRevisionId = revision.id;
      draftReady = false;
      clearEditorContinuity(assetId);
      if (leaving) {
        // The next photo is still loading: what was changed after Save waits here, and the viewer follows the version.
        draftReady = true;
        setAside();
        if (!saveOnly) {
          followAfterClose(revision.id, assetId);
        }
        return;
      }
      announce = saveOnly
        ? $t('frameleaf_editor_version_saved_newer_renderer')
        : $t('frameleaf_editor_version_queued', { values: { revision: revision.revision } });
      if (thenStudio && !saveOnly) {
        // Studio shows the saved photo, so it opens once this version is the one on show.
        announce = $t('frameleaf_editor_studio_finishing');
        toastManager.primary(announce);
        finishThenStudio(revision.id);
        return;
      }
      toastManager.primary(announce);
      if (look.isAdvanced) {
        // Advanced goes on from the version just saved; its render is followed here.
        draftReady = true;
        if (!saveOnly) {
          follow();
        }
        return;
      }
      if (!saveOnly) {
        followAfterClose(revision.id, assetId);
      }
      onClose(saveChangedCurrent);
    } catch (error) {
      if (isVersionConflict(error)) {
        if (destroyed) {
          toastManager.warning($t('frameleaf_editor_version_conflict'));
          return;
        }
        await reloadAfterConflict();
        return;
      }
      handleError(error, $t('frameleaf_editor_save_error'));
    } finally {
      saving = false;
    }
  };
  /** FL-431 409: another device moved the current version. Show what the server holds now; keep the draft. */
  const reloadAfterConflict = async () => {
    toastManager.warning($t('frameleaf_editor_version_conflict'));
    try {
      develop = await getAssetDevelop({ id: assetId });
      baseCurrentRevisionId = develop.currentRevisionId ?? null;
    } catch (error) {
      handleError(error, $t('frameleaf_editor_versions_error'));
    }
  };
  /**
   * "Save version, then open in Studio": the editor stays, showing the progress, until the saved
   * version is the one on show (the renderer publishes its files just before it makes the version
   * current, so both are waited for); then Studio opens on it. A failed or cancelled version stays here.
   */
  const finishThenStudio = (revisionId: string) => {
    studioAfter = revisionId;
    let waits = 0;
    stopFollowing?.();
    stopFollowing = followDevelop(
      assetId,
      (next) => {
        develop = next;
        const after = next.revisions.find((revision) => revision.id === revisionId);
        if (
          after &&
          (isRevisionBusy(after.status) ||
            (nativePublicationState(next, revisionId).awaitingPublication && ++waits < 10))
        ) {
          return;
        }
        stopFollowing?.();
        studioAfter = null;
        if (after?.status === AssetDevelopRevisionStatus.Rendered && next.currentRevisionId === revisionId) {
          saveChangedCurrent = true;
          onClose(true);
          void goto(Route.studio({ assetIds: [assetId], returnTo: assetId }));
          return;
        }
        // The editor stays open: later edits are recoverable again, and other renders stay followed.
        draftReady = true;
        if (after?.status === AssetDevelopRevisionStatus.Failed) {
          toastManager.danger(
            $t('frameleaf_editor_version_failed', { values: { revision: after.revision, error: after.error ?? '' } }),
          );
        } else if (!after || after.status === AssetDevelopRevisionStatus.Rendered) {
          toastManager.danger($t('frameleaf_editor_versions_error'));
        }
        if (anyRevisionBusy(next.revisions)) {
          follow();
        }
      },
      {
        onError: (error) => {
          studioAfter = null;
          draftReady = true;
          handleError(error, $t('frameleaf_editor_versions_error'));
        },
        continueWhile: (next) => nativePublicationState(next, revisionId).awaitingPublication && waits < 10,
      },
    );
  };
  /**
   * Save version closes the editor (App.jsx `saveVersion`; Advanced in 2.0 stays), so the render it queued is followed
   * outside the component: this poller is not stopped on destroy, and it only announces the
   * outcome of that one revision. The formatter is captured while still mounted.
   */
  const followAfterClose = (revisionId: string, assetId: string) => {
    const translate = $t;
    let stop = () => {};
    let renderedBeforeCurrent = 0;
    // The viewer shows this on the photo while the edit is on its way (pending-render.svelte.ts).
    setRenderProgress(assetId, null);
    stop = followDevelop(
      assetId,
      (next) => {
        const after = next.revisions.find((revision) => revision.id === revisionId);
        if (!after) {
          clearRender(assetId);
          return;
        }
        if (isRevisionBusy(after.status)) {
          setRenderProgress(
            assetId,
            after.status === AssetDevelopRevisionStatus.Rendering ? (after.progress ?? null) : null,
          );
          return;
        }
        // The renderer publishes files/status just before setCurrent. Wait for the current flag
        // so the viewer's refresh cannot cache the previous pixels under this revision's key.
        if (after.status === AssetDevelopRevisionStatus.Rendered && next.currentRevisionId !== revisionId) {
          if (++renderedBeforeCurrent >= 10) {
            stop();
            clearRender(assetId);
            toastManager.danger(translate('frameleaf_editor_versions_error'));
          }
          return;
        }
        stop();
        if (after.status === AssetDevelopRevisionStatus.Rendered) {
          markRenderReady(assetId);
          toastManager.primary(
            translate('frameleaf_editor_version_rendered', { values: { revision: after.revision } }),
          );
          // This poller outlives the editor; `asset` may by now be the next photo.
          onRendered?.(assetId);
          return;
        }
        clearRender(assetId);
        if (after.status === AssetDevelopRevisionStatus.Failed) {
          toastManager.danger(
            translate('frameleaf_editor_version_failed', {
              values: { revision: after.revision, error: after.error ?? '' },
            }),
          );
        }
      },
      {
        onError: (error) => {
          clearRender(assetId);
          handleError(error, translate('frameleaf_editor_versions_error'));
        },
        continueWhile: (next) =>
          nativePublicationState(next, revisionId).awaitingPublication && renderedBeforeCurrent < 10,
      },
    );
  };
  /** Advanced saves and stays, so it can close while a saved version is still being made: the viewer waits for it. */
  const pendingOwn = () =>
    look.isAdvanced ? revisions.find(({ id, status }) => ownRevisionIds.has(id) && isRevisionBusy(status)) : undefined;
  let followedId: string | undefined;
  const keepFollowing = () => {
    const pending = pendingOwn();
    if (pending && pending.id !== followedId) {
      // once: a held arrow leaves more than once before the next photo is here
      followedId = pending.id;
      followAfterClose(pending.id, assetId);
    }
  };
  const cancelRender = async (revision: AssetDevelopRevisionResponseDto) => {
    try {
      const updated = await cancelAssetDevelopRender({ id: assetId, revisionId: revision.id });
      replaceRevision(updated);
    } catch (error) {
      handleError(error, $t('frameleaf_editor_cancel_error'));
    }
  };
  const renderRevision = async (revision: AssetDevelopRevisionResponseDto) => {
    try {
      const updated = await renderAssetDevelopRevision({ id: assetId, revisionId: revision.id });
      if (destroyed) {
        followAfterClose(updated.id, assetId);
        return;
      }
      ownRevisionIds.add(updated.id);
      replaceRevision(updated);
      follow();
    } catch (error) {
      handleError(error, $t('frameleaf_editor_save_error'));
    }
  };
  const makeCurrent = async (revision: AssetDevelopRevisionResponseDto | null) => {
    try {
      develop = await revertAssetDevelop({ id: assetId, assetDevelopRevertDto: { revisionId: revision?.id } });
      baseCurrentRevisionId = develop.currentRevisionId ?? null;
      saveChangedCurrent = true;
      // FL-2285: the stage follows the version now on show, the original included. A version made by Generate or
      // another app has no settings to load, but the stage goes on from it, as made. What is on show is the new
      // starting point, so it is not an unsaved change (the draft before it stays one undo away).
      loadRevision(revision);
      opened = draft.recipe;
      if (destroyed) {
        onRendered?.(assetId);
      }
      toastManager.primary(
        revision
          ? $t('frameleaf_editor_version_made_current', { values: { revision: revision.revision } })
          : $t('frameleaf_editor_reverted_to_original'),
      );
    } catch (error) {
      handleError(error, $t('frameleaf_editor_revert_error'));
    }
  };
  const loadRevision = (revision: AssetDevelopRevisionResponseDto | null) => {
    sourceRevisionId = revision?.id;
    // A recipe with no opaque part (Original, or a plain version) must not keep the one loaded before it.
    const opening = openingRecipe(
      revision ? { currentRevisionId: revision.id, revisions: [revision] } : null,
      hdrSource,
    );
    change({ opaqueRecipe: undefined, ...opening, aspect: restoredAspect(opening, originalSize) });
    if (tool === 'versions') {
      tool = 'adjust';
    }
  };
  const replaceRevision = (updated: AssetDevelopRevisionResponseDto) => {
    if (!develop) {
      return;
    }
    develop = {
      ...develop,
      revisions: develop.revisions.map((revision) => (revision.id === updated.id ? updated : revision)),
    };
  };

  /* The strip and Sync (Advanced in 2.0) ------------------------------------ */
  let picked = $state<string[]>([]);
  let syncOpen = $state(false);
  let synced = $state(0);
  const stripShown = $derived(look.isAdvanced && !!look2 && !!onOpen && photos.length > 1);
  let rawEditor = $state<NativeRawEditor>();
  const openPhoto = (id: string) => {
    if (nativeOpen && rawEditor) {
      // RAW development keeps no draft, so it asks first
      rawEditor.leaveThen(() => leaveFor(id));
    } else {
      leaveFor(id);
    }
  };
  /** Unsaved edits wait on this photo until it is edited again; without any, nothing is left behind. */
  const setAside = () => {
    if (isVideo) {
      videoQuickEditor?.setAside();
      return;
    }
    leaving = true;
    if (privateStateGeneration !== getPrivateBrowserStateGeneration()) {
      return;
    }
    if (dirty) {
      saveEditorContinuity({ ...waitingRecord(), setAside: true });
    } else if (draftReady) {
      clearEditorContinuity(assetId);
    }
  };
  const leaveFor = (id: string) => {
    keepFollowing();
    setAside();
    focusStrip = true;
    onOpen?.(id, saveChangedCurrent);
  };
  // Arriving from the strip, focus stays on it: on Done, a second Enter would close the editor.
  let shell = $state<HTMLElement>();
  $effect(() => {
    if (stripShown && focusStrip) {
      focusStrip = false;
      // after the dialog has put focus on its first control
      setTimeout(() => shell?.querySelector<HTMLElement>(':scope .fl2-strip [aria-current="true"]')?.focus(), 0);
    }
  });
  /** Left and Right go through the strip, unless the control in focus uses them itself. */
  const stepPhoto = (event: KeyboardEvent) => {
    const by = { ArrowLeft: -1, ArrowRight: 1 }[readingKey(event.key)];
    const target = event.target as Element;
    if (
      !by ||
      // a control that used the key itself, and a Generate try that leaving would throw away
      event.defaultPrevented ||
      (tool === 'generate' && ['working', 'result'].includes(generate.phase)) ||
      !stripShown ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey ||
      target.closest(
        'input, select, textarea, [role="slider"], [role="tab"], [role="radiogroup"], [role="menu"], [role="group"], .ed-frame, .ed-crop',
      )
    ) {
      return false;
    }
    event.preventDefault();
    const next = photos[photos.findIndex(({ id }) => id === assetId) + by];
    if (next) {
      openPhoto(next.id);
    }
    return true;
  };
  const sync = async (groups: SyncGroupId[]) => {
    const ids = picked;
    if (ids.length === 0) {
      // the second press of a double-click
      return;
    }
    const translate = $t;
    const size = originalSize;
    picked = [];
    // loaded with the strip
    const { syncEdits, undoSync } = look2!;
    const { changed, skipped, failed } = await syncEdits(ids, $state.snapshot(recipe) as EditorRecipe, groups, size);
    synced++;
    // still ticked, so trying again is one press
    picked = [...new Set([...picked, ...failed])];
    const left = [
      skipped > 0 && translate('frameleaf_edit2_sync_skipped', { values: { count: skipped } }),
      failed.length > 0 && translate('frameleaf_develop_sync_failed'),
    ].filter(Boolean);
    if (changed.length === 0) {
      toastManager.warning(left.join(' '));
      return;
    }
    toastUndo(
      [translate('frameleaf_develop_sync_done', { values: { count: changed.length } }), ...left].join(' '),
      async () => {
        const undone = await undoSync(changed);
        synced++;
        if (undone > 0) {
          toastManager.primary(translate('frameleaf_edit2_sync_undone', { values: { count: undone } }));
        }
        if (undone < changed.length) {
          toastManager.danger(translate('frameleaf_editor_revert_error'));
        }
      },
    );
  };

  /* Keyboard -------------------------------------------------------------- */
  const onKeyDown = (event: KeyboardEvent) => {
    if (nativeOpen) {
      return;
    }
    if (isVideo) {
      if (!stepPhoto(event)) {
        videoQuickEditor?.keyDown(event);
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      void cancel();
      return;
    }
    // Compare, undo and redo also work while an adjustment slider has focus, so you can nudge, check and
    // take it back (Editor.jsx:1082-1088, FL-2286).
    if (isTextEntryTarget(event.target)) {
      return;
    }
    if (isCompareKey(event)) {
      event.preventDefault();
      if (!event.repeat) {
        before = true;
      }
      return;
    }
    const key = event.key.toLowerCase();
    const mod = event.metaKey || event.ctrlKey;
    if (stepPhoto(event)) {
      return;
    }
    if (key === 'z' && mod && event.shiftKey) {
      event.preventDefault();
      step(redoDraft);
    } else if (key === 'z' && mod) {
      event.preventDefault();
      step(undoDraft);
    }
  };
  const onKeyUp = (event: KeyboardEvent) => {
    if (nativeOpen) {
      return;
    }
    if (isVideo) {
      videoQuickEditor?.keyUp(event);
      return;
    }
    if (isCompareKey(event, { release: true })) {
      before = false;
    }
  };
  const railKey = (event: KeyboardEvent) => {
    const index = railTools.findIndex((item) => item.id === railTool(tool));
    let next: number;
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowRight': {
        next = index + 1;
        break;
      }
      case 'ArrowUp':
      case 'ArrowLeft': {
        next = index - 1;
        break;
      }
      case 'Home': {
        next = 0;
        break;
      }
      case 'End': {
        next = railTools.length - 1;
        break;
      }
      default: {
        return;
      }
    }
    event.preventDefault();
    const target = railTools[(next + railTools.length) % railTools.length];
    tool = target.id;
    (event.currentTarget as HTMLElement).querySelector<HTMLElement>(`[data-tool="${CSS.escape(target.id)}"]`)?.focus();
  };

  const dimensions = $derived(asset.width && asset.height ? `${asset.width} × ${asset.height}` : '');
  // "with Anna, Ben" in the title (Editor.jsx:1173-1175, 1861-1863); only named people.
  const peopleNames = $derived(
    (asset.people ?? []).map((person) => person.name).filter((name): name is string => !!name),
  );

  /* Top-bar popovers (Editor.jsx:1047-1077) -------------------------------- */
  const versionItems = $derived.by((): EditorMenuItem[] => [
    {
      id: 'original',
      label: $t('frameleaf_editor_version_original'),
      icon: mdiImageOutline,
      checked: isOriginal,
      note: develop && !develop.currentRevisionId ? $t('frameleaf_editor_current') : undefined,
      onSelect: () => loadRevision(null),
    },
    ...revisions
      .filter((revision) => revision.kind !== AssetDevelopRevisionKind.External)
      .map((revision) => ({
        id: revision.id,
        label:
          developLabel(revision, $t) ??
          $t('frameleaf_editor_version_number', { values: { revision: revision.revision } }),
        icon: mdiHistory,
        checked: sameRecipe(recipe, normalizeRecipe(revision.recipe)),
        note: revision.isCurrent ? $t('frameleaf_editor_current') : statusLabel(revision),
        onSelect: () => loadRevision(revision),
      })),
    {
      id: 'manage',
      label: $t('frameleaf_editor_manage_versions'),
      icon: mdiHistory,
      separated: true,
      onSelect: () => (tool = 'versions'),
    },
  ]);
  /** With unsaved edits, Studio asks what to open: these two choices (inline or in More). */
  const studioItems = $derived.by((): EditorMenuItem[] =>
    dirty
      ? [
          {
            id: 'studio-save',
            label: $t('frameleaf_editor_studio_save_first'),
            icon: mdiOpenInApp,
            disabled: saving || !!developError || !!studioAfter,
            onSelect: () => void saveVersion(true),
          },
          {
            id: 'studio',
            label: $t('frameleaf_editor_studio_without_edits'),
            icon: mdiImageOutline,
            title: $t('frameleaf_editor_studio_without_edits_title'),
            onSelect: openStudio,
          },
        ]
      : [
          {
            id: 'studio',
            label: $t('frameleaf_editor_open_in_studio'),
            icon: mdiOpenInApp,
            disabled: !!studioAfter,
            onSelect: openStudio,
          },
        ],
  );
  /*
   * More holds everything that is not history, compare, versions or Save: the settings clipboard,
   * Reset all edits, RAW development, how HDR is shown on this screen, and the way to Studio. On a
   * wide window the clipboard, Revert and Studio sit in the bar instead (VIEWER-P5), so each still
   * lives in one place.
   */
  const moreItems = $derived.by((): EditorMenuItem[] =>
    moreEntries().map((item, index) => (index === 0 && item.separated ? { ...item, separated: false } : item)),
  );
  const moreEntries = (): EditorMenuItem[] => [
    ...(inlineActions
      ? []
      : [
          { id: 'copy', label: $t('frameleaf_editor_copy_settings'), icon: mdiContentCopy, onSelect: copySettings },
          {
            id: 'paste',
            label: $t('frameleaf_editor_paste_settings'),
            icon: mdiContentDuplicate,
            disabled: !settingsClipboard,
            onSelect: pasteSettings,
          },
          {
            id: 'revert',
            label: $t('frameleaf_editor_reset_all'),
            icon: mdiRestore,
            disabled: isOriginal,
            onSelect: revertDraft,
          },
        ]),
    // The Versions popover leaves the phone's single row; its list is one step away here.
    ...((look.isV2 ? !leftColumn : mediaQueryManager.maxMd)
      ? [
          {
            id: 'versions',
            label: $t('frameleaf_editor_tool_versions'),
            icon: mdiHistory,
            separated: true,
            onSelect: () => (tool = 'versions'),
          },
        ]
      : []),
    ...(everyday || (look.isV2 && mediaQueryManager.maxMd)
      ? [
          {
            id: 'split',
            label: $t('frameleaf_editor_split_view'),
            icon: mdiCompareHorizontal,
            checked: split,
            toggle: true,
            onSelect: () => (split = !split),
          },
        ]
      : []),
    ...(isRawName(asset.originalFileName)
      ? [
          {
            id: 'raw',
            label: $t('frameleaf_editor_raw_development'),
            icon: mdiRaw,
            separated: true,
            onSelect: () => (nativeOpen = true),
          },
        ]
      : []),
    ...(hdrEditing
      ? [
          {
            id: 'display-hdr',
            label: $t('frameleaf_editor_display_hdr'),
            icon: mdiHdr,
            checked: $imageViewingPreference === 'auto',
            separated: true,
            onSelect: () => imageViewingPreference.set('auto'),
          },
          {
            id: 'display-sdr',
            label: $t('frameleaf_editor_display_sdr'),
            icon: mdiHdrOff,
            checked: $imageViewingPreference === 'sdr',
            onSelect: () => imageViewingPreference.set('sdr'),
          },
        ]
      : []),
    // With unsaved edits the person chooses what Studio opens on, since Studio does not show a draft.
    ...(inlineActions ? [] : studioItems.map((item, index) => (index === 0 ? { ...item, separated: true } : item))),
  ];
  const statusLabel = (revision: AssetDevelopRevisionResponseDto) => {
    switch (revision.status) {
      case AssetDevelopRevisionStatus.Rendered: {
        return $t('frameleaf_editor_status_rendered');
      }
      case AssetDevelopRevisionStatus.Rendering: {
        return $t('frameleaf_editor_status_rendering', { values: { progress: revision.progress } });
      }
      case AssetDevelopRevisionStatus.Queued: {
        return $t('frameleaf_editor_status_queued');
      }
      case AssetDevelopRevisionStatus.Failed: {
        return $t('frameleaf_editor_status_failed');
      }
      case AssetDevelopRevisionStatus.Cancelled: {
        return $t('frameleaf_editor_status_cancelled');
      }
      default: {
        return $t('frameleaf_editor_status_saved');
      }
    }
  };
</script>

{#snippet strip()}
  {#if look2}
    <look2.EditorStrip
      {photos}
      current={asset.id}
      bind:picked
      {synced}
      onOpen={openPhoto}
      onSync={isVideo || nativeOpen ? undefined : () => (syncOpen = true)}
    />
  {/if}
{/snippet}

{#snippet presetsPanel()}
  <div class="ed-panel-body">
    <div class="ed-panel-head">
      <h2>{$t('frameleaf_editor_tool_presets')}</h2>
    </div>
    <PresetStrip
      {thumbnailUrl}
      {values}
      preset={recipe.preset}
      onSelect={(preset) =>
        // A photo is offered photo looks only (`presetsFor('photo')`).
        change({
          preset: preset as AssetDevelopPreset,
          presetStrength: recipe.preset === preset ? recipe.presetStrength : 100,
        })}
    />
    <EditorSlider
      id="presetStrength"
      label={$t('frameleaf_editor_preset_strength', { values: { preset: $t(currentPreset.label) } })}
      value={recipe.presetStrength}
      min={0}
      max={100}
      step={1}
      defaultValue={100}
      disabled={recipe.preset === AssetDevelopPreset.Original}
      format={(value) => `${value}%`}
      onChange={(value) => change({ presetStrength: value })}
    />
    <h3>{$t('frameleaf_editor_social_formats')}</h3>
    <div class="ed-row">
      {#each SOCIAL_PRESETS as item (item.id)}
        <button
          type="button"
          class="ed-chip"
          aria-pressed={recipe.aspect === item.aspect}
          onclick={() => chooseAspect(item.aspect)}
        >
          {$t(item.label)}
          <small>{$t(item.note)}</small>
        </button>
      {/each}
    </div>
    <p>{$t('frameleaf_editor_social_help')}</p>
    <UserPresets
      current={currentSettings}
      carried={recipe.opaqueRecipe}
      onApply={(settings, extras) =>
        change({
          ...settings,
          opaqueRecipe: { ...recipe.opaqueRecipe, ...extras } as EditorRecipe['opaqueRecipe'],
        })}
    />
  </div>
{/snippet}

{#snippet versionsPanel()}
  <div class="ed-panel-body">
    <div class="ed-panel-head">
      <h2>{$t('frameleaf_editor_tool_versions')}</h2>
    </div>
    <p>{$t('frameleaf_editor_versions_help')}</p>
    {#if developError}
      <p class="ed-empty">{developError}</p>
    {:else}
      <div class={['ed-version', !develop?.currentRevisionId && 'current']}>
        <strong><Icon icon={mdiImageOutline} size="16" /> {$t('frameleaf_editor_version_original')}</strong>
        {#if !develop?.currentRevisionId}
          <span class="ed-status">{$t('frameleaf_editor_current')}</span>
        {/if}
        <small>{$t('frameleaf_editor_version_original_help')}</small>
        <div class="ed-row">
          <button type="button" class="ed-chip" onclick={() => loadRevision(null)}>
            {$t('frameleaf_editor_load_settings')}
          </button>
          {#if develop?.currentRevisionId}
            <button type="button" class="ed-chip" onclick={() => makeCurrent(null)}>
              <Icon icon={mdiCheck} size="16" />
              {$t('frameleaf_editor_make_current')}
            </button>
          {/if}
        </div>
      </div>
      {#each revisions as revision (revision.id)}
        <div class={['ed-version', revision.isCurrent && 'current']}>
          <strong>
            {developLabel(revision, $t) ??
              $t('frameleaf_editor_version_number', { values: { revision: revision.revision } })}
          </strong>
          <span
            class={[
              'ed-status',
              isRevisionBusy(revision.status) && 'busy',
              revision.status === AssetDevelopRevisionStatus.Failed && 'failed',
            ]}
          >
            {revision.isCurrent ? $t('frameleaf_editor_current') : statusLabel(revision)}
          </span>
          <small>
            {formatDateTime(
              new Date(revision.createdAt),
              {
                year: 'numeric',
                month: 'numeric',
                day: 'numeric',
                hour: 'numeric',
                minute: 'numeric',
                second: 'numeric',
              },
              $locale,
            )}{revision.width && revision.height ? ` · ${revision.width} × ${revision.height}` : ''}
          </small>
          {#if revision.kind === AssetDevelopRevisionKind.External}
            <small>
              {$t('frameleaf_editor_version_external', {
                values: { file: revision.fileName ?? '' },
              })}{revision.software ? ` · ${revision.software}` : ''}
            </small>
          {/if}
          <!-- What made the version and the file fingerprints are for support, not for choosing a version. -->
          {#if revision.rendererVersion || revision.sourceChecksum}
            <details class="ed-version-details">
              <summary>{$t('frameleaf_editor_version_details')}</summary>
              {#if revision.rendererVersion}
                <small>
                  {$t('frameleaf_editor_version_made_with', {
                    values: { version: revision.rendererVersion },
                  })}
                </small>
              {/if}
              {#if revision.sourceChecksum}
                <small>
                  {$t('frameleaf_editor_version_lineage', {
                    values: {
                      original: shortChecksum(revision.sourceChecksum),
                      master: shortChecksum(revision.renditionChecksum),
                    },
                  })}
                </small>
              {/if}
            </details>
          {/if}
          {#if revision.error}
            <small>
              {revision.status === AssetDevelopRevisionStatus.Queued && revision.attempts > 0
                ? $t('frameleaf_editor_version_retrying', { values: { error: revision.error } })
                : revision.error}
            </small>
          {/if}
          <div class="ed-row">
            {#if revision.kind !== AssetDevelopRevisionKind.External}
              <button type="button" class="ed-chip" onclick={() => loadRevision(revision)}>
                {$t('frameleaf_editor_load_settings')}
              </button>
            {/if}
            {#if revision.hasPreview}
              <button
                type="button"
                class="ed-chip"
                aria-pressed={!!versionCompare?.after.includes(revision.id)}
                onclick={() => compareVersion(revision)}
              >
                <Icon icon={mdiCompareHorizontal} size="16" />
                {$t('frameleaf_editor_compare_with_original')}
              </button>
            {/if}
            {#if revision.status === AssetDevelopRevisionStatus.Rendered && !revision.isCurrent}
              <button type="button" class="ed-chip" onclick={() => makeCurrent(revision)}>
                <Icon icon={mdiCheck} size="16" />
                {$t('frameleaf_editor_make_current')}
              </button>
            {/if}
            {#if revision.hasMaster}
              <a
                class="ed-chip"
                href={developFileUrl(
                  asset.id,
                  revision.id,
                  AssetDevelopFileKind.Master,
                  revision.renderedAt,
                  'sdr-jpeg',
                )}
                download
              >
                {$t('frameleaf_editor_export_sdr_jpeg')}
              </a>
              {#if revision.hasHdrMaster}
                <a
                  class="ed-chip"
                  href={developFileUrl(
                    asset.id,
                    revision.id,
                    AssetDevelopFileKind.Master,
                    revision.renderedAt,
                    'hdr-jpeg',
                  )}
                  download
                >
                  {$t('frameleaf_editor_export_hdr_jpeg')}
                </a>
                {#if featureFlagsManager.value.imageCapabilities?.export.includes('hdr-heic')}
                  <a
                    class="ed-chip"
                    href={developFileUrl(
                      asset.id,
                      revision.id,
                      AssetDevelopFileKind.Master,
                      revision.renderedAt,
                      'hdr-heic',
                    )}
                    download
                  >
                    {$t('frameleaf_editor_export_hdr_heic')}
                  </a>
                {/if}
              {/if}
            {/if}
            {#if isRevisionBusy(revision.status)}
              <button type="button" class="ed-chip" onclick={() => cancelRender(revision)}>
                <Icon icon={mdiCloseCircleOutline} size="16" />
                {$t('frameleaf_editor_cancel_render')}
              </button>
            {:else if revision.status !== AssetDevelopRevisionStatus.Rendered}
              <button type="button" class="ed-chip" onclick={() => renderRevision(revision)}>
                <Icon icon={mdiPlay} size="16" />
                {$t('frameleaf_editor_render')}
              </button>
            {/if}
          </div>
        </div>
      {/each}
      {#if revisions.length === 0}
        <p class="ed-empty">{$t('frameleaf_editor_no_versions')}</p>
      {/if}
      <RoundTripPanel {asset} {onImported} />
    {/if}
  </div>
{/snippet}

{#snippet fold(id: 'curve' | 'mixer', label: string, changed: boolean, part: 'curve' | 'hsl', body: Snippet)}
  <section class="ed-group">
    <div class="ed-group-head">
      {#if hdrEditing}
        <span class="ed-group-toggle">{label}</span>
      {:else}
        <button
          type="button"
          class="ed-group-toggle"
          aria-expanded={openColour[id]}
          onclick={() => (openColour[id] = !openColour[id])}
        >
          <Icon icon={mdiChevronRight} size="18" class="ed-chevron" />
          <span>{label}</span>
          {#if changed}
            <i class="ed-dot" aria-hidden="true"></i>
          {/if}
        </button>
      {/if}
      <button
        type="button"
        class="ed-icon"
        aria-label={$t('frameleaf_editor_reset_group', { values: { group: label } })}
        title={$t('frameleaf_editor_reset_group', { values: { group: label } })}
        disabled={!changed}
        onclick={() => change(withColour(recipe.opaqueRecipe, { ...colour, [part]: undefined }))}
      >
        <Icon icon={mdiRestore} size="18" />
      </button>
    </div>
    {#if openColour[id] && !hdrEditing}
      <div class="ed-group-body">{@render body()}</div>
    {/if}
  </section>
{/snippet}

{#snippet curveBody()}
  {#if look2}
    <look2.ToneCurve
      curve={colour.curve}
      onChange={(curve) => change(withColour(recipe.opaqueRecipe, { ...colour, curve }))}
    />
  {/if}
{/snippet}

{#snippet mixerBody()}
  {#if look2}
    <look2.ColorMixer
      hsl={colour.hsl}
      onChange={(hsl) => change(withColour(recipe.opaqueRecipe, { ...colour, hsl }))}
    />
  {/if}
{/snippet}

{#snippet whiteBalance()}
  <div class="ed-row" role="group" aria-label={$t('frameleaf_develop_white_balance')}>
    {#each WHITE_BALANCES as [label, temperature, tint] (label)}
      <button
        type="button"
        class="ed-chip"
        aria-pressed={recipe.temperature === temperature && recipe.tint === tint}
        onclick={() => change({ temperature, tint })}>{$t(label)}</button
      >
    {/each}
  </div>
{/snippet}

{#snippet groups2()}
  {#each DEVELOP_GROUPS as group (group.id)}
    <DevelopGroup
      group={group.id}
      label={$t(group.label)}
      {values}
      bind:open={openGroups[group.id]}
      onChange={(patch) => change(patch)}
      extra={group.id === 'color' ? whiteBalance : undefined}
    />
  {/each}
  <!-- An HDR version is rendered without them, so they are offered only to take one away. -->
  {#if !hdrEditing || colour.curve}
    {@render fold('curve', $t('frameleaf_edit2_tone_curve'), !!colour.curve, 'curve', curveBody)}
  {/if}
  {#if !hdrEditing || colour.hsl}
    {@render fold('mixer', $t('frameleaf_edit2_color_mixer'), !!colour.hsl, 'hsl', mixerBody)}
  {/if}
{/snippet}

<!-- Adjust in Frameleaf 2.0: four sliders and Auto in Everyday, every group with the histogram in Advanced. -->
{#snippet adjust2()}
  <div class="ed-panel-body">
    {#if !everyday}
      <Histogram
        source={afterImage}
        approximation={filterInfo}
        fromServer={settled}
        tick={imageTick}
        hdrMode={hdrEditing}
        rendered={serverPreview?.histogram}
      />
    {/if}
    <div class="ed-row spread fl2-auto">
      <button type="button" class="ed-button" aria-pressed={autoToneApplied(values, auto)} onclick={applyAuto}>
        <Icon icon={mdiAutoFix} size="20" />
        {$t('frameleaf_editor_auto')}
      </button>
      <button
        type="button"
        class="ed-text-button"
        aria-label={$t('frameleaf_editor_reset_adjustments')}
        disabled={allAdjustDefault && !coloured}
        onclick={() => change({ ...developDefaults(), ...withColour(recipe.opaqueRecipe, {}) })}>{$t('reset')}</button
      >
    </div>
    {#if coloured && hdrEditing}
      <p class="ed-note" role="note">{$t('frameleaf_editor_hdr_color_note')}</p>
    {/if}
    {#if everyday}
      <EverydayAdjust
        {values}
        alsoChanged={(colour.curve ? 1 : 0) + (colour.hsl ? 1 : 0) + (recipe.masks.length > 0 ? 1 : 0)}
        onChange={(patch) => change(patch)}
      >
        {@render groups2()}
        <button type="button" class="ed-button ed-open-masks" onclick={() => (tool = 'masks')}>
          <Icon icon={mdiVectorEllipse} size="18" />
          {$t('frameleaf_edit2_one_part')}
          {#if recipe.masks.length > 0}
            <span class="ed-count">{recipe.masks.length}</span>
          {/if}
        </button>
      </EverydayAdjust>
    {:else}
      {@render groups2()}
    {/if}
  </div>
{/snippet}

<div
  class="frameleaf fl-editor"
  data-theme={appTheme}
  role="dialog"
  tabindex="-1"
  aria-modal="true"
  aria-label={$t('frameleaf_editor_dialog_label', { values: { name: asset.originalFileName } })}
  bind:this={shell}
  use:focusTrap
  onkeydown={onKeyDown}
  onkeyup={onKeyUp}
>
  {#if isVideo}
    <!-- Editor.jsx is one editor for photos and clips; the clip half lives in VideoQuickEditor (VE-1 … VE-12). -->
    <VideoQuickEditor
      bind:this={videoQuickEditor}
      {asset}
      {onClose}
      {onReopen}
      strip={stripShown ? strip : undefined}
    />
  {:else if nativeOpen}
    {#snippet raw()}
      <NativeRawEditor
        bind:this={rawEditor}
        {asset}
        onClose={(refresh) => {
          keepFollowing();
          onClose(refresh || saveChangedCurrent);
        }}
        {onRendered}
        onLegacy={() => (nativeOpen = false)}
      />
    {/snippet}
    {#if stripShown}
      <div class="fl2-raw">
        <div>{@render raw()}</div>
        {@render strip()}
      </div>
    {:else}
      {@render raw()}
    {/if}
  {:else}
    <div class={['ed-shell', everyday && 'is-everyday', leftColumn && 'has-left']}>
      <!--
        The top bar, grouped by intent: leaving and what is open on the left, history and compare in
        the middle, versions, More and Save on the right. A phone keeps one row: Cancel, Undo, Redo,
        Compare, More, Save.
      -->
      <header class="ed-top grouped" class:inline-actions={inlineActions}>
        <div class="ed-top-start">
          <button
            type="button"
            class="ed-tool labelled compact"
            onclick={cancel}
            title={$t('frameleaf_editor_cancel_title')}
          >
            <Icon icon={mdiClose} size={ICON_SIZE.xl} />
            <span>{$t(look.isV2 && !dirty ? 'done' : 'cancel')}</span>
          </button>
          <div class="ed-title">
            <strong>
              <span class="ed-name">{asset.originalFileName}</span>
              {#if dirty}
                <span class="ed-edited">{$t('frameleaf_editor_edited')}</span>
              {/if}
            </strong>
            <span>
              {$t('frameleaf_editor_kind_photo')}{dimensions ? ` · ${dimensions}` : ''}{currentRevision
                ? ` · ${$t('frameleaf_editor_showing_version', { values: { revision: currentRevision.revision } })}`
                : ''}
              {#if peopleNames.length > 0}
                <span class="people">
                  · {$t('frameleaf_editor_with_people', { values: { names: peopleNames.join(', ') } })}
                </span>
              {/if}
            </span>
          </div>
        </div>
        <div class="ed-top-center">
          <div class="ed-cluster" role="group" aria-label={$t('frameleaf_editor_group_history')}>
            <button
              type="button"
              class="ed-tool"
              aria-label={$t('undo')}
              title={$t('undo')}
              disabled={draft.undo.length === 0}
              onclick={() => step(undoDraft)}
            >
              <Icon icon={mdiUndo} size={ICON_SIZE.xl} />
            </button>
            <button
              type="button"
              class="ed-tool"
              aria-label={$t('frameleaf_editor_redo')}
              title={$t('frameleaf_editor_redo')}
              disabled={draft.redo.length === 0}
              onclick={() => step(redoDraft)}
            >
              <Icon icon={mdiRedo} size={ICON_SIZE.xl} />
            </button>
          </div>
          <div class="ed-cluster" role="group" aria-label={$t('frameleaf_editor_group_compare')}>
            <button
              type="button"
              class="ed-tool"
              aria-label={$t('frameleaf_editor_hold_before')}
              title={$t('frameleaf_editor_hold_before')}
              aria-pressed={before}
              onpointerdown={(event) => {
                if (event.pointerType !== 'mouse' || event.button === 0) {
                  before = true;
                }
              }}
              onpointerup={() => (before = false)}
              onpointerleave={() => (before = false)}
              onpointercancel={() => (before = false)}
              onkeydown={(event) => {
                if (!(event.key === ' ' || event.key === 'Enter')) {
                  return;
                }

                event.preventDefault();
                event.stopPropagation();
                before = true;
              }}
              onkeyup={(event) => {
                if (event.key === ' ' || event.key === 'Enter') {
                  before = false;
                }
              }}
              onclick={(event) => event.preventDefault()}
            >
              <Icon icon={mdiCompare} size={ICON_SIZE.xl} />
            </button>
            {#if !everyday || split}
              <button
                type="button"
                class="ed-tool ed-desk"
                aria-label={$t('frameleaf_editor_split_view')}
                title={$t('frameleaf_editor_split_view')}
                aria-pressed={split}
                onclick={() => (split = !split)}
              >
                <Icon icon={mdiCompareHorizontal} size={ICON_SIZE.xl} />
              </button>
            {/if}
          </div>
          {#if look.isAdvanced}
            <select
              class="fl2-zoom ed-desk"
              aria-label={$t('frameleaf_raw_zoom')}
              disabled={!zoomable}
              value={near}
              onchange={(event) => (zoom = Number(event.currentTarget.value))}
            >
              {#each ZOOMS as value (value)}
                <option {value}>
                  {value === 1 ? $t('frameleaf_raw_zoom_fit') : formatCount(value, $locale, { style: 'percent' })}
                </option>
              {/each}
            </select>
          {/if}
        </div>
        <div class="ed-top-end">
          {#if busyRevision}
            <span class="ed-progress" role="status">
              <progress max="100" value={busyRevision.progress}></progress>
              <span class="ed-desk">{statusLabel(busyRevision)}</span>
              <button
                type="button"
                class="ed-icon"
                aria-label={$t('frameleaf_editor_cancel_render')}
                title={$t('frameleaf_editor_cancel_render')}
                onclick={() => cancelRender(busyRevision)}
              >
                <Icon icon={mdiCloseCircleOutline} size={ICON_SIZE.lg} />
              </button>
            </span>
          {/if}
          {#if inlineActions}
            <!-- VIEWER-P5 (Editor.jsx:2112-2127): the settings clipboard and Revert, labelled, on a wide window. -->
            <button
              type="button"
              class="ed-tool labelled"
              aria-label={$t('frameleaf_editor_copy_settings')}
              title={$t('frameleaf_editor_copy_settings')}
              onclick={copySettings}
            >
              <Icon icon={mdiContentCopy} size={ICON_SIZE.xl} />
              <span>{$t('frameleaf_editor_copy')}</span>
            </button>
            <button
              type="button"
              class="ed-tool labelled"
              aria-label={$t('frameleaf_editor_paste_settings')}
              title={$t('frameleaf_editor_paste_settings')}
              disabled={!settingsClipboard}
              onclick={pasteSettings}
            >
              <Icon icon={mdiContentDuplicate} size={ICON_SIZE.xl} />
              <span>{$t('frameleaf_editor_paste')}</span>
            </button>
            <button
              type="button"
              class="ed-tool labelled"
              aria-label={$t('frameleaf_editor_reset_all')}
              title={$t('frameleaf_editor_reset_all')}
              disabled={isOriginal}
              onclick={revertDraft}
            >
              <Icon icon={mdiRestore} size={ICON_SIZE.xl} />
              <span>{$t('frameleaf_editor_revert')}</span>
            </button>
          {/if}
          {#if !look.isV2}
            <span class="ed-desk ed-contents">
              <EditorMenu
                label={$t('frameleaf_editor_tool_versions')}
                text={$t('frameleaf_editor_tool_versions')}
                heading={$t('frameleaf_editor_tool_versions')}
                icon={mdiHistory}
                items={versionItems}
              >
                {#if developError}
                  <p role="alert">{developError}</p>
                {:else if develop && revisions.length === 0}
                  <p>{$t('frameleaf_editor_no_versions')}</p>
                {/if}
              </EditorMenu>
            </span>
          {/if}
          {#if moreItems.length > 0}
            <EditorMenu
              bind:this={moreMenu}
              label={$t('frameleaf_editor_more_actions')}
              icon={mdiDotsVertical}
              items={moreItems}
            />
          {/if}
          {#if inlineActions}
            <!-- Editor.jsx:2147-2149: Open in Studio; with unsaved edits it asks what Studio opens on. -->
            {#if dirty}
              <EditorMenu
                label={$t('frameleaf_editor_open_in_studio')}
                text={$t('frameleaf_editor_open_in_studio')}
                icon={mdiOpenInApp}
                items={studioItems}
              />
            {:else}
              <button type="button" class="ed-tool labelled" disabled={!!studioAfter} onclick={openStudio}>
                <Icon icon={mdiOpenInApp} size={ICON_SIZE.xl} />
                <span>{$t('frameleaf_editor_open_in_studio')}</span>
              </button>
            {/if}
          {/if}
          <button
            type="button"
            class="ed-tool primary labelled"
            disabled={saving ||
              !!developError ||
              !!studioAfter ||
              generate.phase === 'working' ||
              (!canSave && !generateResult)}
            onclick={() => (generateResult ? saveGenerated() : saveVersion())}
            title={$t('frameleaf_editor_save_version_title')}
          >
            <span>
              {#if saving}
                {$t('frameleaf_editor_saving')}
              {:else if everyday || (look.isV2 && mediaQueryManager.maxMd)}
                {$t('save')}
              {:else}
                {$t('frameleaf_editor_save_version')}
              {/if}
            </span>
          </button>
        </div>
      </header>

      {#if leftColumn}
        <aside class="ed-left" aria-label={$t('frameleaf_edit2_left')}>
          {@render presetsPanel()}
          {@render versionsPanel()}
        </aside>
      {/if}

      <div class="ed-stage-wrap">
        <!-- The drag moves a zoomed photo, and the right-click opens More, which has its own button. -->
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div
          class={[
            'ed-stage',
            cropping && 'cropping',
            dragging && 'dragging',
            showingOriginal && 'comparing',
            near > 1 && 'near',
          ]}
          aria-label={$t('frameleaf_editor_preview')}
          onpointerdown={beginPan}
          oncontextmenu={(event) => {
            if (look.isV2) {
              event.preventDefault();
              void moreMenu?.openAt(event.clientX, event.clientY);
            }
          }}
        >
          <div class="ed-canvas" bind:this={canvasEl}>
            {#if restoring && restorationCompare}
              <div class="ed-restore-stage">
                <RestorationCompare {...restorationCompare} alt={asset.originalFileName} loupe={restorationLoupe} />
              </div>
            {:else if (tool === 'versions' || leftColumn) && versionCompare}
              <div class="ed-restore-stage" aria-label={$t('frameleaf_editor_version_compare_stage')}>
                <RestorationCompare {...versionCompare} alt={asset.originalFileName} />
              </div>
            {:else if generateResult}
              {@const after = developFileUrl(
                asset.id,
                generateResult.id,
                AssetDevelopFileKind.Preview,
                generateResult.renderedAt,
              )}
              <div class="ed-restore-stage" aria-label={$t('frameleaf_generate_result_stage')}>
                <!-- the top bar's Compare, held, shows the original in either view; the view comes back on release -->
                {#if generate.compare && !before}
                  <RestorationCompare
                    before={originalPreviewUrl}
                    {after}
                    isVideo={false}
                    beforeLabel={$t('frameleaf_editor_version_original')}
                    afterLabel={generateResult.label ?? $t('frameleaf_generate_result')}
                    alt={asset.originalFileName}
                  />
                {:else}
                  <img
                    class="ed-generate-result"
                    src={before ? originalPreviewUrl : after}
                    alt={before ? asset.originalFileName : (generateResult.label ?? asset.originalFileName)}
                  />
                {/if}
              </div>
            {:else if tool === 'generate' && generate.mode === 'extend' && generate.box && generate.box.grows !== 'none' && generate.target && !before}
              <GenerateExtendStage
                src={afterSrc}
                alt={asset.originalFileName}
                box={generate.box}
                aspect={generate.target}
                bind:offset={generate.offset}
              />
            {:else if frame}
              {#if split}
                <div class="ed-frame before" style={frameStyle('before')} aria-hidden="true">
                  <div class="ed-media" style={straightenStyle}>
                    <img src={originalPreviewUrl} alt="" draggable="false" style={mediaStyle(true)} />
                  </div>
                </div>
              {/if}
              <div class="ed-frame after" style={frameStyle('after')}>
                <div class="ed-media" style={straightenStyle}>
                  <img
                    bind:this={afterImage}
                    src={before ? originalPreviewUrl : afterSrc}
                    alt={asset.originalFileName}
                    draggable="false"
                    style={mediaStyle(before)}
                    onload={() => (imageTick += 1)}
                  />
                  {#if tool === 'generate' && generate.mode === 'move' && generate.subject && generate.phase !== 'result' && !before && !split}
                    <GeneratePlaceOverlay bind:place={generate.place} style={mediaStyle(true)} />
                  {/if}
                  {#if tool === 'generate' && generate.mode === 'redact' && recipe.version === RECIPE_VERSION && !before && !split}
                    <RedactOverlay
                      redactions={recipe.redactions}
                      radius={redactRadius}
                      width={source.w}
                      height={source.h}
                      style={mediaStyle(true)}
                      settled={previewMatches && !previewPending}
                      onStroke={redactStroke}
                    />
                  {/if}
                  {#if tool === 'masks' && selectedMask && !before && !split}
                    <MaskOverlay mask={selectedMask} onPreview={(next) => (dragMask = next)} onCommit={commitMask} />
                  {/if}
                </div>
                {#if !before && !settled}
                  <div class="ed-window" style={windowStyle}>
                    {#each filterInfo.layers as layer (layer.id)}
                      <div class="ed-layer" style={layer.style}></div>
                    {/each}
                  </div>
                {/if}
              </div>
              {#if cropping && cropFrame && !showingOriginal}
                <CropOverlay
                  {rect}
                  frame={cropFrame}
                  ratio={aspectRatio}
                  sourceWidth={orientedSource.w}
                  sourceHeight={orientedSource.h}
                  aspectLabel={recipe.aspect === 'Free' ? undefined : recipe.aspect}
                  onPreview={(next) => (dragRect = next)}
                  onCommit={(next) => change({ crop: next })}
                  onDragging={(value) => (dragging = value)}
                />
              {/if}
              {#if split}
                <button
                  type="button"
                  class="ed-divider"
                  role="slider"
                  aria-label={$t('frameleaf_editor_split_divider')}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(splitAt * 100)}
                  style="left:{splitAt * 100}%"
                  onpointerdown={beginSplit}
                  onkeydown={(event) => {
                    if (event.key === 'ArrowLeft') {
                      splitAt = Math.max(0.04, splitAt - 0.02);
                    } else if (event.key === 'ArrowRight') {
                      splitAt = Math.min(0.96, splitAt + 0.02);
                    }
                  }}
                ></button>
              {/if}
            {:else}
              <div class="ed-unavailable"><strong>{$t('frameleaf_editor_preparing_preview')}</strong></div>
            {/if}
          </div>
          {#if split}
            <span class="ed-badge">{$t('frameleaf_editor_before')}</span>
            <span class="ed-badge right">{$t('frameleaf_editor_after')}</span>
          {:else if before}
            <span class="ed-badge ed-original">{$t('frameleaf_editor_version_original')}</span>
          {/if}
          {#if !before && (!identityTone || hdrEditing) && previewPending}
            <span class="ed-badge centre busy" role="status">{$t('frameleaf_editor_preview_rendering')}</span>
          {:else if !before && (!identityTone || hdrEditing) && previewFailed}
            <span class="ed-badge centre" role="status"
              >{$t(settled ? 'frameleaf_editor_preview_error' : 'frameleaf_editor_preview_approximate')}</span
            >
          {/if}
        </div>
        {#if stripShown}
          {@render strip()}
        {/if}
      </div>

      <div class="ed-side">
        <div
          class="ed-rail"
          role="tablist"
          tabindex="-1"
          aria-label={$t('frameleaf_editor_tools_label')}
          aria-orientation={look.isV2 ? 'horizontal' : 'vertical'}
          onkeydown={railKey}
        >
          {#each railTools as item (item.id)}
            <button
              type="button"
              role="tab"
              data-tool={item.id}
              class="ed-rail-tool"
              aria-selected={railTool(tool) === item.id}
              aria-controls="fl-editor-panel"
              tabindex={railTool(tool) === item.id ? 0 : -1}
              title={$t(item.label)}
              onclick={() => (tool = item.id)}
            >
              <Icon icon={item.icon} size="22" />
              <span>{$t(item.label)}</span>
            </button>
          {/each}
        </div>

        <div class="ed-panel" id="fl-editor-panel" role="tabpanel" aria-label={$t(panelLabel(tool))}>
          {#if rotationSuggestion && recipe.rotation === 0}
            <div class="ed-rotation-suggestion" role="region" aria-label={$t('frameleaf_rotation_title')}>
              <span class="ed-rotation-sparkle" aria-hidden="true">
                <Icon icon={mdiAutoFix} size="14" />
              </span>
              <p class="ed-rotation-text">
                {$t('frameleaf_rotation_editor_banner', { values: { direction: rotationSuggestionDirection } })}
              </p>
              <div class="ed-rotation-actions">
                <button
                  type="button"
                  class="ed-rotation-apply"
                  disabled={rotationSuggestionBusy}
                  onclick={applySuggestedRotation}
                >
                  {$t('frameleaf_rotation_editor_apply')}
                </button>
                <button
                  type="button"
                  class="ed-rotation-dismiss"
                  disabled={rotationSuggestionBusy}
                  onclick={dismissSuggestedRotation}
                >
                  {$t('frameleaf_rotation_editor_dismiss')}
                </button>
              </div>
            </div>
          {/if}
          {#if tool === 'adjust' && look.isV2}
            {@render adjust2()}
          {:else if tool === 'adjust'}
            <div class="ed-panel-body">
              <div class="ed-panel-head">
                <h2>{$t('frameleaf_editor_tool_adjust')}</h2>
                <button
                  type="button"
                  class="ed-icon"
                  aria-label={$t('frameleaf_editor_reset_adjustments')}
                  title={$t('frameleaf_editor_reset_adjustments')}
                  disabled={allAdjustDefault}
                  onclick={() => change(developDefaults())}
                >
                  <Icon icon={mdiRestore} size="18" />
                </button>
              </div>
              <Histogram
                source={afterImage}
                approximation={filterInfo}
                fromServer={settled}
                tick={imageTick}
                hdrMode={hdrEditing}
                rendered={serverPreview?.histogram}
              />
              <div class="ed-row spread">
                <button
                  type="button"
                  class="ed-button"
                  aria-pressed={autoToneApplied(values, auto)}
                  onclick={applyAuto}
                >
                  <Icon icon={mdiAutoFix} size="18" />
                  {$t('frameleaf_editor_auto')}
                </button>
                <span class="muted" style="font-size: 11px">{$t('frameleaf_editor_double_click_reset')}</span>
              </div>
              {#if coloured && hdrEditing}
                <p class="ed-note" role="note">{$t('frameleaf_editor_hdr_color_note')}</p>
              {/if}
              {#each DEVELOP_GROUPS as group (group.id)}
                <DevelopGroup
                  group={group.id}
                  label={$t(group.label)}
                  {values}
                  bind:open={openGroups[group.id]}
                  onChange={(patch) => change(patch)}
                />
              {/each}
              <button type="button" class="ed-button ed-open-masks" onclick={() => (tool = 'masks')}>
                <Icon icon={mdiVectorEllipse} size="18" />
                {$t('frameleaf_editor_tool_masks')}
                {#if recipe.masks.length > 0}
                  <span class="ed-count">{recipe.masks.length}</span>
                {/if}
                <Icon icon={mdiChevronRight} size="18" />
              </button>
              <p class="ed-note">{$t('frameleaf_editor_masks_help')}</p>
            </div>
          {:else if tool === 'crop'}
            <div class="ed-panel-body">
              <div class="ed-panel-head">
                <h2>{$t('frameleaf_editor_crop_heading')}</h2>
                <button
                  type="button"
                  class="ed-icon"
                  aria-label={$t('frameleaf_editor_reset_crop')}
                  title={$t('frameleaf_editor_reset_crop')}
                  disabled={geometryIsDefault(recipe)}
                  onclick={() => change(resetGeometry())}
                >
                  <Icon icon={mdiRestore} size="18" />
                </button>
              </div>
              <h3>{$t('frameleaf_editor_aspect')}</h3>
              <div class="ed-row" role="radiogroup" aria-label={$t('frameleaf_editor_aspect')}>
                {#each ASPECTS as aspect (aspect.id)}
                  <button
                    type="button"
                    role="radio"
                    class="ed-chip"
                    aria-checked={recipe.aspect === aspect.id}
                    onclick={() => chooseAspect(aspect.id)}
                  >
                    {aspect.label.startsWith('frameleaf_') ? $t(aspect.label as Translations) : aspect.label}
                  </button>
                {/each}
              </div>
              <h3>{$t('frameleaf_editor_straighten')}</h3>
              <div class="ed-dial" style="--dial-x: {recipe.straighten * 8}px">
                <output aria-hidden="true">{recipe.straighten > 0 ? '+' : ''}{recipe.straighten.toFixed(1)}°</output>
                <input
                  type="range"
                  aria-label={$t('frameleaf_editor_straighten')}
                  title={$t('frameleaf_editor_double_click_reset')}
                  min="-45"
                  max="45"
                  step="0.5"
                  value={recipe.straighten}
                  aria-valuetext={$t('frameleaf_editor_degrees', { values: { degrees: recipe.straighten.toFixed(1) } })}
                  oninput={(event) => change({ straighten: Number(event.currentTarget.value) })}
                  ondblclick={() => change({ straighten: 0 })}
                />
              </div>
              <h3>{$t('frameleaf_editor_perspective')}</h3>
              {#each [{ axis: 'vertical', label: $t('frameleaf_editor_perspective_vertical') }, { axis: 'horizontal', label: $t('frameleaf_editor_perspective_horizontal') }] as const as item (item.axis)}
                <div class="ed-dial" style="--dial-x: {recipe.perspective[item.axis] * 3}px">
                  <output aria-hidden="true"
                    >{item.label}
                    {recipe.perspective[item.axis] > 0 ? '+' : ''}{recipe.perspective[item.axis]}</output
                  >
                  <input
                    type="range"
                    aria-label={item.label}
                    title={$t('frameleaf_editor_double_click_reset')}
                    min="-100"
                    max="100"
                    step="1"
                    value={recipe.perspective[item.axis]}
                    oninput={(event) =>
                      change({
                        perspective: { ...recipe.perspective, [item.axis]: Number(event.currentTarget.value) },
                      })}
                    ondblclick={() => change({ perspective: { ...recipe.perspective, [item.axis]: 0 } })}
                  />
                </div>
              {/each}
              <h3>{$t('editor_orientation')}</h3>
              <div class="ed-grid-2">
                <button type="button" class="ed-button" onclick={() => rotate(false)}>
                  <Icon icon={mdiRotateLeft} size="18" />
                  {$t('frameleaf_editor_rotate_left')}
                </button>
                <button type="button" class="ed-button" onclick={() => rotate(true)}>
                  <Icon icon={mdiRotateRight} size="18" />
                  {$t('frameleaf_editor_rotate_right')}
                </button>
                <button type="button" class="ed-button" aria-pressed={recipe.flipHorizontal} onclick={() => flip('h')}>
                  <Icon icon={mdiFlipHorizontal} size="18" />
                  {$t('editor_flip_horizontal')}
                </button>
                <button type="button" class="ed-button" aria-pressed={recipe.flipVertical} onclick={() => flip('v')}>
                  <Icon icon={mdiFlipVertical} size="18" />
                  {$t('editor_flip_vertical')}
                </button>
              </div>
              <p class="ed-note">{$t('frameleaf_editor_crop_help')}</p>
            </div>
          {:else if tool === 'masks'}
            {#if !look.isAdvanced}
              <button type="button" class="ed-back" onclick={() => (tool = 'adjust')}>
                <Icon icon={mdiChevronLeft} size="18" />
                {$t('frameleaf_editor_masks_back')}
              </button>
            {/if}
            <MaskPanel
              masks={recipe.masks}
              carried={carriedMaskCount(recipe.opaqueRecipe)}
              bind:selectedId={selectedMaskId}
              onChange={(masks) => change({ masks })}
            />
          {:else if tool === 'generate' && recipe.version === RECIPE_VERSION}
            <GeneratePanel session={generate} fileName={asset.originalFileName} onSaved={generatedSaved}>
              {#snippet redact()}
                <RedactPanel
                  embedded
                  redactions={recipe.redactions}
                  bind:style={redactStyle}
                  bind:strength={redactStrength}
                  bind:radius={redactRadius}
                  full={redactFull}
                  onUndo={() => {
                    redactFull = false;
                    change({ redactions: undoRedactStroke(recipe.redactions) });
                  }}
                  onClear={() => {
                    redactFull = false;
                    // an area drawn as a region in another app has no strokes here, so it stays
                    change({ redactions: recipe.redactions.filter((item) => item.strokes.length === 0) });
                  }}
                />
              {/snippet}
            </GeneratePanel>
          {:else if tool === 'enhance'}
            <RestorationPanel
              title={$t('frameleaf_editor_tool_enhance')}
              enhance
              folded={everyday}
              {asset}
              crop={recipe.crop}
              onCompare={(compare) => (restorationCompare = compare)}
              onCurrentChanged={() => (saveChangedCurrent = true)}
              loupe={restorationLoupe}
              onLoupeChange={(value) => (restorationLoupe = value)}
            />
          {:else if tool === 'presets'}
            {@render presetsPanel()}
          {:else}
            {@render versionsPanel()}
          {/if}
        </div>
      </div>
    </div>
  {/if}
  <!--
    One live region per editor, as in Editor.jsx: a clip announces through VideoQuickEditor's own
    region (its in and out points, for one), so a second, always empty one is not rendered for it.
  -->
  {#if !isVideo}
    <div class="ed-live" role="status" aria-live="polite">{announce}</div>
  {/if}
  {#if syncOpen && look2}
    <look2.SyncEditsDialog
      name={asset.originalFileName}
      count={picked.length}
      onSync={(groups) => void sync(groups)}
      onClosed={() => (syncOpen = false)}
    />
  {/if}
</div>
