<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import type { SpreadLayout } from '$lib/frameleaf/prints/api';
  import { t } from '$lib/frameleaf/american';

  /** "Change layout" (mock): the catalogue's layouts drawn as little spreads; the chosen one is pressed. */
  let {
    title,
    layouts,
    current,
    onPick,
    onClose,
  }: {
    title: string;
    layouts: SpreadLayout[];
    current: string;
    onPick: (layoutId: string) => void;
    onClose: () => void;
  } = $props();

  let open = $state(true);
  const box = (slot: number[]) => `left:${slot[0]}%;top:${slot[1]}%;width:${slot[2]}%;height:${slot[3]}%`;
</script>

<Dialog bind:open {title} closeLabel={$t('close')} onClosed={onClose}>
  <ul class="pb-layouts">
    {#each layouts as layout (layout.id)}
      <li>
        <button
          type="button"
          aria-pressed={current === layout.id}
          data-initial-focus={current === layout.id ? '' : undefined}
          onclick={() => onPick(layout.id)}
        >
          <span class="pb-layout-art" aria-hidden="true">
            {#if layout.text}<i class="is-text"></i>{/if}
            {#each layout.slots as slot, index (index)}<i style={box(slot)}></i>{/each}
          </span>
          <span>{layout.name}</span>
        </button>
      </li>
    {/each}
  </ul>
  <p class="pb-muted">{$t('frameleaf_prints_book_layout_note')}</p>
  {#snippet actions()}
    <Button onclick={() => (open = false)}>{$t('done')}</Button>
  {/snippet}
</Dialog>
