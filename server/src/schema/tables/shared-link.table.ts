import * as sql from '@frameleaf/sql-tools';
import { SharedLinkType } from 'src/enum.js';
import { AlbumTable } from 'src/schema/tables/album.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';

/** Frameleaf 1.4.0 schema definition for public album, individual asset, and drop-box share links. */
@sql.Table({ name: 'shared_link' })
export class SharedLinkTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  @sql.Column({ type: 'character varying', nullable: true })
  description!: string | null;

  @sql.ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  userId!: string;

  /** Opaque access key bytes identifying the shared link. */
  @sql.Column({ type: 'bytea', index: true, unique: true })
  key!: Buffer;

  @sql.Column({ type: 'character varying' })
  type!: SharedLinkType;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  expiresAt!: sql.Timestamp | null;

  @sql.Column({ type: 'boolean', default: false })
  allowUpload!: boolean;

  @sql.ForeignKeyColumn(() => AlbumTable, { nullable: true, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  albumId!: string | null;

  @sql.Column({ type: 'boolean', default: true })
  allowDownload!: sql.Generated<boolean>;

  @sql.Column({ type: 'boolean', default: true })
  showExif!: sql.Generated<boolean>;

  @sql.Column({ type: 'character varying', nullable: true })
  password!: string | null;

  @sql.Column({ type: 'character varying', nullable: true, unique: true })
  slug!: string | null;

  /** Restricts link visitors to blind uploads without reading existing album contents (FL-887). */
  @sql.Column({ type: 'boolean', default: false })
  uploadOnly!: sql.Generated<boolean>;

  /** Prompts visitors to enter a display name recorded alongside their uploads (FL-887). */
  @sql.Column({ type: 'boolean', default: false })
  askUploaderName!: sql.Generated<boolean>;

  /** Total upload quota across all visitors on this link; null permits unlimited uploads (FL-887). */
  @sql.Column({ type: 'integer', nullable: true })
  uploadLimit!: number | null;
}
