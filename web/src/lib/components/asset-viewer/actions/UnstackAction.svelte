<script lang="ts">
  import MenuOption from '$lib/components/shared-components/context-menu/MenuOption.svelte';
  import { AssetAction } from '$lib/constants';
  import { deleteStack } from '$lib/utils/asset-utils';
  import { toTimelineAsset } from '$lib/utils/timeline-util';
  import type { StackResponseDto } from '@frameleaf/sdk';
  import { mdiImageOffOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import type { OnAction } from './action';

  type UnstackActionProps = {
    /** Menu label override passed by the viewer's More menu (FL-35, V-11). */
    text?: string;
    stack: StackResponseDto;
    onAction: OnAction;
  };

  const { stack, onAction, text }: UnstackActionProps = $props();

  const optionLabel = $derived(text ?? $t('unstack'));

  async function releaseStack() {
    const releasedAssets = await deleteStack([stack.id]);
    if (!releasedAssets) {
      return;
    }

    onAction({
      type: AssetAction.UNSTACK,
      assets: releasedAssets.map((item) => toTimelineAsset(item)),
    });
  }
</script>

<MenuOption icon={mdiImageOffOutline} text={optionLabel} onClick={releaseStack} />
