<script lang="ts">
  /**
   * The files of an export, each with how far it is (the approved prototype's `Parts`). One that
   * stopped can be taken out, and so can every one when `removable`, after a check that failed.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import type { KitTone } from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import { formatBytes } from '$lib/frameleaf/format-bytes';
  import {
    isFlickrPhotoPart,
    partKey,
    partPercent,
    type ExportFormat,
    type ExportPart,
    type ExportPartState,
  } from '$lib/frameleaf/service-imports';
  import { mdiFolderZipOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  let {
    format,
    parts,
    removable = false,
    busy = false,
    onRemove,
  }: {
    format: ExportFormat;
    parts: ExportPart[];
    removable?: boolean;
    busy?: boolean;
    onRemove: (part: ExportPart) => void;
  } = $props();

  const what = (name: string) =>
    format === 'flickr'
      ? isFlickrPhotoPart(name)
        ? $t('frameleaf_flickr_part_photos')
        : $t('frameleaf_flickr_part_details')
      : $t('frameleaf_chat_part');

  const STATUS: Record<ExportPartState, KitTone> = { done: 'good', going: 'good', waiting: 'off', stopped: 'warn' };
  const status = (part: ExportPart) => {
    switch (part.state) {
      case 'done': {
        return $t('frameleaf_export_part_uploaded');
      }
      case 'going': {
        return $t('frameleaf_export_part_uploading', { values: { percent: partPercent(part) } });
      }
      case 'waiting': {
        return $t('frameleaf_export_part_waiting');
      }
      default: {
        return $t('frameleaf_export_part_stopped', { values: { percent: partPercent(part) } });
      }
    }
  };
</script>

<ItemList>
  {#each parts as part (partKey(part))}
    <Item
      icon={mdiFolderZipOutline}
      quiet
      name={part.name}
      detail="{what(part.name)} · {formatBytes(part.size)}"
      tone={STATUS[part.state]}
      status={status(part)}
    >
      {#snippet measure()}
        {#if part.state === 'going' || part.state === 'stopped'}
          <progress
            class="bar"
            aria-label={$t('frameleaf_export_part_upload', { values: { name: part.name } })}
            max={100}
            value={partPercent(part)}
          ></progress>
        {/if}
      {/snippet}
      {#snippet action()}
        {#if removable || part.state === 'stopped'}
          <Button disabled={busy} onclick={() => onRemove(part)}>
            {$t('remove')}<span class="sr-only">{part.name}</span>
          </Button>
        {/if}
      {/snippet}
    </Item>
  {/each}
</ItemList>

<style>
  .bar {
    display: block;
    width: 100%;
    height: 4px;
    overflow: hidden;
    appearance: none;
    background: var(--fl-border);
    border: 0;
    border-radius: 999px;
  }
  .bar::-webkit-progress-bar {
    background: transparent;
  }
  .bar::-webkit-progress-value {
    background: var(--fl-accent);
  }
  .bar::-moz-progress-bar {
    background: var(--fl-accent);
  }
</style>
