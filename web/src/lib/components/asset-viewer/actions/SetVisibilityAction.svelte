<script lang="ts">
  /**
   * Viewer Lock / Unlock menu action (FL-34).
   * Locking preserves albums and organization while hiding the item until the session is unlocked.
   */
  import MenuOption from '$lib/components/shared-components/context-menu/MenuOption.svelte';
  import { AssetAction } from '$lib/constants';
  import { ensureLockedPin, undoLock } from '$lib/frameleaf/locked-access';
  import { toastUndo } from '$lib/frameleaf/toast';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
  import { handleError } from '$lib/utils/handle-error';
  import { AssetVisibility, lockAssets, unlockAssets } from '@frameleaf/sdk';
  import { mdiLockOpenVariantOutline, mdiLockOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import type { OnAction, PreAction } from './action';

  type SetVisibilityActionProps = {
    asset: TimelineAsset;
    onAction: OnAction;
    preAction: PreAction;
    /** Menu label override passed by the viewer's More menu. */
    text?: string;
  };

  const { asset, onAction, preAction, text }: SetVisibilityActionProps = $props();

  const isLocked = $derived(asset.visibility === AssetVisibility.Locked);
  const optionLabel = $derived(
    text ?? (isLocked ? $t('frameleaf_bulk_unmark_sensitive') : $t('frameleaf_bulk_mark_sensitive')),
  );
  const optionIcon = $derived(isLocked ? mdiLockOpenVariantOutline : mdiLockOutline);

  async function revertLock(assetId: string) {
    try {
      await undoLock([assetId]);
    } catch (error) {
      handleError(error, $t('frameleaf_lock_unlock_failed'));
    }
  }

  async function runToggleVisibility() {
    const selectedAsset = asset;
    const wasLocked = isLocked;
    const actionType = wasLocked ? AssetAction.SET_VISIBILITY_TIMELINE : AssetAction.SET_VISIBILITY_LOCKED;

    try {
      // FL-2107: ensure a PIN exists before locking so the item remains accessible.
      if (!wasLocked && !(await ensureLockedPin())) {
        return;
      }

      await preAction({ type: actionType, asset: selectedAsset });
      const mutation = wasLocked ? unlockAssets : lockAssets;
      await mutation({ bulkIdsDto: { ids: [selectedAsset.id] } });

      if (!wasLocked) {
        eventManager.emit('AssetsMarkNsfw', [selectedAsset.id]);
        toastUndo($t('frameleaf_lock_done', { values: { count: 1 } }), () => revertLock(selectedAsset.id));
      }

      onAction({ type: actionType, asset: selectedAsset });
    } catch (error) {
      handleError(error, wasLocked ? $t('frameleaf_lock_unlock_failed') : $t('frameleaf_lock_lock_failed'));
    }
  }
</script>

<MenuOption icon={optionIcon} text={optionLabel} onClick={runToggleVisibility} />
