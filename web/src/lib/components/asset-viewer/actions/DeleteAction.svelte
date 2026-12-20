<script lang="ts">
  /**
   * Viewer trash and permanent delete controls (audit V-4):
   * - Active item: "Move to trash" (or permanent delete when trash is disabled).
   * - Trashed item: "Restore" (when not locked) plus danger "Delete permanently".
   * - Delete/Backspace trigger the default action; Shift+Delete always prompts permanent deletion.
   */
  import { shortcuts } from '$lib/actions/shortcut';
  import { AssetAction } from '$lib/constants';
  import { isControlTarget, isDialogOpen, isTypingTarget } from '$lib/frameleaf/viewer-keys';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { deleteAssets, type OnUndoDelete } from '$lib/utils/actions';
  import { handleError } from '$lib/utils/handle-error';
  import { toTimelineAsset } from '$lib/utils/timeline-util';
  import { AssetVisibility, type AssetResponseDto } from '@frameleaf/sdk';
  import { IconButton } from '@frameleaf/ui';
  import { mdiDeleteForeverOutline, mdiDeleteOutline, mdiDeleteRestore } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import type { OnAction, PreAction } from './action';
  import { confirmAndDeletePermanently, restoreFromTrash } from './delete-permanently';

  type DeleteActionProps = {
    asset: AssetResponseDto;
    onAction: OnAction;
    preAction: PreAction;
    onUndoDelete?: OnUndoDelete;
  };

  const { asset, onAction, preAction, onUndoDelete }: DeleteActionProps = $props();

  const isPermanentByDefault = $derived(asset.isTrashed || !featureFlagsManager.value.trash);
  const canRestore = $derived(asset.isTrashed && asset.visibility !== AssetVisibility.Locked);
  const deleteIcon = $derived(isPermanentByDefault ? mdiDeleteForeverOutline : mdiDeleteOutline);
  const deleteAriaLabel = $derived(
    isPermanentByDefault ? $t('frameleaf_viewer_delete_permanently') : $t('frameleaf_viewer_move_to_trash'),
  );
  const deleteTitle = $derived(
    isPermanentByDefault ? $t('frameleaf_viewer_delete_permanently') : $t('frameleaf_viewer_move_to_trash_title'),
  );

  function canHandleShortcut(event: KeyboardEvent) {
    return !isTypingTarget(event.target) && !isDialogOpen();
  }

  async function executeDelete(forcePermanent = false) {
    if (isPermanentByDefault || forcePermanent) {
      await confirmAndDeletePermanently({ asset, preAction, onAction });
      return;
    }

    const item = toTimelineAsset(asset);
    try {
      await preAction({ type: AssetAction.TRASH, asset: item });
      await deleteAssets(false, () => onAction({ type: AssetAction.TRASH, asset: item }), [item], onUndoDelete);
    } catch (error) {
      handleError(error, $t('errors.unable_to_delete_asset'));
    }
  }

  const keyBindings = [
    {
      shortcut: { key: 'Delete' },
      onShortcut: (event: KeyboardEvent) => canHandleShortcut(event) && executeDelete(),
    },
    {
      shortcut: { key: 'Backspace' },
      onShortcut: (event: KeyboardEvent) =>
        canHandleShortcut(event) && !isControlTarget(event.target) && executeDelete(),
    },
    {
      shortcut: { key: 'Delete', shift: true },
      onShortcut: (event: KeyboardEvent) => canHandleShortcut(event) && executeDelete(true),
    },
  ];
</script>

<svelte:document use:shortcuts={keyBindings} />

{#if canRestore}
  <IconButton
    color="secondary"
    shape="round"
    variant="ghost"
    icon={mdiDeleteRestore}
    aria-label={$t('restore')}
    title={$t('restore')}
    onclick={() => restoreFromTrash({ asset, onAction })}
  />
{/if}

<span class="fl-trash-tool" class:danger={isPermanentByDefault}>
  <IconButton
    color="secondary"
    shape="round"
    variant="ghost"
    icon={deleteIcon}
    aria-label={deleteAriaLabel}
    title={deleteTitle}
    onclick={() => executeDelete()}
  />
</span>

<style>
  .fl-trash-tool {
    display: contents;
  }

  .fl-trash-tool.danger :global(button:hover:not(:disabled)) {
    color: var(--fl-danger);
  }
</style>
