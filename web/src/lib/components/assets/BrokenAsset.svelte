<script lang="ts">
  import { Icon } from '@frameleaf/ui';
  import { mdiImageBrokenVariant } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import type { ClassValue } from 'svelte/elements';
  import { cleanClass } from '$lib';

  type BrokenAssetProps = {
    class?: ClassValue;
    hideMessage?: boolean;
    /** Optional override for the fallback status label. */
    label?: string;
    width?: string | undefined;
    height?: string | undefined;
  };

  let {
    class: extraClass,
    hideMessage = false,
    label = undefined,
    width = undefined,
    height = undefined,
  }: BrokenAssetProps = $props();

  const statusText = $derived(label ?? $t('error_loading_image'));
</script>

<!-- Low-contrast tile placeholder shown when a photo preview is missing or fails to load. -->
<div
  data-broken-asset
  class={cleanClass('fl-broken-asset @container', extraClass)}
  style:width
  style:height
  role="img"
  aria-label={statusText}
>
  <Icon icon={mdiImageBrokenVariant} size="28" class="fl-broken-asset-icon" aria-hidden />
  {#if !hideMessage}
    <span class="fl-broken-asset-text" aria-hidden="true">{statusText}</span>
  {/if}
</div>

<style>
  .fl-broken-asset {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--fl-space-2);
    max-width: 100%;
    max-height: 100%;
    overflow: hidden;
    padding: var(--fl-space-3);
    background: var(--fl-raised, rgb(127 127 127 / 0.12));
    color: var(--fl-muted, rgb(127 127 127));
  }

  .fl-broken-asset :global(.fl-broken-asset-icon) {
    flex: none;
    opacity: 0.7;
  }

  .fl-broken-asset-text {
    display: none;
    max-width: 100%;
    overflow: hidden;
    font-size: 12px;
    line-height: 1.3;
    text-align: center;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  @container (min-width: 160px) {
    .fl-broken-asset-text {
      display: block;
    }
  }

  @container (max-width: 40px) {
    .fl-broken-asset :global(.fl-broken-asset-icon) {
      display: none;
    }
  }
</style>
