import { DatabaseConnectionParams, createPostgres } from '@frameleaf/sql-tools';
import {
  AliasedRawBuilder,
  DeduplicateJoinsPlugin,
  Expression,
  ExpressionBuilder,
  Kysely,
  KyselyConfig,
  NotNull,
  OperandValueExpression,
  RawBuilder,
  ReferenceExpression,
  SelectQueryBuilder,
  Selectable,
  ShallowDehydrateObject,
  SqlBool,
  sql,
} from 'kysely';
import { jsonArrayFrom, jsonObjectFrom } from 'kysely/helpers/postgres';
import { PostgresJSDialect } from 'kysely-postgres-js';
import postgres, { type Notice, type PostgresError } from 'postgres';
import type { AudioStreamInfo, VectorExtension, VideoFormat, VideoPacketInfo, VideoStreamInfo } from 'src/types.js';
import type { HiddenContentFilter, HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { LockableProperty, Person, columns, lockableProperties } from 'src/database.js';
import { DummyValue, GenerateSqlQueries } from 'src/decorators.js';
import { AssetEditActionItem } from 'src/dtos/editing.dto.js';
import {
  DEFAULT_SEARCH_ORDER,
  DateFilter,
  IdsFilter,
  LandmarkIdsFilter,
  MediaKindsFilter,
  NumberFilter,
  SearchFilter,
  SearchFilterBranch,
  SearchOrder,
  StringFilter,
  StringPatternFilter,
  isAlbumConfined,
} from 'src/dtos/search.dto.js';
import {
  AssetFileType,
  AssetMetadataKey,
  AssetOrder,
  AssetOrderBy,
  AssetType,
  AssetVisibility,
  ExifOrientation,
  ImageEnrichmentFilter,
  LibraryScope,
  PetObservationState,
  SearchOrderField,
  StudioExportVersionState,
  UserMetadataKey,
} from 'src/enum.js';
import {
  AssetSearchBuilderOptions,
  AssetSearchBuilderV3Options,
  AssetSearchScope,
} from 'src/repositories/search.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetExifTable } from 'src/schema/tables/asset-exif.table.js';
import { assetColorPredicate, assetTransparencyPredicate } from 'src/utils/asset-palette-query.js';
import { assetSourcePredicate } from 'src/utils/asset-source-query.js';
import { clipSpaceOf } from 'src/utils/desktop-model-equivalents.js';
import { DATABASE_POOL_SIZE, boundExecutionReservations } from 'src/utils/execution-database.js';
import { favoriteFor } from 'src/utils/favorite.js';
import { displayPathSql } from 'src/utils/library-path.js';
import { libraryScopePredicate } from 'src/utils/library-scope.js';
import {
  isDefaultVisible,
  isLocked,
  isNotLocked,
  isTimelineVisible,
  lockedAssetIdExists,
  notLockedOrOwnedBy,
  revealedLockScope,
  visibilityIn,
  visibilityIs,
} from 'src/utils/locked.js';
import { fromChecksum } from 'src/utils/request.js';
import { DATABASE_CLOSE_TIMEOUT_SECONDS } from 'src/utils/shutdown.js';

/**
 * FL-299: closing the pool (`Kysely.destroy()`, which the driver turns into `end()` with no timeout)
 * waits for every query in flight, however long it runs. A stop reaches this after its running jobs and
 * `AppShutdown` handlers are done, so whatever is still querying belongs to work the stop abandons (a
 * boot-time import, the handler of a job already handed back). It gets
 * {@link DATABASE_CLOSE_TIMEOUT_SECONDS} to finish, then its connection is closed, as the exit at the
 * worker deadline would have closed it.
 */
export const boundPoolClose = <
  T extends {
    end: (options?: { timeout?: number }) => Promise<void>;
  },
>(
  postgres: T,
): T => {
  const end = postgres.end.bind(postgres);
  postgres.end = (options) => end({ timeout: DATABASE_CLOSE_TIMEOUT_SECONDS, ...options });
  return postgres;
};
export const getKyselyConfig = (
  connection: DatabaseConnectionParams,
  monitorPool = false,
  maxConnections = DATABASE_POOL_SIZE,
): KyselyConfig => {
  return {
    dialect: new PostgresJSDialect({
      postgres: boundPoolClose(
        boundExecutionReservations(
          createPostgres({
            connection,
            maxConnections,
            onNotice: (notice: Notice) => {
              if (notice['severity'] !== 'NOTICE') {
                console.warn('Postgres notice:', notice);
              }
            },
          }),
          undefined,
          monitorPool,
          maxConnections,
        ),
      ),
    }),
    log(event) {
      if (event.level !== 'error') {
        return;
      }
      if (isAssetChecksumConstraint(event.error)) {
        return;
      }
      // Credentials, import recovery inputs, inference rows and queued job payloads must never be logged.
      const privateData =
        /\b(?:import_connection|connect_[a-z_]+|oauth_(?:client|grant|authorization_code|spent_refresh_token)|asset_upload_(?:resource|part))\b/iu.test(
          event.query.sql,
        ) ||
        /\bframeleaf_library_import(?:_mapping|_archive(?:_record)?)?\b/iu.test(event.query.sql) ||
        /\bdesktop_(?:ml_(?:task|attempt)|worker_(?:session|challenge))\b/u.test(event.query.sql) ||
        /\b(?:insert\s+into|update)\s+(?:public\.)?"?job(?:_run_item)?"?(?![\w"])/iu.test(event.query.sql) ||
        /\b(?:password|pinCode|passwordLinkHash)\b/iu.test(event.query.sql);

      const sqlState = event.error instanceof postgres.PostgresError ? event.error.code : undefined;
      console.error('Query failed :', {
        durationMs: event.queryDurationMillis,
        error: privateData ? { code: sqlState } : event.error,
        sql: event.query.sql,
        params: privateData ? '[redacted]' : event.query.parameters,
      });
    },
  };
};
const uniqueIds = (ids: string[]) => [...new Set(ids)];
export const asUuid = (id: string | Expression<string>) => sql<string>`${id}::uuid`;
export const anyUuid = (ids: string[]) => sql<string>`any(${`{${ids}}`}::uuid[])`;
/**
 * FL-2046: one lock order for an asset and its exif row. Metadata extraction holds the asset row and then writes
 * `asset_exif`; a transaction that wrote `asset_exif` first and the asset row after deadlocked with it. A writer
 * inside a transaction takes its asset rows here, in id order (so two bulk edits never cross), before any exif row.
 * One statement however many ids; outside a transaction each statement commits alone, so there is nothing to order.
 */
export const lockAssetRowsForExif = async (db: Kysely<DB>, ids: string[]): Promise<void> => {
  if (!db.isTransaction || ids.length === 0) {
    return;
  }
  await sql`SELECT id FROM asset WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR NO KEY UPDATE`.execute(db);
};
export const unnest = (array: string[]) => sql<Record<string, string>>`unnest(array[${sql.join(array)}]::text[])`;
export const removeUndefinedKeys = <T extends object>(update: T, template: unknown) => {
  for (const key in update) {
    if ((template as T)[key] === undefined) {
      delete update[key];
    }
  }
  return update;
};
export const ASSET_CHECKSUM_CONSTRAINT = 'UQ_assets_owner_checksum';
export const VIDEO_STREAM_SESSION_PK_CONSTRAINT = 'video_stream_session_pkey';
export const isAssetChecksumConstraint = (error: unknown) =>
  (error as PostgresError)?.constraint_name === ASSET_CHECKSUM_CONSTRAINT;
export const isVideoStreamSessionPkConstraint = (error: unknown) =>
  (error as PostgresError)?.constraint_name === VIDEO_STREAM_SESSION_PK_CONSTRAINT;
/**
 * Timeline and Archive media that is not locked (FL-34, `src/utils/locked.ts`). With `revealOwnerId`
 * (the viewer, elevated) that owner's own revealed locks show too (FL-195).
 */
export function withDefaultVisibility<O>(qb: SelectQueryBuilder<DB, 'asset', O>, revealOwnerId?: string) {
  return qb.where(isDefaultVisible('asset', revealOwnerId));
}
/**
 * FL-34: the single SQL test for "this asset is Locked" in expression-builder form. Locked is the lock
 * record (`asset_lock`, see `src/utils/locked.ts`); every Locked privacy filter goes through these two
 * (directly, or through `withLockedOwnerScope` / `withAlbumVisibility`). `alias` names the asset table
 * in the query (default `asset`).
 */
export function isLockedAsset<QDB, TB extends keyof QDB>(_eb: ExpressionBuilder<QDB, TB>, alias = 'asset') {
  return isLocked(alias);
}
/** The negation of {@link isLockedAsset}. */
export function isNotLockedAsset<QDB, TB extends keyof QDB>(_eb: ExpressionBuilder<QDB, TB>, alias = 'asset') {
  return isNotLocked(alias);
}
/**
 * What an album read shows (owner decision, September 22, 2026): Timeline and Archive media that is not
 * locked, plus the locked media of `lockedOwnerId` — the viewer, when their session is elevated. Locked
 * media of anyone else never shows, whatever the viewer's own session. Without an owner this is
 * `withDefaultVisibility`.
 */
export function withAlbumVisibility<O>(qb: SelectQueryBuilder<DB, 'asset', O>, lockedOwnerId?: string) {
  if (!lockedOwnerId) {
    return withDefaultVisibility(qb);
  }
  return qb
    .where('asset.visibility', 'in', [sql.lit(AssetVisibility.Archive), sql.lit(AssetVisibility.Timeline)])
    .where(notLockedOrOwnedBy(lockedOwnerId, 'asset'));
}
/**
 * Keeps locked media owner-private in a read that may span several owners (partners, shared albums):
 * only `lockedOwnerId`'s own locked media can match — the viewer, when their session is elevated. A
 * partner's or another member's locked media never does, whatever the viewer's own session, and
 * without an owner no locked media matches at all.
 */
export function withLockedOwnerScope<O>(qb: SelectQueryBuilder<DB, 'asset', O>, lockedOwnerId?: string) {
  return qb.where(notLockedOrOwnedBy(lockedOwnerId, 'asset'));
}
/**
 * The condition behind {@link withLockedOwnerScope}, for a query that reaches the asset table through a
 * join or under another alias: not locked, or locked and owned by `lockedOwnerId`.
 */
export function lockedOwnerScope<QDB, TB extends keyof QDB>(
  _eb: ExpressionBuilder<QDB, TB>,
  lockedOwnerId?: string,
  alias = 'asset',
) {
  return notLockedOrOwnedBy(lockedOwnerId, alias);
}
/**
 * FL-967: the scan of the back of a print. It is `hidden`, and only its owner reaches it, through its front.
 * The `hidden` test comes first so the lookup stays off every ordinary row.
 */
export const isPrintBack = (assetAlias = 'asset') =>
  sql<boolean>`(${sql.ref(`${assetAlias}.visibility`)} = ${sql.lit(AssetVisibility.Hidden)} and exists (select 1 from asset_print_back where asset_print_back."backAssetId" = ${sql.ref(`${assetAlias}.id`)}))`;

/** FL-967: a word on the back of a print finds its front, through the back's text filed on the pair. */
export const printBackTextMatches = (tokens: string) =>
  sql<string>`select asset_print_back."frontAssetId" from asset_print_back where f_unaccent(asset_print_back."searchText") %>> f_unaccent(${tokens})`;

/**
 * FL-34: the video part of a live photo keeps visibility `hidden` and locks with its still (stacks and
 * live photos lock as a whole). This matches such a motion part whose still is locked, unless the
 * still belongs to `lockedOwnerId` (the viewer, when their session is elevated). Filters apply it
 * negated to any read that can return hidden assets; the `hidden` test first keeps the lookup off every
 * other row. It also guards a motion part linked to a locked still after the lock was written.
 */
export function isMotionOfLockedStill(eb: ExpressionBuilder<DB, 'asset'>, lockedOwnerId?: string) {
  return eb.and([
    eb('asset.visibility', '=', sql.lit(AssetVisibility.Hidden)),
    eb.or([
      eb.exists(
        eb
          .selectFrom('asset as lockedStill')
          .select(sql.lit(1).as('exists'))
          .whereRef('lockedStill.livePhotoVideoId', '=', 'asset.id')
          .where((eb) => isLockedAsset(eb, 'lockedStill'))
          .$if(!!lockedOwnerId, (qb) => qb.where('lockedStill.ownerId', '!=', lockedOwnerId!)),
      ),
      // FL-967: the back of a Locked print is as private as its front
      eb.exists(
        eb
          .selectFrom('asset_print_back')
          .innerJoin('asset as lockedFront', 'lockedFront.id', 'asset_print_back.frontAssetId')
          .select(sql.lit(1).as('exists'))
          .whereRef('asset_print_back.backAssetId', '=', 'asset.id')
          .where((eb) => isLockedAsset(eb, 'lockedFront'))
          .$if(!!lockedOwnerId, (qb) => qb.where('lockedFront.ownerId', '!=', lockedOwnerId!)),
      ),
    ]),
  ]);
}
/**
 * FL-34: whether a stack's primary asset is Locked media that `lockedOwnerId` (the viewer, when
 * their session is elevated) does not own. Such a stack is left out of a read, so its primary id
 * never reaches anyone but that owner's elevated session. A stack with a Locked member becomes
 * Locked as a whole (owner decision, September 22, 2026); this guards reads until that holds.
 */
export function hasHiddenLockedPrimary(eb: ExpressionBuilder<DB, 'stack'>, lockedOwnerId?: string) {
  return eb.exists(
    eb
      .selectFrom('asset as lockedPrimary')
      .select(sql.lit(1).as('exists'))
      .whereRef('lockedPrimary.id', '=', 'stack.primaryAssetId')
      .where((eb) => isLockedAsset(eb, 'lockedPrimary'))
      .$if(!!lockedOwnerId, (qb) => qb.where('lockedPrimary.ownerId', '!=', lockedOwnerId!)),
  );
}
const selectExifInfo = (eb: AssetExpressionBuilder) =>
  eb.fn
    .toJson(eb.table('asset_exif'))
    .$castTo<ShallowDehydrateObject<Selectable<AssetExifTable>> | null>()
    .as('exifInfo');
// TODO come up with a better query that only selects the fields we need
export function withExif<O>(qb: SelectQueryBuilder<DB, 'asset', O>) {
  return qb.leftJoin('asset_exif', 'asset.id', 'asset_exif.assetId').select(selectExifInfo);
}
export function withExifInner<O>(qb: SelectQueryBuilder<DB, 'asset', O>) {
  return qb
    .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
    .select((eb) => eb.fn.toJson(eb.table('asset_exif')).as('exifInfo'))
    .$narrowType<{
      exifInfo: NotNull;
    }>();
}
export const dummy = sql`(select 1)`.as('dummy');
export function withAudioStream(eb: ExpressionBuilder<DB, 'asset_exif' | 'asset_audio'>) {
  return jsonObjectFrom(
    eb
      .selectFrom(dummy)
      .select([
        'asset_audio.index',
        'asset_audio.codecName',
        'asset_audio.profile',
        'asset_audio.bitrate',
        // FL-102: channel-aware audio. A render needs these to preserve the layout.
        'asset_audio.channels',
        'asset_audio.channelLayout',
        'asset_audio.sampleRate',
      ])
      .where('asset_audio.assetId', 'is not', sql.lit(null))
      .$castTo<AudioStreamInfo | null>(),
  );
}
export function withVideoStream(eb: ExpressionBuilder<DB, 'asset_exif' | 'asset_video'>) {
  return jsonObjectFrom(
    eb
      .selectFrom(dummy)
      .select((eb) => [
        'asset_video.index',
        'asset_video.codecName',
        'asset_video.profile',
        'asset_video.level',
        'asset_video.bitrate',
        'asset_exif.exifImageWidth as width',
        'asset_exif.exifImageHeight as height',
        'asset_video.pixelFormat',
        'asset_video.frameCount',
        'asset_exif.fps as frameRate',
        'asset_video.timeBase',
        eb
          .case()
          .when('asset_exif.orientation', '=', sql.lit(ExifOrientation.Rotate90CW.toString()))
          .then(sql.lit(-90))
          .when('asset_exif.orientation', '=', sql.lit(ExifOrientation.Rotate270CW.toString()))
          .then(sql.lit(90))
          .when('asset_exif.orientation', '=', sql.lit(ExifOrientation.Rotate180.toString()))
          .then(sql.lit(180))
          .else(0)
          .end()
          .as('rotation'),
        'asset_video.colorPrimaries',
        'asset_video.colorMatrix',
        'asset_video.colorTransfer',
        'asset_video.dvProfile',
        'asset_video.dvLevel',
        'asset_video.dvBlSignalCompatibilityId',
      ])
      .where('asset_video.assetId', 'is not', sql.lit(null)),
  ).$castTo<
    | (VideoStreamInfo & {
        timeBase: number;
      })
    | null
  >();
}
export function withVideoFormat(eb: ExpressionBuilder<DB, 'asset' | 'asset_video'>) {
  return jsonObjectFrom(
    eb
      .selectFrom(dummy)
      .select(['asset_video.formatName', 'asset_video.formatLongName', 'asset.duration', 'asset_video.bitrate'])
      .where('asset_video.assetId', 'is not', sql.lit(null)),
  ).$castTo<VideoFormat | null>();
}
export function withVideoPackets(eb: ExpressionBuilder<DB, 'asset' | 'asset_keyframe'>) {
  return jsonObjectFrom(
    eb
      .selectFrom(dummy)
      .where('asset_keyframe.assetId', 'is not', sql.lit(null))
      .select([
        'asset_keyframe.pts as keyframePts',
        'asset_keyframe.accDuration as keyframeAccDuration',
        'asset_keyframe.ownDuration as keyframeOwnDuration',
        'asset_keyframe.totalDuration',
        'asset_keyframe.packetCount',
        'asset_keyframe.outputFrames',
      ]),
  ).$castTo<VideoPacketInfo | null>();
}
export function withSmartSearch<O>(qb: SelectQueryBuilder<DB, 'asset', O>) {
  return qb
    .leftJoin('smart_search', 'asset.id', 'smart_search.assetId')
    .select((eb) => jsonObjectFrom(eb.table('smart_search')).as('smartSearch'));
}
export function withFaces(eb: ExpressionBuilder<DB, 'asset'>, withHidden?: boolean, withDeletedFace?: boolean) {
  return jsonArrayFrom(
    eb
      .selectFrom('asset_face')
      .selectAll('asset_face')
      .whereRef('asset_face.assetId', '=', 'asset.id')
      .$if(!withDeletedFace, (qb) => qb.where('asset_face.deletedAt', 'is', null))
      .$if(!withHidden, (qb) => qb.where('asset_face.isVisible', '=', true)),
  ).as('faces');
}
export function withFiles(eb: ExpressionBuilder<DB, 'asset'>, type?: AssetFileType, isEdited?: boolean) {
  return jsonArrayFrom(
    eb
      .selectFrom('asset_file')
      .select(columns.assetFiles)
      .whereRef('asset_file.assetId', '=', 'asset.id')
      .$if(!!type, (qb) => qb.where('asset_file.type', '=', type!))
      .$if(isEdited !== undefined, (qb) => qb.where('asset_file.isEdited', '=', sql.lit(isEdited!))),
  ).as('files');
}
export function withFilePath(eb: ExpressionBuilder<DB, 'asset'>, type: AssetFileType, isEdited = false) {
  return eb
    .selectFrom('asset_file')
    .select('asset_file.path')
    .whereRef('asset_file.assetId', '=', 'asset.id')
    .where('asset_file.type', '=', sql.lit(type))
    .where('asset_file.isEdited', '=', sql.lit(isEdited));
}
export type WithFacesAndPeopleOptions = {
  /** whose version of the person to select */
  viewingUserId?: string;
  withHidden?: boolean;
  withDeletedFace?: boolean;
};
export function withFacesAndPeople({ viewingUserId, withHidden, withDeletedFace }: WithFacesAndPeopleOptions) {
  return (eb: ExpressionBuilder<DB, 'asset'>) =>
    jsonArrayFrom(
      eb
        .selectFrom('asset_face')
        .leftJoinLateral(
          (eb) =>
            eb
              .selectFrom('person')
              .selectAll('person')
              .whereRef('person.personGroupId', '=', 'asset_face.personGroupId')
              .$if(!viewingUserId, (qb) => qb.whereRef('person.ownerId', '=', 'asset.ownerId'))
              .$if(!!viewingUserId, (qb) => qb.where('person.ownerId', '=', viewingUserId!))
              .as('person'),
          (join) => join.onTrue(),
        )
        .selectAll('asset_face')
        .select((eb) => eb.table('person').$castTo<ShallowDehydrateObject<Person> | null>().as('person'))
        .whereRef('asset_face.assetId', '=', 'asset.id')
        .$if(!withDeletedFace, (qb) => qb.where('asset_face.deletedAt', 'is', null))
        .$if(!withHidden, (qb) => qb.where('asset_face.isVisible', 'is', true)),
    ).as('faces');
}
export function hasPeople<O>(qb: SelectQueryBuilder<DB, 'asset', O>, personGroupIds: string[]) {
  return qb.innerJoin(
    (eb) =>
      eb
        .selectFrom('asset_face')
        .select('assetId')
        .where('personGroupId', '=', anyUuid(personGroupIds!))
        .where('deletedAt', 'is', null)
        .where('isVisible', 'is', true)
        .groupBy('assetId')
        .having((eb) => eb.fn.count('personGroupId').distinct(), '=', personGroupIds.length)
        .as('has_people'),
    (join) => join.onRef('has_people.assetId', '=', 'asset.id'),
  );
}
/**
 * The pet twin of `hasPeople` (FL-58): assets in which `ownerId` confirmed every one of `petIds`.
 *
 * Only the owner's durable `pet_observation` rows count, and only `confirmed` ones: a `rejected`
 * observation is the owner saying the pet is *not* there, and the replaceable model output
 * (`pet_detection`, `pet_candidate`) is a proposal, never a fact about the library. Pets are private
 * to their owner, so the pet itself must belong to `ownerId`; another account's pet id matches nothing
 * rather than widening what the caller sees. Without an owner nothing matches.
 */
export function hasPets<O>(qb: SelectQueryBuilder<DB, 'asset', O>, petIds: string[], ownerId: string | undefined) {
  const ids = uniqueIds(petIds);
  return qb.innerJoin(
    (eb) =>
      eb
        .selectFrom('pet_observation')
        .innerJoin('pet', 'pet.id', 'pet_observation.petId')
        .select('pet_observation.assetId')
        .where('pet_observation.petId', '=', anyUuid(ids))
        .where('pet_observation.state', '=', PetObservationState.Confirmed)
        .$if(!!ownerId, (qb) => qb.where('pet.ownerId', '=', ownerId!))
        .$if(!ownerId, (qb) => qb.where((eb) => eb.lit(false)))
        .groupBy('pet_observation.assetId')
        .having((eb) => eb.fn.count('pet_observation.petId').distinct(), '=', ids.length)
        .as('has_pets'),
    (join) => join.onRef('has_pets.assetId', '=', 'asset.id'),
  );
}
export function inSharedAlbum(eb: ExpressionBuilder<DB, 'asset'>, userId: string) {
  return eb.exists(
    eb
      .selectFrom('album_asset')
      .select(sql.lit(1).as('exists'))
      .innerJoin('album', (join) =>
        join.onRef('album.id', '=', 'album_asset.albumId').on('album.deletedAt', 'is', null),
      )
      .innerJoin('album_user', (join) =>
        join.onRef('album_user.albumId', '=', 'album.id').on('album_user.userId', '=', asUuid(userId)),
      )
      .whereRef('album_asset.assetId', '=', 'asset.id'),
  );
}
export function inAlbums<O>(qb: SelectQueryBuilder<DB, 'asset', O>, albumIds: string[]) {
  return qb.innerJoin(
    (eb) =>
      eb
        .selectFrom('album_asset')
        .select('assetId')
        .where('albumId', '=', anyUuid(albumIds!))
        .groupBy('assetId')
        .having((eb) => eb.fn.count('albumId').distinct(), '=', albumIds.length)
        .as('has_album'),
    (join) => join.onRef('has_album.assetId', '=', 'asset.id'),
  );
}
export function hasTags<O>(qb: SelectQueryBuilder<DB, 'asset', O>, tagIds: string[]) {
  return qb.innerJoin(
    (eb) =>
      eb
        .selectFrom('tag_asset')
        .select('assetId')
        .innerJoin('tag_closure', 'tag_asset.tagId', 'tag_closure.id_descendant')
        .where('tag_closure.id_ancestor', '=', anyUuid(tagIds))
        .groupBy('assetId')
        .having((eb) => eb.fn.count('tag_closure.id_ancestor').distinct(), '>=', tagIds.length)
        .as('has_tags'),
    (join) => join.onRef('has_tags.assetId', '=', 'asset.id'),
  );
}
export function withOwner(eb: ExpressionBuilder<DB, 'asset'>) {
  return jsonObjectFrom(eb.selectFrom('user').select(columns.user).whereRef('user.id', '=', 'asset.ownerId')).as(
    'owner',
  );
}
export function withLibrary(eb: ExpressionBuilder<DB, 'asset'>) {
  return jsonObjectFrom(
    eb.selectFrom('library').selectAll('library').whereRef('library.id', '=', 'asset.libraryId'),
  ).as('library');
}
export function withTags(eb: ExpressionBuilder<DB, 'asset'>) {
  return jsonArrayFrom(
    eb
      .selectFrom('tag')
      .select(columns.tag)
      .innerJoin('tag_asset', 'tag.id', 'tag_asset.tagId')
      .whereRef('asset.id', '=', 'tag_asset.assetId'),
  ).as('tags');
}
export function truncatedDate<O>(order: AssetOrderBy = AssetOrderBy.TakenAt, size?: 'DAY' | 'MONTH') {
  return sql<O>`date_trunc(${sql.lit(size ?? 'MONTH')}, ${sql.ref(order === AssetOrderBy.CreatedAt ? 'asset.createdAt' : 'localDateTime')} AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;
}
/** Assets tagged with `tagId` or, unless `withChildTags` is false (DISCOVERY-P4), with a tag inside it. */
export function withTagId<O>(qb: SelectQueryBuilder<DB, 'asset', O>, tagId: string, withChildTags = true) {
  return qb.where((eb) =>
    withChildTags
      ? eb.exists(
          eb
            .selectFrom('tag_closure')
            .innerJoin('tag_asset', 'tag_asset.tagId', 'tag_closure.id_descendant')
            .whereRef('tag_asset.assetId', '=', 'asset.id')
            .where('tag_closure.id_ancestor', '=', tagId),
        )
      : eb.exists(
          eb
            .selectFrom('tag_asset')
            .whereRef('tag_asset.assetId', '=', 'asset.id')
            .where('tag_asset.tagId', '=', tagId),
        ),
  );
}
const isCJK = (c: number): boolean =>
  (c >= 19_968 && c <= 40_959) ||
  (c >= 44_032 && c <= 55_215) ||
  (c >= 12_352 && c <= 12_447) ||
  (c >= 12_448 && c <= 12_543) ||
  (c >= 13_312 && c <= 19_903);
export const tokenizeForSearch = (text: string): string[] => {
  /* eslint-disable unicorn/prefer-code-point */
  const tokens: string[] = [];
  let index = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code <= 32) {
      index++;
      continue;
    }
    const start = index++;
    if (isCJK(code)) {
      while (index < text.length && isCJK(text.charCodeAt(index))) {
        tokens.push(text.slice(index - 1, index + 1));
        index++;
      }
      if (index === start + 1) {
        tokens.push(text[start]);
      }
    } else {
      while (index < text.length) {
        const next = text.charCodeAt(index);
        if (next <= 32 || isCJK(next)) {
          break;
        }
        index++;
      }
      tokens.push(text.slice(start, index));
    }
  }
  return tokens;
};
// needed to properly type the return with the EditActionItem discriminated union type
type AliasedEditActions = AliasedRawBuilder<AssetEditActionItem[], 'edits'>;
export function withEdits(eb: ExpressionBuilder<DB, 'asset'>): AliasedEditActions {
  return jsonArrayFrom(
    eb
      .selectFrom('asset_edit')
      .select(['asset_edit.action', 'asset_edit.parameters'])
      .whereRef('asset_edit.assetId', '=', 'asset.id'),
  ).as('edits') as AliasedEditActions;
}
const joinDeduplicationPlugin = new DeduplicateJoinsPlugin();
/** TODO: This should only be used for search-related queries, not as a general purpose query builder */
/**
 * FL-137: someone else's item reaches a search only as their partner share allows it
 * (`AccessRepository.asset.checkPartnerAccess`): never from their trash or their archive. The viewer's
 * own items are not restricted here.
 */
const partnerSearchable = (eb: ExpressionBuilder<DB, 'asset'>, viewerId: string) =>
  eb.or([
    eb('asset.ownerId', '=', asUuid(viewerId)),
    eb.and([
      eb('asset.deletedAt', 'is', null),
      eb('asset.visibility', 'in', [sql.lit(AssetVisibility.Timeline), sql.lit(AssetVisibility.Hidden)]),
    ]),
  ]);
/** FL-137: an album shows someone else's item only while it is out of their trash (`checkAlbumAccess`). */
const othersNotTrashed = (eb: ExpressionBuilder<DB, 'asset'>, viewerId: string) =>
  eb.or([eb('asset.ownerId', '=', asUuid(viewerId)), eb('asset.deletedAt', 'is', null)]);
/** Whether a read asking for `visibility` can return `hidden` rows (see `visibilityIs`). */
const mayMatchHidden = (visibility?: AssetVisibility | 'not-locked') =>
  [undefined, 'not-locked', AssetVisibility.Hidden].includes(visibility);
export function searchAssetBuilderLegacy(kysely: Kysely<DB>, options: AssetSearchBuilderOptions) {
  options.withDeleted ||= !!(options.trashedAfter || options.trashedBefore || options.isOffline);
  return (
    kysely
      .withPlugin(joinDeduplicationPlugin)
      .selectFrom('asset')
      .$if(!!options.libraryScope || !options.albumIds?.length, (qb) =>
        qb.where(libraryScopePredicate(options.libraryScope ?? LibraryScope.Personal)),
      )
      .$if(!!options.visibility, (qb) =>
        options.visibility === 'not-locked'
          ? qb.where(isNotLocked('asset'))
          : // FL-195: an elevated owner's own marks and detections match an ordinary visibility too
            qb.where(visibilityIs(options.visibility!, 'asset', options.revealLockedOwnerId)),
      )
      // any read that could still match Locked media (no visibility asked, or Locked itself) is narrowed
      // to the viewer's own Locked media: partners and album members never contribute theirs
      .$if(options.visibility === undefined || options.visibility === AssetVisibility.Locked, (qb) =>
        withLockedOwnerScope(qb, options.lockedOwnerId),
      )
      // only a read that can return `hidden` rows can return a motion part: Timeline, Archive and Locked
      // never do, and the needless test turns a million-item count into a slow ordered index scan
      .$if(!!options.hideLockedMotion && mayMatchHidden(options.visibility), (qb) =>
        qb.where((eb) => eb.not(isMotionOfLockedStill(eb, options.lockedOwnerId))),
      )
      // FL-967: the back of a print is found through its front, never as a result of its own
      .$if(mayMatchHidden(options.visibility), (qb) => qb.where(sql<SqlBool>`not ${isPrintBack('asset')}`))
      .$if(!!options.albumIds && options.albumIds.length > 0, (qb) => inAlbums(qb, options.albumIds!))
      .$if(!!options.tagIds && options.tagIds.length > 0, (qb) => hasTags(qb, options.tagIds!))
      .$if(options.tagIds === null, (qb) =>
        qb.where((eb) => eb.not(eb.exists((eb) => eb.selectFrom('tag_asset').whereRef('assetId', '=', 'asset.id')))),
      )
      .$if(!!options.personIds && options.personIds.length > 0, (qb) => hasPeople(qb, options.personIds!))
      .$if(!!options.petIds && options.petIds.length > 0, (qb) => hasPets(qb, options.petIds!, options.viewingUserId))
      .$if(!!options.createdBefore, (qb) => qb.where('asset.createdAt', '<=', options.createdBefore!))
      .$if(!!options.createdAfter, (qb) => qb.where('asset.createdAt', '>=', options.createdAfter!))
      .$if(!!options.updatedBefore, (qb) => qb.where('asset.updatedAt', '<=', options.updatedBefore!))
      .$if(!!options.updatedAfter, (qb) => qb.where('asset.updatedAt', '>=', options.updatedAfter!))
      .$if(!!options.trashedBefore, (qb) => qb.where('asset.deletedAt', '<=', options.trashedBefore!))
      .$if(!!options.trashedAfter, (qb) => qb.where('asset.deletedAt', '>=', options.trashedAfter!))
      .$if(!!options.takenBefore, (qb) => qb.where('asset.fileCreatedAt', '<=', options.takenBefore!))
      .$if(!!options.takenAfter, (qb) => qb.where(takenFrom('asset.fileCreatedAt', options.takenAfter!)))
      .$if(options.city !== undefined, (qb) =>
        qb
          .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
          .where('asset_exif.city', options.city === null ? 'is' : '=', options.city!),
      )
      .$if(options.state !== undefined, (qb) =>
        qb
          .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
          .where('asset_exif.state', options.state === null ? 'is' : '=', options.state!),
      )
      .$if(options.country !== undefined, (qb) =>
        qb
          .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
          .where('asset_exif.country', options.country === null ? 'is' : '=', options.country!),
      )
      .$if(options.make !== undefined, (qb) =>
        qb
          .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
          .where('asset_exif.make', options.make === null ? 'is' : '=', options.make!),
      )
      .$if(options.model !== undefined, (qb) =>
        qb
          .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
          .where('asset_exif.model', options.model === null ? 'is' : '=', options.model!),
      )
      .$if(options.lensModel !== undefined, (qb) =>
        qb
          .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
          .where('asset_exif.lensModel', options.lensModel === null ? 'is' : '=', options.lensModel!),
      )
      .$if(options.rating !== undefined, (qb) =>
        qb
          .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
          .where('asset_exif.rating', options.rating === null ? 'is' : '=', options.rating!),
      )
      .$if(!!options.checksum, (qb) => qb.where('asset.checksum', '=', options.checksum!))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .$if(!!options.id, (qb) => qb.where('asset.id', '=', asUuid(options.id!)))
      .$if(!!options.libraryId, (qb) => qb.where('asset.libraryId', '=', asUuid(options.libraryId!)))
      .$if(!!options.userIds, (qb) => qb.where('asset.ownerId', '=', anyUuid(options.userIds!)))
      .$if(!!options.userIds && !!options.viewingUserId, (qb) =>
        qb.where((eb) => partnerSearchable(eb, options.viewingUserId!)),
      )
      // FL-137: an album search reaches other people's items, which are never theirs to see in the trash,
      // whatever withDeleted, trashedAfter/Before or isOffline ask for; a shared link sees no trash at all
      .$if(!options.userIds && !!options.albumIds?.length, (qb) =>
        options.sharedLink || !options.viewingUserId
          ? qb.where('asset.deletedAt', 'is', null)
          : qb.where((eb) => othersNotTrashed(eb, options.viewingUserId!)),
      )
      // FL-446: nor an item matching its owner's Locked rules, which only partners receive
      .$if(!options.userIds && !!options.albumIds?.length, (qb) =>
        qb.where(sql<boolean>`not ${hiddenFromOthers(options.viewingUserId, 'asset')}`),
      )
      .$if(!!options.encodedVideoPath, (qb) =>
        qb
          .innerJoin('asset_file', (join) =>
            join
              .onRef('asset.id', '=', 'asset_file.assetId')
              .on('asset_file.type', '=', AssetFileType.EncodedVideo)
              .on('asset_file.isEdited', '=', false),
          )
          .where('asset_file.path', '=', options.encodedVideoPath!),
      )
      .$if(!!options.originalPath, (qb) =>
        qb.where(sql`f_unaccent(${displayPathSql()})`, 'ilike', sql`'%' || f_unaccent(${options.originalPath}) || '%'`),
      )
      .$if(!!options.originalFileName, (qb) =>
        qb.where(
          sql`f_unaccent(asset."originalFileName")`,
          'ilike',
          sql`'%' || f_unaccent(${options.originalFileName}) || '%'`,
        ),
      )
      .$if(!!options.description, (qb) =>
        qb
          .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
          .where(
            sql`f_unaccent(asset_exif.description)`,
            'ilike',
            sql`'%' || f_unaccent(${options.description}) || '%'`,
          ),
      )
      .$if(!!options.ocr, (qb) =>
        qb.where(
          sql<SqlBool>`asset.id in (select ocr_search."assetId" from ocr_search where f_unaccent(ocr_search.text) %>> f_unaccent(${tokenizeForSearch(options.ocr!).join(' ')}) union all ${printBackTextMatches(tokenizeForSearch(options.ocr!).join(' '))})`,
        ),
      )
      .$if(!!options.imageEnrichment, (qb) => withImageEnrichmentFilter(qb, options.imageEnrichment!))
      .$if(!!options.type, (qb) => qb.where('asset.type', '=', options.type!))
      // FL-786: the viewer's own hearts, never an owner's on an item shared with the viewer
      .$if(options.isFavorite !== undefined, (qb) =>
        qb.where(
          options.viewingUserId
            ? sql<boolean>`(${favoriteFor(options.viewingUserId)}) = ${options.isFavorite!}`
            : sql<boolean>`asset."isFavorite" = ${options.isFavorite!}`,
        ),
      )
      .$if(options.isOffline !== undefined, (qb) => qb.where('asset.isOffline', '=', options.isOffline!))
      .$if(options.isEncoded !== undefined, (qb) =>
        qb.where((eb) => {
          const exists = eb.exists((eb) =>
            eb
              .selectFrom('asset_file')
              .whereRef('assetId', '=', 'asset.id')
              .where('type', '=', AssetFileType.EncodedVideo),
          );
          return options.isEncoded ? exists : eb.not(exists);
        }),
      )
      .$if(options.isMotion !== undefined, (qb) =>
        qb.where('asset.livePhotoVideoId', options.isMotion ? 'is not' : 'is', null),
      )
      .$if(!!options.isNotInAlbum && (!options.albumIds || options.albumIds.length === 0), (qb) =>
        qb.where((eb) => eb.not(eb.exists((eb) => eb.selectFrom('album_asset').whereRef('assetId', '=', 'asset.id')))),
      )
      .$if(options.withStacked === false, (qb) => qb.where('asset.stackId', 'is', null))
      .$if(!!options.withExif, withExifInner)
      .$if(!!(options.withFaces || options.withPeople), (qb) =>
        qb.select(withFacesAndPeople({ viewingUserId: options.viewingUserId! })),
      )
      .$if(!options.withDeleted, (qb) => qb.where('asset.deletedAt', 'is', null))
  );
}
type AssetExpressionBuilder = ExpressionBuilder<DB, 'asset' | 'asset_exif'>;
const albumAssets = (eb: AssetExpressionBuilder) =>
  eb.selectFrom('album_asset').whereRef('album_asset.assetId', '=', 'asset.id');
const visibleFaces = (eb: AssetExpressionBuilder) =>
  eb
    .selectFrom('asset_face')
    .whereRef('asset_face.assetId', '=', 'asset.id')
    .where('asset_face.deletedAt', 'is', null)
    .where('asset_face.isVisible', '=', true);
const tagAssets = (eb: AssetExpressionBuilder) =>
  eb.selectFrom('tag_asset').whereRef('tag_asset.assetId', '=', 'asset.id');
// shared any/all/none mechanics; `matchesAll` only receives deduplicated multi-id lists,
// so its `count(distinct id) = ids.length` check stays satisfiable
export function idsPredicates<TB extends keyof DB>(
  eb: ExpressionBuilder<DB, TB>,
  { any, all, none }: IdsFilter = {},
  ops: {
    matchesAny: (ids: string[]) => Expression<SqlBool>;
    matchesAll: (ids: string[]) => Expression<SqlBool>;
  },
) {
  const predicates: Expression<SqlBool>[] = [];
  if (any) {
    predicates.push(ops.matchesAny(any));
  }
  if (all) {
    const ids = uniqueIds(all);
    predicates.push(ids.length === 1 ? ops.matchesAny(ids) : ops.matchesAll(ids));
  }
  if (none) {
    predicates.push(eb.not(ops.matchesAny(none)));
  }
  return predicates;
}
function albumIdsPredicates(eb: AssetExpressionBuilder, filter?: IdsFilter) {
  if (filter === undefined) {
    return [];
  }
  const matching = (ids: string[]) => albumAssets(eb).where('album_asset.albumId', '=', anyUuid(ids));
  return idsPredicates(eb, filter, {
    matchesAny: (ids) => eb.exists(matching(ids)),
    matchesAll: (ids) =>
      eb.exists(
        matching(ids)
          .select('album_asset.assetId')
          .groupBy('album_asset.assetId')
          .having((eb) => eb.fn.count('album_asset.albumId').distinct(), '=', ids.length),
      ),
  });
}
/**
 * FL-976: how many of the viewer's albums (owned or joined: the owner is an `album_user` row too) hold
 * the asset, deleted albums excluded. Correlated on `album_asset."assetId"` (album_asset_assetId_idx);
 * without a viewer (a shared link) no album counts.
 */
function albumCountPredicates(eb: AssetExpressionBuilder, filter: NumberFilter | undefined, viewerId?: string | null) {
  if (filter === undefined) {
    return [];
  }
  const count = viewerId
    ? sql<number>`${eb
        .selectFrom('album_asset')
        .innerJoin('album', 'album.id', 'album_asset.albumId')
        .innerJoin('album_user', (join) =>
          join.onRef('album_user.albumId', '=', 'album.id').on('album_user.userId', '=', viewerId),
        )
        .whereRef('album_asset.assetId', '=', 'asset.id')
        .where('album.deletedAt', 'is', null)
        .select((eb) => eb.fn.countAll().as('count'))}::double precision`
    : sql<number>`0::double precision`;
  return comparisonPredicates(eb, count, filter);
}
function albumSubtreeIdsPredicates(
  eb: AssetExpressionBuilder,
  filter: IdsFilter | undefined,
  viewerId?: string | null,
) {
  if (!filter) return [];
  const matching = (ids: string[]) =>
    albumAssets(eb)
      .innerJoin('album_closure', 'album_closure.id_descendant', 'album_asset.albumId')
      .innerJoin('album', 'album.id', 'album_asset.albumId')
      .innerJoin('album_user', 'album_user.albumId', 'album.id')
      .innerJoin('album as subtree_root', 'subtree_root.id', 'album_closure.id_ancestor')
      .innerJoin('album_user as subtree_root_member', 'subtree_root_member.albumId', 'subtree_root.id')
      .where('subtree_root.deletedAt', 'is', null)
      .where('subtree_root_member.userId', '=', viewerId ?? '')
      .where('album.deletedAt', 'is', null)
      .where('album_user.userId', '=', viewerId ?? '')
      .where('album_closure.id_ancestor', '=', anyUuid(ids));
  return idsPredicates(eb, filter, {
    matchesAny: (ids) => (viewerId ? eb.exists(matching(ids)) : eb.lit(false)),
    matchesAll: (ids) =>
      viewerId
        ? eb.exists(
            matching(ids)
              .select('album_asset.assetId')
              .groupBy('album_asset.assetId')
              .having((eb) => eb.fn.count('album_closure.id_ancestor').distinct(), '=', ids.length),
          )
        : eb.lit(false),
  });
}
function personIdsPredicates(eb: AssetExpressionBuilder, filter?: IdsFilter) {
  if (filter === undefined) {
    return [];
  }
  const matching = (ids: string[]) => visibleFaces(eb).where('asset_face.personGroupId', '=', anyUuid(ids));
  return idsPredicates(eb, filter, {
    matchesAny: (ids) => eb.exists(matching(ids)),
    matchesAll: (ids) =>
      eb.exists(
        matching(ids)
          .select('asset_face.assetId')
          .groupBy('asset_face.assetId')
          .having((eb) => eb.fn.count('asset_face.personGroupId').distinct(), '=', ids.length),
      ),
  });
}
/**
 * FL-874: items with a visible face of someone the viewer put in these categories. Categories are the viewer's own
 * (`person_category_member` is keyed by its owner), and a person group is shared across a cluster's accounts, so a
 * partner's photo of someone in the viewer's Family matches too. Without a viewer (a shared link) the positive
 * groups match nothing and `none` excludes nothing.
 */
function personCategoryIdsPredicates(
  eb: AssetExpressionBuilder,
  filter: IdsFilter | undefined,
  viewerId: string | null | undefined,
) {
  if (filter === undefined) {
    return [];
  }
  const matching = (ids: string[]) =>
    visibleFaces(eb)
      .innerJoin('person_category_member', 'person_category_member.personId', 'asset_face.personGroupId')
      .where('person_category_member.ownerId', '=', viewerId ?? '')
      .where('person_category_member.categoryId', '=', anyUuid(ids));
  return idsPredicates(eb, filter, {
    matchesAny: (ids) => (viewerId ? eb.exists(matching(ids)) : eb.lit(false)),
    matchesAll: (ids) =>
      viewerId
        ? eb.exists(
            matching(ids)
              .select('asset_face.assetId')
              .groupBy('asset_face.assetId')
              .having((eb) => eb.fn.count('person_category_member.categoryId').distinct(), '=', ids.length),
          )
        : eb.lit(false),
  });
}
/**
 * FL-58: `petIds` reads the owner's durable decisions only — `confirmed` observations of the viewer's
 * own pets (see `hasPets`). Without a viewer the positive groups match nothing and `none` excludes
 * nothing, so a missing owner can never widen a result.
 */
const confirmedPetObservations = (eb: AssetExpressionBuilder, ownerId: string | undefined) =>
  eb
    .selectFrom('pet_observation')
    .innerJoin('pet', 'pet.id', 'pet_observation.petId')
    .whereRef('pet_observation.assetId', '=', 'asset.id')
    .where('pet_observation.state', '=', PetObservationState.Confirmed)
    .where((eb) => (ownerId ? eb('pet.ownerId', '=', ownerId) : eb.lit(false)));
function petIdsPredicates(eb: AssetExpressionBuilder, filter: IdsFilter | undefined, ownerId: string | undefined) {
  if (filter === undefined) {
    return [];
  }
  const matching = (ids: string[]) =>
    confirmedPetObservations(eb, ownerId).where('pet_observation.petId', '=', anyUuid(ids));
  return idsPredicates(eb, filter, {
    matchesAny: (ids) => eb.exists(matching(ids)),
    matchesAll: (ids) =>
      eb.exists(
        matching(ids)
          .select('pet_observation.assetId')
          .groupBy('pet_observation.assetId')
          .having((eb) => eb.fn.count('pet_observation.petId').distinct(), '=', ids.length),
      ),
  });
}
/**
 * FL-949: items taken inside the viewer's named places: the photo's own coordinates against each place's circle,
 * measured as `namedPlaceAt` measures it. Places are the viewer's own, so a partner's photo taken at the viewer's
 * "Home" matches and the partner's own places never do. Without a viewer (a shared link) the positive groups match
 * nothing and `none` excludes nothing.
 */
function namedPlaceIdsPredicates(
  eb: AssetExpressionBuilder,
  filter: IdsFilter | undefined,
  viewerId: string | null | undefined,
) {
  if (filter === undefined) {
    return [];
  }
  const matching = (ids: string[]) =>
    eb
      .selectFrom('user_place')
      .where('user_place.ownerId', '=', viewerId ?? '')
      .where('user_place.id', '=', anyUuid(ids))
      .where(
        sql<SqlBool>`earth_box(ll_to_earth_public(user_place.latitude, user_place.longitude), user_place."radiusMeters")
          @> ll_to_earth_public(asset_exif.latitude, asset_exif.longitude)`,
      )
      .where(
        sql<SqlBool>`earth_distance(
          ll_to_earth_public(user_place.latitude, user_place.longitude),
          ll_to_earth_public(asset_exif.latitude, asset_exif.longitude)) <= user_place."radiusMeters"`,
      );
  return idsPredicates(eb, filter, {
    matchesAny: (ids) => (viewerId ? eb.exists(matching(ids).select('user_place.id')) : eb.lit(false)),
    matchesAll: (ids) =>
      viewerId
        ? eb(
            matching(ids).select((eb) => eb.fn.count('user_place.id').distinct().as('count')),
            '=',
            ids.length,
          )
        : eb.lit(false),
  });
}
/**
 * Build landmark inclusion and exclusion filters against live, eligible matches. Both searches
 * revalidate inferred evidence instead of trusting stored associations that may have gone stale.
 */
function landmarkIdsPredicates(eb: AssetExpressionBuilder, filter?: LandmarkIdsFilter) {
  if (filter === undefined) {
    return [];
  }
  const { any, none } = filter;
  if (any === undefined && none === undefined) {
    return [];
  }
  const at = (ids: string[]) =>
    eb.exists(
      eb
        .selectFrom('asset_landmark')
        .whereRef('asset_landmark.assetId', '=', 'asset.id')
        .where(validLandmarkMatch())
        .where('asset_landmark.landmarkId', 'in', ids),
    );
  return [...(any ? [at(any)] : []), ...(none ? [eb.not(at(none))] : [])];
}
/** FL-1284: capture kinds by array overlap (any), containment (all) and no overlap (none); GIN-indexed */
function mediaKindsPredicates(filter?: MediaKindsFilter): Expression<SqlBool>[] {
  if (filter === undefined) {
    return [];
  }
  const kinds = (values: string[]) => sql`${values}::character varying[]`;
  return [
    ...(filter.any ? [sql<SqlBool>`"asset_exif"."mediaKinds" && ${kinds(filter.any)}`] : []),
    ...(filter.all ? [sql<SqlBool>`"asset_exif"."mediaKinds" @> ${kinds(filter.all)}`] : []),
    ...(filter.none ? [sql<SqlBool>`not coalesce("asset_exif"."mediaKinds" && ${kinds(filter.none)}, false)`] : []),
  ];
}
function tagIdsPredicates(eb: AssetExpressionBuilder, filter?: IdsFilter) {
  if (filter === undefined) {
    return [];
  }
  const matching = (ids: string[]) =>
    tagAssets(eb)
      .innerJoin('tag_closure', 'tag_asset.tagId', 'tag_closure.id_descendant')
      .where('tag_closure.id_ancestor', '=', anyUuid(ids));
  return idsPredicates(eb, filter, {
    matchesAny: (ids) => eb.exists(matching(ids)),
    matchesAll: (ids) =>
      eb.exists(
        matching(ids)
          .select('tag_asset.assetId')
          .groupBy('tag_asset.assetId')
          .having((eb) => eb.fn.count('tag_closure.id_ancestor').distinct(), '=', ids.length),
      ),
  });
}
type CaptureDateColumn = 'asset.fileCreatedAt' | 'asset.localDateTime';
/**
 * FL-936: a photo dated to a year or a decade counts as taken throughout it. Its stored date is the day that
 * period starts, so an upper bound needs nothing, and "from `from` on" also matches a period that began before
 * `from` and has not ended by then. Photos with an exact date keep the plain comparison; the second arm reads
 * only the ten years before `from`, so it is a range on the same date index.
 */
export function takenFrom(column: CaptureDateColumn, from: Date, strict = false) {
  const date = sql.ref(column);
  const earliest = new Date(from);
  earliest.setUTCFullYear(earliest.getUTCFullYear() - 10);
  // API dates stop at the millisecond: "after" a period's last millisecond is already past its end
  const periodEndsAfter = strict ? new Date(from.getTime() + 1) : from;
  return sql<SqlBool>`(${date} ${strict ? sql`>` : sql`>=`} ${from} or (
    asset."dateAccuracy" is not null and ${date} > ${earliest}
    and ${date} + case asset."dateAccuracy" when 'decade' then interval '10 years' else interval '1 year' end > ${periodEndsAfter}
  ))`;
}
type ComparisonFilter<T> = {
  eq?: T | null;
  ne?: T | null;
  lt?: T;
  lte?: T;
  gt?: T;
  gte?: T;
  in?: T[];
  notIn?: T[];
};
// one operator dispatch for every filter shape; the DTO schemas constrain which
// operators (and null literals) each filter can actually carry
export function comparisonPredicates<TB extends keyof DB, RE extends ReferenceExpression<DB, TB>>(
  eb: ExpressionBuilder<DB, TB>,
  column: RE,
  filter?: ComparisonFilter<OperandValueExpression<DB, TB, RE>>,
) {
  if (filter === undefined) {
    return [];
  }
  const predicates: Expression<SqlBool>[] = [];
  if (filter.eq !== undefined) {
    predicates.push(filter.eq === null ? eb(column, 'is', null) : eb(column, '=', filter.eq));
  }
  if (filter.ne !== undefined) {
    predicates.push(filter.ne === null ? eb(column, 'is not', null) : eb(column, '!=', filter.ne));
  }
  if (filter.lt !== undefined) {
    predicates.push(eb(column, '<', filter.lt));
  }
  if (filter.lte !== undefined) {
    predicates.push(eb(column, '<=', filter.lte));
  }
  if (filter.gt !== undefined) {
    predicates.push(eb(column, '>', filter.gt));
  }
  if (filter.gte !== undefined) {
    predicates.push(eb(column, '>=', filter.gte));
  }
  if (filter.in !== undefined) {
    predicates.push(eb(column, 'in', filter.in));
  }
  if (filter.notIn !== undefined) {
    predicates.push(eb(column, 'not in', filter.notIn));
  }
  return predicates;
}
/** A LIKE metacharacter (backslash, percent, underscore), and the same character escaped with a backslash. */
const LIKE_METACHARACTER = String.raw`([\\%_])`;
const ESCAPED_METACHARACTER = String.raw`\\\1`;
/**
 * FL-1452: the filter's text as a LIKE pattern that matches it as written. Escaped after accent folding,
 * which can turn a full-width `＿` or `％` into a wildcard: a folder `/photos/Trip_1/` never matches `TripA1`.
 */
const likeLiteral = (value: string) =>
  sql`regexp_replace(f_unaccent(${value}), ${LIKE_METACHARACTER}, ${ESCAPED_METACHARACTER}, 'g')`;

type StringColumn =
  | 'asset_exif.city'
  | 'asset_exif.state'
  | 'asset_exif.country'
  | 'asset_exif.make'
  | 'asset_exif.model'
  | 'asset_exif.lensModel'
  | 'asset_exif.description'
  | 'asset_exif.title'
  | 'asset_exif.artist'
  | 'asset.originalFileName'
  | 'asset.originalPath';
function stringPatternPredicates(eb: AssetExpressionBuilder, column: StringColumn, filter?: StringPatternFilter) {
  if (filter === undefined) {
    return [];
  }
  // FL-417: path search follows the photo's own path, never the folder a shared file is kept in
  const ref = column === 'asset.originalPath' ? displayPathSql() : sql.ref(column);
  const predicates = comparisonPredicates(eb, ref, filter);
  // FL-1452: the text is matched as written: a folder `/photos/Trip_1/` must not also match `TripA1`
  if (filter.like !== undefined) {
    predicates.push(sql<SqlBool>`f_unaccent(${ref}) ilike ('%' || ${likeLiteral(filter.like)} || '%')`);
  }
  if (filter.notLike !== undefined) {
    // FL-49: "does not contain" keeps items with no value at all (a photo without a lens does not contain
    // "24-70"), as the search palette's -camera: and -lens: do in the design reference (search.mjs)
    predicates.push(
      sql<SqlBool>`(${ref} is null or f_unaccent(${ref}) not ilike ('%' || ${likeLiteral(filter.notLike)} || '%'))`,
    );
  }
  if (filter.startsWith !== undefined) {
    predicates.push(sql<SqlBool>`f_unaccent(${ref}) ilike (${likeLiteral(filter.startsWith)} || '%')`);
  }
  if (filter.endsWith !== undefined) {
    predicates.push(sql<SqlBool>`f_unaccent(${ref}) ilike ('%' || ${likeLiteral(filter.endsWith)})`);
  }
  return predicates;
}
function checksumPredicates(eb: AssetExpressionBuilder, filter?: StringFilter) {
  if (filter === undefined) {
    return [];
  }
  return comparisonPredicates(eb, 'asset.checksum', {
    eq: filter.eq === undefined ? undefined : fromChecksum(filter.eq),
    ne: filter.ne === undefined ? undefined : fromChecksum(filter.ne),
    in: filter.in?.map((checksum) => fromChecksum(checksum)),
    notIn: filter.notIn?.map((checksum) => fromChecksum(checksum)),
  });
}
const encodedVideoFiles = (eb: AssetExpressionBuilder) =>
  eb
    .selectFrom('asset_file')
    .whereRef('asset_file.assetId', '=', 'asset.id')
    .where('asset_file.type', '=', AssetFileType.EncodedVideo);
function existsPredicates(
  eb: AssetExpressionBuilder,
  filter:
    | {
        eq: boolean;
      }
    | undefined,
  subquery: (builder: AssetExpressionBuilder) => Expression<unknown>,
): Expression<SqlBool>[] {
  if (!filter) {
    return [];
  }
  const exists = eb.exists(subquery(eb));
  return [filter.eq ? exists : eb.not(exists)];
}
/**
 * A visibility condition as the caller means it (FL-34): `locked` is the lock record, and any other
 * value is that stored visibility on an asset that is not locked (`visibilityIs`) — or, with
 * `revealOwnerId` (the viewer, elevated), one of that owner's own revealed locks (FL-195).
 */
function visibilityPredicates(
  filter: ComparisonFilter<AssetVisibility> = {},
  revealOwnerId?: string,
): Expression<SqlBool>[] {
  const predicates: Expression<SqlBool>[] = [];
  if (filter.eq !== undefined && filter.eq !== null) {
    predicates.push(visibilityIs(filter.eq, 'asset', revealOwnerId));
  }
  if (filter.ne !== undefined && filter.ne !== null) {
    predicates.push(sql<SqlBool>`not ${visibilityIs(filter.ne, 'asset', revealOwnerId)}`);
  }
  if (filter.in !== undefined) {
    predicates.push(visibilityIn(filter.in, 'asset', revealOwnerId));
  }
  if (filter.notIn !== undefined) {
    predicates.push(sql<SqlBool>`not ${visibilityIn(filter.notIn, 'asset', revealOwnerId)}`);
  }
  return predicates;
}
/**
 * FL-349: a panorama is a still whose projection (GPano `ProjectionType`, stored upper-cased) is
 * equirectangular or cylindrical, or an Insta360 `.insp` file — the reading `isPanorama` in
 * `src/utils/asset.util.ts` uses for the 360° viewer, widened to cylindrical sweeps.
 */
export const isPanoramaAsset = sql<SqlBool>`(
  "asset"."type" = ${sql.lit(AssetType.Image)}
  and (
    coalesce("asset_exif"."projectionType", '') in ('EQUIRECTANGULAR', 'CYLINDRICAL')
    or lower("asset"."originalFileName") like '%.insp'
    -- FL-1284: what the file's own metadata says (iPhone panorama code, very wide stills, Pixel)
    or coalesce("asset_exif"."mediaKinds" && '{panorama,spherical}'::character varying[], false)
  )
)`;
/** FL-349: how screenshots are named, matched case-insensitively anywhere in the file name. */
const SCREENSHOT_FILE_NAME_PATTERN =
  'screen[ _-]?shot|screen[ _-]?capture|bildschirmfoto|captura de pantalla|capture d.[ée]cran|schermafbeelding|schermata|スクリーンショット|屏幕截图|截屏|스크린샷';
/**
 * FL-349: a screenshot is a still named the way phones and computers name screenshots (Android
 * `Screenshot_…`, macOS and Windows `Screenshot …` / `Screen Shot …`, and the common localised names),
 * or a PNG that carries no camera make and no camera model, which is how iOS saves them (as
 * `IMG_….PNG`). FL-1284: the metadata scan also reads the iOS "Screenshot" user comment into
 * `mediaKinds`, which files scanned before that change lack; the name and PNG signals cover those.
 */
export const isScreenshotAsset = sql<SqlBool>`(
  "asset"."type" = ${sql.lit(AssetType.Image)}
  and (
    "asset"."originalFileName" ~* ${SCREENSHOT_FILE_NAME_PATTERN}
    -- FL-1284: the iOS "Screenshot" user comment, read by the metadata scan
    or coalesce("asset_exif"."mediaKinds" && '{screenshot}'::character varying[], false)
    or (
      lower("asset"."originalFileName") like '%.png'
      and nullif("asset_exif"."make", '') is null
      and nullif("asset_exif"."model", '') is null
    )
  )
)`;
function boolPredicates(filter: { eq: boolean } | undefined, predicate: Expression<SqlBool>): Expression<SqlBool>[] {
  if (!filter) {
    return [];
  }
  return [filter.eq ? predicate : sql<SqlBool>`not coalesce(${predicate}, false)`];
}
/** A capture date filter, whose lower bounds also reach a year or decade still running then (`takenFrom`). */
function captureDatePredicates(eb: AssetExpressionBuilder, column: CaptureDateColumn, filter?: DateFilter) {
  if (filter === undefined) {
    return [];
  }
  const { gt, gte, ...rest } = filter;
  return [
    ...comparisonPredicates(eb, column, rest),
    ...(gt === undefined ? [] : [takenFrom(column, gt, true)]),
    ...(gte === undefined ? [] : [takenFrom(column, gte)]),
  ];
}
// predicates are collected as expressions rather than chained `where` calls so the same
// helpers can build each `or` branch, which must compose into eb.and/eb.or
function branchPredicates(
  eb: AssetExpressionBuilder,
  branch: SearchFilterBranch,
  viewerId: string | undefined,
  revealOwnerId?: string,
  privateViewerId: string | null | undefined = viewerId,
  paletteViewerId: string | null | undefined = privateViewerId,
): Expression<SqlBool>[] {
  const { encodedVideoPath } = branch;
  return [
    ...(branch.text
      ? [
          eb.or(
            [
              { originalFileName: { like: branch.text.contains } },
              { description: { like: branch.text.contains } },
              { originalPath: { like: branch.text.contains } },
              { ocr: { matches: branch.text.contains } },
            ].flatMap((condition) =>
              branchPredicates(eb, condition, viewerId, revealOwnerId, privateViewerId, paletteViewerId),
            ),
          ),
        ]
      : []),
    ...comparisonPredicates(eb, 'asset.id', branch.id),
    ...comparisonPredicates(eb, 'asset.libraryId', branch.libraryId),
    ...comparisonPredicates(eb, 'asset.type', branch.type),
    ...visibilityPredicates(branch.visibility, revealOwnerId),
    // FL-786: the viewer's own hearts, never an owner's on an item shared with the viewer
    ...(branch.isFavorite
      ? [
          viewerId
            ? sql<boolean>`(${favoriteFor(viewerId)}) = ${branch.isFavorite.eq}`
            : eb('asset.isFavorite', '=', branch.isFavorite.eq),
        ]
      : []),
    ...(branch.isOffline ? [eb('asset.isOffline', '=', branch.isOffline.eq)] : []),
    ...(branch.isMotion ? [eb('asset.livePhotoVideoId', branch.isMotion.eq ? 'is not' : 'is', null)] : []),
    ...existsPredicates(eb, branch.isEncoded, encodedVideoFiles),
    ...existsPredicates(eb, branch.hasAlbums, albumAssets),
    ...existsPredicates(eb, branch.hasPeople, visibleFaces),
    ...existsPredicates(eb, branch.hasTags, tagAssets),
    ...boolPredicates(branch.isPanorama, isPanoramaAsset),
    ...boolPredicates(branch.isScreenshot, isScreenshotAsset),
    ...comparisonPredicates(eb, 'asset_exif.city', branch.city),
    ...comparisonPredicates(eb, 'asset_exif.state', branch.state),
    ...comparisonPredicates(eb, 'asset_exif.country', branch.country),
    ...stringPatternPredicates(eb, 'asset_exif.make', branch.make),
    ...stringPatternPredicates(eb, 'asset_exif.model', branch.model),
    ...stringPatternPredicates(eb, 'asset_exif.lensModel', branch.lensModel),
    ...stringPatternPredicates(eb, 'asset_exif.description', branch.description),
    ...stringPatternPredicates(eb, 'asset_exif.title', branch.title),
    ...stringPatternPredicates(eb, 'asset_exif.artist', branch.artist),
    ...stringPatternPredicates(eb, 'asset.originalFileName', branch.originalFileName),
    ...stringPatternPredicates(eb, 'asset.originalPath', branch.originalPath),
    ...(branch.ocr
      ? [
          eb.or([
            eb.exists(
              eb
                .selectFrom('ocr_search')
                .whereRef('ocr_search.assetId', '=', 'asset.id')
                .where(
                  sql<SqlBool>`f_unaccent(ocr_search.text) %>> f_unaccent(${tokenizeForSearch(branch.ocr.matches).join(' ')})`,
                ),
            ),
            eb.exists(
              eb
                .selectFrom('asset_print_back')
                .whereRef('asset_print_back.frontAssetId', '=', 'asset.id')
                .where(
                  sql<SqlBool>`f_unaccent(asset_print_back."searchText") %>> f_unaccent(${tokenizeForSearch(branch.ocr.matches).join(' ')})`,
                ),
            ),
          ]),
        ]
      : []),
    ...comparisonPredicates(eb, 'asset_exif.rating', branch.rating),
    ...comparisonPredicates(eb, 'asset_exif.fileSizeInByte', branch.fileSizeInBytes),
    ...comparisonPredicates(eb, 'asset_exif.exifImageWidth', branch.width),
    ...comparisonPredicates(eb, 'asset_exif.exifImageHeight', branch.height),
    ...comparisonPredicates(
      eb,
      sql<number | null>`asset_exif."exifImageWidth"::double precision / nullif(asset_exif."exifImageHeight", 0)`,
      branch.aspectRatio,
    ),
    ...comparisonPredicates(eb, 'asset.duration', branch.durationMs),
    ...comparisonPredicates(
      eb,
      sql<
        number | null
      >`(select score."technicalScore" from asset_best_photo_score as score where score."assetId" = asset.id)`,
      branch.technicalScore,
    ),
    ...captureDatePredicates(eb, 'asset.fileCreatedAt', branch.takenAt),
    ...captureDatePredicates(eb, 'asset.localDateTime', branch.localDateTime),
    // FL-936: the local date is in the decade; a year or decade is stored as the day it starts, so it is too
    ...(branch.takenDecade
      ? [
          eb.and([
            eb('asset.localDateTime', '>=', new Date(Date.UTC(branch.takenDecade.eq, 0, 1))),
            eb('asset.localDateTime', '<', new Date(Date.UTC(branch.takenDecade.eq + 10, 0, 1))),
          ]),
        ]
      : []),
    ...comparisonPredicates(eb, 'asset.createdAt', branch.createdAt),
    ...comparisonPredicates(eb, 'asset.updatedAt', branch.updatedAt),
    ...comparisonPredicates(eb, 'asset.deletedAt', branch.trashedAt),
    ...albumIdsPredicates(eb, branch.albumIds),
    ...albumCountPredicates(eb, branch.albumCount, privateViewerId),
    ...albumSubtreeIdsPredicates(eb, branch.albumSubtreeIds, privateViewerId),
    ...(branch.source ? [assetSourcePredicate(branch.source.contains, privateViewerId)] : []),
    ...(branch.color ? [assetColorPredicate(branch.color, paletteViewerId)] : []),
    ...(branch.hasTransparency ? [assetTransparencyPredicate(branch.hasTransparency.eq, paletteViewerId)] : []),
    ...personIdsPredicates(eb, branch.personIds),
    ...personCategoryIdsPredicates(eb, branch.personCategoryIds, privateViewerId),
    ...petIdsPredicates(eb, branch.petIds, viewerId),
    ...tagIdsPredicates(eb, branch.tagIds),
    ...landmarkIdsPredicates(eb, branch.landmarkIds),
    ...namedPlaceIdsPredicates(eb, branch.namedPlaceIds, privateViewerId),
    ...mediaKindsPredicates(branch.mediaKinds),
    ...checksumPredicates(eb, branch.checksum),
    ...(encodedVideoPath
      ? [
          eb.exists(
            encodedVideoFiles(eb)
              .where('asset_file.isEdited', '=', false)
              .where((eb) => eb.and(comparisonPredicates(eb, 'asset_file.path', encodedVideoPath))),
          ),
        ]
      : []),
  ];
}
/**
 * A structured search filter as one condition: its top-level conditions and, when it has `or`
 * branches, any one of them. `branchScope` adds conditions to each branch (search's per-branch
 * ownership). FL-425: the timeline narrows what it may already show by exactly what a search matches.
 */
export function searchFilterPredicate(
  eb: AssetExpressionBuilder,
  filter: SearchFilter,
  viewerId: string | undefined,
  revealOwnerId?: string,
  branchScope?: (branch: SearchFilterBranch) => Expression<SqlBool>[],
  privacy: { privateViewerId?: string | null; paletteViewerId?: string | null } = {},
): Expression<SqlBool> {
  const privateViewerId = privacy.privateViewerId === undefined ? viewerId : privacy.privateViewerId;
  const paletteViewerId = privacy.paletteViewerId === undefined ? privateViewerId : privacy.paletteViewerId;
  const predicates = branchPredicates(eb, filter, viewerId, revealOwnerId, privateViewerId, paletteViewerId);
  const branches = filter.or ?? [];
  if (branches.length > 0) {
    predicates.push(
      eb.or(
        branches.map((branch) =>
          eb.and([
            ...branchPredicates(eb, branch, viewerId, revealOwnerId, privateViewerId, paletteViewerId),
            ...(branchScope?.(branch) ?? []),
          ]),
        ),
      ),
    );
  }
  return predicates.length > 0 ? eb.and(predicates) : eb.lit(true);
}
// ordering is deliberately left to the caller so aggregate-only consumers (counts, stats)
// can compose the same filters without stripping an order by
export function searchAssetBuilder(kysely: Kysely<DB>, options: AssetSearchBuilderV3Options, scope?: AssetSearchScope) {
  scope ??= {
    userIds: options.userIds ?? [],
    lockedOwnerId: options.userIds?.[0] ?? '',
    viewingUserId: options.viewingUserId,
  };
  const filter = options.filter ?? {};
  const branches = filter.or ?? [];
  // FL-58: whose pets a `petIds` condition may name. The service scope always carries the caller.
  const viewerId = scope.viewingUserId ?? (scope.lockedOwnerId || undefined);
  const ownershipPredicate = (eb: AssetExpressionBuilder) =>
    viewerId
      ? eb.and([eb('asset.ownerId', '=', anyUuid(scope.userIds)), partnerSearchable(eb, viewerId)])
      : eb('asset.ownerId', '=', anyUuid(scope.userIds));
  // search universe: own+partner assets unless album-confined, which searches the albums instead;
  // ownership lands nowhere (top level confined), per unconfined branch, or hoisted globally
  const topConfined = isAlbumConfined(filter);
  const libraryScope = options.libraryScope ?? filter.libraryScope;
  const anyBranchConfined = branches.some((branch) => isAlbumConfined(branch));
  const scopePerBranch = !topConfined && anyBranchConfined;
  const scopeGlobally = !topConfined && !anyBranchConfined;
  return (
    kysely
      .withPlugin(joinDeduplicationPlugin)
      .selectFrom('asset')
      .$if(!!libraryScope || scopeGlobally, (qb) =>
        qb.where(libraryScopePredicate(libraryScope ?? LibraryScope.Personal)),
      )
      // postgres eliminates the left join when no exif column is referenced, so unused joins are free
      .leftJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
      .$call((qb) => withHiddenContentFilter(qb, options))
      .$if(!!options.imageEnrichment, (qb) => withImageEnrichmentFilter(qb, options.imageEnrichment!))
      .$if(!!options.withExif, (qb) => qb.select(selectExifInfo))
      .$if(scopeGlobally, (qb) => qb.where(ownershipPredicate))
      .where(notLockedOrOwnedBy(scope.lockedOwnerId || undefined, 'asset'))
      .$if(!!scope.sharedLink, (qb) => qb.where('asset.deletedAt', 'is', null))
      .$if(!scope.sharedLink && !!viewerId, (qb) => qb.where((eb) => othersNotTrashed(eb, viewerId!)))
      // FL-446: an album-confined search reaches other people's items; one matching its owner's Locked
      // rules is never among them (partners receive it as a locked copy, nobody else at all)
      .$if(!scopeGlobally, (qb) => qb.where(sql<boolean>`not ${hiddenFromOthers(viewerId, 'asset')}`))
      .$if(!!scope.lockedMotion, (qb) =>
        qb.where((eb) => eb.not(isMotionOfLockedStill(eb, scope.lockedMotion!.lockedOwnerId))),
      )
      .where(sql<SqlBool>`not ${isPrintBack('asset')}`)
      .$if(!!(options.withFaces || options.withPeople), (qb) =>
        qb.select(withFacesAndPeople({ viewingUserId: scope.viewingUserId! })),
      )
      .$if(options.withStacked === false, (qb) => qb.where('asset.stackId', 'is', null))
      .where((eb) =>
        searchFilterPredicate(
          eb,
          filter,
          viewerId,
          options.revealLockedOwnerId,
          (branch) =>
            scopePerBranch && !isAlbumConfined(branch)
              ? [ownershipPredicate(eb), ...(!libraryScope ? [libraryScopePredicate(LibraryScope.Personal)] : [])]
              : [],
          { privateViewerId: scope.sharedLink ? null : viewerId },
        ),
      )
  );
}
const searchOrderColumns = {
  [SearchOrderField.FileCreatedAt]: { column: 'asset.fileCreatedAt', nullable: false },
  [SearchOrderField.LocalDateTime]: { column: 'asset.localDateTime', nullable: false },
  [SearchOrderField.FileSizeInBytes]: { column: 'asset_exif.fileSizeInByte', nullable: true },
  [SearchOrderField.Rating]: { column: 'asset_exif.rating', nullable: true },
} as const;
export function withSearchOrder(qb: ReturnType<typeof searchAssetBuilder>, order?: SearchOrder) {
  const { field, direction } = order ?? DEFAULT_SEARCH_ORDER;
  const { column, nullable } = searchOrderColumns[field];
  return (
    qb
      .orderBy(column, (ob) => {
        const ordered = direction === AssetOrder.Asc ? ob.asc() : ob.desc();
        // nulls last: assets without an asset_exif row would otherwise lead descending results
        return nullable ? ordered.nullsLast() : ordered;
      })
      // id tie-break for deterministic pagination
      .orderBy('asset.id', direction)
  );
}
const scopeExample: AssetSearchScope = { userIds: [DummyValue.UUID], lockedOwnerId: DummyValue.UUID };
export const searchMetadataV3Examples: GenerateSqlQueries[] = [
  { name: 'baseline', params: [{ take: 100 }, {}, scopeExample] },
  {
    name: 'or-mixed-scope',
    params: [
      { take: 100 },
      {
        filter: { or: [{ albumIds: { any: [DummyValue.UUID] } }, { city: { eq: DummyValue.STRING } }] },
      },
      scopeExample,
    ],
  },
  {
    name: 'or-exif-only',
    params: [
      { take: 100 },
      {
        filter: { or: [{ city: { eq: DummyValue.STRING } }] },
      },
      scopeExample,
    ],
  },
  {
    name: 'string-eq-null',
    params: [{ take: 100 }, { filter: { city: { eq: null } } }, scopeExample],
  },
  {
    name: 'string-pattern-like',
    params: [
      { take: 100 },
      {
        filter: { description: { like: DummyValue.STRING } },
      },
      scopeExample,
    ],
  },
  {
    name: 'string-pattern-notLike',
    params: [
      { take: 100 },
      {
        filter: { description: { notLike: DummyValue.STRING } },
      },
      scopeExample,
    ],
  },
  {
    name: 'string-pattern-startsWith',
    params: [
      { take: 100 },
      {
        filter: { originalFileName: { startsWith: DummyValue.STRING } },
      },
      scopeExample,
    ],
  },
  {
    name: 'string-pattern-camera',
    params: [{ take: 100 }, { filter: { make: { like: DummyValue.STRING } } }, scopeExample],
  },
  {
    name: 'string-similarity-ocr',
    params: [{ take: 100 }, { filter: { ocr: { matches: DummyValue.STRING } } }, scopeExample],
  },
  {
    name: 'ids-any',
    params: [{ take: 100 }, { filter: { albumIds: { any: [DummyValue.UUID] } } }, scopeExample],
  },
  {
    name: 'ids-all',
    params: [
      { take: 100 },
      {
        filter: { personIds: { all: [DummyValue.UUID, DummyValue.UUID_1] } },
      },
      scopeExample,
    ],
  },
  {
    name: 'ids-all-single',
    params: [{ take: 100 }, { filter: { albumIds: { all: [DummyValue.UUID] } } }, scopeExample],
  },
  {
    name: 'ids-none',
    params: [{ take: 100 }, { filter: { tagIds: { none: [DummyValue.UUID] } } }, scopeExample],
  },
  {
    name: 'ids-tags-all',
    params: [
      { take: 100 },
      {
        filter: { tagIds: { all: [DummyValue.UUID, DummyValue.UUID_1] } },
      },
      scopeExample,
    ],
  },
  {
    name: 'ids-pets-any',
    params: [{ take: 100 }, { filter: { petIds: { any: [DummyValue.UUID] } } }, scopeExample],
  },
  {
    name: 'ids-pets-all',
    params: [
      { take: 100 },
      {
        filter: { petIds: { all: [DummyValue.UUID, DummyValue.UUID_1] } },
      },
      scopeExample,
    ],
  },
  {
    name: 'has-albums-false',
    params: [{ take: 100 }, { filter: { hasAlbums: { eq: false } } }, scopeExample],
  },
  {
    name: 'is-encoded',
    params: [{ take: 100 }, { filter: { isEncoded: { eq: true } } }, scopeExample],
  },
  {
    name: 'number-range',
    params: [
      { take: 100 },
      {
        filter: { fileSizeInBytes: { gte: 100, lte: 1000 } },
      },
      scopeExample,
    ],
  },
  {
    name: 'date-eq',
    params: [{ take: 100 }, { filter: { takenAt: { eq: DummyValue.DATE } } }, scopeExample],
  },
  {
    name: 'date-range',
    params: [
      { take: 100 },
      {
        filter: { takenAt: { gte: DummyValue.DATE, lt: DummyValue.DATE } },
      },
      scopeExample,
    ],
  },
  {
    name: 'local-date-range',
    params: [
      { take: 100 },
      {
        filter: { localDateTime: { gte: DummyValue.DATE, lt: DummyValue.DATE } },
      },
      scopeExample,
    ],
  },
  {
    name: 'order-fileSize-noExif',
    params: [
      { take: 100 },
      {
        order: { field: SearchOrderField.FileSizeInBytes, direction: AssetOrder.Desc },
        withExif: false,
      },
      scopeExample,
    ],
  },
  {
    name: 'order-rating-withExif',
    params: [
      { take: 100 },
      {
        order: { field: SearchOrderField.Rating, direction: AssetOrder.Asc },
        withExif: true,
      },
      scopeExample,
    ],
  },
  {
    name: 'or-branches',
    params: [
      { take: 100 },
      {
        filter: {
          or: [{ isFavorite: { eq: true } }, { personIds: { any: [DummyValue.UUID] } }],
        },
      },
      scopeExample,
    ],
  },
  {
    name: 'or-with-top-level',
    params: [
      { take: 100 },
      {
        filter: {
          takenAt: { gte: DummyValue.DATE, lt: DummyValue.DATE },
          or: [{ isFavorite: { eq: true } }, { albumIds: { any: [DummyValue.UUID] } }],
        },
      },
      scopeExample,
    ],
  },
  {
    name: 'cursor-offset',
    params: [{ take: 100, skip: 100 }, { filter: { isFavorite: { eq: true } } }, scopeExample],
  },
];
export const searchRandomV3Examples: GenerateSqlQueries[] = [
  { name: 'baseline', params: [100, {}, scopeExample] },
  {
    name: 'with-filter',
    params: [100, { filter: { isFavorite: { eq: true } } }, scopeExample],
  },
];
export const searchSmartV3Examples: GenerateSqlQueries[] = [
  {
    name: 'baseline',
    params: [{ take: 100 }, { embedding: DummyValue.VECTOR }, scopeExample],
  },
  {
    name: 'with-filter',
    params: [
      { take: 100 },
      {
        embedding: DummyValue.VECTOR,
        filter: { takenAt: { gte: DummyValue.DATE, lt: DummyValue.DATE } },
      },
      scopeExample,
    ],
  },
  {
    name: 'cursor-offset',
    params: [{ take: 100, skip: 100 }, { embedding: DummyValue.VECTOR }, scopeExample],
  },
];
export const searchStatisticsV3Examples: GenerateSqlQueries[] = [
  { name: 'baseline', params: [{}, scopeExample] },
  {
    name: 'with-filter',
    params: [
      {
        filter: {
          takenAt: { gte: DummyValue.DATE, lt: DummyValue.DATE },
          fileSizeInBytes: { gte: 100 },
        },
      },
      scopeExample,
    ],
  },
  {
    name: 'with-or',
    params: [
      {
        filter: {
          or: [{ isFavorite: { eq: true } }, { hasAlbums: { eq: false } }],
        },
      },
      scopeExample,
    ],
  },
];
export type ReindexVectorIndexOptions = {
  indexName: string;
  lists?: number;
};
type VectorIndexQueryOptions = {
  table: string;
  vectorExtension: VectorExtension;
} & ReindexVectorIndexOptions;
export function vectorIndexQuery({ table, indexName }: VectorIndexQueryOptions): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(table) || !/^[a-z_][a-z0-9_]*$/.test(indexName))
    throw new Error('Invalid vector index identifier');
  return `CREATE INDEX IF NOT EXISTS "${indexName}" ON public."${table}" USING hnsw (embedding vector_cosine_ops) WITH (ef_construction = 128, m = 16)`;
}
export const updateLockedColumns = <
  T extends Record<string, unknown> & {
    lockedProperties?: LockableProperty[];
  },
>(
  exif: T,
) => {
  exif.lockedProperties = lockableProperties.filter((property) => Object.hasOwn(exif, property));
  return exif;
};
export const nsfwAssetIdExists = (assetId: Expression<unknown>) => sql<boolean>`exists (
  select 1 from public.asset as nsfw_asset
  where nsfw_asset.id = ${assetId} and nsfw_asset.is_nsfw = true
)`;
const nsfwAssetExists = (assetAlias = 'asset') => sql<boolean>`${sql.ref(`${assetAlias}.is_nsfw`)} is true`;
export function withNsfwAssets<O>(qb: SelectQueryBuilder<DB, any, O>, assetAlias = 'asset') {
  return qb.where(nsfwAssetExists(assetAlias));
}
export function withoutNsfwAssets<O>(qb: SelectQueryBuilder<DB, any, O>, assetAlias = 'asset') {
  return qb.where(sql<boolean>`not (${nsfwAssetExists(assetAlias)})`);
}
const nsfwOnlyFilter: HiddenContentFilter = {
  userId: '',
  includeNsfw: true,
  tagIds: [],
  personIds: [],
  petIds: [],
  scope: 'visible',
};
export const getHiddenContentFilter = (options?: HiddenContentQueryOptions): HiddenContentFilter | undefined => {
  return options?.onlyHiddenContent ?? options?.hiddenContent ?? (options?.excludeNsfw ? nsfwOnlyFilter : undefined);
};
const scopedToOwner = (filter: HiddenContentFilter, assetAlias: string) =>
  filter.scope === 'owned' ? sql<boolean>`${sql.ref(`${assetAlias}.ownerId`)} = ${asUuid(filter.userId)}` : sql`true`;
const maybeScopedToOwner = (
  filter: HiddenContentFilter,
  assetAlias: string,
  predicate: RawBuilder<boolean>,
): RawBuilder<boolean> =>
  filter.scope === 'owned'
    ? sql<boolean>`(${sql.ref(`${assetAlias}.ownerId`)} = ${asUuid(filter.userId)} and ${predicate})`
    : predicate;
const hiddenContentAssetPredicates = (filter: HiddenContentFilter, assetAlias = 'asset') => {
  const predicates: RawBuilder<boolean>[] = [];
  if (filter.includeNsfw) {
    predicates.push(nsfwAssetExists(assetAlias));
  }
  if (filter.tagIds.length > 0) {
    predicates.push(
      maybeScopedToOwner(
        filter,
        assetAlias,
        sql<boolean>`exists (
      select 1
      from tag_asset
      inner join tag_closure on tag_closure.id_descendant = tag_asset."tagId"
      where tag_asset."assetId" = ${sql.ref(`${assetAlias}.id`)}
        and tag_closure.id_ancestor = ${anyUuid(filter.tagIds)}
    )`,
      ),
    );
  }
  if (filter.personIds.length > 0) {
    predicates.push(
      maybeScopedToOwner(
        filter,
        assetAlias,
        sql<boolean>`exists (
      select 1
      from asset_face
      where asset_face."assetId" = ${sql.ref(`${assetAlias}.id`)}
        and asset_face."personGroupId" = ${anyUuid(filter.personIds)}
        and asset_face."deletedAt" is null
        and asset_face."isVisible" is true
    )`,
      ),
      // FL-1022: a person seen only by reading a video hides that video too
      maybeScopedToOwner(
        filter,
        assetAlias,
        sql<boolean>`exists (
      select 1
      from video_face
      where video_face."personGroupId" = ${anyUuid(filter.personIds)}
        and video_face."assetId" = ${sql.ref(`${assetAlias}.id`)}
    )`,
      ),
    );
  }
  if (filter.petIds.length > 0) {
    // FL-58: only the owner's own confirmed observations of their own pets; a rejected observation
    // or a model proposal (pet_detection/pet_candidate) never suppresses anything
    predicates.push(
      maybeScopedToOwner(
        filter,
        assetAlias,
        sql<boolean>`exists (
      select 1
      from pet_observation
      inner join pet on pet.id = pet_observation."petId"
      where pet_observation."assetId" = ${sql.ref(`${assetAlias}.id`)}
        and pet_observation."petId" = ${anyUuid(filter.petIds)}
        and pet_observation.state = ${PetObservationState.Confirmed}
        and pet."ownerId" = ${asUuid(filter.userId)}
    )`,
      ),
    );
  }
  return predicates;
};
const hiddenContentAssetExists = (filter: HiddenContentFilter, assetAlias = 'asset') => {
  const predicates = hiddenContentAssetPredicates(filter, assetAlias);
  return predicates.length === 0 ? sql<boolean>`false` : sql<boolean>`(${sql.join(predicates, sql` or `)})`;
};
const hiddenAssetIdExistsWhere = (assetId: Expression<unknown>, predicate: RawBuilder<boolean>) => sql<boolean>`exists (
    select 1
    from asset as hidden_content_asset
    where hidden_content_asset.id = ${assetId}
      and ${predicate}
  )`;
export const hiddenContentAssetIdExists = (assetId: Expression<unknown>, filter: HiddenContentFilter) =>
  hiddenAssetIdExistsWhere(assetId, hiddenContentAssetExists(filter, 'hidden_content_asset'));
export const hiddenContentBookmarkIdExists = (bookmarkId: Expression<unknown>, filter: HiddenContentFilter) =>
  filter.tagIds.length === 0
    ? sql<boolean>`false`
    : sql<boolean>`exists (
        select 1 from bookmark as hidden_content_bookmark
        where hidden_content_bookmark.id = ${bookmarkId}
          and ${scopedToOwner(filter, 'hidden_content_bookmark')}
          and exists (
            select 1 from bookmark_tag
            inner join tag_closure on tag_closure.id_descendant = bookmark_tag."tagId"
            where bookmark_tag."bookmarkId" = hidden_content_bookmark.id
              and tag_closure.id_ancestor = ${anyUuid(filter.tagIds)}
          )
      )`;
/** The ids one of the owner's Locked rules (`privacy.suppression.<key>`) names, read from `owner_rules`. */
const ownerRuleIds = (key: 'tagIds' | 'personIds' | 'petIds') =>
  sql`(select (jsonb_path_query(owner_rules.value, ${sql.lit(`$.privacy.suppression.${key}[*]`)}) #>> '{}')::uuid)`;
/**
 * True when the asset `assetId`, owned by `ownerId`, matches one of that owner's Locked rules — a
 * person, pet or tag the owner marked Locked (`privacy.suppression`), the same matches
 * `hiddenContentAssetExists` makes for the owner's own session — read from the owner's stored
 * preferences.
 */
export const matchesOwnerRules = (assetId: Expression<unknown>, ownerId: Expression<unknown>) => sql<boolean>`exists (
    select 1
    from user_metadata as owner_rules
    where owner_rules."userId" = ${ownerId}
      and owner_rules.key = ${sql.lit(UserMetadataKey.Preferences)}
      and (
        exists (
          select 1
          from tag_asset
          inner join tag_closure on tag_closure.id_descendant = tag_asset."tagId"
          where tag_asset."assetId" = ${assetId}
            and tag_closure.id_ancestor in ${ownerRuleIds('tagIds')}
        )
        or exists (
          select 1
          from asset_face
          where asset_face."assetId" = ${assetId}
            and asset_face."personGroupId" in ${ownerRuleIds('personIds')}
            and asset_face."deletedAt" is null
            and asset_face."isVisible" is true
        )
        or exists (
          select 1
          from video_face
          where video_face."personGroupId" in ${ownerRuleIds('personIds')}
            and video_face."assetId" = ${assetId}
        )
        or exists (
          select 1
          from pet_observation
          inner join pet on pet.id = pet_observation."petId"
          where pet_observation."assetId" = ${assetId}
            and pet_observation."petId" in ${ownerRuleIds('petIds')}
            and pet_observation.state = ${sql.lit(PetObservationState.Confirmed)}
            and pet."ownerId" = ${ownerId}
        )
      )
  )`;
/**
 * FL-447: true when the asset under `assetAlias` is a published Studio export (`resultAssetId`) made,
 * directly or through earlier exports, from a source that matches ITS owner's Locked rules. The
 * lineage is `studio_export_version_source`, the provenance a lock follows to the export
 * (`lockDerivedResults`); it is walked at read time, so the export follows the source owner's current
 * rules and current tags, faces and pets, and shows again once no source matches. An asset that is
 * no export costs one probe of `studio_export_version_resultAssetId_idx`.
 */
const exportOfOwnerRulesMatch = (assetAlias: string) => sql<boolean>`exists (
    with recursive owner_rules_lineage ("assetId") as (
      select owner_rules_source."assetId"
      from studio_export_version as owner_rules_export
      inner join studio_export_version_source as owner_rules_source on owner_rules_source."versionId" = owner_rules_export.id
      where owner_rules_export."resultAssetId" = ${sql.ref(`${assetAlias}.id`)}
        and owner_rules_export.state = ${sql.lit(StudioExportVersionState.Published)}
        and owner_rules_source."assetId" is not null
      union
      select owner_rules_source."assetId"
      from owner_rules_lineage
      inner join studio_export_version as owner_rules_export on owner_rules_export."resultAssetId" = owner_rules_lineage."assetId"
      inner join studio_export_version_source as owner_rules_source on owner_rules_source."versionId" = owner_rules_export.id
      where owner_rules_export.state = ${sql.lit(StudioExportVersionState.Published)}
        and owner_rules_source."assetId" is not null
    )
    select 1
    from owner_rules_lineage
    inner join asset as owner_rules_lineage_asset on owner_rules_lineage_asset.id = owner_rules_lineage."assetId"
    where ${matchesOwnerRules(sql.ref('owner_rules_lineage_asset.id'), sql.ref('owner_rules_lineage_asset.ownerId'))}
  )`;
/**
 * FL-446 (owner decision, October 17, 2026: "hidden items are only shared with partner sharing,
 * they're never shared any other way"): true when the asset under `assetAlias` matches one of its
 * OWNER's Locked rules (`matchesOwnerRules`), or is a Studio export made from a source that matches
 * its own owner's (`exportOfOwnerRulesMatch`, FL-447) — an export is hidden wherever its source is,
 * as a lock carries to it. The rules are read from each owner's stored preferences, so this works
 * for any number of owners in one read (an album with several contributors). Partners receive such
 * items only as locked copies (FL-326); every other sharing path leaves them out with
 * `hiddenFromOthers`.
 */
export const hiddenByOwnerRules = (assetAlias = 'asset') =>
  sql<boolean>`(${matchesOwnerRules(sql.ref(`${assetAlias}.id`), sql.ref(`${assetAlias}.ownerId`))} or ${exportOfOwnerRulesMatch(assetAlias)})`;
/**
 * FL-446: true when the asset under `assetAlias` belongs to someone other than `viewerId` and matches
 * its owner's Locked rules (`hiddenByOwnerRules`). The viewer's own media is left to their own
 * session filter (`hiddenContent`), which an unlocked session lifts. Without a viewer (a read on
 * nobody's behalf, such as a shared link's) every owner's rules apply.
 */
export const hiddenFromOthers = (viewerId: string | null | undefined, assetAlias = 'asset') =>
  viewerId
    ? sql<boolean>`(${sql.ref(`${assetAlias}.ownerId`)} != ${asUuid(viewerId)} and ${hiddenByOwnerRules(assetAlias)})`
    : hiddenByOwnerRules(assetAlias);

/** Only ordinary personal-library photos may lend or receive inferred landmark evidence (FL-358). */
export const landmarkInferenceEligible = (alias = 'asset') => sql<boolean>`(
  ${isTimelineVisible(alias)} and ${libraryScopePredicate(LibraryScope.Personal, alias)}
  and ${sql.ref(`${alias}.type`)} = ${AssetType.Image}
  and ${sql.ref(`${alias}.deletedAt`)} is null
  and not ${hiddenByOwnerRules(alias)}
)`;

/** Every consumer rechecks donors: a private, edited or deleted source cannot reveal a place indirectly. */
export const validLandmarkMatch = () => sql<boolean>`(asset_landmark.inference is null or (
  ${landmarkInferenceEligible()}
  and exists (select 1 from asset_exif inferred_exif where inferred_exif."assetId" = asset.id
    and not coalesce(inferred_exif."lockedProperties" && array['latitude','longitude']::varchar[], false)
    and (asset_landmark.inference != 'temporal' or (inferred_exif.latitude is null and inferred_exif.longitude is null)))
  and cardinality(asset_landmark."sourceAssetIds") = (
    select count(distinct donor.checksum) from asset donor
    join asset_exif donor_exif on donor_exif."assetId" = donor.id
    join asset_exif target_exif on target_exif."assetId" = asset.id
    join asset_landmark recorded on recorded."assetId" = donor.id
      and recorded."landmarkId" = asset_landmark."landmarkId" and recorded.inference is null
    where donor.id = any(asset_landmark."sourceAssetIds") and donor.id != asset.id
      and donor."ownerId" = asset."ownerId" and ${landmarkInferenceEligible('donor')}
      and donor_exif.latitude is not null and donor_exif.longitude is not null
      and case when asset_landmark.inference = 'temporal' then
        donor."libraryId" is not distinct from asset."libraryId"
        and nullif(trim(target_exif.make), '') is not null and nullif(trim(target_exif.model), '') is not null
        and donor_exif.make = target_exif.make and donor_exif.model = target_exif.model
        and abs(extract(epoch from donor."fileCreatedAt" - asset."fileCreatedAt")) <= 300
        and not exists (
          select 1 from asset nearby join asset_exif nearby_exif on nearby_exif."assetId" = nearby.id
          where nearby."ownerId" = asset."ownerId" and nearby.id != asset.id
            and nearby."libraryId" is not distinct from asset."libraryId"
            and ${landmarkInferenceEligible('nearby')}
            and nearby_exif.make = target_exif.make and nearby_exif.model = target_exif.model
            and nearby."fileCreatedAt" between asset."fileCreatedAt" - interval '5 minutes' and asset."fileCreatedAt" + interval '5 minutes'
            and nearby_exif.latitude is not null and nearby_exif.longitude is not null
            and earth_distance(ll_to_earth_public(donor_exif.latitude, donor_exif.longitude),
              ll_to_earth_public(nearby_exif.latitude, nearby_exif.longitude)) > 200
        )
      else exists (
        select 1 from smart_search donor_embedding join smart_search target_embedding
          on target_embedding."assetId" = asset.id
          and ${clipSpaceOf('donor_embedding.producerModelKey')} = ${clipSpaceOf('target_embedding.producerModelKey')}
        where donor_embedding."assetId" = donor.id and target_embedding."producerModelKey" is not null
          and (donor_embedding.embedding <=> target_embedding.embedding) <= 0.12
      ) end
  )
))`;
/**
 * FL-446: what the session hides beyond locks — its hidden-content filter (`getHiddenContentFilter`)
 * and other owners' Locked-rule matches (`hiddenFromOthers`) — or undefined when neither applies.
 */
export const hiddenContentOrOthersRules = (options: HiddenContentQueryOptions = {}, assetAlias = 'asset') => {
  const filter = getHiddenContentFilter(options);
  const predicates: RawBuilder<boolean>[] = [];
  if (filter) {
    predicates.push(hiddenContentAssetExists(filter, assetAlias));
  }
  if (options.othersRulesViewerId !== undefined) {
    predicates.push(hiddenFromOthers(options.othersRulesViewerId, assetAlias));
  }
  if (predicates.length === 0) {
    return;
  }
  return predicates.length === 1 ? predicates[0] : sql<boolean>`(${sql.join(predicates, sql` or `)})`;
};
/**
 * The asset with this id is hidden from the session (`hiddenContentOrOthersRules`), for a cover,
 * thumbnail or motion part named by id; undefined when the session hides nothing that way.
 */
export const hiddenAssetIdExists = (assetId: Expression<unknown>, options: HiddenContentQueryOptions = {}) => {
  const predicate = hiddenContentOrOthersRules(options, 'hidden_content_asset');
  return predicate ? hiddenAssetIdExistsWhere(assetId, predicate) : undefined;
};
/**
 * True when the asset under `assetAlias` is hidden from a session with these options: locked and not
 * revealed to it (`revealedLockScope`), matched by its hidden-content filter (the Locked rules,
 * sensitive content), or someone else's media matched by its owner's Locked rules (`hiddenFromOthers`,
 * FL-446). A suppressed-only view (`onlyHiddenContent`) is an unlocked session's, which hides nothing
 * of its own.
 */
export const hiddenFromSession = (options: HiddenContentQueryOptions = {}, assetAlias = 'asset') => {
  const notRevealed = sql<boolean>`not ${revealedLockScope(options.revealLockedOwnerId, assetAlias)}`;
  const filter = options.onlyHiddenContent ? undefined : getHiddenContentFilter(options);
  const predicates: RawBuilder<boolean>[] = [notRevealed];
  if (filter) {
    predicates.push(hiddenContentAssetExists(filter, assetAlias));
  }
  if (options.othersRulesViewerId !== undefined) {
    predicates.push(hiddenFromOthers(options.othersRulesViewerId, assetAlias));
  }
  return predicates.length === 1 ? notRevealed : sql<boolean>`(${sql.join(predicates, sql` or `)})`;
};
/**
 * FL-195 follow-up (owner decision, September 27, 2026: "Memories that have locked photos should be
 * hidden unless unlocked"): a memory with even one item hidden from the session (`hiddenFromSession`)
 * is hidden entirely — its title, date, cover, places and counts — not only its hidden items. Any item
 * counts, trashed or archived ones included, since a generated title or place may describe it. Once
 * the session may see every item (the owner's unlocked session), the memory shows normally.
 *
 * FL-829: a memory made from a shared space has other members' items, whose locks its owner can never lift, so
 * there only the hidden items drop out. Read from `memory`, as every caller does.
 */
export const memoryHasNoHiddenItem = (
  memoryId: Expression<unknown>,
  options: HiddenContentQueryOptions = {},
) => sql<boolean>`not exists (
      select 1
      from memory_asset as hidden_memory_asset
      inner join asset as hidden_memory_item on hidden_memory_item.id = hidden_memory_asset."assetId"
      where hidden_memory_asset."memoriesId" = ${memoryId}
        and "memory"."sourceSpaceId" is null
        and ${hiddenFromSession(options, 'hidden_memory_item')}
    )`;
/**
 * FL-829: a memory made from a shared space is read only while its owner is still a member of the space and
 * has it on for their memories. Leaving the space, or switching it off, hides its memories at once. The
 * owner's own memories (no space) always pass.
 */
export const memoryInCurrentSpace = (alias = 'memory') => sql<boolean>`(
      ${sql.ref(`${alias}.sourceSpaceId`)} is null
      or exists (
        select from album_user as space_member
        inner join album as space_album on space_album.id = space_member."albumId"
        where space_member."albumId" = ${sql.ref(`${alias}.sourceSpaceId`)}
          and space_member."userId" = ${sql.ref(`${alias}.ownerId`)}
          and space_member."includeInMemories"
          and space_album."deletedAt" is null
      )
    )`;
/**
 * FL-829: an item of a memory made from a shared space is shown only while the space still shows it: it is
 * still in the space, not marked sensitive, and matches none of its owner's Locked rules (Locked items themselves are already left
 * out by every memory read). Items of the owner's own memories always pass.
 */
export const memoryItemStillInSpace = (memoryAlias = 'memory', assetAlias = 'asset') => sql<boolean>`(
      ${sql.ref(`${memoryAlias}.sourceSpaceId`)} is null
      or (
        exists (
          select from album_asset as space_item
          where space_item."albumId" = ${sql.ref(`${memoryAlias}.sourceSpaceId`)}
            and space_item."assetId" = ${sql.ref(`${assetAlias}.id`)}
        )
        and not ${nsfwAssetExists(assetAlias)}
        and not ${hiddenByOwnerRules(assetAlias)}
      )
    )`;
export function withHiddenContentOnly<QDB, TB extends keyof QDB, O>(
  qb: SelectQueryBuilder<QDB, TB, O>,
  filter: HiddenContentFilter,
  assetAlias = 'asset',
) {
  return qb.where(hiddenContentAssetExists(filter, assetAlias));
}
export function withoutHiddenContent<QDB, TB extends keyof QDB, O>(
  qb: SelectQueryBuilder<QDB, TB, O>,
  filter: HiddenContentFilter,
  assetAlias = 'asset',
) {
  // De Morgan flattening: NOT (A OR B OR ...) => (NOT A) AND (NOT B) AND ...
  // Each predicate is guaranteed boolean (never NULL, even across LEFT JOINs), so top-level
  // NOT EXISTS conjuncts allow PostgreSQL to plan hash/merge anti-joins instead of per-row SubPlans.
  let next = qb;
  for (const predicate of hiddenContentAssetPredicates(filter, assetAlias)) {
    next = next.where(sql<boolean>`not (${predicate})`);
  }
  return next;
}
/**
 * FL-1022: what the `timeline_change_log` trigger does, for a write to `video_face` (which has no such trigger):
 * timelines read it through Locked people, so their summaries must see the change. Run it in the same
 * transaction, or as a `with` part of the same statement.
 */
export const noteTimelineChange = sql`insert into timeline_change (xid)
  values (pg_current_xact_id()::text::bigint) on conflict do nothing`;

export function withHiddenContentFilter<QDB, TB extends keyof QDB, O>(
  qb: SelectQueryBuilder<QDB, TB, O>,
  options?: HiddenContentQueryOptions,
  assetAlias = 'asset',
) {
  // FL-446: someone else's media that matches its owner's Locked rules never shows, whatever the filter
  const othersRulesViewerId = options?.othersRulesViewerId;
  const scoped =
    othersRulesViewerId === undefined
      ? qb
      : qb.where(sql<boolean>`not ${hiddenFromOthers(othersRulesViewerId, assetAlias)}`);
  const filter = getHiddenContentFilter(options);
  if (!filter) {
    return scoped;
  }
  return options?.onlyHiddenContent
    ? withHiddenContentOnly(scoped, filter, assetAlias)
    : withoutHiddenContent(scoped, filter, assetAlias);
}
const taggedAssetExists = (tagId: Expression<unknown>) => sql<boolean>`exists (
      select 1
      from tag_closure
      inner join tag_asset on tag_asset."tagId" = tag_closure.id_descendant
      where tag_closure.id_ancestor = ${tagId}
    )`;
const nonHiddenTaggedAssetExists = (
  tagId: Expression<unknown>,
  filter: HiddenContentFilter | undefined,
  hideLocked: boolean,
) => sql<boolean>`exists (
      select 1
      from tag_closure
      inner join tag_asset on tag_asset."tagId" = tag_closure.id_descendant
      where tag_closure.id_ancestor = ${tagId}
        ${filter ? sql`and not ${hiddenContentAssetIdExists(sql.ref('tag_asset.assetId'), filter)}` : sql``}
        ${hideLocked ? sql`and not ${lockedAssetIdExists(sql.ref('tag_asset.assetId'))}` : sql``}
    )`;
const taggedBookmarkExists = (tagId: Expression<unknown>) => sql<boolean>`exists (
      select 1 from tag_closure
      inner join bookmark_tag on bookmark_tag."tagId" = tag_closure.id_descendant
      where tag_closure.id_ancestor = ${tagId}
    )`;
const nonHiddenTaggedBookmarkExists = (
  tagId: Expression<unknown>,
  filter: HiddenContentFilter | undefined,
  hideLocked: boolean,
) => sql<boolean>`exists (
      select 1 from tag_closure
      inner join bookmark_tag on bookmark_tag."tagId" = tag_closure.id_descendant
      inner join bookmark on bookmark.id = bookmark_tag."bookmarkId"
      where tag_closure.id_ancestor = ${tagId}
        ${filter ? sql`and not ${hiddenContentBookmarkIdExists(sql.ref('bookmark.id'), filter)}` : sql``}
        ${hideLocked ? sql`and bookmark."isLocked" = false` : sql``}
    )`;
/**
 * FL-46 / FL-34 (owner decision, September 27, 2026): a tag the session may see. A tag without items
 * always shows; otherwise it, or a tag under it, must carry an item the session sees: not hidden by
 * `filter` (the Locked rules, NSFW) and, with `hideLocked` (a session that is not unlocked), not
 * locked for any reason. A tag carried only by hidden items is therefore hidden itself until one
 * visible item carries it. Without a filter and without `hideLocked` every tag shows.
 */
export const tagHasVisibleAssetOrNoAssets = (
  tagId: Expression<unknown>,
  filter?: HiddenContentFilter,
  {
    hideLocked = false,
  }: {
    hideLocked?: boolean;
  } = {},
) =>
  filter || hideLocked
    ? sql<boolean>`(
        not (${taggedAssetExists(tagId)} or ${taggedBookmarkExists(tagId)})
        or ${nonHiddenTaggedAssetExists(tagId, filter, hideLocked)}
        or ${nonHiddenTaggedBookmarkExists(tagId, filter, hideLocked)}
      )`
    : sql<boolean>`true`;
/**
 * FL-46: the tag is one of the suppressed tags or nested under one. Suppressing a tag hides the
 * photos of every tag below it (see `hiddenContentAssetExists`), so those tags are suppressed too.
 * The closure table holds a row for each tag with itself, which covers the tag's own id.
 */
export const tagIsSuppressed = (tagId: Expression<unknown>, suppressedTagIds: string[]) => sql<boolean>`exists (
      select 1
      from tag_closure
      where tag_closure.id_descendant = ${tagId}
        and tag_closure.id_ancestor = ${anyUuid(suppressedTagIds)}
    )`;
const enrichmentExists = (assetAlias: string, predicate: ReturnType<typeof sql>) => sql<boolean>`exists (
      select 1
      from asset_metadata
      where asset_metadata."assetId" = ${sql.ref(`${assetAlias}.id`)}
        and asset_metadata.key = ${AssetMetadataKey.MlEnrichment}
        and ${predicate}
    )`;
const tagExists = (assetAlias: string, tag: string) => sql<boolean>`exists (
      select 1
      from tag_asset
      inner join tag on tag.id = tag_asset."tagId"
      where tag_asset."assetId" = ${sql.ref(`${assetAlias}.id`)}
        and tag.value = ${tag}
    )`;
export function withImageEnrichmentFilter<O>(
  qb: SelectQueryBuilder<DB, any, O>,
  filter: ImageEnrichmentFilter,
  assetAlias = 'asset',
) {
  const imageOnly = qb.where(sql.ref(`${assetAlias}.type`), '=', AssetType.Image);
  switch (filter) {
    case ImageEnrichmentFilter.Nsfw: {
      return imageOnly.where(nsfwAssetExists(assetAlias));
    }
    case ImageEnrichmentFilter.NsfwReview: {
      return imageOnly.where((eb) =>
        eb.or([
          sql<boolean>`${nsfwAssetExists(assetAlias)} and ${enrichmentExists(assetAlias, sql`asset_metadata.value #> '{nsfwDetection,review}' is null`)}`,
          tagExists(assetAlias, 'nsfw_review'),
        ]),
      );
    }
    case ImageEnrichmentFilter.NsfwReviewed: {
      return imageOnly.where(
        enrichmentExists(assetAlias, sql`asset_metadata.value #> '{nsfwDetection,review}' is not null`),
      );
    }
    case ImageEnrichmentFilter.NsfwOverridden: {
      return imageOnly.where(
        enrichmentExists(
          assetAlias,
          sql`asset_metadata.value #>> '{nsfwDetection,review,action}' in ('marked-safe', 'marked-nsfw')`,
        ),
      );
    }
    case ImageEnrichmentFilter.ImageDescriptionFailed: {
      return imageOnly.where(
        enrichmentExists(assetAlias, sql`asset_metadata.value #>> '{description,status}' = 'failed'`),
      );
    }
    case ImageEnrichmentFilter.NsfwDetectionFailed: {
      return imageOnly.where(
        enrichmentExists(assetAlias, sql`asset_metadata.value #>> '{nsfwDetection,status}' = 'failed'`),
      );
    }
    case ImageEnrichmentFilter.MissingImageDescription: {
      return imageOnly.where(
        sql<boolean>`not ${enrichmentExists(assetAlias, sql`asset_metadata.value #>> '{description,status}' = 'success'`)}`,
      );
    }
    case ImageEnrichmentFilter.MissingNsfwDetection: {
      return imageOnly.where(
        sql<boolean>`not ${enrichmentExists(assetAlias, sql`asset_metadata.value #>> '{nsfwDetection,status}' = 'success'`)}`,
      );
    }
  }
}
