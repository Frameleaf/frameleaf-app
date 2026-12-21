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
    mdiArrowLeft,
    mdiChevronRight,
    mdiDotsHorizontal,
    mdiFileAlertOutline,
    mdiHeart,
    mdiImageOffOutline,
    mdiInformationOutline,
    mdiPencilOutline,
    mdiVideoOutline,
  } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import type { OnAction, PreAction } from '$lib/components/asset-viewer/actions/action';
  import DeleteAction from '$lib/components/asset-viewer/actions/DeleteAction.svelte';
  import RatingAction from '$lib/components/asset-viewer/actions/RatingAction.svelte';
  import AiContentBadge from '$lib/components/frameleaf/AiContentBadge.svelte';
  import CreateViewerMenu from '$lib/components/frameleaf/create/CreateViewerMenu.svelte';
  import ViewerMoreMenu from '$lib/components/frameleaf/ViewerMoreMenu.svelte';
  import ViewerTitle from '$lib/components/frameleaf/ViewerTitle.svelte';
  import LoadingDots from '$lib/components/LoadingDots.svelte';
  import ButtonContextMenu from '$lib/components/shared-components/context-menu/ButtonContextMenu.svelte';
  import { sendCopyPermitted } from '$lib/frameleaf/send-copy';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import type { ViewerPosition } from '$lib/frameleaf/viewer-position';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { getGlobalActions } from '$lib/services/app.service';
  import { getAssetActions } from '$lib/services/asset.service';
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
    /** Provided when compact phone viewports hide the footer so More exposes Full screen. */
    onToggleFullscreen?: () => void;
    fullscreen?: boolean;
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
  }: NavBarProps = $props();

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

  /** Shared-link viewers omit the More menu, so slideshow entry sits directly in the top bar. */
  const sharedLinkSlideshowAction: ActionItem = $derived({
    ...assetActions.PlaySlideshow,
    $if: () => Boolean(activeSharedLink) && canNavigateCollection && (assetActions.PlaySlideshow.$if?.() ?? true),
  });

  const paletteActions = $derived(
    withoutIcons([closeAction, globalActions.Cast, toggleOriginalVideoAction, ...Object.values(assetActions)]),
  );

  const MIN_FOOTER_INSET_PX = 60;
  let footerProbeEl = $state<HTMLElement>();
  let footerInset = $state(MIN_FOOTER_INSET_PX);

  const syncFooterInset = () => {
    footerInset = Math.max(MIN_FOOTER_INSET_PX, footerProbeEl?.offsetHeight ?? 0);
  };

  $effect(() => {
    if (footerProbeEl) {
      syncFooterInset();
    }
  });
</script>

<svelte:window onresize={syncFooterInset} />

<CommandPaletteDefaultProvider name={$t('assets')} actions={paletteActions} />

<div class="fl-viewer-header">
  <div class="fl-viewer-footer-probe" aria-hidden="true" bind:this={footerProbeEl}></div>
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
      <ActionButton action={assetActions.Share} />
      {#if !asset.isTrashed}
        <ActionButton action={globalActions.Cast} />
      {/if}
      <span class="fl-wide-only">
        <ActionButton action={copyImageAction} />
      </span>
      {#if activeSharedLink}
        <ActionButton action={assetActions.SharedLinkDownload} />
        <ActionButton action={assetActions.SendCopy} />
        <ActionButton action={sharedLinkSlideshowAction} />
      {/if}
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

      {#if ownsAsset && !asset.isTrashed}
        <RatingAction {asset} {onAction} keysOnly />
      {/if}

      {#if canCreateDerivative}
        <CreateViewerMenu {asset} />
      {/if}
      <ActionButton action={editAction} />

      {#if ownsAsset}
        <DeleteAction {asset} {onAction} {preAction} {onUndoDelete} />
      {/if}

      {#if !activeSharedLink}
        <ButtonContextMenu
          direction="left"
          align="bottom-right"
          offset={{ x: 0, y: 8 }}
          color="secondary"
          title={$t('frameleaf_viewer_more_actions')}
          icon={mdiDotsHorizontal}
          menuMaxHeightInset={150}
          menuBottomInset={footerInset}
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
          />
        </ButtonContextMenu>
      {/if}
    </div>
  </div>
</div>

<style>
  /* Measures the footer's height, safe area included, for the More menu's bottom inset. */
  .fl-viewer-footer-probe {
    position: fixed;
    bottom: 0;
    left: 0;
    width: 0;
    height: var(--fl-viewer-footer-height, calc(60px + env(safe-area-inset-bottom)));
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

  .fl-wide-only {
    display: contents;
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
    .fl-viewer-toolbar {
      position: fixed;
      inset-inline: 0;
      /* Above the footer (apple-style.css:760-763): 60px, or taller when a video's zoom row wraps it (FL-801). */
      bottom: var(--fl-viewer-footer-height, calc(60px + env(safe-area-inset-bottom)));
      z-index: 3;
      isolation: isolate;
      display: block;
      padding: var(--fl-space-1) max(var(--fl-space-2), env(safe-area-inset-right)) var(--fl-space-1)
        max(var(--fl-space-2), env(safe-area-inset-left));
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

    /* FL-1392 (review-1110.css B6): with no footer under it, a photo's toolbar keeps the safe area clear itself. */
    :global(.phone-one-bar) .fl-viewer-toolbar {
      padding-block: var(--fl-space-2) max(var(--fl-space-2), env(safe-area-inset-bottom));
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
