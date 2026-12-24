<script lang="ts">
  import '$lib/frameleaf/prints/prints.css';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import PrintsPhotoPicker from '$lib/components/frameleaf/prints/PrintsPhotoPicker.svelte';
  import { standIn } from '$lib/frameleaf/holiday-story';
  import {
    AssetTypeEnum,
    AssetVisibility,
    changeHolidayPhoto,
    type HolidayMessageResponseDto,
    type HolidayPhotoDto,
  } from '@frameleaf/sdk';
  import { t } from 'svelte-i18n';

  /**
   * FL-2426: the photos of the holiday message, to swap any for another. The server keeps each change as it is made,
   * and the story behind takes it at once, so closing this loses nothing.
   */
  let {
    message,
    srcOf,
    onChange,
    onPlay,
    onClosed,
  }: {
    message: HolidayMessageResponseDto;
    srcOf: (photo: HolidayPhotoDto) => string;
    onChange: (message: HolidayMessageResponseDto) => void;
    onPlay: () => void;
    onClosed: () => void;
  } = $props();

  type Tile = { place: string; name: string; photo?: HolidayPhotoDto };

  let open = $state(true);
  // Its own copy, which every change replaces.
  // svelte-ignore state_referenced_locally
  let current = $state.raw(message);
  let changed = $state(false);
  let picking = $state<Tile>();
  let saving = $state<string>();
  let failed = $state(false);
  let play = false;

  const lines = $derived(
    (
      [
        ['snowman', $t('frameleaf_holiday_place_snowman')],
        ['sleigh', $t('frameleaf_holiday_place_sleigh')],
        ['cookies', $t('frameleaf_holiday_place_cookies')],
        ['pajamas', $t('frameleaf_holiday_place_pajamas')],
        ['grandma', $t('frameleaf_holiday_place_grandma')],
        ['dad', $t('frameleaf_holiday_place_dad')],
        ['moments', $t('frameleaf_holiday_place_moments')],
      ] as const
    ).map(([place, name], index) => ({
      place,
      name,
      // What the story shows there when the line has no photo of its own.
      photo: current.lines[place] ?? current.photos[standIn(index, current.photos.length)],
    })),
  );
  const others = $derived(
    current.photos.map((photo, index) => ({
      place: photo.place,
      name:
        index === 0
          ? $t('frameleaf_holiday_place_gift')
          : $t('frameleaf_holiday_place_photo', { values: { number: index + 1 } }),
      photo,
    })),
  );

  const swap = async ({ place }: Tile, assetId: string) => {
    saving = place;
    failed = false;
    try {
      const photo = await changeHolidayPhoto({ holidayPhotoChangeDto: { place, assetId } });
      current = /^\d/.test(place)
        ? { ...current, photos: current.photos.map((other) => (other.place === place ? photo : other)) }
        : { ...current, lines: { ...current.lines, [place]: photo } };
      changed = true;
      onChange(current);
    } catch {
      failed = true;
    } finally {
      saving = undefined;
    }
  };
</script>

{#snippet grid(tiles: Tile[])}
  <ul>
    {#each tiles as tile (tile.place)}
      <li>
        <button
          type="button"
          disabled={!!saving}
          aria-busy={saving === tile.place}
          onclick={() => {
            failed = false;
            picking = tile;
          }}
        >
          <span class="picture">
            {#if tile.photo}
              <img
                src={srcOf(tile.photo)}
                alt=""
                loading="lazy"
                style:object-position="{tile.photo.x * 100}% {tile.photo.y * 100}%"
              />
            {/if}
          </span>
          <span class="name">{tile.name}</span>
        </button>
      </li>
    {/each}
  </ul>
{/snippet}

<Dialog
  bind:open
  title={$t('frameleaf_holiday_change')}
  closeLabel={$t('close')}
  size="wide"
  onClosed={() => {
    onClosed();
    if (play) {
      onPlay();
    }
  }}
>
  <p class="hint">{$t('frameleaf_holiday_change_hint')}</p>
  <h3>{$t('frameleaf_holiday_change_lines')}</h3>
  {@render grid(lines)}
  {#if others.length > 0}
    <h3>{$t('frameleaf_holiday_change_swirl')}</h3>
    {@render grid(others)}
  {/if}
  {#snippet actions()}
    <p class="state" role="status">
      {#if saving}{$t('frameleaf_holiday_change_saving')}{:else if failed}{$t('frameleaf_holiday_change_failed')}{/if}
    </p>
    <Button disabled={!!saving} onclick={() => (open = false)}>{$t('done')}</Button>
    <Button
      variant="primary"
      disabled={!changed || !!saving}
      onclick={() => {
        play = true;
        open = false;
      }}>{$t('frameleaf_holiday_change_play')}</Button
    >
  {/snippet}
</Dialog>

{#if picking}
  {@const tile = picking}
  <PrintsPhotoPicker
    title={tile.name}
    only={{ type: { eq: AssetTypeEnum.Image }, visibility: { eq: AssetVisibility.Timeline } }}
    month={11}
    current={tile.photo?.id}
    onPick={([photo]) => void swap(tile, photo.id)}
    onClose={() => (picking = undefined)}
  />
{/if}

<style>
  .hint,
  .state {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-md);
  }
  .state {
    flex: 1 1 200px;
    align-self: center;
    color: var(--fl-text);
  }
  .state:empty {
    flex-basis: 0;
  }
  h3 {
    margin: var(--fl-space-5) 0 var(--fl-space-3);
    font-size: var(--fl-font-md);
    font-weight: 600;
  }
  ul {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(124px, 1fr));
    gap: var(--fl-space-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  button {
    display: grid;
    gap: var(--fl-space-1);
    width: 100%;
    padding: 0;
    border: 0;
    border-radius: var(--fl-radius-sm);
    background: none;
    color: var(--fl-text);
    font: inherit;
    font-size: var(--fl-font-md);
    text-align: start;
    cursor: pointer;
  }
  button:focus-visible {
    outline: 2px solid var(--fl-focus);
    outline-offset: 2px;
  }
  button:disabled {
    cursor: default;
  }
  .picture {
    display: block;
    aspect-ratio: 1;
    overflow: hidden;
    border-radius: var(--fl-radius-sm);
    background: var(--fl-raised);
  }
  img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  button[aria-busy='true'] .picture {
    opacity: 0.4;
  }
  @media (hover: hover) {
    button:not(:disabled):hover .picture {
      opacity: 0.85;
    }
  }
</style>
