import * as sql from '@frameleaf/sql-tools';
import { AssetFaceTable } from 'src/schema/tables/asset-face.table.js';

const FACE_HNSW_INDEX: sql.IndexOptions = {
  name: 'face_index',
  using: 'hnsw',
  expression: 'embedding vector_cosine_ops',
  with: 'ef_construction = 128, m = 16',
};

/** Frameleaf 1.4.0 pgvector HNSW embedding store for facial recognition search. */
@sql.Table({ name: 'face_search' })
@sql.Index(FACE_HNSW_INDEX)
export class FaceSearchTable {
  @sql.ForeignKeyColumn(() => AssetFaceTable, { primary: true, onDelete: 'CASCADE' })
  faceId!: string;

  @sql.Column({ type: 'vector', length: 512, synchronize: false })
  embedding!: string;
}
