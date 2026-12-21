<script lang="ts">
  import MenuOption from '$lib/components/shared-components/context-menu/MenuOption.svelte';
  import { AssetAction } from '$lib/constants';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { handleError } from '$lib/utils/handle-error';
  import { updateStack, type AssetResponseDto, type StackResponseDto } from '@frameleaf/sdk';
  import { mdiImageCheckOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import type { OnAction } from './action';

  type SetStackPrimaryAssetProps = {
    /** Menu label override passed by the viewer's More menu (FL-35, V-11). */
    text?: string;
    stack: StackResponseDto;
    asset: AssetResponseDto;
    onAction: OnAction;
  };

  const { stack, asset, onAction, text }: SetStackPrimaryAssetProps = $props();

  const optionLabel = $derived(text ?? $t('set_stack_primary_asset'));

  async function promoteToPrimary() {
    const stackId = stack.id;
    const assetId = asset.id;
    const notify = onAction;
    const isSameSession = authManager.captureSession();

    try {
      const updated = await updateStack({ id: stackId, stackUpdateDto: { primaryAssetId: assetId } });
      if (updated && isSameSession()) {
        notify({ type: AssetAction.SET_STACK_PRIMARY_ASSET, stack: updated });
      }
    } catch (error) {
      if (isSameSession()) {
        handleError(error, $t('errors.something_went_wrong'));
      }
    }
  }
</script>

<MenuOption icon={mdiImageCheckOutline} text={optionLabel} onClick={promoteToPrimary} />
