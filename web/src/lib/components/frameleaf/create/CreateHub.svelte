<script lang="ts">
  /**
   * FL-1082: the Create page (prototype `CreateHub`): start an Animate or a Restyle from a photo, follow what is being
   * made, and see recent results with the photo each was made from. When this server is not linked to Frameleaf
   * Cloud it says so plainly and links an administrator to the Cloud settings (FL-2318: a member, who cannot link the
   * server, is told who can instead of being sent to a settings page with nothing to set up; FL-2342: a link Frameleaf
   * Cloud ended reads as ended, as the account menu says, with a way to link again). Prices are the server's; a start card shows none until
   * one is known.
   */
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import './create.css';
  import { goto } from '$app/navigation';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import { readCloudLink, type CloudLinkSummary } from '$lib/frameleaf/cloud-link-state';
  import { formatUsd } from '$lib/frameleaf/cloud-ml';
  import { formatDate } from '$lib/frameleaf/date-format';
  import { timeLeft, type CreateKind } from '$lib/frameleaf/create';
  import { createPrices } from '$lib/frameleaf/create-prices.svelte';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { getCloudManager } from '$lib/managers/get-cloud-manager.svelte';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl } from '$lib/utils';
  import {
    AssetMediaSize,
    AssetOrder,
    AssetTypeEnum,
    AssetVisibility,
    cancelMediaOperation,
    getAssetInfo,
    getCloudCreations,
    searchAssets,
    type AssetCreationDto,
    type CloudCreationJobDto,
    type CloudCreationsDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAlertCircleOutline,
    mdiArrowRight,
    mdiCloudOutline,
    mdiCreationOutline,
    mdiInformationOutline,
    mdiMotionPlayOutline,
    mdiPaletteOutline,
    mdiPlay,
    mdiRefresh,
    mdiWalletOutline,
  } from '@mdi/js';
  import { onDestroy, onMount } from 'svelte';
  import { appWord, t } from '$lib/frameleaf/american';
  import CreateFlow, { type CreatePhoto } from './CreateFlow.svelte';
  import CreateLooks from './CreateLooks.svelte';
  import CreateMotion from './CreateMotion.svelte';
  import CreatePhotoPicker from './CreatePhotoPicker.svelte';
  import CreateStyled from './CreateStyled.svelte';

  const POLL_MS = 5000;

  let hub = $state<CloudCreationsDto | null>(null);
  /** The link as the account menu reads it, for an administrator: unknown (null) until it is read. */
  let link = $state<CloudLinkSummary | null>(null);
  let failed = $state(false);
  let names = $state<Record<string, string>>({});
  /** The person's own recent photos, for the start cards and the examples (the web has no sample photos). */
  let samples = $state<string[]>([]);
  let filter = $state<'all' | CreateKind>('all');
  let picker = $state<CreateKind | null>(null);
  let flow = $state<{ kind: CreateKind; photos: CreatePhoto[] } | null>(null);
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let alive = true;

  const thumb = (id: string) => getAssetMediaUrl({ id, size: AssetMediaSize.Thumbnail });

  const readNames = async (read: CloudCreationsDto) => {
    const known = (item: { sourceFileName?: string | null }) => item.sourceFileName;
    const wanted = new Set<string>();
    for (const item of read.recent) {
      // null when the original is Locked or no longer visible to this person: it is not named
      if (!item.sourceAssetId) {
        continue;
      }
      const name = known(item as { sourceFileName?: string | null });
      if (name) {
        names[item.sourceAssetId] = name;
      } else if (!Object.hasOwn(names, item.sourceAssetId)) {
        wanted.add(item.sourceAssetId);
      }
    }
    for (const job of read.inProgress) {
      const id = job.sourceAssetIds[0];
      if (id && !Object.hasOwn(names, id)) {
        wanted.add(id);
      }
    }
    const found = await Promise.allSettled([...wanted].map((id) => getAssetInfo({ id })));
    for (const entry of found) {
      if (entry.status === 'fulfilled') {
        names[entry.value.id] = entry.value.originalFileName;
      }
    }
  };

  const load = async () => {
    clearTimeout(pollTimer);
    try {
      const read = await getCloudCreations();
      if (!alive) {
        return;
      }
      hub = read;
      failed = false;
      createPrices.rememberHub(read);
      void readNames(read);
      if (read.inProgress.length > 0) {
        pollTimer = setTimeout(() => void load(), POLL_MS);
      }
    } catch {
      if (alive && !hub) {
        failed = true;
      }
    }
  };

  onMount(() => {
    void load();
    if (authManager.user.isAdmin) {
      void readCloudLink()
        .then((read) => {
          if (alive) {
            link = read;
          }
        })
        .catch(() => undefined);
    }
    void searchAssets({
      metadataSearchDto: {
        type: AssetTypeEnum.Image,
        visibility: AssetVisibility.Timeline,
        order: AssetOrder.Desc,
        size: 4,
      },
    })
      .then(({ assets }) => {
        samples = assets.items.map((asset) => asset.id);
        if (samples[0]) {
          void createPrices.prime(samples[0]);
        }
      })
      .catch(() => undefined);
  });
  onDestroy(() => {
    alive = false;
    clearTimeout(pollTimer);
  });

  const retry = () => {
    failed = false;
    hub = null;
    void load();
  };

  const cancel = async (job: CloudCreationJobDto) => {
    try {
      await cancelMediaOperation({ id: job.operationId });
    } finally {
      void load();
    }
  };

  const linked = $derived(hub?.available !== false);
  /** FL-2318: only an administrator can link this server to Frameleaf Cloud. */
  const canLink = $derived(authManager.user.isAdmin);
  const results = $derived((hub?.recent ?? []).filter((item) => filter === 'all' || item.kind === filter));
  const kindName = (kind: string) => $t(kind === 'animate' ? 'frameleaf_create_animate' : 'frameleaf_create_restyle');
  const jobLabel = (job: CloudCreationJobDto) => {
    const settings = job.settings as { lengthSeconds?: number; style?: string };
    return job.kind === 'animate'
      ? $t('frameleaf_create_clip_seconds', { values: { seconds: settings.lengthSeconds ?? 5 } })
      : job.sourceAssetIds.length > 1
        ? $t('frameleaf_create_photos_count', { values: { count: job.sourceAssetIds.length } })
        : kindName(job.kind);
  };
  const date = (value: string) => formatDate(value);
  const charged = (item: AssetCreationDto) => (item as { chargedUsd?: number | null }).chargedUsd ?? null;

  const animateFrom = $derived(createPrices.animateFrom);
  const restyleFrom = $derived(createPrices.unit('restyle'));
</script>

<CreateLooks />

{#snippet examples()}
  {#if samples.length > 0}
    <ul class="crt-examples">
      {#each [{ kind: 'animate' as const, at: 0 }, { kind: 'restyle' as const, at: 1, style: 'watercolour' as const }, { kind: 'restyle' as const, at: 2, style: 'sketch' as const }] as example (example.at)}
        {@const id = samples[example.at] ?? samples[0]}
        <li>
          <div class="crt-example-pair">
            <span>
              <img src={thumb(id)} alt="" />
              <em>{$t('frameleaf_create_example_yours')}</em>
            </span>
            <Icon icon={mdiArrowRight} size="18" aria-hidden />
            <span>
              {#if example.kind === 'animate'}
                <CreateMotion src={thumb(id)} movement="natural" />
                <em>{$t('frameleaf_create_example_clip')}</em>
              {:else}
                <CreateStyled src={thumb(id)} style={example.style ?? 'watercolour'} strength={90} />
                <em
                  >{$t(
                    example.style === 'sketch' ? 'frameleaf_create_style_sketch' : 'frameleaf_create_style_watercolour',
                  )}</em
                >
              {/if}
            </span>
          </div>
          <p>
            {$t(
              example.kind === 'animate'
                ? 'frameleaf_create_example_animate'
                : example.style === 'sketch'
                  ? 'frameleaf_create_example_sketch'
                  : 'frameleaf_create_example_watercolour',
            )}
          </p>
        </li>
      {/each}
    </ul>
  {/if}
{/snippet}

{#snippet startCard(kind: CreateKind)}
  {@const art = samples[0]}
  {@const from = kind === 'animate' ? animateFrom : restyleFrom}
  <article class="crt-start">
    <div class="crt-start-art">
      {#if art}
        {#if kind === 'animate'}
          <CreateMotion src={thumb(art)} movement="natural" />
        {:else}
          <CreateStyled src={thumb(art)} style="watercolour" strength={90} />
          <span class="crt-start-swatches" aria-hidden="true">
            {#each ['sketch', 'film', 'comic'] as const as style (style)}
              <CreateStyled src={thumb(art)} {style} strength={90} />
            {/each}
          </span>
        {/if}
      {/if}
    </div>
    <div class="crt-start-text">
      <h2>
        <Icon icon={kind === 'animate' ? mdiMotionPlayOutline : mdiPaletteOutline} size="20" aria-hidden />
        {kindName(kind)}
      </h2>
      <p>{$t(kind === 'animate' ? 'frameleaf_create_start_animate' : 'frameleaf_create_start_restyle')}</p>
      {#if from !== null}
        <p class="crt-start-price">
          {$t(kind === 'animate' ? 'frameleaf_create_from_a_clip' : 'frameleaf_create_from_a_photo', {
            values: { price: formatUsd(from) },
          })}
          {#if createPrices.sample}<span class="crt-sample is-small">{$t('frameleaf_create_sample_prices')}</span>{/if}
        </p>
      {/if}
      <button type="button" class="button primary" onclick={() => (picker = kind)}>
        {$t('frameleaf_create_choose_photo')}
      </button>
    </div>
  </article>
{/snippet}

<div class="crt-page fl-scope fl2-page" data-testid="create-hub">
  <div class="crt-hub">
    <header class="crt-head fl2-head">
      <div>
        <h1 class="fl-type-display">{$headingName($t('frameleaf_create_title'))}</h1>
        <p>{$t('frameleaf_create_intro')}</p>
      </div>
      {#if hub && linked && hub.availableUsd !== null}
        <button
          type="button"
          class="crt-wallet is-large"
          title={$t('frameleaf_create_wallet_add_title')}
          onclick={() => getCloudManager.open('processing', { onDone: () => void load() })}
        >
          <Icon icon={mdiWalletOutline} size="18" aria-hidden />
          <span>{$t('frameleaf_create_wallet')}</span>
          <strong>{formatUsd(hub.availableUsd, 2)}</strong>
          <em>{$t('frameleaf_create_add_credit')}</em>
        </button>
      {/if}
    </header>

    {#if failed}
      <div class="crt-status is-danger crt-block" role="alert">
        <h3><Icon icon={mdiAlertCircleOutline} size="20" aria-hidden /> {$t('frameleaf_create_hub_error_title')}</h3>
        <p class="crt-help">{$t('frameleaf_create_hub_error_body')}</p>
        <div class="crt-actions is-row">
          <button type="button" class="button primary" onclick={retry}>
            <Icon icon={mdiRefresh} size="18" aria-hidden />
            {$t('frameleaf_create_try_again')}
          </button>
          <a class="button" href={Route.photos()}>{$t('frameleaf_create_go_to_library')}</a>
        </div>
      </div>
    {:else if !hub}
      <div class="crt-loading" role="status" aria-label={$t('frameleaf_create_hub_loading')}>
        <div class="crt-starts">
          <span class="crt-skeleton is-start"></span>
          <span class="crt-skeleton is-start"></span>
        </div>
        <div class="crt-grid">
          {#each [0, 1, 2, 3] as index (index)}
            <span class="crt-skeleton is-card"></span>
          {/each}
        </div>
      </div>
    {:else if !linked}
      <div class="crt-status crt-block">
        <h3><Icon icon={mdiCloudOutline} size="20" aria-hidden /> {$t('frameleaf_create_not_linked_title')}</h3>
        {#if canLink && link?.revoked}
          <p class="crt-help">
            {link.revokedReason || $t('frameleaf_cloud_revoked_no_reason')}
            {$t('frameleaf_cloud_revoked_help')}
          </p>
          <div class="crt-actions is-row">
            <a class="button primary" href={commandCenterUrl('cloud', 'cloud-account')}>
              {$t('frameleaf_cloud_link_again')}
            </a>
          </div>
        {:else if canLink}
          <p class="crt-help">{$t('frameleaf_create_not_linked_body')}</p>
          <div class="crt-actions is-row">
            <a class="button primary" href={commandCenterUrl('cloud', 'cloud-account')}>
              {$t('frameleaf_create_set_up_cloud')}
            </a>
          </div>
        {:else}
          <p class="crt-help">{$t('frameleaf_create_not_linked_member')}</p>
        {/if}
      </div>
      <section>
        <h2>{$headingName($t('frameleaf_create_what_you_can_make'))}</h2>
        {@render examples()}
      </section>
    {:else}
      <div class="crt-starts">
        {@render startCard('animate')}
        {@render startCard('restyle')}
      </div>
      <p class="crt-fineprint">
        <Icon icon={mdiInformationOutline} size="16" aria-hidden />
        {$t('frameleaf_create_fineprint')}
      </p>

      {#if hub.inProgress.length > 0}
        <section>
          <h2>{$headingName($t('frameleaf_create_in_progress'))}</h2>
          <ul class="crt-rows">
            {#each hub.inProgress as job (job.operationId)}
              {@const source = job.sourceAssetIds[0]}
              {@const left = timeLeft(job.etaSeconds)}
              <li class="crt-row">
                {#if source}<img src={thumb(source)} alt="" />{/if}
                <div class="crt-row-text">
                  <strong>{jobLabel(job)}</strong>
                  {#if source && names[source]}
                    <span>{$t('frameleaf_create_from_name', { values: { name: names[source] } })}</span>
                  {/if}
                  <div
                    class="crt-bar"
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(job.progress)}
                    aria-label={$t('frameleaf_create_progress_of', { values: { name: jobLabel(job) } })}
                  >
                    <span style:width="{Math.round(job.progress)}%"></span>
                  </div>
                  <span class="crt-row-state">
                    {Math.round(job.progress)}% · {$t(left.key, { values: left.values })} · {$t(
                      'frameleaf_create_when_ready',
                      { values: { price: formatUsd(job.quotedTotalUsd) } },
                    )}
                  </span>
                </div>
                <button type="button" class="button" onclick={() => void cancel(job)}>{$t('cancel')}</button>
              </li>
            {/each}
          </ul>
          <p class="crt-help">{$t('frameleaf_create_in_progress_help')}</p>
        </section>
      {/if}

      {#if hub.recent.length > 0}
        <section>
          <div class="crt-section-head">
            <h2>{$headingName($t('frameleaf_create_recent'))}</h2>
            <div class="crt-seg" role="radiogroup" aria-label={$t('frameleaf_create_show')}>
              {#each [['all', 'frameleaf_create_show_all'], ['animate', 'frameleaf_create_show_clips'], ['restyle', 'frameleaf_create_show_restyles']] as const as [id, key] (id)}
                <button type="button" role="radio" aria-checked={filter === id} onclick={() => (filter = id)}>
                  <strong>{$t(key)}</strong>
                </button>
              {/each}
            </div>
          </div>
          <div class="crt-grid">
            {#each results as result (result.assetId)}
              {@const name = result.sourceAssetId ? (names[result.sourceAssetId] ?? '') : ''}
              {@const price = charged(result)}
              <article class="crt-card">
                <button
                  type="button"
                  class="crt-card-art"
                  aria-label={$t('frameleaf_create_open_result', { values: { label: $appWord(result.label), name } })}
                  onclick={() => void goto(Route.viewAsset({ id: result.assetId }))}
                >
                  <img src={thumb(result.assetId)} alt="" />
                  <span class="crt-badge">
                    <Icon icon={result.kind === 'animate' ? mdiPlay : mdiPaletteOutline} size="14" aria-hidden />
                    {$appWord(result.label)}
                  </span>
                </button>
                <div class="crt-card-text">
                  {#if result.sourceAssetId}
                    <a class="crt-from" href={Route.viewAsset({ id: result.sourceAssetId })}>
                      <img src={thumb(result.sourceAssetId)} alt="" />
                      <span>
                        <small>{$t('frameleaf_create_made_from')}</small>
                        <strong>{name}</strong>
                      </span>
                    </a>
                  {/if}
                  <p>
                    {[date(result.createdAt), price === null ? '' : formatUsd(price)].filter(Boolean).join(' · ')}
                  </p>
                </div>
              </article>
            {/each}
          </div>
          <p class="crt-help">{$t('frameleaf_create_recent_help')}</p>
        </section>
      {:else if hub.inProgress.length === 0}
        <section>
          <EmptyState
            icon={mdiCreationOutline}
            title={$t('frameleaf_create_empty_title')}
            message={$t('frameleaf_create_empty_body')}
          />
          {@render examples()}
        </section>
      {/if}
    {/if}
  </div>
</div>

{#if picker}
  <CreatePhotoPicker
    kind={picker}
    onPick={(asset) => {
      flow = { kind: picker ?? 'animate', photos: [{ id: asset.id, name: asset.originalFileName }] };
    }}
    onClosed={() => (picker = null)}
  />
{/if}

{#if flow}
  <CreateFlow kind={flow.kind} photos={flow.photos} onClose={() => (flow = null)} onChanged={() => void load()} />
{/if}
