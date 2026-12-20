import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { jsonArrayFrom } from 'kysely/helpers/postgres';
import { InjectKysely } from 'nestjs-kysely';
import { AssetPaletteDto } from 'src/dtos/asset-palette.dto.js';
import { AssetFileType, AssetStatus, AssetType, AssetVisibility } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { assetPaletteRevision } from 'src/utils/asset-palette-query.js';

@Injectable()
export class AssetPaletteRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  async currentDevelopAssetId(revisionId: string): Promise<string | undefined> {
    const { rows } = await sql<{ assetId: string }>`
      SELECT "assetId" FROM asset_develop_revision WHERE id = ${revisionId}::uuid AND "isCurrent"
    `.execute(this.db);
    return rows[0]?.assetId;
  }

  source(id: string, db = this.db) {
    return db
      .selectFrom('asset')
      .select([
        'asset.id',
        'asset.ownerId',
        'asset.originalPath',
        'asset.originalFileName',
        'asset.type',
        'asset.isEdited',
        assetPaletteRevision().as('sourceRevision'),
        sql<{ orientation: string | null; imageEncoding: { dynamicRange?: string } | null } | null>`
        (select jsonb_build_object('orientation', x.orientation, 'imageEncoding', x."imageEncoding") from asset_exif x where x."assetId" = asset.id)
      `.as('exif'),
        sql<{ id: string; status: string; masterPath: string | null; previewPath: string | null } | null>`
        (select jsonb_build_object('id', d.id, 'status', d.status, 'masterPath', d."masterPath", 'previewPath', d."previewPath")
         from asset_develop_revision d where d."assetId" = asset.id and d."ownerId" = asset."ownerId" and d."isCurrent" limit 1)
      `.as('develop'),
      ])
      .select((eb) => [
        jsonArrayFrom(
          eb
            .selectFrom('asset_file')
            .select(['path', 'type', 'isEdited', 'isTransparent'])
            .whereRef('asset_file.assetId', '=', 'asset.id')
            .orderBy('id'),
        ).as('files'),
        jsonArrayFrom(
          eb
            .selectFrom('asset_edit')
            .select(['action', 'parameters'])
            .whereRef('asset_edit.assetId', '=', 'asset.id')
            .orderBy('sequence')
            .orderBy('id'),
        ).as('edits'),
      ])
      .where('asset.id', '=', id)
      .where('asset.deletedAt', 'is', null)
      .where('asset.isOffline', '=', false)
      .where('asset.visibility', '!=', AssetVisibility.Hidden)
      .where('asset.type', 'in', [AssetType.Image, AssetType.Video])
      .executeTakeFirst();
  }

  async get(
    id: string,
    viewerId?: string | null,
    preloadedSource?: Awaited<ReturnType<AssetPaletteRepository['source']>>,
  ): Promise<AssetPaletteDto | undefined> {
    const source = preloadedSource ?? (await this.source(id));
    if (!source) return;
    if (source.develop && viewerId !== undefined && viewerId !== source.ownerId) {
      return {
        version: 1,
        sourceRevision: '',
        status: 'unavailable',
        swatches: [],
        hasTransparency: false,
        representative: 'image',
      };
    }
    const state = await this.db.selectFrom('asset_palette').selectAll().where('assetId', '=', id).executeTakeFirst();
    return state?.version === 1 && state.sourceRevision === source.sourceRevision
      ? AssetPaletteDto.schema.parse(state)
      : {
          version: 1,
          sourceRevision: source.sourceRevision,
          status: 'pending',
          swatches: [],
          hasTransparency: false,
          representative:
            source.type === AssetType.Video || source.originalFileName.toLowerCase().endsWith('.gif')
              ? 'frame'
              : 'image',
        };
  }

  async publish(id: string, revision: string, input: AssetPaletteDto, db = this.db): Promise<boolean> {
    const result = AssetPaletteDto.schema.parse(input);
    if (result.sourceRevision !== revision) throw new Error('Palette source revision mismatch');
    const write = async (tx: Kysely<DB>) => {
      const asset = await tx.selectFrom('asset').select('id').where('id', '=', id).forUpdate().executeTakeFirst();
      const source = asset ? await this.source(id, tx) : undefined;
      if (!source || source.sourceRevision !== revision) return false;
      const ownerOnly = !!source.develop;
      await tx
        .insertInto('asset_palette')
        .values({ assetId: id, ...result, ownerOnly })
        .onConflict((oc) => oc.column('assetId').doUpdateSet({ ...result, ownerOnly, updatedAt: new Date() }))
        .execute();
      await tx.deleteFrom('asset_palette_swatch').where('assetId', '=', id).execute();
      if (result.status === 'ready' && result.swatches.length > 0)
        await tx
          .insertInto('asset_palette_swatch')
          .values(
            result.swatches.map(({ oklab: [l, a, b], weight }, position) => ({
              assetId: id,
              position,
              l,
              a,
              b,
              weight,
            })),
          )
          .execute();
      return true;
    };
    return db.isTransaction ? write(db) : db.transaction().execute(write);
  }

  /**
   * Active partner copies descending from `sourceAssetId` that now have an unedited preview file
   * and do not yet have a `ready` palette at their current revision.
   */
  async partnerCopyIdsNeedingPalette(sourceAssetId: string): Promise<string[]> {
    const revision = assetPaletteRevision();
    const { rows } = await sql<{ id: string }>`
      WITH RECURSIVE tree AS (
        SELECT origin."assetId" AS id, 1 AS depth
        FROM public.asset_origin origin
        JOIN asset source ON source.id = origin."sourceAssetId"
        JOIN asset recipient ON recipient.id = origin."assetId"
        WHERE origin."sourceAssetId" = ${sourceAssetId}::uuid
          AND source."deletedAt" IS NULL AND source.status = ${AssetStatus.Active}
        UNION ALL
        SELECT origin."assetId", tree.depth + 1
        FROM tree
        JOIN asset parent ON parent.id = tree.id
        JOIN public.asset_origin origin ON origin."sourceAssetId" = parent.id
        JOIN asset recipient ON recipient.id = origin."assetId"
        WHERE parent."deletedAt" IS NULL AND parent.status = ${AssetStatus.Active} AND tree.depth < 10
      )
      SELECT asset.id
      FROM asset
      WHERE asset.id IN (SELECT id FROM tree)
        AND asset."deletedAt" IS NULL
        AND asset."isOffline" = false
        AND asset.visibility != ${AssetVisibility.Hidden}
        AND asset.type IN (${AssetType.Image}, ${AssetType.Video})
        AND EXISTS (
          SELECT 1 FROM asset_file f
          WHERE f."assetId" = asset.id AND f.type = ${AssetFileType.Preview} AND f."isEdited" = asset."isEdited"
        )
        AND NOT EXISTS (
          SELECT 1 FROM asset_palette p
          WHERE p."assetId" = asset.id AND p.version = 1 AND p.status = 'ready' AND p."sourceRevision" = ${revision}
        )
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }

  private paletteSettledCondition(
    revision: ReturnType<typeof assetPaletteRevision>,
    options: { skipTerminal?: boolean; requireRevisionForReady?: boolean },
  ) {
    const { skipTerminal = false, requireRevisionForReady = true } = options;
    const readyCheck = requireRevisionForReady
      ? sql<boolean>`asset_palette.status = 'ready' and asset_palette."sourceRevision" = ${revision}`
      : sql<boolean>`asset_palette.status = 'ready'`;
    if (!skipTerminal) {
      return sql<boolean>`exists (
        select 1 from asset_palette
        where asset_palette."assetId" = asset.id
          and asset_palette.version = 1
          and (${readyCheck})
      )`;
    }
    // An `unavailable` row means no preview/master existed when extracted. If a matching preview has since
    // been linked in (for example, a partner copy receiving its source's preview) and no current Develop
    // revision supersedes it, the asset is eligible again even though `sourceRevision` does not read asset_file.
    return sql<boolean>`exists (
      select 1 from asset_palette
      where asset_palette."assetId" = asset.id
        and asset_palette.version = 1
        and (
          (${readyCheck})
          or (asset_palette.status = 'failed' and asset_palette."sourceRevision" = ${revision})
          or (
            asset_palette.status = 'unavailable'
            and asset_palette."sourceRevision" = ${revision}
            and not (
              exists (
                select 1 from asset_file f
                where f."assetId" = asset.id
                  and f.type = ${AssetFileType.Preview}
                  and f."isEdited" = asset."isEdited"
              )
              and not exists (
                select 1 from asset_develop_revision d
                where d."assetId" = asset.id and d."ownerId" = asset."ownerId" and d."isCurrent"
              )
            )
          )
        )
    )`;
  }

  async pendingForEnqueue(
    ids: string[],
    options: { skipTerminal?: boolean } = {},
  ): Promise<
    Array<{
      id: string;
      sourceRevision: string;
      type: AssetType;
      originalFileName: string;
      hasDevelop: boolean;
    }>
  > {
    if (ids.length === 0) return [];
    const revision = assetPaletteRevision();
    return this.db
      .selectFrom('asset')
      .select([
        'asset.id',
        'asset.type',
        'asset.originalFileName',
        revision.as('sourceRevision'),
        sql<boolean>`exists (select 1 from asset_develop_revision d where d."assetId" = asset.id and d."ownerId" = asset."ownerId" and d."isCurrent")`.as(
          'hasDevelop',
        ),
      ])
      .where('asset.id', '=', sql<string>`any(${ids}::uuid[])`)
      .where('asset.deletedAt', 'is', null)
      .where('asset.isOffline', '=', false)
      .where('asset.visibility', '!=', AssetVisibility.Hidden)
      .where('asset.type', 'in', [AssetType.Image, AssetType.Video])
      .where(
        sql<boolean>`not ${this.paletteSettledCondition(revision, { skipTerminal: options.skipTerminal, requireRevisionForReady: true })}`,
      )
      .execute();
  }

  async publishPendingBatch(
    items: Array<{ id: string; sourceRevision: string; state: AssetPaletteDto; ownerOnly: boolean }>,
    options: { skipTerminal?: boolean } = {},
  ): Promise<Array<{ id: string; sourceRevision: string }>> {
    if (items.length === 0) return [];
    const byId = new Map(items.map((item) => [item.id, item]));
    const sortedIds = byId.keys().toArray().toSorted();
    return this.db.transaction().execute(async (tx) => {
      // Lock the candidate assets first, then recheck source revisions and settled palette rows in a
      // fresh READ COMMITTED snapshot so concurrent edits or freshly completed ready palettes are preserved.
      const locked = await tx
        .selectFrom('asset')
        .select('asset.id')
        .where('asset.id', '=', sql<string>`any(${sortedIds}::uuid[])`)
        .orderBy('asset.id')
        .forUpdate()
        .execute();
      if (locked.length === 0) return [];
      const lockedIds = locked.map(({ id }) => id);
      const revision = assetPaletteRevision();
      const current = await tx
        .selectFrom('asset')
        .select(['asset.id', revision.as('sourceRevision')])
        .where('asset.id', '=', sql<string>`any(${lockedIds}::uuid[])`)
        .where('asset.deletedAt', 'is', null)
        .where('asset.isOffline', '=', false)
        .where('asset.visibility', '!=', AssetVisibility.Hidden)
        .where('asset.type', 'in', [AssetType.Image, AssetType.Video])
        .where(
          sql<boolean>`not ${this.paletteSettledCondition(revision, { skipTerminal: options.skipTerminal, requireRevisionForReady: true })}`,
        )
        .execute();
      const matched = current.filter(({ id, sourceRevision }) => byId.get(id)?.sourceRevision === sourceRevision);
      if (matched.length === 0) return [];
      const now = new Date();
      const rows = matched.map(({ id }) => {
        const item = byId.get(id)!;
        const result = AssetPaletteDto.schema.parse(item.state);
        return { assetId: id, ...result, ownerOnly: item.ownerOnly, updatedAt: now };
      });
      await tx
        .insertInto('asset_palette')
        .values(rows)
        .onConflict((oc) =>
          oc.column('assetId').doUpdateSet((eb) => ({
            version: eb.ref('excluded.version'),
            sourceRevision: eb.ref('excluded.sourceRevision'),
            status: eb.ref('excluded.status'),
            swatches: eb.ref('excluded.swatches'),
            hasTransparency: eb.ref('excluded.hasTransparency'),
            representative: eb.ref('excluded.representative'),
            ownerOnly: eb.ref('excluded.ownerOnly'),
            updatedAt: eb.ref('excluded.updatedAt'),
          })),
        )
        .execute();
      const matchedIds = matched.map(({ id }) => id);
      await tx
        .deleteFrom('asset_palette_swatch')
        .where('assetId', '=', sql<string>`any(${matchedIds}::uuid[])`)
        .execute();
      return matched;
    });
  }

  page(afterId?: string) {
    const revision = assetPaletteRevision();
    let query = this.db
      .selectFrom('asset')
      .select('id')
      .where('deletedAt', 'is', null)
      .where('isOffline', '=', false)
      .where('visibility', '!=', AssetVisibility.Hidden)
      .where('type', 'in', [AssetType.Image, AssetType.Video])
      // Images whose colors are known, or whose current revision already settled as failed/unavailable
      // without a newly linked preview, are skipped by the restart and nightly pass so they do not re-queue
      // forever. Original/edit/develop changes advance `sourceRevision`, preview link-in re-queues partner
      // copies directly, and manual retry still runs.
      .where(
        sql<boolean>`not ${this.paletteSettledCondition(revision, { skipTerminal: true, requireRevisionForReady: false })}`,
      );
    if (afterId) query = query.where('id', '>', afterId);
    return query.orderBy('id').limit(100).execute();
  }
}
