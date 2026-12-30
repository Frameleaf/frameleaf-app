import { Column, ForeignKeyColumn, Index, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { PrimaryGeneratedUuidV7Column } from 'src/decorators.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { FoundFileTable } from 'src/schema/tables/found-file.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';

export type SamePhotoDecisionKind = 'confirmed' | 'rejected';

/**
 * FL-2467: a person's decision about whether a found file on the drive is the same photo as one of
 * their missing photos, with what Undo needs to revert it.
 */
@Table('same_photo_decision')
@Index({
  name: 'same_photo_decision_owner_active_idx',
  columns: ['ownerId', 'decidedAt'],
  where: '"undoneAt" IS NULL',
})
@Index({
  name: 'same_photo_decision_pair_active_uq',
  columns: ['assetId', 'foundFileId'],
  unique: true,
  where: '"undoneAt" IS NULL',
})
@Index({
  name: 'same_photo_decision_batch_idx',
  columns: ['batchId'],
  where: '"batchId" IS NOT NULL AND "undoneAt" IS NULL',
})
export class SamePhotoDecisionTable {
  @PrimaryGeneratedUuidV7Column()
  id!: Generated<string>;

  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  ownerId!: string;

  @ForeignKeyColumn(() => AssetTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  assetId!: string;

  @ForeignKeyColumn(() => FoundFileTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  foundFileId!: string;

  @Column({ type: 'text' })
  decision!: SamePhotoDecisionKind;

  @Column({ type: 'uuid', nullable: true })
  batchId!: string | null;

  @Column({ type: 'text', nullable: true })
  previousPath!: string | null;

  @Column({ type: 'bytea', nullable: true })
  previousChecksum!: Buffer | null;

  @Column({ type: 'text', nullable: true })
  previousChecksumAlgorithm!: string | null;

  @Column({ type: 'text', nullable: true })
  previousOutcome!: string | null;

  @Column({ type: 'text', nullable: true })
  previousReason!: string | null;

  @Column({ type: 'uuid', nullable: true })
  mergedAssetId!: string | null;

  @Column({ type: 'timestamp with time zone', default: () => 'now()' })
  decidedAt!: Generated<Timestamp>;

  @Column({ type: 'timestamp with time zone', nullable: true })
  undoneAt!: Timestamp | null;
}
