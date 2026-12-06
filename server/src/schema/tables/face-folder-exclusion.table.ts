import { Check, Column, ForeignKeyColumn, PrimaryGeneratedColumn, Table, Unique } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { UserTable } from 'src/schema/tables/user.table.js';

/**
 * FL-934: a folder whose photos an owner leaves out of face recognition. `pathPrefix` is an absolute
 * folder path ending in `/`, matched against the start of the folder the Folders page shows each of that
 * owner's photos in (`displayPathSql`), so `/photos/scan/` never takes in `/photos/scans/` and a
 * partner's copy follows its own owner.
 */
@Table('face_folder_exclusion')
@Unique({ name: 'face_folder_exclusion_ownerId_pathPrefix_key', columns: ['ownerId', 'pathPrefix'] })
@Check({ name: 'face_folder_exclusion_pathPrefix_check', expression: `"pathPrefix" LIKE '/_%/'` })
export class FaceFolderExclusionTable {
  @PrimaryGeneratedColumn() id!: Generated<string>;
  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', index: false }) ownerId!: string;
  @Column({ type: 'text' }) pathPrefix!: string;
  @Column({ type: 'timestamp with time zone', default: () => 'now()' }) createdAt!: Generated<Timestamp>;
}

/**
 * Kept out of the shared `DB` interface, which is at the size TypeScript can still check, and added to a
 * query builder with `db.withTables<FaceFolderExclusionTables>()` where it is used.
 */
export type FaceFolderExclusionTables = { face_folder_exclusion: FaceFolderExclusionTable };
