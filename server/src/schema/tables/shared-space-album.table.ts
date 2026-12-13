import { Column, CreateDateColumn, ForeignKeyColumn, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { AlbumTable } from 'src/schema/tables/album.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';

/**
 * An album a member has linked into a shared space (FL-55).
 *
 * **Membership by reference, not by move.** FL-52 nests an album by moving it:
 * `parentId` plus the closure table, one level, inside a collection. A shared
 * space deliberately does not use that. Moving an album under a space would
 * take somebody else's album out of their own library structure, and FL-55's
 * own acceptance says revocation "does not delete originals or move personal
 * album placement". The design invariant says the same thing from the other
 * side: shared spaces stay top level and albums nest only inside collections.
 *
 * So the link is a reference and nothing else. The album keeps its owner, its
 * place in its owner's tree, its own members and its own access rules. This row
 * records that a member pointed at it from the space, who did so and when.
 *
 * Since FL-2070 only the album's owner adds it, and adding it shares it: the
 * people in the space get view access to the album, kept in step by
 * `reconcileSubAlbumAccess`. Removing it takes that access away again and
 * deletes nothing else.
 *
 * A link from before FL-2070 (`includeSubAlbums` null) was made on the promise
 * that it grants nothing, and still grants nothing: the space shows only how
 * much of that album is already in the space.
 */
@Table({ name: 'shared_space_album' })
export class SharedSpaceAlbumTable {
  /** The shared space. Always an album row with `kind = 'space'`. */
  @ForeignKeyColumn(() => AlbumTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false, primary: true })
  albumId!: string;

  /** The album or collection in the space. Never another space. */
  @ForeignKeyColumn(() => AlbumTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false, primary: true })
  linkedAlbumId!: string;

  /** The member who made the link. They, and the space owner, may undo it. */
  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: true })
  linkedById!: string | null;

  /** Whether the sub-albums come along, now and later. Null: a link from before FL-2070, which shares nothing. */
  @Column({ type: 'boolean', nullable: true })
  includeSubAlbums!: boolean | null;

  @CreateDateColumn()
  createdAt!: Generated<Timestamp>;
}
