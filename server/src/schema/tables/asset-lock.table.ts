import { AfterDeleteTrigger, Column, ForeignKeyColumn, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { TimelineChangeTrigger } from 'src/decorators.js';
import { AssetLockReason, AssetVisibility } from 'src/enum.js';
import { asset_visibility_enum } from 'src/schema/enums.js';
import { asset_lock_smart_search_change } from 'src/schema/functions.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';

/**
 * The one Locked state (FL-34). Mirrors migration 2100000000320-AddAssetLock.
 *
 * A row means the asset is locked: hidden from every read except its owner's elevated (PIN-unlocked)
 * session, and listed in that owner's Locked view. A lock is metadata, never a relocation: the asset
 * keeps its albums, favourites, tags, faces and stack, and its stored `visibility` is left alone (the
 * upstream `locked` visibility is no longer written). `src/utils/locked.ts` holds the predicate every
 * read uses.
 */
@Table('asset_lock')
@TimelineChangeTrigger('asset_lock_timeline_change')
@AfterDeleteTrigger({
  name: 'asset_lock_smart_search_change',
  scope: 'statement',
  function: asset_lock_smart_search_change,
  referencingOldTableAs: 'old',
})
export class AssetLockTable {
  @ForeignKeyColumn(() => AssetTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', primary: true })
  assetId!: string;

  /** `AssetLockReason`. */
  @Column()
  reason!: AssetLockReason;

  @Column({ type: 'timestamp with time zone', default: () => 'now()' })
  lockedAt!: Generated<Timestamp>;

  /** The account that locked it; null for detections and for the upgrade from the old Locked folder. */
  @ForeignKeyColumn(() => UserTable, { onDelete: 'SET NULL', onUpdate: 'CASCADE', nullable: true })
  lockedBy!: string | null;

  /**
   * The stored visibility the lock replaced, when creating it changed the asset's visibility: `locked`
   * for an asset moved out of the old Locked folder by the upgrade. Null otherwise.
   */
  @Column({ enum: asset_visibility_enum, nullable: true })
  previousVisibility!: AssetVisibility | null;

  /**
   * FL-195 follow-up: a Studio export result's lock inherited from its sources, released when its last
   * locked source is unlocked. False for every lock someone or something put on the asset itself.
   */
  @Column({ type: 'boolean', default: false })
  inherited!: Generated<boolean>;

  /**
   * Locked encryption: set while the asset is leaving Locked but its files are still being unsealed.
   * The asset stays locked until that finishes; null for every other lock.
   */
  @Column({ type: 'timestamp with time zone', nullable: true })
  pendingUnlockAt!: Timestamp | null;
}
