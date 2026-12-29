<script lang="ts">
  /**
   * FL-1082: Animate or Restyle, as a full-screen sheet over whatever opened it (prototype `CreateFlow`): the photo
   * on the left, the choices on the right, the price always in view. Continue opens the AI Wallet confirmation (the
   * shared CloudJobDialog with a set price), then the work is followed here until it is ready, declined, failed or
   * cancelled. It can be closed at any time: the work carries on and waits in Create.
   *
   * Every price is the server's: the estimate's `perResult` while choosing, and what the finished job says was taken.
   * Each way it can end says plainly whether money was taken (the mock's money table).
   */
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import './create.css';
  import { goto } from '$app/navigation';
  import CloudJobDialog, { type FixedPrice } from '$lib/components/frameleaf/cloud/CloudJobDialog.svelte';
  import FormatMessage from '$lib/elements/FormatMessage.svelte';
  import { formatUsd } from '$lib/frameleaf/cloud-ml';
  import {
    CREATE_DEFAULT_MOVEMENT,
    CREATE_DEFAULT_STRENGTH,
    CREATE_DEFAULT_STYLE,
    CREATE_HINT_LIMIT,
    CREATE_LENGTHS,
    CREATE_MOVEMENTS,
    CREATE_STYLES,
    batchCount,
    confirmNoteKey,
    estimateLabel,
    isProblemStep,
    jobOutcome,
    leftAfter,
    movementLineKey,
    movementNameKey,
    payLabelKey,
    priceNoteKey,
    problemCopy,
    roundUsd,
    shortfall,
    stepForError,
    strengthValue,
    styleLineKey,
    styleNameKey,
    timeLeft,
    type CreateFlowStep,
    type CreateKind,
    type CreateLength,
    type CreateMovement,
    type CreateOutcome,
    type CreateProblemAction,
    type CreateStyle,
  } from '$lib/frameleaf/create';
  import { createPrices, priceKey } from '$lib/frameleaf/create-prices.svelte';
  import { prefersReducedMotion } from '$lib/frameleaf/motion';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { getCloudManager } from '$lib/managers/get-cloud-manager.svelte';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl, getAssetPlaybackUrl } from '$lib/utils';
  import {
    AssetMediaSize,
    CloudCreateKind,
    CloudMlJobPurpose,
    CloudMlJobStage,
    cancelMediaOperation,
    discardAssetCreation,
    estimateCloudMlJob,
    getAssetInfo,
    getCloudCreation,
    getCloudCreations,
    restoreAssets,
    type AssetResponseDto,
    type CloudCreateMovement,
    type CloudCreateRequestDto,
    type CloudCreateStyle,
    type CloudCreationJobDto,
    type CloudMlJobEstimateRequestDto,
    type CloudMlJobEstimateResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAlertCircleOutline,
    mdiArrowLeft,
    mdiCheckCircleOutline,
    mdiCloseCircleOutline,
    mdiCloudOutline,
    mdiContentSaveOutline,
    mdiCreationOutline,
    mdiImageMultipleOutline,
    mdiInformationOutline,
    mdiLinkVariant,
    mdiMotionPlayOutline,
    mdiMovieEditOutline,
    mdiPaletteOutline,
    mdiPause,
    mdiPlay,
    mdiRefresh,
    mdiRepeat,
    mdiShieldAlertOutline,
    mdiTrashCanOutline,
    mdiWalletOutline,
    mdiWifiOff,
  } from '@mdi/js';
  import { onDestroy, onMount, untrack } from 'svelte';
  import { t } from '$lib/frameleaf/american';
  import { type Translations } from 'svelte-i18n';
  import CreateCompare from './CreateCompare.svelte';
  import CreateLooks from './CreateLooks.svelte';
  import CreateMotion from './CreateMotion.svelte';
  import CreateStyled from './CreateStyled.svelte';

  export type CreatePhoto = { id: string; name: string };

  let {
    kind,
    photos,
    onClose,
    onChanged,
  }: {
    kind: CreateKind;
    /** The photos it starts from. Animate takes the first; Restyle the first 20. */
    photos: CreatePhoto[];
    onClose: () => void;
    /** A job started or ended, so a list of them (the hub) can read them again. */
    onChanged?: () => void;
  } = $props();

  const POLL_MS = 2000;
  const ICON: Record<CreateKind, string> = { animate: mdiMotionPlayOutline, restyle: mdiPaletteOutline };

  const count = $derived(kind === 'restyle' ? batchCount(photos.length) : 1);
  const used = $derived(photos.slice(0, count));
  const first = $derived(photos[0]);
  const many = $derived(count > 1);
  /** The selection bar knows ids only, so the name of a single photo is read here. */
  let readName = $state('');
  const firstName = $derived(first.name || readName);
  const reduced = prefersReducedMotion();

  let step = $state<CreateFlowStep>('choose');
  let movement = $state<CreateMovement>(CREATE_DEFAULT_MOVEMENT);
  let seconds = $state<CreateLength>(5);
  let hint = $state('');
  let style = $state<CreateStyle>(CREATE_DEFAULT_STYLE);
  let strength = $state(CREATE_DEFAULT_STRENGTH);

  /* ------------------------------------------------------------------ where the work goes, and its price */
  let destinationId = $state<string | null>(createPrices.destinationId);
  let available = $state<boolean | null>(createPrices.available);
  let estimate = $state<CloudMlJobEstimateResponseDto | null>(null);
  let estimating = $state(false);
  let estimateFailed = $state(false);
  let wallet = $state<number | null>(null);
  let confirmOpen = $state(false);

  const createRequest = (lengthSeconds: CreateLength = seconds): CloudCreateRequestDto =>
    kind === 'animate'
      ? {
          kind: CloudCreateKind.Animate,
          movement: movement as CloudCreateMovement,
          lengthSeconds,
          ...(hint.trim() && { hint: hint.trim().slice(0, CREATE_HINT_LIMIT) }),
        }
      : {
          kind: CloudCreateKind.Restyle,
          style: style as CloudCreateStyle,
          strength: strengthValue(strength),
          ...(many && { assetIds: used.map((photo) => photo.id) }),
        };

  const estimateRequest = (lengthSeconds: CreateLength = seconds): CloudMlJobEstimateRequestDto | null =>
    destinationId
      ? {
          assetId: first.id,
          destinationId,
          // required by the schema; the server ignores them for Create
          purpose: CloudMlJobPurpose.Restoration,
          stage: CloudMlJobStage.Full,
          create: createRequest(lengthSeconds),
        }
      : null;

  /** What the confirmation prices: always the choices on screen. */
  const request = $derived(estimateRequest());

  let estimateTurn = 0;
  let estimateTimer: ReturnType<typeof setTimeout> | undefined;
  const runEstimate = async () => {
    const body = estimateRequest();
    if (!body) {
      return;
    }
    const turn = ++estimateTurn;
    estimating = true;
    estimateFailed = false;
    try {
      const next = await estimateCloudMlJob({ cloudMlJobEstimateRequestDto: body });
      if (turn !== estimateTurn) {
        return;
      }
      estimate = next;
      wallet = next.availableUsd;
      createPrices.remember(priceKey(kind, seconds), next.perResult);
      void primeOtherLength();
    } catch {
      if (turn === estimateTurn) {
        estimate = null;
        estimateFailed = true;
      }
    } finally {
      if (turn === estimateTurn) {
        estimating = false;
      }
    }
  };

  /** The Length choice shows both prices: the other length is priced once, quietly. */
  let otherPriced = false;
  const primeOtherLength = async () => {
    if (kind !== 'animate' || otherPriced) {
      return;
    }
    otherPriced = true;
    const other: CreateLength = seconds === 5 ? 10 : 5;
    if (createPrices.unit(priceKey('animate', other)) !== null) {
      return;
    }
    const body = estimateRequest(other);
    if (!body) {
      return;
    }
    try {
      const priced = await estimateCloudMlJob({ cloudMlJobEstimateRequestDto: body });
      createPrices.remember(priceKey('animate', other), priced.perResult);
    } catch {
      // that option shows without a figure until it is chosen
    }
  };

  // Each change of a choice is priced again, a moment after the last one.
  $effect(() => {
    void [movement, seconds, style, strength, destinationId];
    if (untrack(() => step) !== 'choose') {
      return;
    }
    clearTimeout(estimateTimer);
    estimateTimer = setTimeout(() => void runEstimate(), 250);
    return () => clearTimeout(estimateTimer);
  });

  const price = $derived(estimate?.perResult ?? null);
  const priceUsd = $derived(price?.totalUsd ?? null);

  /* ------------------------------------------------------------------ the job */
  let operationId = $state<string | null>(null);
  let job = $state<CloudCreationJobDto | null>(null);
  let outcome = $state<CreateOutcome | null>(null);
  let results = $state<AssetResponseDto[]>([]);
  /** The AI Wallet when the work was confirmed, for "$12.00 left". */
  let walletBefore = $state<number | null>(null);
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let alive = true;

  const stopPolling = () => clearTimeout(pollTimer);

  const follow = async () => {
    if (!operationId || !alive) {
      return;
    }
    try {
      const next = await getCloudCreation({ id: operationId });
      failures = 0;
      job = next;
      const read = jobOutcome(next);
      outcome = read;
      if (read.step === 'progress') {
        pollTimer = setTimeout(() => void follow(), POLL_MS);
        return;
      }
      step = read.step;
      onChanged?.();
      if (read.resultAssetIds.length > 0) {
        void readResults(read.resultAssetIds);
      }
    } catch {
      failures++;
      if (failures >= 3) {
        // the work was sent and may still be made and paid for: never a money line or a second try here
        step = 'lost';
        return;
      }
      pollTimer = setTimeout(() => void follow(), POLL_MS);
    }
  };

  const readResults = async (ids: string[]) => {
    const read = await Promise.allSettled(ids.map((id) => getAssetInfo({ id })));
    results = read.flatMap((entry) => (entry.status === 'fulfilled' ? [entry.value] : []));
  };

  const started = (submitted: { operationId: string }) => {
    operationId = submitted.operationId;
    job = null;
    outcome = null;
    results = [];
    walletBefore = estimate?.availableUsd ?? wallet;
    step = 'progress';
    onChanged?.();
    stopPolling();
    void follow();
  };

  const cancel = async () => {
    if (!operationId) {
      return;
    }
    stopPolling();
    try {
      await cancelMediaOperation({ id: operationId });
      step = 'cancelled';
      onChanged?.();
    } catch {
      // the cancel may not have reached the work, which may still be made and paid for
      step = 'lost';
    }
  };

  /** A discard or put-back that did not go through: the step stays, with this said under its buttons. */
  let actionError = $state<Translations | null>(null);

  const discard = async () => {
    const ids = outcome?.resultAssetIds ?? [];
    actionError = null;
    try {
      await Promise.all(ids.map((id) => discardAssetCreation({ id })));
      step = 'discarded';
      onChanged?.();
    } catch {
      actionError = 'frameleaf_create_discard_error';
    }
  };

  const putBack = async () => {
    const ids = outcome?.resultAssetIds ?? [];
    actionError = null;
    try {
      await restoreAssets({ bulkIdsDto: { ids } });
      step = 'result';
      onChanged?.();
    } catch {
      actionError = 'frameleaf_create_put_back_error';
    }
  };

  /** A new result at the full price: back to the choices, priced and confirmed again (owner decision 15). */
  const again = () => {
    stopPolling();
    operationId = null;
    job = null;
    outcome = null;
    results = [];
    actionError = null;
    step = 'choose';
    if (destinationId === null) {
      // where the work goes was never read: read it, and the estimate follows
      void loadHub();
      return;
    }
    void runEstimate();
  };

  /** Straight to the confirmation with the same choices (Try again after a failure, or offline). */
  const retry = () => {
    again();
    if (destinationId === null) {
      return;
    }
    step = 'confirm';
    confirmOpen = true;
  };

  const openConfirm = () => {
    if (!request || !estimate) {
      return;
    }
    step = 'confirm';
    confirmOpen = true;
  };

  const addCredit = () =>
    getCloudManager.open('processing', {
      creditNeeded: priceUsd ?? job?.quotedTotalUsd ?? null,
      onDone: () => again(),
    });

  const openStudio = () => {
    const ids = outcome?.resultAssetIds ?? [];
    void goto(Route.studio({ assetIds: ids }));
  };

  /** Where the work goes and what the AI Wallet holds; the choices are priced once it is known. */
  const loadHub = async () => {
    try {
      const hub = await getCloudCreations();
      createPrices.rememberHub(hub);
      destinationId = hub.destinationId;
      available = hub.available;
      wallet ??= hub.availableUsd;
    } catch (error) {
      step = stepForError(error);
    }
  };

  /* ------------------------------------------------------------------ the sheet */
  let dialog = $state<HTMLDialogElement>();
  let shown = $state(false);
  onMount(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialog?.showModal();
    dialog?.focus();
    shown = true;
    if (!first.name) {
      void getAssetInfo({ id: first.id })
        .then((asset) => (readName = asset.originalFileName))
        .catch(() => undefined);
    }
    if (destinationId === null || available === null) {
      void loadHub();
    }
    return () => {
      if (dialog?.open) {
        dialog.close();
      }
      if (previous?.isConnected) {
        previous.focus();
      }
    };
  });
  onDestroy(() => {
    alive = false;
    stopPolling();
    clearTimeout(estimateTimer);
    estimateTurn++;
  });

  /* ------------------------------------------------------------------ what it says */
  const kindName = $derived($t(kind === 'animate' ? 'frameleaf_create_animate' : 'frameleaf_create_restyle'));
  const subtitle = $derived(many ? $t('frameleaf_create_photos_count', { values: { count } }) : firstName);
  const choosing = $derived(step === 'choose' || step === 'confirm');
  const problem = $derived(isProblemStep(step) ? problemCopy(step, { kind, count, made: outcome?.made ?? 0 }) : null);
  const paid = $derived(outcome?.paidUsd ?? 0);
  const quoted = $derived(priceUsd ?? job?.quotedTotalUsd ?? 0);
  const unitUsd = $derived(job?.unitUsd ?? price?.unitUsd ?? null);
  const label = $derived(estimateLabel(kind, seconds, count));
  const pay = $derived(payLabelKey(kind, count));
  const choiceLine = $derived(
    kind === 'animate'
      ? $t('frameleaf_create_choice_animate', {
          values: { movement: $t(movementNameKey(movement)), seconds },
        })
      : $t('frameleaf_create_choice_restyle', { values: { style: $t(styleNameKey(style)), strength } }),
  );
  const fixedPrice: FixedPrice = $derived({
    priceNote: (perResult) =>
      [
        perResult.sample ? `${$t('frameleaf_create_sample_price')}.` : '',
        $t(priceNoteKey(kind, count), {
          values: { seconds, count, unit: formatUsd(perResult.unitUsd) },
        }),
      ]
        .filter(Boolean)
        .join(' '),
    payLabel: (amount) => `${$t(pay.key, { values: pay.values })} · ${amount}`,
    note: $t(confirmNoteKey(kind, count)),
  });
  const againLine = $derived.by(() => {
    const unit = unitUsd ?? 0;
    const total = formatUsd(roundUsd(unit * count));
    const priceLine =
      kind === 'animate'
        ? $t('frameleaf_create_price_line_clip', { values: { price: total, seconds } })
        : many
          ? $t('frameleaf_create_price_line_photos', { values: { price: total, count, unit: formatUsd(unit) } })
          : $t('frameleaf_create_price_line_photo', { values: { price: total } });
    return $t(kind === 'animate' ? 'frameleaf_create_again_line_animate' : 'frameleaf_create_again_line_restyle', {
      values: { price: priceLine, count },
    });
  });
  const progress = $derived(Math.max(0, Math.min(100, Math.round(job?.progress ?? 0))));
  const doneCount = $derived(job?.items.filter((item) => item.status === 'done').length ?? 0);
  const left = $derived(timeLeft(job?.etaSeconds));

  const preview = (id: string) => getAssetMediaUrl({ id, size: AssetMediaSize.Preview });
  const thumb = (id: string) => getAssetMediaUrl({ id, size: AssetMediaSize.Thumbnail });

  /* ------------------------------------------------------------------ the clip player */
  let video = $state<HTMLVideoElement>();
  let playing = $state(!reduced);
  let currentTime = $state(0);
  let duration = $state(0);
  const clock = (value: number) => {
    const whole = Math.max(0, Math.round(value || 0));
    return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
  };
  const togglePlay = () => {
    if (!video) {
      return;
    }
    if (video.paused) {
      void video.play();
      playing = true;
    } else {
      video.pause();
      playing = false;
    }
  };
  const resultId = $derived(outcome?.resultAssetIds[0] ?? null);
  const resultName = $derived(results.find((asset) => asset.id === resultId)?.originalFileName ?? '');

  const runAction = (action: CreateProblemAction) => {
    switch (action) {
      case 'add-credit': {
        addCredit();
        break;
      }
      case 'close':
      case 'choose-another': {
        onClose();
        break;
      }
      case 'see-results': {
        step = 'result';
        break;
      }
      case 'try-again': {
        retry();
        break;
      }
      case 'start-again': {
        again();
        break;
      }
    }
  };
  const ACTION_KEY: Record<CreateProblemAction, Translations> = {
    'add-credit': 'frameleaf_create_add_credit',
    close: 'close',
    'see-results': 'frameleaf_create_see_results',
    'choose-another': 'frameleaf_create_choose_another',
    'try-again': 'frameleaf_create_try_again',
    'start-again': 'frameleaf_create_start_again',
  };
  const PROBLEM_ICON = {
    short: mdiWalletOutline,
    refused: mdiShieldAlertOutline,
    failed: mdiAlertCircleOutline,
    cancelled: mdiCloseCircleOutline,
    offline: mdiWifiOff,
    lost: mdiAlertCircleOutline,
  } as const;
</script>

<dialog
  bind:this={dialog}
  class="crt-flow fl-scope"
  tabindex="-1"
  aria-label="{kindName}: {subtitle}"
  data-testid="create-flow"
  onkeydown={(event) => event.stopPropagation()}
  oncancel={(event) => {
    event.preventDefault();
    if (!confirmOpen) {
      onClose();
    }
  }}
>
  <CreateLooks />
  <header class="crt-flow-head">
    <button type="button" class="crt-icon-button" aria-label={$t('close')} onclick={onClose}>
      <Icon icon={mdiArrowLeft} size="21" aria-hidden />
    </button>
    <div class="crt-flow-title">
      <strong><Icon icon={ICON[kind]} size="18" aria-hidden /> {kindName}</strong>
      <span>{subtitle}</span>
    </div>
    {#if wallet !== null}
      <button
        type="button"
        class="crt-wallet"
        title={$t('frameleaf_create_wallet_add_title')}
        onclick={() => getCloudManager.open('processing', { onDone: () => void runEstimate() })}
      >
        <Icon icon={mdiWalletOutline} size="16" aria-hidden />
        <span>{$t('frameleaf_create_wallet')}</span>
        <strong>{formatUsd(wallet, 2)}</strong>
      </button>
    {/if}
  </header>

  <div class="crt-flow-body">
    <!-- the photo, or the photos -->
    <div class="crt-stage">
      {#if many}
        <div class="crt-batch" class:is-dim={['progress', 'failed', 'cancelled', 'offline'].includes(step)}>
          {#if ['result', 'saved', 'refused'].includes(step) && outcome}
            {#each job?.items ?? [] as item, index (index)}
              {#if item.status === 'done' && item.resultAssetId}
                <span><img src={thumb(item.resultAssetId)} alt="" /></span>
              {:else if step === 'refused' && item.status === 'refused'}
                <span class="is-declined">
                  {#if item.sourceAssetId}<img src={thumb(item.sourceAssetId)} alt="" />{/if}
                  <em>{$t('frameleaf_create_declined')}</em>
                </span>
              {/if}
            {/each}
          {:else}
            {#each used as photo (photo.id)}
              <span>
                {#if choosing}
                  <CreateStyled src={thumb(photo.id)} {style} {strength} />
                {:else}
                  <img src={thumb(photo.id)} alt="" />
                {/if}
              </span>
            {/each}
          {/if}
        </div>
      {:else if kind === 'animate'}
        <div class="crt-frame" class:is-dim={!!problem || step === 'progress' || step === 'discarded'}>
          {#if (step === 'result' || step === 'saved') && resultId}
            <video
              bind:this={video}
              bind:currentTime
              bind:duration
              src={getAssetPlaybackUrl({ id: resultId })}
              poster={preview(resultId)}
              loop
              muted
              playsinline
              autoplay={!reduced}
              onplay={() => (playing = true)}
              onpause={() => (playing = false)}
            ></video>
            <div class="crt-player">
              <button
                type="button"
                aria-label={$t(playing ? 'frameleaf_create_pause' : 'frameleaf_create_play')}
                onclick={togglePlay}
              >
                <Icon icon={playing ? mdiPause : mdiPlay} size="20" aria-hidden />
              </button>
              <span class="crt-player-bar is-live">
                <span style:width="{duration ? (currentTime / duration) * 100 : 0}%"></span>
              </span>
              <span class="crt-player-time">{clock(duration || seconds)}</span>
              <span class="crt-player-loop"
                ><Icon icon={mdiRepeat} size="16" aria-hidden /> {$t('frameleaf_create_loops')}</span
              >
            </div>
          {:else if choosing}
            <CreateMotion src={preview(first.id)} {movement} />
            <span class="crt-chip">{$t('frameleaf_create_preview_chip')}</span>
          {:else}
            <img src={preview(first.id)} alt="" />
          {/if}
          {#if step === 'progress'}<span class="crt-shimmer" aria-hidden="true"></span>{/if}
        </div>
      {:else if choosing}
        <CreateCompare beforeSrc={preview(first.id)}>
          {#snippet after()}
            <CreateStyled src={preview(first.id)} {style} {strength} />
          {/snippet}
        </CreateCompare>
      {:else if step === 'result' && resultId}
        <CreateCompare beforeSrc={preview(first.id)}>
          {#snippet after()}
            <span class="crt-styled"><img src={preview(resultId)} alt="" draggable="false" /></span>
          {/snippet}
        </CreateCompare>
      {:else}
        <div class="crt-frame" class:is-dim={!!problem || step === 'progress' || step === 'discarded'}>
          <img src={step === 'saved' && resultId ? preview(resultId) : preview(first.id)} alt="" />
          {#if step === 'progress'}<span class="crt-shimmer" aria-hidden="true"></span>{/if}
        </div>
      {/if}
    </div>

    <!-- the choices, the state, the money -->
    <aside class="crt-panel">
      {#if available === false}
        <div class="crt-panel-scroll">
          <div class="crt-status">
            <h3><Icon icon={mdiCloudOutline} size="20" aria-hidden /> {$t('frameleaf_create_not_linked_title')}</h3>
            <p class="crt-help">
              {$t(authManager.user.isAdmin ? 'frameleaf_create_not_linked_flow' : 'frameleaf_create_not_linked_member')}
            </p>
          </div>
          <div class="crt-actions">
            {#if authManager.user.isAdmin}
              <button
                type="button"
                class="button primary"
                onclick={() =>
                  getCloudManager.open('processing', {
                    onDone: () => {
                      available = null;
                      createPrices.reset();
                      void getCloudCreations().then((hub) => {
                        createPrices.rememberHub(hub);
                        destinationId = hub.destinationId;
                        available = hub.available;
                      });
                    },
                  })}>{$t('frameleaf_create_set_up_cloud')}</button
              >
            {/if}
            <button type="button" class="button" onclick={onClose}>{$t('close')}</button>
          </div>
        </div>
      {:else if choosing}
        <div class="crt-panel-scroll">
          {#if kind === 'animate'}
            <section class="crt-section">
              <h3>{$headingName($t('frameleaf_create_movement'))}</h3>
              <div class="crt-tiles" role="radiogroup" aria-label={$t('frameleaf_create_movement')}>
                {#each CREATE_MOVEMENTS as item (item)}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={movement === item}
                    class="crt-tile"
                    onclick={() => (movement = item)}
                  >
                    <CreateMotion src={thumb(first.id)} movement={item} />
                    <strong>{$t(movementNameKey(item))}</strong>
                  </button>
                {/each}
              </div>
              <p class="crt-help">{$t(movementLineKey(movement))}</p>
            </section>
            <section class="crt-section">
              <h3>{$headingName($t('frameleaf_create_length'))}</h3>
              <div class="crt-seg" role="radiogroup" aria-label={$t('frameleaf_create_length')}>
                {#each CREATE_LENGTHS as value (value)}
                  {@const unit = createPrices.unit(priceKey('animate', value))}
                  <button type="button" role="radio" aria-checked={seconds === value} onclick={() => (seconds = value)}>
                    <strong>{$t('frameleaf_create_seconds', { values: { seconds: value } })}</strong>
                    {#if unit !== null}<small>{formatUsd(unit)}</small>{/if}
                  </button>
                {/each}
              </div>
            </section>
            <section class="crt-section">
              <h3>
                <label for="crt-hint">{$headingName($t('frameleaf_create_hint'))}</label>
                <small>{$t('frameleaf_create_optional')}</small>
              </h3>
              <input
                id="crt-hint"
                class="crt-input"
                type="text"
                maxlength={CREATE_HINT_LIMIT}
                bind:value={hint}
                placeholder={$t('frameleaf_create_hint_placeholder')}
                onchange={() => void runEstimate()}
              />
              <p class="crt-help">{$t('frameleaf_create_hint_help')}</p>
            </section>
          {:else}
            <section class="crt-section">
              <h3>{$headingName($t('frameleaf_create_style'))}</h3>
              <div class="crt-tiles is-styles" role="radiogroup" aria-label={$t('frameleaf_create_style')}>
                {#each CREATE_STYLES as item (item)}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={style === item}
                    class="crt-tile"
                    onclick={() => (style = item)}
                  >
                    <CreateStyled src={thumb(first.id)} style={item} strength={85} />
                    <strong>{$t(styleNameKey(item))}</strong>
                  </button>
                {/each}
              </div>
              <p class="crt-help">{$t(styleLineKey(style))}</p>
            </section>
            <section class="crt-section">
              <h3>
                <label for="crt-strength">{$headingName($t('frameleaf_create_strength'))}</label>
                <small>{strength}%</small>
              </h3>
              <input
                id="crt-strength"
                class="crt-range"
                type="range"
                min="10"
                max="100"
                step="5"
                bind:value={strength}
              />
              <div class="crt-range-ends">
                <span>{$t('frameleaf_create_strength_low')}</span>
                <span>{$t('frameleaf_create_strength_high')}</span>
              </div>
            </section>
            {#if many}
              <p class="crt-help">
                {$t('frameleaf_create_batch_help')}
                {#if photos.length > count}
                  {$t('frameleaf_create_batch_over', { values: { limit: count, total: photos.length } })}
                {/if}
              </p>
            {/if}
          {/if}
        </div>
        <footer class="crt-panel-foot">
          <div class="crt-estimate" aria-live="polite">
            <div>
              <span>
                {$t(label.key, {
                  values: { ...label.values, price: price ? formatUsd(price.unitUsd) : '' },
                })}
              </span>
              <strong aria-busy={estimating}>{priceUsd === null ? '' : formatUsd(priceUsd)}</strong>
            </div>
            {#if estimateFailed}
              <p role="alert">{$t('frameleaf_create_estimate_error')}</p>
            {:else}
              <p>
                {#if price?.sample}<span class="crt-sample is-small">{$t('frameleaf_create_sample_price')}</span>{/if}
                {$t(
                  (many
                    ? 'frameleaf_create_estimate_note_many'
                    : `frameleaf_create_estimate_note_${kind}`) as Translations,
                  {
                    values: { wallet: formatUsd(wallet ?? 0, 2) },
                  },
                )}
              </p>
            {/if}
          </div>
          {#if estimateFailed}
            <button type="button" class="button" onclick={() => void runEstimate()}>
              <Icon icon={mdiRefresh} size="18" aria-hidden />
              {$t('frameleaf_create_try_again')}
            </button>
          {:else}
            <button
              type="button"
              class="button primary"
              disabled={!estimate || estimating || !request}
              onclick={openConfirm}
            >
              {$t('frameleaf_create_continue')}
            </button>
          {/if}
        </footer>
      {:else if step === 'progress'}
        <div class="crt-panel-scroll">
          <div class="crt-status" role="status">
            <h3>
              {kind === 'animate'
                ? $t('frameleaf_create_progress_title_animate')
                : many
                  ? $t('frameleaf_create_progress_title_many', { values: { count } })
                  : $t('frameleaf_create_progress_title_restyle')}
            </h3>
            <div
              class="crt-bar"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progress}
              aria-label={$t('frameleaf_create_progress_label')}
            >
              <span style:width="{progress}%"></span>
            </div>
            <p class="crt-help">
              {many ? $t('frameleaf_create_progress_done_of', { values: { done: doneCount, count } }) : `${progress}%`} ·
              {$t(left.key, { values: left.values })}
            </p>
          </div>
          <p class="crt-note">
            <Icon icon={mdiInformationOutline} size="18" aria-hidden />
            <span>
              <FormatMessage key="frameleaf_create_progress_close_note">
                {#snippet children({ tag, message })}
                  {#if tag === 'create'}
                    <a href={Route.create()}>{message}</a>
                  {:else if tag === 'activity'}
                    <a href={Route.activity()}>{message}</a>
                  {:else}
                    {message}
                  {/if}
                {/snippet}
              </FormatMessage>
            </span>
          </p>
          <p class="crt-money is-none">
            <Icon icon={mdiCheckCircleOutline} size="18" aria-hidden />
            <span>
              {$t(
                (many
                  ? 'frameleaf_create_progress_money_many'
                  : `frameleaf_create_progress_money_${kind}`) as Translations,
                {
                  values: { price: formatUsd(quoted) },
                },
              )}
            </span>
          </p>
          <div class="crt-actions">
            <button type="button" class="button primary" onclick={onClose}
              >{$t('frameleaf_create_close_carry_on')}</button
            >
            <button type="button" class="button" onclick={() => void cancel()}>{$t('cancel')}</button>
          </div>
        </div>
      {:else if step === 'result'}
        <div class="crt-panel-scroll">
          <div class="crt-status">
            <h3>
              {kind === 'animate'
                ? $t('frameleaf_create_result_title_animate')
                : many
                  ? $t('frameleaf_create_result_title_many', { values: { count: outcome?.made ?? 0 } })
                  : $t('frameleaf_create_result_title_restyle')}
            </h3>
            <p class="crt-help">
              {kind === 'animate'
                ? $t('frameleaf_create_result_line_animate', {
                    values: { movement: $t(movementNameKey(movement)), seconds },
                  })
                : $t('frameleaf_create_result_line_restyle', { values: { style: $t(styleNameKey(style)), strength } })}
            </p>
          </div>
          <p class="crt-money is-taken">
            <Icon icon={mdiWalletOutline} size="18" aria-hidden />
            <span>
              {walletBefore === null
                ? $t('frameleaf_create_taken', { values: { price: formatUsd(paid) } })
                : $t('frameleaf_create_taken_left', {
                    values: { price: formatUsd(paid), left: formatUsd(leftAfter(walletBefore, paid), 2) },
                  })}
            </span>
          </p>
          <div class="crt-actions">
            <button type="button" class="button primary" onclick={() => (step = 'saved')}>
              <Icon icon={mdiContentSaveOutline} size="18" aria-hidden />
              {$t(many ? 'frameleaf_create_save_all' : 'frameleaf_create_save')}
            </button>
            <button type="button" class="button crt-wide-only" onclick={openStudio}>
              <Icon icon={mdiMovieEditOutline} size="18" aria-hidden />
              {$t('frameleaf_create_open_in_studio')}
            </button>
            <button type="button" class="button" onclick={again}>
              <Icon icon={mdiRefresh} size="18" aria-hidden />
              {$t(kind === 'animate' ? 'frameleaf_create_try_again' : 'frameleaf_create_try_another_style')}
            </button>
            <button type="button" class="button" onclick={() => void discard()}>
              <Icon icon={mdiTrashCanOutline} size="18" aria-hidden />
              {$t(many ? 'frameleaf_create_discard_all' : 'frameleaf_create_discard')}
            </button>
          </div>
          {#if actionError}<p class="crt-help is-error" role="alert">{$t(actionError)}</p>{/if}
          <p class="crt-help">{againLine}</p>
        </div>
      {:else if step === 'saved'}
        <div class="crt-panel-scroll">
          <div class="crt-status">
            <h3>
              <Icon icon={mdiCheckCircleOutline} size="20" aria-hidden />
              {$t(many ? 'frameleaf_create_saved_title_many' : 'frameleaf_create_saved_title')}
            </h3>
            <p class="crt-help">
              {many
                ? $t('frameleaf_create_saved_line_many', { values: { count: outcome?.made ?? 0 } })
                : $t(`frameleaf_create_saved_line_${kind}` as Translations)}
            </p>
          </div>
          {#if !many && resultId}
            <div class="crt-linked" aria-label={$t('frameleaf_create_linked_items')}>
              <figure>
                <img src={thumb(first.id)} alt="" />
                <figcaption>
                  <strong>{$t('frameleaf_create_compare_original')}</strong>
                  <span>{firstName}</span>
                </figcaption>
              </figure>
              <Icon icon={mdiLinkVariant} size="18" aria-hidden />
              <figure>
                <img src={thumb(resultId)} alt="" />
                <figcaption>
                  <strong>
                    {kind === 'animate'
                      ? $t('frameleaf_create_clip_seconds', { values: { seconds } })
                      : $t(styleNameKey(style))}
                  </strong>
                  <span>{resultName}</span>
                </figcaption>
              </figure>
            </div>
          {/if}
          <ul class="crt-where">
            <li>
              <Icon icon={mdiImageMultipleOutline} size="18" aria-hidden />
              <span>{$t('frameleaf_create_where_library')}</span>
            </li>
            <li>
              <Icon icon={mdiLinkVariant} size="18" aria-hidden />
              <span>{$t('frameleaf_create_where_original')}</span>
            </li>
            <li>
              <Icon icon={mdiCreationOutline} size="18" aria-hidden />
              <span>{$t('frameleaf_create_where_create')}</span>
            </li>
          </ul>
          <div class="crt-actions">
            <button type="button" class="button primary" onclick={onClose}>{$t('done')}</button>
            <button type="button" class="button crt-wide-only" onclick={openStudio}>
              <Icon icon={mdiMovieEditOutline} size="18" aria-hidden />
              {$t('frameleaf_create_open_in_studio')}
            </button>
            <button type="button" class="button" onclick={again}>
              <Icon icon={mdiRefresh} size="18" aria-hidden />
              {$t('frameleaf_create_make_another')}
            </button>
          </div>
        </div>
      {:else if step === 'discarded'}
        <div class="crt-panel-scroll">
          <div class="crt-status">
            <h3>{$t('frameleaf_create_discarded_title')}</h3>
            <p class="crt-help">
              {$t(
                kind === 'animate'
                  ? 'frameleaf_create_discarded_body_clip'
                  : many
                    ? 'frameleaf_create_discarded_body_photos'
                    : 'frameleaf_create_discarded_body_photo',
              )}
            </p>
          </div>
          <p class="crt-money is-taken">
            <Icon icon={mdiWalletOutline} size="18" aria-hidden />
            <span>{$t('frameleaf_create_discarded_money', { values: { price: formatUsd(paid) } })}</span>
          </p>
          <div class="crt-actions">
            <button type="button" class="button primary" onclick={() => void putBack()}>
              {$t('frameleaf_create_put_back')}
            </button>
            <button type="button" class="button" onclick={again}>
              <Icon icon={mdiRefresh} size="18" aria-hidden />
              {$t(kind === 'animate' ? 'frameleaf_create_try_again' : 'frameleaf_create_try_another_style')}
            </button>
            <button type="button" class="button" onclick={onClose}>{$t('close')}</button>
          </div>
          {#if actionError}<p class="crt-help is-error" role="alert">{$t(actionError)}</p>{/if}
        </div>
      {:else if problem && isProblemStep(step)}
        <div class="crt-panel-scroll">
          <div
            class="crt-status"
            class:is-warning={problem.tone === 'warning'}
            class:is-danger={problem.tone === 'danger'}
            class:is-neutral={problem.tone === 'neutral'}
            role="alert"
          >
            <h3>
              <Icon icon={PROBLEM_ICON[step]} size="20" aria-hidden />
              {$t(problem.titleKey, { values: { count: outcome?.declined ?? 0 } })}
            </h3>
            <p class="crt-help">{$t(problem.bodyKey, { values: { count: outcome?.declined ?? 0 } })}</p>
          </div>
          {#if problem.moneyKey}
            <p class="crt-money" class:is-partial={problem.charged === 'partial'}>
              <Icon
                icon={problem.charged === 'partial' ? mdiWalletOutline : mdiCheckCircleOutline}
                size="18"
                aria-hidden
              />
              <span>
                {$t(problem.moneyKey, {
                  values: {
                    amount: formatUsd(shortfall(quoted, walletBefore ?? wallet), 2),
                    declined: outcome?.declined ?? 0,
                    made: outcome?.made ?? 0,
                    price: formatUsd(paid),
                  },
                })}
              </span>
            </p>
          {/if}
          <div class="crt-actions">
            {#each problem.actions as action, index (action)}
              <button type="button" class="button" class:primary={index === 0} onclick={() => runAction(action)}>
                {$t(ACTION_KEY[action])}
              </button>
            {/each}
          </div>
        </div>
      {/if}
    </aside>
  </div>

  {#if shown && request}
    <CloudJobDialog
      bind:open={confirmOpen}
      title={$t('frameleaf_create_confirm_title', { values: { name: kindName } })}
      workName={kindName}
      summary="{choiceLine} · {subtitle}"
      {request}
      {fixedPrice}
      onSubmitted={started}
      onDismissed={() => {
        if (step === 'confirm') {
          step = 'choose';
          void runEstimate();
        }
      }}
    />
  {/if}
</dialog>
