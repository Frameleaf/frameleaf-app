import { Injectable } from '@nestjs/common';
import { type Insertable, type Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { AssetOcrResponseDto } from 'src/dtos/ocr.dto.js';
import { deferJobAdoption } from 'src/queue/context.js';
import { publicationDatabase } from 'src/queue/transaction.js';
import { DB } from 'src/schema/index.js';
import { AssetOcrTable } from 'src/schema/tables/asset-ocr.table.js';
import { tokenizeForSearch } from 'src/utils/database.js';

@Injectable()
export class OcrRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {
    this.db = publicationDatabase(this.db);
  }

  private async runOrDeferAdoption(apply: (db: Kysely<DB>) => Promise<void>): Promise<void> {
    if (!deferJobAdoption(apply)) {
      await apply(this.db);
    }
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getById(id: string) {
    return this.db.selectFrom('asset_ocr').selectAll('asset_ocr').where('asset_ocr.id', '=', id).executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getByAssetId(id: string, options?: { isVisible?: boolean }) {
    const visibilityFilter = options === undefined ? true : options.isVisible;

    return this.db
      .selectFrom('asset_ocr')
      .selectAll('asset_ocr')
      .where('asset_ocr.assetId', '=', id)
      .$if(visibilityFilter !== undefined, (qb) => qb.where('asset_ocr.isVisible', '=', visibilityFilter!))
      .execute();
  }

  deleteAll() {
    return this.db.transaction().execute(async (tx: Kysely<DB>) => {
      await sql`truncate ${sql.table('asset_ocr')}`.execute(tx);
      await sql`truncate ${sql.table('ocr_search')}`.execute(tx);
    });
  }

  @GenerateSql({
    params: [
      DummyValue.UUID,
      [
        {
          assetId: DummyValue.UUID,
          x1: DummyValue.NUMBER,
          y1: DummyValue.NUMBER,
          x2: DummyValue.NUMBER,
          y2: DummyValue.NUMBER,
          x3: DummyValue.NUMBER,
          y3: DummyValue.NUMBER,
          x4: DummyValue.NUMBER,
          y4: DummyValue.NUMBER,
          text: DummyValue.STRING,
          boxScore: DummyValue.NUMBER,
          textScore: DummyValue.NUMBER,
        },
      ],
      DummyValue.STRING,
    ],
  })
  async upsert(assetId: string, ocrDataList: Insertable<AssetOcrTable>[], searchText: string) {
    await this.runOrDeferAdoption(async (db) => {
      const baseCte = db.with('deleted_ocr', (cte) => cte.deleteFrom('asset_ocr').where('assetId', '=', assetId));

      if (ocrDataList.length > 0) {
        await baseCte
          .with('inserted_ocr', (cte) => cte.insertInto('asset_ocr').values(ocrDataList))
          .with('inserted_search', (cte) =>
            cte
              .insertInto('ocr_search')
              .values({ assetId, text: searchText })
              .onConflict((oc) => oc.column('assetId').doUpdateSet((eb) => ({ text: eb.ref('excluded.text') }))),
          )
          .selectNoFrom(sql`1`.as('dummy'))
          .execute();
        return;
      }

      await baseCte
        .with('deleted_search', (cte) => cte.deleteFrom('ocr_search').where('assetId', '=', assetId))
        .selectNoFrom(sql`1`.as('dummy'))
        .execute();
    });
  }

  /** Returns the owner's document text decisions for an asset in chronological order. */
  @GenerateSql({ params: [DummyValue.UUID] })
  getDocumentEdits(assetId: string) {
    return this.db
      .selectFrom('asset_document_edit')
      .selectAll()
      .where('assetId', '=', assetId)
      .orderBy('createdAt', 'asc')
      .execute();
  }

  /** Updates the searchable text stored for a print-back asset, participating in deferred job adoption. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.STRING] })
  async setPrintBackSearchText(backAssetId: string, searchText: string): Promise<void> {
    await this.runOrDeferAdoption(async (db) => {
      await db.updateTable('asset_print_back').set({ searchText }).where('backAssetId', '=', backAssetId).execute();
    });
  }

  @GenerateSql({ params: [DummyValue.UUID, [], []] })
  async updateOcrVisibilities(
    assetId: string,
    visible: AssetOcrResponseDto[],
    hidden: AssetOcrResponseDto[],
  ): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      if (visible.length > 0) {
        await tx
          .updateTable('asset_ocr')
          .set({ isVisible: true })
          .where(
            'asset_ocr.id',
            'in',
            visible.map((row) => row.id),
          )
          .execute();
      }

      if (hidden.length > 0) {
        await tx
          .updateTable('asset_ocr')
          .set({ isVisible: false })
          .where(
            'asset_ocr.id',
            'in',
            hidden.map((row) => row.id),
          )
          .execute();
      }

      // Rebuild searchable text from all currently visible OCR entries using the same tokenizer as `upsert`.
      const visibleLines = await tx
        .selectFrom('asset_ocr')
        .select('asset_ocr.text')
        .where('asset_ocr.assetId', '=', assetId)
        .where('asset_ocr.isVisible', '=', true)
        .execute();
      const rebuiltSearchText = visibleLines.flatMap((entry) => tokenizeForSearch(entry.text)).join(' ');
      await tx.updateTable('ocr_search').set({ text: rebuiltSearchText }).where('assetId', '=', assetId).execute();
    });
  }
}
