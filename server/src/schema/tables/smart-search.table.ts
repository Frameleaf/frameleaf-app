import * as sql from '@frameleaf/sql-tools';
import * as fn from 'src/schema/functions.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { DesktopClipProducerTable } from 'src/schema/tables/desktop-clip-index.table.js';

const CLIP_HNSW_INDEX: sql.IndexOptions = {
  name: 'clip_index',
  using: 'hnsw',
  expression: 'embedding vector_cosine_ops',
  with: 'ef_construction = 128, m = 16',
  synchronize: false,
};

const PRODUCER_ADMISSION_KEY_INDEX: sql.IndexOptions = {
  name: 'smart_search_producer_admission_key_idx',
  columns: ['producerAdmissionKey'],
};

const PRODUCER_MODEL_KEY_CHECK: sql.CheckOptions = {
  name: 'smart_search_producer_key_check',
  expression: `"producerModelKey" IS NULL OR "producerModelKey" ~ '^clip:[a-f0-9]{64}$'`,
};

const PRODUCER_GUARD_TRIGGER: sql.TriggerFunctionOptions = {
  name: 'smart_search_producer_guard',
  timing: 'before',
  actions: ['insert', 'update'],
  scope: 'row',
  function: fn.desktop_clip_producer_guard,
};

const CHANGE_TRACK_TRIGGER: sql.TriggerFunctionOptions = {
  name: 'smart_search_change_track',
  timing: 'after',
  actions: ['insert', 'update'],
  scope: 'row',
  function: fn.smart_search_change_track,
};

/** Frameleaf 1.4.0 CLIP semantic embedding store and producer provenance guard. */
@sql.Table({ name: 'smart_search' })
@sql.Index(CLIP_HNSW_INDEX)
@sql.Index(PRODUCER_ADMISSION_KEY_INDEX)
@sql.Check(PRODUCER_MODEL_KEY_CHECK)
@sql.TriggerFunction(PRODUCER_GUARD_TRIGGER)
@sql.TriggerFunction(CHANGE_TRACK_TRIGGER)
export class SmartSearchTable {
  @sql.ForeignKeyColumn(() => AssetTable, { primary: true, onDelete: 'CASCADE' })
  assetId!: string;

  @sql.Column({ type: 'vector', length: 768, storage: 'external', synchronize: false })
  embedding!: string;

  /** Canonical CLIP producer digest (`clip:<sha256>`), or null for untagged legacy vectors. */
  @sql.Column({ type: 'character varying', nullable: true })
  producerModelKey!: string | null;

  @sql.ForeignKeyColumn(() => DesktopClipProducerTable, {
    type: 'text',
    default: 'legacy',
    onDelete: 'RESTRICT',
    onUpdate: 'RESTRICT',
    index: false,
  })
  producerAdmissionKey!: sql.Generated<string>;
}
