import { Injectable } from '@nestjs/common';
import { Kysely, SqlBool, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { FrameSources } from 'src/dtos/frame.dto.js';
import type { HiddenContentFilter } from 'src/utils/hidden-content.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { AssetStatus, AssetType, AssetVisibility, LibraryScope } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { anyUuid, asUuid, isScreenshotAsset, withHiddenContentFilter } from 'src/utils/database.js';
import { libraryScopePredicate } from 'src/utils/library-scope.js';
import { isNotLocked } from 'src/utils/locked.js';

export type FrameCandidateOptions = {
  userId: string;
  /** The viewer's Locked rules with sensitive items added: a frame hangs on a wall, so it applies them always. */
  hiddenContent: HiddenContentFilter;
  sources: FrameSources;
  /** Keyset: only photos ranked below this one. */
  after?: { score: number; id: string };
  limit: number;
};

/**
 * FL-815: a photo that reads as a page of text is a document or a receipt, not a picture for a frame.
 * ponytail: text length is the only document signal the library has today (`ocr_search`); swap in a real
 * document classifier when one exists.
 */
const DOCUMENT_TEXT_LENGTH = 200;
const DOCUMENT_FILE_NAME = String.raw`\m(scan|document|receipt|invoice)\M`;

@Injectable()
export class FrameRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  /**
   * FL-815: the next photos a frame may show, best first by Best Photos score. Never a video, a
   * screenshot, a document, an archived or trashed item, a Locked item, an item the viewer's Locked
   * rules hide, a sensitive item, or someone else's item that its owner's Locked rules hide.
   */
  @GenerateSql({
    params: [
      {
        userId: DummyValue.UUID,
        hiddenContent: {
          userId: DummyValue.UUID,
          includeNsfw: true,
          tagIds: [],
          personIds: [],
          petIds: [],
          scope: 'owned',
        },
        sources: { highlights: true, memories: false, albumIds: [], personIds: [] },
        limit: 150,
      },
    ],
  })
  getCandidates(options: FrameCandidateOptions) {
    const { userId, sources, after } = options;
    const score = sql<number>`coalesce(asset_best_photo_score.score, 0)::float8`;
    const inMemory = sql<boolean>`exists (
      select 1 from memory_asset
      inner join memory on memory.id = memory_asset."memoriesId"
      where memory_asset."assetId" = asset.id and memory."ownerId" = ${asUuid(userId)} and memory."deletedAt" is null
    )`;
    const mine = sql<SqlBool>`asset."ownerId" = ${asUuid(userId)}`;
    const chosen: ReturnType<typeof sql<SqlBool>>[] = [];
    if (sources.highlights) {
      chosen.push(mine);
    } else {
      if (sources.memories) {
        chosen.push(sql<SqlBool>`(${mine} and ${inMemory})`);
      }
      if (sources.personIds.length > 0) {
        chosen.push(sql<SqlBool>`(${mine} and exists (
          select 1 from asset_face
          where asset_face."assetId" = asset.id
            and asset_face."personGroupId" = ${anyUuid(sources.personIds)}
            and asset_face."deletedAt" is null
            and asset_face."isVisible" is true
        ))`);
      }
    }
    if (sources.albumIds.length > 0) {
      // someone else's photo in an album the viewer can open shows too (the service checks the albums)
      chosen.push(sql<SqlBool>`exists (
        select 1 from album_asset
        where album_asset."assetId" = asset.id and album_asset."albumId" = ${anyUuid(sources.albumIds)}
      )`);
    }

    return this.db
      .selectFrom('asset')
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .leftJoin('asset_best_photo_score', 'asset_best_photo_score.assetId', 'asset.id')
      .select([
        'asset.id',
        'asset.localDateTime',
        'asset.width',
        'asset.height',
        'asset_exif.exifImageWidth',
        'asset_exif.exifImageHeight',
        'asset_exif.orientation',
        'asset_exif.city',
        'asset_exif.state',
        'asset_exif.country',
      ])
      .select(score.as('score'))
      .select(inMemory.as('inMemory'))
      .select(
        sql<boolean>`exists (
          select 1 from asset_face
          inner join person on person."personGroupId" = asset_face."personGroupId" and person."ownerId" = asset."ownerId"
          where asset_face."assetId" = asset.id
            and asset_face."deletedAt" is null
            and asset_face."isVisible" is true
            and person.name <> ''
            and person."isHidden" is false
        )`.as('hasNamedFace'),
      )
      .where(chosen.length > 0 ? sql<SqlBool>`(${sql.join(chosen, sql` or `)})` : sql<SqlBool>`false`)
      .where('asset.type', '=', sql.lit(AssetType.Image))
      .where('asset.deletedAt', 'is', null)
      .where('asset.status', '=', sql.lit(AssetStatus.Active))
      .where('asset.visibility', '=', sql.lit(AssetVisibility.Timeline))
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where(isNotLocked('asset'))
      .$call((qb) => withHiddenContentFilter(qb, { hiddenContent: options.hiddenContent, othersRulesViewerId: userId }))
      .where(sql<SqlBool>`not coalesce(${isScreenshotAsset}, false)`)
      .where(sql<SqlBool>`asset."originalFileName" !~* ${DOCUMENT_FILE_NAME}`)
      .where(
        sql<SqlBool>`not exists (
          select 1 from ocr_search
          where ocr_search."assetId" = asset.id and length(ocr_search.text) >= ${sql.lit(DOCUMENT_TEXT_LENGTH)}
        )`,
      )
      .$if(!!after, (qb) =>
        qb.where(sql<SqlBool>`(${score}, asset.id) < (${after!.score}::float8, ${asUuid(after!.id)})`),
      )
      .orderBy(score, 'desc')
      .orderBy('asset.id', 'desc')
      .limit(options.limit)
      .execute();
  }
}
