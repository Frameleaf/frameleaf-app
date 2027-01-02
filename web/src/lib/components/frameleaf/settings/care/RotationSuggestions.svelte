<script lang="ts">
  /**
   * Library care › Sideways photos (FL-958): review photos detected as sideways or upside down
   * and rotate them with one tap (or in bulk) as a non-destructive Rotate edit.
   *
   * Built strictly on Frameleaf 2.0 tokens (`--fl-accent` emerald leaf-green, `--fl-canvas`,
   * `--fl-raised`, `--fl-border`, `--fl-ai`), flat hairline-divided layout (no nested boxes),
   * leading with the actual photo preview.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Said from '$lib/components/frameleaf/settings/kit/Said.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import { formatLuxon } from '$lib/frameleaf/date-format';
  import { look } from '$lib/frameleaf/look.svelte';
  import { getAssetMediaUrl } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import {
    AssetMediaSize,
    applyRotationSuggestions,
    dismissRotationSuggestions,
    getRotationSuggestions,
    scanRotationSuggestions,
    type RotationSuggestionItemDto,
    type RotationSuggestionListResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAutoFix,
    mdiCheck,
    mdiCheckCircleOutline,
    mdiRotateLeft,
    mdiRotateRight,
    mdiScreenRotation,
  } from '@mdi/js';
  import { DateTime } from 'luxon';
  import { onDestroy } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  const POLL_MS = 5000;

  let data = $state<RotationSuggestionListResponseDto>();
  let status = $state<'loading' | 'ready' | 'error'>('loading');
  let asked = $state(false);
  let busy = $state(false);
  let said = $state('');
  let previewMode = $state<'fixed' | 'original'>('fixed');
  let selected = $state<Set<string>>(new Set());
  let poll: ReturnType<typeof setTimeout> | undefined;
  let alive = true;

  let reads = 0;
  const load = async () => {
    const read = ++reads;
    try {
      const next = await getRotationSuggestions();
      if (read !== reads) {
        return;
      }
      data = next;
      status = 'ready';
      if (!next.scanning) {
        asked = false;
      }
      const validIds = new Set(next.items.map((item) => item.assetId));
      const nextSelected = new Set<string>();
      for (const id of selected) {
        if (validIds.has(id)) {
          nextSelected.add(id);
        }
      }
      selected = nextSelected;
    } catch {
      if (read === reads) {
        status = status === 'loading' ? 'error' : status;
      }
    }
    clearTimeout(poll);
    if (alive && (data?.scanning || asked)) {
      poll = setTimeout(() => void load(), POLL_MS);
    }
  };

  void load();
  onDestroy(() => {
    alive = false;
    clearTimeout(poll);
  });

  const items = $derived<RotationSuggestionItemDto[]>(data?.items ?? []);
  const scanning = $derived(Boolean(data?.scanning || asked));
  const selectedIds = $derived([...selected]);
  const allSelected = $derived(items.length > 0 && selected.size === items.length);

  const directionLabel = (degrees: number) => {
    if (degrees === 90) {
      return $t('frameleaf_rotation_degrees_90');
    }
    if (degrees === 180) {
      return $t('frameleaf_rotation_degrees_180');
    }
    return $t('frameleaf_rotation_degrees_270');
  };

  const formatTaken = (iso: string) => formatLuxon(DateTime.fromISO(iso), DateTime.DATE_MED);

  const toggleSelect = (assetId: string) => {
    const next = new Set(selected);
    if (next.has(assetId)) {
      next.delete(assetId);
    } else {
      next.add(assetId);
    }
    selected = next;
  };

  const toggleSelectAll = () => {
    selected = allSelected ? new Set() : new Set(items.map((item) => item.assetId));
  };

  const startScan = async () => {
    busy = true;
    try {
      await scanRotationSuggestions();
      asked = true;
      said = $t('frameleaf_rotation_scan_started');
      await load();
    } catch (error) {
      handleError(error, $t('frameleaf_rotation_scan_failed'));
    } finally {
      busy = false;
    }
  };

  const applyIds = async (assetIds: string[]) => {
    if (assetIds.length === 0) {
      return;
    }
    busy = true;
    try {
      const result = await applyRotationSuggestions({ rotationSuggestionActionDto: { assetIds } });
      if (result.applied.length > 0) {
        said = $t('frameleaf_rotation_applied', { values: { count: result.applied.length } });
      }
      await load();
    } catch (error) {
      handleError(error, $t('frameleaf_rotation_apply_failed'));
    } finally {
      busy = false;
    }
  };

  const dismissIds = async (assetIds: string[]) => {
    if (assetIds.length === 0) {
      return;
    }
    busy = true;
    try {
      const result = await dismissRotationSuggestions({ rotationSuggestionActionDto: { assetIds } });
      if (result.dismissed > 0) {
        said = $t('frameleaf_rotation_dismissed', { values: { count: result.dismissed } });
      }
      await load();
    } catch (error) {
      handleError(error, $t('frameleaf_rotation_dismiss_failed'));
    } finally {
      busy = false;
    }
  };

  const heroTone = $derived<'good' | 'warn' | 'quiet'>(
    status === 'loading' ? 'quiet' : items.length > 0 ? 'warn' : 'good',
  );
  const heroTitle = $derived(
    scanning && items.length === 0
      ? $t('frameleaf_rotation_hero_scanning')
      : items.length > 0
        ? $t('frameleaf_rotation_hero_waiting', { values: { count: items.length } })
        : $t('frameleaf_rotation_hero_none'),
  );
  const heroBody = $derived(
    items.length > 0 ? $t('frameleaf_rotation_hero_body') : $t('frameleaf_rotation_hero_none_body'),
  );
</script>

<KitPage>
  <Said message={said} onDismiss={() => (said = '')} />

  <Hero
    tone={heroTone}
    icon={items.length > 0 ? mdiScreenRotation : mdiCheckCircleOutline}
    title={heroTitle}
    body={heroBody}
    label={$t('frameleaf_rotation_title')}
  >
    {#snippet actions()}
      {#if items.length > 0}
        <Button
          variant="primary"
          disabled={busy}
          onclick={() => applyIds(selectedIds.length > 0 ? selectedIds : items.map((item) => item.assetId))}
        >
          <Icon icon={mdiRotateRight} size="1em" aria-hidden />
          {selectedIds.length > 0
            ? $t('frameleaf_rotation_rotate_selected', { values: { count: selectedIds.length } })
            : $t('frameleaf_rotation_rotate_all', { values: { count: items.length } })}
        </Button>
      {/if}
      <Button disabled={busy || scanning} onclick={startScan}>
        {scanning ? $t('frameleaf_rotation_scanning') : $t('frameleaf_rotation_scan_now')}
      </Button>
    {/snippet}
  </Hero>

  {#if status === 'error'}
    <p class="fl-rot-error">{$t('frameleaf_rotation_load_failed')}</p>
  {:else if items.length > 0}
    <Section title={$t('frameleaf_rotation_section_title')} description={$t('frameleaf_rotation_section_description')}>
      <div class="fl-rot-toolbar">
        <SegmentedControl
          value={previewMode}
          label={$t('frameleaf_rotation_preview_fixed')}
          options={[
            { value: 'fixed', label: $t('frameleaf_rotation_preview_fixed') },
            { value: 'original', label: $t('frameleaf_rotation_preview_original') },
          ]}
          onChange={(next) => (previewMode = next === 'original' ? 'original' : 'fixed')}
        />

        <div class="fl-rot-bulk">
          <Button disabled={busy} onclick={toggleSelectAll}>
            {allSelected ? $t('frameleaf_rotation_deselect_all') : $t('frameleaf_rotation_select_all')}
          </Button>
          {#if selectedIds.length > 0}
            <Button disabled={busy} onclick={() => dismissIds(selectedIds)}>
              {$t('frameleaf_rotation_dismiss_selected', { values: { count: selectedIds.length } })}
            </Button>
          {/if}
        </div>
      </div>

      <div class="fl-rot-grid">
        {#each items as item (item.assetId)}
          {@const isSelected = selected.has(item.assetId)}
          {@const thumbUrl = getAssetMediaUrl({
            id: item.assetId,
            size: AssetMediaSize.Thumbnail,
            cacheKey: item.thumbhash,
          })}
          <article class="fl-rot-item" class:is-selected={isSelected}>
            <div class="fl-rot-stage">
              <img
                src={thumbUrl}
                alt=""
                loading="lazy"
                class="fl-rot-img"
                style:transform={previewMode === 'fixed' ? `rotate(${item.degrees}deg)` : 'none'}
              />

              <button
                type="button"
                class="fl-rot-check"
                class:is-checked={isSelected}
                aria-pressed={isSelected}
                aria-label={`${$t('select')} ${item.originalFileName}`}
                onclick={() => toggleSelect(item.assetId)}
              >
                {#if isSelected}
                  <Icon icon={mdiCheck} size="0.9em" aria-hidden />
                {/if}
              </button>

              <span class="fl-rot-badge">
                <Icon icon={item.degrees === 270 ? mdiRotateLeft : mdiRotateRight} size="0.95em" aria-hidden />
                {directionLabel(item.degrees)}
              </span>
            </div>

            <div class="fl-rot-meta">
              <span class="fl-rot-date">{formatTaken(item.fileCreatedAt)}</span>
              {#if look.isAdvanced}
                <span class="fl-rot-ai-pill">
                  <Icon icon={mdiAutoFix} size="0.85em" aria-hidden />
                  {$t('frameleaf_rotation_confidence', { values: { percent: Math.round(item.confidence * 100) } })}
                </span>
              {/if}
            </div>

            <div class="fl-rot-actions">
              <Button variant="primary" disabled={busy} onclick={() => applyIds([item.assetId])}>
                {$t('frameleaf_rotation_apply_one')}
              </Button>
              <Button disabled={busy} onclick={() => dismissIds([item.assetId])}>
                {$t('frameleaf_rotation_dismiss_one')}
              </Button>
            </div>
          </article>
        {/each}
      </div>
    </Section>
  {/if}
</KitPage>

<style>
  .fl-rot-error {
    margin: 0;
    color: var(--fl-danger);
    font-size: var(--fl-font-size);
  }

  .fl-rot-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
    padding-bottom: var(--fl-space-4);
    border-bottom: 1px solid var(--fl-border);
    margin-bottom: var(--fl-space-5);
  }

  .fl-rot-bulk {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
  }

  .fl-rot-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
    gap: var(--fl-space-5);
  }

  .fl-rot-item {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
    min-width: 0;
  }

  .fl-rot-stage {
    position: relative;
    aspect-ratio: 1 / 1;
    border-radius: var(--fl-radius-card);
    background: var(--fl-raised);
    overflow: hidden;
    display: grid;
    place-items: center;
    padding: var(--fl-space-3);
    transition: box-shadow var(--fl-motion-fast, 160ms) ease;
  }

  .fl-rot-item.is-selected .fl-rot-stage {
    box-shadow: inset 0 0 0 2px var(--fl-accent);
  }

  .fl-rot-img {
    max-width: 82%;
    max-height: 82%;
    width: auto;
    height: auto;
    object-fit: contain;
    border-radius: var(--fl-radius-control);
    transition: transform 240ms cubic-bezier(0.2, 0.8, 0.2, 1);
  }

  @media (prefers-reduced-motion: reduce) {
    .fl-rot-img {
      transition: none;
    }
  }

  .fl-rot-check {
    position: absolute;
    top: var(--fl-space-2);
    inset-inline-start: var(--fl-space-2);
    width: 24px;
    height: 24px;
    min-width: 24px;
    min-height: 24px;
    border-radius: 50%;
    border: 1.5px solid var(--fl-border-strong);
    background: color-mix(in srgb, var(--fl-canvas) 72%, transparent);
    color: var(--fl-accent-text);
    display: grid;
    place-items: center;
    cursor: pointer;
    padding: 0;
  }

  .fl-rot-check.is-checked {
    border-color: var(--fl-accent);
    background: var(--fl-accent);
  }

  .fl-rot-badge {
    position: absolute;
    bottom: var(--fl-space-2);
    inset-inline-end: var(--fl-space-2);
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    padding: 3px var(--fl-space-2);
    border-radius: var(--fl-radius-pill);
    background: color-mix(in srgb, var(--fl-canvas) 82%, transparent);
    color: var(--fl-text);
    font-size: var(--fl-font-micro);
    font-weight: 600;
    backdrop-filter: blur(8px);
  }

  .fl-rot-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-2);
    min-height: 22px;
  }

  .fl-rot-date {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .fl-rot-ai-pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    border-radius: var(--fl-radius-pill);
    background: color-mix(in srgb, var(--fl-ai) 16%, transparent);
    color: var(--fl-ai-ink);
    font-size: var(--fl-font-micro);
    font-weight: 600;
    white-space: nowrap;
  }

  .fl-rot-actions {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
  }

  .fl-rot-actions :global(button) {
    flex: 1 1 0;
  }
</style>
