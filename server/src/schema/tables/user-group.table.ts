import {
  Column,
  CreateDateColumn,
  ForeignKeyColumn,
  PrimaryGeneratedColumn,
  Table,
  UpdateDateColumn,
} from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { AlbumUserRole } from 'src/enum.js';
import { album_user_role_enum } from 'src/schema/enums.js';
import { AlbumTable } from 'src/schema/tables/album.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';

/**
 * FL-777: a household group of accounts ("Family", "Grandparents"), made by an administrator. Albums and spaces
 * shared with a group reach every member, including people added later. Not FL-55 recipient groups (a person's own
 * invite shortcut, grants nothing) and not `cluster_group` (face clustering).
 */
@Table({ name: 'user_group' })
export class UserGroupTable {
  @PrimaryGeneratedColumn()
  id!: Generated<string>;

  @Column({ type: 'character varying' })
  name!: string;

  /** A colour name or hex value for the group's chip; the clients pick from their palette. */
  @Column({ type: 'character varying', nullable: true, default: null })
  color!: Generated<string | null>;

  @CreateDateColumn()
  createdAt!: Generated<Timestamp>;

  @UpdateDateColumn()
  updatedAt!: Generated<Timestamp>;
}

@Table({ name: 'user_group_member' })
export class UserGroupMemberTable {
  @ForeignKeyColumn(() => UserGroupTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false, primary: true })
  groupId!: string;

  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false, primary: true })
  userId!: string;

  @CreateDateColumn()
  addedAt!: Generated<Timestamp>;
}

/** An album or space shared with a group, and the role its members get. `owner` is never granted. */
@Table({ name: 'album_group_grant' })
export class AlbumGroupGrantTable {
  @ForeignKeyColumn(() => AlbumTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false, primary: true })
  albumId!: string;

  @ForeignKeyColumn(() => UserGroupTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false, primary: true })
  groupId!: string;

  @Column({ enum: album_user_role_enum, default: AlbumUserRole.Viewer })
  role!: Generated<AlbumUserRole>;

  @ForeignKeyColumn(() => UserTable, { onDelete: 'SET NULL', onUpdate: 'CASCADE', nullable: true })
  createdById!: string | null;

  @CreateDateColumn()
  createdAt!: Generated<Timestamp>;
}

/**
 * The people a group grant has reached in an album or space: their membership (or, in a space, their invitation)
 * came from a group, not a direct share. A direct share never has a row here, so taking a person out of a group
 * only ever removes access that a group gave, and the role of a direct share is never changed.
 *
 * The row stays when the person declines a space invitation or is removed from the album by hand, so a group does
 * not keep reaching someone who said no; it goes when no group grant covers them any more.
 */
@Table({ name: 'album_user_source' })
export class AlbumUserSourceTable {
  @ForeignKeyColumn(() => AlbumTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false, primary: true })
  albumId!: string;

  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false, primary: true })
  userId!: string;

  @CreateDateColumn()
  createdAt!: Generated<Timestamp>;
}
