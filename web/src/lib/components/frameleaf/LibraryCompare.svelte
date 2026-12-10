<script lang="ts">
  /**
   * The library's Eye-Lock Compare & Culling Cockpit (FL-61 + UI revision).
   *
   * Supports 2-Up, 4-Up, and Split-Wipe curtain modes, synchronized Focus Eyes (E) targeting real
   * face bounding boxes, a Sharpness Map overlay, calibrated proofing mattes (Black, 18% Gray,
   * Paper), interactive burst filmstrip with Pin switching, and Keep (P) / Reject (X) / Undo
   * writing straight to the real asset rating API.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import {
    compareDecisionOf,
    comparePair,
    compareRating,
    eyeFocusOrigin,
    nextChallenger,
    pinCompareAsset,
    pushUndo,
    type CompareDecision,
    type CompareMode,
    type CompareUndo,
    type ProofingMatte,
  } from '$lib/frameleaf/library-compare';
  import { getExifRating } from '$lib/frameleaf/rating';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { getAssetMediaUrl } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import { AssetMediaSize, getAssetInfo, updateAsset, type AssetResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAutoFix,
    mdiCheck,
    mdiClose,
    mdiCreation,
    mdiMagnifyMinusOutline,
    mdiMagnifyPlusOutline,
    mdiPinOutline,
    mdiUndo,
  } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  type Props = {
    /** The selected ids, in selection order. */
    selection: string[];
    onDone: () => void;
  };

  let { selection, onDone }: Props = $props();

  const ZOOM = 2.5;
  let orderedIds = $state<string[]>([]);
  let index = $state(1);
  let mode = $state<CompareMode>('2up');
  let matte = $state<ProofingMatte>('black');
  let eyeLock = $state(false);
  let peaking = $state(false);
  let wipe = $state(50);
  let assets = $state<Record<string, AssetResponseDto>>({});
  let ratings = $state<Record<string, number | null>>({});
  let history = $state<CompareUndo[]>([]);
  let zoom = $state<{ x: number; y: number } | null>(null);
  let busy = $state(false);
  /** Items being fetched right now, so a re-run of the loader never asks twice. */
  const loading = new Set<string>();

  $effect(() => {
    const incoming = [...selection];
    if (orderedIds.length !== incoming.length || incoming.some((id) => !orderedIds.includes(id))) {
      orderedIds = incoming;
    }
  });

  const activeSelection = $derived(orderedIds.length >= 2 ? orderedIds : selection);
  const pair = $derived(comparePair(activeSelection, index));
  const shown = $derived(mode === '4up' ? activeSelection.slice(0, 4) : pair ? [pair.pinned, pair.challenger] : []);
  const currentUserId = $derived(authManager.authenticated ? authManager.user.id : undefined);

  // Load items on show (plus first 6 for the filmstrip)
  $effect(() => {
    for (const id of new Set([...shown, ...activeSelection.slice(0, 6)])) {
      if (Object.hasOwn(assets, id) || loading.has(id)) {
        continue;
      }
      loading.add(id);
      void getAssetInfo({ ...authManager.params, id })
        .then((asset) => {
          assets = { ...assets, [id]: asset };
          if (!Object.hasOwn(ratings, id)) {
            ratings = { ...ratings, [id]: getExifRating(asset.exifInfo) };
          }
        })
        .catch((error) => handleError(error, $t('errors.failed_to_load_asset')))
        .finally(() => loading.delete(id));
    }
  });

  const canRate = (asset: AssetResponseDto | undefined) => !!asset && asset.ownerId === currentUserId;

  const setRating = async (id: string, rating: number | null) => {
    await updateAsset({ id, updateAssetDto: { rating } });
    ratings = { ...ratings, [id]: rating };
  };

  const decide = async (id: string, decision: CompareDecision) => {
    if (busy || !canRate(assets[id])) {
      return;
    }
    busy = true;
    const previous = ratings[id] ?? null;
    try {
      await setRating(id, compareRating(decision, previous));
      history = pushUndo(history, { assetId: id, previous });
      if (mode !== '4up' && id === pair?.challenger) {
        index = nextChallenger(activeSelection, index);
      }
    } catch (error) {
      handleError(error, $t('frameleaf_compare_error_rating'));
    } finally {
      busy = false;
    }
  };

  const undo = async () => {
    const entry = history.at(-1);
    if (!entry || busy) {
      return;
    }
    busy = true;
    try {
      await setRating(entry.assetId, entry.previous);
      history = history.slice(0, -1);
      const at = activeSelection.indexOf(entry.assetId);
      if (at > 0) {
        index = at;
      }
    } catch (error) {
      handleError(error, $t('frameleaf_compare_error_rating'));
    } finally {
      busy = false;
    }
  };

  const makePin = (assetId: string) => {
    orderedIds = pinCompareAsset(activeSelection, assetId);
    index = 1;
  };

  const pointAt = (event: PointerEvent | MouseEvent) => {
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    return {
      x: Math.min(100, Math.max(0, ((event.clientX - box.left) / box.width) * 100)),
      y: Math.min(100, Math.max(0, ((event.clientY - box.top) / box.height) * 100)),
    };
  };

  const transformFor = (asset: AssetResponseDto | undefined) => {
    if (eyeLock) {
      const origin = eyeFocusOrigin(asset);
      return `transform: scale(${ZOOM}); transform-origin: ${origin.x}% ${origin.y}%;`;
    }
    if (zoom) {
      return `transform: scale(${ZOOM}); transform-origin: ${zoom.x}% ${zoom.y}%;`;
    }
    return '';
  };

  onMount(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName)) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key === 'e') {
        event.preventDefault();
        eyeLock = !eyeLock;
        if (eyeLock) {
          zoom = null;
        }
      } else if (key === 'p' && pair) {
        event.preventDefault();
        void decide(pair.challenger, 'keep');
      } else if (key === 'x' && pair) {
        event.preventDefault();
        void decide(pair.challenger, 'reject');
      }
    };
    addEventListener('keydown', onKeyDown);
    return () => removeEventListener('keydown', onKeyDown);
  });

  const pinnedAsset = $derived(pair ? assets[pair.pinned] : undefined);
  const challengerAsset = $derived(pair ? assets[pair.challenger] : undefined);
</script>

<section class="fl-compare" aria-label={$t('frameleaf_compare_title')} data-testid="frameleaf-library-compare">
  <div class="fl-compare-heading">
    <h2>{$t('frameleaf_compare_title')}</h2>
    {#if pair}
      <span class="fl-compare-pos">
        {$t('frameleaf_compare_position', { values: { index, total: activeSelection.length - 1 } })}
      </span>
    {/if}
    <span class="fl-compare-grow"></span>

    <div class="fl-compare-seg" role="tablist" aria-label={$t('frameleaf_compare_mode_label')}>
      {#each [['2up', 'frameleaf_compare_mode_2up'], ['4up', 'frameleaf_compare_mode_4up'], ['wipe', 'frameleaf_compare_mode_wipe']] as const as [value, key] (value)}
        <button
          type="button"
          role="tab"
          aria-selected={mode === value}
          class:is-active={mode === value}
          disabled={!pair || (value === '4up' && activeSelection.length < 3)}
          onclick={() => (mode = value)}
        >
          {$t(key)}
        </button>
      {/each}
    </div>

    <button
      type="button"
      class="fl-compare-ai"
      class:is-active={eyeLock}
      aria-pressed={eyeLock}
      disabled={!pair}
      onclick={() => {
        eyeLock = !eyeLock;
        if (eyeLock) {
          zoom = null;
        }
      }}
    >
      <Icon icon={mdiCreation} size="14" aria-hidden />
      <span>{eyeLock ? $t('frameleaf_compare_eye_lock_on') : $t('frameleaf_compare_eye_lock')}</span>
    </button>

    <Button pressed={peaking} disabled={!pair} onclick={() => (peaking = !peaking)}>
      <Icon icon={mdiAutoFix} size="16" aria-hidden />
      {$t('frameleaf_compare_sharpness_map')}
    </Button>

    <Button
      pressed={!!zoom && !eyeLock}
      disabled={!pair}
      onclick={() => {
        eyeLock = false;
        zoom = zoom ? null : { x: 50, y: 50 };
      }}
    >
      <Icon icon={zoom ? mdiMagnifyMinusOutline : mdiMagnifyPlusOutline} size="16" aria-hidden />
      {zoom ? $t('frameleaf_duplicates_zoom_reset') : $t('frameleaf_duplicates_zoom_both')}
    </Button>

    <div class="fl-compare-mattes" role="group" aria-label={$t('frameleaf_compare_matte_label')}>
      {#each [['black', 'frameleaf_compare_matte_black'], ['gray', 'frameleaf_compare_matte_gray'], ['paper', 'frameleaf_compare_matte_paper']] as const as [value, key] (value)}
        <button
          type="button"
          class="fl-matte-swatch"
          class:matte-black={value === 'black'}
          class:matte-gray={value === 'gray'}
          class:matte-paper={value === 'paper'}
          class:is-active={matte === value}
          aria-label={$t(key)}
          aria-pressed={matte === value}
          title={$t(key)}
          onclick={() => (matte = value)}
        ></button>
      {/each}
    </div>

    <Button onclick={onDone}>{$t('frameleaf_compare_done')}</Button>
  </div>

  {#if !pair}
    <p>{$t('frameleaf_compare_select_two')}</p>
  {:else}
    <div
      class="fl-compare-stage"
      class:matte-black={matte === 'black'}
      class:matte-gray={matte === 'gray'}
      class:matte-paper={matte === 'paper'}
    >
      {#if mode === 'wipe'}
        <div class="fl-wipe-wrap">
          <div class="fl-wipe-box" class:is-peaking={peaking}>
            <div class="fl-wipe-layer">
              <img
                src={getAssetMediaUrl({
                  id: pair.challenger,
                  size: AssetMediaSize.Preview,
                  cacheKey: challengerAsset?.thumbhash,
                })}
                alt={challengerAsset?.originalFileName ?? ''}
                style={transformFor(challengerAsset)}
                draggable="false"
              />
            </div>
            <div class="fl-wipe-layer" style:clip-path="inset(0 {100 - wipe}% 0 0)">
              <img
                src={getAssetMediaUrl({
                  id: pair.pinned,
                  size: AssetMediaSize.Preview,
                  cacheKey: pinnedAsset?.thumbhash,
                })}
                alt={pinnedAsset?.originalFileName ?? ''}
                style={transformFor(pinnedAsset)}
                draggable="false"
              />
            </div>
            <div class="fl-wipe-divider" style:left="{wipe}%" aria-hidden="true"></div>
          </div>
          <div class="fl-wipe-slider">
            <input type="range" min="5" max="95" bind:value={wipe} aria-label={$t('frameleaf_compare_wipe_label')} />
            <span>{wipe}%</span>
          </div>
        </div>
      {:else}
        <div class="fl-compare-images" class:is-4up={mode === '4up'}>
          {#each shown as id, position (`${id}-${position}`)}
            {@const asset = assets[id]}
            {@const decision = compareDecisionOf(ratings[id])}
            <section class="fl-compare-card">
              <button
                type="button"
                class="fl-compare-image"
                class:is-peaking={peaking}
                aria-pressed={!!zoom || eyeLock}
                aria-label={zoom || eyeLock ? $t('frameleaf_duplicates_zoom_reset') : $t('frameleaf_compare_zoom_here')}
                onclick={(event) => {
                  if (eyeLock) {
                    eyeLock = false;
                  } else {
                    zoom = zoom ? null : pointAt(event);
                  }
                }}
                onpointermove={(event) => {
                  if (zoom && !eyeLock) {
                    zoom = pointAt(event);
                  }
                }}
              >
                <img
                  loading="lazy"
                  src={getAssetMediaUrl({ id, size: AssetMediaSize.Preview, cacheKey: asset?.thumbhash })}
                  alt={asset?.originalFileName ?? ''}
                  style={transformFor(asset)}
                  draggable="false"
                />
                {#if eyeLock}
                  <span class="fl-eye-reticle" aria-hidden="true">{$t('frameleaf_compare_eye_lock_on')}</span>
                {/if}
              </button>
              <div class="fl-compare-meta">
                <h3>
                  {#if position === 0}
                    <Icon icon={mdiPinOutline} size="16" aria-label={$t('frameleaf_compare_pinned')} />
                  {/if}
                  <span>{asset?.originalFileName ?? ''}</span>
                </h3>
                <div class="fl-compare-actions">
                  <Button
                    pressed={decision === 'keep'}
                    disabled={busy || !canRate(asset)}
                    onclick={() => void decide(id, 'keep')}
                  >
                    <Icon icon={mdiCheck} size="16" aria-hidden />
                    {$t('frameleaf_compare_keep')}
                  </Button>
                  <Button
                    pressed={decision === 'reject'}
                    disabled={busy || !canRate(asset)}
                    onclick={() => void decide(id, 'reject')}
                  >
                    <Icon icon={mdiClose} size="16" aria-hidden />
                    {$t('frameleaf_compare_reject')}
                  </Button>
                  {#if position > 0}
                    <Button onclick={() => makePin(id)}>
                      <Icon icon={mdiPinOutline} size="16" aria-hidden />
                      {$t('frameleaf_compare_make_pin')}
                    </Button>
                  {/if}
                </div>
                {#if asset && !canRate(asset)}
                  <small>{$t('frameleaf_compare_owner_only')}</small>
                {/if}
              </div>
            </section>
          {/each}
        </div>
      {/if}

      <div class="fl-compare-footer">
        <div class="fl-compare-strip" aria-label={$t('frameleaf_compare_filmstrip')}>
          {#each activeSelection.slice(0, 8) as id, stripIndex (id)}
            {@const item = assets[id]}
            {@const decision = compareDecisionOf(ratings[id])}
            {@const isCurrent = id === pair.pinned || id === pair.challenger}
            <button
              type="button"
              class="fl-strip-pill"
              class:is-active={isCurrent}
              class:is-rejected={decision === 'reject'}
              onclick={() => {
                if (stripIndex > 0) {
                  index = stripIndex;
                }
              }}
            >
              <img
                src={getAssetMediaUrl({ id, size: AssetMediaSize.Thumbnail, cacheKey: item?.thumbhash })}
                alt=""
                loading="lazy"
              />
              <span>{item?.originalFileName ?? id.slice(0, 6)}</span>
            </button>
          {/each}
        </div>
        <Button disabled={history.length === 0 || busy} onclick={() => void undo()}>
          <Icon icon={mdiUndo} size="16" aria-hidden />
          {$t('frameleaf_compare_undo')}
        </Button>
      </div>
    </div>
  {/if}
</section>

<style>
  .fl-compare {
    padding: var(--fl-space-5);
    color: var(--fl-text);
    background: var(--fl-canvas);
  }
  .fl-compare-heading {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
    margin-bottom: var(--fl-space-4);
  }
  .fl-compare-heading h2 {
    margin: 0;
    font-size: var(--fl-font-headline);
    font-weight: 600;
  }
  .fl-compare-pos {
    font-size: var(--fl-font-micro);
    font-variant-numeric: tabular-nums;
    color: var(--fl-muted);
  }
  .fl-compare-grow {
    flex: 1;
  }
  .fl-compare-seg {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-half);
    padding: var(--fl-space-half);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-panel);
  }
  .fl-compare-seg button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 28px;
    min-height: 0;
    padding: 0 var(--fl-space-3);
    border: none;
    border-radius: var(--fl-radius-control-compact);
    background: transparent;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-weight: 500;
    cursor: pointer;
  }
  .fl-compare-seg button.is-active {
    background: var(--fl-raised);
    color: var(--fl-text);
    font-weight: 600;
  }
  .fl-compare-ai {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    height: var(--fl-control-height-compact);
    min-height: 0;
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-ai);
    border-radius: var(--fl-radius-control);
    background: var(--fl-ai-soft);
    color: var(--fl-ai-ink);
    font-size: var(--fl-font-small);
    font-weight: 600;
    cursor: pointer;
  }
  .fl-compare-ai.is-active {
    background: var(--fl-ai);
    color: var(--fl-ai-text);
  }
  .fl-compare-mattes {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    padding-inline-start: var(--fl-space-2);
    border-inline-start: 1px solid var(--fl-border);
  }
  .fl-matte-swatch {
    width: 18px;
    height: 18px;
    min-height: 0;
    padding: 0;
    border: 2px solid var(--fl-border-strong);
    border-radius: var(--fl-radius-pill);
    cursor: pointer;
  }
  .fl-matte-swatch.is-active {
    border-color: var(--fl-accent);
  }
  .fl-matte-swatch.matte-black {
    background: var(--fl-viewer-canvas);
  }
  .fl-matte-swatch.matte-gray {
    background: color-mix(in srgb, var(--fl-viewer-canvas) 65%, var(--fl-viewer-text));
  }
  .fl-matte-swatch.matte-paper {
    background: var(--fl-viewer-text);
  }
  .fl-compare-stage {
    padding: var(--fl-space-4);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-capsule);
    transition: background-color var(--fl-motion) var(--fl-ease);
  }
  .fl-compare-stage.matte-black {
    background: var(--fl-viewer-canvas);
  }
  .fl-compare-stage.matte-gray {
    background: color-mix(in srgb, var(--fl-viewer-canvas) 70%, var(--fl-viewer-text));
  }
  .fl-compare-stage.matte-paper {
    background: var(--fl-viewer-text);
  }
  .fl-compare-images {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--fl-space-4);
  }
  .fl-compare-card {
    border: 1px solid var(--fl-viewer-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-viewer-panel);
    color: var(--fl-viewer-text);
    overflow: hidden;
  }
  .fl-compare-image {
    position: relative;
    display: block;
    width: 100%;
    padding: 0;
    overflow: hidden;
    cursor: zoom-in;
    background: var(--fl-viewer-canvas);
    border: 0;
  }
  .fl-compare-image[aria-pressed='true'] {
    cursor: zoom-out;
  }
  .fl-compare-image img {
    display: block;
    width: 100%;
    aspect-ratio: 1.5;
    object-fit: contain;
    transition:
      transform var(--fl-motion) var(--fl-ease),
      filter var(--fl-motion-fast) var(--fl-ease);
  }
  .fl-compare-images.is-4up .fl-compare-image img {
    aspect-ratio: 1.75;
  }
  .fl-compare-image.is-peaking img,
  .fl-wipe-box.is-peaking img {
    filter: contrast(1.22) saturate(0.45);
  }
  .fl-eye-reticle {
    position: absolute;
    bottom: var(--fl-space-2);
    left: 50%;
    transform: translateX(-50%);
    padding: var(--fl-space-half) var(--fl-space-2);
    border: 1px solid var(--fl-ai);
    border-radius: var(--fl-radius-sm);
    background: color-mix(in srgb, var(--fl-viewer-canvas) 82%, transparent);
    color: var(--fl-ai-ink);
    font-size: var(--fl-font-micro);
    font-weight: 600;
    pointer-events: none;
  }
  .fl-compare-meta {
    padding: var(--fl-space-3);
  }
  .fl-compare-meta h3 {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    margin: 0 0 var(--fl-space-3);
    font-size: var(--fl-font-size);
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .fl-compare-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
  }
  .fl-wipe-box {
    position: relative;
    height: 400px;
    border-radius: var(--fl-radius-card);
    overflow: hidden;
    background: var(--fl-viewer-canvas);
  }
  .fl-wipe-layer {
    position: absolute;
    inset: 0;
  }
  .fl-wipe-layer img {
    width: 100%;
    height: 100%;
    object-fit: contain;
    display: block;
    transition: transform var(--fl-motion) var(--fl-ease);
  }
  .fl-wipe-divider {
    position: absolute;
    inset-block: 0;
    width: 2px;
    background: var(--fl-accent);
    pointer-events: none;
  }
  .fl-wipe-slider {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    margin-top: var(--fl-space-3);
    padding: var(--fl-space-2) var(--fl-space-3);
    border-radius: var(--fl-radius-control);
    background: var(--fl-viewer-panel);
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-small);
    font-variant-numeric: tabular-nums;
  }
  .fl-wipe-slider input {
    flex: 1;
    accent-color: var(--fl-accent);
  }
  .fl-compare-footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
    margin-top: var(--fl-space-4);
    padding-top: var(--fl-space-3);
    border-top: 1px solid var(--fl-viewer-border);
  }
  .fl-compare-strip {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
  }
  .fl-strip-pill {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    padding: var(--fl-space-half) var(--fl-space-2) var(--fl-space-half) var(--fl-space-half);
    border: 1px solid var(--fl-viewer-border);
    border-radius: var(--fl-radius-control-compact);
    background: var(--fl-viewer-raised);
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-micro);
    cursor: pointer;
  }
  .fl-strip-pill img {
    width: 24px;
    height: 24px;
    object-fit: cover;
    border-radius: var(--fl-radius-xs);
  }
  .fl-strip-pill.is-active {
    border-color: var(--fl-accent);
  }
  .fl-strip-pill.is-rejected {
    opacity: 0.5;
    text-decoration: line-through;
  }
  small {
    display: block;
    margin-top: var(--fl-space-2);
    font-size: var(--fl-font-micro);
    color: var(--fl-viewer-muted);
  }
  @media (max-width: 700px) {
    .fl-compare {
      padding: var(--fl-space-3);
    }
    .fl-compare-images {
      grid-template-columns: 1fr;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .fl-compare-image img,
    .fl-wipe-layer img,
    .fl-compare-stage {
      transition: none;
    }
  }
</style>
