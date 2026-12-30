<script lang="ts">
  import { goto } from '$app/navigation';
  import Logo from '$lib/components/frameleaf/Logo.svelte';
  import FrameParallax from '$lib/components/frameleaf/frames/FrameParallax.svelte';
  import { formatDate, formatTime } from '$lib/frameleaf/date-format';
  import '$lib/frameleaf/frame-message.css';
  import {
    CONTROLS_TIMEOUT_MS,
    ControlsTimer,
    MAX_SKIPS,
    FeedError,
    FrameImageCache,
    FrameQueue,
    LOOK_MS,
    PAIRED_FRAME_ID,
    PRELOAD_SLIDES,
    RELOAD_MS,
    WAKE_MS,
    backoffDelay,
    codeOf,
    frameFavorites,
    framePlace,
    isAborted,
    isRefused,
    isUnauthorized,
    nightPhase,
    pairedFrame,
    statusOf,
    timeToday,
    turnLeft,
  } from '$lib/frameleaf/frame-mode';
  import { DEFAULT_FRAME_OPTIONS, FRAME_SETTINGS_URL, loadFrameOptions } from '$lib/frameleaf/frame-options';
  import { prefersReducedMotion } from '$lib/frameleaf/motion';
  import { clearPrivateBrowserState } from '$lib/frameleaf/private-browser-state';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl } from '$lib/utils';
  import { acquireWakeLock, releaseWakeLock } from '$lib/utils/wakelock.svelte';
  import {
    AssetMediaSize,
    getFrameFeed,
    getPairedFrameFeed,
    pingServer,
    updateAsset,
    type FrameItemDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAccountClockOutline,
    mdiAlertCircleOutline,
    mdiClose,
    mdiCogOutline,
    mdiHeart,
    mdiHeartOutline,
    mdiImageOffOutline,
    mdiLayersTripleOutline,
    mdiMapMarkerOutline,
    mdiPause,
    mdiPlay,
    mdiSkipNext,
    mdiSkipPrevious,
    mdiWeatherNight,
    mdiWifiOff,
  } from '@mdi/js';
  import { onMount, untrack } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { t } from 'svelte-i18n';

  /** FL-848: frame mode, the household’s frame photos full screen with no app chrome (FL-812 mock). */

  let {
    paired,
  }: {
    /** FL-858: this browser is a paired frame: its own token and feed, and nobody signed in. */
    paired?: { token: string; onGone: (removed: boolean) => void };
  } = $props();
  // a frame is paired or it isn't for as long as it is mounted
  const device = untrack(() => paired);
  // someone signed in may go back to the app; on a frame by itself there is nowhere to go
  const canLeave = !device || authManager.authenticated;

  type Layer = { key: number; items: FrameItemDto[]; srcs: string[] };

  let options = $state(DEFAULT_FRAME_OPTIONS);
  let status = $state<'loading' | 'empty' | 'playing' | 'signed-out' | 'error'>('loading');
  let offline = $state(false);
  // away from home with no plan: the server lets the frame in only on the home network
  let away = $state(false);
  let layers = $state<Layer[]>([]);
  let paused = $state(false);
  let depthOverride = $state<boolean | undefined>(undefined);
  let controls = $state(false);
  let toast = $state<'favorited' | 'favorite-failed' | undefined>();
  let now = $state(new Date());
  let wokenUntil = $state(0);
  const favorites = new SvelteSet<string>();

  const userId = device ? PAIRED_FRAME_ID : (authManager.user?.id ?? '');
  const place = framePlace.read(userId);
  // when the turn of the photo on screen began
  let turnAt = $state(place?.turnAt ?? Date.now());
  // Leaving frame mode drops requests in flight, and nothing is shown or retried after.
  const abort = new AbortController();
  let destroyed = false;
  // hearts changed here since the feed request on its way began (one runs at a time): its answer may be older
  const changedHearts = new Set<string>();
  const queue = new FrameQueue(async (cursor) => {
    changedHearts.clear();
    const page = await (device
      ? getPairedFrameFeed({ cursor, xFrameleafFrameToken: device.token }, { signal: abort.signal })
      : getFrameFeed({ cursor }, { signal: abort.signal }));
    // the feed knows hearts given or taken back elsewhere; the list in local storage is for saved photos offline
    for (const { assetId, isFavorite } of page.items) {
      if (changedHearts.has(assetId)) {
        continue;
      }
      if (isFavorite) {
        favorites.add(assetId);
      } else if (isFavorite === false) {
        favorites.delete(assetId);
      }
    }
    if (!abort.signal.aborted) {
      frameFavorites.write(userId, favorites);
    }
    return page;
  }, place);
  let cache: FrameImageCache | undefined;
  const timer = new ControlsTimer((visible) => (controls = visible), CONTROLS_TIMEOUT_MS);
  let layerKey = 0;
  let busy = false;
  let failures = 0;
  let savedIndex = -1;
  // the latest display wins: one that finishes after a newer one started is dropped
  let displays = 0;
  // photos the server refused are never drawn from their saved copy
  const refusedIds = new Set<string>();
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;

  const phase = $derived(nightPhase(now, options, wokenUntil));
  const current = $derived(layers.at(-1));
  const reducedMotion = $derived(prefersReducedMotion());
  const depthEnabled = $derived(!reducedMotion && (depthOverride ?? options.depth));
  const depthHeaders = device ? { 'x-frameleaf-frame-token': device.token } : undefined;
  const toggleDepth = () => {
    depthOverride = !depthEnabled;
  };

  // An upright phone shows one photo at a time.
  const isWide = () => innerWidth / innerHeight > 3 / 4;
  // The preview, unless the screen is wider than about 2560 device pixels.
  const size = () =>
    Math.max(screen.width, screen.height) * (devicePixelRatio || 1) > 2560
      ? AssetMediaSize.Fullsize
      : AssetMediaSize.Preview;
  const urlOf = (item: FrameItemDto) =>
    device ? pairedFrame.imageUrl(item.assetId) : getAssetMediaUrl({ id: item.assetId, size: size() });

  // In the person’s own time format.
  const clockTime = (date: Date) => formatTime(date, { hour: 'numeric', minute: '2-digit' });
  // "11 pm", or "7:30 am" when the minutes matter.
  const plainTime = (time: string) => {
    const date = timeToday(time);
    return formatTime(date, { hour: 'numeric', minute: date.getMinutes() ? '2-digit' : undefined });
  };
  const dateLine = $derived(formatDate(now, { weekday: 'long', month: 'long', day: 'numeric' }));

  const online = () => {
    offline = false;
    failures = 0;
  };

  // Object URLs are kept for the slides on screen (one fading out) and those preloaded, no more.
  const keepHeld = () => {
    const upcoming = queue.upcoming(PRELOAD_SLIDES, isWide(), options.twoUp).flat();
    cache?.keep([...layers.flatMap((layer) => layer.items), ...upcoming].map((item) => item.assetId));
  };

  const show = (items: FrameItemDto[], srcs: string[]) => {
    // checked here, at the one place a photo reaches the screen, so a refusal that lands while a
    // load was on its way still keeps it off
    if (destroyed || items.some((item) => refusedIds.has(item.assetId))) {
      return;
    }
    layers = [...layers.slice(-1), { key: ++layerKey, items, srcs }];
    keepHeld();
  };

  const display = async (items: FrameItemDto[], fromSaved = false) => {
    if (items.length === 0 || !cache) {
      return;
    }
    // ponytail: a photo the server refused stays skipped until the frame reloads (daily) or the feed starts over; no saved
    // copy or held URL stands in for it
    if (items.some((item) => refusedIds.has(item.assetId))) {
      throw Object.assign(new Error('Refused earlier'), { status: 403 });
    }
    const turn = ++displays;
    let srcs: string[];
    try {
      srcs = await Promise.all(items.map((item) => cache!.load(item, urlOf(item), fromSaved)));
    } catch (error) {
      if (isRefused(error)) {
        for (const item of items) {
          refusedIds.add(item.assetId);
        }
      }
      throw error;
    }
    if (turn === displays) {
      show(items, srcs);
      const shown = queue.place(isWide(), options.twoUp);
      if (shown && !abort.signal.aborted) {
        framePlace.write(userId, { ...shown, turnAt });
      }
    }
  };

  // While the server can’t be reached the frame steps through the photos it saved.
  const showSaved = async () => {
    const saved = (cache?.saved ?? []).filter((item) => !refusedIds.has(item.assetId));
    const shown = current?.items[0]?.assetId;
    if (!cache || saved.every((item) => item.assetId === shown)) {
      return;
    }
    // steps through the whole saved list, passing over the photo on screen
    do {
      savedIndex = (savedIndex + 1) % saved.length;
    } while (saved[savedIndex].assetId === shown);
    const item = saved[savedIndex];
    const turn = ++displays;
    try {
      const src = await cache.loadSaved(item);
      if (turn === displays) {
        show([item], [src]);
      }
    } catch {
      // The saved copy is gone; the next step tries another.
    }
  };

  // Signed out: requests in flight stop, and this browser forgets what a sign-out forgets (saved
  // photos and their lists, favourites) so nothing late can write them back.
  const signOut = () => {
    status = 'signed-out';
    abort.abort();
    cache?.forget();
    clearPrivateBrowserState();
    // the rest of a sign-out, without the server call (the session is already gone), so Sign in
    // reaches the login form instead of bouncing back here
    authManager.reset();
    eventManager.emit('AuthLogout');
  };

  // The server no longer knows this frame (401) or an adult removed it (410): it forgets what it saved.
  const isGone = (error: unknown) => !!device && [401, 410].includes(statusOf(error) ?? 0);

  const fail = (error: unknown) => {
    if (destroyed || isAborted(error)) {
      return;
    }
    if (device && isGone(error)) {
      abort.abort();
      cache?.forget();
      device.onGone(statusOf(error) === 410);
      return;
    }
    if (isUnauthorized(error)) {
      signOut();
      return;
    }
    if (isRefused(error)) {
      // A refused feed shows a message and tries again; a refused photo is skipped.
      if (error instanceof FeedError) {
        away = !!device && error.status === 403 && codeOf(error.reason) !== 'frame_access_ended';
        status = 'error';
        scheduleRetry();
      }
      return;
    }
    goOffline();
  };

  const goOffline = () => {
    if (!offline) {
      offline = true;
      failures = 0;
    }
    scheduleRetry();
  };

  // A retry already waiting is left alone, so repeated failures can’t keep pushing it back.
  const scheduleRetry = () => {
    if (destroyed || retryTimer !== undefined) {
      return;
    }
    failures++;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void reconnect();
    }, backoffDelay(failures));
  };

  const reconnect = async () => {
    if (destroyed) {
      return;
    }
    // After a refusal the feed starts over: its cursor may be what was refused.
    const refused = status === 'error';
    if (refused) {
      queue.restart();
    }
    // a feed read for the first time (saved photos may be showing) starts at its first photo
    const fresh = !queue.started;
    try {
      await (fresh ? queue.fill(PRELOAD_SLIDES * 2) : queue.probe());
      if (refused) {
        // photos refused along with the feed are asked for again, and the first one gets a whole turn
        refusedIds.clear();
        turnAt = Date.now();
      }
      online();
      if (fresh || status === 'loading') {
        await begin();
      }
    } catch (error) {
      fail(error);
    }
  };

  const retryNow = () => {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    void reconnect();
  };

  const preload = () => {
    const wide = isWide();
    for (const slide of queue.upcoming(PRELOAD_SLIDES, wide, options.twoUp)) {
      for (const item of slide) {
        if (refusedIds.has(item.assetId)) {
          continue;
        }
        void cache?.load(item, urlOf(item)).catch((error) => {
          if (isGone(error)) {
            fail(error);
          } else if (isRefused(error)) {
            refusedIds.add(item.assetId);
          }
        });
      }
    }
    if (queue.ahead < PRELOAD_SLIDES * 2 + 2) {
      void queue.fill(PRELOAD_SLIDES * 2 + 2).catch(fail);
    }
  };

  const begin = async () => {
    if (queue.empty) {
      status = 'empty';
      return;
    }
    status = 'playing';
    try {
      await display(queue.current(isWide(), options.twoUp));
      preload();
    } catch (error) {
      fail(error);
      // a refused photo is passed over; saved photos stand in only when the server can't be reached
      await (offline && !isRefused(error) ? showSaved() : step(true));
    }
  };

  const step = async (forward = true, skipped = 0): Promise<void> => {
    if (busy || status !== 'playing') {
      return;
    }
    busy = true;
    let refused = false;
    try {
      const wide = isWide();
      let moved = forward ? queue.next(wide, options.twoUp) : queue.previous();
      if (!moved && forward) {
        // saved photos were playing and the feed answers for the first time: start at its first photo
        const fresh = !queue.started;
        await queue.fill(PRELOAD_SLIDES * 2);
        if (fresh) {
          online();
          // begin() may need to step past a refused first photo, which a busy step would ignore
          busy = false;
          await begin();
          return;
        }
        moved = queue.next(wide, options.twoUp);
      }
      if (moved) {
        // a photo shown before is drawn again from its saved copy
        await display(queue.current(wide, options.twoUp), !forward);
        preload();
      }
    } catch (error) {
      fail(error);
      refused = isRefused(error) && !(error instanceof FeedError);
      if (offline && !refused) {
        await showSaved();
      }
    } finally {
      busy = false;
    }
    // a refused photo is passed over, a few at most in a row
    if (refused && skipped < MAX_SKIPS) {
      await step(forward, skipped + 1);
    }
  };

  const exit = () => {
    if (!canLeave) {
      return;
    }
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    }
    void goto(Route.photos());
  };

  const say = (message: typeof toast) => {
    toast = message;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toast = undefined), CONTROLS_TIMEOUT_MS);
  };

  const toggleFavorite = async () => {
    const items = current?.items ?? [];
    if (items.length === 0) {
      return;
    }
    const isFavorite = items.some((item) => !favorites.has(item.assetId));
    try {
      await Promise.all(items.map((item) => updateAsset({ id: item.assetId, updateAssetDto: { isFavorite } })));
      if (status === 'signed-out') {
        return;
      }
      for (const item of items) {
        changedHearts.add(item.assetId);
        if (isFavorite) {
          favorites.add(item.assetId);
        } else {
          favorites.delete(item.assetId);
        }
      }
      frameFavorites.write(userId, favorites);
      say(isFavorite ? 'favorited' : undefined);
    } catch (error) {
      if (isUnauthorized(error)) {
        signOut();
        return;
      }
      say('favorite-failed');
    }
  };

  const wake = () => {
    if (phase === 'asleep') {
      wokenUntil = Date.now() + WAKE_MS;
      now = new Date();
      return;
    }
    timer.poke();
  };

  const onKeydown = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }
    // Space and the arrows belong to a focused button or field; Escape still leaves.
    const onControl = event.target instanceof Element && event.target.matches('button, input, textarea');
    if (onControl && (event.key === ' ' || event.key.startsWith('Arrow'))) {
      return;
    }
    if (status !== 'playing' || phase === 'asleep') {
      if (event.key === 'Escape') {
        exit();
      } else {
        wake();
      }
      return;
    }
    switch (event.key) {
      case 'Escape': {
        exit();
        return;
      }
      case 'ArrowRight': {
        void step(true);
        break;
      }
      case 'ArrowLeft': {
        void step(false);
        break;
      }
      case ' ': {
        event.preventDefault();
        paused = !paused;
        break;
      }
    }
    wake();
  };

  // Photos change at the chosen pace, unless paused or asleep; a turn that ran out meanwhile ends at once.
  $effect(() => {
    if (status !== 'playing' || paused || phase === 'asleep') {
      return;
    }
    const id = setTimeout(
      () => {
        turnAt = Date.now();
        void step(true);
      },
      turnLeft(turnAt, options.intervalSeconds),
    );
    return () => clearTimeout(id);
  });

  onMount(() => {
    cache = new FrameImageCache(userId, {
      headers: device && { 'x-frameleaf-frame-token': device.token },
      signal: abort.signal,
      onNetwork: online,
      onOffline: goOffline,
    });
    for (const id of frameFavorites.read(userId)) {
      favorites.add(id);
    }
    void acquireWakeLock('frame');
    const clock = setInterval(() => (now = new Date()), 15_000);
    // A change in Settings reaches a running frame, and a removed one hears of it however slow its pace.
    const readOptions = async () => {
      options = await loadFrameOptions(device?.token, options, (error) => {
        // refused means no photos either (the frame removed, the access of whoever paired it ended)
        if (device && isRefused(error)) {
          fail(new FeedError(error));
        }
      });
    };
    const look = setInterval(() => void readOptions(), LOOK_MS);
    // A fresh page once a day, once the server answers; else an hour later.
    let reloadTimer: ReturnType<typeof setTimeout>;
    const scheduleReload = (delay: number) => {
      reloadTimer = setTimeout(() => void reloadIfReachable(), delay);
    };
    const reloadIfReachable = async () => {
      try {
        await pingServer({ signal: abort.signal });
      } catch {
        if (!destroyed) {
          scheduleReload(60 * 60 * 1000);
        }
        return;
      }
      location.reload();
    };
    scheduleReload(RELOAD_MS);

    void (async () => {
      options = await loadFrameOptions(device?.token);
      if (!place) {
        turnAt = Date.now();
      }
      try {
        await queue.fill(PRELOAD_SLIDES * 2);
        await begin();
      } catch (error) {
        fail(error);
        if (offline && cache && cache.saved.length > 0) {
          status = 'playing';
          await showSaved();
        }
      }
    })();

    return () => {
      destroyed = true;
      abort.abort();
      clearInterval(clock);
      clearInterval(look);
      clearTimeout(reloadTimer);
      clearTimeout(retryTimer);
      clearTimeout(toastTimer);
      timer.stop();
      cache?.release();
      void releaseWakeLock('frame');
    };
  });
</script>

<svelte:window onkeydown={onKeydown} />

{#snippet caption(item: FrameItemDto)}
  {#if options.captions && item.caption}
    <p class="fr-caption">
      <Icon icon={mdiMapMarkerOutline} size="1.15em" aria-hidden={true} />
      {item.caption}
    </p>
  {/if}
{/snippet}

{#snippet offlineNotice(saved = true)}
  <div class="fr-chip is-block" role="status">
    <Icon icon={mdiWifiOff} size="18" aria-hidden={true} />
    <div>
      <strong>{$t('frameleaf_frame_offline_title')}</strong>
      {#if saved}<span>{$t('frameleaf_frame_offline_body')}</span>{/if}
    </div>
  </div>
{/snippet}

{#snippet clockFace(withDate: boolean)}
  <div class="fr-clock" aria-label={$t('frameleaf_frame_clock')}>
    <strong>{clockTime(now)}</strong>
    {#if withDate}<span>{dateLine}</span>{/if}
  </div>
{/snippet}

{#snippet control(icon: string, label: string, onclick: () => void, extra = '', pressed?: boolean)}
  <button
    type="button"
    class="fr-control {extra}"
    aria-label={label}
    aria-pressed={pressed}
    title={label}
    onclick={(event) => {
      event.stopPropagation();
      onclick();
      timer.poke();
    }}
  >
    <Icon {icon} size="22" aria-hidden={true} />
  </button>
{/snippet}

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div
  class="fr-frame"
  class:is-dim={phase === 'dim' && status === 'playing'}
  class:is-reduced={reducedMotion}
  data-frame-state={phase === 'asleep' && status === 'playing' ? 'asleep' : status}
  onpointermove={(event) => event.pointerType === 'mouse' && wake()}
  onclick={wake}
>
  {#if status === 'loading'}
    <div class="fr-message" role="status">
      <Logo variant="symbol" surface="dark" class="fr-brand" decorative />
      <p class="fr-loading">
        <span class="fr-spinner" aria-hidden="true"></span>
        {$t('frameleaf_frame_loading')}
      </p>
      {#if offline && canLeave}
        <div class="fr-message-actions">
          <button type="button" class="fr-button" onclick={exit}>{$t('frameleaf_frame_exit')}</button>
        </div>
      {/if}
    </div>
    <!-- the first load couldn’t reach the server and nothing was saved yet -->
    {#if offline}{@render offlineNotice(false)}{/if}
  {:else if status === 'empty'}
    <div class="fr-message" role="status">
      <span class="fr-message-icon"><Icon icon={mdiImageOffOutline} size="28" aria-hidden={true} /></span>
      <h1>{$t('frameleaf_frame_empty_title')}</h1>
      <p>{$t('frameleaf_frame_empty_body')}</p>
      {#if canLeave}
        <div class="fr-message-actions">
          {#if FRAME_SETTINGS_URL}
            <a class="fr-button is-primary" href={FRAME_SETTINGS_URL}>{$t('frameleaf_frame_empty_action')}</a>
          {/if}
          <button type="button" class="fr-button" onclick={exit}>{$t('frameleaf_frame_exit')}</button>
        </div>
      {/if}
    </div>
  {:else if status === 'error'}
    <div class="fr-message" role="status">
      <span class="fr-message-icon"><Icon icon={mdiAlertCircleOutline} size="28" aria-hidden={true} /></span>
      <h1>{away ? $t('frameleaf_frame_away_title') : $t('frameleaf_frame_error_title')}</h1>
      <p>{away ? $t('frameleaf_frame_away_body') : $t('frameleaf_frame_error_body')}</p>
      <div class="fr-message-actions">
        <button type="button" class="fr-button is-primary" onclick={retryNow}>{$t('frameleaf_frame_retry')}</button>
        {#if canLeave}
          <button type="button" class="fr-button" onclick={exit}>{$t('frameleaf_frame_exit')}</button>
        {/if}
      </div>
    </div>
  {:else if status === 'signed-out'}
    <div class="fr-message" role="status">
      <span class="fr-message-icon"><Icon icon={mdiAccountClockOutline} size="28" aria-hidden={true} /></span>
      <h1>{$t('frameleaf_frame_signed_out_title')}</h1>
      <p>{$t('frameleaf_frame_signed_out_body')}</p>
      <div class="fr-message-actions">
        <a class="fr-button is-primary" href={Route.login({ continue: Route.frame() })}>
          {$t('frameleaf_frame_sign_in')}
        </a>
      </div>
    </div>
  {:else if phase === 'asleep'}
    <button type="button" class="fr-asleep">
      {@render clockFace(false)}
      <strong>{$t('frameleaf_frame_asleep_title', { values: { time: plainTime(options.nightTo) } })}</strong>
      <span>{$t('frameleaf_frame_asleep_body')}</span>
    </button>
  {:else}
    {#each layers as layer (layer.key)}
      {#if layer.items.length === 2}
        <div class="fr-pair fr-layer">
          {#each layer.items as item, index (item.assetId)}
            <figure>
              <FrameParallax
                src={layer.srcs[index]}
                assetId={item.assetId}
                paired={!!device}
                headers={depthHeaders}
                enabled={depthEnabled}
                {paused}
                {reducedMotion}
                imgClass="fr-pair-img"
              />
              <figcaption>{@render caption(item)}</figcaption>
            </figure>
          {/each}
        </div>
      {:else}
        <FrameParallax
          class="fr-stage fr-layer"
          src={layer.srcs[0]}
          assetId={layer.items[0].assetId}
          paired={!!device}
          headers={depthHeaders}
          enabled={depthEnabled}
          {paused}
          {reducedMotion}
          imgClass="fr-photo"
        />
      {/if}
    {/each}
    {#if current}
      {#if current.items.length === 1}
        <div class="fr-shade" aria-hidden="true"></div>
      {/if}
      <div class="fr-foot">
        {#if current.items.length === 1}{@render caption(current.items[0])}{/if}
        {#if options.clock !== 'off' || phase === 'dim'}
          {@render clockFace(options.clock === 'date' || phase === 'dim')}
        {/if}
      </div>
    {/if}
    {#if offline}
      {@render offlineNotice(!!current)}
    {:else if phase === 'dim'}
      <p class="fr-chip">
        <Icon icon={mdiWeatherNight} size="16" aria-hidden={true} />
        {$t('frameleaf_frame_night', {
          values: { from: plainTime(options.nightFrom), to: plainTime(options.nightTo) },
        })}
      </p>
    {/if}
    {#if controls}
      <div class="fr-top">
        <span class="fr-why">{paused ? $t('frameleaf_frame_paused') : ''}</span>
        <div class="fr-top-actions">
          {#if canLeave}
            {#if FRAME_SETTINGS_URL}
              {@render control(mdiCogOutline, $t('frameleaf_frame_settings'), () => void goto(FRAME_SETTINGS_URL!))}
            {/if}
            {@render control(mdiClose, $t('frameleaf_frame_exit'), exit)}
          {/if}
        </div>
      </div>
      <div class="fr-controls" role="toolbar" aria-label={$t('frameleaf_frame_controls')}>
        {@render control(mdiSkipPrevious, $t('frameleaf_frame_previous'), () => void step(false))}
        {@render control(
          paused ? mdiPlay : mdiPause,
          paused ? $t('frameleaf_frame_play') : $t('frameleaf_frame_pause'),
          () => (paused = !paused),
          'is-main',
        )}
        {@render control(mdiSkipNext, $t('frameleaf_frame_next'), () => void step(true))}
        {#if !reducedMotion}
          <span class="fr-controls-rule" aria-hidden="true"></span>
          {@render control(
            mdiLayersTripleOutline,
            depthEnabled ? $t('frameleaf_frame_depth_off') : $t('frameleaf_frame_depth_on'),
            toggleDepth,
            depthEnabled ? 'is-depth-on' : '',
            depthEnabled,
          )}
        {/if}
        {#if !device}
          <span class="fr-controls-rule" aria-hidden="true"></span>
          {#if current?.items.every((item) => favorites.has(item.assetId))}
            {@render control(mdiHeart, $t('frameleaf_frame_unfavorite'), () => void toggleFavorite(), 'is-on')}
          {:else}
            {@render control(mdiHeartOutline, $t('frameleaf_frame_favorite'), () => void toggleFavorite())}
          {/if}
        {/if}
      </div>
    {/if}
    {#if toast}
      <p class="fr-toast" role="status">
        <Icon icon={mdiHeart} size="18" aria-hidden={true} />
        <span>{toast === 'favorited' ? $t('frameleaf_frame_favorited') : $t('frameleaf_frame_favorite_failed')}</span>
      </p>
    {/if}
  {/if}
</div>

<style>
  .fr-frame {
    --fr-fade: 1.6s;
  }
  .fr-frame.is-reduced {
    --fr-fade: 4s;
  }
  :global(.fr-stage),
  .fr-pair {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
  }
  :global(.fr-photo) {
    object-fit: cover;
  }
  :global(.fr-layer) {
    animation: fr-fade var(--fr-fade) ease both;
  }
  @keyframes fr-fade {
    from {
      opacity: 0;
    }
  }
  .fr-shade {
    position: absolute;
    inset: auto 0 0;
    height: 38%;
    background: linear-gradient(to top, rgb(0 0 0 / 70%), transparent);
    pointer-events: none;
  }
  .fr-foot {
    position: absolute;
    inset: auto 4cqw 5cqh;
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 4cqw;
    pointer-events: none;
  }
  .fr-caption {
    display: inline-flex;
    align-items: center;
    gap: 0.6em;
    margin: 0;
    font-size: clamp(11px, 2.3cqh, 22px);
    font-weight: 500;
    letter-spacing: 0.01em;
    opacity: 0.92;
    text-shadow: 0 1px 8px rgb(0 0 0 / 60%);
  }
  .fr-caption :global(svg) {
    flex: none;
  }
  .fr-clock {
    display: grid;
    justify-items: end;
    gap: 0.6cqh;
    margin-inline-start: auto;
    text-align: end;
    text-shadow: 0 1px 12px rgb(0 0 0 / 60%);
  }
  .fr-clock strong {
    font-size: clamp(26px, 11cqh, 120px);
    font-weight: 300;
    line-height: 1;
    letter-spacing: -0.02em;
    font-variant-numeric: tabular-nums;
  }
  .fr-clock span {
    font-size: clamp(11px, 2.3cqh, 22px);
    opacity: 0.92;
  }

  /* Two upright photos side by side */
  .fr-pair {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0.6cqw;
  }
  .fr-pair figure {
    position: relative;
    margin: 0;
    overflow: hidden;
  }
  .fr-pair figcaption {
    position: absolute;
    inset: auto 0 0;
    padding: 12cqh 4cqw 5cqh;
    background: linear-gradient(to top, rgb(0 0 0 / 70%), transparent);
  }

  /* Night */
  .fr-frame.is-dim :global(.fr-photo),
  .fr-frame.is-dim :global(.fr-pair-img),
  .fr-frame.is-dim :global(.fr-parallax-canvas) {
    filter: brightness(0.3) saturate(0.75) sepia(0.15);
  }
  .fr-frame.is-dim .fr-foot {
    opacity: 0.55;
  }
  .fr-asleep {
    position: absolute;
    inset: 0;
    display: grid;
    place-content: center;
    justify-items: center;
    gap: 2cqh;
    border: 0;
    background: black;
    color: var(--fl-viewer-muted);
    font: inherit;
    cursor: pointer;
  }
  .fr-asleep .fr-clock {
    justify-items: center;
    margin: 0 0 2cqh;
    text-align: center;
    text-shadow: none;
    opacity: 0.6;
  }
  .fr-asleep .fr-clock strong {
    font-size: clamp(34px, 18cqh, 180px);
  }
  .fr-asleep > strong {
    font-size: clamp(12px, 2.6cqh, 22px);
    font-weight: 500;
  }
  .fr-asleep > span {
    font-size: clamp(11px, 2.1cqh, 18px);
  }

  /* Small notes over the photo */
  .fr-chip {
    position: absolute;
    top: 4cqh;
    left: 4cqw;
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    max-width: min(78cqw, 560px);
    margin: 0;
    padding: var(--fl-space-3) var(--fl-space-4);
    border-radius: var(--fl-radius-pill);
    background: rgb(0 0 0 / 60%);
    backdrop-filter: blur(16px);
    font-size: clamp(11px, 2.1cqh, 15px);
  }
  .fr-chip.is-block {
    align-items: flex-start;
    padding: var(--fl-space-4) var(--fl-space-5);
    border-radius: var(--fl-radius-dialog);
  }
  .fr-chip.is-block div {
    display: grid;
    gap: var(--fl-space-1);
  }
  .fr-chip.is-block span {
    opacity: 0.8;
  }
  .fr-chip :global(svg) {
    flex: none;
  }

  /* Controls: shown by a tap, a click, a mouse move or a key; they fade after 4 seconds */
  .fr-top {
    position: absolute;
    inset: 0 0 auto;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-4);
    padding: 3cqh 4cqw 8cqh;
    background: linear-gradient(to bottom, rgb(0 0 0 / 60%), transparent);
    animation: fr-fade 0.3s ease both;
  }
  .fr-why {
    font-size: clamp(11px, 2.2cqh, 17px);
    font-weight: 500;
    text-shadow: 0 1px 8px rgb(0 0 0 / 60%);
  }
  .fr-top-actions {
    display: flex;
    gap: var(--fl-space-2);
  }
  .fr-controls {
    position: absolute;
    left: 50%;
    bottom: 18cqh;
    transform: translateX(-50%);
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    padding: var(--fl-space-2);
    border: 1px solid rgb(0 0 0 / 20%);
    border-radius: var(--fl-radius-pill);
    background: rgb(0 0 0 / 60%);
    backdrop-filter: blur(20px) saturate(160%);
    animation: fr-fade 0.3s ease both;
  }
  .fr-control {
    display: grid;
    place-items: center;
    width: 48px;
    height: 48px;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: white;
    cursor: pointer;
  }
  .fr-control:hover,
  .fr-control:focus-visible {
    background: color-mix(in srgb, white 18%, transparent);
    outline: none;
  }
  .fr-control:focus-visible {
    box-shadow: 0 0 0 2px white;
  }
  .fr-control.is-main {
    width: 56px;
    height: 56px;
    background: white;
    color: black;
  }
  .fr-control.is-on {
    color: var(--fl-danger);
  }
  .fr-control.is-depth-on {
    color: var(--fl-accent);
    background: color-mix(in srgb, var(--fl-accent) 22%, transparent);
  }
  .fr-top .fr-control {
    background: rgb(0 0 0 / 50%);
  }
  .fr-controls-rule {
    width: 1px;
    height: 28px;
    margin: 0 var(--fl-space-1);
    background: color-mix(in srgb, white 25%, transparent);
  }
  .fr-toast {
    position: absolute;
    left: 50%;
    bottom: 6cqh;
    transform: translateX(-50%);
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    width: max-content;
    max-width: 88cqw;
    margin: 0;
    padding: var(--fl-space-3) var(--fl-space-5);
    border-radius: var(--fl-radius-pill);
    background: rgb(0 0 0 / 80%);
    backdrop-filter: blur(16px);
    font-size: clamp(11px, 2.1cqh, 15px);
  }
  .fr-frame:has(.fr-toast) .fr-foot {
    bottom: 16cqh;
  }
  .fr-frame:has(.fr-controls) .fr-foot {
    bottom: 5cqh;
  }
  .fr-frame:has(.fr-controls):has(.fr-toast) .fr-toast {
    bottom: 32cqh;
  }

  .fr-loading {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
  }
  .fr-spinner {
    flex: none;
    width: 16px;
    height: 16px;
    border: 2px solid color-mix(in srgb, currentColor 30%, transparent);
    border-top-color: currentColor;
    border-radius: 50%;
    animation: fr-spin 0.9s linear infinite;
  }
  @keyframes fr-spin {
    to {
      transform: rotate(360deg);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .fr-top,
    .fr-controls {
      animation: none;
    }
    .fr-spinner {
      animation-duration: 2.4s;
    }
  }
  @media (max-width: 760px) {
    .fr-controls {
      gap: var(--fl-space-1);
    }
    .fr-control {
      width: 44px;
      height: 44px;
    }
  }
  /* A phone held upright: caption above the clock, controls a little higher */
  @container (max-aspect-ratio: 3 / 4) {
    .fr-foot {
      flex-direction: column;
      align-items: flex-start;
      gap: 2cqh;
    }
    .fr-clock {
      order: -1;
      justify-items: start;
      margin: 0;
      text-align: start;
    }
    .fr-clock strong {
      font-size: 9cqh;
    }
    .fr-controls {
      bottom: 22cqh;
    }
  }
</style>
