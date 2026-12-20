<script lang="ts">
  import MenuOption from '$lib/components/shared-components/context-menu/MenuOption.svelte';
  import { AssetAction } from '$lib/constants';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { handleError } from '$lib/utils/handle-error';
  import { createStack, type AssetResponseDto, type StackResponseDto } from '@frameleaf/sdk';
  import { modalManager } from '@frameleaf/ui';
  import { mdiImageMultipleOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import type { OnAction } from './action';

  type AddToStackActionProps = {
    /** Menu label override passed by the viewer's More menu (FL-35, V-11). */
    text?: string;
    asset: AssetResponseDto;
    stack: StackResponseDto | null;
    onAction: OnAction;
  };

  const { asset, stack, onAction, text }: AddToStackActionProps = $props();

  const optionLabel = $derived(text ?? $t('add_upload_to_stack'));

  async function addPhotosToStack() {
    const selectedAsset = asset;
    const primaryId = stack?.primaryAssetId ?? selectedAsset.id;
    const emitAction = onAction;
    const isSameSession = authManager.captureSession();

    try {
      // Pick from library or upload directly into the stack (FL-2126).
      const { default: StackPhotoPicker } = await import('$lib/components/frameleaf/StackPhotoPicker.svelte');
      const pickedIds = (await modalManager.show(StackPhotoPicker, { asset: selectedAsset })) ?? [];
      if (pickedIds.length === 0 || !isSameSession()) {
        return;
      }

      // Leading ID remains primary and retains existing stack members.
      const createdStack = await createStack({
        stackCreateDto: { assetIds: [primaryId, ...pickedIds] },
      });
      if (isSameSession()) {
        emitAction({ type: AssetAction.STACK, stack: createdStack });
      }
    } catch (error) {
      if (isSameSession()) {
        handleError(error, $t('errors.failed_to_stack_assets'));
      }
    }
  }
</script>

<MenuOption icon={mdiImageMultipleOutline} text={optionLabel} onClick={addPhotosToStack} />
