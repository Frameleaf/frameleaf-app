<script lang="ts" module>
  export type FramesPickerOption = { id: string; name: string; count: number; image?: string };
</script>

<script lang="ts">
  /**
   * FL-2021: choose several albums or people for frames (prototype `settings-v2/server/frames.jsx` Picker).
   * The search field has the cursor as soon as it opens (owner rule, FL-1823).
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import MoreRows, { rowPage } from '$lib/components/frameleaf/MoreRows.svelte';
  import { albumCoverUrl, showsCover } from '$lib/frameleaf/album-covers';
  import { Icon } from '@frameleaf/ui';
  import { mdiCheckCircle, mdiCircleOutline, mdiMagnify, mdiPlus } from '@mdi/js';
  import { tick } from 'svelte';
  import { t } from 'svelte-i18n';

  let {
    label,
    searchLabel,
    options,
    chosen,
    round = false,
    disabled = false,
    onChange,
  }: {
    label: string;
    searchLabel: string;
    options: FramesPickerOption[];
    chosen: string[];
    /** People are drawn as faces (`image`); albums as covers, read as their rows are drawn. */
    round?: boolean;
    disabled?: boolean;
    onChange: (chosen: string[]) => void;
  } = $props();

  let open = $state(false);
  let query = $state('');
  let wrap: HTMLDivElement | undefined = $state();
  let input: HTMLInputElement | undefined = $state();
  const listId = $props.id();
  /** Rows drawn so far; more are drawn as the end of the list is scrolled near. */
  let rowLimit = $state(rowPage());

  const matches = $derived(options.filter((option) => option.name.toLowerCase().includes(query.trim().toLowerCase())));

  const show = async () => {
    open = !open;
    if (open) {
      await tick();
      input?.focus();
    }
  };
  const toggle = (id: string) => onChange(chosen.includes(id) ? chosen.filter((item) => item !== id) : [...chosen, id]);
  const away = (event: PointerEvent) => {
    if (open && wrap && !wrap.contains(event.target as Node)) {
      open = false;
    }
  };
</script>

<svelte:document onpointerdown={away} />

<div class="picker" bind:this={wrap}>
  <Button {disabled} onclick={() => void show()}>
    <Icon icon={mdiPlus} size="18" aria-hidden />
    {label}
  </Button>
  {#if open}
    <div
      class="pop"
      role="presentation"
      onkeydown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          open = false;
        }
      }}
    >
      <label class="search">
        <Icon icon={mdiMagnify} size="18" aria-hidden />
        <input bind:this={input} type="search" bind:value={query} placeholder={searchLabel} aria-label={searchLabel} />
      </label>
      <ul id={listId} role="listbox" aria-label={label} aria-multiselectable="true">
        {#each matches.slice(0, rowLimit) as option (option.id)}
          {@const image = round ? option.image : albumCoverUrl(option.id)}
          <li use:showsCover={round ? undefined : option.id}>
            <button
              type="button"
              role="option"
              aria-selected={chosen.includes(option.id)}
              onclick={() => toggle(option.id)}
            >
              {#if image}
                <img class:round src={image} alt="" loading="lazy" />
              {:else}
                <span class="thumb" class:round></span>
              {/if}
              <span class="words">
                <strong>{option.name}</strong>
                <small>{$t('frameleaf_frames_photos_count', { values: { count: option.count } })}</small>
              </span>
              <Icon icon={chosen.includes(option.id) ? mdiCheckCircle : mdiCircleOutline} size="20" aria-hidden />
            </button>
          </li>
        {:else}
          <li class="none">{$t('frameleaf_frames_picker_none', { values: { query } })}</li>
        {/each}
        {#if matches.length > rowLimit}
          {#key rowLimit}<MoreRows onNear={() => (rowLimit += rowPage())} />{/key}
        {/if}
      </ul>
      <div class="foot">
        <span>{$t('frameleaf_frames_picker_chosen', { values: { count: chosen.length } })}</span>
        <Button variant="primary" onclick={() => (open = false)}>{$t('frameleaf_frames_picker_done')}</Button>
      </div>
    </div>
  {/if}
</div>

<style>
  .picker {
    position: relative;
  }
  .pop {
    position: absolute;
    z-index: var(--fl-z-popover);
    top: calc(100% + var(--fl-space-2));
    right: 0;
    display: grid;
    gap: var(--fl-space-3);
    width: min(360px, 90vw);
    padding: var(--fl-space-4);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    box-shadow: var(--fl-shadow-3);
  }
  .search {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    padding: var(--fl-space-2) var(--fl-space-3);
    color: var(--fl-muted);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .search input {
    flex: 1;
    min-width: 0;
    color: var(--fl-text);
    background: transparent;
    border: 0;
    outline: none;
  }
  ul {
    display: grid;
    gap: var(--fl-space-1);
    max-height: 300px;
    margin: 0;
    padding: 0;
    overflow-y: auto;
    list-style: none;
  }
  li button {
    display: grid;
    grid-template-columns: 40px minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--fl-space-3);
    width: 100%;
    padding: var(--fl-space-2);
    color: inherit;
    text-align: start;
    background: transparent;
    border: 0;
    border-radius: var(--fl-radius-control);
    cursor: pointer;
  }
  li button:hover,
  li button:focus-visible {
    background: var(--fl-raised);
  }
  li button[aria-selected='true'] :global(svg) {
    color: var(--fl-accent);
  }
  img,
  .thumb {
    width: 40px;
    height: 40px;
    object-fit: cover;
    background: var(--fl-raised);
    border-radius: var(--fl-radius-sm);
  }
  /* people, pet and account photos are a rounded square (FL-1395) */
  .round {
    border-radius: 12px;
  }
  .words {
    display: grid;
    gap: var(--fl-space-half);
    min-width: 0;
  }
  .words strong {
    overflow: hidden;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .words small,
  .none,
  .foot span {
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
  .none {
    padding: var(--fl-space-3) var(--fl-space-2);
  }
  .foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
    padding-top: var(--fl-space-3);
    border-top: 1px solid var(--fl-border);
  }
  /* On a phone it opens across the row it belongs to, wherever its button has wrapped to. */
  @container kit (max-width: 720px) {
    .picker {
      position: static;
    }
    .pop {
      left: 0;
      width: auto;
      max-width: 360px;
    }
  }
</style>
