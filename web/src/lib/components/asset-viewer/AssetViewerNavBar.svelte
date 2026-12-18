<script lang="ts">
  import type { OnAction, PreAction } from '$lib/components/asset-viewer/actions/action';
  import DeleteAction from '$lib/components/asset-viewer/actions/DeleteAction.svelte';
  import RatingAction from '$lib/components/asset-viewer/actions/RatingAction.svelte';
  import ViewerMoreMenu from '$lib/components/frameleaf/ViewerMoreMenu.svelte';
  import AiContentBadge from '$lib/components/frameleaf/AiContentBadge.svelte';
  import CreateViewerMenu from '$lib/components/frameleaf/create/CreateViewerMenu.svelte';
  import ViewerTitle from '$lib/components/frameleaf/ViewerTitle.svelte';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { sendCopyPermitted } from '$lib/frameleaf/send-copy';
  import type { ViewerPosition } from '$lib/frameleaf/viewer-position';
  import LoadingDots from '$lib/components/LoadingDots.svelte';
  import ButtonContextMenu from '$lib/components/shared-components/context-menu/ButtonContextMenu.svelte';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { getGlobalActions } from '$lib/services/app.service';
  import { getAssetActions } from '$lib/services/asset.service';
  import { getSharedLink, isEnabled, withoutIcons } from '$lib/utils';
  import type { OnUndoDelete } from '$lib/utils/actions';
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

  interface Props {
    asset: AssetResponseDto;
    album?: AlbumResponseDto;
    stack?: StackResponseDto | null;
    preAction: PreAction;
    onAction: OnAction;
    onUndoDelete?: OnUndoDelete;
    onClose?: () => void;
    isPlayingOriginalVideo: boolean;
    setPlayOriginalVideo: (value: boolean) => void;
    /** FL-35: the viewer has a neighbour, so the slideshow and filmstrip are meaningful. */
    canNavigateCollection?: boolean;
    /** FL-35: the caller supplied a real list of neighbours for the filmstrip. */
    canShowFilmstrip?: boolean;
    /** VIEWER-P8: where the item sits in the collection, shown beside the name ("3 of 19"). */
    position?: ViewerPosition | null;
    /** FL-1457 (N1): set only while a phone shows no footer, so "…" offers Full screen in its place. */
    onToggleFullscreen?: () => void;
    fullscreen?: boolean;
  }

  let {
    asset,
    album,
    stack = null,
    preAction,
    onAction,
    onUndoDelete = undefined,
    onClose,
    isPlayingOriginalVideo = false,
    setPlayOriginalVideo,
    canNavigateCollection = false,
    canShowFilmstrip = false,
    position = null,
    onToggleFullscreen,
    fullscreen = false,
  }: Props = $props();

  const isOwner = $derived(authManager.authenticated && asset.ownerId === authManager.user.id);

  const { Cast } = $derived(getGlobalActions($t));

  const Close: ActionItem = $derived({
    title: $t('frameleaf_viewer_close'),
    icon: mdiArrowLeft,
    $if: () => !!onClose && !assetViewerManager.isFaceEditMode,
    onAction: () => onClose?.(),
    shortcuts: [{ key: 'Escape' }],
  });

  const PlayOriginalVideo: ActionItem = $derived({
    title: isPlayingOriginalVideo ? $t('play_transcoded_video') : $t('play_original_video'),
    icon: mdiVideoOutline,
    $if: () => asset.type === AssetTypeEnum.Video && (!sharedLink || sendCopyPermitted(sharedLink)),
    onAction: () => setPlayOriginalVideo(!isPlayingOriginalVideo),
  });

  const Actions = $derived(getAssetActions($t, { ...asset, stackPrimaryAssetId: stack?.primaryAssetId }, album));
  // V-5: the top row's own labels (MediaViewer.jsx:1045-1137); the command palette keeps the shared titles.
  const Favorite: ActionItem = $derived({ ...Actions.Favorite, title: $t('frameleaf_viewer_add_to_favorites') });
  const Unfavorite: ActionItem = $derived({
    ...Actions.Unfavorite,
    title: $t('frameleaf_viewer_remove_from_favorites'),
  });
  // The top row's Edit is the template's pencil (MediaViewer.jsx:1137-1147).
  const Edit: ActionItem = $derived({ ...Actions.Edit, title: $t('frameleaf_viewer_edit'), icon: mdiPencilOutline });
  const CopyImage: ActionItem = $derived({ ...Actions.Copy, title: $t('frameleaf_viewer_menu_copy_image') });
  const sharedLink = getSharedLink();

  /**
   * A shared link's viewer has no More menu, so its one slideshow entry point sits in the bar itself
   * (FL-83; `action:viewer:slideshow-play-pause-previous-next-repeat-shuffle`), whenever there is
   * something to move to. FL-56 (AL-37): a slideshow shows the same previews the link already shows,
   * so it no longer depends on the link allowing downloads; the viewer footer's Play offers it too.
   */
  const SharedLinkSlideshow: ActionItem = $derived({
    ...Actions.PlaySlideshow,
    $if: () => !!sharedLink && canNavigateCollection && (Actions.PlaySlideshow.$if?.() ?? true),
  });

  /**
   * The footer (V-13) is 60px plus the bottom safe area and stacks at the header's level, later in the
   * DOM, so it paints over anything of the header's that reaches it. The More menu therefore ends above
   * it wherever it opens: from the top row on wide screens, or from the phone toolbar just above the
   * footer (apple-style.css:756-790), where a height cap alone would still let it run down to the
   * window's bottom. The footer's height is measured from `--fl-viewer-footer-height` so it includes
   * env(safe-area-inset-bottom).
   */
  const VIEWER_FOOTER_HEIGHT = 60;
  let footerProbe: HTMLElement | undefined = $state();
  let footerInset = $state(VIEWER_FOOTER_HEIGHT);
  const measureFooterInset = () => {
    footerInset = Math.max(VIEWER_FOOTER_HEIGHT, footerProbe?.offsetHeight ?? 0);
  };
  $effect(() => {
    if (footerProbe) {
      measureFooterInset();
    }
  });
</script>

<svelte:window onresize={measureFooterInset} />

<CommandPaletteDefaultProvider
  name={$t('assets')}
  actions={withoutIcons([Close, Cast, PlayOriginalVideo, ...Object.values(Actions)])}
/>

<!--
  FL-35: the frosted viewer header (apple-style.css:383-403, 504-507). The actions follow the template's
  top row (MediaViewer.jsx:1023-1200): Share, Cast, Copy image (wide screens only), Information,
  Favorite, Rating, Edit, Trash and More; in the trash, Restore and Delete permanently replace Favorite,
  Rating, Edit and Move to trash (MediaViewer.jsx:1138-1166, audit V-4). A Live Photo plays from the
  on-photo Live badge (audit V-16), not from here. The legacy Offline button is gone (audit V-6): the offline
  banner explains a missing original. Zoom lives in the footer, as in the template (ViewerFooter,
  MediaViewer.jsx:1765-1790). On phones the actions leave the header for a frosted bottom toolbar
  above the footer, like iPhone Photos (apple-style.css:756-790).
-->
<div class="fl-viewer-header">
  <div class="fl-viewer-footer-probe" aria-hidden="true" bind:this={footerProbe}></div>
  <div class="flex min-w-0 flex-1 items-center gap-2">
    <div class="dark shrink-0">
      <!-- V-5: "Close viewer", titled with its key (MediaViewer.jsx:998-1007). -->
      {#if isEnabled(Close)}
        <IconButton
          color="secondary"
          shape="round"
          variant="ghost"
          icon={Close.icon ?? mdiArrowLeft}
          aria-label={$t('frameleaf_viewer_close_label')}
          title={$t('frameleaf_viewer_close')}
          onclick={() => Close.onAction(Close)}
        />
      {/if}
    </div>

    <!-- FL-35: file name with the short EXIF line underneath; VIEWER-P8: "n of N" beside the name. -->
    <ViewerTitle {asset} {position} />
  </div>

  <!-- FL-804 (FL-791): AI-made or AI-edited pill from the file's C2PA Content Credentials. -->
  {#if !authManager.isSharedLink || asset.hasMetadata}
    <AiContentBadge credentials={asset.contentCredentials} wide />
  {/if}

  <!-- FL-1338: an open problem with the photo's file (MediaViewer.jsx FILE_PROBLEM); opens its history in Library care. -->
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
      <ActionButton action={Actions.Share} />
      {#if !asset.isTrashed}
        <ActionButton action={Cast} />
      {/if}
      <span class="fl-wide-only">
        <ActionButton action={CopyImage} />
      </span>
      {#if sharedLink}
        <!-- A shared link has no More menu, so its download and its copy through the share sheet sit here. -->
        <ActionButton action={Actions.SharedLinkDownload} />
        <ActionButton action={Actions.SendCopy} />
        <ActionButton action={SharedLinkSlideshow} />
      {/if}
      <!-- V-5: "Information", titled with its key, pressed while the card is open (MediaViewer.jsx:1055-1065). -->
      {#if isEnabled(Actions.Info)}
        <IconButton
          color="secondary"
          shape="round"
          variant="ghost"
          icon={mdiInformationOutline}
          aria-label={$t('frameleaf_viewer_information_heading')}
          title={$t('frameleaf_viewer_information')}
          aria-pressed={assetViewerManager.isShowDetailPanel}
          data-viewer-info
          onclick={() => Actions.Info.onAction(Actions.Info)}
        />
      {/if}
      {#if !asset.isTrashed}
        <ActionButton action={Favorite} />
        <!-- A favourite shows as pressed, in the accent, like the template's tool (MediaViewer.jsx:1077-1085). -->
        {#if isEnabled(Unfavorite)}
          <IconButton
            color="secondary"
            shape="round"
            variant="ghost"
            icon={Unfavorite.icon ?? mdiHeart}
            aria-label={Unfavorite.title}
            aria-pressed="true"
            onclick={() => Unfavorite.onAction(Unfavorite)}
          />
        {/if}
      {/if}

      {#if isOwner && !asset.isTrashed}
        <!-- FL-707 item 14: no star beside the heart; rating stays in the panel and on the 1–5 keys. -->
        <RatingAction {asset} {onAction} keysOnly />
      {/if}

      <!-- FL-1082: Create (Animate, Restyle) before Edit; the owner's photos only, never in the trash, Locked or a shared link. -->
      {#if isOwner && !asset.isTrashed && !sharedLink && asset.type === AssetTypeEnum.Image && asset.visibility !== AssetVisibility.Locked}
        <CreateViewerMenu {asset} />
      {/if}
      <ActionButton action={Edit} />

      {#if isOwner}
        <DeleteAction {asset} {onAction} {preAction} {onUndoDelete} />
      {/if}

      {#if !sharedLink}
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
          <!--
            The menu hangs under its button, like the Rating popover beside it (.mv-menu,
            media-viewer.css:130-148). It is capped at the window height less 150px and scrolls inside,
            and its bottom edge always ends above the footer, so its lower entries (Play slideshow,
            Show filmstrip) are never under the frosted footer, on phones too.
          -->
          <!--
            FL-35, FL-1811: the complete menu, as a short list of everyday actions and sections
            that open in place (Share and export, Stack, Set as, Go to, Fix, Viewer). Every entry
            maps to an existing asset action and a section that has no supported entry in this
            context is not rendered at all.
          -->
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
