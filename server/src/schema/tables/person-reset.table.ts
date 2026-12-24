import { Check, Column, CreateDateColumn, ForeignKeyColumn, Index, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { PrimaryGeneratedUuidV7Column } from 'src/decorators.js';
import { UserTable } from 'src/schema/tables/user.table.js';

export type PersonResetMode = 'merges' | 'faces';
export type PersonResetStatus = 'running' | 'done' | 'failed' | 'undoing' | 'undone';
/**
 * What a reset acts on: the merges it undoes, or the faces it takes off with the decision time each one had.
 * `checked` is how many merged people the owner had confirmed before a sort, for its undo.
 */
export type PersonResetItems = {
  merges?: string[];
  faces?: Array<{ id: string; correctedAt: string | null }>;
  checked?: number;
};

/**
 * FL-2385: one reset of one person. `items` is fixed when it starts, so a run that was interrupted carries on
 * and an undo takes back exactly what it did. `personId` has no foreign key: the person may be deleted later.
 * Read with raw SQL and kept out of the shared `DB` interface, which is at the size TypeScript can still check.
 */
@Table('person_reset')
@Index({ name: 'person_reset_ownerId_createdAt_idx', columns: ['ownerId', 'createdAt'] })
@Check({ name: 'person_reset_mode_check', expression: `mode = ANY (ARRAY['merges'::text, 'faces'::text])` })
@Check({
  name: 'person_reset_status_check',
  expression: `status = ANY (ARRAY['running'::text, 'done'::text, 'failed'::text, 'undoing'::text, 'undone'::text])`,
})
export class PersonResetTable {
  @PrimaryGeneratedUuidV7Column()
  id!: Generated<string>;

  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false, index: false })
  ownerId!: string;

  @Column({ type: 'uuid' })
  personId!: string;

  @Column({ type: 'text' })
  mode!: PersonResetMode;

  @Column({ type: 'text', default: 'running' })
  status!: Generated<PersonResetStatus>;

  @Column({ type: 'integer' })
  total!: number;

  @Column({ type: 'integer', default: 0 })
  done!: Generated<number>;

  /** Merged people who had no faces left to put back. */
  @Column({ type: 'integer', default: 0 })
  skipped!: Generated<number>;

  @Column({ type: 'jsonb' })
  items!: PersonResetItems;

  @CreateDateColumn()
  createdAt!: Generated<Timestamp>;

  @Column({ type: 'timestamp with time zone', nullable: true })
  finishedAt!: Timestamp | null;
}
