<script lang="ts">
  /**
   * FL-1082: Create in the viewer's toolbar, before Edit (prototype `CreateViewerMenu`). Photos only; the caller
   * leaves it out for videos, in the trash and in read-only views. Opening the menu fills its prices from the server
   * once, when none are known yet.
   */
  import './create.css';
  import type { CreateKind } from '$lib/frameleaf/create';
  import { createPrices } from '$lib/frameleaf/create-prices.svelte';
  import type { AssetResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiCreationOutline } from '@mdi/js';
  import { t } from '$lib/frameleaf/american';
  import CreateFlow from './CreateFlow.svelte';
  import CreateMenu from './CreateMenu.svelte';

  let { asset }: { asset: AssetResponseDto } = $props();

  let open = $state(false);
  let flow = $state<CreateKind | null>(null);
  let button = $state<HTMLButtonElement>();

  const toggle = () => {
    open = !open;
    if (open) {
      void createPrices.prime(asset.id);
    }
  };
</script>

<button
  bind:this={button}
  type="button"
  class="crt-mv-tool"
  class:active={open}
  aria-label={$t('frameleaf_create_title')}
  title={$t('frameleaf_create_tool_title')}
  aria-haspopup="menu"
  aria-expanded={open}
  data-testid="viewer-create"
  onclick={toggle}
>
  <Icon icon={mdiCreationOutline} size="21" aria-hidden />
  <span>{$t('frameleaf_create_title')}</span>
</button>

{#if open}
  <CreateMenu
    anchor={button}
    viewer
    onClose={() => (open = false)}
    onPick={(kind) => {
      open = false;
      flow = kind;
    }}
  />
{/if}

{#if flow}
  <CreateFlow kind={flow} photos={[{ id: asset.id, name: asset.originalFileName }]} onClose={() => (flow = null)} />
{/if}
