import { deleteAssets as bulkDeleteAssets, LibraryScope, restoreAssets, updateAssets } from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { t, type MessageFormatter } from 'svelte-i18n';
import { get } from 'svelte/store';
import { page } from '$app/state';
import { keptInBoards, trashScope } from '$lib/frameleaf/search-context';
import { TimelineManager } from '$lib/managers/timeline-manager/timeline-manager.svelte';
import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
import type { StackResponse } from '$lib/utils/asset-utils';
import { handleError } from './handle-error';

export type OnDelete = (assetIds: string[]) => void;
export type OnUndoDelete = (assets: TimelineAsset[]) => void | Promise<void>;

const formatDeleteSummary = (
  translate: MessageFormatter,
  force: boolean,
  totalCount: number,
  keptCount: number,
): string => {
  if (force) {
    return translate('assets_permanently_deleted_count', { values: { count: totalCount } });
  }

  const trashedCount = totalCount - keptCount;
  if (trashedCount === 0) {
    return translate('frameleaf_boards_removed_from_photos');
  }

  const summaryParts = [translate('assets_trashed_count', { values: { count: trashedCount } })];
  if (keptCount > 0) {
    summaryParts.push(translate('frameleaf_boards_kept_count', { values: { count: keptCount } }));
  }
  return summaryParts.join('. ');
};

const restoreDeletedAssets = async (
  onUndoDelete: OnUndoDelete,
  assets: TimelineAsset[],
  keptIds: string[] = [],
): Promise<void> => {
  const translate = get(t);
  try {
    const keptSet = new Set(keptIds);
    const trashedIds = assets.map((asset) => asset.id).filter((id) => !keptSet.has(id));

    if (keptIds.length > 0) {
      await updateAssets({ assetBulkUpdateDto: { ids: keptIds, libraryScope: LibraryScope.Both } });
    }
    if (trashedIds.length > 0) {
      await restoreAssets({ bulkIdsDto: { ids: trashedIds } });
    }
    await onUndoDelete(assets);
  } catch (error) {
    handleError(error, translate('errors.unable_to_restore_assets'));
  }
};

export const deleteAssets = async (
  force: boolean,
  onAssetDelete: OnDelete,
  assets: TimelineAsset[],
  onUndoDelete: OnUndoDelete | undefined = undefined,
): Promise<void> => {
  const translate = get(t);
  try {
    const ids = assets.map((asset) => asset.id);
    // Items shared with Boards leave Photos without entering Trash when soft-deleted from Photos.
    const response = await bulkDeleteAssets({
      assetBulkDeleteDto: { ids, force, libraryScope: force ? undefined : trashScope(page) },
    });
    const keptIds = keptInBoards(response);
    onAssetDelete(ids);

    toastManager.primary(
      {
        description: formatDeleteSummary(translate, force, ids.length, keptIds.length),
        button:
          onUndoDelete && !force
            ? {
                label: translate('undo'),
                color: 'secondary',
                onclick: () => restoreDeletedAssets(onUndoDelete, assets, keptIds),
              }
            : undefined,
      },
      { timeout: 5000 },
    );
  } catch (error) {
    handleError(error, translate('errors.unable_to_delete_assets'));
  }
};

/**
 * Server-paged and custom-ordered timelines derive bucket totals, page cursors, and hidden stack
 * members from the backend, so stack mutations trigger a single refresh instead of local patching.
 */
const refreshServerDrivenTimeline = (timelineManager: TimelineManager): boolean => {
  if (!timelineManager.calendarPaged && !timelineManager.ordered) {
    return false;
  }
  void timelineManager.refresh();
  return true;
};

/**
 * Applies a newly created stack to the timeline by annotating its primary asset and removing
 * secondary stack members from the visible list.
 */
export function updateStackedAssetInTimeline(
  timelineManager: TimelineManager,
  { stack, toDeleteIds }: StackResponse,
): void {
  if (stack === undefined || refreshServerDrivenTimeline(timelineManager)) {
    return;
  }

  timelineManager.update([stack.primaryAssetId], (asset) => {
    asset.stack = {
      id: stack.id,
      primaryAssetId: stack.primaryAssetId,
      assetCount: stack.assets.length,
    };
  });

  timelineManager.removeAssets(toDeleteIds);
}

/**
 * Clears stack metadata on unstacked assets and reinserts all previously hidden members into the timeline.
 */
export function updateUnstackedAssetInTimeline(timelineManager: TimelineManager, assets: TimelineAsset[]): void {
  if (refreshServerDrivenTimeline(timelineManager)) {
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
