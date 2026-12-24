<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import { matchesPhoto, printPhoto, type PrintPhoto } from '$lib/frameleaf/prints/photos';
  import { monthNames, tooSmallToPrint } from '$lib/frameleaf/prints/prints';
  import { locale } from '$lib/stores/preferences.store';
  import { AssetOrder, searchAssets, searchSmart, type MetadataSearchDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiCheck, mdiMagnify } from '@mdi/js';
  import { onDestroy } from 'svelte';
  import { t } from 'svelte-i18n';

  /**
   * Choose one photo, or several (mock `PhotoPicker`). The search field has the cursor when it opens
   * (standing owner rule: pickers focus their field). With a `pool` it searches those photos (a book's
   * album); without one it searches the library. Videos and photos too small to print can't be chosen.
   */
  let {
    title,
    multiple = false,
    pool,
    only,
    current,
    hint,
    printable,
    smallPixels = 1600,
    onPick,
    onClose,
  }: {
    title: string;
    multiple?: boolean;
    pool?: PrintPhoto[];
    /** What to look for in the library; anything when left out. */
    only?: Pick<MetadataSearchDto, 'type' | 'visibility'>;
    current?: string | null;
    hint?: string;
    /** The catalogue's products and quality threshold, to tell which photos can't be printed at all. */
    printable?: { products: { sizes: { long: number; short: number }[] }[]; goodPpi: number };
    /** Photos with a long edge under this are marked Small photo. */
    smallPixels?: number;
    onPick: (photos: PrintPhoto[]) => void;
    onClose: () => void;
  } = $props();

  let open = $state(true);
  let query = $state('');
  let picked = $state<PrintPhoto[]>([]);
  let found = $state<PrintPhoto[]>([]);
  let loading = $state(false);
  let failed = $state(false);
  const months = $derived(monthNames($locale));
  const shown = $derived(pool ? pool.filter((photo) => matchesPhoto(photo, query, months)) : found);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let request = 0;
  async function search(words: string) {
    const ticket = ++request;
    loading = true;
    failed = false;
    try {
      const response = words.trim()
        ? await searchSmart({ smartSearchDto: { ...only, query: words.trim(), size: 120, withExif: true } })
        : await searchAssets({ metadataSearchDto: { ...only, size: 120, withExif: true, order: AssetOrder.Desc } });
      if (ticket === request) {
        found = response.assets.items.map((asset) => printPhoto(asset));
      }
    } catch {
      if (ticket === request) {
        failed = true;
      }
    } finally {
      if (ticket === request) {
        loading = false;
      }
    }
  }
  $effect(() => {
    if (pool) {
      return;
    }
    const words = query;
    clearTimeout(timer);
    timer = setTimeout(() => void search(words), words ? 300 : 0);
  });
  onDestroy(() => clearTimeout(timer));

  const tiny = (photo: PrintPhoto) =>
    !photo.isVideo && !!printable && tooSmallToPrint(photo, printable.products, printable.goodPpi);
  const isPicked = (photo: PrintPhoto) => picked.some((entry) => entry.id === photo.id);

  function choose(photo: PrintPhoto) {
    if (!multiple) {
      onPick([photo]);
      open = false;
      return;
    }
    picked = isPicked(photo) ? picked.filter((entry) => entry.id !== photo.id) : [...picked, photo];
  }
</script>

<Dialog bind:open {title} closeLabel={$t('close')} size="wide" onClosed={onClose}>
  <div class="pb-picker">
    <label class="pb-search">
      <Icon icon={mdiMagnify} size="18" aria-hidden={true} />
      <span class="pb-sr">{$t('frameleaf_prints_search_photos')}</span>
      <input
        data-initial-focus
        type="search"
        bind:value={query}
        placeholder={$t('frameleaf_prints_search_photos_placeholder')}
      />
    </label>
    {#if hint}<p class="pb-muted">{hint}</p>{/if}
    {#if failed}
      <p class="pb-muted pb-none" role="alert">{$t('frameleaf_prints_photos_failed')}</p>
    {:else if shown.length}
      <ul class="pb-picker-grid" aria-busy={loading}>
        {#each shown as photo (photo.id)}
          {@const small = tiny(photo)}
          <li>
            <button
              type="button"
              disabled={photo.isVideo || small}
              aria-pressed={multiple ? isPicked(photo) : undefined}
              aria-current={photo.id === current ? 'true' : undefined}
              onclick={() => choose(photo)}
            >
              <img src={photo.thumb} alt="" loading="lazy" />
              <span>{photo.name}</span>
              {#if photo.isVideo}<small>{$t('frameleaf_prints_picker_video')}</small>
              {:else if small}<small>{$t('frameleaf_prints_picker_too_small')}</small>
              {:else if Math.max(photo.width, photo.height) < smallPixels}<small
                  >{$t('frameleaf_prints_picker_small')}</small
                >{/if}
              {#if multiple && isPicked(photo)}<i><Icon icon={mdiCheck} size="14" aria-hidden={true} /></i>{/if}
            </button>
          </li>
        {/each}
      </ul>
    {:else if !loading}
      <p class="pb-muted pb-none">
        {query.trim()
          ? $t('frameleaf_prints_picker_no_match', { values: { query: query.trim() } })
          : $t('frameleaf_prints_picker_none')}
      </p>
    {/if}
  </div>
  {#snippet actions()}
    {#if multiple}
      <span class="pb-muted pb-grow"
        >{picked.length > 0
          ? $t('frameleaf_prints_picker_chosen', { values: { count: picked.length } })
          : $t('frameleaf_prints_picker_nothing_chosen')}</span
      >
      <Button onclick={() => (open = false)}>{$t('cancel')}</Button>
      <Button
        variant="primary"
        disabled={picked.length === 0}
        onclick={() => {
          onPick(picked);
          open = false;
        }}>{$t('frameleaf_prints_continue')}</Button
      >
    {:else}
      <Button onclick={() => (open = false)}>{$t('cancel')}</Button>
    {/if}
  {/snippet}
</Dialog>
