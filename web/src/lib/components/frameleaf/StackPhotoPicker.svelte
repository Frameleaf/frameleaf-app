<script lang="ts">
  /**
   * FL-2126: what "Add to stack" opens. Photos and videos already in the library come first; an upload
   * is the second choice. Without words it starts at the moment this item was taken, since what belongs
   * in a stack was nearly always taken with it.
   *
   * A stack that holds one Locked item is Locked as a whole, so the choices are in Locked exactly when
   * this item is: choosing never locks anything. An item of another stack brings that whole stack.
   */
  import '$lib/components/frameleaf/create/create.css';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import { getAssetMediaUrl } from '$lib/utils';
  import { openFileUploadDialog } from '$lib/utils/file-uploader';
  import {
    AssetMediaSize,
    AssetOrder,
    AssetVisibility,
    getAssetInfo,
    getStack,
    searchAssets,
    searchSmart,
    type AssetResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiCheckCircle, mdiMagnify, mdiUpload } from '@mdi/js';
  import { t } from 'svelte-i18n';

  interface Props {
    asset: AssetResponseDto;
    /** The ids to add: chosen here, or those of the upload once it finishes. Undefined when cancelled. */
    onClose: (ids?: Promise<string[]>) => void;
  }

  const { asset, onClose }: Props = $props();

  const PAGE_SIZE = 48;
  /** How much later than this item the list begins: the rest of a burst, not the rest of the day. */
  const AFTER_MS = 10 * 60 * 1000;
  const isLocked = (item: AssetResponseDto) => item.visibility === AssetVisibility.Locked;

  let open = $state(true);
  let query = $state('');
  let items = $state.raw<AssetResponseDto[]>([]);
  let nextPage = $state<number | null>(null);
  let chosen = $state<string[]>([]);
  let loading = $state(true);
  let failed = $state(false);
  let result: Promise<string[]> | undefined;
  let turn = 0;

  const load = async (words: string, page = 1) => {
    const mine = ++turn;
    loading = true;
    failed = false;
    const shared = {
      visibility: isLocked(asset) ? AssetVisibility.Locked : AssetVisibility.Timeline,
      page,
      size: PAGE_SIZE,
    };
    try {
      const { assets } = words
        ? await searchSmart({ smartSearchDto: { ...shared, query: words } })
        : await searchAssets({
            metadataSearchDto: {
              ...shared,
              withStacked: false,
              order: AssetOrder.Desc,
              takenBefore: new Date(Date.parse(asset.fileCreatedAt) + AFTER_MS).toISOString(),
            },
          });
      if (mine === turn) {
        // a stack holds one person's items, and this one is in it already
        const usable = assets.items.filter(
          (item) => item.id !== asset.id && item.ownerId === asset.ownerId && isLocked(item) === isLocked(asset),
        );
        items = page === 1 ? usable : [...items, ...usable];
        nextPage = assets.nextPage ? Number(assets.nextPage) : null;
      }
    } catch {
      if (mine === turn) {
        failed = true;
        if (page === 1) {
          items = [];
          nextPage = null;
        }
      }
    } finally {
      if (mine === turn) {
        loading = false;
      }
    }
  };

  $effect(() => {
    const words = query.trim();
    const timer = setTimeout(() => void load(words), words ? 300 : 0);
    return () => clearTimeout(timer);
  });

  const toggle = (id: string) => {
    chosen = chosen.includes(id) ? chosen.filter((other) => other !== id) : [...chosen, id];
  };

  /** What was chosen, with the rest of any stack it is already in, so no stack is left with one item. */
  const withTheirStacks = async (ids: string[]) => {
    const groups = await Promise.all(
      ids.map(async (id) => {
        const { stack } = await getAssetInfo({ id });
        return stack ? (await getStack({ id: stack.id })).assets.map((member) => member.id) : [id];
      }),
    );
    return [...new Set(groups.flat())];
  };

  const finish = (ids: Promise<string[]>) => {
    result = ids;
    open = false;
  };

  /** The file picker needs this very click, so it opens now and the caller waits for the upload. */
  const upload = () => {
    const uploading = openFileUploadDialog({ multiple: true });
    // the caller reports a failure; this only stops it counting as unhandled while the dialog closes
    uploading.catch(() => {});
    finish(uploading);
  };

  const add = () => {
    const adding = withTheirStacks(chosen);
    adding.catch(() => {});
    finish(adding);
  };
</script>

<Dialog
  bind:open
  title={$t('frameleaf_stack_pick_title')}
  closeLabel={$t('close')}
  size="wide"
  onClosed={() => onClose(result)}
>
  <div class="crt-picker">
    <p class="crt-help">{$t('frameleaf_stack_pick_help')}</p>
    <label class="crt-search">
      <Icon icon={mdiMagnify} size="18" aria-hidden />
      <input
        type="search"
        data-initial-focus
        bind:value={query}
        placeholder={$t('frameleaf_create_pick_search')}
        aria-label={$t('frameleaf_create_pick_search')}
      />
    </label>
    {#if failed}
      <p class="crt-help" role="alert">{$t('frameleaf_create_pick_error')}</p>
    {/if}
    {#if !failed && !loading && items.length === 0 && !nextPage}
      <p class="crt-help" role="status">{$t('frameleaf_stack_pick_none')}</p>
    {:else}
      <ul class="crt-picker-grid" aria-busy={loading}>
        {#each items as item (item.id)}
          <li>
            <button
              type="button"
              class="tile"
              aria-pressed={chosen.includes(item.id)}
              aria-label={item.originalFileName}
              onclick={() => toggle(item.id)}
            >
              <img
                src={getAssetMediaUrl({ id: item.id, size: AssetMediaSize.Thumbnail, cacheKey: item.thumbhash })}
                alt=""
                loading="lazy"
              />
              <span>{item.originalFileName}</span>
              {#if chosen.includes(item.id)}<i><Icon icon={mdiCheckCircle} size="22" aria-hidden /></i>{/if}
            </button>
          </li>
        {/each}
      </ul>
      {#if nextPage}
        <div>
          <Button disabled={loading} onclick={() => nextPage && void load(query.trim(), nextPage)}
            >{$t('load_more')}</Button
          >
        </div>
      {/if}
    {/if}
  </div>
  {#snippet actions()}
    <button type="button" class="button upload" onclick={upload}>
      <Icon icon={mdiUpload} size="16" aria-hidden />{$t('frameleaf_stack_pick_upload')}
    </button>
    <button type="button" class="button" onclick={() => (open = false)}>{$t('cancel')}</button>
    <button type="button" class="button primary" disabled={chosen.length === 0} onclick={add}>
      {$t('frameleaf_stack_pick_add', { values: { count: chosen.length } })}
    </button>
  {/snippet}
</Dialog>

<style>
  .upload {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    margin-inline-end: auto;
  }
  .tile {
    position: relative;
  }
  .tile[aria-pressed='true'] {
    outline: 2px solid var(--fl-accent);
    outline-offset: -2px;
  }
  .tile i {
    position: absolute;
    inset-block-start: var(--fl-space-2);
    inset-inline-end: var(--fl-space-2);
    border-radius: 50%;
    background: var(--fl-panel);
    color: var(--fl-accent);
  }
</style>
