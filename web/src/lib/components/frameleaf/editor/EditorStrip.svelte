<script lang="ts">
  /**
   * The photos around the open one, under Advanced's stage in Frameleaf 2.0 (FL-2490; prototype `EditStrip`,
   * `look2/EditorParts.jsx`). Choosing one opens it in the editor; ticking some gives them this photo's edits. It is
   * handed the caller's own list and never fetches one.
   */
  import { AssetMediaSize } from '@frameleaf/sdk';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';
  import ImageThumbnail from '$lib/components/assets/thumbnail/ImageThumbnail.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import { pendingRender } from '$lib/components/frameleaf/editor/pending-render.svelte';
  import { readEditorContinuity } from '$lib/frameleaf/editor-continuity';
  import { isRawName } from '$lib/frameleaf/library-care';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
  import { getAssetMediaUrl } from '$lib/utils';
  import { getAltText } from '$lib/utils/thumbnail-util';

  let {
    photos,
    current,
    picked = $bindable([]),
    synced = 0,
    onOpen,
    onSync,
  }: {
    photos: TimelineAsset[];
    current: string;
    picked?: string[];
    /** Changes when edits elsewhere may have changed, so the marks for unsaved edits are read again. */
    synced?: number;
    onOpen: (id: string) => void;
    /** Absent for a clip or a RAW file, whose edits do not go onto photos. */
    onSync?: () => void;
  } = $props();

  let applied = $state(0);
  onMount(() => eventManager.on({ AssetEditsApplied: () => applied++ }));
  onMount(() => {
    // messages stand above the strip (look2-editor.css)
    document.documentElement.classList.add('fl2-has-strip');
    return () => document.documentElement.classList.remove('fl2-has-strip');
  });

  let height = $state(0);
  $effect(() => {
    document.documentElement.style.setProperty('--fl2-strip-height', `${height}px`);
    return () => document.documentElement.style.removeProperty('--fl2-strip-height');
  });

  let strip = $state<HTMLElement>();
  $effect(() => {
    // the list grows as months load around the open photo
    // eslint-disable-next-line @typescript-eslint/no-unused-expressions
    [current, photos.length];
    strip?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  });

  const nameOf = (photo: TimelineAsset) => photo.originalFileName ?? $getAltText(photo);
  // Clips have their own editor, and a RAW file its own development with its own sync.
  const canPick = (photo: TimelineAsset) => !!onSync && !photo.isVideo && !isRawName(photo.originalFileName ?? '');
  const unsaved = $derived.by(() => {
    void synced;
    void applied;
    // a save still on its way when its photo was left settles that photo's draft as it lands
    return new Set(
      photos
        .filter(({ id }) => {
          void pendingRender(id);
          return id !== current && readEditorContinuity(id);
        })
        .map(({ id }) => id),
    );
  });
  const toggle = (id: string) =>
    (picked = picked.includes(id) ? picked.filter((item) => item !== id) : [...picked, id]);
</script>

<div class="fl2-strip" bind:offsetHeight={height}>
  {#if picked.length > 0 && onSync}
    <div class="fl2-strip-sync">
      <button type="button" class="ed-text-button" onclick={() => (picked = [])}>{$t('clear')}</button>
      <Button onclick={onSync}>{$t('frameleaf_develop_sync_to', { values: { count: picked.length } })}</Button>
    </div>
  {/if}
  <nav aria-label={$t('photos')} bind:this={strip}>
    {#each photos as photo (photo.id)}
      {@const here = photo.id === current}
      {@const name = nameOf(photo)}
      <div class={{ picked: picked.includes(photo.id) }}>
        <button
          type="button"
          aria-current={here || undefined}
          aria-label={[
            $t('frameleaf_editor_dialog_label', { values: { name } }),
            unsaved.has(photo.id) && $t('frameleaf_develop_status_unsaved'),
          ]
            .filter(Boolean)
            .join(', ')}
          title={name}
          onclick={(event) => {
            if (here) {
              return;
            }
            if ((event.metaKey || event.ctrlKey) && canPick(photo)) {
              toggle(photo.id);
            } else {
              onOpen(photo.id);
            }
          }}
        >
          <ImageThumbnail
            url={getAssetMediaUrl({ id: photo.id, size: AssetMediaSize.Thumbnail, cacheKey: photo.thumbhash })}
            altText=""
            widthStyle="{Math.round(Math.min(130, Math.max(36, 64 * photo.ratio)))}px"
            heightStyle="64px"
          />
        </button>
        {#if !here && canPick(photo)}
          <input
            type="checkbox"
            aria-label={$t('frameleaf_photography_select_photo', { values: { name } })}
            checked={picked.includes(photo.id)}
            onchange={() => toggle(photo.id)}
          />
        {/if}
        {#if unsaved.has(photo.id)}
          <i title={$t('frameleaf_develop_status_unsaved')}></i>
        {/if}
      </div>
    {/each}
  </nav>
</div>
