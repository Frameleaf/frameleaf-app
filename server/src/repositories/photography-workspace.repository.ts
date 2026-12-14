import { ForbiddenException, Injectable } from '@nestjs/common';
import { type Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { PhotographyBrand, StoredShoot } from 'src/dtos/photography-workspace.dto.js';
import type { UserMetadata } from 'src/types.js';
import { defaults } from 'src/dtos/config.dto.js';
import { AlbumUserRole, UserMetadataKey } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { isNotLocked } from 'src/utils/locked.js';

@Injectable()
export class PhotographyWorkspaceRepository {
  constructor(
    @InjectKysely()
    private db: Kysely<DB>,
  ) {}
  get(userId: string) {
    return this.db
      .selectFrom('user_metadata')
      .select(['value', 'updateId'])
      .where('userId', '=', userId)
      .where('key', '=', UserMetadataKey.PhotographyWorkspace)
      .executeTakeFirst() as Promise<
      | {
          value: {
            shoots: StoredShoot[];
            brand?: PhotographyBrand;
          };
          updateId: string;
        }
      | undefined
    >;
  }
  async save(userId: string, shoots: StoredShoot[], expectedRevision: string | null, validateAlbumIds: string[]) {
    return this.db.transaction().execute(async (tx) => {
      // Hold current ownership and deletion state until the reference write commits.
      if (validateAlbumIds.length > 0) {
        const albums = await tx
          .selectFrom('album')
          .innerJoin('album_user', 'album.id', 'album_user.albumId')
          .select('album.id')
          .where('album.id', 'in', validateAlbumIds)
          .where('album.deletedAt', 'is', null)
          .where('album_user.userId', '=', userId)
          .where('album_user.role', '=', AlbumUserRole.Owner)
          .forShare()
          .execute();
        if (albums.length !== validateAlbumIds.length) {
          throw new ForbiddenException('Source album is unavailable');
        }
      }
      if (expectedRevision !== null) {
        return tx
          .updateTable('user_metadata')
          .set({
            value: sql<
              UserMetadata[UserMetadataKey.PhotographyWorkspace]
            >`value || ${JSON.stringify({ shoots })}::text::jsonb`,
          })
          .where('userId', '=', userId)
          .where('key', '=', UserMetadataKey.PhotographyWorkspace)
          .where('updateId', '=', expectedRevision)
          .returning('updateId')
          .executeTakeFirst();
      }
      return tx
        .insertInto('user_metadata')
        .values({ userId, key: UserMetadataKey.PhotographyWorkspace, value: { shoots } })
        .onConflict((oc) => oc.columns(['userId', 'key']).doNothing())
        .returning('updateId')
        .executeTakeFirst();
    });
  }
  async saveBrand(userId: string, brand: PhotographyBrand, expectedRevision: string | null) {
    return this.db.transaction().execute(async (tx) => {
      if (expectedRevision !== null) {
        return tx
          .updateTable('user_metadata')
          .set({
            value: sql<
              UserMetadata[UserMetadataKey.PhotographyWorkspace]
            >`value || ${JSON.stringify({ brand })}::text::jsonb`,
          })
          .where('userId', '=', userId)
          .where('key', '=', UserMetadataKey.PhotographyWorkspace)
          .where('updateId', '=', expectedRevision)
          .returning('updateId')
          .executeTakeFirst();
      }
      return tx
        .insertInto('user_metadata')
        .values({ userId, key: UserMetadataKey.PhotographyWorkspace, value: { shoots: [], brand } })
        .onConflict((oc) => oc.columns(['userId', 'key']).doNothing())
        .returning('updateId')
        .executeTakeFirst();
    });
  }
  /**
   * FL-2116: how far each shoot's client gallery has got. `published`: the gallery is online. `delivered`: the
   * client has downloaded every photograph of every order that still stands, and no one's selections are newer than
   * their own last order.
   */
  async galleryProgress(ownerId: string) {
    const { rows } = await sql<{ shootId: string; published: boolean; delivered: boolean }>`
      SELECT workflow.id AS "shootId",
        COALESCE(workflow.value->'published', 'null'::jsonb) <> 'null'::jsonb AS published,
        (
          WITH standing AS (
            SELECT entry->>'id' AS id, entry->'captureIds' AS "captureIds"
            FROM jsonb_array_elements(COALESCE(workflow.value->'orders', '[]'::jsonb)) entry
            WHERE entry->>'status' NOT IN ('refunded', 'cancelled')
          )
          SELECT EXISTS (SELECT 1 FROM standing)
            AND NOT EXISTS (
              SELECT standing.id, capture FROM standing, jsonb_array_elements_text(standing."captureIds") capture
              EXCEPT
              SELECT receipt->>'orderId', split_part(receipt->>'reference', ':', 1)
              FROM jsonb_array_elements(COALESCE(workflow.value->'receipts', '[]'::jsonb)) receipt
              WHERE receipt->>'action' = 'delivered'
            )
            AND NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements(COALESCE(workflow.value->'rounds', '[]'::jsonb)) round
              WHERE NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements(COALESCE(workflow.value->'orders', '[]'::jsonb)) answer
                WHERE answer->>'recipientId' = round->>'recipientId'
                  AND (answer->>'createdAt')::timestamptz >= (round->>'createdAt')::timestamptz
              )
            )
        ) AS delivered
      FROM public.photography_workflow workflow
      WHERE workflow."ownerId" = ${ownerId}::uuid
    `.execute(this.db);
    return new Map(rows.map(({ shootId, published, delivered }) => [shootId, { published, delivered }]));
  }
  /** Shoot covers' thumbhashes: an asset has one once its thumbnail is made. Locked and trashed assets are left out. */
  async coverThumbhashes(assetIds: string[]) {
    if (assetIds.length === 0) {
      return new Map<string, Buffer>();
    }
    const rows = await this.db
      .selectFrom('asset')
      .select(['id', 'thumbhash'])
      .where('id', 'in', assetIds)
      .where('deletedAt', 'is', null)
      .where(isNotLocked('asset'))
      .where('thumbhash', 'is not', null)
      .execute();
    return new Map(rows.map(({ id, thumbhash }) => [id, thumbhash!]));
  }
  async currentRevisions(userId: string, assetIds: string[]) {
    if (assetIds.length === 0) {
      return new Map<string, string>();
    }
    const { rows } = await sql<{
      assetId: string;
      id: string;
    }>`
      SELECT "assetId", id FROM public.asset_develop_revision
      WHERE "ownerId" = ${userId}::uuid AND "assetId" = ANY(${assetIds}::uuid[]) AND "isCurrent"
    `.execute(this.db);
    return new Map(rows.map(({ assetId, id }) => [assetId, id]));
  }

  /**
   * FL-863: each photo's faces for culling: how many, how many have closed or soft eyes by the admin's
   * thresholds (`machineLearning.eyeScores`), and how many aren't scored yet. Photos with no face are left out.
   * ponytail: the thresholds are read from the stored settings with the built-in defaults, so a config file's
   * values don't apply here; read them through the config service if that's ever needed.
   */
  async eyeSummaries(assetIds: string[]) {
    type Box = { x: number; y: number; width: number; height: number };
    type Face = { closed: boolean; soft: boolean; checked: boolean; box?: Box };
    type Summary = {
      faceCount: number;
      closedCount: number;
      softCount: number;
      unscoredCount: number;
      quality: number | null;
      faces: Face[];
    };
    if (assetIds.length === 0) {
      return new Map<string, Summary>();
    }
    const { closedBelow, softBelow } = defaults.machineLearning.eyeScores;
    const { rows } = await sql<Summary & { assetId: string }>`
      WITH limits AS (
        SELECT coalesce((value->'machineLearning'->'eyeScores'->>'closedBelow')::real, ${closedBelow}) AS closed,
          coalesce((value->'machineLearning'->'eyeScores'->>'softBelow')::real, ${softBelow}) AS soft
        FROM (SELECT (SELECT value FROM public.system_metadata WHERE key = 'system-config') AS value) config
      ), faces AS (
        SELECT face."assetId", face."boundingBoxX1", face."eyeScoreVersion" IS NOT NULL AS checked,
          coalesce(face."eyesOpen" < limits.closed, false) AS closed,
          coalesce(face."eyeSharpness" < limits.soft, false) AS soft,
          0.6 * face."eyesOpen" + 0.4 * face."eyeSharpness" AS quality,
          -- FL-1637: where the face is, as fractions of the image, for the eye check's face boxes; the
          -- detector can report a box past the image edge, so both edges are clipped before the size
          CASE WHEN face."imageWidth" > 0 AND face."imageHeight" > 0 THEN jsonb_build_object(
            'x', edge.x1, 'y', edge.y1, 'width', greatest(edge.x2 - edge.x1, 0), 'height', greatest(edge.y2 - edge.y1, 0)
          ) END AS box
        FROM public.asset_face face CROSS JOIN limits
        CROSS JOIN LATERAL (
          SELECT least(greatest(face."boundingBoxX1"::float8 / nullif(face."imageWidth", 0), 0), 1) AS x1,
            least(greatest(face."boundingBoxY1"::float8 / nullif(face."imageHeight", 0), 0), 1) AS y1,
            least(greatest(face."boundingBoxX2"::float8 / nullif(face."imageWidth", 0), 0), 1) AS x2,
            least(greatest(face."boundingBoxY2"::float8 / nullif(face."imageHeight", 0), 0), 1) AS y2
        ) edge
        WHERE face."assetId" = ANY(${assetIds}::uuid[]) AND face."deletedAt" IS NULL AND face."isVisible"
      )
      SELECT "assetId", count(*)::int AS "faceCount",
        count(*) FILTER (WHERE closed)::int AS "closedCount",
        count(*) FILTER (WHERE soft)::int AS "softCount",
        count(*) FILTER (WHERE NOT checked)::int AS "unscoredCount",
        min(quality)::float8 AS quality,
        jsonb_agg(jsonb_strip_nulls(jsonb_build_object('closed', closed, 'soft', soft, 'checked', checked, 'box', box))
          ORDER BY "boundingBoxX1") AS faces
      FROM faces
      GROUP BY "assetId"
    `.execute(this.db);
    return new Map(rows.map(({ assetId, ...summary }) => [assetId, summary]));
  }
}
