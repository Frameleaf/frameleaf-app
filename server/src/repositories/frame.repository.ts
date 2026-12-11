import { Injectable } from '@nestjs/common';
import { Kysely, SqlBool, Updateable, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { FrameSources } from 'src/dtos/frame.dto.js';
import type { FrameDeviceTable } from 'src/schema/tables/frame-device.table.js';
import type { HiddenContentFilter } from 'src/utils/hidden-content.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { AssetStatus, AssetType, AssetVisibility, LibraryScope } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { anyUuid, asUuid, isScreenshotAsset, withHiddenContentFilter } from 'src/utils/database.js';
import { favoriteFor } from 'src/utils/favorite.js';
import { libraryScopePredicate } from 'src/utils/library-scope.js';
import { isNotLocked } from 'src/utils/locked.js';

export type FrameCandidateOptions = {
  userId: string;
  /** The viewer's Locked rules with sensitive items added: a frame hangs on a wall, so it applies them always. */
  hiddenContent: HiddenContentFilter;
  sources: FrameSources;
  /**
   * `scored`: photos with a Best Photos score, best first. `unscored`: the ones without, newest id first.
   * The two are read apart so that each follows an index instead of sorting the library. Left out only
   * with `assetId` (FL-858), where one photo is asked about and order does not matter.
   */
  phase?: 'scored' | 'unscored';
  /** Keyset: only photos after this one in the phase's order (`score` counts in `scored` only). */
  after?: { score: number; id: string };
  limit: number;
  /** FL-858: only this photo, to ask whether a frame may show it. */
  assetId?: string;
};

/** FL-858: `frame_device` is typed outside `DB`: one more table there tips the server over TS2590. */
type FrameDeviceDB = { frame_device: FrameDeviceTable };

const DEVICE_COLUMNS = ['id', 'ownerId', 'name', 'sources', 'createdAt', 'lastSeenAt'] as const;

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
   * rules hide, a sensitive item, someone else's item that its owner's Locked rules hide, or a photo
   * that sits under another in a stack.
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
        phase: 'scored',
        after: { score: 0.5, id: DummyValue.UUID },
        limit: 50,
      },
    ],
  })
  getCandidates(options: FrameCandidateOptions) {
    const { userId, sources, after, phase } = options;
    const scored = phase === 'scored';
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

    return (
      this.db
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
        .select(favoriteFor(userId).as('isFavorite'))
        .where(chosen.length > 0 ? sql<SqlBool>`(${sql.join(chosen, sql` or `)})` : sql<SqlBool>`false`)
        .where('asset.type', '=', sql.lit(AssetType.Image))
        .where('asset.deletedAt', 'is', null)
        .where('asset.status', '=', sql.lit(AssetStatus.Active))
        .where('asset.visibility', '=', sql.lit(AssetVisibility.Timeline))
        .where(libraryScopePredicate(LibraryScope.Personal))
        .where(isNotLocked('asset'))
        .$call((qb) =>
          withHiddenContentFilter(qb, { hiddenContent: options.hiddenContent, othersRulesViewerId: userId }),
        )
        .where(sql<SqlBool>`not coalesce(${isScreenshotAsset}, false)`)
        .where(sql<SqlBool>`asset."originalFileName" !~* ${DOCUMENT_FILE_NAME}`)
        .where(
          sql<SqlBool>`not exists (
          select 1 from ocr_search
          where ocr_search."assetId" = asset.id and length(ocr_search.text) >= ${sql.lit(DOCUMENT_TEXT_LENGTH)}
        )`,
        )
        .where(
          sql<SqlBool>`(asset."stackId" is null or exists (
          select 1 from stack where stack.id = asset."stackId" and stack."primaryAssetId" = asset.id
        ))`,
        )
        .$if(!!options.assetId, (qb) => qb.where('asset.id', '=', options.assetId!))
        // the left join with this turns into a plain join, or into "has no score"
        .$if(phase !== undefined, (qb) => qb.where('asset_best_photo_score.score', scored ? 'is not' : 'is', null))
        // only the viewer's own photos unless an album brings in someone else's: lets (ownerId, score) lead
        .$if(scored && sources.albumIds.length === 0, (qb) =>
          qb.where('asset_best_photo_score.ownerId', '=', asUuid(userId)),
        )
        .$if(scored && !!after, (qb) =>
          qb
            .where('asset_best_photo_score.score', '<=', after!.score)
            .where(
              sql<SqlBool>`(asset_best_photo_score.score, asset.id) < (${after!.score}::float8, ${asUuid(after!.id)})`,
            ),
        )
        .$if(!scored && !!after, (qb) => qb.where('asset.id', '<', asUuid(after!.id)))
        .$if(scored, (qb) => qb.orderBy('asset_best_photo_score.score', 'desc'))
        .orderBy('asset.id', 'desc')
        .limit(options.limit)
        .execute()
    );
  }

  private get devices() {
    return this.db as unknown as Kysely<FrameDeviceDB>;
  }

  /** FL-858: a pairing a frame asked for; pairings nobody finished in time are cleared on the way. */
  async startPairing(pairCodeHash: Buffer, pairPollHash: Buffer, pairExpiresAt: Date) {
    await this.devices
      .deleteFrom('frame_device')
      .where('tokenHash', 'is', null)
      .where('pairExpiresAt', '<', new Date())
      .execute();
    await this.devices.insertInto('frame_device').values({ pairCodeHash, pairPollHash, pairExpiresAt }).execute();
  }

  /** How many pairings are waiting: `pair/start` is public, so the service caps them. */
  async countPendingPairings() {
    const row = await this.devices
      .selectFrom('frame_device')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('tokenHash', 'is', null)
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }

  /** The owner entered the code: the pairing becomes theirs and the code is used up. */
  claimPairing(
    pairCodeHash: Buffer,
    values: { ownerId: string; name: string; sources: FrameSources; pairExpiresAt: Date },
  ) {
    return this.devices
      .updateTable('frame_device')
      .set({ ...values, pairCodeHash: null })
      .where('pairCodeHash', '=', pairCodeHash)
      .where('ownerId', 'is', null)
      .where('pairExpiresAt', '>', new Date())
      .returning(DEVICE_COLUMNS)
      .executeTakeFirst();
  }

  /** `claimed` once the owner entered the code; the token hash is stored by the one poll that wins. */
  async finishPairing(pairPollHash: Buffer, tokenHash: Buffer): Promise<'unknown' | 'pending' | 'paired'> {
    const paired = await this.devices
      .updateTable('frame_device')
      .set({ tokenHash, pairPollHash: null, pairExpiresAt: null })
      .where('pairPollHash', '=', pairPollHash)
      .where('ownerId', 'is not', null)
      .where('tokenHash', 'is', null)
      .where('pairExpiresAt', '>', new Date())
      .returning('id')
      .executeTakeFirst();
    if (paired) {
      return 'paired';
    }
    const pending = await this.devices
      .selectFrom('frame_device')
      .select('id')
      .where('pairPollHash', '=', pairPollHash)
      .where('pairExpiresAt', '>', new Date())
      .executeTakeFirst();
    return pending ? 'pending' : 'unknown';
  }

  /** The frame a token belongs to, unless it was revoked. Notes that it was seen, at most every five minutes. */
  async getDeviceByToken(tokenHash: Buffer) {
    const device = await this.devices
      .selectFrom('frame_device')
      .select(DEVICE_COLUMNS)
      .where('tokenHash', '=', tokenHash)
      .where('revokedAt', 'is', null)
      .where('ownerId', 'is not', null)
      .executeTakeFirst();
    if (device && (!device.lastSeenAt || Date.now() - new Date(device.lastSeenAt).getTime() > 5 * 60 * 1000)) {
      await this.devices
        .updateTable('frame_device')
        .set({ lastSeenAt: new Date() })
        .where('id', '=', device.id)
        .execute();
    }
    return device;
  }

  getDevices(ownerId: string) {
    return this.devices
      .selectFrom('frame_device')
      .select(DEVICE_COLUMNS)
      .where('ownerId', '=', ownerId)
      .where('revokedAt', 'is', null)
      .orderBy('createdAt', 'asc')
      .execute();
  }

  /** Rename, change sources or revoke one of the owner's frames. */
  updateDevice(ownerId: string, id: string, values: Updateable<FrameDeviceTable>) {
    return this.devices
      .updateTable('frame_device')
      .set(values)
      .where('id', '=', id)
      .where('ownerId', '=', ownerId)
      .where('revokedAt', 'is', null)
      .returning(DEVICE_COLUMNS)
      .executeTakeFirst();
  }
}
