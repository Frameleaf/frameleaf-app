import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { jsonArrayFrom } from 'kysely/helpers/postgres';
import { InjectKysely } from 'nestjs-kysely';
import { AssetPaletteDto } from 'src/dtos/asset-palette.dto.js';
import { AssetType, AssetVisibility } from 'src/enum.js';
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
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('asset_palette')
              .select('asset_palette.assetId')
              .whereRef('asset_palette.assetId', '=', 'asset.id')
              .where('asset_palette.version', '=', 1)
              .where('asset_palette.sourceRevision', '=', revision)
              .where(
                'asset_palette.status',
                'in',
                options.skipTerminal ? ['ready', 'unavailable', 'failed'] : ['ready'],
              ),
          ),
        ),
      )
      .execute();
  }

  async publishPendingBatch(
    items: Array<{ id: string; sourceRevision: string; state: AssetPaletteDto; ownerOnly: boolean }>,
  ): Promise<Array<{ id: string; sourceRevision: string }>> {
    if (items.length === 0) return [];
    const byId = new Map(items.map((item) => [item.id, item]));
    const sortedIds = byId.keys().toArray().toSorted();
    return this.db.transaction().execute(async (tx) => {
      // Lock the candidate assets first, then read source revisions in a fresh READ COMMITTED snapshot
      // matching publish() so concurrent edits cannot be overwritten with pending state.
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
      // Images whose colors are known, or whose current revision already settled as failed/unavailable,
      // are skipped by the restart and nightly pass so they do not re-queue forever. Any file/preview/develop
      // change advances `sourceRevision` and picks them up again automatically (and manual retry still runs).
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('asset_palette')
              .select('asset_palette.assetId')
              .whereRef('asset_palette.assetId', '=', 'asset.id')
              .where('asset_palette.version', '=', 1)
              .where((eb) =>
                eb.or([
                  eb('asset_palette.status', '=', 'ready'),
                  eb.and([
                    eb('asset_palette.status', 'in', ['unavailable', 'failed']),
                    eb('asset_palette.sourceRevision', '=', revision),
                  ]),
                ]),
              ),
          ),
        ),
      );
    if (afterId) query = query.where('id', '>', afterId);
    return query.orderBy('id').limit(100).execute();
  }
}
