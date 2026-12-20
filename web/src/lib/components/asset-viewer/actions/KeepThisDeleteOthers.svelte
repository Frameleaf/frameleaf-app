<script lang="ts">
  import MenuOption from '$lib/components/shared-components/context-menu/MenuOption.svelte';
  import { AssetAction } from '$lib/constants';
  import { confirmFrameleaf } from '$lib/frameleaf/confirm';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { keepThisDeleteOthers } from '$lib/utils/asset-utils';
  import { toTimelineAsset } from '$lib/utils/timeline-util';
  import type { AssetResponseDto, StackResponseDto } from '@frameleaf/sdk';
  import { mdiPinOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import type { OnAction } from './action';

  type KeepThisDeleteOthersProps = {
    /** Menu label override passed by the viewer's More menu (FL-35, V-11). */
    text?: string;
    stack: StackResponseDto;
    asset: AssetResponseDto;
    onAction: OnAction;
  };

  const { stack, asset, onAction, text }: KeepThisDeleteOthersProps = $props();

  const optionLabel = $derived(text ?? $t('frameleaf_viewer_menu_keep_this'));

  async function runKeepOnlySelected() {
    const selectedAsset = asset;
    const selectedStack = stack;
    const notify = onAction;
    const isSameSession = authManager.captureSession();

    const confirmed = await confirmFrameleaf({
      title: $t('frameleaf_viewer_menu_keep_this'),
      prompt: $t('confirm_keep_this_delete_others'),
      confirmText: $t('delete_others'),
      danger: true,
    });

    if (!confirmed || !isSameSession()) {
      return;
    }

    const retained = await keepThisDeleteOthers(selectedAsset, selectedStack);
    if (retained && isSameSession()) {
      notify({ type: AssetAction.UNSTACK, assets: [toTimelineAsset(retained)] });
    }
  }
</script>

<MenuOption icon={mdiPinOutline} text={optionLabel} onClick={runKeepOnlySelected} />
