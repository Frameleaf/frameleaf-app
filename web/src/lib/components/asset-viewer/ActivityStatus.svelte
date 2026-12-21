<script lang="ts">
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import type { ActivityResponseDto } from '@frameleaf/sdk';
  import { Button } from '@frameleaf/ui';
  import { mdiCommentOutline, mdiThumbUp, mdiThumbUpOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  type ActivityStatusProps = {
    isLiked: ActivityResponseDto | null;
    numberOfComments: number | undefined;
    numberOfLikes: number | undefined;
    disabled: boolean;
    onFavorite: () => void;
  };

  const { isLiked, numberOfComments, numberOfLikes, disabled, onFavorite }: ActivityStatusProps = $props();

  const liked = $derived(isLiked !== null);
  const formattedLikes = $derived(numberOfLikes ? numberOfLikes.toLocaleString($locale) : '');
  const formattedComments = $derived(numberOfComments ? numberOfComments.toLocaleString($locale) : '');
  const likeAriaLabel = $derived(
    formattedLikes ? `${$t('frameleaf_album_activity_like')}, ${formattedLikes}` : $t('frameleaf_album_activity_like'),
  );
  const commentAriaLabel = $derived(
    $t('frameleaf_album_activity_button', { values: { count: numberOfComments ?? 0 } }),
  );
</script>

<div class="flex items-center justify-center gap-1 rounded-full border bg-subtle/70 p-1">
  <Button
    {disabled}
    aria-label={likeAriaLabel}
    aria-pressed={liked}
    onclick={onFavorite}
    leadingIcon={liked ? mdiThumbUp : mdiThumbUpOutline}
    shape="round"
    size="large"
    variant="ghost"
    color={liked ? 'primary' : 'secondary'}
    class="p-3 text-base"
  >
    {#if formattedLikes}
      {formattedLikes}
    {/if}
  </Button>
  <Button
    aria-label={commentAriaLabel}
    onclick={() => assetViewerManager.toggleActivityPanel()}
    leadingIcon={mdiCommentOutline}
    shape="round"
    size="large"
    variant="ghost"
    color="secondary"
    class="p-3 text-base"
  >
    {#if formattedComments}
      {formattedComments}
    {/if}
  </Button>
</div>
