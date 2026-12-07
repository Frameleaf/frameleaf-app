import { deleteAssets as deleteBulk, LibraryScope, restoreAssets, updateAssets } from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { t } from 'svelte-i18n';
import { get } from 'svelte/store';
import { page } from '$app/state';
import { keptInBoards, trashScope } from '$lib/frameleaf/search-context';
import { TimelineManager } from '$lib/managers/timeline-manager/timeline-manager.svelte';
import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
import type { StackResponse } from '$lib/utils/asset-utils';
import { handleError } from './handle-error';

export type OnDelete = (assetIds: string[]) => void;
export type OnUndoDelete = (assets: TimelineAsset[]) => void | Promise<void>;

export const deleteAssets = async (
  force: boolean,
  onAssetDelete: OnDelete,
  assets: TimelineAsset[],
  onUndoDelete: OnUndoDelete | undefined = undefined,
) => {
  const $t = get(t);
  try {
    const ids = assets.map((a) => a.id);
    // FL-1986: from Photos, an item that also shows in Boards leaves Photos and stays in Boards
    const answer = await deleteBulk({
      assetBulkDeleteDto: { ids, force, libraryScope: force ? undefined : trashScope(page.url?.href) },
    });
    const kept = keptInBoards(answer);
    onAssetDelete(ids);

    const trashed = ids.length - kept.length;
    toastManager.primary(
      {
        description: force
          ? $t('assets_permanently_deleted_count', { values: { count: ids.length } })
          : trashed === 0
            ? $t('frameleaf_boards_removed_from_photos')
            : [
                $t('assets_trashed_count', { values: { count: trashed } }),
                ...(kept.length > 0 ? [$t('frameleaf_boards_kept_count', { values: { count: kept.length } })] : []),
              ].join('. '),
        button:
          onUndoDelete && !force
            ? { label: $t('undo'), color: 'secondary', onclick: () => undoDeleteAssets(onUndoDelete, assets, kept) }
            : undefined,
      },
      { timeout: 5000 },
    );
  } catch (error) {
    handleError(error, $t('errors.unable_to_delete_assets'));
  }
};

const undoDeleteAssets = async (onUndoDelete: OnUndoDelete, assets: TimelineAsset[], kept: string[] = []) => {
  const $t = get(t);
  try {
    const ids = assets.map((a) => a.id).filter((id) => !kept.includes(id));
    if (kept.length > 0) {
      await updateAssets({ assetBulkUpdateDto: { ids: kept, libraryScope: LibraryScope.Both } });
    }
    if (ids.length > 0) {
      await restoreAssets({ bulkIdsDto: { ids } });
    }
    await onUndoDelete(assets);
  } catch (error) {
    handleError(error, $t('errors.unable_to_restore_assets'));
  }
};

/**
 * Calendar pages and flat orders take their counts, page boundaries and a stack's hidden members from
 * the server, so a stack change there reads the timeline again (once) instead of patching it.
 */
const refreshedForStackChange = (timelineManager: TimelineManager) => {
  if (!timelineManager.calendarPaged && !timelineManager.ordered) {
    return false;
  }
  void timelineManager.refresh();
  return true;
};

/**
 * Update the asset stack state in the asset store based on the provided stack response.
 * This function updates the stack information so that the icon is shown for the primary asset
 * and removes any assets from the timeline that are marked for deletion.
 *
 * @param {TimelineManager} timelineManager - The timeline manager to update.
 * @param {StackResponse} stackResponse - The stack response containing the stack and assets to delete.
 */
export function updateStackedAssetInTimeline(timelineManager: TimelineManager, { stack, toDeleteIds }: StackResponse) {
  if (stack === undefined || refreshedForStackChange(timelineManager)) {
    return;
  }

  timelineManager.update(
    [stack.primaryAssetId],
    (asset) =>
      (asset.stack = {
        id: stack.id,
        primaryAssetId: stack.primaryAssetId,
        assetCount: stack.assets.length,
      }),
  );

  timelineManager.removeAssets(toDeleteIds);
}

/**
 * Update the timeline manager to reflect the unstacked state of assets.
 * This function updates the stack property of each asset to undefined, effectively unstacking them.
 * It also adds the unstacked assets back to the timeline manager.
 *
 * @param timelineManager - The timeline manager to update.
 * @param assets - The array of asset response DTOs to update in the timeline manager.
 */
export function updateUnstackedAssetInTimeline(timelineManager: TimelineManager, assets: TimelineAsset[]) {
  if (refreshedForStackChange(timelineManager)) {
    return;
  }
  timelineManager.update(
    assets.map((asset) => asset.id),
    (asset) => {
      asset.stack = null;
      return { remove: false };
    },
  );

  timelineManager.upsertAssets(assets);
}
