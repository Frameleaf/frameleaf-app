import type { AssetRepository } from 'src/repositories/asset.repository.js';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { costReusedRead } from 'src/queue/coalesced-task.js';
import { changedOwnSince } from 'src/utils/own-changes.js';

type Snapshot = Awaited<ReturnType<AssetRepository['currentSnapshot']>>;

/**
 * A count or list over a whole library, kept and reused (`costReusedRead`) for one set of owners and one privacy scope.
 *
 * While nothing changed it is reused as it is. Once something did, it is still shown, and read again behind it, unless
 * the change may matter to the person looking: they changed something themselves, or something was locked, hidden,
 * trashed or deleted since (FL-2501). Before FL-2529 any write at all threw it away, so while photos were
 * being processed every visit to Places counted the whole library again, five times over.
 */
export const libraryRead = <K, T extends object>(
  assets: () => AssetRepository,
  load: (key: K) => Promise<T>,
  scope: (key: K) => { ownerIds: string[]; options: HiddenContentQueryOptions },
  { factor, minCostMs = 100 }: { factor?: number; minCostMs?: number } = {},
) => {
  const read = costReusedRead(
    async (key: K) => {
      const snapshot: Snapshot | void = await assets()
        .currentSnapshot()
        .catch(() => {});
      return { snapshot, result: await load(key) };
    },
    {
      factor,
      minCostMs,
      current: async ({ snapshot }) => !!snapshot && (await assets().timelineUnchangedSince(snapshot)) !== undefined,
      presentable: async ({ snapshot }, key) => {
        const { ownerIds, options } = scope(key);
        return (
          !!snapshot &&
          !changedOwnSince(ownerIds, snapshot.takenAt) &&
          !(await assets()
            .mayHaveHiddenSince(ownerIds, options, new Date(snapshot.takenAt))
            .catch(() => true))
        );
      },
    },
  );
  return async (key: K): Promise<T> => (await read(key)).result;
};
