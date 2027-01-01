import { type Kysely, sql } from 'kysely';
import type { DB } from 'src/schema/index.js';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { uuidV7Floor } from 'src/repositories/album-summary.repository.js';
import { anyUuid, getHiddenContentFilter } from 'src/utils/database.js';

/** As long as a transaction that hides something can take. */
const HIDDEN_SINCE_MARGIN_MS = 10 * 60_000;

/** Nothing older is vouched for: the record of a deletion is pruned after 31 days (`SyncService`). */
const HIDDEN_SINCE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

/**
 * Whether an answer counted at `since` may hold something its viewer must not see any more: an item of `ownerIds`
 * trashed, deleted or locked since, or one their Locked rules hide. It may say so without need, never the other way
 * round: a transaction gets its time when it begins, so the last minutes before `since` are included. Archiving hides
 * nothing from its owner, and a person's own change is never answered from a kept count (`libraryRead`).
 */
export const mayHaveHiddenSince = async (
  db: Kysely<DB>,
  ownerIds: string[],
  options: HiddenContentQueryOptions,
  since: Date,
): Promise<boolean> => {
  if (Date.now() - since.getTime() > HIDDEN_SINCE_MAX_AGE_MS) {
    return true;
  }
  const rules = getHiddenContentFilter(options);
  if (rules?.includeNsfw || options.onlyHiddenContent || options.othersRulesViewerId !== undefined) {
    return true;
  }
  const from = new Date(since.getTime() - HIDDEN_SINCE_MARGIN_MS);
  const floor = sql`${uuidV7Floor(from)}::uuid`;
  const owners = anyUuid(ownerIds);
  const revealed = options.revealLockedOwnerId;
  const checks = [
    // the newest of each owner's trash, which its index gives at once: asked plainly for any row this recent,
    // PostgreSQL expects to meet one soon and reads the whole table when there is none
    sql`select 1 from unnest(${`{${ownerIds.join(',')}}`}::uuid[]) owner(id) cross join lateral (
        select "deletedAt" from asset where "ownerId" = owner.id and "deletedAt" is not null
        order by "deletedAt" desc limit 1
      ) newest where newest."deletedAt" >= ${from}`,
    sql`select 1 from asset_audit where "deletedAt" >= ${from} and "ownerId" = ${owners}`,
    sql`select 1 from asset_lock inner join asset on asset.id = asset_lock."assetId"
      where asset_lock."lockedAt" >= ${from} and asset."ownerId" = ${owners}
        ${revealed ? sql`and asset."ownerId" != ${revealed}::uuid` : sql``}`,
  ];
  if (rules && rules.tagIds.length > 0) {
    checks.push(
      sql`select 1 from tag_asset inner join tag_closure on tag_closure.id_descendant = tag_asset."tagId"
        where tag_asset."updateId" >= ${floor} and tag_closure.id_ancestor = ${anyUuid(rules.tagIds)}`,
      // a tag moved under a Locked one hides what it marks
      sql`select 1 from tag where "updateId" >= ${floor} and "userId" = ${rules.userId}::uuid`,
    );
  }
  if (rules && rules.personIds.length > 0) {
    checks.push(
      sql`select 1 from asset_face where "updateId" >= ${floor} and "personGroupId" = ${anyUuid(rules.personIds)}`,
      // every write of a video face's person sets `matchedAt`
      sql`select 1 from video_face where "personGroupId" = ${anyUuid(rules.personIds)}
        and "matchedAt" >= ${from}`,
    );
  }
  if (rules && rules.petIds.length > 0) {
    checks.push(sql`select 1 from pet_observation where "updateId" >= ${floor} and "petId" = ${anyUuid(rules.petIds)}`);
  }
  const { rows } = await sql<{ hidden: boolean }>`
    select ${sql.join(
      checks.map((check) => sql`exists (${check})`),
      sql` or `,
    )} as hidden
  `.execute(db);
  return rows[0].hidden;
};
