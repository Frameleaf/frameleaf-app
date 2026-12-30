<script lang="ts">
  import {
    AssetTypeEnum,
    AssetVisibility,
    type AlbumResponseDto,
    type AssetResponseDto,
    type StackResponseDto,
  } from '@frameleaf/sdk';
  import {
    ActionButton,
    CommandPaletteDefaultProvider,
    Icon,
    IconButton,
    Tooltip,
    type ActionItem,
  } from '@frameleaf/ui';
  import {
    mdiAccountMultipleOutline,
    mdiArrowLeft,
    mdiChevronRight,
    mdiDotsHorizontal,
    mdiEyeOffOutline,
    mdiEyeOutline,
    mdiFileAlertOutline,
    mdiFilmstrip,
    mdiFullscreen,
    mdiFullscreenExit,
    mdiHeart,
    mdiImageOffOutline,
    mdiInformationOutline,
    mdiPause,
    mdiPencilOutline,
    mdiPlayCircleOutline,
    mdiVideoOutline,
  } from '@mdi/js';
  import { t, type Translations } from 'svelte-i18n';
  import type { OnAction, PreAction } from '$lib/components/asset-viewer/actions/action';
  import DeleteAction from '$lib/components/asset-viewer/actions/DeleteAction.svelte';
  import RatingAction from '$lib/components/asset-viewer/actions/RatingAction.svelte';
  import AiContentBadge from '$lib/components/frameleaf/AiContentBadge.svelte';
  import CreateViewerMenu from '$lib/components/frameleaf/create/CreateViewerMenu.svelte';
  import ViewerMoreMenu from '$lib/components/frameleaf/ViewerMoreMenu.svelte';
  import ViewerTitle from '$lib/components/frameleaf/ViewerTitle.svelte';
  import LoadingDots from '$lib/components/LoadingDots.svelte';
  import ButtonContextMenu from '$lib/components/shared-components/context-menu/ButtonContextMenu.svelte';
  import { mayLeave } from '$lib/frameleaf/may-leave';
  import { filmstrip } from '$lib/frameleaf/look2-filmstrip.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { sendCopyPermitted } from '$lib/frameleaf/send-copy';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import type { ViewerPosition } from '$lib/frameleaf/viewer-position';
  import type { FullscreenControl } from '$lib/frameleaf/viewer/viewer-session.svelte';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { getGlobalActions } from '$lib/services/app.service';
  import { canPlaySlideshow, getAssetActions } from '$lib/services/asset.service';
  import { SlideshowState, slideshowStore } from '$lib/stores/slideshow.store';
  import { getSharedLink, isEnabled, withoutIcons } from '$lib/utils';
  import type { OnUndoDelete } from '$lib/utils/actions';

  interface NavBarProps {
    asset: AssetResponseDto;
    album?: AlbumResponseDto;
    stack?: StackResponseDto | null;
    preAction: PreAction;
    onAction: OnAction;
    onUndoDelete?: OnUndoDelete;
    onClose?: () => void;
    isPlayingOriginalVideo: boolean;
    setPlayOriginalVideo: (playOriginal: boolean) => void;
    /** Viewer has adjacent items, enabling slideshow and filmstrip controls. */
    canNavigateCollection?: boolean;
    /** Caller supplied neighbours for the filmstrip strip. */
    canShowFilmstrip?: boolean;
    /** Current position within the collection ("3 of 19"). */
    position?: ViewerPosition | null;
    /** Full screen, or Hide controls where the page cannot go full screen (top bar; More on phones). */
    onToggleFullscreen?: () => void;
    fullscreen?: boolean;
    fullscreenControl?: FullscreenControl;
    /** The Sharing icon: shown to a signed-in person, never to a public-link visitor. */
    sharing?: { open: boolean; count: number; isNew: boolean; onToggle: () => void } | null;
  }

  const {
    asset,
    album,
    stack = null,
    preAction,
    onAction,
    onUndoDelete,
    onClose,
    isPlayingOriginalVideo = false,
    setPlayOriginalVideo,
    canNavigateCollection = false,
    canShowFilmstrip = false,
    position = null,
    onToggleFullscreen,
    fullscreen = false,
    fullscreenControl,
    sharing = null,
  }: NavBarProps = $props();

  const control = $derived<FullscreenControl>(fullscreenControl ?? (fullscreen ? 'exit' : 'enter'));

  /** 2.0 Everyday keeps the bar short: Slideshow, Cast, Copy and Full screen are in More. A public link has no More. */
  const compact = $derived(look.isV2 && !look.isAdvanced && !getSharedLink());

  let moreMenu = $state<ButtonContextMenu>();
  /** Opens the More menu where the photo was right-clicked; false when this viewer has no More menu. */
  export const openMoreAt = (x: number, y: number) => {
    moreMenu?.openAt(x, y);
    return !!moreMenu;
  };

  const { slideshowState } = slideshowStore;
  const slideshowPlaying = $derived($slideshowState === SlideshowState.PlaySlideshow);
  // The footer's Play had these gates: never Locked, and a collection to move through.
  const canPlay = $derived(canNavigateCollection && canPlaySlideshow(asset));
  const toggleSlideshow = () => {
    assetViewerManager.animatedZoom(1);
    slideshowState.set(slideshowPlaying ? SlideshowState.PauseSlideshow : SlideshowState.PlaySlideshow);
  };

  const FULLSCREEN_LABEL: Record<FullscreenControl, Translations> = {
    enter: 'frameleaf_viewer_enter_fullscreen',
    exit: 'frameleaf_viewer_exit_fullscreen',
    hide: 'frameleaf_viewer_hide_controls',
    show: 'frameleaf_viewer_show_controls',
  };
  const FULLSCREEN_ICON: Record<FullscreenControl, string> = {
    enter: mdiFullscreen,
    exit: mdiFullscreenExit,
    hide: mdiEyeOffOutline,
    show: mdiEyeOutline,
  };

  const activeSharedLink = getSharedLink();
  const ownsAsset = $derived(authManager.authenticated && asset.ownerId === authManager.user.id);
  const canCreateDerivative = $derived(
    ownsAsset &&
      !asset.isTrashed &&
      !activeSharedLink &&
      asset.type === AssetTypeEnum.Image &&
      asset.visibility !== AssetVisibility.Locked,
  );

  const globalActions = $derived(getGlobalActions($t));
  const assetActions = $derived(getAssetActions($t, { ...asset, stackPrimaryAssetId: stack?.primaryAssetId }, album));

  const closeAction: ActionItem = $derived({
    title: $t('frameleaf_viewer_close'),
    icon: mdiArrowLeft,
    $if: () => Boolean(onClose) && !assetViewerManager.isFaceEditMode,
    onAction: () => {
      onClose?.();
    },
    shortcuts: [{ key: 'Escape' }],
  });

  const toggleOriginalVideoAction: ActionItem = $derived({
    title: $t(isPlayingOriginalVideo ? 'play_transcoded_video' : 'play_original_video'),
    icon: mdiVideoOutline,
    $if: () => asset.type === AssetTypeEnum.Video && (!activeSharedLink || sendCopyPermitted(activeSharedLink)),
    onAction: () => {
      setPlayOriginalVideo(!isPlayingOriginalVideo);
    },
  });

  const favoriteAction: ActionItem = $derived({
    ...assetActions.Favorite,
    title: $t('frameleaf_viewer_add_to_favorites'),
  });
  const unfavoriteAction: ActionItem = $derived({
    ...assetActions.Unfavorite,
    title: $t('frameleaf_viewer_remove_from_favorites'),
  });
  const editAction: ActionItem = $derived({
    ...assetActions.Edit,
    title: $t('frameleaf_viewer_edit'),
    icon: mdiPencilOutline,
  });
  const copyImageAction: ActionItem = $derived({
    ...assetActions.Copy,
    title: $t('frameleaf_viewer_menu_copy_image'),
  });

  /** Never a Locked photo, nor one a Locked rule hides: not from the bar, nor from the command palette. */
  const mayCast = $derived(!asset.isTrashed && mayLeave(asset));
  const paletteActions = $derived(
    withoutIcons([
      closeAction,
      ...(mayCast ? [globalActions.Cast] : []),
      toggleOriginalVideoAction,
      ...Object.values(assetActions),
    ]),
  );

  /** The More menu keeps clear of the phone's bottom toolbar (the top bar's actions, moved down). */
  const MIN_MENU_INSET_PX = 60;
  let toolbarProbeEl = $state<HTMLElement>();
  let menuInset = $state(MIN_MENU_INSET_PX);

  const syncMenuInset = () => {
    menuInset = Math.max(MIN_MENU_INSET_PX, toolbarProbeEl?.offsetHeight ?? 0);
  };

  $effect(() => {
    if (toolbarProbeEl) {
      syncMenuInset();
    }
  });
</script>

<svelte:window onresize={syncMenuInset} />

<CommandPaletteDefaultProvider name={$t('assets')} actions={paletteActions} />

<!-- The tools, each once; the two looks put them in a different order. -->
{#snippet shareTool()}
  {#if !sharing}
    <ActionButton action={assetActions.Share} />
  {/if}
{/snippet}

{#snippet castTool()}
  {#if mayCast}
    <ActionButton action={globalActions.Cast} />
  {/if}
{/snippet}

{#snippet copyTool()}
  <span class="fl-wide-only">
    <ActionButton action={copyImageAction} />
  </span>
{/snippet}

{#snippet sharedLinkTools()}
  {#if activeSharedLink}
    <ActionButton action={assetActions.SharedLinkDownload} />
    <ActionButton action={assetActions.SendCopy} />
  {/if}
{/snippet}

{#snippet favoriteTool()}
  {#if !asset.isTrashed}
    <ActionButton action={favoriteAction} />
    {#if isEnabled(unfavoriteAction)}
      <IconButton
        color="secondary"
        shape="round"
        variant="ghost"
        icon={unfavoriteAction.icon ?? mdiHeart}
        aria-label={unfavoriteAction.title}
        aria-pressed="true"
        onclick={() => unfavoriteAction.onAction(unfavoriteAction)}
      />
    {/if}
  {/if}
{/snippet}

{#snippet slideshowTool()}
  {#if !asset.isTrashed}
    <!-- Viewer rewrite: Slideshow beside Favourite; on a phone it stays in More (a public link has no More). -->
    <span class:fl-roomy-only={!activeSharedLink} data-viewer-slideshow-tool>
      <IconButton
        color="secondary"
        shape="round"
        variant="ghost"
        icon={slideshowPlaying ? mdiPause : mdiPlayCircleOutline}
        aria-label={slideshowPlaying ? $t('frameleaf_viewer_pause_slideshow') : $t('frameleaf_viewer_play_slideshow')}
        title={slideshowPlaying
          ? $t('frameleaf_viewer_pause_slideshow_title')
          : $t('frameleaf_viewer_play_slideshow_title')}
        aria-pressed={slideshowPlaying}
        disabled={!canPlay && !slideshowPlaying}
        onclick={toggleSlideshow}
      />
    </span>
  {/if}
{/snippet}

{#snippet sharingTool()}
  {#if sharing}
    <span class="fl-sharing-tool" class:has-new={sharing.isNew} data-has-new={sharing.isNew || undefined}>
      <IconButton
        color="secondary"
        shape="round"
        variant="ghost"
        icon={mdiAccountMultipleOutline}
        aria-label={sharing.count > 0
          ? $t('frameleaf_viewer_sharing_with_count', { values: { count: sharing.count } })
          : $t('sharing')}
        title={$t('sharing')}
        aria-pressed={sharing.open}
        data-viewer-sharing
        onclick={sharing.onToggle}
      />
      {#if sharing.count > 0}
        <span class="fl-sharing-badge" aria-hidden="true" data-testid="viewer-sharing-badge">{sharing.count}</span>
      {/if}
    </span>
  {/if}
{/snippet}

{#snippet infoTool()}
  {#if isEnabled(assetActions.Info)}
    <IconButton
      color="secondary"
      shape="round"
      variant="ghost"
      icon={mdiInformationOutline}
      aria-label={$t('frameleaf_viewer_information_heading')}
      title={$t('frameleaf_viewer_information')}
      aria-pressed={assetViewerManager.isShowDetailPanel}
      data-viewer-info
      onclick={() => assetActions.Info.onAction(assetActions.Info)}
    />
  {/if}
{/snippet}

{#snippet fullscreenTool()}
  {#if onToggleFullscreen}
    <!-- Desktop and iPad; a phone has it in More (a public link, with no More, keeps it here). -->
    <span class:fl-roomy-only={!activeSharedLink}>
      <IconButton
        color="secondary"
        shape="round"
        variant="ghost"
        icon={FULLSCREEN_ICON[control]}
        aria-label={$t(FULLSCREEN_LABEL[control])}
        title={$t(FULLSCREEN_LABEL[control])}
        data-viewer-fullscreen
        onclick={onToggleFullscreen}
      />
    </span>
  {/if}
{/snippet}

{#snippet filmstripTool()}
  {#if activeSharedLink && canShowFilmstrip && canNavigateCollection}
    <!-- A public link has no More menu, so its filmstrip switch is here. -->
    <IconButton
      color="secondary"
      shape="round"
      variant="ghost"
      icon={mdiFilmstrip}
      aria-label={filmstrip.shown ? $t('frameleaf_viewer_hide_filmstrip') : $t('frameleaf_viewer_show_filmstrip')}
      title={filmstrip.shown
        ? $t('frameleaf_viewer_hide_filmstrip_title')
        : $t('frameleaf_viewer_show_filmstrip_title')}
      aria-pressed={filmstrip.shown}
      onclick={() => filmstrip.toggle()}
    />
  {/if}
{/snippet}

{#snippet createTool()}
  {#if canCreateDerivative}
    <CreateViewerMenu {asset} />
  {/if}
{/snippet}

{#snippet deleteTool()}
  {#if ownsAsset}
    <DeleteAction {asset} {onAction} {preAction} {onUndoDelete} />
  {/if}
{/snippet}

{#snippet moreTool()}
  {#if !activeSharedLink}
    <ButtonContextMenu
      bind:this={moreMenu}
      direction="left"
      align="bottom-right"
      offset={{ x: 0, y: 8 }}
      color="secondary"
      title={$t('frameleaf_viewer_more_actions')}
      icon={mdiDotsHorizontal}
      data-viewer-more
      menuMaxHeightInset={150}
      menuBottomInset={menuInset}
    >
      <ViewerMoreMenu
        {asset}
        {album}
        {stack}
        {preAction}
        {onAction}
        {canNavigateCollection}
        {canShowFilmstrip}
        {onToggleFullscreen}
        {fullscreen}
        fullscreenControl={control}
        allTools={compact}
      />
    </ButtonContextMenu>
  {/if}
{/snippet}

<div class="fl-viewer-header">
  <div class="fl-viewer-toolbar-probe" aria-hidden="true" bind:this={toolbarProbeEl}></div>
  <div class="flex min-w-0 flex-1 items-center gap-2">
    <div class="dark shrink-0">
      {#if isEnabled(closeAction)}
        <IconButton
          color="secondary"
          shape="round"
          variant="ghost"
          icon={closeAction.icon ?? mdiArrowLeft}
          aria-label={$t('frameleaf_viewer_close_label')}
          title={$t('frameleaf_viewer_close')}
          onclick={() => closeAction.onAction(closeAction)}
        />
      {/if}
    </div>

    <ViewerTitle {asset} {position} />
  </div>

  {#if !authManager.isSharedLink || asset.hasMetadata}
    <AiContentBadge credentials={asset.contentCredentials} wide />
  {/if}

  {#if asset.fileProblem}
    {@const missing = asset.fileProblem.missing}
    <a
      class="fl-file-problem"
      class:is-missing={missing}
      class:is-damaged={!missing}
      data-testid="viewer-file-problem"
      href={commandCenterUrl('care', 'files', { file: asset.fileProblem.findingId })}
      aria-label={$t(missing ? 'frameleaf_viewer_file_missing' : 'frameleaf_viewer_file_damaged')}
      title={$t(missing ? 'frameleaf_viewer_file_missing_title' : 'frameleaf_viewer_file_damaged_title')}
    >
      <Icon icon={missing ? mdiImageOffOutline : mdiFileAlertOutline} size="16" aria-hidden />
      <span class="fl-file-problem-label"
        >{$t(missing ? 'frameleaf_viewer_file_missing' : 'frameleaf_viewer_file_damaged')}</span
      >
      <Icon icon={mdiChevronRight} size="16" aria-hidden />
    </a>
  {/if}

  <div class="fl-viewer-toolbar">
    <div
      class="fl-viewer-actions dark"
      role="toolbar"
      aria-label={$t('frameleaf_viewer_actions')}
      data-testid="asset-viewer-navbar-actions"
    >
      {#if assetViewerManager.isImageLoading}
        <Tooltip text={$t('loading')}>
          {#snippet child({ props })}
            <div {...props} role="status" aria-label={$t('loading')}>
              <LoadingDots class="me-1" />
            </div>
          {/snippet}
        </Tooltip>
      {/if}
      {#if ownsAsset && !asset.isTrashed}
        <RatingAction {asset} {onAction} keysOnly />
      {/if}

      {#if look.isV2}
        {#if !compact}
          {@render slideshowTool()}
          {@render castTool()}
          {@render copyTool()}
          {@render fullscreenTool()}
          {@render filmstripTool()}
          <span class="fl2-tool-gap"></span>
        {/if}
        {@render sharedLinkTools()}
        {@render favoriteTool()}
        {@render shareTool()}
        {@render sharingTool()}
        <ActionButton action={editAction} />
        {@render createTool()}
        {@render deleteTool()}
        {#if !compact}<span class="fl2-tool-gap"></span>{/if}
        {@render infoTool()}
        {@render moreTool()}
      {:else}
        {@render shareTool()}
        {@render castTool()}
        {@render copyTool()}
        {@render sharedLinkTools()}
        {@render favoriteTool()}
        {@render slideshowTool()}
        {@render sharingTool()}
        {@render infoTool()}
        {@render fullscreenTool()}
        {@render filmstripTool()}
        {@render createTool()}
        <ActionButton action={editAction} />
        {@render deleteTool()}
        {@render moreTool()}
      {/if}
    </div>
  </div>
</div>

<style>
  /* Measures what sits along the bottom edge (the phone toolbar, safe area included), for the More menu. */
  .fl-viewer-toolbar-probe {
    position: fixed;
    bottom: 0;
    left: 0;
    width: 0;
    height: var(--fl-viewer-toolbar-offset, calc(60px + env(safe-area-inset-bottom)));
    visibility: hidden;
    pointer-events: none;
  }

  .fl-viewer-header {
    position: relative;
    isolation: isolate;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
    min-height: 64px;
    /* media-viewer.css:47-56: 16px on the trailing side, 12px before Close. */
    padding: max(var(--fl-space-2), env(safe-area-inset-top)) max(var(--fl-space-4), env(safe-area-inset-right))
      var(--fl-space-2) max(var(--fl-space-3), env(safe-area-inset-left));
    color: var(--fl-viewer-text);
  }

  /*
   * The frosted material lives on a pseudo-element: backdrop-filter on the header itself would make it
   * the containing block of the fixed phone toolbar and of the More menu (apple-style.css:785-789).
   * Fade the pseudo-element and content directly (never their ancestor) so backdrop-filter stays active
   * throughout the chrome hide/show transition.
   */
  .fl-viewer-header::before,
  .fl-viewer-toolbar::before {
    content: '';
    position: absolute;
    inset: 0;
    z-index: -1;
    box-shadow: inset 0 -1px var(--fl-viewer-border);
    background: color-mix(in srgb, var(--fl-viewer-panel) 60%, transparent);
    backdrop-filter: var(--fl-material-blur);
    transition: opacity var(--fl-motion-slow) var(--fl-ease);
  }

  .fl-viewer-header > :global(:not(.fl-viewer-toolbar)),
  .fl-viewer-toolbar > * {
    transition: opacity var(--fl-motion-slow) var(--fl-ease);
  }

  :global(.chrome-hidden) .fl-viewer-header::before,
  :global(.chrome-hidden) .fl-viewer-header > :global(:not(.fl-viewer-toolbar)),
  :global(.chrome-hidden) .fl-viewer-toolbar::before,
  :global(.chrome-hidden) .fl-viewer-toolbar > * {
    opacity: 0;
  }

  .fl-viewer-toolbar {
    display: contents;
  }

  .fl-viewer-toolbar::before {
    content: none;
  }

  .fl-viewer-actions {
    display: flex;
    align-items: center;
    gap: var(--fl-space-1);
    margin: calc(-1 * var(--fl-space-1));
    padding: var(--fl-space-1);
    overflow-x: auto;
  }

  .fl-viewer-actions > :global(*) {
    flex-shrink: 0;
  }

  /*
   * The header tools match the footer's (.mv-tool, media-viewer.css:97-125): a rounded square with a
   * 21px glyph, and a pressed tool (Information open, a favourite) in the accent. The Rating
   * popover's stars keep their own look.
   */
  .fl-viewer-header :global(button:not(:where(.fl-rating-popover *))) {
    border-radius: var(--fl-radius-control);
  }

  .fl-viewer-header :global(button:not(:where(.fl-rating-popover *)) > svg) {
    width: 21px;
    height: 21px;
  }

  .fl-viewer-header :global(button[aria-pressed='true']:not(:where(.fl-rating-popover *))) {
    color: var(--fl-accent);
  }

  /*
   * FL-1338, MediaViewer.jsx FILE_PROBLEM / media-viewer.css .mv-problem: a pill, amber when the original is gone, red
   * when damaged. Its tint sits on the viewer's opaque panel colour rather than on the frosted glass, so the words keep
   * 4.5:1 or more over a bright photo too (final review W5); on a dark photo it looks the same as the mock.
   */
  .fl-file-problem {
    /* The viewer's chrome is dark in every theme, so these are the dark theme's warning and danger colours (tokens.css). */
    --fl-problem: #e4bd69; /* fl-tokens-allow: viewer chrome is dark in every theme, so this keeps the dark warning colour for 4.5:1 */
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    flex-shrink: 0;
    min-height: 36px;
    padding: 0 var(--fl-space-3);
    border-radius: var(--fl-radius-pill);
    color: var(--fl-problem);
    background: color-mix(in srgb, var(--fl-problem) 16%, var(--fl-viewer-panel));
    font-size: var(--fl-font-small);
    font-weight: 600;
    text-decoration: none;
    white-space: nowrap;
  }

  /* Phones: icon and chevron only, so the photo's name keeps its room; the words stay in the aria-label. */
  @media (max-width: 639px) {
    .fl-file-problem {
      min-width: 36px;
      justify-content: center;
      gap: var(--fl-space-half);
      padding: 0 var(--fl-space-2);
    }

    .fl-file-problem-label {
      display: none;
    }
  }

  .fl-file-problem.is-damaged {
    --fl-problem: #f0625d; /* fl-tokens-allow: viewer chrome is dark in every theme, so this keeps the dark danger colour for 4.5:1 */
  }

  /* A lighter tint would take the red below 4.5:1, so hover adds a ring in the pill's colour instead. */
  .fl-file-problem:hover,
  .fl-file-problem:focus-visible {
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--fl-problem) 60%, transparent);
  }

  .fl-file-problem:focus-visible {
    outline: 2px solid var(--fl-problem);
    outline-offset: 2px;
  }

  .fl-wide-only,
  .fl-roomy-only {
    display: contents;
  }

  /* The Sharing icon's badge: reactions and comments where the viewer was opened from (prototype .mv-sharing-tool). */
  .fl-sharing-tool {
    position: relative;
    display: inline-flex;
  }

  .fl-sharing-badge {
    position: absolute;
    top: 2px;
    inset-inline-end: 0;
    min-width: 18px;
    padding: 1px 5px; /* fl-tokens-allow: count badge, a pill around one or two digits */
    border-radius: var(--fl-radius-pill);
    background: var(--fl-accent);
    color: var(--fl-accent-text);
    font-size: var(--fl-font-micro);
    font-variant-numeric: tabular-nums;
    line-height: 1.4;
    text-align: center;
    pointer-events: none;
  }

  /* Something not seen yet: a ring round the badge. */
  .fl-sharing-tool.has-new .fl-sharing-badge {
    box-shadow: 0 0 0 2px var(--fl-viewer-panel);
  }

  @media (max-width: 760px) {
    .fl-viewer-header {
      gap: var(--fl-space-2);
      padding-inline: max(var(--fl-space-2), env(safe-area-inset-left))
        max(var(--fl-space-2), env(safe-area-inset-right));
    }

    .fl-wide-only {
      display: none;
    }
  }

  /* Phones: the actions become a bottom toolbar, like iPhone Photos (apple-style.css:756-790). */
  @media (max-width: 700px) {
    /* The toolbar has no room for these: Slideshow and Full screen are in More (design section 1). */
    .fl-roomy-only {
      display: none;
    }

    .fl-viewer-toolbar {
      position: fixed;
      inset-inline: 0;
      /* The bottom edge: there is no footer under it (viewer rewrite), so it keeps the safe area clear itself. */
      bottom: 0;
      z-index: 3;
      isolation: isolate;
      display: block;
      padding: var(--fl-space-2) max(var(--fl-space-2), env(safe-area-inset-right))
        max(var(--fl-space-2), env(safe-area-inset-bottom)) max(var(--fl-space-2), env(safe-area-inset-left));
      transition: translate 420ms var(--fl-spring);
    }

    .fl-viewer-toolbar::before {
      content: '';
      /* On the frost, not a border outside it, where the photo would show through (FL-2129). */
      box-shadow: inset 0 1px var(--fl-viewer-border);
    }

    .fl-viewer-actions {
      justify-content: space-around;
      margin: 0;
      padding: 0;
    }

    :global(.chrome-hidden) .fl-viewer-toolbar {
      translate: 0 12px;
      pointer-events: none;
    }
  }

  @media (prefers-contrast: more), (prefers-reduced-transparency: reduce) {
    .fl-viewer-header::before,
    .fl-viewer-toolbar::before {
      background: var(--fl-viewer-panel);
      backdrop-filter: none;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .fl-viewer-header::before,
    .fl-viewer-header > :global(:not(.fl-viewer-toolbar)),
    .fl-viewer-toolbar::before,
    .fl-viewer-toolbar > * {
      transition: opacity var(--fl-duration-reduced) var(--fl-ease);
    }

    .fl-viewer-toolbar {
      transition: none;
    }

    :global(.chrome-hidden) .fl-viewer-toolbar {
      translate: none;
    }
  }
</style>
