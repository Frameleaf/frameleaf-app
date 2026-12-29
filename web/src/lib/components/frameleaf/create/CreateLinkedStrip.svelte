<script lang="ts">
  /**
   * FL-1082: in the viewer, where a stack would sit (prototype `CreateLinked`). On an original: "Made from this
   * photo · N" with each result; choosing one opens it. On a result: "Made with Frameleaf Cloud" and the photo it
   * was made from. Nothing shows when the photo has no Create links.
   */
  import { getAssetMediaUrl } from '$lib/utils';
  import { AssetMediaSize, getAssetCreations, type AssetCreationsDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiCreationOutline, mdiLinkVariant, mdiPaletteOutline, mdiPlay } from '@mdi/js';
  import { appWord, t } from '$lib/frameleaf/american';

  let { assetId, onOpen }: { assetId: string; onOpen: (id: string) => void } = $props();

  let links = $state<AssetCreationsDto | null>(null);

  $effect(() => {
    const id = assetId;
    links = null;
    let current = true;
    getAssetCreations({ id })
      .then((read) => {
        if (current) {
          links = read;
        }
      })
      .catch(() => {
        // no strip: the photo opens as any other
      });
    return () => {
      current = false;
    };
  });

  const thumb = (id: string) => getAssetMediaUrl({ id, size: AssetMediaSize.Thumbnail });
</script>

{#if links?.madeFrom}
  <section class="crt-strip dark" aria-label={$t('frameleaf_create_made_with')} data-testid="create-made-from">
    <div class="crt-strip-head">
      <Icon icon={mdiCreationOutline} size="15" aria-hidden />
      <span>{$t('frameleaf_create_made_with')} · {$appWord(links.madeFrom.label)}</span>
    </div>
    {#if links.madeFrom.sourceAssetId}
      {@const sourceId = links.madeFrom.sourceAssetId}
      <ul>
        <li>
          <button
            type="button"
            aria-label={$t('frameleaf_create_open_original')}
            title={$t('frameleaf_create_open_original')}
            onclick={() => onOpen(sourceId)}
          >
            <img src={thumb(sourceId)} alt="" draggable="false" />
            <span>{$t('frameleaf_create_compare_original')}</span>
          </button>
        </li>
      </ul>
    {/if}
  </section>
{:else if links && links.results.length > 0}
  <section
    class="crt-strip dark"
    aria-label={$t('frameleaf_create_made_from_this', { values: { count: links.results.length } })}
    data-testid="create-made-from-this"
  >
    <div class="crt-strip-head">
      <Icon icon={mdiLinkVariant} size="15" aria-hidden />
      <span>{$t('frameleaf_create_made_from_this', { values: { count: links.results.length } })}</span>
    </div>
    <ul>
      <li>
        <button type="button" aria-current="true" aria-label={$t('frameleaf_create_compare_original')} disabled>
          <img src={thumb(assetId)} alt="" draggable="false" />
          <span>{$t('frameleaf_create_compare_original')}</span>
        </button>
      </li>
      {#each links.results as result (result.assetId)}
        <li>
          <button
            type="button"
            aria-label={$appWord(result.label)}
            title={$t('frameleaf_create_result_title_tip', { values: { label: $appWord(result.label) } })}
            onclick={() => onOpen(result.assetId)}
          >
            <img src={thumb(result.assetId)} alt="" draggable="false" />
            <span>
              <Icon icon={result.kind === 'animate' ? mdiPlay : mdiPaletteOutline} size="12" aria-hidden />
              {$appWord(result.label)}
            </span>
          </button>
        </li>
      {/each}
    </ul>
  </section>
{/if}

<style>
  /* The viewer's stack card (ViewerStackStrip.svelte), with Create's wider tiles. */
  .crt-strip {
    max-width: calc(100vw - var(--fl-space-8));
    padding: var(--fl-space-2) var(--fl-space-3) var(--fl-space-3);
    border: 1px solid var(--fl-viewer-border);
    border-radius: var(--fl-radius-card);
    background: color-mix(in srgb, var(--fl-viewer-panel) 90%, transparent);
    backdrop-filter: var(--fl-material-blur);
    box-shadow: var(--fl-shadow-1);
    color: var(--fl-viewer-text);
  }

  .crt-strip-head {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    margin-bottom: var(--fl-space-2);
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-micro);
  }

  ul {
    display: flex;
    gap: var(--fl-space-2);
    margin: 0;
    padding: 0;
    list-style: none;
    overflow: auto hidden;
  }

  button {
    position: relative;
    display: block;
    width: 72px;
    height: 60px;
    padding: 0;
    overflow: hidden;
    border: 2px solid transparent;
    border-radius: var(--fl-radius-control);
    background: var(--fl-viewer-raised);
    color: var(--fl-viewer-text);
    cursor: pointer;
  }

  button[aria-current='true'] {
    border-color: var(--fl-accent);
    cursor: default;
  }

  button:focus-visible {
    outline: var(--fl-focus-ring);
  }

  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  button span {
    position: absolute;
    inset-inline: 0;
    bottom: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: var(--fl-space-1);
    padding: var(--fl-space-half) var(--fl-space-1);
    overflow: hidden;
    background: rgb(0 0 0 / 67%);
    font-size: 10px;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  @media (max-width: 767px) {
    button {
      width: 60px;
      height: 52px;
    }
  }
</style>
