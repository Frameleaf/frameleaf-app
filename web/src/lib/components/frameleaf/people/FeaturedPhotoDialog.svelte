<script lang="ts">
  import EmptyRow from '$lib/components/frameleaf/EmptyRow.svelte';
  import GridSkeleton from '$lib/components/frameleaf/GridSkeleton.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import { rovingFocus } from '$lib/frameleaf/roving-focus';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import FaceCrop from '$lib/components/frameleaf/people/FaceCrop.svelte';
  import { isUnnamedPerson, normalizedFaceBox, type FaceBox } from '$lib/frameleaf/people';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { getAssetMediaUrl } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import {
    AssetMediaSize,
    AssetTypeEnum,
    AssetVisibility,
    getFaces,
    searchAssets,
    updatePerson,
    type AssetResponseDto,
    type PersonResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiCheck, mdiPlay } from '@mdi/js';
  import { untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { t } from 'svelte-i18n';

  /**
   * "Select featured photo" (FL-37, PD-6), ported from `FeaturedPhotoDialog` in
   * design/frameleaf/template/src/People.jsx:587-640. It replaces the person page's select
   * mode: the person's photos in a grid, and choosing one writes `featureFaceAssetId` through
   * `updatePerson`.
   *
   * The photos are every Timeline or Archive photo showing this person (the structured metadata
   * search, trashed ones left out). A Locked photo is never offered, so it can never become the
   * face that represents someone across the app. As in the prototype, a tile is cropped to the
   * person's face when the photo has a detected or tagged face box for them (`getFaces`, read
   * after the page of photos so the grid shows at once); otherwise it shows the whole photo.
   *
   * The person's current featured photo is marked with the accent border and check, and named
   * "current featured photo" to assistive technology, as the prototype does (People.jsx:603-628).
   */
  interface Props {
    person: PersonResponseDto;
    open?: boolean;
    onSelected?: (person: PersonResponseDto) => void;
  }

  let { person, open = $bindable(false), onSelected }: Props = $props();

  const PAGE_SIZE = 60;
  /** Face reads in flight at once, so a page of photos does not open sixty requests together. */
  const FACE_READS = 6;

  let assets: AssetResponseDto[] = $state([]);
  let nextCursor: string | null = $state(null);
  let loading = $state(false);
  let failed = $state(false);
  let chosen: string | null = $state(null);
  let busy = $state(false);
  /** The person's face box on each listed photo; `null` when it has none to crop to. */
  const faceBoxes = new SvelteMap<string, FaceBox | null>();
  let generation = 0;
  const name = $derived(isUnnamedPerson(person) ? $t('unnamed_person') : person.name);
  // The photo marked as current (People.jsx:603-628): the one just chosen, otherwise the person's
  // featured photo as the server names it to their owner (`featuredAssetId`, FL-37).
  const current = $derived(chosen ?? person.featuredAssetId ?? null);

  const loadFaces = async (items: AssetResponseDto[], run: number) => {
    const queue = items.filter((asset) => asset.type === AssetTypeEnum.Image);
    const worker = async () => {
      for (let asset = queue.shift(); asset && run === generation; asset = queue.shift()) {
        try {
          const faces = await getFaces({ id: asset.id });
          const face = faces.find((candidate) => candidate.person?.id === person.id);
          if (run === generation) {
            faceBoxes.set(asset.id, face ? normalizedFaceBox(face) : null);
          }
        } catch {
          // the whole photo is shown instead
        }
      }
    };
    await Promise.all(Array.from({ length: FACE_READS }, worker));
  };

  const load = async (cursor?: string) => {
    const run = generation;
    loading = true;
    failed = false;
    try {
      const { assets: result } = await searchAssets({
        metadataSearchDto: {
          filter: {
            personIds: { any: [person.id] },
            visibility: { in: [AssetVisibility.Timeline, AssetVisibility.Archive] },
            trashedAt: { eq: null },
          },
          size: PAGE_SIZE,
          cursor,
        },
      });
      if (run !== generation) {
        return;
      }
      const items = result.items.filter((asset) => asset.visibility !== AssetVisibility.Locked && !asset.isTrashed);
      assets = cursor ? [...assets, ...items] : items;
      nextCursor = result.nextCursor;
      void loadFaces(items, run);
    } catch {
      if (run === generation) {
        failed = true;
      }
    } finally {
      if (run === generation) {
        loading = false;
      }
    }
  };

  $effect(() => {
    if (!open) {
      generation++;
      return;
    }

    untrack(() => {
      generation++;
      assets = [];
      nextCursor = null;
      chosen = null;
      faceBoxes.clear();
      void load();
    });
  });

  const select = async (asset: AssetResponseDto) => {
    if (busy) {
      return;
    }
    busy = true;
    chosen = asset.id;
    try {
      const updated = await updatePerson({ id: person.id, personUpdateDto: { featureFaceAssetId: asset.id } });
      eventManager.emit('PersonUpdate', updated);
      open = false;
      onSelected?.(updated);
    } catch (error) {
      chosen = null;
      handleError(error, $t('errors.unable_to_set_feature_photo'));
    } finally {
      busy = false;
    }
  };
</script>

<Dialog title={$t('select_featured_photo')} closeLabel={$t('close')} wide bind:open>
  <p class="hint">{$t('frameleaf_people_featured_hint', { values: { name } })}</p>
  {#if failed}
    <InlineError compact message={$t('frameleaf_people_featured_failed')} onRetry={() => load()} />
  {:else if !loading && assets.length === 0}
    <EmptyRow title={$t('frameleaf_people_featured_empty')} />
  {:else}
    <div class="grid" role="radiogroup" use:rovingFocus aria-label={$t('photos')}>
      {#each assets as asset, index (asset.id)}
        {@const box = faceBoxes.get(asset.id)}
        <button
          type="button"
          role="radio"
          class="tile"
          class:current={current === asset.id}
          aria-checked={current === asset.id}
          aria-label={current === asset.id
            ? $t('frameleaf_people_featured_current', { values: { name: asset.originalFileName } })
            : asset.originalFileName}
          disabled={busy}
          data-initial-focus={index === 0 ? '' : undefined}
          onclick={() => void select(asset)}
        >
          {#if box}
            <FaceCrop src={getAssetMediaUrl({ id: asset.id, size: AssetMediaSize.Preview })} {box} size={96} />
          {:else}
            <img src={getAssetMediaUrl({ id: asset.id, size: AssetMediaSize.Thumbnail })} alt="" loading="lazy" />
          {/if}
          {#if asset.type === AssetTypeEnum.Video}
            <span class="video" aria-hidden="true"><Icon icon={mdiPlay} size="14" /></span>
          {/if}
          {#if current === asset.id}
            <span class="check" aria-hidden="true"><Icon icon={mdiCheck} size="16" /></span>
          {/if}
        </button>
      {/each}
    </div>
    {#if loading}
      <div class="loading"><GridSkeleton tiles={6} minTile="112px" /></div>
    {:else if nextCursor}
      <div class="more">
        <Button onclick={() => void load(nextCursor!)}>{$t('frameleaf_people_show_more')}</Button>
      </div>
    {/if}
  {/if}
  {#snippet actions()}
    <Button onclick={() => (open = false)}>{$t('done')}</Button>
  {/snippet}
</Dialog>

<style>
  /* template/src/people.css `.pp-featured-*`. */
  .hint {
    margin: 0 0 var(--fl-space-4);
    color: var(--fl-muted);
    line-height: 1.5;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(112px, 1fr));
    gap: var(--fl-space-3);
  }
  .tile {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    aspect-ratio: 1;
    padding: 0;
    overflow: hidden;
    background: var(--fl-raised);
    border: 2px solid transparent;
    border-radius: var(--fl-radius-card);
  }
  .tile img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .tile:hover {
    border-color: var(--fl-muted);
  }
  .tile.current {
    border-color: var(--fl-accent);
  }
  .video,
  .check {
    position: absolute;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    color: var(--fl-viewer-text);
    background: var(--fl-scrim);
    border-radius: 50%;
  }
  .video {
    left: 6px;
    bottom: 6px;
  }
  .check {
    top: 6px;
    right: 6px;
    color: var(--fl-accent-text);
    background: var(--fl-accent);
  }
  .more {
    display: flex;
    justify-content: center;
    margin-top: var(--fl-space-3);
  }
  @media (max-width: 700px) {
    .grid {
      grid-template-columns: repeat(3, minmax(0, 1fr));
    }
  }
  .loading {
    padding-top: var(--fl-space-2);
  }
</style>
