<script lang="ts">
  import { appOrigin, withBase } from '$lib/utils/base-path';
  import { afterNavigate, beforeNavigate, onNavigate } from '$app/navigation';
  import { navigating, page } from '$app/state';
  import { clearOAuthContinue } from '$lib/frameleaf/auth-session-preference';
  import { sessionAccess, trackSessionModals } from '$lib/frameleaf/session-access.svelte';
  import { requestSessionLock, watchSessionLockOwner } from '$lib/frameleaf/session-lock';
  import SessionLockShield from '$lib/components/frameleaf/SessionLockShield.svelte';
  import PanelDock from '$lib/components/frameleaf/PanelDock.svelte';
  import SettingsSkeleton from '$lib/components/frameleaf/SettingsSkeleton.svelte';
  import ErrorLayout from './ErrorLayout.svelte';
  import CustomStyles from './CustomStyles.svelte';
  import SessionPrivacyGuard from './SessionPrivacyGuard.svelte';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import NavigationLoadingBar from './NavigationLoadingBar.svelte';
  import VersionAnnouncement from './VersionAnnouncement.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { downloadManager } from '$lib/managers/download-manager.svelte';
  import { uploadAssetsStore } from '$lib/stores/upload';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
  import ServerRestartingModal from '$lib/modals/ServerRestartingModal.svelte';
  import { Route } from '$lib/route';
  import { lang, locale } from '$lib/stores/preferences.store';
  import { sidebarStore } from '$lib/stores/sidebar.svelte';
  import {
    closeWebsocketConnection,
    openWebsocketConnection,
    websocketEvents,
    websocketStore,
  } from '$lib/stores/websocket';
  import { maintenanceShouldRedirect } from '$lib/utils/maintenance';
  import { reportAccessChange } from '$lib/utils/sw-messaging';
  import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
  import { installFrameleafKit } from '$lib/frameleaf/kit-bridge';
  import { heroNavigation, installHeroIntent, sectionCrossfade } from '$lib/frameleaf/motion';
  import { installSearchShortcuts } from '$lib/frameleaf/search-shortcuts';
  import { applyThemeColor } from '$lib/frameleaf/theme-color';
  import { viewerZoomTransition } from '$lib/frameleaf/viewer-zoom';
  import { getServerConfig } from '@frameleaf/sdk';
  import {
    modalManager,
    setLocale,
    setTranslations,
    Theme,
    themeManager,
    TooltipProvider,
    type Translations as UiTranslations,
  } from '@frameleaf/ui';
  import { addTranslation } from 'media-chrome/utils/i18n';
  import { onMount, type Snippet } from 'svelte';
  import { t } from 'svelte-i18n';
  import { get } from 'svelte/store';
  import '../app.css';
  // The brand tokens, on the document root for every page (BRAND.md). After app.css so the
  // shared layer order is already declared.
  import '$lib/frameleaf/tokens.css';

  trackSessionModals(modalManager);
  // FL-1595: images authorized under the old access are asked for again. The first user load can
  // land before this listener exists, so a page load reports a change of its own.
  reportAccessChange();
  onLibraryAccessChange(reportAccessChange);
  // An item shared with this person was un-shared or Locked by its owner, live (item-share service).
  websocketEvents.on('on_asset_hidden', reportAccessChange);
  // The legacy kit takes the brand: Frameleaf toasts and the one confirmation dialog.
  installFrameleafKit();

  // FL-35: a photo grows out of its thumbnail into the viewer and back (interactions.js viewerTransition).
  // A card that opens a page travels into it (`data-fl-shared`, $lib/frameleaf/motion heroNavigation).
  // Any other move between sections of the app crossfades instead of cutting (BRAND.md "Hero").
  onNavigate(
    (navigation) => viewerZoomTransition(navigation) ?? heroNavigation(navigation) ?? sectionCrossfade(navigation),
  );

  // The browser chrome follows the app theme, not the OS colour scheme (App.jsx:2193-2203).
  $effect(() => applyThemeColor(themeManager.value === Theme.Dark ? 'dark' : 'light'));

  interface Props {
    children?: Snippet;
  }

  $effect(() => {
    setTranslations({
      cancel: $t('cancel'),
      close: $t('close'),
      confirm: $t('confirm'),
      expand: $t('expand'),
      collapse: $t('collapse'),
      code_copy: $t('copy_to_clipboard'),
      code_copied: $t('copied_to_clipboard'),
      search_placeholder: $t('search'),
      search_no_results: $t('no_results'),
      prompt_default: $t('are_you_sure_to_do_this'),
      show_password: $t('show_password'),
      hide_password: $t('hide_password'),
      dark_theme: themeManager.value === Theme.Dark ? $t('light_theme') : $t('dark_theme'),
      open_menu: $t('open'),
      command_palette_prompt_default: $t('command_palette_prompt'),
      command_palette_to_select: $t('command_palette_to_select'),
      command_palette_to_navigate: $t('command_palette_to_navigate'),
      command_palette_to_close: $t('command_palette_to_close'),
      command_palette_to_show_all: $t('command_palette_to_show_all'),
      navigate_next: $t('next'),
      navigate_previous: $t('previous'),
      open_calendar: $t('open_calendar'),
      toast_success_title: $t('success'),
      toast_info_title: $t('info'),
      toast_warning_title: $t('warning'),
      toast_danger_title: $t('error'),
      save: $t('save'),
      supporter: $t('supporter'),
    } satisfies UiTranslations);

    addTranslation($lang, {
      'Start airplay': $t('media_chrome.start_airplay'),
      'Stop airplay': $t('media_chrome.stop_airplay'),
      Audio: $t('media_chrome.audio'),
      'Start casting': $t('media_chrome.start_casting'),
      'Stop casting': $t('stop_casting'),
      'Enter picture in picture mode': $t('media_chrome.enter_picture_in_picture_mode'),
      'Exit picture in picture mode': $t('media_chrome.exit_picture_in_picture_mode'),
      'Seek backward': $t('media_chrome.seek_backward'),
      'Seek forward': $t('media_chrome.seek_forward'),
      'audio player': $t('media_chrome.audio_player'),
      seek: $t('media_chrome.seek'),
      'audio tracks': $t('media_chrome.audio_tracks'),
      'chapter: {chapterName}': $t('media_chrome.chapter', { values: { chapterName: '{chapterName}' } }),
      live: $t('media_chrome.live'),
      'start airplay': $t('media_chrome.start_airplay'),
      'stop airplay': $t('media_chrome.stop_airplay'),
      'start casting': $t('media_chrome.start_casting'),
      'stop casting': $t('stop_casting'),
      'enter picture in picture mode': $t('media_chrome.enter_picture_in_picture_mode'),
      'exit picture in picture mode': $t('media_chrome.exit_picture_in_picture_mode'),
      'seek to live': $t('media_chrome.seek_to_live'),
      'playing live': $t('media_chrome.playing_live'),
      'seek back {seekOffset} seconds': $t('media_chrome.seek_back_seconds', {
        values: { seekOffset: '{seekOffset}' },
      }),
      'seek forward {seekOffset} seconds': $t('media_chrome.seek_forward_seconds', {
        values: { seekOffset: '{seekOffset}' },
      }),
      'Encryption Error': $t('media_chrome.encryption_error'),
      'The media is encrypted and there are no keys to decrypt it.': $t('media_chrome.encryption_error_description'),
      Captions: $t('media_chrome.captions'),
      'Enable captions': $t('media_chrome.enable_captions'),
      'Disable captions': $t('media_chrome.disable_captions'),
      'Enter fullscreen mode': $t('media_chrome.enter_fullscreen_mode'),
      'Exit fullscreen mode': $t('media_chrome.exit_fullscreen_mode'),
      Mute: $t('media_chrome.mute'),
      Unmute: $t('media_chrome.unmute'),
      Loop: $t('media_chrome.loop'),
      Play: $t('play'),
      Pause: $t('pause'),
      'Playback rate': $t('media_chrome.playback_rate'),
      'Playback rate {playbackRate}': $t('media_chrome.playback_rate_value', {
        values: { playbackRate: '{playbackRate}' },
      }),
      Quality: $t('media_chrome.quality'),
      Settings: $t('settings'),
      Auto: $t('media_chrome.auto'),
      'video player': $t('media_chrome.video_player'),
      volume: $t('media_chrome.volume'),
      'closed captions': $t('media_chrome.closed_captions'),
      'current playback rate': $t('media_chrome.playback_rate_current'),
      'playback time': $t('media_chrome.playback_time'),
      'media loading': $t('media_chrome.media_loading'),
      settings: $t('settings'),
      quality: $t('media_chrome.quality'),
      play: $t('play'),
      pause: $t('pause'),
      mute: $t('media_chrome.mute'),
      unmute: $t('media_chrome.unmute'),
      Off: $t('media_chrome.captions_off'),
      'enter fullscreen mode': $t('media_chrome.enter_fullscreen_mode'),
      'exit fullscreen mode': $t('media_chrome.exit_fullscreen_mode'),
      'Network Error': $t('media_chrome.network_error'),
      'Decode Error': $t('media_chrome.decode_error'),
      'Source Not Supported': $t('media_chrome.not_supported_error'),
      'A network error caused the media download to fail.': $t('media_chrome.network_error_description'),
      'A media error caused playback to be aborted. The media could be corrupt or your browser does not support this format.':
        $t('media_chrome.media_error_description'),
      'An unsupported error occurred. The server or network failed, or your browser does not support this format.': $t(
        'media_chrome.unsupported_error_description',
      ),
      hour: $t('hour'),
      hours: $t('hours'),
      minute: $t('minute'),
      minutes: $t('minutes'),
      second: $t('media_chrome.second'),
      seconds: $t('media_chrome.seconds'),
      '{time} remaining': $t('media_chrome.time_value_remaining', { values: { time: '{time}' } }),
      '{currentTime} of {totalTime}': $t('media_chrome.time_value_of_total_time', {
        values: { currentTime: '{currentTime}', totalTime: '{totalTime}' },
      }),
      'video not loaded, unknown time.': $t('media_chrome.video_not_loaded_unknown_time'),
    });
  });

  $effect(() => setLocale($locale));

  let { children }: Props = $props();

  let showNavigationLoadingBar = $state(false);

  // FL-1799: the transfer panels are not part of the first load. Their code is fetched once the page
  // is idle (or at the first upload or download, if that comes sooner), so it arrives from the same
  // release as the rest of the page long before it is needed, then they stay mounted as before.
  const { isUploading } = uploadAssetsStore;
  let panelsWanted = $state(false);
  $effect(() => {
    panelsWanted ||= $isUploading || downloadManager.isDownloading;
  });
  onMount(() => {
    const want = () => (panelsWanted = true);
    if ('requestIdleCallback' in globalThis) {
      const id = requestIdleCallback(want, { timeout: 5000 });
      return () => cancelIdleCallback(id);
    }
    const timer = setTimeout(want, 2000);
    return () => clearTimeout(timer);
  });
  // Settings waits for its settings before it draws: its shape shows meanwhile (approved design, 2026-11-04).
  const SETTINGS_ROUTE = '/(user)/user-settings';
  const openingSettings = $derived(navigating.to?.route.id === SETTINGS_ROUTE && page.route.id !== SETTINGS_ROUTE);

  // FL-1437: an account that never chose a language for its emails takes the one the app is shown in.
  // Background work, so it is loaded after the page rather than with it.
  $effect(() => {
    if (authManager.authenticated) {
      const language = $lang;
      void import('$lib/frameleaf/notification-language').then(({ adoptNotificationLanguage }) =>
        adoptNotificationLanguage(language),
      );
    }
  });

  onMount(() => {
    const element = document.querySelector('#stencil');
    element?.remove();
    // FL-83: the root owns lock retries even when a PIN route or dialog has unmounted.
    sessionAccess.retryLock = requestSessionLock;
    const stopWatchingLockOwner = watchSessionLockOwner();
    // Only a signed-in session has anything to lock; a signed-out tab keeps the flag until the next
    // sign-in or sign-out drops it.
    if (sessionAccess.lockPending && authManager.authenticated) {
      void requestSessionLock();
    }
    // Ctrl/Cmd+K and "/" open Frameleaf search, never the upstream command palette.
    const removeSearchShortcuts = installSearchShortcuts();
    // The press that starts a card-to-page Hero transition.
    const removeHeroIntent = installHeroIntent();
    return () => {
      removeHeroIntent();
      sessionAccess.retryLock = undefined;
      stopWatchingLockOwner();
      removeSearchShortcuts?.();
    };
  });

  eventManager.emit('AppInit');

  beforeNavigate(({ from, to }) => {
    if (sidebarStore.isOpen) {
      sidebarStore.reset();
    }

    const fromRouteId = from?.route?.id;
    const toRouteId = to?.route?.id;
    const sameRouteTransition = fromRouteId && toRouteId && fromRouteId === toRouteId;

    if (sameRouteTransition) {
      return;
    }

    eventManager.emit('AppNavigate');

    showNavigationLoadingBar = true;
  });

  afterNavigate(({ to }) => {
    showNavigationLoadingBar = false;
    // FL-80: an OAuth sign-in's continue address is used up once the tab has left the login page
    // (see `onSuccess` in auth/login/+page.svelte)
    if (to?.route.id && to.route.id !== '/auth/login') {
      clearOAuthContinue();
    }
  });

  const { serverRestarting } = websocketStore;

  $effect.pre(() => {
    if (authManager.authenticated || $serverRestarting || page.url.pathname.startsWith(Route.maintenanceMode())) {
      openWebsocketConnection();
    } else {
      closeWebsocketConnection();
    }
  });

  serverRestarting.subscribe((isRestarting) => {
    if (!isRestarting) {
      return;
    }

    // FL-80 M-4: the maintenance page shows its own "Maintenance is finished" state with "Open Frameleaf".
    if (
      maintenanceShouldRedirect(isRestarting.isMaintenanceMode, location) &&
      !location.pathname.startsWith(Route.maintenanceMode())
    ) {
      modalManager.show(ServerRestartingModal, {}).catch((error) => console.error('Error [ServerRestartBox]:', error));
    }
  });

  const onWebsocketConnect = async () => {
    // The maintenance page owns its finished state and explicit return action.
    if (location.pathname.startsWith(Route.maintenanceMode())) {
      return;
    }
    const isRestarting = get(serverRestarting);
    if (isRestarting && maintenanceShouldRedirect(isRestarting.isMaintenanceMode, location)) {
      const { maintenanceMode } = await getServerConfig();
      if (maintenanceMode === isRestarting.isMaintenanceMode) {
        location.reload();
      }
    }
  };
</script>

<OnEvents {onWebsocketConnect} />

<CustomStyles pathname={page.url.pathname} />

<VersionAnnouncement />

<svelte:head>
  <title
    >{page.data.meta?.title && page.data.meta.title !== 'Frameleaf'
      ? `${page.data.meta.title} - Frameleaf`
      : 'Frameleaf'}</title
  >
  <link rel="manifest" href={withBase('/manifest.json')} crossorigin="use-credentials" />

  {#if page.data.meta}
    <meta name="description" content={page.data.meta.description} />

    <!-- Facebook Meta Tags -->
    <meta property="og:type" content="website" />
    <meta property="og:title" content={page.data.meta.title} />
    <meta property="og:description" content={page.data.meta.description} />
    {#if page.data.meta.imageUrl}
      <meta
        property="og:image"
        content={new URL(page.data.meta.imageUrl, serverConfigManager.value.externalDomain || appOrigin()).href}
      />
    {/if}
  {/if}
</svelte:head>

<!-- FL-34: nothing (panels included) renders until the session's elevated access is verified -->
<!-- FL-83: a pending local lock (persisted across reloads) keeps everything behind the root shield -->
<TooltipProvider>
  <SessionLockShield active={sessionAccess.lockPending && authManager.authenticated}>
    <SessionPrivacyGuard>
      {#if page.data.error}
        <ErrorLayout error={page.data.error}></ErrorLayout>
      {:else}
        {@render children?.()}
      {/if}

      {#if showNavigationLoadingBar}
        <NavigationLoadingBar />
      {/if}
      {#if openingSettings}
        <SettingsSkeleton />
      {/if}

      <!-- App.jsx PanelDock: uploads above downloads. -->
      <PanelDock>
        {#if panelsWanted}
          {#await import('$lib/components/frameleaf/UploadPanel.svelte') then { default: UploadPanel }}
            <UploadPanel />
          {/await}
        {/if}
        {#if panelsWanted}
          {#await import('$lib/components/frameleaf/DownloadPanel.svelte') then { default: DownloadPanel }}
            <DownloadPanel />
          {/await}
        {/if}
      </PanelDock>
    </SessionPrivacyGuard>
  </SessionLockShield>
</TooltipProvider>
