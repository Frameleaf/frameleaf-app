<script lang="ts">
  import { withBase } from '$lib/utils/base-path';
  import { shortcuts } from '$lib/actions/shortcut';
  import DevelopBatchPanel from '$lib/components/frameleaf/DevelopBatchPanel.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import ConfirmDialog from '$lib/components/frameleaf/ConfirmDialog.svelte';
  import BulkDateDialog from '$lib/components/frameleaf/BulkDateDialog.svelte';
  import DateFixDialog from '$lib/components/frameleaf/DateFixDialog.svelte';
  import BulkCreditsDialog from './BulkCreditsDialog.svelte';
  import BulkDescriptionDialog from '$lib/components/frameleaf/BulkDescriptionDialog.svelte';
  import BulkOperationStatus from '$lib/components/frameleaf/BulkOperationStatus.svelte';
  import BulkTagDialog from '$lib/components/frameleaf/BulkTagDialog.svelte';
  import { isChildAccount } from '$lib/frameleaf/child-account';
  import { dockLift } from '$lib/frameleaf/panel-dock.svelte';
  import SharedLinkForm from '$lib/components/frameleaf/SharedLinkForm.svelte';
  import {
    bulkActionById,
    bulkActions,
    contextBulkActions,
    livePhotoPair,
    menuBulkActions,
    primaryBulkActions,
    foreignAssets,
    ownedAssets,
    selectedStackIds,
    type BulkAction,
    type BulkActionContext,
    type BulkActionId,
    type BulkAsset,
  } from '$lib/frameleaf/bulk-actions';
  import type { BulkPayload } from '$lib/frameleaf/bulk-operations';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { MODAL_SELECTOR } from '$lib/frameleaf/library-key-actions';
  import { isTypingTarget } from '$lib/frameleaf/library-shortcuts';
  import { selectionForPreservation } from '$lib/frameleaf/preservation';
  import { canSendCopies, sendCopiesWithFeedback, sendCopyPermitted } from '$lib/frameleaf/send-copy';
  import { addToLibraryWithFeedback } from '$lib/frameleaf/add-to-library';
  import type { BulkOperationRecord } from '$lib/frameleaf/library-session';
  import { SharedLinkType } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import {
    mdiArchiveArrowUpOutline,
    mdiArchiveOutline,
    mdiArrowLeft,
    mdiArrowRight,
    mdiCalendarClock,
    mdiCalendarEdit,
    mdiClose,
    mdiCreationOutline,
    mdiDatabaseRefreshOutline,
    mdiDeleteForeverOutline,
    mdiDeleteOutline,
    mdiDeleteRestore,
    mdiDotsHorizontal,
    mdiDownloadOutline,
    mdiExportVariant,
    mdiFaceRecognition,
    mdiHeart,
    mdiHeartOutline,
    mdiImageAlbum,
    mdiImageEditOutline,
    mdiImageMove,
    mdiImageMultipleOutline,
    mdiImageOutline,
    mdiImagePlusOutline,
    mdiLayersOutline,
    mdiLayersPlus,
    mdiLinkOff,
    mdiLinkVariant,
    mdiLockOpenVariantOutline,
    mdiLockOutline,
    mdiMapMarkerOutline,
    mdiMotionPauseOutline,
    mdiMotionPlayOutline,
    mdiMovieEditOutline,
    mdiPackageVariantClosed,
    mdiPlaylistRemove,
    mdiTagPlusOutline,
    mdiTextBoxOutline,
  } from '@mdi/js';
  import { untrack } from 'svelte';
  import CreateSelectionMenu from '$lib/components/frameleaf/create/CreateSelectionMenu.svelte';
  import { splitSelection } from '$lib/frameleaf/create';
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import { look } from '$lib/frameleaf/look.svelte';
  import { menuName } from '$lib/frameleaf/menu-name';
  import { t } from '$lib/frameleaf/american';
  import { canAnimate, leave } from '$lib/frameleaf/motion';
  import type { SelectionBarLeadingAction } from '$lib/frameleaf/selection-bar';
  import type { CaptureTime } from '$lib/frameleaf/time-zones';

  /**
   * The bar's own icons, imported one by one. The whole Material catalogue is served as data to the
   * icon pickers; it is never bundled into the web client.
   */
  const ICONS: Record<string, string> = {
    mdiArchiveArrowUpOutline,
    mdiArchiveOutline,
    mdiArrowLeft,
    mdiArrowRight,
    mdiCalendarClock,
    mdiCalendarEdit,
    mdiDatabaseRefreshOutline,
    mdiDeleteForeverOutline,
    mdiDeleteOutline,
    mdiDeleteRestore,
    mdiDownloadOutline,
    mdiExportVariant,
    mdiFaceRecognition,
    mdiHeart,
    mdiHeartOutline,
    mdiImageAlbum,
    mdiImageEditOutline,
    mdiImageMove,
    mdiImageMultipleOutline,
    mdiImageOutline,
    mdiImagePlusOutline,
    mdiLayersOutline,
    mdiLayersPlus,
    mdiLinkOff,
    mdiLinkVariant,
    mdiLockOpenVariantOutline,
    mdiLockOutline,
    mdiMapMarkerOutline,
    mdiMotionPauseOutline,
    mdiMotionPlayOutline,
    mdiMovieEditOutline,
    mdiPackageVariantClosed,
    mdiPlaylistRemove,
    mdiTagPlusOutline,
    mdiTextBoxOutline,
  };

  /**
   * The floating selection bar (FL-32), ported from `design/frameleaf/template/src/SelectionBar.jsx`.
   *
   * It owns presentation and payload collection only. Every action is handed to `onAction`, which
   * the library view binds to `runBulkAction`; the bar never runs an action itself, so there is
   * one place where an action is bound and one place where its failures are reported. The only read
   * it makes is the Add to album picker loading the album list it offers. The one exception is
   * "Send a copy…" (FL-35 / FL-54): the browser's share sheet, which changes nothing on the server
   * and must start from the click, so the bar hands the selection to `sendCopiesWithFeedback`.
   *
   * September 22, 2026 revision: the bar carries the complete bulk set, nothing is selected on
   * load, and "select everything matching" offers a scope-bound snapshot that runs in the
   * background with progress and cancellation.
   *
   * September 24 "one toolbar": while items are selected this bar takes the library bar's place
   * and carries the page's own actions (`leading`: Compare, Quick edit, Open in Studio) beside the
   * bulk actions. It is a frosted capsule over the photos (apple-style.css "#1 one toolbar"), and
   * sits above the phone tab bar.
   *
   * FL-1391 B2 (UI review 2026-11-10): the everyday bulk actions come first, with Add to album and
   * Share link named and the rest icons with tooltips; the page's tools follow a divider, all at
   * the same weight.
   */
  /** SelectionBar.jsx `LABELLED`: the everyday actions that keep their name beside the icon. */
  const LABELLED = new Set<BulkActionId>(['add-to-library', 'add-to-album', 'create-shared-link', 'restore']);
  let {
    count = 0,
    /** Total matching the current scope, for the "Select all n" offer. Null while unknown. */
    total = null,
    /** The selected assets, when the view has them loaded. */
    assets = [],
    selectedIds: selectedIdsProp,
    context = {},
    tagOptions = [],
    operations = [],
    /** The last completed action that can be reversed. */
    undoLabel,
    onAction,
    onUndo,
    onClear,
    onSelectAllMatching,
    onCancelOperation,
    onRetryOperation,
    onDismissOperation,
    leading = [],
    onDialogSettled,
    resolveCaptureTimes,
  }: {
    count?: number;
    total?: number | null;
    assets?: BulkAsset[];
    /** Explicit selection, including items outside the loaded timeline window. */
    selectedIds?: readonly string[];
    context?: Omit<BulkActionContext, 'assets' | 'count'>;
    tagOptions?: { id: string; name: string }[];
    operations?: BulkOperationRecord[];
    undoLabel?: string;
    onAction: (id: BulkActionId, payload?: BulkPayload) => void;
    onUndo?: () => void;
    onClear: () => void;
    onSelectAllMatching?: () => void;
    onCancelOperation?: (requestId: string) => void;
    onRetryOperation?: (operation: BulkOperationRecord) => void;
    onDismissOperation?: (requestId: string) => void;
    /** The page's own actions, labelled, ahead of the bulk actions (SelectionBar.jsx `leading`). */
    leading?: SelectionBarLeadingAction[];
    /** An action's dialog closed: submitted, or cancelled. */
    onDialogSettled?: (id: BulkActionId, submitted: boolean) => void;
    /** The selection's real capture times, for Change date (FL-32). */
    resolveCaptureTimes?: (ids: string[]) => Promise<Record<string, CaptureTime> | null>;
  } = $props();

  const selectedIds = $derived(selectedIdsProp ?? assets.map((asset) => asset.id));

  let menuOpen = $state(false);
  /** A choice in a menu; the bar's own buttons keep sentence case. */
  const name: typeof $menuName = $derived(look.isV2 ? $menuName : $t);
  let batchOpen = $state(false);
  /** Locked photos, and those a Locked rule hides, never go to another app (FL-2513); the others do. */
  const staying = $derived(
    new Set(assets.filter((asset) => asset.isLocked || asset.hiddenByRules).map(({ id }) => id)),
  );
  const batchIds = $derived([...selectedIds].filter((id) => !staying.has(id)));
  const batchLeftOut = $derived([...selectedIds].length - batchIds.length);
  let dialog = $state<BulkActionId | null>(null);
  /** Bound to the open dialog, so closing it from inside clears the parent's choice too. */
  let dialogOpen = $state(false);
  let moreButton = $state<HTMLButtonElement | undefined>();
  let menu = $state<HTMLDivElement | undefined>();
  /** Where a tile's right-click opened the menu; null when it hangs from More. */
  let menuAt = $state<{ x: number; y: number } | null>(null);
  let returnFocus: HTMLElement | null = null;

  const menuId = $props.id();

  let open = $derived(count > 0);
  $effect(() => {
    if (!open) {
      return;
    }
    untrack(() => dockLift.selections++);
    return () => untrack(() => dockLift.selections--);
  });
  // The bar fades out after the selection is cleared; it keeps the last count until it is gone
  // rather than flashing "0 selected".
  let shownCount = $state(untrack(() => count));
  $effect(() => {
    if (count > 0) {
      shownCount = count;
    }
  });
  // The More menu leaves on the Pop exit: it stays mounted, inert, until the fade ends (Menu.svelte).
  let menuLeaving = $state(false);
  let cancelMenuLeave: (() => void) | undefined;
  let menuWasOpen = false;
  $effect.pre(() => {
    if (menuOpen) {
      cancelMenuLeave?.();
      cancelMenuLeave = undefined;
      menuLeaving = false;
      menuWasOpen = true;
      return;
    }
    if (!menuWasOpen) {
      return;
    }
    menuWasOpen = false;
    const node = untrack(() => menu);
    if (!canAnimate(node) || !node.isConnected) {
      return;
    }
    menuLeaving = true;
    cancelMenuLeave = leave(node, 'pop', () => (menuLeaving = false));
  });
  /**
   * FL-1391 B2: the actions carry their names only while the capsule fits on one line. The room is
   * the bar's own (the photo area, less the rail and any side panel) and the names are translated,
   * so it is measured: when the action row drops under the count the names go, and they come back
   * once the bar is wider than it was then, or what it shows changes.
   */
  let bar = $state<HTMLElement>();
  let pill = $state<HTMLElement>();
  let countRow = $state<HTMLElement>();
  let actionRow = $state<HTMLElement>();
  let named = $state(true);
  let tooNarrowAt = 0;
  $effect(() => {
    // A different count, total or undo offer changes what has to fit.
    void [count, total, undoLabel, leading.length];
    tooNarrowAt = 0;
    named = true;
  });
  const fit = () => {
    // Not laid out (hidden under the viewer): nothing to measure.
    if (!bar || !countRow?.offsetHeight || !actionRow) {
      return;
    }
    const width = bar.clientWidth;
    if (!named) {
      named = width > tooNarrowAt;
    } else if (actionRow.offsetTop >= countRow.offsetTop + countRow.offsetHeight) {
      tooNarrowAt = width;
      named = false;
    }
  };
  $effect(() => {
    if (!bar || !pill || typeof ResizeObserver !== 'function') {
      return;
    }
    const observer = new ResizeObserver(fit);
    observer.observe(bar);
    observer.observe(pill);
    return () => observer.disconnect();
  });
  // The names are back and drawn: see that they fit, since nothing may resize to say they do not.
  $effect(() => {
    if (named) {
      untrack(fit);
    }
  });
  /** The server's trash flag; unknown (flags not loaded) counts as on, the server default. */
  const trashEnabled = () => {
    try {
      return featureFlagsManager.value.trash;
    } catch {
      return true;
    }
  };
  let trash = $derived(!!context.trash);
  let locked = $derived(!!context.locked);
  /**
   * FL-1082: Create (Animate, Restyle) on the person's own photos. Hidden in the trash, in a Locked or read-only view
   * (a shared link, a space the person only views), and whenever the selection holds anything someone else owns (a
   * shared album or space): the same rule as the design prototype. Their own videos only disable it.
   */
  const owned = $derived(ownedAssets(assets, context.currentUserId));
  const showCreate = $derived(
    assets.length > 0 &&
      owned.length === assets.length &&
      !context.sharedLinkId &&
      !context.readOnly &&
      !context.spaceViewerMatching &&
      !trash &&
      !context.snapshot &&
      !locked,
  );
  const createPhotos = $derived(splitSelection(owned).photos.length);
  let createOpen = $state(false);
  let createButton = $state<HTMLButtonElement>();
  let actions = $derived(
    bulkActions({
      canSendCopy: canSendCopies() && sendCopyPermitted(),
      isChild: isChildAccount(),
      trashEnabled: trashEnabled(),
      ...context,
      assets,
      count,
    }),
  );
  let byId = $derived(bulkActionById(actions));
  let primary = $derived(primaryBulkActions(actions, trash, locked));
  let menuGroups = $derived(menuBulkActions(actions, trash, locked));
  let contextActions = $derived(contextBulkActions(actions, trash, locked));
  const icon = (name: string) => ICONS[name] ?? mdiDotsHorizontal;

  $effect(() => {
    if (open) {
      return;
    }

    menuOpen = false;
    dialog = null;
    dialogOpen = false;
  });

  /**
   * Actions that need a payload open their dialog; everything else is dispatched straight away.
   * Stack order and the Live Photo pair are derived here because only the bar knows the selection.
   */
  const perform = (requested: BulkActionId) => {
    // With trash off, Delete is the confirmed permanent delete, from the button, a key or a tile.
    const id = requested === 'delete' && !byId.delete?.available ? 'delete-permanently' : requested;
    const action: BulkAction | undefined = byId[id];
    if (!action?.available) {
      return;
    }
    menuOpen = false;
    if (action.dialog || action.confirm) {
      dialog = id;
      dialogOpen = true;
      return;
    }
    if (id === 'add-to-library') {
      // FL-837: the person's own copies of someone else's items, with their own toasts. Only the items
      // the bar knows are someone else's are sent; the person's own are already in their library.
      void addToLibraryWithFeedback(foreignAssets(assets, context.currentUserId).map((asset) => asset.id));
      return;
    }
    if (id === 'send-copy') {
      // The one action the bar runs itself: the browser's share sheet, which changes nothing on the
      // server and has to start from this click (App.jsx:818-846 `sendCopy`).
      void sendCopiesWithFeedback(selectedIds);
      return;
    }
    if (id === 'unstack') {
      onAction(id, { stackIds: selectedStackIds(assets) });
      return;
    }
    if (id === 'link-live-photo') {
      const pair = livePhotoPair(assets);
      if (pair) {
        onAction(id, pair);
      }
      return;
    }
    if (id === 'stack') {
      onAction(id, { primaryId: assets[0]?.id });
      return;
    }
    if (id === 'remove-from-album' || id === 'set-album-cover') {
      if (context.albumId) {
        onAction(id, { albumId: context.albumId });
      }
      return;
    }
    if (id === 'remove-from-shared-link') {
      if (context.sharedLinkId) {
        onAction(id, { sharedLinkId: context.sharedLinkId });
      }
      return;
    }
    onAction(id);
  };

  const submitDialog = (id: BulkActionId, payload?: BulkPayload) => {
    dialog = null;
    dialogOpen = false;
    onDialogSettled?.(id, true);
    onAction(id, payload);
  };

  $effect(() => {
    if (dialogOpen || !dialog) {
      return;
    }
    const cancelled = dialog;
    dialog = null;
    untrack(() => onDialogSettled?.(cancelled, false));
  });

  const closeMenu = () => {
    menuOpen = false;
    (menuAt ? returnFocus : moreButton)?.focus();
  };

  /** A tile's right-click: the quick actions as a menu at the pointer. */
  export const openContextMenu = (x: number, y: number) => {
    returnFocus = document.activeElement as HTMLElement | null;
    menuAt = { x, y };
    menuOpen = true;
  };

  /** Editing works on one item, so a multiple selection's menu leaves the editors out. */
  const EDITING_ACTIONS = new Set(['quick-edit', 'studio']);
  let contextLeading = $derived(
    leading.filter((action) => !action.disabled && !(count > 1 && EDITING_ACTIONS.has(action.id))),
  );

  /** The context menu's own height (FL-2126), so it is moved only as far as it needs to be. */
  let contextHeight = $state(0);

  /** Opens down from the pointer, up when it only fits above it, and otherwise against the window's edge. */
  const contextPlacement = (at: { x: number; y: number }) => {
    const lowest = innerHeight - 8 - contextHeight;
    const up = at.y > lowest && at.y - contextHeight >= 8;
    return {
      up,
      left: `${Math.max(8, Math.min(at.x, innerWidth - 264))}px`,
      top: `${Math.max(8, up ? at.y - contextHeight : Math.min(at.y, lowest))}px`,
    };
  };

  const menuKeydown = (event: KeyboardEvent) => {
    const items = [...(menu?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const focusAt = (next: number) => items[((next % items.length) + items.length) % items.length]?.focus();
    switch (event.key) {
      case 'ArrowDown': {
        event.preventDefault();
        focusAt(index + 1);
        break;
      }
      case 'ArrowUp': {
        event.preventDefault();
        focusAt(index - 1);
        break;
      }
      case 'Home': {
        event.preventDefault();
        focusAt(0);
        break;
      }
      case 'End': {
        event.preventDefault();
        focusAt(items.length - 1);
        break;
      }
      case 'Escape': {
        event.preventDefault();
        event.stopPropagation();
        closeMenu();
        break;
      }
      case 'Tab': {
        menuOpen = false;
        break;
      }
    }
  };

  $effect(() => {
    if (!menuOpen) {
      return;
    }
    menu?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menu?.contains(target) && !moreButton?.contains(target)) {
        menuOpen = false;
      }
    };
    // A menu at the pointer stays where it was put, so scrolling the photos away from it closes it.
    const onScroll = (event: Event) => {
      if (menuAt && !menu?.contains(event.target as Node)) {
        menuOpen = false;
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('scroll', onScroll, true);
    };
  });

  /** Run an action as if chosen from the bar, for the library's keyboard shortcuts and tile actions. */
  export const performAction = (id: BulkActionId) => perform(id);
  /** Whether the selection allows this action now, so a caller can do something else when it does not. */
  export const canPerform = (id: BulkActionId) => !!byId[id]?.available;

  /** Escape closes the menu before it clears the selection, as the prototype does. */
  const handleEscape = () => (menuOpen ? closeMenu() : onClear());
  const deleteKey = () => perform(trash || locked ? 'delete-permanently' : 'delete');
  const guardShortcut = (action: () => void) => (event: KeyboardEvent) => {
    if (isTypingTarget(event.target) || document.querySelector(MODAL_SELECTOR)) {
      return;
    }
    event.preventDefault();
    action();
  };
</script>

<svelte:window
  use:shortcuts={open && !dialog && !batchOpen
    ? [
        { shortcut: { key: 'Escape' }, onShortcut: guardShortcut(handleEscape), preventDefault: false },
        { shortcut: { key: 'D', ctrl: true }, onShortcut: guardShortcut(onClear), preventDefault: false },
        { shortcut: { key: 'Delete' }, onShortcut: guardShortcut(deleteKey), preventDefault: false },
        { shortcut: { key: 'Backspace' }, onShortcut: guardShortcut(deleteKey), preventDefault: false },
      ]
    : []}
/>

<div
  class="selection-bar"
  class:is-open={open}
  role="region"
  aria-label={$t('frameleaf_selection_region')}
  inert={!open}
  bind:this={bar}
>
  <BulkOperationStatus
    {operations}
    onCancel={onCancelOperation}
    onRetry={onRetryOperation}
    onDismiss={onDismissOperation}
  />

  <div class="pill" class:is-compact={!named} bind:this={pill}>
    <div class="count" bind:this={countRow}>
      <span aria-live="polite">{$t('selected_count', { values: { count: shownCount } })}</span>
      {#if onSelectAllMatching && total !== null && total > count}
        <button type="button" class="text fl-control" onclick={onSelectAllMatching}>
          {$t('frameleaf_selection_select_all_matching', { values: { total } })}
        </button>
      {/if}
      {#if context.snapshot}
        <span class="snapshot">{$t('frameleaf_selection_snapshot')}</span>
      {/if}
      {#if undoLabel && onUndo}
        <button type="button" class="text fl-control" onclick={onUndo}>{$t('undo')}: {undoLabel}</button>
      {/if}
      <!-- T-20 (SelectionBar.jsx:204-212): reads "Deselect", named "Deselect all". -->
      <button
        type="button"
        class="clear fl-control"
        onclick={onClear}
        aria-label={$t('frameleaf_selection_deselect_all')}
        title={$t('frameleaf_selection_deselect_hint')}
      >
        <Icon icon={mdiClose} size="1.125rem" />
        <span>{$t('frameleaf_selection_deselect')}</span>
      </button>
    </div>

    <div class="actions" role="group" aria-label={$t('frameleaf_selection_actions')} bind:this={actionRow}>
      {#each primary as action (action.id)}
        {@const addTo = action.id === 'add-to-album' ? context.addTo : undefined}
        {@const label = addTo
          ? $t('frameleaf_album_suggestions_add_to', { values: { album: addTo.name } })
          : $t(action.labelKey)}
        <button
          type="button"
          class="action fl-control"
          class:is-danger={action.danger}
          class:icon-only={leading.length > 0}
          class:is-labelled={LABELLED.has(action.id)}
          title={label}
          aria-label={label}
          onclick={() => (addTo ? onAction(action.id, { albumId: addTo.id }) : perform(action.id))}
        >
          <Icon icon={icon(action.icon)} size="1.125rem" />
          <span class:album-name={!!addTo}>{label}</span>
        </button>
      {/each}
      {#if leading.length > 0 && primary.length > 0}
        <span class="divider" aria-hidden="true"></span>
      {/if}
      {#if showCreate}
        <button
          bind:this={createButton}
          type="button"
          class="action fl-control"
          class:icon-only={leading.length > 0}
          title={$t(createPhotos > 0 ? 'frameleaf_create_tool_title' : 'frameleaf_create_photos_only')}
          aria-label={$t('frameleaf_create_title')}
          aria-haspopup="menu"
          aria-expanded={createOpen}
          disabled={createPhotos === 0}
          data-testid="selection-create"
          onclick={() => (createOpen = !createOpen)}
        >
          <Icon icon={mdiCreationOutline} size="1.125rem" />
          <span>{$t('frameleaf_create_title')}</span>
        </button>
        {#if createOpen}
          <CreateSelectionMenu
            {assets}
            currentUserId={context.currentUserId}
            anchor={createButton}
            onClose={() => (createOpen = false)}
          />
        {/if}
      {/if}
      {#each leading as action (action.id)}
        <button
          type="button"
          class="action is-leading fl-control"
          title={action.disabled && action.disabledReason ? action.disabledReason : action.label}
          aria-label={action.label}
          aria-disabled={action.disabled && action.disabledReason ? 'true' : undefined}
          disabled={action.disabled && !action.disabledReason}
          data-testid="selection-leading-{action.id}"
          onclick={() => {
            if (!action.disabled) {
              action.onClick();
            }
          }}
        >
          <Icon icon={action.icon} size="1.125rem" />
          <span>{action.label}</span>
        </button>
      {/each}

      {#if menuGroups.length > 0}
        <div class="more">
          <button
            bind:this={moreButton}
            type="button"
            class="action fl-control"
            class:icon-only={leading.length > 0}
            title={$t('frameleaf_selection_more_actions')}
            aria-label={$t('frameleaf_selection_more_actions')}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? menuId : undefined}
            onclick={() => {
              menuAt = null;
              menuOpen = !menuOpen;
            }}
            onkeydown={(event) => {
              if (!(event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
                return;
              }

              event.preventDefault();
              menuAt = null;
              menuOpen = true;
            }}
          >
            <Icon icon={mdiDotsHorizontal} size="1.125rem" />
            <span>{$t('more')}</span>
          </button>

          {#if (menuOpen || menuLeaving) && !menuAt}
            <div
              bind:this={menu}
              id={menuId}
              class="menu fl-pop fl-origin-bottom-end"
              role="menu"
              tabindex="-1"
              inert={!menuOpen}
              aria-hidden={menuOpen ? undefined : 'true'}
              aria-label={$t('frameleaf_selection_more_actions')}
              onkeydown={menuKeydown}
            >
              {#if !context.sharedLinkId && !context.readOnly && !context.trash && !context.snapshot && !context.locked && batchIds.length > 0}
                <button
                  type="button"
                  role="menuitem"
                  tabindex="-1"
                  onclick={() => {
                    menuOpen = false;
                    batchOpen = true;
                  }}>{name('frameleaf_batch.title')}</button
                >
              {/if}
              {#each menuGroups as group (group.id)}
                <div role="group" aria-labelledby={`${menuId}-${group.id}`}>
                  <p class="menu-title" id={`${menuId}-${group.id}`}>{$t(group.titleKey)}</p>
                  {#each group.items as action (action.id)}
                    <button
                      type="button"
                      role="menuitem"
                      tabindex="-1"
                      class:is-danger={action.danger}
                      onclick={() => perform(action.id)}
                    >
                      <Icon icon={icon(action.icon)} size="1rem" />
                      {name(action.labelKey, action.labelValues && { values: action.labelValues })}
                    </button>
                  {/each}
                </div>
              {/each}
            </div>
          {/if}
        </div>
      {/if}
    </div>
  </div>
</div>

<!--
  A tile's right-click menu: outside the bar, whose frosted capsule and slide-in would otherwise
  hold a fixed menu inside them. A quick list: the page's actions that apply now (no editors for a
  multiple selection), the bar's own buttons without "Send a copy…", then the edits, Lock, Archive,
  Stack and the album's commands (contextBulkActions), Delete last; everything else stays under More.
-->
{#if menuAt && (menuOpen || menuLeaving)}
  {@const place = contextPlacement(menuAt)}
  <div
    bind:this={menu}
    bind:offsetHeight={contextHeight}
    id={menuId}
    class="menu is-context fl-pop"
    class:fl-origin-bottom-start={place.up}
    style:left={place.left}
    style:top={place.top}
    role="menu"
    tabindex="-1"
    inert={!menuOpen}
    aria-hidden={menuOpen ? undefined : 'true'}
    aria-label={$t('frameleaf_selection_actions')}
    data-testid="selection-context-menu"
    onkeydown={menuKeydown}
    oncontextmenu={(event) => event.preventDefault()}
  >
    {#each contextLeading as action (action.id)}
      <button
        type="button"
        role="menuitem"
        tabindex="-1"
        onclick={() => {
          menuOpen = false;
          action.onClick();
        }}
      >
        <Icon icon={action.icon} size="1rem" />
        {$headingName(action.label)}
      </button>
    {/each}
    {#each contextActions as action (action.id)}
      <button
        type="button"
        role="menuitem"
        tabindex="-1"
        class:is-danger={action.danger}
        onclick={() => perform(action.id)}
      >
        <Icon icon={icon(action.icon)} size="1rem" />
        {name(action.labelKey, action.labelValues && { values: action.labelValues })}
      </button>
    {/each}
  </div>
{/if}

<Dialog bind:open={batchOpen} title={name('frameleaf_batch.title')} closeLabel={$t('close')} size="wide">
  {#if batchOpen}
    {#if batchLeftOut > 0}
      <p role="status">{$t('frameleaf_preservation_verify_locked_excluded', { values: { count: batchLeftOut } })}</p>
    {/if}
    <DevelopBatchPanel assetIds={batchIds} />
  {/if}
  <p><a href={withBase('/develop-batches')}>{$t('frameleaf_batch.manage')}</a></p>
</Dialog>

{#if dialog === 'change-date'}
  <BulkDateDialog
    {count}
    assets={assets.length === count ? assets : []}
    {resolveCaptureTimes}
    bind:open={dialogOpen}
    onSubmit={(payload) => submitDialog('change-date', payload)}
  />
{:else if dialog === 'fix-dates'}
  <!-- FL-943: the Date & Time Doctor's preview; Change date is one click away for a date to set outright. -->
  <DateFixDialog
    {count}
    ids={[...selectedIds]}
    bind:open={dialogOpen}
    onSubmit={(payload) => submitDialog('fix-dates', payload)}
    onChangeDate={() => {
      dialog = 'change-date';
      dialogOpen = true;
    }}
  />
{:else if dialog === 'change-description'}
  <BulkDescriptionDialog
    {count}
    bind:open={dialogOpen}
    onSubmit={(payload) => submitDialog('change-description', payload)}
  />
{:else if dialog === 'change-credits'}
  <BulkCreditsDialog {count} bind:open={dialogOpen} onSubmit={(payload) => submitDialog('change-credits', payload)} />
{:else if dialog === 'change-location'}
  {#await import('$lib/components/frameleaf/BulkLocationDialog.svelte') then { default: BulkLocationDialog }}
    <BulkLocationDialog
      {count}
      bind:open={dialogOpen}
      onSubmit={(payload) => submitDialog('change-location', payload)}
    />
  {/await}
{:else if dialog === 'tag'}
  <BulkTagDialog
    {count}
    options={tagOptions}
    bind:open={dialogOpen}
    onSubmit={(payload) => submitDialog('tag', payload)}
  />
{:else if dialog === 'add-to-album'}
  {#await import('$lib/components/frameleaf/BulkAlbumDialog.svelte') then { default: BulkAlbumDialog }}
    <BulkAlbumDialog {count} bind:open={dialogOpen} onSubmit={(payload) => submitDialog('add-to-album', payload)} />
  {/await}
{:else if dialog === 'move-to-album' && context.albumId}
  {#await import('$lib/components/frameleaf/BulkAlbumDialog.svelte') then { default: BulkAlbumDialog }}
    <BulkAlbumDialog
      {count}
      moveFrom={context.albumId}
      bind:open={dialogOpen}
      onSubmit={(payload) => submitDialog('move-to-album', payload)}
    />
  {/await}
{:else if dialog === 'delete-permanently'}
  <ConfirmDialog
    title={$t('frameleaf_bulk_delete_permanently')}
    prompt={$t('frameleaf_bulk_delete_permanently_confirm', { values: { count } })}
    confirmText={$t('frameleaf_bulk_delete_permanently')}
    danger
    bind:open={dialogOpen}
    onConfirm={() => submitDialog('delete-permanently')}
  />
{:else if dialog === 'export-preservation'}
  <!--
    FL-74: the Preservation export workflow (CommandCenter.jsx `preservation`, settings-catalog.mjs
    "Originals & preservation") opened on this selection. The dialog starts its own durable job, so
    nothing is dispatched to the bulk runner; only the viewer's own items are sent.
  -->
  {#await import('$lib/components/frameleaf/PreservationExportDialog.svelte') then { default: PreservationExportDialog }}
    <PreservationExportDialog
      bind:open={dialogOpen}
      selection={selectionForPreservation(selectedIds, assets, context.currentUserId)}
      includeLockedDefault={locked}
      onCreated={() => {
        dialog = null;
        dialogOpen = false;
        onDialogSettled?.('export-preservation', true);
        toastManager.info($t('frameleaf_preservation_export_started'));
      }}
    />
  {/await}
{:else if dialog === 'repair-colourise'}
  <!-- FL-955: the sheet starts its own background jobs, so nothing is dispatched to the bulk runner. -->
  {#await import('$lib/components/frameleaf/RestorationBatchDialog.svelte') then { default: RestorationBatchDialog }}
    <RestorationBatchDialog
      assetIds={assets.length === count
        ? assets
            .filter((asset) => !asset.isVideo && (!context.currentUserId || asset.ownerId === context.currentUserId))
            .map((asset) => asset.id)
        : [...selectedIds]}
      bind:open={dialogOpen}
      onStarted={() => onDialogSettled?.('repair-colourise', true)}
    />
  {/await}
{:else if dialog === 'create-shared-link'}
  <!-- The form creates the link itself, so nothing is dispatched to the bulk runner. -->
  <SharedLinkForm
    bind:open={dialogOpen}
    target={{
      type: SharedLinkType.Individual,
      assetIds: [...selectedIds],
      name: $t('frameleaf_sharing.individual_items', { values: { count } }),
    }}
  />
{/if}

<style>
  /*
   * apple-style.css "#1 one toolbar": a frosted capsule centred over the library photos, between
   * the rail and the inspector (--fl-left / --fl-right, published by LibraryView).
   */
  .selection-bar {
    position: fixed;
    inset-block-end: max(18px, var(--fl-safe-bottom));
    inset-inline: calc(var(--fl-left, 0px) + 12px) calc(var(--fl-right, 0px) + 12px);
    z-index: 30;
    display: grid;
    justify-items: center;
    gap: 0.5rem;
    pointer-events: none;
    opacity: 0;
    translate: 0 12px;
    transition:
      opacity var(--fl-duration-fade) var(--fl-ease),
      translate var(--fl-duration-dock) var(--fl-spring);
  }
  .selection-bar.is-open {
    opacity: 1;
    translate: none;
  }
  .selection-bar.is-open > :global(*) {
    pointer-events: auto;
  }
  @media (prefers-reduced-motion: reduce) {
    .selection-bar {
      translate: none;
      transition: opacity var(--fl-duration-reduced) var(--fl-ease) !important;
    }
  }
  .pill {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.75rem;
    max-inline-size: 100%;
    min-block-size: 52px;
    color: var(--fl-text);
    background: var(--fl-material);
    -webkit-backdrop-filter: var(--fl-material-blur);
    backdrop-filter: var(--fl-material-blur);
    border: 1px solid var(--fl-material-edge);
    border-radius: var(--fl-radius-capsule);
    box-shadow: var(--fl-shadow-3);
    padding: var(--fl-space-2) var(--fl-space-3) var(--fl-space-2) var(--fl-space-5);
    font-size: 0.875rem;
  }
  @media (prefers-contrast: more), (prefers-reduced-transparency: reduce) {
    .pill {
      -webkit-backdrop-filter: none;
      backdrop-filter: none;
    }
  }
  .divider {
    align-self: stretch;
    width: 1px;
    margin: var(--fl-space-1);
    background: var(--fl-material-edge);
  }
  /* Prototype `.sb-action` (selection-bar.css): every action on the capsule is a pill. */
  .action {
    border-radius: var(--fl-radius-pill);
  }
  .action span {
    white-space: nowrap;
  }
  .action.icon-only {
    padding-inline: var(--fl-space-2);
  }
  .action.icon-only span {
    display: none;
  }
  /* A disabled action that says why stays focusable and hoverable so its reason can be read. */
  .action[aria-disabled='true'] {
    opacity: 0.4;
    cursor: default;
  }
  .action[aria-disabled='true']:hover {
    background: transparent;
  }
  /*
   * FL-1391 B2 (review-1110.css): Add to album and Share link carry their names beside a page's
   * own tools, which are named too. Where the capsule does not fit on one line (`named`), every
   * action is an icon, named in its tooltip. Phones keep their own layout below.
   */
  .action.icon-only.is-labelled {
    padding-inline: 0.6rem;
  }
  .action.icon-only.is-labelled span {
    display: inline;
  }
  .action span.album-name {
    max-width: 14rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  @media (min-width: 701px) {
    .pill.is-compact .action {
      padding-inline: var(--fl-space-2);
    }
    .pill.is-compact .action.is-leading {
      padding-inline: var(--fl-space-3);
    }
    .pill.is-compact .action span {
      display: none;
    }
  }
  .action:disabled {
    opacity: 0.4;
    cursor: default;
  }
  /* Prototype `.sb-count`: a hairline after Deselect sets the count apart from the actions. */
  .count {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding-inline-end: var(--fl-space-3);
    border-inline-end: 1px solid var(--fl-material-edge);
    color: var(--fl-text);
    font-weight: 600;
  }
  /* Only the count is semibold (`.sb-count > span:first-child`); its text buttons are not. */
  .count button {
    font-weight: 400;
  }
  .snapshot {
    color: var(--fl-muted);
    font-weight: 400;
    font-size: 0.75rem;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.25rem;
  }
  /* Prototype `.sb-pill`, `.sb-count` and `.sb-actions` (selection-bar.css): 13px type and its
     tighter gaps, so the named actions fit the photo area of a 1440px window. Phones keep their own
     sizes below. */
  @media (min-width: 701px) {
    .pill {
      gap: var(--fl-space-2);
      padding: var(--fl-space-2) var(--fl-space-2) var(--fl-space-2) var(--fl-space-4);
      font-size: 13px;
    }
    .count {
      gap: var(--fl-space-1);
    }
    .actions {
      gap: var(--fl-space-half);
    }
    .menu {
      font-size: 0.875rem;
    }
  }
  button {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    background: transparent;
    color: var(--fl-text);
    border: 1px solid transparent;
    border-radius: var(--fl-radius-control);
    padding: 0 0.6rem;
    font: inherit;
  }
  button:hover {
    background: var(--fl-raised);
  }
  /* Prototype `.sb-text` / `.sb-clear`: quiet text buttons that brighten on hover. */
  .text {
    color: var(--fl-muted);
    padding-inline: var(--fl-space-2);
  }
  .clear {
    color: var(--fl-muted);
  }
  .text:hover,
  .clear:hover {
    color: var(--fl-text);
  }
  .is-danger {
    color: var(--fl-danger);
  }
  /* On the capsule a destructive action turns red only on hover (prototype `.sb-action.is-danger`). */
  .action.is-danger {
    color: var(--fl-text);
  }
  .action.is-danger:hover {
    color: var(--fl-danger);
  }
  .more {
    position: relative;
  }
  .menu {
    position: absolute;
    /* Clear of the capsule it hangs over (prototype `.sb-menu`, 10px). */
    inset-block-end: calc(100% + var(--fl-space-3));
    inset-inline-end: 0;
    min-inline-size: 15rem;
    /* All of the window above the bar, so nothing is cut off until the window is shorter than the menu. */
    max-block-size: calc(100dvh - 10rem);
    overflow: auto;
    /* Solid, not frosted: it hangs inside the frosted capsule, which leaves it nothing to blur. */
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    box-shadow: var(--fl-shadow-2);
    padding: 0.35rem;
  }
  .menu.is-context {
    position: fixed;
    inset-block-end: auto;
    inset-inline-end: auto;
    z-index: 40;
    inline-size: 16rem;
    max-block-size: calc(100dvh - 16px);
  }
  .menu button {
    inline-size: 100%;
    justify-content: flex-start;
  }
  .menu-title {
    /* Nearer the group it names than the group before it. */
    margin: var(--fl-space-3) 0 var(--fl-space-1);
    padding-inline: 0.6rem;
    color: var(--fl-muted);
    font-size: 0.75rem;
  }
  /* Phones: the bar spans the screen just above the tab bar, labels drop to icons. */
  @media (max-width: 700px) {
    .selection-bar {
      inset-inline: 12px;
      inset-block-end: calc(max(10px, var(--fl-safe-bottom)) + 74px);
      /* The capsule keeps to the screen; its action row scrolls instead of widening it. */
      grid-template-columns: minmax(0, 1fr);
    }
    .pill {
      inline-size: 100%;
      min-inline-size: 0;
      justify-content: space-between;
      row-gap: var(--fl-space-1);
      padding-inline-start: var(--fl-space-3);
    }
    .actions {
      flex: 1 1 100%;
      flex-wrap: nowrap;
      justify-content: space-between;
      min-inline-size: 0;
      overflow-x: auto;
    }
    /* No tooltips on touch: each action carries a short name under its icon. */
    .actions .action,
    .actions .action.icon-only {
      flex: 0 0 auto;
      flex-direction: column;
      justify-content: center;
      gap: var(--fl-space-half);
      min-inline-size: 3.5rem;
      padding: var(--fl-space-1) var(--fl-space-2);
      /* Icon over name: a pill would stretch into an oval, so the stacked buttons keep the control radius. */
      border-radius: var(--fl-radius-control);
    }
    .actions .action span,
    .actions .action.icon-only span {
      display: block;
      max-inline-size: 5rem;
      overflow: hidden;
      font-size: var(--fl-font-micro);
      font-weight: 500;
      text-overflow: ellipsis;
    }
    .divider {
      display: none;
    }
    .count {
      padding-inline-end: 0;
      border-inline-end: 0;
    }
  }
</style>
