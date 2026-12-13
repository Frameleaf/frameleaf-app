import { CreateDateColumn, ForeignKeyColumn, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { AlbumTable } from 'src/schema/tables/album.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';

/** FL-2068: this member's share of the album also covers its sub-albums, including ones added later. */
@Table({ name: 'album_user_subtree' })
export class AlbumUserSubtreeTable {
  @ForeignKeyColumn(() => AlbumTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false, primary: true })
  albumId!: string;

  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false, primary: true })
  userId!: string;

  @CreateDateColumn()
  createdAt!: Generated<Timestamp>;
}

/**
 * FL-2068: this person's membership of the album came from a share of an album above it (`album_user_subtree`), not a
 * direct one. Kept when they leave or are taken out by hand, so they are not put back (as `album_user_source` does).
 */
@Table({ name: 'album_user_inherited' })
export class AlbumUserInheritedTable {
  @ForeignKeyColumn(() => AlbumTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false, primary: true })
  albumId!: string;

  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false, primary: true })
  userId!: string;

  @CreateDateColumn()
  createdAt!: Generated<Timestamp>;
}
