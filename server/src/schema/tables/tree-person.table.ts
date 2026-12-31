import {
  Column,
  CreateDateColumn,
  ForeignKeyColumn,
  Index,
  PrimaryGeneratedColumn,
  Table,
  Unique,
  UpdateDateColumn,
} from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { UserTable } from 'src/schema/tables/user.table.js';

/**
 * FL-985: an individual in an owner's family tree who has no library person (no faces) yet, typically created
 * by importing a GEDCOM file. `gedcomId` lets a re-import of the same file match and update the same row
 * without creating duplicates.
 */
@Table('tree_person')
@Unique({
  name: 'tree_person_ownerId_id_uq',
  columns: ['ownerId', 'id'],
})
@Index({
  name: 'tree_person_ownerId_gedcomId_uq',
  columns: ['ownerId', 'gedcomId'],
  unique: true,
  where: '"gedcomId" IS NOT NULL',
})
export class TreePersonTable {
  @PrimaryGeneratedColumn()
  id!: Generated<string>;

  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  ownerId!: string;

  @Column({ type: 'text', default: '' })
  name!: Generated<string>;

  @Column({ type: 'date', nullable: true })
  birthDate!: Timestamp | null;

  @Column({ type: 'text', nullable: true })
  birthDatePrecision!: string | null;

  @Column({ type: 'date', nullable: true })
  deathDate!: Timestamp | null;

  @Column({ type: 'text', nullable: true })
  deathDatePrecision!: string | null;

  @Column({ type: 'text', nullable: true })
  gedcomId!: string | null;

  @CreateDateColumn()
  createdAt!: Generated<Timestamp>;

  @UpdateDateColumn()
  updatedAt!: Generated<Timestamp>;
}

/** Typed outside `DB` (TS2590). */
export type TreePersonTables = { tree_person: TreePersonTable };
