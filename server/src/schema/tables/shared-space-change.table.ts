import { Column, CreateDateColumn, ForeignKeyColumn, Index, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { PrimaryGeneratedUuidV7Column } from 'src/decorators.js';
import { AlbumTable } from 'src/schema/tables/album.table.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { SharedSpacePersonTable } from 'src/schema/tables/shared-space-person.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';

/** The fields one change touched, as they were (`before`) or became (`after`). Only the fields sent are present. */
export type SharedSpaceChangeValue = {
  dateTimeOriginal?: string | null;
  /** The time zone by name, with a date. */
  timeZone?: string | null;
  description?: string;
  latitude?: number | null;
  longitude?: number | null;
  name?: string;
};

/**
 * FL-794: one change a member made to the details of something in a shared space — an item's date,
 * place or description, or the space's name for a linked person — with the value it replaced, so it
 * can be listed and undone. Undoing writes a second row whose `undoOfId` names the first.
 *
 * Kept apart from `shared_space_event` so the activity feed's event types, which the apps decode
 * strictly, stay as they are. Exactly one of `assetId` and `personLinkId` is set; a row goes with
 * the item or the link it changed. Read and written with raw SQL only, so it stays out of the DB type union
 * (TS2590).
 */
@Index({ name: 'shared_space_change_albumId_createdAt_idx', columns: ['albumId', 'createdAt'] })
@Index({
  name: 'shared_space_change_undoOfId_uq',
  columns: ['undoOfId'],
  where: '("undoOfId" IS NOT NULL)',
  unique: true,
})
@Table({ name: 'shared_space_change' })
export class SharedSpaceChangeTable {
  @PrimaryGeneratedUuidV7Column()
  id!: Generated<string>;

  /** The shared space. Always an album row with `kind = 'space'`. */
  @ForeignKeyColumn(() => AlbumTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false, index: false })
  albumId!: string;

  /** Who made the change. Null once that account is gone. */
  @ForeignKeyColumn(() => UserTable, { onDelete: 'SET NULL', onUpdate: 'CASCADE', nullable: true })
  actorId!: string | null;

  @ForeignKeyColumn(() => AssetTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: true })
  assetId!: string | null;

  @ForeignKeyColumn(() => SharedSpacePersonTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: true })
  personLinkId!: string | null;

  @Column({ type: 'jsonb' })
  before!: SharedSpaceChangeValue;

  @Column({ type: 'jsonb' })
  after!: SharedSpaceChangeValue;

  /** The change this one undid. A change is undone once at most. */
  @Column({ type: 'uuid', nullable: true })
  undoOfId!: string | null;

  @CreateDateColumn()
  createdAt!: Generated<Timestamp>;
}
