import { Column, CreateDateColumn, ForeignKeyColumn, PrimaryGeneratedColumn, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { SharedLinkType } from 'src/enum.js';
import { AlbumTable } from 'src/schema/tables/album.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';

@Table('shared_link')
export class SharedLinkTable {
  @PrimaryGeneratedColumn()
  id!: Generated<string>;

  @Column({ type: 'character varying', nullable: true })
  description!: string | null;

  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  userId!: string;

  @Column({ type: 'bytea', index: true, unique: true })
  key!: Buffer; // use to access the individual asset

  @Column()
  type!: SharedLinkType;

  @CreateDateColumn()
  createdAt!: Generated<Timestamp>;

  @Column({ type: 'timestamp with time zone', nullable: true })
  expiresAt!: Timestamp | null;

  @Column({ type: 'boolean', default: false })
  allowUpload!: boolean;

  @ForeignKeyColumn(() => AlbumTable, { nullable: true, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  albumId!: string | null;

  @Column({ type: 'boolean', default: true })
  allowDownload!: Generated<boolean>;

  @Column({ type: 'boolean', default: true })
  showExif!: Generated<boolean>;

  @Column({ type: 'character varying', nullable: true })
  password!: string | null;

  @Column({ type: 'character varying', nullable: true, unique: true })
  slug!: string | null;

  /** FL-887: visitors may only add items; every read through the link returns nothing of the album. */
  @Column({ type: 'boolean', default: false })
  uploadOnly!: Generated<boolean>;

  /** FL-887: the upload page asks visitors for their name, shown beside what they add. */
  @Column({ type: 'boolean', default: false })
  askUploaderName!: Generated<boolean>;

  /** FL-887: how many items the link takes, across every visitor; null for no limit. */
  @Column({ type: 'integer', nullable: true })
  uploadLimit!: number | null;
}
