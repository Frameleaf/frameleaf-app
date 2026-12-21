import * as sql from '@frameleaf/sql-tools';
import type { PathType } from 'src/enum.js';

/** Per-entity path move lock. */
const ENTITY_PATH_TYPE_UNIQUE: sql.UniqueOptions = {
  name: 'UQ_entityId_pathType',
  columns: ['entityId', 'pathType'],
};

/** Global destination path uniqueness lock. */
const DESTINATION_PATH_UNIQUE: sql.UniqueOptions = {
  name: 'UQ_newPath',
  columns: ['newPath'],
};

/** Frameleaf 1.4.0 transactional journal for in-flight storage path migrations. */
@sql.Table({ name: 'move_history' })
@sql.Unique(ENTITY_PATH_TYPE_UNIQUE)
@sql.Unique(DESTINATION_PATH_UNIQUE)
export class MoveTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  @sql.Column({ type: 'uuid' })
  entityId!: string;

  @sql.Column({ type: 'character varying' })
  pathType!: PathType;

  @sql.Column({ type: 'character varying' })
  oldPath!: string;

  @sql.Column({ type: 'character varying' })
  newPath!: string;
}
