<script lang="ts">
  import { shortcut } from '$lib/actions/shortcut';
  import MenuOption from '$lib/components/shared-components/context-menu/MenuOption.svelte';
  import { AssetAction } from '$lib/constants';
  import { toggleArchive } from '$lib/utils/asset-utils';
  import { handleError } from '$lib/utils/handle-error';
  import { toTimelineAsset } from '$lib/utils/timeline-util';
  import type { AssetResponseDto } from '@frameleaf/sdk';
  import { mdiArchiveArrowDownOutline, mdiArchiveArrowUpOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import type { OnAction, PreAction } from './action';

  type ArchiveActionProps = {
    asset: AssetResponseDto;
    onAction: OnAction;
    preAction: PreAction;
    /** Menu label override passed by the viewer's More menu. */
    text?: string;
  };

  const { asset, onAction, preAction, text }: ArchiveActionProps = $props();

  const archived = $derived(asset.isArchived);
  const icon = $derived(archived ? mdiArchiveArrowUpOutline : mdiArchiveArrowDownOutline);
  const label = $derived(text ?? (archived ? $t('unarchive') : $t('to_archive')));

  async function runArchiveToggle() {
    const selectedAsset = asset;
    const notify = onAction;

    if (!selectedAsset.isArchived) {
      try {
        await preAction({ type: AssetAction.ARCHIVE, asset: toTimelineAsset(selectedAsset) });
      } catch (error) {
        handleError(
          error,
          $t('errors.unable_to_add_remove_archive', { values: { archived: selectedAsset.isArchived } }),
        );
        return;
      }
    }

    const updated = await toggleArchive(selectedAsset);
    if (!updated) {
      return;
    }

    notify({
      type: updated.isArchived ? AssetAction.ARCHIVE : AssetAction.UNARCHIVE,
      asset: toTimelineAsset(updated),
    });
  }
</script>

<svelte:document use:shortcut={{ shortcut: { key: 'a', shift: true }, onShortcut: runArchiveToggle }} />

<MenuOption {icon} text={label} onClick={runArchiveToggle} />
