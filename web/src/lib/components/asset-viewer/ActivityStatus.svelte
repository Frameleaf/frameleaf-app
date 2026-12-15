<script lang="ts">
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import type { ActivityResponseDto } from '@frameleaf/sdk';
  import { Button } from '@frameleaf/ui';
  import { mdiCommentOutline, mdiThumbUp, mdiThumbUpOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  interface Props {
    isLiked: ActivityResponseDto | null;
    numberOfComments: number | undefined;
    numberOfLikes: number | undefined;
    disabled: boolean;
    onFavorite: () => void;
  }

  let { isLiked, numberOfComments, numberOfLikes, disabled, onFavorite }: Props = $props();

  const likeLabel = $derived(
    numberOfLikes
      ? `${$t('frameleaf_album_activity_like')}, ${numberOfLikes.toLocaleString($locale)}`
      : $t('frameleaf_album_activity_like'),
  );
</script>

<div class="flex items-center justify-center gap-1 rounded-full border bg-subtle/70 p-1">
  <Button
    {disabled}
    aria-label={likeLabel}
    aria-pressed={!!isLiked}
    onclick={onFavorite}
    leadingIcon={isLiked ? mdiThumbUp : mdiThumbUpOutline}
    shape="round"
    size="large"
    variant="ghost"
    color={isLiked ? 'primary' : 'secondary'}
    class="p-3 text-base"
  >
    {#if numberOfLikes}
      {numberOfLikes.toLocaleString($locale)}
    {/if}
  </Button>
  <Button
    aria-label={$t('frameleaf_album_activity_button', { values: { count: numberOfComments ?? 0 } })}
    onclick={() => assetViewerManager.toggleActivityPanel()}
    leadingIcon={mdiCommentOutline}
    shape="round"
    size="large"
    variant="ghost"
    color="secondary"
    class="p-3 text-base"
  >
    {#if numberOfComments}
      {numberOfComments.toLocaleString($locale)}
    {/if}
  </Button>
</div>
