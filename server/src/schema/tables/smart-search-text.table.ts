import { Column, ForeignKeyColumn, Index, Table } from '@frameleaf/sql-tools';
import { AssetTable } from 'src/schema/tables/asset.table.js';

/**
 * FL-1052: optional multilingual text-embedding channel (EmbeddingGemma, 768-d) over an asset's
 * AI description, OCR text, and video transcript summary. Complements the visual CLIP index so
 * searches in any language match text channels with the same capped boost as descriptions (FL-656).
 */
@Table({ name: 'smart_search_text', primaryConstraintName: 'smart_search_text_pkey' })
@Index({
  name: 'smart_search_text_embedding_idx',
  using: 'hnsw',
  expression: `embedding vector_cosine_ops`,
  with: `ef_construction = 128, m = 16`,
  synchronize: false,
})
export class SmartSearchTextTable {
  @ForeignKeyColumn(() => AssetTable, { onDelete: 'CASCADE', primary: true })
  assetId!: string;

  @Column({ type: 'vector', length: 768, storage: 'external', synchronize: false })
  embedding!: string;

  @Column({ type: 'text' })
  modelKey!: string;
}

/** Typed outside `DB` (TS2590). */
export type SmartSearchTextTables = { smart_search_text: SmartSearchTextTable };
