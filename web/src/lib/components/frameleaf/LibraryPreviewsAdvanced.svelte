<script lang="ts">
  /**
   * FL-980 "Advanced: previews", after the prototype's `LazyPreviews` in `settings-v2/library/folders.jsx`:
   * the "Make previews when first viewed" switch of a folder, used by Add a folder (step 5) and by the
   * folder's own page (its Previews section). When on, a note says smart search or face recognition
   * still has previews made during import, and four sample tiles show that a tile waiting for its
   * preview stays a plain square.
   */
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { t } from 'svelte-i18n';

  let {
    checked,
    evictUnusedPreviews = false,
    held = false,
    onChange,
    onEvictUnusedPreviews,
  }: {
    checked: boolean;
    evictUnusedPreviews?: boolean;
    held?: boolean;
    onChange: (on: boolean) => void;
    onEvictUnusedPreviews?: (on: boolean) => void;
  } = $props();

  /** Those features need every preview, so the server still makes them during import while either is on. */
  const needsPreviews = $derived(
    checked && (featureFlagsManager.value.smartSearch || featureFlagsManager.value.facialRecognition),
  );

  /** Remount the eviction switch after a save settles so a rejected save restores the saved value. */
  let evictSwitchEpoch = $state(0);
  let wasHeld = false;
  $effect(() => {
    if (wasHeld && !held) {
      evictSwitchEpoch += 1;
    }
    wasHeld = held;
  });
</script>

<Advanced summary={$t('frameleaf_library_on_demand_advanced')}>
  <Row label={$t('frameleaf_library_on_demand_label')} help={$t('frameleaf_library_on_demand_help')}>
    <Switch label={$t('frameleaf_library_on_demand_label')} {checked} {held} {onChange} />
  </Row>
  {#if checked && onEvictUnusedPreviews}
    <Row label={$t('frameleaf_library_on_demand_evict_label')} help={$t('frameleaf_library_on_demand_evict_help')}>
      {#key evictSwitchEpoch}
        <Switch
          label={$t('frameleaf_library_on_demand_evict_label')}
          checked={evictUnusedPreviews}
          {held}
          onChange={onEvictUnusedPreviews}
        />
      {/key}
    </Row>
  {/if}
  {#if needsPreviews}
    <div class="note">
      <Notice title={$t('frameleaf_library_on_demand_ml_title')}>{$t('frameleaf_library_on_demand_ml_body')}</Notice>
    </div>
  {/if}
  {#if checked}
    <div class="samples">
      <div class="tiles" aria-hidden="true">
        {#each [0, 1, 2, 3] as tile (tile)}
          <span class="tile"></span>
        {/each}
      </div>
      <p>{$t('frameleaf_library_on_demand_tiles')}</p>
    </div>
  {/if}
</Advanced>

<style>
  .note {
    padding-top: var(--fl-space-4);
  }
  .samples {
    display: grid;
    gap: var(--fl-space-3);
    padding: var(--fl-space-5) 0 var(--fl-space-1);
  }
  .samples p {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  .tiles {
    display: grid;
    grid-template-columns: repeat(4, 72px);
    gap: var(--fl-space-2);
  }
  .tile {
    display: block;
    width: 72px;
    height: 72px;
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
</style>
