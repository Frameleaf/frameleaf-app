<script lang="ts">
  import MenuOption from '$lib/components/shared-components/context-menu/MenuOption.svelte';
  import { AssetAction } from '$lib/constants';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { handleError } from '$lib/utils/handle-error';
  import { removeAssetFromStack, type AssetResponseDto, type StackResponseDto } from '@frameleaf/sdk';
  import { mdiImageMinusOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import type { OnAction } from './action';

  type RemoveAssetFromStackProps = {
    /** Menu label override passed by the viewer's More menu (FL-35, V-11). */
    text?: string;
    asset: AssetResponseDto;
    stack: StackResponseDto;
    onAction: OnAction;
  };

  const { asset, stack, onAction, text }: RemoveAssetFromStackProps = $props();

  const optionLabel = $derived(text ?? $t('viewer_remove_from_stack'));

  async function detachFromStack() {
    const selectedAsset = asset;
    const notify = onAction;
    const isSameSession = authManager.captureSession();
    const nextStack: StackResponseDto = {
      ...stack,
      assets: stack.assets.filter((member) => member.id !== selectedAsset.id),
    };

    try {
      await removeAssetFromStack({ id: nextStack.id, assetId: selectedAsset.id });
    } catch (error) {
      if (isSameSession()) {
        handleError(error, $t('errors.failed_to_unstack_assets'));
      }
      return;
    }

    if (isSameSession()) {
      notify({ type: AssetAction.REMOVE_ASSET_FROM_STACK, stack: nextStack, asset: selectedAsset });
    }
  }
</script>

<MenuOption icon={mdiImageMinusOutline} text={optionLabel} onClick={detachFromStack} />
