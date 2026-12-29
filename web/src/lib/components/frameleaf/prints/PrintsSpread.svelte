<script lang="ts">
  import type { BookSpread, SpreadLayout } from '$lib/frameleaf/prints/api';
  import type { PrintPhoto } from '$lib/frameleaf/prints/photos';
  import { Icon } from '@frameleaf/ui';
  import { mdiPlus } from '@mdi/js';
  import { t } from '$lib/frameleaf/american';

  /**
   * Two facing pages (mock `Spread`): the layout's places, each [x, y, width, height] in percent of the spread.
   * With `onSlot` each place is a button that selects it for Swap photo.
   */
  let {
    spread,
    layout,
    shape,
    photos,
    small = false,
    selectedSlot = null,
    onSlot,
  }: {
    spread: BookSpread;
    layout: SpreadLayout | undefined;
    /** One page's width ÷ height. */
    shape: number;
    photos: Map<string, PrintPhoto>;
    small?: boolean;
    selectedSlot?: number | null;
    onSlot?: (slot: number) => void;
  } = $props();

  const box = (slot: number[]) => `left:${slot[0]}%;top:${slot[1]}%;width:${slot[2]}%;height:${slot[3]}%`;
</script>

<div class="pb-spread" class:is-small={small} style:aspect-ratio={String(shape * 2)}>
  {#if layout?.text}
    <p class="pb-spread-words">{spread.caption || $t('frameleaf_prints_book_words_placeholder')}</p>
  {/if}
  {#each layout?.slots ?? [] as slot, index (index)}
    {@const photo = photos.get(spread.photoIds[index] ?? '')}
    {#if onSlot}
      <button
        type="button"
        class="pb-slot"
        class:is-empty={!photo}
        style={box(slot)}
        aria-pressed={selectedSlot === index}
        aria-label={photo
          ? $t('frameleaf_prints_book_slot_photo', { values: { name: photo.name } })
          : $t('frameleaf_prints_book_slot_empty')}
        onclick={() => onSlot(index)}
      >
        {#if photo}<img src={photo.image} alt="" />{:else}<Icon icon={mdiPlus} size="22" aria-hidden={true} />{/if}
      </button>
    {:else}
      <span class="pb-slot" class:is-empty={!photo} style={box(slot)}>
        {#if photo}<img src={small ? photo.thumb : photo.image} alt="" loading="lazy" />{/if}
      </span>
    {/if}
  {/each}
  {#if !layout?.text && spread.caption}
    <p class="pb-spread-caption">{spread.caption}</p>
  {/if}
  <i class="pb-gutter"></i>
</div>
