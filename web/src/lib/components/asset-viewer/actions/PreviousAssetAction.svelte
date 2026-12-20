<script lang="ts">
  import { ICON_SIZE } from '$lib/frameleaf/tokens';
  import { Icon } from '@frameleaf/ui';
  import { mdiChevronLeft } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import NavigationArea from '../NavigationArea.svelte';

  type PreviousAssetActionProps = {
    onPreviousAsset: () => void;
  };

  const { onPreviousAsset }: PreviousAssetActionProps = $props();

  // FL-148: ArrowLeft is bound unconditionally by AssetViewer so keypresses work while previousAsset resolves.
</script>

<NavigationArea onClick={onPreviousAsset} label={$t('view_previous_asset')}>
  <Icon icon={mdiChevronLeft} size={ICON_SIZE.xl} aria-hidden />
</NavigationArea>
