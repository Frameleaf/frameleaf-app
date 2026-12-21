import * as sql from '@frameleaf/sql-tools';
import { AssetTable } from 'src/schema/tables/asset.table.js';

const OCR_TEXT_TRIGRAM_INDEX: sql.IndexOptions = {
  name: 'idx_ocr_search_text',
  using: 'gin',
  expression: 'f_unaccent("text") gin_trgm_ops',
};

/** Frameleaf 1.4.0 aggregated OCR text corpus indexed for accent-insensitive trigram search. */
@sql.Table({ name: 'ocr_search' })
@sql.Index(OCR_TEXT_TRIGRAM_INDEX)
export class OcrSearchTable {
  @sql.ForeignKeyColumn(() => AssetTable, { primary: true, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  assetId!: string;

  @sql.Column({ type: 'text' })
  text!: string;
}
