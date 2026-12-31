<script lang="ts">
  import { appPath } from '$lib/utils/base-path';
  import { invalidateAll } from '$app/navigation';
  import { page } from '$app/state';
  import { clickOutside } from '$lib/actions/click-outside';
  import AccountMenu from '$lib/components/frameleaf/AccountMenu.svelte';
  import LockedUnlockDialog from '$lib/components/frameleaf/LockedUnlockDialog.svelte';
  import { clearLocksRevealed, markLocksRevealed } from '$lib/components/timeline/lock-reveal';
  import ActivityIndicator from '$lib/components/frameleaf/ActivityIndicator.svelte';
  import FrameleafLogo from '$lib/components/frameleaf/Logo.svelte';
  import UploadMenuButton from '$lib/components/frameleaf/UploadMenuButton.svelte';
  import SearchEntry from '$lib/components/frameleaf/SearchEntry.svelte';
  import TabBar from '$lib/components/frameleaf/TabBar.svelte';
  import SkipLink from '$lib/elements/SkipLink.svelte';
  import { boards2 } from '$lib/frameleaf/boards2.svelte';
  import { helpPanel } from '$lib/frameleaf/help-panel.svelte';
  import { libraryUploadScope } from '$lib/frameleaf/search-context';
  import {
    buildPrimaryDestinations,
    currentPrimaryDestination,
    isDestinationCurrent,
    type PrimaryDestinationId,
    topNavOptionsFromPreferences,
  } from '$lib/frameleaf/navigation';
  import { look } from '$lib/frameleaf/look.svelte';
  import { sessionAccess, trackSessionModals } from '$lib/frameleaf/session-access.svelte';
  import { requestSessionLock } from '$lib/frameleaf/session-lock';
  import '$lib/frameleaf/tokens.css';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { serverLogo } from '$lib/frameleaf/server-logo';
  import { Route } from '$lib/route';
  import { mediaQueryManager } from '$lib/stores/media-query-manager.svelte';
  import { notificationManager } from '$lib/stores/notification-manager.svelte';
  import { sidebarStore } from '$lib/stores/sidebar.svelte';
  import { handlePromiseError } from '$lib/utils';
  import { readAuthStatus } from '$lib/utils/auth-status-read';
  import { isAlbumsRoute, isLockedFolderRoute } from '$lib/utils/navigation';
  import { LibraryScope, type LookFeature, LookWorkspace, type AlbumResponseDto } from '@frameleaf/sdk';
  import { Icon, IconButton, modalManager, Theme as AppTheme, themeManager } from '@frameleaf/ui';
  import {
    mdiBellOutline,
    mdiHelpCircleOutline,
    mdiLockOpenVariantOutline,
    mdiLockOutline,
    mdiMenu,
    mdiMoonWaningCrescent,
    mdiWhiteBalanceSunny,
  } from '@mdi/js';
  import { onMount, untrack } from 'svelte';
  import { t } from 'svelte-i18n';
  import { MediaQuery } from 'svelte/reactivity';

  trackSessionModals(modalManager);

  const WORKSPACES: Partial<Record<PrimaryDestinationId, LookWorkspace>> = {
    pro: LookWorkspace.Boards,
    studio: LookWorkspace.Studio,
    clients: LookWorkspace.Clients,
  };

  /**
   * Frameleaf top bar (FL-30), ported from the prototype's `App.jsx` header.
   *
   * In the prototype's order: the brand, the Library / Studio / Activity switcher, one search
   * entry, Upload, the activity indicator, Notifications, the Locked toggle as an icon, the theme
   * toggle and the account menu. The switcher's items are text only and the current one carries
   * the accent underline. On phones the bar is a fixed two-row grid: the brand and the controls
   * on the first row, the switcher on the second, and the activity indicator hidden.
   *
   * September 24 (apple-style.css "#3 materials", "#9 edge-to-edge", "top bar", "#7 phone tab
   * bar"): the bar is frosted and keeps clear of the notch; the search field sits in the true centre
   * only where the sections and the buttons both fit beside it (from 1440px, so five sections fit),
   * and otherwise sits in the row between them; on phones (≤700px) the bar has no search field, because the tab bar owns
   * Search, and the brand shows the Frameleaf symbol only while keeping "Frameleaf" as its name.
   *
   * Every control drives an existing production service: the Locked toggle is the elevated
   * session, Upload is the upload manager's file dialog, Notifications is the notification
   * manager, and the switcher's destinations come from `navigation.ts`.
   */

  type Props = {
    onUploadClick?: () => void;
    noBorder?: boolean;
    /**
     * The page shows the library rail, so the phone menu button has something to open. Studio
     * has no rail, as in the prototype, and passes false rather than leave a button that does
     * nothing.
     */
    hasRail?: boolean;
  };

  let { onUploadClick, noBorder = false, hasRail = true }: Props = $props();

  const primaryDestinations = $derived(
    buildPrimaryDestinations(
      topNavOptionsFromPreferences(authManager.authenticated ? authManager.preferences : undefined),
    ),
  );
  /**
   * Frameleaf 2.0 (FL-2481): the menu is Library and what the account put in the top bar, and goes when that is
   * Library alone. Boards, Studio and Clients can join it once they have been opened.
   */
  const shell = $derived(look.shell);
  const navDestinations = $derived.by(() => {
    if (!shell) {
      return primaryDestinations.map((item) => ({ ...item, current: currentPrimary === item.id }));
    }
    const { bar } = shell.look2Places;
    if (bar.length === 0) {
      return [];
    }
    const pages = bar.map((item) => ({
      ...item,
      current: item.id === 'boards' ? currentPrimary === 'pro' : isDestinationCurrent(new URL(page.url.href), item),
    }));
    const library = primaryDestinations.find(({ id }) => id === 'library')!;
    return [{ ...library, current: currentPrimary === 'library' && pages.every(({ current }) => !current) }, ...pages];
  });
  $effect(() => {
    const workspace = currentPrimary && WORKSPACES[currentPrimary];
    if (shell && workspace) {
      untrack(() => look.noteUsed(workspace));
    }
  });
  /** apple-style.css: phones show the Frameleaf symbol only. */
  const phone = new MediaQuery('max-width: 700px');
  const proContext = $derived(
    libraryUploadScope(new URL(page.url.href), (page.data as { album?: AlbumResponseDto } | undefined)?.album) ===
      LibraryScope.Design,
  );
  const currentPrimary = $derived(currentPrimaryDestination(appPath(page.url.pathname), proContext));

  let showNotifications = $state(false);
  let bellButton = $state<HTMLButtonElement>();

  /** Close the panel; from the keyboard (Escape, its close button) focus goes back to the bell. */
  const closeNotifications = (returnFocus = false) => {
    showNotifications = false;
    if (returnFocus) {
      bellButton?.focus();
    }
  };
  let isElevated = $state(false);
  let isSessionLoading = $state(true);
  let sessionRevision = 0;
  let lockFlight: Promise<void> | undefined;
  // FL-34: views that reveal the owner's marks to an unlocked session read it from here
  $effect(() => {
    sessionAccess.isElevated = isElevated;
    sessionAccess.isSessionLoading = isSessionLoading;
  });

  const unreadCount = $derived(notificationManager.notifications.length);
  // The bell is for notifications only ("Notifications, 3 unread"). Work in progress has one
  // indicator in the bar, the activity ring beside it, so the two can never show different counts.
  // The panel lists notifications only (SHELL-P1); running work is on the Activity page.
  const bellLabel = $derived(
    unreadCount > 0
      ? $t('frameleaf_notifications_bell_unread', { values: { count: unreadCount } })
      : $t('notifications'),
  );
  const appTheme = $derived(themeManager.value === AppTheme.Dark ? 'dark' : 'light');
  // The prototype's theme control is always present and names the theme it switches to.
  const themeLabel = $derived(appTheme === 'dark' ? $t('light_theme') : $t('dark_theme'));
  // The prototype's Locked control: "Unlock Locked content" / "Hide Locked content", with the state
  // spelled out as Locked / Revealed beside the icon (LockedContent.jsx).
  const lockedLabel = $derived(
    isElevated ? $t('frameleaf_locked_hide_content') : $t('frameleaf_locked_unlock_content'),
  );
  let unlockDialogOpen = $state(false);
  // Matches the drag-and-drop overlay's own defaults (FL-45): uploads made from an album
  // page join that album, and uploads made from the Locked area stay locked.
  const pageAlbumId = $derived(isAlbumsRoute(page.route?.id) ? page.params.albumId : undefined);
  /** 2.0: a collection the person may only look at takes nothing, so uploads go to their own Boards. */
  const viewOnly = $derived(boards2.parts?.viewOnly(pageAlbumId));
  const uploadAlbumId = $derived(viewOnly ? undefined : pageAlbumId);
  const uploadIsLocked = $derived(isLockedFolderRoute(page.route?.id));

  onMount(() => {
    void refreshNotifications();
    sessionAccess.retryLock = requestSessionLock;
    sessionAccess.toggleSession = toggleSession;
    if (sessionAccess.lockPending) {
      void lockSession();
    } else {
      void refreshAuthStatus('recent');
    }

    const stopEvents = eventManager.on({
      SessionLocked: () => (isElevated = false),
      SessionAccessChanged: ({ isElevated: elevated }) => (isElevated = elevated && !sessionAccess.lockPending),
    });

    // FL-83: a hidden tab conceals only its own content (the root shield does that); the server
    // lock is explicit or the server's idle timeout. Coming back re-reads the session, and a lock
    // that is still pending (for example after going offline) is retried.
    const onVisibilityChange = () => {
      if (sessionAccess.lockPending) {
        handlePromiseError(lockSession());
      } else if (!document.hidden && !lockFlight) {
        void refreshAuthStatus();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    addEventListener('online', onVisibilityChange);

    return () => {
      stopEvents();
      if (sessionAccess.toggleSession === toggleSession) {
        sessionAccess.toggleSession = undefined;
      }
      document.removeEventListener('visibilitychange', onVisibilityChange);
      removeEventListener('online', onVisibilityChange);
    };
  });

  const refreshNotifications = async () => {
    try {
      await notificationManager.load();
    } catch (error) {
      console.error('Failed to load notifications on mount', error);
    }
  };

  // FL-647: opening a page shares the status the privacy guard just read instead of asking again
  const refreshAuthStatus = async (mode: 'passive' | 'recent' = 'passive') => {
    const revision = sessionRevision;
    const privacyRevision = sessionAccess.revision;
    isSessionLoading = true;
    try {
      const { status } = await readAuthStatus(mode);
      if (revision === sessionRevision && privacyRevision === sessionAccess.revision && !sessionAccess.lockPending) {
        isElevated = status.isElevated;
      }
    } catch (error) {
      console.error('Failed to load elevated session status', error);
    } finally {
      isSessionLoading = false;
    }
  };

  // Unlocking happens in place (the prototype's PIN dialog on the control); the PIN prompt route
  // stays for deep links that need an elevated session before they can render.
  const unlockSession = () => {
    unlockDialogOpen = true;
  };

  const onUnlocked = async () => {
    sessionRevision++;
    if (sessionAccess.lockPending) {
      await lockSession();
      return;
    }
    isElevated = true;
    // What the PIN reveals sharpens into view (AssetTile); the window restarts once the pages have
    // reloaded, since that is when the revealed items are drawn.
    markLocksRevealed();
    eventManager.emit('SessionAccessChanged', { isElevated: true });
    await invalidateAll();
    if (isElevated) {
      markLocksRevealed();
    }
  };

  const lockSession = (): Promise<void> => {
    if (lockFlight) {
      return lockFlight;
    }
    sessionRevision++;
    isElevated = false;
    clearLocksRevealed();
    isSessionLoading = true;
    unlockDialogOpen = false;
    lockFlight = requestSessionLock().finally(() => {
      isSessionLoading = false;
      lockFlight = undefined;
    });
    return lockFlight;
  };

  const toggleSession = () => {
    if (isSessionLoading) {
      return;
    }

    if (isElevated) {
      handlePromiseError(lockSession());
    } else {
      unlockSession();
    }
  };
</script>

<header
  id="dashboard-navbar"
  class="frameleaf fl-topbar fl-material h-(--fl-topbar-height) w-dvw text-sm max-md:h-(--fl-topbar-height-phone)"
  class:fl-no-border={noBorder}
  data-theme={appTheme}
>
  <SkipLink text={$t('skip_to_content')} />
  <!-- FL-2031: while the library is being moved, everyone is told why uploads and changes are refused. -->
  {#if authManager.authenticated}
    {#await import('$lib/components/frameleaf/LibraryMoveBar.svelte') then { default: LibraryMoveBar }}
      <LibraryMoveBar />
    {/await}
  {/if}
  <!-- FL-1146: after an Immich import, the setup bar sits above the bar's row and adds to its height. Only
       administrators see it, so only they load it. -->
  {#if authManager.user?.isAdmin}
    {#await import('$lib/components/frameleaf/SetupBar.svelte') then { default: SetupBar }}
      <SetupBar />
    {/await}
    <!-- FL-1409: the same row during any other large import (an external-library scan, a large upload). -->
    {#await import('$lib/components/frameleaf/ImportBar.svelte') then { default: ImportBar }}
      <ImportBar />
    {/await}
  {/if}
  <div class="fl-topbar-grid">
    <!-- Brand and workspaces share the bar's leading track; on phones they sit in the grid directly. -->
    <div class="fl-topbar-start">
      <div class="fl-topbar-lead">
        {#if hasRail}
          <!-- The id matches `menuButtonId` exported by NavigationBar.svelte, which the
             sidebar focuses when it closes. It is repeated rather than imported so the
             two shells never import each other. -->
          <IconButton
            id="top-menu-button"
            shape="round"
            color="secondary"
            variant="ghost"
            size="medium"
            aria-label={$t('main_menu')}
            title={sidebarStore.isOpen ? '' : undefined}
            icon={mdiMenu}
            onclick={() => sidebarStore.toggle()}
            onmousedown={(event: MouseEvent) => {
              if (sidebarStore.isOpen) {
                // Stop the event reaching the sidebar's click-outside handler.
                event.stopPropagation();
              }
            }}
            class="sidebar:hidden"
          />
        {/if}
        <!-- App.jsx `.brand`: the button is named "Frameleaf" whatever it shows. -->
        <a
          class="fl-topbar-brand"
          data-sveltekit-preload-data="hover"
          href={Route.photos()}
          aria-label={$t('frameleaf_brand_name')}
        >
          {#if shell && !serverLogo()}
            <shell.Look2Logo />
          {:else}
            <FrameleafLogo
              variant={mediaQueryManager.isFullSidebar && !phone.current ? 'inline' : 'icon'}
              theme={appTheme}
              decorative
              custom={serverLogo()}
              class="h-8"
            />
          {/if}
        </a>
      </div>

      <!-- The prototype's `.primary-nav`: the workspaces, text only, in this order. -->
      {#if navDestinations.length > 0}
        <nav class="fl-primary-nav" aria-label={$t('frameleaf_primary_navigation')}>
          {#each navDestinations as destination (destination.id)}
            <a
              href={destination.href}
              data-sveltekit-preload-data="hover"
              class:fl-current={destination.current}
              aria-current={destination.current ? 'page' : undefined}
              {...shell && destination.id !== 'library'
                ? shell.look2Places.pageAttrs(destination.id as LookFeature, false)
                : {}}
              data-fixed={shell && destination.id === 'library' ? 'library' : undefined}
            >
              {$t(destination.labelKey)}
            </a>
          {/each}
        </nav>
      {/if}
    </div>

    <!--
      FL-49: exactly one search entry for the whole library, at every width. It opens the
      Frameleaf search dialog, which now carries the filter panel that the separate
      search-options modal used to hold. Mounting it once also means one set of keyboard
      shortcuts: a second instance would open the dialog twice.
    -->
    <div class="fl-topbar-search">
      {#if featureFlagsManager.value.search || proContext}
        <SearchEntry onToggleLocked={toggleSession} />
      {/if}
    </div>

    <section class="fl-topbar-actions">
      {#if onUploadClick}
        <UploadMenuButton
          libraryScope={proContext ? LibraryScope.Design : undefined}
          defaultAlbumId={uploadAlbumId}
          isLockedAssets={uploadIsLocked}
          note={viewOnly && $t(viewOnly)}
        />
      {/if}

      <!-- The one "work in progress" indicator, at every width; on phones it is the ring alone. -->
      {#if shell}
        <shell.WorkRing />
      {:else}
        <ActivityIndicator />
      {/if}

      <!-- FL-489: help for this screen, every help article and Ask Frameleaf (frameleaf-prototype #5). -->
      {#if !shell}
        <button
          type="button"
          class="fl-topbar-button fl-help-button"
          onclick={() => (helpPanel.open = true)}
          title={$t('frameleaf_help_panel_open')}
          aria-label={$t('frameleaf_help_panel_open')}
          aria-haspopup="dialog"
          aria-expanded={helpPanel.open}
          data-testid="help-button"
        >
          <Icon icon={mdiHelpCircleOutline} size="20" aria-hidden="true" />
        </button>
      {/if}
      {#if helpPanel.open}
        <!-- Loaded on first use: the panel, its Markdown renderer and sanitizer stay out of every page's bundle (FL-139). -->
        {#await import('$lib/components/frameleaf/HelpPalette.svelte') then { default: HelpPalette }}
          <HelpPalette onClose={() => (helpPanel.open = false)} />
        {/await}
      {/if}

      {#if shell}
        <shell.Bell />
      {:else}
        <div
          use:clickOutside={{
            onOutclick: () => closeNotifications(),
            onEscape: () => closeNotifications(true),
          }}
        >
          <!-- The prototype's NotificationsBell (SystemPanels.jsx): outline bell, unread count capped at 9+. -->
          <button
            bind:this={bellButton}
            type="button"
            class="fl-notif-bell"
            aria-label={bellLabel}
            aria-haspopup="dialog"
            aria-expanded={showNotifications}
            onclick={() => (showNotifications = !showNotifications)}
          >
            <Icon icon={mdiBellOutline} size="20" aria-hidden="true" />
            {#if unreadCount > 0}
              <span class="fl-notif-count" aria-hidden="true">{unreadCount > 9 ? '9+' : unreadCount}</span>
            {/if}
          </button>

          {#if showNotifications}
            <!-- Anchored to the bar's bottom edge, whatever height the bar has at this width. Loaded on first use. -->
            {#await import('$lib/components/shared-components/navigation-bar/NotificationPanel.svelte') then { default: NotificationPanel }}
              <div class="fl-notifications-panel">
                <NotificationPanel onClose={() => closeNotifications(true)} onNavigate={() => closeNotifications()} />
              </div>
            {:catch}
              <!-- Offline, or an update replaced the file while this tab was open. -->
              <div class="fl-notifications-panel">
                <p class="fl-notifications-failed" role="alert">{$t('frameleaf_explore_section_failed')}</p>
              </div>
            {/await}
          {/if}
        </div>
      {/if}

      <!-- 2.0: Help and Locked are in the account menu, so the bar keeps to what is used every day. -->
      {#if !shell}
        <div class="fl-locked-control" class:is-revealed={isElevated}>
          <button
            type="button"
            class="fl-locked-toggle"
            disabled={isSessionLoading}
            onclick={toggleSession}
            title={lockedLabel}
            aria-label={lockedLabel}
          >
            <Icon icon={isElevated ? mdiLockOpenVariantOutline : mdiLockOutline} size="18" aria-hidden="true" />
            <span class="fl-locked-state"
              >{isElevated ? $t('frameleaf_locked_revealed_short') : $t('frameleaf_locked')}</span
            >
          </button>
          <!-- SHELL-P6 (styles.css "Topbar: Locked becomes an icon-only control"): no "Open Locked"
             chevron here; the account menu and the rail carry it. -->
        </div>
      {/if}

      <!-- The prototype's theme Button (App.jsx): a bordered `.button`, 36px square in the bar. On a
           desktop it lives in the account menu instead (approved design, 2026-11-04); phones keep it here. -->
      {#if !shell}
        <button
          type="button"
          class="fl-topbar-button fl-topbar-theme"
          onclick={() => themeManager.toggle()}
          title={themeLabel}
          aria-label={themeLabel}
        >
          <Icon
            icon={appTheme === 'dark' ? mdiWhiteBalanceSunny : mdiMoonWaningCrescent}
            size="20"
            aria-hidden="true"
          />
        </button>
      {/if}

      <AccountMenu
        {isElevated}
        {isSessionLoading}
        onUnlock={unlockSession}
        onLock={() => handlePromiseError(lockSession())}
      />
    </section>
  </div>
</header>

<!-- Outside the frosted bar: a backdrop filter would make the bar the fixed tab bar's containing block. -->
{#if hasRail}
  <TabBar theme={appTheme} />
{/if}

<LockedUnlockDialog bind:open={unlockDialogOpen} onUnlocked={() => handlePromiseError(onUnlocked())} />

<style>
  /*
   * The prototype's `.topbar` (styles.css): 56px tall, the brand, then the switcher, then search
   * pushed toward the controls and capped at 480px. Below Tailwind's `md` the bar becomes the
   * prototype's phone grid.
   */
  /* apple-style.css "#3 materials": the bar is frosted, with a hairline edge. */
  .fl-topbar {
    position: relative;
    z-index: 20;
    background: var(--fl-material);
    border-bottom: 1px solid var(--fl-material-edge);
    /* "#9 edge-to-edge": --fl-topbar-height already includes the top inset (app.css). */
    padding-top: var(--fl-safe-top);
  }
  .fl-no-border {
    border-bottom: 0;
  }
  /*
   * One row: brand and workspaces, search, actions (apple-style.css "top bar", changed so five
   * sections fit). The search field sits beside the buttons, as the prototype's does, and is what
   * gives way first, down to its magnifier; only after that do the sections scroll sideways. Nothing in the bar can run under anything else.
   */
  .fl-topbar-grid {
    display: flex;
    align-items: center;
    column-gap: 1.125rem;
    height: calc(
      100% - var(--fl-setup-bar-height, 0px) - var(--fl-import-bar-height, 0px) - var(--fl-move-bar-height, 0px)
    );
    padding: 0 max(1.5rem, var(--fl-safe-right)) 0 max(1.125rem, var(--fl-safe-left));
  }
  .fl-topbar-start {
    display: flex;
    flex: 0 1 auto;
    align-items: center;
    align-self: stretch;
    gap: 1.125rem;
    min-width: 0;
  }
  .fl-topbar-lead {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    gap: 0.25rem;
    min-width: 10.6875rem;
  }
  /* B1 (UI review 2026-10-30): the mark never shrinks. With `min-width: 0` the lead's overflow
     squeezed the logo to 2px on every phone page that has the menu button. */
  .fl-topbar-brand {
    display: flex;
    flex-shrink: 0;
    align-items: center;
  }
  .fl-primary-nav {
    display: inline-flex;
    align-items: center;
    align-self: center;
    gap: var(--fl-space-half);
    height: 36px;
    padding: var(--fl-space-1);
    box-sizing: border-box;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-canvas);
    /* Five sections on a narrow window scroll sideways rather than run under the buttons. */
    min-width: 0;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .fl-primary-nav::-webkit-scrollbar {
    display: none;
  }
  .fl-primary-nav a {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 26px;
    min-height: 0;
    padding: 0 var(--fl-space-3);
    border-radius: var(--fl-radius-control-compact);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-weight: 500;
    line-height: 1;
    white-space: nowrap;
    text-decoration: none;
    transition:
      color var(--fl-motion-fast) var(--fl-ease),
      background-color var(--fl-motion-fast) var(--fl-ease);
  }
  .fl-primary-nav a:hover {
    color: var(--fl-text);
  }
  .fl-primary-nav a.fl-current {
    background: var(--fl-raised);
    color: var(--fl-text);
    font-weight: 600;
    box-shadow: var(--fl-shadow-1);
  }
  /* Inset, so the scrolling row never clips the focus ring. */
  .fl-primary-nav a:focus-visible {
    outline: 2px solid var(--fl-accent);
    outline-offset: -2px;
    border-radius: var(--fl-radius-control-compact);
  }
  /*
   * Only the space the sections and the buttons leave, up to 30rem, pushed against the buttons
   * (styles.css `.global-search`: pushed to the inline end). It never goes below its 44px magnifier;
   * only then do the sections give way, by scrolling.
   */
  .fl-topbar-search {
    flex: 1 1 0;
    min-width: 2.75rem;
    max-width: 30rem;
    margin-inline: auto 0;
    container-type: inline-size;
  }
  /* Squeezed to a magnifier, the entry drops the shortcut hint and hides its label visually only,
     so the button keeps its accessible name. */
  @container (max-width: 9rem) {
    .fl-topbar-search :global(.search-entry) {
      justify-content: center;
    }
    .fl-topbar-search :global(.search-entry kbd) {
      display: none;
    }
    .fl-topbar-search :global(.search-entry .label) {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
    }
  }
  .fl-topbar-actions {
    display: flex;
    flex: none;
    align-items: center;
    justify-content: flex-end;
    gap: 0.5rem;
  }
  /* The prototype's popover sits just under the bar at its right edge; the panel keeps no offsets. */
  .fl-notifications-panel {
    position: absolute;
    top: 100%;
    right: 0.75rem;
    z-index: 40;
    padding-top: 0.5rem;
  }
  .fl-notifications-failed {
    margin: 0;
    padding: var(--fl-space-4);
    background: var(--fl-panel);
    color: var(--fl-text);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    box-shadow: var(--fl-shadow-2);
  }
  @media (max-width: 80rem) {
    .fl-topbar-grid {
      column-gap: 0.75rem;
      padding-inline-end: 1rem;
    }
    .fl-topbar-start {
      gap: 0.75rem;
    }
    .fl-primary-nav {
      gap: 0.125rem;
    }
  }
  @media (max-width: 62.5rem) {
    .fl-topbar-grid,
    .fl-topbar-start {
      column-gap: 0.5rem;
      gap: 0.5rem;
    }
    .fl-topbar-lead {
      min-width: 0;
    }
  }
  /* Phones: the prototype's fixed two-row grid. */
  @media (max-width: 47.99rem) {
    .fl-topbar-grid {
      /*
       * The first row's controls are 44px targets. From 390px up they stand 8px apart and the spare
       * width sits between the brand and Upload; on a narrower phone the gaps share what is left.
       * 252px is what every page's row holds, without its gaps: the bar's padding, the brand mark,
       * the bell, the bordered Locked control (46px), the theme button and the 70px account button.
       * The menu button, Upload and the activity ring each add their own width and one gap.
       */
      --fl-topbar-row: 252px;
      --fl-topbar-menu: 0;
      --fl-topbar-upload: 0;
      --fl-topbar-ring: 0;
      --fl-topbar-gap: clamp(
        0px,
        (
            100vw - var(--fl-topbar-row) - (var(--fl-topbar-menu) + var(--fl-topbar-upload)) * 44px -
              var(--fl-topbar-ring) * 18px
          ) /
          (4 + var(--fl-topbar-menu) + var(--fl-topbar-upload) + var(--fl-topbar-ring)),
        var(--fl-space-2)
      );
      display: grid;
      grid-template-columns: minmax(0, auto) minmax(0, 1fr) auto;
      grid-template-rows: 2.8125rem 2.4375rem;
      grid-template-areas:
        'lead . actions'
        'primary search search';
      column-gap: 0.3125rem;
      padding: 0.1875rem max(0.5rem, var(--fl-safe-right)) 0.5rem max(0.5rem, var(--fl-safe-left));
    }
    .fl-topbar-start {
      display: contents;
    }
    .fl-topbar-lead {
      grid-area: lead;
      gap: var(--fl-topbar-gap);
      min-width: 0;
      overflow: hidden;
    }
    /* A full touch target, not the 48px touch floor: the row has no room for both that and gaps. */
    .fl-topbar-lead > :global(button),
    .fl-topbar-actions > :global(button),
    .fl-notif-bell,
    .fl-locked-toggle {
      min-width: 44px;
      min-height: 44px;
    }
    .fl-primary-nav {
      grid-area: primary;
      gap: 0;
      min-width: 0;
      overflow-x: auto;
      scrollbar-width: none;
    }
    .fl-primary-nav a {
      padding: 0 0.5625rem;
      font-size: 0.75rem;
    }
    .fl-topbar-search {
      grid-area: search;
      min-width: 0;
      max-width: none;
      margin-inline: 0;
    }
    .fl-topbar-actions {
      grid-area: actions;
      gap: var(--fl-topbar-gap);
    }
    .fl-topbar-grid:has(:global(#top-menu-button)) {
      --fl-topbar-menu: 1;
    }
    .fl-topbar-grid:has(:global(.upload-menu)) {
      --fl-topbar-upload: 1;
    }
    /* Shown only while work is running. */
    .fl-topbar-grid:has(:global(.fl-activity)) {
      --fl-topbar-ring: 1;
    }
  }
  /* Under 352px the account button is the avatar alone (AccountMenu.svelte), which frees 26px. */
  @media (max-width: 351px) {
    .fl-topbar-grid {
      --fl-topbar-row: 226px;
    }
  }
  /* apple-style.css: on phones the tab bar owns Search, so the bar keeps no search field. The
     entry stays mounted (only its trigger is hidden) so the tab bar and ⌘K still open it. */
  /*
   * UI review 2026-10-30 #8 (review-1030-shell.css): phones have one navigation, the ☰ menu and the
   * tab bar, so the top Library / Boards / Studio / Activity tabs go and the bar is one 56px row with
   * the 16px phone gutter: menu, logo, then Upload, the bell, Locked, theme and account. Every box is
   * 36px and 8px from the next; Help moves into the menu (LibraryRail `fl-phone-sections`).
   */
  @media (min-width: 701px) {
    .fl-topbar-button.fl-topbar-theme {
      display: none;
    }
  }
  @media (max-width: 700px) {
    .fl-topbar-grid {
      display: flex;
      align-items: center;
      gap: var(--fl-space-2);
      padding: 0 max(1rem, var(--fl-safe-right)) 0 max(1rem, var(--fl-safe-left));
    }
    .fl-topbar-lead {
      gap: var(--fl-space-2);
      overflow: visible;
    }
    .fl-primary-nav {
      display: none;
    }
    .fl-topbar-actions {
      flex: none;
      gap: var(--fl-space-2);
      margin-inline-start: auto;
    }
    .fl-topbar-actions > .fl-help-button {
      display: none;
    }
    .fl-topbar-lead > :global(button),
    .fl-topbar-actions > :global(button),
    .fl-topbar-actions :global(.upload-menu .menu-root > button),
    .fl-notif-bell,
    .fl-locked-control {
      width: 36px;
      min-width: 36px;
      height: 36px;
      min-height: 36px;
      padding: 0;
    }
    /* The bordered Locked box is the 36px; its button fills it. */
    .fl-locked-control .fl-locked-toggle {
      width: 100%;
      min-width: 0;
      height: 100%;
      min-height: 0;
      padding: 0;
    }
    .fl-topbar-button::before,
    .fl-topbar-actions :global(.upload-menu .menu-root > button)::before {
      inset: 0;
    }
    .fl-topbar-actions :global(.fl-account-button) {
      min-height: 36px;
      padding: 0 var(--fl-space-half);
    }
    .fl-topbar-search {
      position: absolute;
      width: 0;
      height: 0;
    }
    .fl-topbar-search > :global(button) {
      display: none;
    }
    /* The notifications bottom sheet is fixed; a backdrop filter would make the bar its
       containing block, so the bar turns solid while the sheet is open. */
    .fl-topbar:has(.fl-notifications-panel) {
      background: var(--fl-panel);
      -webkit-backdrop-filter: none;
      backdrop-filter: none;
    }
  }
  /* The prototype's bordered Locked control (locked-content.css): icon + state, accent when revealed. */
  .fl-locked-control {
    display: flex;
    align-items: center;
    flex-shrink: 0;
    height: 34px;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-panel);
    color: var(--fl-text);
  }
  .fl-locked-control.is-revealed {
    color: var(--fl-accent);
    border-color: var(--fl-accent);
  }
  .fl-locked-toggle {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: var(--fl-space-2);
    height: 100%;
    padding: 0 var(--fl-space-3);
    border: 0;
    border-radius: inherit;
    background: none;
    color: inherit;
    font: inherit;
    font-size: 12px;
    font-weight: 600;
  }
  .fl-locked-toggle:disabled {
    opacity: 0.6;
  }
  .fl-locked-toggle:hover:not(:disabled) {
    background: var(--fl-raised);
  }
  /* styles.css "Topbar: Locked becomes an icon-only control; the account menu carries the
     labelled version." The state stays in the button's name, and there is no "Open Locked"
     chevron (SHELL-P6). */
  .fl-locked-state {
    display: none;
  }
  .fl-locked-toggle {
    min-width: 36px;
    padding: 0 var(--fl-space-2);
  }
  /*
   * FL-1390: the bar's buttons are their click area, the full 44px target, with the 34px box drawn
   * inside it. The height floor is the drawn height (36px with a mouse), so the target is set here.
   * The phone bar sizes its own buttons above.
   */
  @media (min-width: 48rem) {
    .fl-topbar-button,
    .fl-locked-toggle,
    .fl-notif-bell {
      min-height: var(--fl-control-target);
    }
  }
  /* styles.css `.topbar > .button`: bordered, on the raised surface. The drawn box is the
     prototype's 34px; the button itself is the 44px target (--fl-control-target), as the Locked
     control beside it is. */
  .fl-topbar-button {
    position: relative;
    isolation: isolate;
    display: inline-grid;
    flex-shrink: 0;
    place-items: center;
    min-width: 36px;
    padding: 0 var(--fl-space-2);
    color: var(--fl-text);
  }
  .fl-topbar-button::before {
    content: '';
    position: absolute;
    z-index: -1;
    inset: calc(50% - 17px) 0;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
    transition: background var(--fl-motion-fast) var(--fl-ease);
  }
  .fl-topbar-button:hover::before {
    background: color-mix(in srgb, var(--fl-raised), var(--fl-text) 8%);
  }
  /* FL-1391 S2: on the light theme the grey fill read as pressed beside the outlined Locked control. */
  .fl-topbar[data-theme='light'] .fl-help-button:not(:hover, [aria-expanded='true'])::before {
    background: transparent;
  }
  @media (max-width: 47.99rem) {
    .fl-topbar-button {
      min-width: 44px;
      min-height: 44px;
    }
  }
  .fl-notif-bell {
    position: relative;
    display: grid;
    flex-shrink: 0;
    place-items: center;
    width: 36px;
    height: 34px;
    border-radius: var(--fl-radius-control);
    color: var(--fl-text);
  }
  .fl-notif-bell:hover,
  .fl-notif-bell[aria-expanded='true'] {
    background: var(--fl-raised);
  }
  .fl-notif-count {
    position: absolute;
    top: 3px;
    right: 2px;
    min-width: 16px;
    height: 16px;
    padding: 0 var(--fl-space-1);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-accent);
    color: var(--fl-accent-text);
    font-size: 10px;
    font-weight: 700;
    line-height: 16px;
    text-align: center;
    box-shadow: 0 0 0 2px var(--fl-panel);
    pointer-events: none;
  }
  /*
   * Narrow phones keep every control on screen inside the 16px gutter. While work runs, the ring takes
   * the Locked box's place under 420px; Locked stays in the ☰ menu (Library › Locked).
   */
  @media (max-width: 419px) {
    .fl-topbar-actions:has(:global(.fl-activity)) .fl-locked-control {
      display: none;
    }
  }
  /* Under 352px the 8px gaps would push the account button into the gutter: 4px apart instead. */
  @media (max-width: 351px) {
    .fl-topbar-grid,
    .fl-topbar-lead,
    .fl-topbar-actions {
      gap: var(--fl-space-1);
    }
  }
</style>
