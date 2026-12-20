<script lang="ts">
  import { afterNavigate, beforeNavigate, onNavigate } from '$app/navigation';
  import { navigating, page } from '$app/state';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import PanelDock from '$lib/components/frameleaf/PanelDock.svelte';
  import SessionLockShield from '$lib/components/frameleaf/SessionLockShield.svelte';
  import SettingsSkeleton from '$lib/components/frameleaf/SettingsSkeleton.svelte';
  import { clearOAuthContinue } from '$lib/frameleaf/auth-session-preference';
  import { installFrameleafKit } from '$lib/frameleaf/kit-bridge';
  import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
  import { heroNavigation, installHeroIntent, sectionCrossfade } from '$lib/frameleaf/motion';
  import { installSearchShortcuts } from '$lib/frameleaf/search-shortcuts';
  import { sessionAccess, trackSessionModals } from '$lib/frameleaf/session-access.svelte';
  import { requestSessionLock, watchSessionLockOwner } from '$lib/frameleaf/session-lock';
  import { applyThemeColor } from '$lib/frameleaf/theme-color';
  import { viewerZoomTransition } from '$lib/frameleaf/viewer-zoom';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { downloadManager } from '$lib/managers/download-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
  import ServerRestartingModal from '$lib/modals/ServerRestartingModal.svelte';
  import { Route } from '$lib/route';
  import { lang, locale } from '$lib/stores/preferences.store';
  import { sidebarStore } from '$lib/stores/sidebar.svelte';
  import { uploadAssetsStore } from '$lib/stores/upload';
  import {
    closeWebsocketConnection,
    openWebsocketConnection,
    websocketEvents,
    websocketStore,
  } from '$lib/stores/websocket';
  import { appOrigin, withBase } from '$lib/utils/base-path';
  import { maintenanceShouldRedirect } from '$lib/utils/maintenance';
  import { reportAccessChange } from '$lib/utils/sw-messaging';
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
  import '$lib/frameleaf/tokens.css';
  import CustomStyles from './CustomStyles.svelte';
  import ErrorLayout from './ErrorLayout.svelte';
  import NavigationLoadingBar from './NavigationLoadingBar.svelte';
  import SessionPrivacyGuard from './SessionPrivacyGuard.svelte';
  import VersionAnnouncement from './VersionAnnouncement.svelte';

  const SETTINGS_ROUTE_ID = '/(user)/user-settings';

  interface RootLayoutProps {
    children?: Snippet;
  }

  let { children }: RootLayoutProps = $props();

  const { isUploading } = uploadAssetsStore;
  const { serverRestarting } = websocketStore;

  let isNavigating = $state(false);
  let transferPanelsReady = $state(false);

  const isEnteringSettings = $derived(
    navigating.to?.route.id === SETTINGS_ROUTE_ID && page.route.id !== SETTINGS_ROUTE_ID,
  );

  const documentTitle = $derived.by(() => {
    const pageTitle = page.data.meta?.title;
    return pageTitle && pageTitle !== 'Frameleaf' ? `${pageTitle} - Frameleaf` : 'Frameleaf';
  });

  const ogImageHref = $derived.by(() => {
    const imageUrl = page.data.meta?.imageUrl;
    if (!imageUrl) {
      return undefined;
    }
    return new URL(imageUrl, serverConfigManager.value.externalDomain || appOrigin()).href;
  });

  // Wire global shell integrations on root boot.
  trackSessionModals(modalManager);
  reportAccessChange();
  onLibraryAccessChange(reportAccessChange);
  websocketEvents.on('on_asset_hidden', reportAccessChange);
  installFrameleafKit();
  eventManager.emit('AppInit');

  onNavigate(
    (navigation) => viewerZoomTransition(navigation) ?? heroNavigation(navigation) ?? sectionCrossfade(navigation),
  );

  $effect(() => applyThemeColor(themeManager.value === Theme.Dark ? 'dark' : 'light'));

  $effect(() => {
    setLocale($locale);
  });

  $effect(() => {
    const translate = $t;
    const isDark = themeManager.value === Theme.Dark;

    const uiStrings: UiTranslations = {
      cancel: translate('cancel'),
      close: translate('close'),
      confirm: translate('confirm'),
      expand: translate('expand'),
      collapse: translate('collapse'),
      code_copy: translate('copy_to_clipboard'),
      code_copied: translate('copied_to_clipboard'),
      search_placeholder: translate('search'),
      search_no_results: translate('no_results'),
      prompt_default: translate('are_you_sure_to_do_this'),
      show_password: translate('show_password'),
      hide_password: translate('hide_password'),
      dark_theme: isDark ? translate('light_theme') : translate('dark_theme'),
      open_menu: translate('open'),
      command_palette_prompt_default: translate('command_palette_prompt'),
      command_palette_to_select: translate('command_palette_to_select'),
      command_palette_to_navigate: translate('command_palette_to_navigate'),
      command_palette_to_close: translate('command_palette_to_close'),
      command_palette_to_show_all: translate('command_palette_to_show_all'),
      navigate_next: translate('next'),
      navigate_previous: translate('previous'),
      open_calendar: translate('open_calendar'),
      toast_success_title: translate('success'),
      toast_info_title: translate('info'),
      toast_warning_title: translate('warning'),
      toast_danger_title: translate('error'),
      save: translate('save'),
      supporter: translate('supporter'),
    };
    setTranslations(uiStrings);

    const startAirplay = translate('media_chrome.start_airplay');
    const stopAirplay = translate('media_chrome.stop_airplay');
    const startCasting = translate('media_chrome.start_casting');
    const stopCasting = translate('stop_casting');
    const enterPip = translate('media_chrome.enter_picture_in_picture_mode');
    const exitPip = translate('media_chrome.exit_picture_in_picture_mode');
    const enterFullscreen = translate('media_chrome.enter_fullscreen_mode');
    const exitFullscreen = translate('media_chrome.exit_fullscreen_mode');
    const muteLabel = translate('media_chrome.mute');
    const unmuteLabel = translate('media_chrome.unmute');
    const playLabel = translate('play');
    const pauseLabel = translate('pause');
    const qualityLabel = translate('media_chrome.quality');
    const settingsLabel = translate('settings');

    addTranslation($lang, {
      'Start airplay': startAirplay,
      'Stop airplay': stopAirplay,
      'start airplay': startAirplay,
      'stop airplay': stopAirplay,
      Audio: translate('media_chrome.audio'),
      'Start casting': startCasting,
      'Stop casting': stopCasting,
      'start casting': startCasting,
      'stop casting': stopCasting,
      'Enter picture in picture mode': enterPip,
      'Exit picture in picture mode': exitPip,
      'enter picture in picture mode': enterPip,
      'exit picture in picture mode': exitPip,
      'Seek backward': translate('media_chrome.seek_backward'),
      'Seek forward': translate('media_chrome.seek_forward'),
      'audio player': translate('media_chrome.audio_player'),
      seek: translate('media_chrome.seek'),
      'audio tracks': translate('media_chrome.audio_tracks'),
      'chapter: {chapterName}': translate('media_chrome.chapter', { values: { chapterName: '{chapterName}' } }),
      live: translate('media_chrome.live'),
      'seek to live': translate('media_chrome.seek_to_live'),
      'playing live': translate('media_chrome.playing_live'),
      'seek back {seekOffset} seconds': translate('media_chrome.seek_back_seconds', {
        values: { seekOffset: '{seekOffset}' },
      }),
      'seek forward {seekOffset} seconds': translate('media_chrome.seek_forward_seconds', {
        values: { seekOffset: '{seekOffset}' },
      }),
      'Encryption Error': translate('media_chrome.encryption_error'),
      'The media is encrypted and there are no keys to decrypt it.': translate(
        'media_chrome.encryption_error_description',
      ),
      Captions: translate('media_chrome.captions'),
      'Enable captions': translate('media_chrome.enable_captions'),
      'Disable captions': translate('media_chrome.disable_captions'),
      'Enter fullscreen mode': enterFullscreen,
      'Exit fullscreen mode': exitFullscreen,
      'enter fullscreen mode': enterFullscreen,
      'exit fullscreen mode': exitFullscreen,
      Mute: muteLabel,
      Unmute: unmuteLabel,
      mute: muteLabel,
      unmute: unmuteLabel,
      Loop: translate('media_chrome.loop'),
      Play: playLabel,
      Pause: pauseLabel,
      play: playLabel,
      pause: pauseLabel,
      'Playback rate': translate('media_chrome.playback_rate'),
      'Playback rate {playbackRate}': translate('media_chrome.playback_rate_value', {
        values: { playbackRate: '{playbackRate}' },
      }),
      Quality: qualityLabel,
      quality: qualityLabel,
      Settings: settingsLabel,
      settings: settingsLabel,
      Auto: translate('media_chrome.auto'),
      'video player': translate('media_chrome.video_player'),
      volume: translate('media_chrome.volume'),
      'closed captions': translate('media_chrome.closed_captions'),
      'current playback rate': translate('media_chrome.playback_rate_current'),
      'playback time': translate('media_chrome.playback_time'),
      'media loading': translate('media_chrome.media_loading'),
      Off: translate('media_chrome.captions_off'),
      'Network Error': translate('media_chrome.network_error'),
      'Decode Error': translate('media_chrome.decode_error'),
      'Source Not Supported': translate('media_chrome.not_supported_error'),
      'A network error caused the media download to fail.': translate('media_chrome.network_error_description'),
      'A media error caused playback to be aborted. The media could be corrupt or your browser does not support this format.':
        translate('media_chrome.media_error_description'),
      'An unsupported error occurred. The server or network failed, or your browser does not support this format.':
        translate('media_chrome.unsupported_error_description'),
      hour: translate('hour'),
      hours: translate('hours'),
      minute: translate('minute'),
      minutes: translate('minutes'),
      second: translate('media_chrome.second'),
      seconds: translate('media_chrome.seconds'),
      '{time} remaining': translate('media_chrome.time_value_remaining', { values: { time: '{time}' } }),
      '{currentTime} of {totalTime}': translate('media_chrome.time_value_of_total_time', {
        values: { currentTime: '{currentTime}', totalTime: '{totalTime}' },
      }),
      'video not loaded, unknown time.': translate('media_chrome.video_not_loaded_unknown_time'),
    });
  });

  // Load transfer panels eagerly when an active transfer starts, or defer until browser idle.
  $effect(() => {
    if ($isUploading || downloadManager.isDownloading) {
      transferPanelsReady = true;
    }
  });

  // Sync preferred notification language once authenticated.
  $effect(() => {
    if (!authManager.authenticated) {
      return;
    }
    const activeLang = $lang;
    void import('$lib/frameleaf/notification-language').then(({ adoptNotificationLanguage }) =>
      adoptNotificationLanguage(activeLang),
    );
  });

  // Keep websocket connection aligned with auth, restart, and maintenance route state.
  $effect.pre(() => {
    const needsSocket =
      authManager.authenticated || Boolean($serverRestarting) || page.url.pathname.startsWith(Route.maintenanceMode());
    if (needsSocket) {
      openWebsocketConnection();
    } else {
      closeWebsocketConnection();
    }
  });

  // Present server restart dialog outside the maintenance route when maintenance transitions.
  $effect(() => {
    const restartState = $serverRestarting;
    if (!restartState) {
      return;
    }
    if (
      maintenanceShouldRedirect(restartState.isMaintenanceMode, location) &&
      !location.pathname.startsWith(Route.maintenanceMode())
    ) {
      modalManager.show(ServerRestartingModal, {}).catch((error) => console.error('Error [ServerRestartBox]:', error));
    }
  });

  onMount(() => {
    document.querySelector('#stencil')?.remove();

    sessionAccess.retryLock = requestSessionLock;
    const stopOwnerWatch = watchSessionLockOwner();
    if (sessionAccess.lockPending && authManager.authenticated) {
      void requestSessionLock();
    }

    const teardownShortcuts = installSearchShortcuts();
    const teardownHeroIntent = installHeroIntent();

    const markPanelsReady = () => {
      transferPanelsReady = true;
    };
    let cancelIdleLoad: () => void;
    if ('requestIdleCallback' in globalThis) {
      const idleHandle = requestIdleCallback(markPanelsReady, { timeout: 5000 });
      cancelIdleLoad = () => cancelIdleCallback(idleHandle);
    } else {
      const timerHandle = setTimeout(markPanelsReady, 2000);
      cancelIdleLoad = () => clearTimeout(timerHandle);
    }

    return () => {
      cancelIdleLoad();
      teardownHeroIntent();
      sessionAccess.retryLock = undefined;
      stopOwnerWatch();
      teardownShortcuts?.();
    };
  });

  beforeNavigate(({ from, to }) => {
    if (sidebarStore.isOpen) {
      sidebarStore.reset();
    }

    const sourceId = from?.route?.id;
    const targetId = to?.route?.id;
    if (sourceId && targetId && sourceId === targetId) {
      return;
    }

    eventManager.emit('AppNavigate');
    isNavigating = true;
  });

  afterNavigate(({ to }) => {
    isNavigating = false;
    if (to?.route.id && to.route.id !== '/auth/login') {
      clearOAuthContinue();
    }
  });

  const handleWebsocketConnect = async () => {
    if (location.pathname.startsWith(Route.maintenanceMode())) {
      return;
    }
    const restartState = get(serverRestarting);
    if (!restartState || !maintenanceShouldRedirect(restartState.isMaintenanceMode, location)) {
      return;
    }
    const { maintenanceMode } = await getServerConfig();
    if (maintenanceMode === restartState.isMaintenanceMode) {
      location.reload();
    }
  };
</script>

<OnEvents onWebsocketConnect={handleWebsocketConnect} />
<CustomStyles pathname={page.url.pathname} />
<VersionAnnouncement />

<svelte:head>
  <title>{documentTitle}</title>
  <link rel="manifest" href={withBase('/manifest.json')} crossorigin="use-credentials" />

  {#if page.data.meta}
    <meta name="description" content={page.data.meta.description} />
    <meta property="og:type" content="website" />
    <meta property="og:title" content={page.data.meta.title} />
    <meta property="og:description" content={page.data.meta.description} />
    {#if ogImageHref}
      <meta property="og:image" content={ogImageHref} />
    {/if}
  {/if}
</svelte:head>

<TooltipProvider>
  <SessionLockShield active={sessionAccess.lockPending && authManager.authenticated}>
    <SessionPrivacyGuard>
      {#if page.data.error}
        <ErrorLayout error={page.data.error} />
      {:else}
        {@render children?.()}
      {/if}

      {#if isNavigating}
        <NavigationLoadingBar />
      {/if}
      {#if isEnteringSettings}
        <SettingsSkeleton />
      {/if}

      <PanelDock>
        {#if transferPanelsReady}
          {#await import('$lib/components/frameleaf/UploadPanel.svelte') then { default: UploadPanel }}
            <UploadPanel />
          {/await}
          {#await import('$lib/components/frameleaf/DownloadPanel.svelte') then { default: DownloadPanel }}
            <DownloadPanel />
          {/await}
        {/if}
      </PanelDock>
    </SessionPrivacyGuard>
  </SessionLockShield>
</TooltipProvider>
