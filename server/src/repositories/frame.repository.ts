import { Injectable } from '@nestjs/common';
import { ExpressionBuilder, Kysely, SqlBool, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { FrameSettings, FrameSources } from 'src/dtos/frame.dto.js';
import type { DepthMapTables } from 'src/schema/tables/asset-depth-map.table.js';
import type { FrameDeviceTable } from 'src/schema/tables/frame-device.table.js';
import type { HiddenContentFilter } from 'src/utils/hidden-content.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { AssetStatus, AssetType, AssetVisibility, LibraryScope } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { accessHasEnded } from 'src/utils/account-kind.js';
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
   * FL-2021: the household's "Also left out" switches the feed can honour. Videos always stay out (a frame
   * shows photos), and a ten-minute burst always shows only its best shot; `videos` and `blurryAndNearCopies`
   * are not read here. Left out, the defaults: archived photos stay out, the rest come in.
   */
  skips?: Pick<FrameSettings['skips'], 'archived' | 'sharedWithYou' | 'unnamedPeople'>;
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
type FrameDeviceDB = { frame_device: FrameDeviceTable; user: DB['user'] };

/**
 * FL-858: paired and not removed. A code made in Settings that no frame entered yet is not a frame, nor is
 * a frame whose code an adult entered but that never came back for its token.
 */
const isPaired = (eb: ExpressionBuilder<FrameDeviceDB, 'frame_device'>) =>
  eb.and([
    eb('frame_device.ownerId', 'is not', null),
    eb('frame_device.pairCodeHash', 'is', null),
    eb('frame_device.revokedAt', 'is', null),
    eb.or([eb('frame_device.tokenHash', 'is not', null), eb('frame_device.pairExpiresAt', '>', new Date())]),
  ]);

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
        skips: { archived: true, sharedWithYou: false, unnamedPeople: false },
        phase: 'scored',
        after: { score: 0.5, id: DummyValue.UUID },
        limit: 50,
      },
    ],
  })
  getCandidates(options: FrameCandidateOptions) {
    const { userId, sources, after, phase } = options;
    const skips = options.skips ?? { archived: true, sharedWithYou: false, unnamedPeople: false };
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
        .$if(skips.archived, (qb) => qb.where('asset.visibility', '=', sql.lit(AssetVisibility.Timeline)))
        .$if(!skips.archived, (qb) =>
          qb.where('asset.visibility', 'in', [sql.lit(AssetVisibility.Timeline), sql.lit(AssetVisibility.Archive)]),
        )
        // only someone else's photo can come in, through an album; this leaves those out
        .$if(skips.sharedWithYou, (qb) => qb.where(mine))
        // a face of nobody named: a person with no name (hidden or not), or a face not grouped into a person yet
        .$if(skips.unnamedPeople, (qb) =>
          qb.where(
            sql<SqlBool>`not exists (
          select 1 from asset_face
          where asset_face."assetId" = asset.id
            and asset_face."deletedAt" is null
            and asset_face."isVisible" is true
            and not exists (
              select 1 from person
              where person."personGroupId" = asset_face."personGroupId"
                and person."ownerId" = asset."ownerId"
                and person.name <> ''
            )
        )`,
          ),
        )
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

  private get depthMaps() {
    return this.db as unknown as Kysely<DepthMapTables>;
  }

  /** FL-1021: read the stored depth map row for an asset, if generated. */
  getDepthMap(assetId: string) {
    return this.depthMaps
      .selectFrom('asset_depth_map')
      .select(['assetId', 'path', 'width', 'height', 'modelVersion', 'createdAt'])
      .where('assetId', '=', asUuid(assetId))
      .executeTakeFirst();
  }

  /** FL-1021: subset of `assetIds` that already have a depth map stored. */
  async getExistingDepthMapAssetIds(assetIds: string[]): Promise<Set<string>> {
    if (assetIds.length === 0) {
      return new Set();
    }
    const rows = await this.depthMaps
      .selectFrom('asset_depth_map')
      .select('assetId')
      .where('assetId', '=', anyUuid(assetIds))
      .execute();
    return new Set(rows.map((row) => row.assetId));
  }

  /** FL-1021: count depth maps created since `since` (used to enforce the 500/day budget). */
  async countDepthMapsCreatedSince(since: Date): Promise<number> {
    const row = await this.depthMaps
      .selectFrom('asset_depth_map')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('createdAt', '>=', since)
      .executeTakeFirst();
    return Number(row?.count ?? 0);
  }

  /** FL-1021: insert or update an asset's depth map metadata row. */
  async upsertDepthMap(entry: {
    assetId: string;
    path: string;
    width: number;
    height: number;
    modelVersion: string;
  }): Promise<void> {
    await this.depthMaps
      .insertInto('asset_depth_map')
      .values(entry)
      .onConflict((oc) =>
        oc.column('assetId').doUpdateSet({
          path: entry.path,
          width: entry.width,
          height: entry.height,
          modelVersion: entry.modelVersion,
          createdAt: new Date(),
        }),
      )
      .execute();
  }

  /** Pairings nobody finished in time. */
  private async clearExpiredPairings() {
    await this.devices
      .deleteFrom('frame_device')
      .where('tokenHash', 'is', null)
      .where('pairExpiresAt', '<', new Date())
      .execute();
  }

  /** FL-858: a pairing a frame asked for; pairings nobody finished in time are cleared on the way. */
  async startPairing(pairCodeHash: Buffer, pairPollHash: Buffer, pairExpiresAt: Date, kind: string) {
    await this.clearExpiredPairings();
    await this.devices.insertInto('frame_device').values({ pairCodeHash, pairPollHash, pairExpiresAt, kind }).execute();
  }

  /** FL-858: a code an adult made in Settings for a frame to enter. Returns the frame's id (the offer id). */
  async createOffer(ownerId: string, pairCodeHash: Buffer, pairExpiresAt: Date) {
    await this.clearExpiredPairings();
    const { id } = await this.devices
      .insertInto('frame_device')
      .values({ ownerId, pairCodeHash, pairExpiresAt, name: 'Frame' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return id;
  }

  /** The frame entered a code made in Settings: it is paired and gets its token at once. */
  redeemCode(pairCodeHash: Buffer, tokenHash: Buffer, values: { kind: string; name?: string }) {
    return this.devices
      .updateTable('frame_device')
      .set({ ...values, tokenHash, pairCodeHash: null, pairExpiresAt: null, pairedAt: new Date() })
      .where('pairCodeHash', '=', pairCodeHash)
      .where('ownerId', 'is not', null)
      .where('pairPollHash', 'is', null)
      .where('tokenHash', 'is', null)
      .where('pairExpiresAt', '>', new Date())
      .returning('id')
      .executeTakeFirst();
  }

  /** How many frames the household has paired, for the limit. */
  async countDevices() {
    const row = await this.devices
      .selectFrom('frame_device')
      .where(isPaired)
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }

  /** How many pairings are waiting: `pair/start` is public, so the service caps them. */
  async countPendingPairings() {
    const row = await this.devices
      .selectFrom('frame_device')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('tokenHash', 'is', null)
      // expired codes don't count, so a burst of unclaimed codes can't block pairing past their ten minutes
      .where('pairExpiresAt', '>', new Date())
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }

  /** An adult entered the code a frame shows: the frame is theirs and the code is used up. */
  claimPairing(
    pairCodeHash: Buffer,
    values: { ownerId: string; name: string; sources: Partial<FrameSources>; pairExpiresAt: Date },
  ) {
    return this.devices
      .updateTable('frame_device')
      .set({ ...values, pairCodeHash: null, pairedAt: new Date() })
      .where('pairCodeHash', '=', pairCodeHash)
      .where('ownerId', 'is', null)
      .where('pairExpiresAt', '>', new Date())
      .returning('id')
      .executeTakeFirst();
  }

  /**
   * `paired` once the owner entered the code; the token hash is stored by the one poll that wins. `removed`
   * when the frame was removed again before it came back for its token.
   */
  async finishPairing(pairPollHash: Buffer, tokenHash: Buffer): Promise<'unknown' | 'pending' | 'paired' | 'removed'> {
    const paired = await this.devices
      .updateTable('frame_device')
      .set({ tokenHash, pairPollHash: null, pairExpiresAt: null })
      .where('pairPollHash', '=', pairPollHash)
      .where('ownerId', 'is not', null)
      .where('tokenHash', 'is', null)
      .where('revokedAt', 'is', null)
      .where('pairExpiresAt', '>', new Date())
      .returning('id')
      .executeTakeFirst();
    if (paired) {
      return 'paired';
    }
    const pending = await this.devices
      .selectFrom('frame_device')
      .select('revokedAt')
      .where('pairPollHash', '=', pairPollHash)
      .where('pairExpiresAt', '>', new Date())
      .executeTakeFirst();
    if (!pending) {
      return 'unknown';
    }
    return pending.revokedAt ? 'removed' : 'pending';
  }

  /**
   * The frame a token belongs to, revoked or not (a removed frame is told so). Notes that a frame still
   * paired and let in was seen, at most every four minutes (a running frame asks every five).
   */
  async getDeviceByToken(tokenHash: Buffer) {
    const device = await this.devices
      .selectFrom('frame_device')
      .innerJoin('user', 'user.id', 'frame_device.ownerId')
      .select([
        'frame_device.id',
        'frame_device.ownerId',
        'frame_device.sources',
        'frame_device.lastSeenAt',
        'frame_device.revokedAt',
        'user.deletedAt as ownerDeletedAt',
        'user.accessEndsAt',
      ])
      .where('frame_device.tokenHash', '=', tokenHash)
      .executeTakeFirst();
    if (
      device &&
      !device.revokedAt &&
      !accessHasEnded(device) &&
      (!device.lastSeenAt || Date.now() - new Date(device.lastSeenAt).getTime() > 4 * 60 * 1000)
    ) {
      await this.devices
        .updateTable('frame_device')
        .set({ lastSeenAt: new Date() })
        .where('id', '=', device.id)
        .execute();
    }
    return device;
  }

  /** The household's frames, oldest first, with who paired each. */
  getDevices(id?: string) {
    return this.devices
      .selectFrom('frame_device')
      .where(isPaired)
      .innerJoin('user', 'user.id', 'frame_device.ownerId')
      .select([
        'frame_device.id',
        'frame_device.name',
        'frame_device.kind',
        'frame_device.sources',
        'frame_device.pairedAt',
        'frame_device.lastSeenAt',
        'user.id as pairedById',
        'user.name as pairedByName',
      ])
      .$if(!!id, (qb) => qb.where('frame_device.id', '=', id!))
      .orderBy('frame_device.pairedAt', 'asc')
      .execute();
  }

  /** A code made in Settings, for the adult who made it to poll. */
  getOffer(id: string, ownerId: string) {
    return this.devices
      .selectFrom('frame_device')
      .select(['tokenHash', 'pairCodeHash', 'pairExpiresAt', 'revokedAt'])
      .where('id', '=', id)
      .where('ownerId', '=', ownerId)
      .where('pairPollHash', 'is', null)
      .executeTakeFirst();
  }

  /** Rename, change sources or revoke one of the household's frames. Returns its id, or nothing when there is none. */
  updateDevice(id: string, values: { name?: string; sources?: Partial<FrameSources> } | { revokedAt: Date }) {
    return this.devices
      .updateTable('frame_device')
      .set(values)
      .where(isPaired)
      .where('id', '=', id)
      .returning('id')
      .executeTakeFirst();
  }
}
