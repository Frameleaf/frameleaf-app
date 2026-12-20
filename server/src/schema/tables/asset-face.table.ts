import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import { SourceType } from 'src/enum.js';
import * as enums from 'src/schema/enums.js';
import * as fn from 'src/schema/functions.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { PersonGroupTable } from 'src/schema/tables/person-group.table.js';

const UPDATED_AT_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  name: 'asset_face_updatedAt',
  scope: 'row',
  function: fn.asset_face_updated_at,
};

/** Scoped in migration to `UPDATE OF "updatedAt"` so explicit touches advance timestamps while eye-score updates stay HOT. */
const UPDATED_AT_TOUCH_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  name: 'asset_face_updatedAt_touch',
  scope: 'row',
  function: fn.updated_at,
};

const DELETE_AUDIT_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  scope: 'statement',
  function: fn.asset_face_audit,
  referencingOldTableAs: 'old',
  when: 'pg_trigger_depth() = 0',
};

const ASSET_PERSON_GROUP_INDEX: sql.IndexOptions = {
  name: 'asset_face_assetId_personGroupId_idx',
  columns: ['assetId', 'personGroupId'],
};

const VISIBLE_PERSON_GROUP_INDEX: sql.IndexOptions = {
  name: 'asset_face_personGroupId_assetId_notDeleted_isVisible_idx',
  columns: ['personGroupId', 'assetId'],
  where: '"deletedAt" IS NULL AND "isVisible" IS TRUE',
};

const PERSON_GROUP_ASSET_INDEX: sql.IndexOptions = {
  columns: ['personGroupId', 'assetId'],
};

const CORRECTED_AT_INDEX: sql.IndexOptions = {
  name: 'asset_face_correctedAt_idx',
  columns: ['correctedAt'],
  where: '"correctedAt" IS NOT NULL',
};

/** Frameleaf 1.4.0 schema definition for face bounding boxes, assignments, and eye quality scores. */
@sql.Table({ name: 'asset_face' })
@sql.BeforeUpdateTrigger(UPDATED_AT_TRIGGER)
@sql.BeforeUpdateTrigger(UPDATED_AT_TOUCH_TRIGGER)
@sql.AfterDeleteTrigger(DELETE_AUDIT_TRIGGER)
@sql.Index(ASSET_PERSON_GROUP_INDEX)
@sql.Index(VISIBLE_PERSON_GROUP_INDEX)
@sql.Index(PERSON_GROUP_ASSET_INDEX)
@sql.Index(CORRECTED_AT_INDEX)
@schema.TimelineChangeTrigger('asset_face_timeline_change')
export class AssetFaceTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  /** Covered by `asset_face_assetId_personGroupId_idx`; separate FK index suppressed. */
  @sql.ForeignKeyColumn(() => AssetTable, {
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
    index: false,
  })
  assetId!: string;

  /** Covered by (`personGroupId`, `assetId`) composite index; separate FK index suppressed. */
  @sql.ForeignKeyColumn(() => PersonGroupTable, {
    nullable: true,
    onDelete: 'SET NULL',
    onUpdate: 'CASCADE',
    index: false,
  })
  personGroupId!: string | null;

  @sql.Column({ type: 'integer', default: 0 })
  imageWidth!: sql.Generated<number>;

  @sql.Column({ type: 'integer', default: 0 })
  imageHeight!: sql.Generated<number>;

  @sql.Column({ type: 'integer', default: 0 })
  boundingBoxX1!: sql.Generated<number>;

  @sql.Column({ type: 'integer', default: 0 })
  boundingBoxY1!: sql.Generated<number>;

  @sql.Column({ type: 'integer', default: 0 })
  boundingBoxX2!: sql.Generated<number>;

  @sql.Column({ type: 'integer', default: 0 })
  boundingBoxY2!: sql.Generated<number>;

  @sql.Column({ enum: enums.asset_face_source_type, default: SourceType.MachineLearning })
  sourceType!: sql.Generated<SourceType>;

  /**
   * Timestamp stamped when a user manually reassigns this face between people (FL-57).
   * Preserved across facial-recognition reprocessing and clustering passes.
   */
  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  correctedAt!: sql.Generated<sql.Timestamp | null>;

  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  deletedAt!: sql.Timestamp | null;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;

  /** Indexed for incremental sync scans of modified face records (FL-1789). */
  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;

  @sql.Column({ type: 'boolean', default: true })
  isVisible!: sql.Generated<boolean>;

  /** Eye-openness confidence in [0, 1], or null when eyes are occluded or unscored (FL-863). */
  @sql.Column({ type: 'real', nullable: true })
  eyesOpen!: sql.Generated<number | null>;

  /** Eye-region sharpness score in [0, 1], or null when eyes are not visible (FL-863). */
  @sql.Column({ type: 'real', nullable: true })
  eyeSharpness!: sql.Generated<number | null>;

  /** Eye-scoring model revision used to compute `eyesOpen` and `eyeSharpness` (FL-863). */
  @sql.Column({ type: 'smallint', nullable: true })
  eyeScoreVersion!: sql.Generated<number | null>;
}
