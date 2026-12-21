<script lang="ts">
  import { ICON_SIZE } from '$lib/frameleaf/tokens';
  import { Icon } from '@frameleaf/ui';
  import { mdiChevronRight } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import NavigationArea from '../NavigationArea.svelte';

  type NextAssetActionProps = {
    onNextAsset: () => void;
  };

  const { onNextAsset }: NextAssetActionProps = $props();

  // FL-148: ArrowRight is bound unconditionally by AssetViewer so keypresses work while nextAsset resolves.
</script>

<NavigationArea onClick={onNextAsset} label={$t('view_next_asset')}>
  <Icon icon={mdiChevronRight} size={ICON_SIZE.xl} aria-hidden />
</NavigationArea>
