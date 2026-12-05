import {
  Check,
  Column,
  CreateDateColumn,
  ForeignKeyColumn,
  Index,
  PrimaryGeneratedColumn,
  Table,
} from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';

/**
 * FL-871: a generative edit of a photo (Generative Develop, FL-748). It is made as one develop version, `revisionId`,
 * whose master the ML worker generates; the version's status is the edit's. What was asked (`mode`, `prompt`,
 * `params`, `seed`) is recorded when the edit is requested, and the `model` and `destination` that made it when the
 * result arrives, for C2PA signing (E13). `referenceAssetId` is the second photo a transfer took its subject from.
 * Read and written with raw SQL only: it is not in the `DB` interface, whose table union TypeScript can no longer
 * widen (TS2590).
 */
@Table('asset_generative_edit')
@Index({ name: 'asset_generative_edit_revisionId_idx', columns: ['revisionId'], unique: true })
@Index({ name: 'asset_generative_edit_unsavedAt_idx', columns: ['unsavedAt'], where: '("unsavedAt" IS NOT NULL)' })
@Check({
  name: 'asset_generative_edit_mode_check',
  expression: "mode IN ('instruct','extend','relight','sky','transfer')",
})
export class AssetGenerativeEditTable {
  @PrimaryGeneratedColumn() id!: Generated<string>;
  @ForeignKeyColumn(() => AssetTable, { onDelete: 'CASCADE', index: true }) assetId!: string;
  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', index: true }) ownerId!: string;
  @Column({ type: 'uuid' }) revisionId!: string;
  @Column({ type: 'text' }) mode!: string;
  @Column({ type: 'text' }) prompt!: string;
  @Column({ type: 'jsonb' }) params!: Record<string, unknown>;
  @Column({ type: 'integer' }) seed!: number;
  @Column({ type: 'text', nullable: true }) model!: string | null;
  @Column({ type: 'text', nullable: true }) destination!: string | null;
  @Column({ type: 'uuid', nullable: true }) referenceAssetId!: string | null;
  @CreateDateColumn() createdAt!: Generated<Timestamp>;
  /** FL-1903: set while the try is unsaved (Generate panel); Save clears it, and the cleanup removes it once stale. */
  @Column({ type: 'timestamp with time zone', nullable: true }) unsavedAt!: Timestamp | null;
  /** FL-1903: the working version from before its session's first try, put back by the cleanup; null is the original. */
  @Column({ type: 'uuid', nullable: true }) baselineRevisionId!: string | null;
}
