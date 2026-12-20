import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import * as fn from 'src/schema/functions.js';
import { AssetFaceTable } from 'src/schema/tables/asset-face.table.js';
import { PersonGroupTable } from 'src/schema/tables/person-group.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';

const NAME_TRIGRAM_INDEX: sql.IndexOptions = {
  name: 'idx_person_name_trigram',
  using: 'gin',
  expression: 'f_unaccent("name") gin_trgm_ops',
};

const DELETE_AUDIT_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  scope: 'statement',
  function: fn.person_delete_audit,
  referencingOldTableAs: 'old',
  when: 'pg_trigger_depth() <= 1',
};

const BIRTH_DATE_CHECK: sql.CheckOptions = {
  name: 'person_birthDate_chk',
  expression: `"birthDate" <= CURRENT_DATE`,
};

/** Ensures each local account links to at most one person per owner (FL-856). */
const LINKED_USER_UNIQUE: sql.UniqueOptions = {
  name: 'person_ownerId_linkedUserId_uq',
  columns: ['ownerId', 'linkedUserId'],
};

/** Frameleaf 1.4.0 per-owner person profile overlay backed by a face `person_group`. */
@sql.Table({ name: 'person' })
@sql.Index(NAME_TRIGRAM_INDEX)
@schema.UpdatedAtTrigger('person_updatedAt')
@sql.AfterDeleteTrigger(DELETE_AUDIT_TRIGGER)
@sql.Check(BIRTH_DATE_CHECK)
@schema.TimelineChangeTrigger('person_timeline_change')
@sql.Unique(LINKED_USER_UNIQUE)
export class PersonTable {
  /** Leading key of composite primary key (`ownerId`, `personGroupId`); separate FK index suppressed. */
  @sql.ForeignKeyColumn(() => UserTable, {
    primary: true,
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
    index: false,
  })
  ownerId!: string;

  @sql.ForeignKeyColumn(() => PersonGroupTable, {
    primary: true,
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
  })
  personGroupId!: string;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'character varying', default: '' })
  name!: sql.Generated<string>;

  @sql.Column({ type: 'character varying', default: '' })
  thumbnailPath!: sql.Generated<string>;

  @sql.Column({ type: 'boolean', default: false })
  isHidden!: sql.Generated<boolean>;

  @sql.Column({ type: 'date', nullable: true })
  birthDate!: sql.Timestamp | null;

  @sql.ForeignKeyColumn(() => AssetFaceTable, { nullable: true, onDelete: 'SET NULL' })
  faceAssetId!: string | null;

  /** Prevents automated face selection from overwriting an owner-chosen cover face (FL-1383). */
  @sql.Column({ type: 'boolean', default: false })
  isFeaturedFaceManual!: sql.Generated<boolean>;

  @sql.Column({ type: 'boolean', default: false })
  isFavorite!: sql.Generated<boolean>;

  @sql.Column({ type: 'character varying', nullable: true })
  color!: string | null;

  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;

  /** Optional link from this person record to an account on the same server (FL-856). */
  @sql.ForeignKeyColumn(() => UserTable, { nullable: true, onDelete: 'SET NULL', onUpdate: 'CASCADE' })
  linkedUserId!: string | null;
}
