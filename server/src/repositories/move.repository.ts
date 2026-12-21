import { Injectable } from '@nestjs/common';
import { type Insertable, type Kysely, type Updateable, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { AssetFileType, AssetPathType, type PathType } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { MoveTable } from 'src/schema/tables/move.table.js';

export type PendingAssetMove = {
  id: string;
  entityId: string;
  pathType: PathType;
  oldPath: string;
  newPath: string;
  assetExists: boolean;
  isExternal: boolean;
  originalPath: string | null;
  currentPath: string | null;
};

const ASSET_PATH_TYPES: readonly string[] = [...Object.values(AssetPathType), ...Object.values(AssetFileType)];

@Injectable()
export class MoveRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  create(entity: Insertable<MoveTable>) {
    return this.db.insertInto('move_history').values(entity).returningAll().executeTakeFirstOrThrow();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.STRING] })
  getByEntity(entityId: string, pathType: PathType) {
    return this.db
      .selectFrom('move_history')
      .selectAll()
      .where('entityId', '=', entityId)
      .where('pathType', '=', pathType)
      .executeTakeFirst();
  }

  update(id: string, entity: Updateable<MoveTable>) {
    return this.db
      .updateTable('move_history')
      .set(entity)
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  delete(id: string) {
    return this.db.deleteFrom('move_history').where('id', '=', id).returningAll().executeTakeFirstOrThrow();
  }

  /**
   * Lists recorded but unfinished asset storage moves alongside each asset's live path
   * (`currentPath`, or null if the asset no longer exists) for scheduled retries.
   */
  async getPendingAssetMoves(): Promise<PendingAssetMove[]> {
    const pathTypes = [...ASSET_PATH_TYPES];
    const { rows } = await sql<PendingAssetMove>`
      SELECT
        m.id,
        m."entityId",
        m."pathType",
        m."oldPath",
        m."newPath",
        a.id IS NOT NULL AS "assetExists",
        coalesce(a."isExternal", false) AS "isExternal",
        a."originalPath",
        CASE
          WHEN m."pathType" = ${AssetPathType.Original} THEN a."originalPath"
          ELSE (
            SELECT af.path
            FROM public.asset_file af
            WHERE af."assetId" = a.id
              AND af.type::text = m."pathType"
              AND af."isEdited" = false
          )
        END AS "currentPath"
      FROM public.move_history m
      LEFT JOIN public.asset a ON a.id = m."entityId"
      WHERE m."pathType" = ANY(${pathTypes}::text[])
    `.execute(this.db);

    return rows;
  }

  /**
   * Removes uncompletable move records only when their recorded source and target paths still match
   * the evaluated snapshot, preserving any move re-targeted concurrently.
   */
  async deleteMoves(moves: Array<{ id: string; oldPath: string; newPath: string }>): Promise<void> {
    for (const entry of moves) {
      await this.db
        .deleteFrom('move_history')
        .where('id', '=', entry.id)
        .where('oldPath', '=', entry.oldPath)
        .where('newPath', '=', entry.newPath)
        .execute();
    }
  }

  async cleanMoveHistory(): Promise<void> {
    await this.db
      .deleteFrom('move_history')
      .where((eb) =>
        eb(
          'move_history.entityId',
          'not in',
          eb.selectFrom('asset').select('id').whereRef('asset.id', '=', 'move_history.entityId'),
        ),
      )
      .where('move_history.pathType', '=', sql.lit(AssetPathType.Original))
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async cleanMoveHistorySingle(assetId: string): Promise<void> {
    await this.db
      .deleteFrom('move_history')
      .where('move_history.pathType', '=', sql.lit(AssetPathType.Original))
      .where('entityId', '=', assetId)
      .execute();
  }
}
