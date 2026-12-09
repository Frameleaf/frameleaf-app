import { Check, CreateDateColumn, ForeignKeyColumn, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { UserTable } from 'src/schema/tables/user.table.js';

/**
 * FL-814: a child account's guardians. Each guardian is the child's partner (child → guardian, everything in scope),
 * which the child cannot end; a guardian can also set the child's password.
 */
@Table('user_guardian')
@Check({ name: 'user_guardian_check', expression: '"childId" <> "guardianId"' })
export class UserGuardianTable {
  @ForeignKeyColumn(() => UserTable, { primary: true, onDelete: 'CASCADE', onUpdate: 'CASCADE', index: false })
  childId!: string;

  @ForeignKeyColumn(() => UserTable, { primary: true, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  guardianId!: string;

  @CreateDateColumn()
  createdAt!: Generated<Timestamp>;
}

/**
 * Kept out of the shared `DB` interface, which is at the size TypeScript can still check, and added to a
 * query builder with `db.withTables<UserGuardianTables>()` where it is used.
 */
export type UserGuardianTables = { user_guardian: UserGuardianTable };
