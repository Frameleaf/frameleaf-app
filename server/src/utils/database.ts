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
  SearchDescriptionStatus,
  SearchFilter,
  SearchFilterBranch,
  SearchOrder,
  SearchSensitivity,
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
import { albumContentIds, assetInAlbums } from 'src/utils/album-subtree.js';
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
  isSpaceSharedLocked,
  isTimelineVisible,
  lockedAssetIdExists,
  notLockedOrOwnedBy,
  revealedLockScope,
  visibilityIn,
  visibilityIs,
} from 'src/utils/locked.js';
import { GENERATED_DESCRIPTION_MARK } from 'src/utils/preservation.js';
import { fromChecksum } from 'src/utils/request.js';
import { DATABASE_CLOSE_TIMEOUT_SECONDS } from 'src/utils/shutdown.js';

// ---------------------------------------------------------------------------
// Connection pool, Kysely configuration & constraint diagnostics
// ---------------------------------------------------------------------------

export const ASSET_CHECKSUM_CONSTRAINT = 'UQ_assets_owner_checksum';
export const VIDEO_STREAM_SESSION_PK_CONSTRAINT = 'video_stream_session_pkey';

const constraintNameOf = (err: unknown): string | undefined => (err as PostgresError | undefined)?.constraint_name;

export const isAssetChecksumConstraint = (error: unknown): boolean =>
  constraintNameOf(error) === ASSET_CHECKSUM_CONSTRAINT;

export const isVideoStreamSessionPkConstraint = (error: unknown): boolean =>
  constraintNameOf(error) === VIDEO_STREAM_SESSION_PK_CONSTRAINT;

const SENSITIVE_SQL_PATTERNS: readonly RegExp[] = [
  /\b(?:import_connection|connect_[a-z_]+|oauth_(?:client|grant|authorization_code|spent_refresh_token)|asset_upload_(?:resource|part))\b/iu,
  /\bframeleaf_library_import(?:_mapping|_archive(?:_record)?)?\b/iu,
  /\bdesktop_(?:ml_(?:task|attempt)|worker_(?:session|challenge))\b/u,
  /\b(?:insert\s+into|update)\s+(?:public\.)?"?job(?:_run_item)?"?(?![\w"])/iu,
  /\b(?:password|pinCode|passwordLinkHash)\b/iu,
];

const touchesSensitiveData = (statement: string): boolean =>
  SENSITIVE_SQL_PATTERNS.some((pattern) => pattern.test(statement));

/**
 * Ensures pool teardown honors a bounded close timeout when callers invoke `end()` without one (FL-299).
 */
export const boundPoolClose = <T extends { end: (options?: { timeout?: number }) => Promise<void> }>(client: T): T => {
  const originalEnd = client.end.bind(client);
  client.end = (options) => originalEnd({ timeout: DATABASE_CLOSE_TIMEOUT_SECONDS, ...options });
  return client;
};

export const getKyselyConfig = (
  connection: DatabaseConnectionParams,
  monitorPool = false,
  maxConnections = DATABASE_POOL_SIZE,
): KyselyConfig => {
  const pgClient = createPostgres({
    connection,
    maxConnections,
    onNotice: (notice: Notice) => {
      if (notice['severity'] !== 'NOTICE') {
        console.warn('Postgres notice:', notice);
      }
    },
  });

  const reservedClient = boundExecutionReservations(pgClient, undefined, monitorPool, maxConnections);

  return {
    dialect: new PostgresJSDialect({ postgres: boundPoolClose(reservedClient) }),
    log(event) {
      if (event.level !== 'error' || isAssetChecksumConstraint(event.error)) {
        return;
      }
      const redact = touchesSensitiveData(event.query.sql);
      const sqlState = event.error instanceof postgres.PostgresError ? event.error.code : undefined;
      console.error('Query failed :', {
        durationMs: event.queryDurationMillis,
        error: redact ? { code: sqlState } : event.error,
        sql: event.query.sql,
        params: redact ? '[redacted]' : event.query.parameters,
      });
    },
  };
};

// ---------------------------------------------------------------------------
// Primitive SQL helpers & locking utilities
// ---------------------------------------------------------------------------

const dedupe = (ids: readonly string[]): string[] => [...new Set(ids)];

export const asUuid = (id: string | Expression<string>) => sql<string>`${id}::uuid`;
export const anyUuid = (ids: string[]) => sql<string>`any(${`{${ids}}`}::uuid[])`;
export const unnest = (array: string[]) => sql<Record<string, string>>`unnest(array[${sql.join(array)}]::text[])`;

/**
 * Acquires deterministic row locks on `asset` before modifying `asset_exif` inside a transaction (FL-2046).
 */
export const lockAssetRowsForExif = async (db: Kysely<DB>, ids: string[]): Promise<void> => {
  if (!db.isTransaction || ids.length === 0) {
    return;
  }
  await sql`SELECT id FROM asset WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR NO KEY UPDATE`.execute(db);
};

export const removeUndefinedKeys = <T extends object>(update: T, template: unknown): T => {
  const reference = template as Record<string, unknown>;
  for (const key of Object.keys(update)) {
    if (reference[key] === undefined) {
      delete (update as Record<string, unknown>)[key];
    }
  }
  return update;
};

export const updateLockedColumns = <T extends Record<string, unknown> & { lockedProperties?: LockableProperty[] }>(
  exif: T,
): T => {
  exif.lockedProperties = lockableProperties.filter((prop) => Object.hasOwn(exif, prop));
  return exif;
};

export type ReindexVectorIndexOptions = {
  indexName: string;
  lists?: number;
};

type VectorIndexQueryOptions = ReindexVectorIndexOptions & {
  table: string;
  vectorExtension: VectorExtension;
};

const PG_IDENT_PATTERN = /^[a-z_][a-z0-9_]*$/;

export function vectorIndexQuery({ table, indexName }: VectorIndexQueryOptions): string {
  if (!PG_IDENT_PATTERN.test(table) || !PG_IDENT_PATTERN.test(indexName)) {
    throw new Error('Invalid vector index identifier');
  }
  return `CREATE INDEX IF NOT EXISTS "${indexName}" ON public."${table}" USING hnsw (embedding vector_cosine_ops) WITH (ef_construction = 128, m = 16)`;
}

/** Records a timeline mutation for the current transaction when writing tables without triggers (FL-1022). */
export const noteTimelineChange = sql`insert into timeline_change (xid)
  values (pg_current_xact_id()::text::bigint) on conflict do nothing`;

// ---------------------------------------------------------------------------
// Visibility, lock boundaries & print-back predicates
// ---------------------------------------------------------------------------

export function withDefaultVisibility<O>(qb: SelectQueryBuilder<DB, 'asset', O>, revealOwnerId?: string) {
  return qb.where(isDefaultVisible('asset', revealOwnerId));
}

export function isLockedAsset<QDB, TB extends keyof QDB>(_eb: ExpressionBuilder<QDB, TB>, alias = 'asset') {
  return isLocked(alias);
}

export function isNotLockedAsset<QDB, TB extends keyof QDB>(_eb: ExpressionBuilder<QDB, TB>, alias = 'asset') {
  return isNotLocked(alias);
}

export function withAlbumVisibility<O>(
  qb: SelectQueryBuilder<DB, 'asset', O>,
  lockedOwnerId?: string,
  sharedSpaceIds?: string[],
) {
  if (!lockedOwnerId) {
    return withDefaultVisibility(qb);
  }
  return qb
    .where('asset.visibility', 'in', [sql.lit(AssetVisibility.Archive), sql.lit(AssetVisibility.Timeline)])
    .where(notLockedOrOwnedBy(lockedOwnerId, 'asset', sharedSpaceIds));
}

export function withLockedOwnerScope<O>(
  qb: SelectQueryBuilder<DB, 'asset', O>,
  lockedOwnerId?: string,
  sharedSpaceIds?: string[],
) {
  return qb.where(notLockedOrOwnedBy(lockedOwnerId, 'asset', sharedSpaceIds));
}

export function lockedOwnerScope<QDB, TB extends keyof QDB>(
  _eb: ExpressionBuilder<QDB, TB>,
  lockedOwnerId?: string,
  alias = 'asset',
) {
  return notLockedOrOwnedBy(lockedOwnerId, alias);
}

/** Matches a hidden print-back scan linked via `asset_print_back` (FL-967). */
export const isPrintBack = (assetAlias = 'asset') =>
  sql<boolean>`(${sql.ref(`${assetAlias}.visibility`)} = ${sql.lit(AssetVisibility.Hidden)} and exists (select 1 from asset_print_back where asset_print_back."backAssetId" = ${sql.ref(`${assetAlias}.id`)}))`;

/** Resolves front asset IDs whose print-back OCR text matches the tokenized query (FL-967). */
export const printBackTextMatches = (tokens: string) =>
  sql<string>`select asset_print_back."frontAssetId" from asset_print_back where f_unaccent(asset_print_back."searchText") %>> f_unaccent(${tokens})`;

/** Matches hidden live-photo motion videos or print backs whose parent asset is locked by another owner (FL-34). */
export function isMotionOfLockedStill(eb: ExpressionBuilder<DB, 'asset'>, lockedOwnerId?: string) {
  return eb.and([
    eb('asset.visibility', '=', sql.lit(AssetVisibility.Hidden)),
    eb.or([
      eb.exists(
        eb
          .selectFrom('asset as lockedStill')
          .select(sql.lit(1).as('exists'))
          .whereRef('lockedStill.livePhotoVideoId', '=', 'asset.id')
          .where((inner) => isLockedAsset(inner, 'lockedStill'))
          .$if(Boolean(lockedOwnerId), (qb) => qb.where('lockedStill.ownerId', '!=', lockedOwnerId!)),
      ),
      eb.exists(
        eb
          .selectFrom('asset_print_back')
          .innerJoin('asset as lockedFront', 'lockedFront.id', 'asset_print_back.frontAssetId')
          .select(sql.lit(1).as('exists'))
          .whereRef('asset_print_back.backAssetId', '=', 'asset.id')
          .where((inner) => isLockedAsset(inner, 'lockedFront'))
          .$if(Boolean(lockedOwnerId), (qb) => qb.where('lockedFront.ownerId', '!=', lockedOwnerId!)),
      ),
    ]),
  ]);
}

/** Detects stacks whose primary asset is locked and not owned by `lockedOwnerId` (FL-34). */
export function hasHiddenLockedPrimary(eb: ExpressionBuilder<DB, 'stack'>, lockedOwnerId?: string) {
  return eb.exists(
    eb
      .selectFrom('asset as lockedPrimary')
      .select(sql.lit(1).as('exists'))
      .whereRef('lockedPrimary.id', '=', 'stack.primaryAssetId')
      .where((inner) => isLockedAsset(inner, 'lockedPrimary'))
      .$if(Boolean(lockedOwnerId), (qb) => qb.where('lockedPrimary.ownerId', '!=', lockedOwnerId!)),
  );
}

// ---------------------------------------------------------------------------
// Asset relation projections & subqueries
// ---------------------------------------------------------------------------

type AssetExpressionBuilder = ExpressionBuilder<DB, 'asset' | 'asset_exif'>;

const exifJsonProjection = (eb: AssetExpressionBuilder) =>
  eb.fn
    .toJson(eb.table('asset_exif'))
    .$castTo<ShallowDehydrateObject<Selectable<AssetExifTable>> | null>()
    .as('exifInfo');

export function withExif<O>(qb: SelectQueryBuilder<DB, 'asset', O>) {
  return qb.leftJoin('asset_exif', 'asset.id', 'asset_exif.assetId').select(exifJsonProjection);
}

export function withExifInner<O>(qb: SelectQueryBuilder<DB, 'asset', O>) {
  return qb
    .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
    .select((eb) => eb.fn.toJson(eb.table('asset_exif')).as('exifInfo'))
    .$narrowType<{ exifInfo: NotNull }>();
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
      .select((inner) => [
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
        inner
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
  ).$castTo<(VideoStreamInfo & { timeBase: number }) | null>();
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
      .$if(Boolean(type), (qb) => qb.where('asset_file.type', '=', type!))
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
          (inner) =>
            inner
              .selectFrom('person')
              .selectAll('person')
              .whereRef('person.personGroupId', '=', 'asset_face.personGroupId')
              .$if(!viewingUserId, (qb) => qb.whereRef('person.ownerId', '=', 'asset.ownerId'))
              .$if(Boolean(viewingUserId), (qb) => qb.where('person.ownerId', '=', viewingUserId!))
              .as('person'),
          (join) => join.onTrue(),
        )
        .selectAll('asset_face')
        .select((inner) => inner.table('person').$castTo<ShallowDehydrateObject<Person> | null>().as('person'))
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
        .where('personGroupId', '=', anyUuid(personGroupIds))
        .where('deletedAt', 'is', null)
        .where('isVisible', 'is', true)
        .groupBy('assetId')
        .having((inner) => inner.fn.count('personGroupId').distinct(), '=', personGroupIds.length)
        .as('has_people'),
    (join) => join.onRef('has_people.assetId', '=', 'asset.id'),
  );
}

export function hasPets<O>(qb: SelectQueryBuilder<DB, 'asset', O>, petIds: string[], ownerId: string | undefined) {
  const uniquePetIds = dedupe(petIds);
  return qb.innerJoin(
    (eb) =>
      eb
        .selectFrom('pet_observation')
        .innerJoin('pet', 'pet.id', 'pet_observation.petId')
        .select('pet_observation.assetId')
        .where('pet_observation.petId', '=', anyUuid(uniquePetIds))
        .where('pet_observation.state', '=', PetObservationState.Confirmed)
        .$if(Boolean(ownerId), (inner) => inner.where('pet.ownerId', '=', ownerId!))
        .$if(!ownerId, (inner) => inner.where((expr) => expr.lit(false)))
        .groupBy('pet_observation.assetId')
        .having((inner) => inner.fn.count('pet_observation.petId').distinct(), '=', uniquePetIds.length)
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

/**
 * Items in every one of `albumIds`. With `withSpaceContent`, a shared space holds what is linked into it as well as its
 * own items (FL-2279), as its members see it; a search through a shared link finds only the space's own items.
 */
export function inAlbums<O>(
  qb: SelectQueryBuilder<DB, 'asset', O>,
  albumIds: string[],
  { withSpaceContent = false }: { withSpaceContent?: boolean } = {},
) {
  if (withSpaceContent) {
    let query = qb;
    for (const id of albumIds) {
      query = query.where(assetInAlbums(albumContentIds(asUuid(id))));
    }
    return query;
  }
  return qb.innerJoin(
    (eb) =>
      eb
        .selectFrom('album_asset')
        .select('assetId')
        .where('albumId', '=', anyUuid(albumIds))
        .groupBy('assetId')
        .having((inner) => inner.fn.count('albumId').distinct(), '=', albumIds.length)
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
        .having((inner) => inner.fn.count('tag_closure.id_ancestor').distinct(), '>=', tagIds.length)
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
  const column = order === AssetOrderBy.CreatedAt ? 'asset.createdAt' : 'localDateTime';
  return sql<O>`date_trunc(${sql.lit(size ?? 'MONTH')}, ${sql.ref(column)} AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;
}

/** Filters assets carrying `tagId` (including descendant tags by default; direct only when `withChildTags` is false). */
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

type AliasedEditActions = AliasedRawBuilder<AssetEditActionItem[], 'edits'>;

export function withEdits(eb: ExpressionBuilder<DB, 'asset'>): AliasedEditActions {
  return jsonArrayFrom(
    eb
      .selectFrom('asset_edit')
      .select(['asset_edit.action', 'asset_edit.parameters'])
      .whereRef('asset_edit.assetId', '=', 'asset.id'),
  ).as('edits') as AliasedEditActions;
}

// ---------------------------------------------------------------------------
// Search tokenization & query builders
// ---------------------------------------------------------------------------

const isCjkCodeUnit = (code: number): boolean =>
  (code >= 0x4e_00 && code <= 0x9f_ff) ||
  (code >= 0xac_00 && code <= 0xd7_af) ||
  (code >= 0x30_40 && code <= 0x30_9f) ||
  (code >= 0x30_a0 && code <= 0x30_ff) ||
  (code >= 0x34_00 && code <= 0x4d_bf);

/** Splits text into whitespace-delimited words and overlapping CJK bigrams for trigram search. */
export const tokenizeForSearch = (input: string): string[] => {
  /* eslint-disable unicorn/prefer-code-point */
  if (typeof input !== 'string') {
    return [];
  }
  const out: string[] = [];
  let cursor = 0;

  while (cursor < input.length) {
    const code = input.charCodeAt(cursor);
    if (code <= 32) {
      cursor++;
      continue;
    }

    const origin = cursor++;
    if (isCjkCodeUnit(code)) {
      while (cursor < input.length && isCjkCodeUnit(input.charCodeAt(cursor))) {
        out.push(input.slice(cursor - 1, cursor + 1));
        cursor++;
      }
      if (cursor === origin + 1) {
        out.push(input[origin]);
      }
      continue;
    }

    while (cursor < input.length) {
      const next = input.charCodeAt(cursor);
      if (next <= 32 || isCjkCodeUnit(next)) {
        break;
      }
      cursor++;
    }
    out.push(input.slice(origin, cursor));
  }

  return out;
};

const deduplicateJoins = new DeduplicateJoinsPlugin();

const partnerVisibleInSearch = (eb: ExpressionBuilder<DB, 'asset'>, viewerId: string) =>
  eb.or([
    eb('asset.ownerId', '=', asUuid(viewerId)),
    eb.and([
      eb('asset.deletedAt', 'is', null),
      eb('asset.visibility', 'in', [sql.lit(AssetVisibility.Timeline), sql.lit(AssetVisibility.Hidden)]),
    ]),
  ]);

const excludeOthersTrash = (eb: ExpressionBuilder<DB, 'asset'>, viewerId: string) =>
  eb.or([eb('asset.ownerId', '=', asUuid(viewerId)), eb('asset.deletedAt', 'is', null)]);

const allowsHiddenRows = (visibility?: AssetVisibility | 'not-locked'): boolean =>
  visibility === AssetVisibility.Hidden;

const addLegacyExifEquality = <O, K extends 'city' | 'state' | 'country' | 'make' | 'model' | 'lensModel' | 'rating'>(
  qb: SelectQueryBuilder<DB, 'asset', O>,
  column: K,
  value: Selectable<AssetExifTable>[K] | undefined,
) =>
  qb.$if(value !== undefined, (inner) =>
    inner
      .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
      .where(`asset_exif.${column}`, value === null ? 'is' : '=', value as never),
  );

export function searchAssetBuilderLegacy(kysely: Kysely<DB>, options: AssetSearchBuilderOptions) {
  options.withDeleted ||= Boolean(options.trashedAfter || options.trashedBefore || options.isOffline);

  let qb = kysely
    .withPlugin(deduplicateJoins)
    .selectFrom('asset')
    .$if(Boolean(options.libraryScope) || !options.albumIds?.length, (q) =>
      q.where(libraryScopePredicate(options.libraryScope ?? LibraryScope.Personal)),
    )
    .$if(Boolean(options.visibility), (q) =>
      options.visibility === 'not-locked'
        ? q.where(isNotLocked('asset')).where('asset.visibility', '!=', sql.lit(AssetVisibility.Hidden))
        : q.where(visibilityIs(options.visibility!, 'asset', options.revealLockedOwnerId)),
    )
    .$if(options.visibility === undefined, (q) => q.where('asset.visibility', '!=', sql.lit(AssetVisibility.Hidden)))
    .$if(options.visibility === undefined || options.visibility === AssetVisibility.Locked, (q) =>
      withLockedOwnerScope(q, options.lockedOwnerId, options.sharedSpaceLockedAlbumIds),
    )
    .$if(Boolean(options.hideLockedMotion) && allowsHiddenRows(options.visibility), (q) =>
      q.where((eb) => eb.not(isMotionOfLockedStill(eb, options.lockedOwnerId))),
    )
    .$if(allowsHiddenRows(options.visibility), (q) => q.where(sql<SqlBool>`not ${isPrintBack('asset')}`))
    .$if(Boolean(options.albumIds?.length), (q) =>
      inAlbums(q, options.albumIds!, { withSpaceContent: options.withSpaceContent ?? !options.sharedLink }),
    )
    .$if(Boolean(options.tagIds?.length), (q) => hasTags(q, options.tagIds!))
    .$if(options.tagIds === null, (q) =>
      q.where((eb) => eb.not(eb.exists((inner) => inner.selectFrom('tag_asset').whereRef('assetId', '=', 'asset.id')))),
    )
    .$if(Boolean(options.personIds?.length), (q) => hasPeople(q, options.personIds!))
    .$if(Boolean(options.petIds?.length), (q) => hasPets(q, options.petIds!, options.viewingUserId))
    .$if(Boolean(options.createdBefore), (q) => q.where('asset.createdAt', '<=', options.createdBefore!))
    .$if(Boolean(options.createdAfter), (q) => q.where('asset.createdAt', '>=', options.createdAfter!))
    .$if(Boolean(options.updatedBefore), (q) => q.where('asset.updatedAt', '<=', options.updatedBefore!))
    .$if(Boolean(options.updatedAfter), (q) => q.where('asset.updatedAt', '>=', options.updatedAfter!))
    .$if(Boolean(options.trashedBefore), (q) => q.where('asset.deletedAt', '<=', options.trashedBefore!))
    .$if(Boolean(options.trashedAfter), (q) => q.where('asset.deletedAt', '>=', options.trashedAfter!))
    .$if(Boolean(options.takenBefore), (q) => q.where('asset.fileCreatedAt', '<=', options.takenBefore!))
    .$if(Boolean(options.takenAfter), (q) => q.where(takenFrom('asset.fileCreatedAt', options.takenAfter!)));

  qb = addLegacyExifEquality(qb, 'city', options.city);
  qb = addLegacyExifEquality(qb, 'state', options.state);
  qb = addLegacyExifEquality(qb, 'country', options.country);
  qb = addLegacyExifEquality(qb, 'make', options.make);
  qb = addLegacyExifEquality(qb, 'model', options.model);
  qb = addLegacyExifEquality(qb, 'lensModel', options.lensModel);
  qb = addLegacyExifEquality(qb, 'rating', options.rating);

  return qb
    .$if(Boolean(options.checksum), (q) => q.where('asset.checksum', '=', options.checksum!))
    .$call((q) => withHiddenContentFilter(q, options))
    .$if(Boolean(options.id), (q) => q.where('asset.id', '=', asUuid(options.id!)))
    .$if(Boolean(options.libraryId), (q) => q.where('asset.libraryId', '=', asUuid(options.libraryId!)))
    .$if(Boolean(options.userIds), (q) => q.where('asset.ownerId', '=', anyUuid(options.userIds!)))
    .$if(Boolean(options.userIds && options.viewingUserId), (q) =>
      q.where((eb) => partnerVisibleInSearch(eb, options.viewingUserId!)),
    )
    .$if(!options.userIds && Boolean(options.albumIds?.length), (q) =>
      options.sharedLink || !options.viewingUserId
        ? q.where('asset.deletedAt', 'is', null)
        : q.where((eb) => excludeOthersTrash(eb, options.viewingUserId!)),
    )
    .$if(!options.userIds && Boolean(options.albumIds?.length), (q) =>
      q.where(
        options.lockedOwnerId && options.sharedSpaceLockedAlbumIds?.length
          ? sql<boolean>`(not ${hiddenFromOthers(options.sharedLink ? null : options.viewingUserId, 'asset')} or ${isSpaceSharedLocked(options.lockedOwnerId, options.sharedSpaceLockedAlbumIds, 'asset')})`
          : sql<boolean>`not ${hiddenFromOthers(options.sharedLink ? null : options.viewingUserId, 'asset')}`,
      ),
    )
    .$if(Boolean(options.encodedVideoPath), (q) =>
      q
        .innerJoin('asset_file', (join) =>
          join
            .onRef('asset.id', '=', 'asset_file.assetId')
            .on('asset_file.type', '=', AssetFileType.EncodedVideo)
            .on('asset_file.isEdited', '=', false),
        )
        .where('asset_file.path', '=', options.encodedVideoPath!),
    )
    .$if(Boolean(options.originalPath), (q) =>
      q.where(sql`f_unaccent(${displayPathSql()})`, 'ilike', sql`'%' || f_unaccent(${options.originalPath}) || '%'`),
    )
    .$if(Boolean(options.originalFileName), (q) =>
      q.where(
        sql`f_unaccent(asset."originalFileName")`,
        'ilike',
        sql`'%' || f_unaccent(${options.originalFileName}) || '%'`,
      ),
    )
    .$if(Boolean(options.description), (q) =>
      q
        .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
        .where(sql`f_unaccent(asset_exif.description)`, 'ilike', sql`'%' || f_unaccent(${options.description}) || '%'`),
    )
    .$if(Boolean(options.ocr), (q) => {
      const tokenized = tokenizeForSearch(options.ocr!).join(' ');
      return q.where(
        sql<SqlBool>`asset.id in (select ocr_search."assetId" from ocr_search where f_unaccent(ocr_search.text) %>> f_unaccent(${tokenized}) union all ${printBackTextMatches(tokenized)})`,
      );
    })
    .$if(Boolean(options.imageEnrichment), (q) => withImageEnrichmentFilter(q, options.imageEnrichment!))
    .$if(Boolean(options.type), (q) => q.where('asset.type', '=', options.type!))
    .$if(options.isFavorite !== undefined, (q) =>
      q.where(
        options.viewingUserId
          ? sql<boolean>`(${favoriteFor(options.viewingUserId)}) = ${options.isFavorite!}`
          : sql<boolean>`asset."isFavorite" = ${options.isFavorite!}`,
      ),
    )
    .$if(options.isOffline !== undefined, (q) => q.where('asset.isOffline', '=', options.isOffline!))
    .$if(options.isEncoded !== undefined, (q) =>
      q.where((eb) => {
        const hasEncoded = eb.exists((inner) =>
          inner
            .selectFrom('asset_file')
            .whereRef('assetId', '=', 'asset.id')
            .where('type', '=', AssetFileType.EncodedVideo),
        );
        return options.isEncoded ? hasEncoded : eb.not(hasEncoded);
      }),
    )
    .$if(options.isMotion !== undefined, (q) =>
      q.where('asset.livePhotoVideoId', options.isMotion ? 'is not' : 'is', null),
    )
    .$if(Boolean(options.isNotInAlbum) && !options.albumIds?.length, (q) =>
      q.where((eb) =>
        eb.not(eb.exists((inner) => inner.selectFrom('album_asset').whereRef('assetId', '=', 'asset.id'))),
      ),
    )
    .$if(options.withStacked === false, (q) => q.where('asset.stackId', 'is', null))
    .$if(Boolean(options.withExif), withExifInner)
    .$if(Boolean(options.withFaces || options.withPeople), (q) =>
      q.select(withFacesAndPeople({ viewingUserId: options.viewingUserId! })),
    )
    .$if(!options.withDeleted, (q) => q.where('asset.deletedAt', 'is', null));
}

// ---------------------------------------------------------------------------
// Structured V3 search filter predicates
// ---------------------------------------------------------------------------

const albumAssetsOf = (eb: AssetExpressionBuilder) =>
  eb.selectFrom('album_asset').whereRef('album_asset.assetId', '=', 'asset.id');

const visibleFacesOf = (eb: AssetExpressionBuilder) =>
  eb
    .selectFrom('asset_face')
    .whereRef('asset_face.assetId', '=', 'asset.id')
    .where('asset_face.deletedAt', 'is', null)
    .where('asset_face.isVisible', '=', true);

const tagAssetsOf = (eb: AssetExpressionBuilder) =>
  eb.selectFrom('tag_asset').whereRef('tag_asset.assetId', '=', 'asset.id');

export function idsPredicates<TB extends keyof DB>(
  eb: ExpressionBuilder<DB, TB>,
  { any, all, none }: IdsFilter = {},
  ops: {
    matchesAny: (ids: string[]) => Expression<SqlBool>;
    matchesAll: (ids: string[]) => Expression<SqlBool>;
  },
): Expression<SqlBool>[] {
  const result: Expression<SqlBool>[] = [];
  if (any) {
    result.push(ops.matchesAny(any));
  }
  if (all) {
    const distinctIds = dedupe(all);
    result.push(distinctIds.length === 1 ? ops.matchesAny(distinctIds) : ops.matchesAll(distinctIds));
  }
  if (none) {
    result.push(eb.not(ops.matchesAny(none)));
  }
  return result;
}

function albumIdsPredicates(eb: AssetExpressionBuilder, filter?: IdsFilter): Expression<SqlBool>[] {
  if (filter === undefined) {
    return [];
  }
  const byAlbum = (ids: string[]) => albumAssetsOf(eb).where('album_asset.albumId', '=', anyUuid(ids));
  return idsPredicates(eb, filter, {
    matchesAny: (ids) => eb.exists(byAlbum(ids)),
    matchesAll: (ids) =>
      eb.exists(
        byAlbum(ids)
          .select('album_asset.assetId')
          .groupBy('album_asset.assetId')
          .having((inner) => inner.fn.count('album_asset.albumId').distinct(), '=', ids.length),
      ),
  });
}

function albumCountPredicates(eb: AssetExpressionBuilder, filter: NumberFilter | undefined, viewerId?: string | null) {
  if (filter === undefined) {
    return [];
  }
  const albumCount = viewerId
    ? sql<number>`${eb
        .selectFrom('album_asset')
        .innerJoin('album', 'album.id', 'album_asset.albumId')
        .innerJoin('album_user', (join) =>
          join.onRef('album_user.albumId', '=', 'album.id').on('album_user.userId', '=', viewerId),
        )
        .whereRef('album_asset.assetId', '=', 'asset.id')
        .where('album.deletedAt', 'is', null)
        .select((inner) => inner.fn.countAll().as('count'))}::double precision`
    : sql<number>`0::double precision`;
  return comparisonPredicates(eb, albumCount, filter);
}

function albumSubtreeIdsPredicates(
  eb: AssetExpressionBuilder,
  filter: IdsFilter | undefined,
  viewerId?: string | null,
): Expression<SqlBool>[] {
  if (!filter) {
    return [];
  }
  const bySubtree = (ids: string[]) =>
    albumAssetsOf(eb)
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
    matchesAny: (ids) => (viewerId ? eb.exists(bySubtree(ids)) : eb.lit(false)),
    matchesAll: (ids) =>
      viewerId
        ? eb.exists(
            bySubtree(ids)
              .select('album_asset.assetId')
              .groupBy('album_asset.assetId')
              .having((inner) => inner.fn.count('album_closure.id_ancestor').distinct(), '=', ids.length),
          )
        : eb.lit(false),
  });
}

function personIdsPredicates(eb: AssetExpressionBuilder, filter?: IdsFilter): Expression<SqlBool>[] {
  if (filter === undefined) {
    return [];
  }
  const byPerson = (ids: string[]) => visibleFacesOf(eb).where('asset_face.personGroupId', '=', anyUuid(ids));
  return idsPredicates(eb, filter, {
    matchesAny: (ids) => eb.exists(byPerson(ids)),
    matchesAll: (ids) =>
      eb.exists(
        byPerson(ids)
          .select('asset_face.assetId')
          .groupBy('asset_face.assetId')
          .having((inner) => inner.fn.count('asset_face.personGroupId').distinct(), '=', ids.length),
      ),
  });
}

function personCategoryIdsPredicates(
  eb: AssetExpressionBuilder,
  filter: IdsFilter | undefined,
  viewerId: string | null | undefined,
): Expression<SqlBool>[] {
  if (filter === undefined) {
    return [];
  }
  const byCategory = (ids: string[]) =>
    visibleFacesOf(eb)
      .innerJoin('person_category_member', 'person_category_member.personId', 'asset_face.personGroupId')
      .where('person_category_member.ownerId', '=', viewerId ?? '')
      .where('person_category_member.categoryId', '=', anyUuid(ids));

  return idsPredicates(eb, filter, {
    matchesAny: (ids) => (viewerId ? eb.exists(byCategory(ids)) : eb.lit(false)),
    matchesAll: (ids) =>
      viewerId
        ? eb.exists(
            byCategory(ids)
              .select('asset_face.assetId')
              .groupBy('asset_face.assetId')
              .having((inner) => inner.fn.count('person_category_member.categoryId').distinct(), '=', ids.length),
          )
        : eb.lit(false),
  });
}

const confirmedPetRows = (eb: AssetExpressionBuilder, ownerId: string | undefined) =>
  eb
    .selectFrom('pet_observation')
    .innerJoin('pet', 'pet.id', 'pet_observation.petId')
    .whereRef('pet_observation.assetId', '=', 'asset.id')
    .where('pet_observation.state', '=', PetObservationState.Confirmed)
    .where((inner) => (ownerId ? inner('pet.ownerId', '=', ownerId) : inner.lit(false)));

function petIdsPredicates(
  eb: AssetExpressionBuilder,
  filter: IdsFilter | undefined,
  ownerId: string | undefined,
): Expression<SqlBool>[] {
  if (filter === undefined) {
    return [];
  }
  const byPet = (ids: string[]) => confirmedPetRows(eb, ownerId).where('pet_observation.petId', '=', anyUuid(ids));
  return idsPredicates(eb, filter, {
    matchesAny: (ids) => eb.exists(byPet(ids)),
    matchesAll: (ids) =>
      eb.exists(
        byPet(ids)
          .select('pet_observation.assetId')
          .groupBy('pet_observation.assetId')
          .having((inner) => inner.fn.count('pet_observation.petId').distinct(), '=', ids.length),
      ),
  });
}

/** FL-2487: by the community's name. An item in no community matches `null` only, as one without a city does. */
function communityPredicates(
  eb: AssetExpressionBuilder,
  filter: SearchFilterBranch['community'],
): Expression<SqlBool>[] {
  if (filter === undefined) {
    return [];
  }
  const { eq, ...conditions } = filter;
  const named = comparisonPredicates(eb, sql<string>`asset_community.name`, eq === null ? conditions : filter);
  const community = (where: Expression<SqlBool>) =>
    sql<SqlBool>`exists (select from asset_community where asset_community."assetId" = asset.id and ${where})`;
  return [
    ...(eq === null ? [eb.not(community(eb.lit(true)))] : []),
    ...(named.length > 0 ? [community(eb.and(named))] : []),
  ];
}

/** The photo of `asset_exif` was taken inside `user_place`. */
export const insideUserPlace = sql<SqlBool>`(
  earth_box(ll_to_earth_public(user_place.latitude, user_place.longitude), user_place."radiusMeters")
    @> ll_to_earth_public(asset_exif.latitude, asset_exif.longitude)
  and earth_distance(
    ll_to_earth_public(user_place.latitude, user_place.longitude),
    ll_to_earth_public(asset_exif.latitude, asset_exif.longitude)) <= user_place."radiusMeters")`;

function namedPlaceIdsPredicates(
  eb: AssetExpressionBuilder,
  filter: IdsFilter | undefined,
  viewerId: string | null | undefined,
): Expression<SqlBool>[] {
  if (filter === undefined) {
    return [];
  }
  const byPlace = (ids: string[]) =>
    eb
      .selectFrom('user_place')
      .where('user_place.ownerId', '=', viewerId ?? '')
      .where('user_place.id', '=', anyUuid(ids))
      .where(insideUserPlace);

  return idsPredicates(eb, filter, {
    matchesAny: (ids) => (viewerId ? eb.exists(byPlace(ids).select('user_place.id')) : eb.lit(false)),
    matchesAll: (ids) =>
      viewerId
        ? eb(
            byPlace(ids).select((inner) => inner.fn.count('user_place.id').distinct().as('count')),
            '=',
            ids.length,
          )
        : eb.lit(false),
  });
}

function landmarkIdsPredicates(eb: AssetExpressionBuilder, filter?: LandmarkIdsFilter): Expression<SqlBool>[] {
  if (filter === undefined) {
    return [];
  }
  const { any, none } = filter;
  if (any === undefined && none === undefined) {
    return [];
  }
  const atLandmark = (ids: string[]) =>
    eb.exists(
      eb
        .selectFrom('asset_landmark')
        .whereRef('asset_landmark.assetId', '=', 'asset.id')
        .where(validLandmarkMatch())
        .where('asset_landmark.landmarkId', 'in', ids),
    );
  return [...(any ? [atLandmark(any)] : []), ...(none ? [eb.not(atLandmark(none))] : [])];
}

function mediaKindsPredicates(filter?: MediaKindsFilter): Expression<SqlBool>[] {
  if (filter === undefined) {
    return [];
  }
  const castKinds = (values: string[]) => sql`${values}::character varying[]`;
  return [
    ...(filter.any ? [sql<SqlBool>`"asset_exif"."mediaKinds" && ${castKinds(filter.any)}`] : []),
    ...(filter.all ? [sql<SqlBool>`"asset_exif"."mediaKinds" @> ${castKinds(filter.all)}`] : []),
    ...(filter.none ? [sql<SqlBool>`not coalesce("asset_exif"."mediaKinds" && ${castKinds(filter.none)}, false)`] : []),
  ];
}

function tagIdsPredicates(eb: AssetExpressionBuilder, filter?: IdsFilter): Expression<SqlBool>[] {
  if (filter === undefined) {
    return [];
  }
  const byTag = (ids: string[]) =>
    tagAssetsOf(eb)
      .innerJoin('tag_closure', 'tag_asset.tagId', 'tag_closure.id_descendant')
      .where('tag_closure.id_ancestor', '=', anyUuid(ids));
  return idsPredicates(eb, filter, {
    matchesAny: (ids) => eb.exists(byTag(ids)),
    matchesAll: (ids) =>
      eb.exists(
        byTag(ids)
          .select('tag_asset.assetId')
          .groupBy('tag_asset.assetId')
          .having((inner) => inner.fn.count('tag_closure.id_ancestor').distinct(), '=', ids.length),
      ),
  });
}

type CaptureDateColumn = 'asset.fileCreatedAt' | 'asset.localDateTime';

/**
 * Evaluates a lower-bound capture date while including year- and decade-precision photos whose range overlaps `from` (FL-936).
 */
export function takenFrom(column: CaptureDateColumn, from: Date, strict = false) {
  const colRef = sql.ref(column);
  const decadeWindowStart = new Date(from);
  decadeWindowStart.setUTCFullYear(decadeWindowStart.getUTCFullYear() - 10);
  const periodBoundary = strict ? new Date(from.getTime() + 1) : from;
  return sql<SqlBool>`(${colRef} ${strict ? sql`>` : sql`>=`} ${from} or (
    asset."dateAccuracy" is not null and ${colRef} > ${decadeWindowStart}
    and ${colRef} + case asset."dateAccuracy" when 'decade' then interval '10 years' else interval '1 year' end > ${periodBoundary}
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

export function comparisonPredicates<TB extends keyof DB, RE extends ReferenceExpression<DB, TB>>(
  eb: ExpressionBuilder<DB, TB>,
  column: RE,
  filter?: ComparisonFilter<OperandValueExpression<DB, TB, RE>>,
): Expression<SqlBool>[] {
  if (filter === undefined) {
    return [];
  }
  const clauses: Expression<SqlBool>[] = [];
  if (filter.eq !== undefined) {
    clauses.push(filter.eq === null ? eb(column, 'is', null) : eb(column, '=', filter.eq));
  }
  if (filter.ne !== undefined) {
    clauses.push(filter.ne === null ? eb(column, 'is not', null) : eb(column, '!=', filter.ne));
  }
  if (filter.lt !== undefined) clauses.push(eb(column, '<', filter.lt));
  if (filter.lte !== undefined) clauses.push(eb(column, '<=', filter.lte));
  if (filter.gt !== undefined) clauses.push(eb(column, '>', filter.gt));
  if (filter.gte !== undefined) clauses.push(eb(column, '>=', filter.gte));
  if (filter.in !== undefined) clauses.push(eb(column, 'in', filter.in));
  if (filter.notIn !== undefined) clauses.push(eb(column, 'not in', filter.notIn));
  return clauses;
}

const LIKE_SPECIAL_CHARS = String.raw`([\\%_])`;
const LIKE_ESCAPE_REPLACEMENT = String.raw`\\\1`;

const escapedLikeText = (value: string) =>
  sql`regexp_replace(f_unaccent(${value}), ${LIKE_SPECIAL_CHARS}, ${LIKE_ESCAPE_REPLACEMENT}, 'g')`;

type PatternStringColumn =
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

/** Contains this text, whatever its case and accents. */
export const containsText = (target: Expression<unknown>, value: string) =>
  sql<SqlBool>`f_unaccent(${target}) ilike ('%' || ${escapedLikeText(value)} || '%')`;

/** Text read from a photo has these words, give or take a misread letter. */
export const hasReadText = (target: Expression<unknown>, words: string) =>
  sql<SqlBool>`f_unaccent(${target}) %>> f_unaccent(${tokenizeForSearch(words).join(' ')})`;

function stringPatternPredicates(
  eb: AssetExpressionBuilder,
  column: PatternStringColumn,
  filter?: StringPatternFilter,
): Expression<SqlBool>[] {
  if (filter === undefined) {
    return [];
  }
  const target = column === 'asset.originalPath' ? displayPathSql() : sql.ref(column);
  const clauses = comparisonPredicates(eb, target, filter);
  if (filter.like !== undefined) {
    clauses.push(containsText(target, filter.like));
  }
  if (filter.notLike !== undefined) {
    clauses.push(
      sql<SqlBool>`(${target} is null or f_unaccent(${target}) not ilike ('%' || ${escapedLikeText(filter.notLike)} || '%'))`,
    );
  }
  if (filter.startsWith !== undefined) {
    clauses.push(sql<SqlBool>`f_unaccent(${target}) ilike (${escapedLikeText(filter.startsWith)} || '%')`);
  }
  if (filter.endsWith !== undefined) {
    clauses.push(sql<SqlBool>`f_unaccent(${target}) ilike ('%' || ${escapedLikeText(filter.endsWith)})`);
  }
  return clauses;
}

function checksumPredicates(eb: AssetExpressionBuilder, filter?: StringFilter): Expression<SqlBool>[] {
  if (filter === undefined) {
    return [];
  }
  return comparisonPredicates(eb, 'asset.checksum', {
    eq: filter.eq === undefined ? undefined : fromChecksum(filter.eq),
    ne: filter.ne === undefined ? undefined : fromChecksum(filter.ne),
    in: filter.in?.map((hex) => fromChecksum(hex)),
    notIn: filter.notIn?.map((hex) => fromChecksum(hex)),
  });
}

const encodedVideoSubquery = (eb: AssetExpressionBuilder) =>
  eb
    .selectFrom('asset_file')
    .whereRef('asset_file.assetId', '=', 'asset.id')
    .where('asset_file.type', '=', AssetFileType.EncodedVideo);

function existsPredicates(
  eb: AssetExpressionBuilder,
  filter: { eq: boolean } | undefined,
  buildSubquery: (builder: AssetExpressionBuilder) => Expression<unknown>,
): Expression<SqlBool>[] {
  if (!filter) {
    return [];
  }
  const predicate = eb.exists(buildSubquery(eb));
  return [filter.eq ? predicate : eb.not(predicate)];
}

function visibilityPredicates(
  filter: ComparisonFilter<AssetVisibility> = {},
  revealOwnerId?: string,
): Expression<SqlBool>[] {
  const clauses: Expression<SqlBool>[] = [];
  if (filter.eq !== undefined && filter.eq !== null) {
    clauses.push(visibilityIs(filter.eq, 'asset', revealOwnerId));
  }
  if (filter.ne !== undefined && filter.ne !== null) {
    clauses.push(sql<SqlBool>`not ${visibilityIs(filter.ne, 'asset', revealOwnerId)}`);
  }
  if (filter.in !== undefined) {
    clauses.push(visibilityIn(filter.in, 'asset', revealOwnerId));
  }
  if (filter.notIn !== undefined) {
    clauses.push(sql<SqlBool>`not ${visibilityIn(filter.notIn, 'asset', revealOwnerId)}`);
  }
  return clauses;
}

export const isPanoramaAsset = sql<SqlBool>`(
  "asset"."type" = ${sql.lit(AssetType.Image)}
  and (
    coalesce("asset_exif"."projectionType", '') in ('EQUIRECTANGULAR', 'CYLINDRICAL')
    or lower("asset"."originalFileName") like '%.insp'
    or coalesce("asset_exif"."mediaKinds" && '{panorama,spherical}'::character varying[], false)
  )
)`;

const SCREENSHOT_NAME_REGEX =
  'screen[ _-]?shot|screen[ _-]?capture|bildschirmfoto|captura de pantalla|capture d.[ée]cran|schermafbeelding|schermata|スクリーンショット|屏幕截图|截屏|스크린샷';

export const isScreenshotAsset = sql<SqlBool>`(
  "asset"."type" = ${sql.lit(AssetType.Image)}
  and (
    "asset"."originalFileName" ~* ${SCREENSHOT_NAME_REGEX}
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

function captureDatePredicates(
  eb: AssetExpressionBuilder,
  column: CaptureDateColumn,
  filter?: DateFilter,
): Expression<SqlBool>[] {
  if (filter === undefined) {
    return [];
  }
  const { gt, gte, ...others } = filter;
  return [
    ...comparisonPredicates(eb, column, others),
    ...(gt === undefined ? [] : [takenFrom(column, gt, true)]),
    ...(gte === undefined ? [] : [takenFrom(column, gte)]),
  ];
}

function branchPredicates(
  eb: AssetExpressionBuilder,
  branch: SearchFilterBranch,
  viewerId: string | undefined,
  revealOwnerId?: string,
  privateViewerId: string | null | undefined = viewerId,
  paletteViewerId: string | null | undefined = privateViewerId,
): Expression<SqlBool>[] {
  const { encodedVideoPath } = branch;
  const ocrWords = branch.ocr?.matches;

  return [
    ...(branch.text
      ? [
          eb.or(
            [
              { originalFileName: { like: branch.text.contains } },
              { description: { like: branch.text.contains } },
              { originalPath: { like: branch.text.contains } },
              { ocr: { matches: branch.text.contains } },
            ].flatMap((sub) => branchPredicates(eb, sub, viewerId, revealOwnerId, privateViewerId, paletteViewerId)),
          ),
        ]
      : []),
    ...comparisonPredicates(eb, 'asset.id', branch.id),
    ...comparisonPredicates(eb, 'asset.libraryId', branch.libraryId),
    ...comparisonPredicates(eb, 'asset.type', branch.type),
    ...visibilityPredicates(branch.visibility, revealOwnerId),
    ...(branch.isFavorite
      ? [
          viewerId
            ? sql<boolean>`(${favoriteFor(viewerId)}) = ${branch.isFavorite.eq}`
            : eb('asset.isFavorite', '=', branch.isFavorite.eq),
        ]
      : []),
    ...(branch.isOffline ? [eb('asset.isOffline', '=', branch.isOffline.eq)] : []),
    ...(branch.isMotion ? [eb('asset.livePhotoVideoId', branch.isMotion.eq ? 'is not' : 'is', null)] : []),
    ...existsPredicates(eb, branch.isEncoded, encodedVideoSubquery),
    ...existsPredicates(eb, branch.hasAlbums, albumAssetsOf),
    ...existsPredicates(eb, branch.hasPeople, visibleFacesOf),
    ...existsPredicates(eb, branch.hasTags, tagAssetsOf),
    ...boolPredicates(branch.isPanorama, isPanoramaAsset),
    ...boolPredicates(branch.isScreenshot, isScreenshotAsset),
    ...communityPredicates(eb, branch.community),
    ...comparisonPredicates(eb, 'asset_exif.city', branch.city),
    ...comparisonPredicates(eb, 'asset_exif.state', branch.state),
    ...comparisonPredicates(eb, 'asset_exif.country', branch.country),
    ...stringPatternPredicates(eb, 'asset_exif.make', branch.make),
    ...stringPatternPredicates(eb, 'asset_exif.model', branch.model),
    ...stringPatternPredicates(eb, 'asset_exif.lensModel', branch.lensModel),
    ...stringPatternPredicates(eb, 'asset_exif.description', branch.description),
    ...statePredicates(eb, branch.descriptionStatus, privateViewerId, (status) => descriptionStatusIs(status)),
    ...statePredicates(
      eb,
      branch.sensitivity,
      privateViewerId,
      (state) => sql<SqlBool>`(asset.type = ${sql.lit(AssetType.Image)} and ${sensitivityIs(state)})`,
    ),
    ...stringPatternPredicates(eb, 'asset_exif.title', branch.title),
    ...stringPatternPredicates(eb, 'asset_exif.artist', branch.artist),
    ...stringPatternPredicates(eb, 'asset.originalFileName', branch.originalFileName),
    ...stringPatternPredicates(eb, 'asset.originalPath', branch.originalPath),
    ...(ocrWords !== undefined
      ? [
          eb.or([
            eb.exists(
              eb
                .selectFrom('ocr_search')
                .whereRef('ocr_search.assetId', '=', 'asset.id')
                .where(hasReadText(sql.ref('ocr_search.text'), ocrWords)),
            ),
            eb.exists(
              eb
                .selectFrom('asset_print_back')
                .whereRef('asset_print_back.frontAssetId', '=', 'asset.id')
                .where(hasReadText(sql.ref('asset_print_back.searchText'), ocrWords)),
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
            encodedVideoSubquery(eb)
              .where('asset_file.isEdited', '=', false)
              .where((inner) => inner.and(comparisonPredicates(inner, 'asset_file.path', encodedVideoPath))),
          ),
        ]
      : []),
  ];
}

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

  const topPredicates = branchPredicates(eb, filter, viewerId, revealOwnerId, privateViewerId, paletteViewerId);
  const orBranches = filter.or ?? [];
  if (orBranches.length > 0) {
    topPredicates.push(
      eb.or(
        orBranches.map((branch) =>
          eb.and([
            ...branchPredicates(eb, branch, viewerId, revealOwnerId, privateViewerId, paletteViewerId),
            ...(branchScope?.(branch) ?? []),
          ]),
        ),
      ),
    );
  }
  return topPredicates.length > 0 ? eb.and(topPredicates) : eb.lit(true);
}

const branchRequestsHidden = (branch: { visibility?: ComparisonFilter<AssetVisibility> }): boolean =>
  branch.visibility?.eq === AssetVisibility.Hidden || branch.visibility?.in?.includes(AssetVisibility.Hidden) === true;

const filterRequestsHidden = (filter: SearchFilter): boolean =>
  branchRequestsHidden(filter) || (filter.or?.some(branchRequestsHidden) ?? false);

export function searchAssetBuilder(kysely: Kysely<DB>, options: AssetSearchBuilderV3Options, scope?: AssetSearchScope) {
  const effectiveScope: AssetSearchScope = scope ?? {
    userIds: options.userIds ?? [],
    lockedOwnerId: options.userIds?.[0] ?? '',
    viewingUserId: options.viewingUserId,
  };
  const filter = options.filter ?? {};
  const orBranches = filter.or ?? [];
  const viewerId = effectiveScope.viewingUserId ?? (effectiveScope.lockedOwnerId || undefined);

  const ownershipClause = (eb: AssetExpressionBuilder) =>
    viewerId
      ? eb.and([eb('asset.ownerId', '=', anyUuid(effectiveScope.userIds)), partnerVisibleInSearch(eb, viewerId)])
      : eb('asset.ownerId', '=', anyUuid(effectiveScope.userIds));

  const topConfined = isAlbumConfined(filter);
  const libraryScope = options.libraryScope ?? filter.libraryScope;
  const anyBranchConfined = orBranches.some((branch) => isAlbumConfined(branch));
  const applyPerBranchScope = !topConfined && anyBranchConfined;
  const applyGlobalScope = !topConfined && !anyBranchConfined;

  return kysely
    .withPlugin(deduplicateJoins)
    .selectFrom('asset')
    .$if(Boolean(libraryScope) || applyGlobalScope, (q) =>
      q.where(libraryScopePredicate(libraryScope ?? LibraryScope.Personal)),
    )
    .leftJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
    .$call((q) => withHiddenContentFilter(q, options))
    .$if(Boolean(options.imageEnrichment), (q) => withImageEnrichmentFilter(q, options.imageEnrichment!))
    .$if(Boolean(options.withExif), (q) => q.select(exifJsonProjection))
    .$if(Boolean(effectiveScope.ownerOnly), (q) => q.where('asset.ownerId', '=', anyUuid(effectiveScope.userIds)))
    .$if(applyGlobalScope && !effectiveScope.ownerOnly, (q) => q.where(ownershipClause))
    .where(notLockedOrOwnedBy(effectiveScope.lockedOwnerId || undefined, 'asset'))
    .$if(!filterRequestsHidden(filter), (q) => q.where('asset.visibility', '!=', sql.lit(AssetVisibility.Hidden)))
    .$if(Boolean(effectiveScope.sharedLink), (q) => q.where('asset.deletedAt', 'is', null))
    .$if(!effectiveScope.sharedLink && Boolean(viewerId), (q) => q.where((eb) => excludeOthersTrash(eb, viewerId!)))
    .$if(!applyGlobalScope, (q) =>
      q.where(sql<boolean>`not ${hiddenFromOthers(effectiveScope.sharedLink ? null : viewerId, 'asset')}`),
    )
    .$if(Boolean(effectiveScope.lockedMotion), (q) =>
      q.where((eb) => eb.not(isMotionOfLockedStill(eb, effectiveScope.lockedMotion!.lockedOwnerId))),
    )
    .where(sql<SqlBool>`not ${isPrintBack('asset')}`)
    .$if(Boolean(options.withFaces || options.withPeople), (q) =>
      q.select(withFacesAndPeople({ viewingUserId: effectiveScope.viewingUserId! })),
    )
    .$if(options.withStacked === false, (q) => q.where('asset.stackId', 'is', null))
    .where((eb) =>
      searchFilterPredicate(
        eb,
        filter,
        viewerId,
        options.revealLockedOwnerId,
        (branch) =>
          applyPerBranchScope && !isAlbumConfined(branch)
            ? [ownershipClause(eb), ...(!libraryScope ? [libraryScopePredicate(LibraryScope.Personal)] : [])]
            : [],
        { privateViewerId: effectiveScope.sharedLink ? null : viewerId },
      ),
    );
}

const ORDER_COLUMN_SPEC = {
  [SearchOrderField.FileCreatedAt]: { column: 'asset.fileCreatedAt', nullable: false },
  [SearchOrderField.LocalDateTime]: { column: 'asset.localDateTime', nullable: false },
  [SearchOrderField.FileSizeInBytes]: { column: 'asset_exif.fileSizeInByte', nullable: true },
  [SearchOrderField.Rating]: { column: 'asset_exif.rating', nullable: true },
} as const;

export function withSearchOrder(qb: ReturnType<typeof searchAssetBuilder>, order?: SearchOrder) {
  const { field, direction } = order ?? DEFAULT_SEARCH_ORDER;
  const spec = ORDER_COLUMN_SPEC[field];
  return qb
    .orderBy(spec.column, (ob) => {
      const dir = direction === AssetOrder.Asc ? ob.asc() : ob.desc();
      return spec.nullable ? dir.nullsLast() : dir;
    })
    .orderBy('asset.id', direction);
}

// ---------------------------------------------------------------------------
// SQL snapshot generator fixtures for V3 search endpoints
// ---------------------------------------------------------------------------

const defaultScopeFixture: AssetSearchScope = { userIds: [DummyValue.UUID], lockedOwnerId: DummyValue.UUID };
const pageTake100 = { take: 100 };

const v3MetadataFixture = (
  name: string,
  options: Record<string, unknown>,
  pagination: Record<string, unknown> = pageTake100,
): GenerateSqlQueries => ({
  name,
  params: [pagination, options, defaultScopeFixture],
});

export const searchMetadataV3Examples: GenerateSqlQueries[] = [
  v3MetadataFixture('baseline', {}),
  v3MetadataFixture('or-mixed-scope', {
    filter: { or: [{ albumIds: { any: [DummyValue.UUID] } }, { city: { eq: DummyValue.STRING } }] },
  }),
  v3MetadataFixture('or-exif-only', { filter: { or: [{ city: { eq: DummyValue.STRING } }] } }),
  v3MetadataFixture('string-eq-null', { filter: { city: { eq: null } } }),
  v3MetadataFixture('string-pattern-like', { filter: { description: { like: DummyValue.STRING } } }),
  v3MetadataFixture('string-pattern-notLike', { filter: { description: { notLike: DummyValue.STRING } } }),
  v3MetadataFixture('string-pattern-startsWith', { filter: { originalFileName: { startsWith: DummyValue.STRING } } }),
  v3MetadataFixture('string-pattern-camera', { filter: { make: { like: DummyValue.STRING } } }),
  v3MetadataFixture('string-similarity-ocr', { filter: { ocr: { matches: DummyValue.STRING } } }),
  v3MetadataFixture('ids-any', { filter: { albumIds: { any: [DummyValue.UUID] } } }),
  v3MetadataFixture('ids-all', { filter: { personIds: { all: [DummyValue.UUID, DummyValue.UUID_1] } } }),
  v3MetadataFixture('ids-all-single', { filter: { albumIds: { all: [DummyValue.UUID] } } }),
  v3MetadataFixture('ids-none', { filter: { tagIds: { none: [DummyValue.UUID] } } }),
  v3MetadataFixture('ids-tags-all', { filter: { tagIds: { all: [DummyValue.UUID, DummyValue.UUID_1] } } }),
  v3MetadataFixture('ids-pets-any', { filter: { petIds: { any: [DummyValue.UUID] } } }),
  v3MetadataFixture('ids-pets-all', { filter: { petIds: { all: [DummyValue.UUID, DummyValue.UUID_1] } } }),
  v3MetadataFixture('has-albums-false', { filter: { hasAlbums: { eq: false } } }),
  v3MetadataFixture('is-encoded', { filter: { isEncoded: { eq: true } } }),
  v3MetadataFixture('number-range', { filter: { fileSizeInBytes: { gte: 100, lte: 1000 } } }),
  v3MetadataFixture('date-eq', { filter: { takenAt: { eq: DummyValue.DATE } } }),
  v3MetadataFixture('date-range', { filter: { takenAt: { gte: DummyValue.DATE, lt: DummyValue.DATE } } }),
  v3MetadataFixture('local-date-range', { filter: { localDateTime: { gte: DummyValue.DATE, lt: DummyValue.DATE } } }),
  v3MetadataFixture('order-fileSize-noExif', {
    order: { field: SearchOrderField.FileSizeInBytes, direction: AssetOrder.Desc },
    withExif: false,
  }),
  v3MetadataFixture('order-rating-withExif', {
    order: { field: SearchOrderField.Rating, direction: AssetOrder.Asc },
    withExif: true,
  }),
  v3MetadataFixture('or-branches', {
    filter: { or: [{ isFavorite: { eq: true } }, { personIds: { any: [DummyValue.UUID] } }] },
  }),
  v3MetadataFixture('or-with-top-level', {
    filter: {
      takenAt: { gte: DummyValue.DATE, lt: DummyValue.DATE },
      or: [{ isFavorite: { eq: true } }, { albumIds: { any: [DummyValue.UUID] } }],
    },
  }),
  v3MetadataFixture('cursor-offset', { filter: { isFavorite: { eq: true } } }, { take: 100, skip: 100 }),
];

export const searchRandomV3Examples: GenerateSqlQueries[] = [
  { name: 'baseline', params: [100, {}, defaultScopeFixture] },
  { name: 'with-filter', params: [100, { filter: { isFavorite: { eq: true } } }, defaultScopeFixture] },
];

export const searchSmartV3Examples: GenerateSqlQueries[] = [
  v3MetadataFixture('baseline', { embedding: DummyValue.VECTOR }),
  v3MetadataFixture('with-filter', {
    embedding: DummyValue.VECTOR,
    filter: { takenAt: { gte: DummyValue.DATE, lt: DummyValue.DATE } },
  }),
  v3MetadataFixture('cursor-offset', { embedding: DummyValue.VECTOR }, { take: 100, skip: 100 }),
];

export const searchStatisticsV3Examples: GenerateSqlQueries[] = [
  { name: 'baseline', params: [{}, defaultScopeFixture] },
  {
    name: 'with-filter',
    params: [
      { filter: { takenAt: { gte: DummyValue.DATE, lt: DummyValue.DATE }, fileSizeInBytes: { gte: 100 } } },
      defaultScopeFixture,
    ],
  },
  {
    name: 'with-or',
    params: [{ filter: { or: [{ isFavorite: { eq: true } }, { hasAlbums: { eq: false } }] } }, defaultScopeFixture],
  },
];

// ---------------------------------------------------------------------------
// NSFW, hidden-content suppression, owner Locked rules & landmarks
// ---------------------------------------------------------------------------

export const nsfwAssetIdExists = (assetId: Expression<unknown>) => sql<boolean>`exists (
  select 1 from public.asset as nsfw_asset
  where nsfw_asset.id = ${assetId} and nsfw_asset.is_nsfw = true
)`;

const nsfwFlagged = (assetAlias = 'asset') => sql<boolean>`${sql.ref(`${assetAlias}.is_nsfw`)} is true`;

export function withNsfwAssets<O>(qb: SelectQueryBuilder<DB, any, O>, assetAlias = 'asset') {
  return qb.where(nsfwFlagged(assetAlias));
}

export function withoutNsfwAssets<O>(qb: SelectQueryBuilder<DB, any, O>, assetAlias = 'asset') {
  return qb.where(sql<boolean>`not (${nsfwFlagged(assetAlias)})`);
}

const nsfwOnlySuppression: HiddenContentFilter = {
  userId: '',
  includeNsfw: true,
  tagIds: [],
  personIds: [],
  petIds: [],
  scope: 'visible',
};

export const getHiddenContentFilter = (options?: HiddenContentQueryOptions): HiddenContentFilter | undefined =>
  options?.onlyHiddenContent ?? options?.hiddenContent ?? (options?.excludeNsfw ? nsfwOnlySuppression : undefined);

const ownerScopeClause = (filter: HiddenContentFilter, alias: string) =>
  filter.scope === 'owned' ? sql<boolean>`${sql.ref(`${alias}.ownerId`)} = ${asUuid(filter.userId)}` : sql`true`;

/**
 * Limits one lookup to the filter's owner. `excluded`: the caller writes `not (…)` around the lookup, and then the
 * owner must be tested inside it. PostgreSQL turns `not exists (…)` into one anti-join, but runs
 * `not (owner = … and exists (…))` once for every photo: 11 s instead of 1 s over a million (FL-2529).
 */
const scopedLookup = (
  filter: HiddenContentFilter,
  alias: string,
  excluded: boolean,
  lookup: RawBuilder<unknown>,
): RawBuilder<boolean> => {
  const owned = ownerScopeClause(filter, alias);
  return excluded ? sql<boolean>`exists (${lookup} and ${owned})` : sql<boolean>`(${owned} and exists (${lookup}))`;
};

const collectHiddenContentPredicates = (
  filter: HiddenContentFilter,
  alias = 'asset',
  excluded = false,
): RawBuilder<boolean>[] => {
  const predicates: RawBuilder<boolean>[] = [];

  if (filter.includeNsfw) {
    predicates.push(nsfwFlagged(alias));
  }

  if (filter.tagIds.length > 0) {
    predicates.push(
      scopedLookup(
        filter,
        alias,
        excluded,
        sql`
      select 1
      from tag_asset
      inner join tag_closure on tag_closure.id_descendant = tag_asset."tagId"
      where tag_asset."assetId" = ${sql.ref(`${alias}.id`)}
        and tag_closure.id_ancestor = ${anyUuid(filter.tagIds)}`,
      ),
    );
  }

  if (filter.personIds.length > 0) {
    predicates.push(
      scopedLookup(
        filter,
        alias,
        excluded,
        sql`
      select 1
      from asset_face
      where asset_face."assetId" = ${sql.ref(`${alias}.id`)}
        and asset_face."personGroupId" = ${anyUuid(filter.personIds)}
        and asset_face."deletedAt" is null
        and asset_face."isVisible" is true`,
      ),
      scopedLookup(
        filter,
        alias,
        excluded,
        sql`
      select 1
      from video_face
      where video_face."personGroupId" = ${anyUuid(filter.personIds)}
        and video_face."assetId" = ${sql.ref(`${alias}.id`)}`,
      ),
    );
  }

  if (filter.petIds.length > 0) {
    predicates.push(
      scopedLookup(
        filter,
        alias,
        excluded,
        sql`
      select 1
      from pet_observation
      inner join pet on pet.id = pet_observation."petId"
      where pet_observation."assetId" = ${sql.ref(`${alias}.id`)}
        and pet_observation."petId" = ${anyUuid(filter.petIds)}
        and pet_observation.state = ${PetObservationState.Confirmed}
        and pet."ownerId" = ${asUuid(filter.userId)}`,
      ),
    );
  }

  return predicates;
};

const hiddenContentMatches = (filter: HiddenContentFilter, alias = 'asset'): RawBuilder<boolean> => {
  const predicates = collectHiddenContentPredicates(filter, alias);
  return predicates.length === 0 ? sql<boolean>`false` : sql<boolean>`(${sql.join(predicates, sql` or `)})`;
};

const assetIdMatchesPredicate = (assetId: Expression<unknown>, predicate: RawBuilder<boolean>) => sql<boolean>`exists (
    select 1
    from asset as hidden_content_asset
    where hidden_content_asset.id = ${assetId}
      and ${predicate}
  )`;

export const hiddenContentAssetIdExists = (assetId: Expression<unknown>, filter: HiddenContentFilter) =>
  assetIdMatchesPredicate(assetId, hiddenContentMatches(filter, 'hidden_content_asset'));

export const hiddenContentBookmarkIdExists = (bookmarkId: Expression<unknown>, filter: HiddenContentFilter) =>
  filter.tagIds.length === 0
    ? sql<boolean>`false`
    : sql<boolean>`exists (
        select 1 from bookmark as hidden_content_bookmark
        where hidden_content_bookmark.id = ${bookmarkId}
          and ${ownerScopeClause(filter, 'hidden_content_bookmark')}
          and exists (
            select 1 from bookmark_tag
            inner join tag_closure on tag_closure.id_descendant = bookmark_tag."tagId"
            where bookmark_tag."bookmarkId" = hidden_content_bookmark.id
              and tag_closure.id_ancestor = ${anyUuid(filter.tagIds)}
          )
      )`;

type SuppressionKey = 'tagIds' | 'personIds' | 'petIds';

const ownerSuppressionUuidSubquery = (key: SuppressionKey) =>
  sql`(select (jsonb_path_query(owner_rules.value, ${sql.lit(`$.privacy.suppression.${key}[*]`)}) #>> '{}')::uuid)`;

/** Each Locked rule on its own; `isHidden` tests the id before it against the tags, people or pets the owner hides. */
const ownerRuleMatches = (
  assetId: Expression<unknown>,
  ownerId: Expression<unknown>,
  isHidden: (key: SuppressionKey) => RawBuilder<unknown>,
) => [
  sql<boolean>`exists (
          select 1
          from tag_asset
          inner join tag_closure on tag_closure.id_descendant = tag_asset."tagId"
          where tag_asset."assetId" = ${assetId}
            and tag_closure.id_ancestor ${isHidden('tagIds')}
        )`,
  sql<boolean>`exists (
          select 1
          from asset_face
          where asset_face."assetId" = ${assetId}
            and asset_face."personGroupId" ${isHidden('personIds')}
            and asset_face."deletedAt" is null
            and asset_face."isVisible" is true
        )`,
  sql<boolean>`exists (
          select 1
          from video_face
          where video_face."personGroupId" ${isHidden('personIds')}
            and video_face."assetId" = ${assetId}
        )`,
  sql<boolean>`exists (
          select 1
          from pet_observation
          inner join pet on pet.id = pet_observation."petId"
          where pet_observation."assetId" = ${assetId}
            and pet_observation."petId" ${isHidden('petIds')}
            and pet_observation.state = ${sql.lit(PetObservationState.Confirmed)}
            and pet."ownerId" = ${ownerId}
        )`,
];

export const matchesOwnerRules = (assetId: Expression<unknown>, ownerId: Expression<unknown>) => sql<boolean>`exists (
    select 1
    from user_metadata as owner_rules
    where owner_rules."userId" = ${ownerId}
      and owner_rules.key = ${sql.lit(UserMetadataKey.Preferences)}
      and (
        ${sql.join(
          ownerRuleMatches(assetId, ownerId, (key) => sql`in ${ownerSuppressionUuidSubquery(key)}`),
          sql`
        or `,
        )}
      )
  )`;

const studioExportMatchesOwnerRules = (assetId: Expression<unknown>) => sql<boolean>`exists (
    with recursive owner_rules_lineage ("assetId") as (
      select owner_rules_source."assetId"
      from studio_export_version as owner_rules_export
      inner join studio_export_version_source as owner_rules_source on owner_rules_source."versionId" = owner_rules_export.id
      where owner_rules_export."resultAssetId" = ${assetId}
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

export const hiddenByOwnerRules = (assetAlias = 'asset') =>
  sql<boolean>`(${matchesOwnerRules(sql.ref(`${assetAlias}.id`), sql.ref(`${assetAlias}.ownerId`))} or ${studioExportMatchesOwnerRules(sql.ref(`${assetAlias}.id`))})`;

/**
 * `not hiddenByOwnerRules(assetAlias)` for a query that reads only assets of `ownerId`; the caller must keep it to
 * that one owner. The owner's hidden tags, people and pets are read once for the whole query (an array, so whatever
 * the join order) instead of again for each asset, and every rule is its own top-level NOT EXISTS, which PostgreSQL
 * can turn into an anti-join.
 */
export const notHiddenByRulesOf = (ownerId: string, assetAlias = 'asset') => {
  const assetId = sql.ref(`${assetAlias}.id`);
  const isHidden = (key: SuppressionKey) => sql`= any(array(
      select (jsonb_path_query(owner_rules.value, ${sql.lit(`$.privacy.suppression.${key}[*]`)}) #>> '{}')::uuid
      from user_metadata as owner_rules
      where owner_rules."userId" = ${asUuid(ownerId)} and owner_rules.key = ${sql.lit(UserMetadataKey.Preferences)}))`;
  // the sources of an export keep the rules of whoever owns them, so these are checked one export at a time
  const fromHiddenSource = sql<boolean>`exists (
    select 1 from studio_export_version as hidden_export
    where hidden_export."resultAssetId" = ${assetId}
      and hidden_export.state = ${sql.lit(StudioExportVersionState.Published)}
      and ${studioExportMatchesOwnerRules(sql.ref('hidden_export.resultAssetId'))}
  )`;
  const rules = [...ownerRuleMatches(assetId, asUuid(ownerId), isHidden), fromHiddenSource];
  return sql<boolean>`(${sql.join(
    rules.map((rule) => sql`not ${rule}`),
    sql` and `,
  )})`;
};

/** FL-2490: Locked itself, or hidden by its owner's Locked rules; the same for a session and for a background job. */
export const needsPin = (assetAlias = 'asset') =>
  sql<boolean>`(${isLocked(assetAlias)} or ${hiddenByOwnerRules(assetAlias)})`;

export const hiddenFromOthers = (viewerId: string | null | undefined, assetAlias = 'asset') =>
  viewerId
    ? sql<boolean>`(${sql.ref(`${assetAlias}.ownerId`)} != ${asUuid(viewerId)} and ${hiddenByOwnerRules(assetAlias)})`
    : hiddenByOwnerRules(assetAlias);

export const landmarkInferenceEligible = (alias = 'asset') => sql<boolean>`(
  ${isTimelineVisible(alias)} and ${libraryScopePredicate(LibraryScope.Personal, alias)}
  and ${sql.ref(`${alias}.type`)} = ${AssetType.Image}
  and ${sql.ref(`${alias}.deletedAt`)} is null
  and not ${hiddenByOwnerRules(alias)}
)`;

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

export const hiddenContentOrOthersRules = (options: HiddenContentQueryOptions = {}, assetAlias = 'asset') => {
  const filter = getHiddenContentFilter(options);
  const predicates: RawBuilder<boolean>[] = [];
  if (filter) {
    predicates.push(hiddenContentMatches(filter, assetAlias));
  }
  if (options.othersRulesViewerId !== undefined) {
    predicates.push(hiddenFromOthers(options.othersRulesViewerId, assetAlias));
  }
  if (predicates.length === 0) {
    return;
  }
  return predicates.length === 1 ? predicates[0] : sql<boolean>`(${sql.join(predicates, sql` or `)})`;
};

export const hiddenAssetIdExists = (assetId: Expression<unknown>, options: HiddenContentQueryOptions = {}) => {
  const predicate = hiddenContentOrOthersRules(options, 'hidden_content_asset');
  return predicate ? assetIdMatchesPredicate(assetId, predicate) : undefined;
};

export const hiddenFromSession = (options: HiddenContentQueryOptions = {}, assetAlias = 'asset') => {
  const unrevealedLock = sql<boolean>`not ${revealedLockScope(options.revealLockedOwnerId, assetAlias)}`;
  const filter = options.onlyHiddenContent ? undefined : getHiddenContentFilter(options);
  const clauses: RawBuilder<boolean>[] = [unrevealedLock];
  if (filter) {
    clauses.push(hiddenContentMatches(filter, assetAlias));
  }
  if (options.othersRulesViewerId !== undefined) {
    clauses.push(hiddenFromOthers(options.othersRulesViewerId, assetAlias));
  }
  return clauses.length === 1 ? unrevealedLock : sql<boolean>`(${sql.join(clauses, sql` or `)})`;
};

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

export const memoryItemStillInSpace = (memoryAlias = 'memory', assetAlias = 'asset') => sql<boolean>`(
      ${sql.ref(`${memoryAlias}.sourceSpaceId`)} is null
      or (
        exists (
          select from album_asset as space_item
          where space_item."albumId" = ${sql.ref(`${memoryAlias}.sourceSpaceId`)}
            and space_item."assetId" = ${sql.ref(`${assetAlias}.id`)}
        )
        and not ${nsfwFlagged(assetAlias)}
        and not ${hiddenByOwnerRules(assetAlias)}
      )
    )`;

export function withHiddenContentOnly<QDB, TB extends keyof QDB, O>(
  qb: SelectQueryBuilder<QDB, TB, O>,
  filter: HiddenContentFilter,
  assetAlias = 'asset',
) {
  return qb.where(hiddenContentMatches(filter, assetAlias));
}

export function withoutHiddenContent<QDB, TB extends keyof QDB, O>(
  qb: SelectQueryBuilder<QDB, TB, O>,
  filter: HiddenContentFilter,
  assetAlias = 'asset',
) {
  // Emit separate top-level NOT EXISTS conjuncts so PostgreSQL can plan hash/merge anti-joins.
  let query = qb;
  for (const predicate of collectHiddenContentPredicates(filter, assetAlias, true)) {
    query = query.where(sql<boolean>`not (${predicate})`);
  }
  return query;
}

export function withHiddenContentFilter<QDB, TB extends keyof QDB, O>(
  qb: SelectQueryBuilder<QDB, TB, O>,
  options?: HiddenContentQueryOptions,
  assetAlias = 'asset',
) {
  const othersViewer = options?.othersRulesViewerId;
  const scoped =
    othersViewer === undefined
      ? qb
      : options?.sharedSpaceLockedViewerId && options?.sharedSpaceLockedAlbumIds?.length
        ? qb.where(
            sql<boolean>`(not ${hiddenFromOthers(othersViewer, assetAlias)} or ${isSpaceSharedLocked(options.sharedSpaceLockedViewerId, options.sharedSpaceLockedAlbumIds, assetAlias)})`,
          )
        : qb.where(sql<boolean>`not ${hiddenFromOthers(othersViewer, assetAlias)}`);
  const filter = getHiddenContentFilter(options);
  if (!filter) {
    return scoped;
  }
  return options?.onlyHiddenContent
    ? withHiddenContentOnly(scoped, filter, assetAlias)
    : withoutHiddenContent(scoped, filter, assetAlias);
}

/**
 * Runs a count over every photo a person has. PostgreSQL counts 0.1 of cost for each row one process hands another,
 * so it read a million photos on one core however many were free: 4.6 s for the towns, 1.5 s with these (FL-2529).
 */
export const overWholeLibrary = <T>(db: Kysely<DB>, count: (tx: Kysely<DB>) => Promise<T>): Promise<T> =>
  db.transaction().execute(async (tx) => {
    await preferSeveralCores(tx);
    return count(tx);
  });

/** The same for the rest of a transaction that is already open. */
export const preferSeveralCores = (tx: Kysely<DB>) =>
  sql`select set_config('parallel_tuple_cost', '0.001', true), set_config('work_mem', '64MB', true)`.execute(tx);

// ---------------------------------------------------------------------------
// Tag visibility & ML enrichment filters
// ---------------------------------------------------------------------------

const taggedAssetExists = (tagId: Expression<unknown>) => sql<boolean>`exists (
      select 1
      from tag_closure
      inner join tag_asset on tag_asset."tagId" = tag_closure.id_descendant
      where tag_closure.id_ancestor = ${tagId}
    )`;

const visibleTaggedAssetExists = (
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

const visibleTaggedBookmarkExists = (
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

export const tagHasVisibleAssetOrNoAssets = (
  tagId: Expression<unknown>,
  filter?: HiddenContentFilter,
  { hideLocked = false }: { hideLocked?: boolean } = {},
) =>
  filter || hideLocked
    ? sql<boolean>`(
        not (${taggedAssetExists(tagId)} or ${taggedBookmarkExists(tagId)})
        or ${visibleTaggedAssetExists(tagId, filter, hideLocked)}
        or ${visibleTaggedBookmarkExists(tagId, filter, hideLocked)}
      )`
    : sql<boolean>`true`;

export const tagIsSuppressed = (tagId: Expression<unknown>, suppressedTagIds: string[]) => sql<boolean>`exists (
      select 1
      from tag_closure
      where tag_closure.id_descendant = ${tagId}
        and tag_closure.id_ancestor = ${anyUuid(suppressedTagIds)}
    )`;

const mlEnrichmentMetadataExists = (assetAlias: string, predicate: ReturnType<typeof sql>) => sql<boolean>`exists (
      select 1
      from asset_metadata
      where asset_metadata."assetId" = ${sql.ref(`${assetAlias}.id`)}
        and asset_metadata.key = ${AssetMetadataKey.MlEnrichment}
        and ${predicate}
    )`;

const hasTagValue = (assetAlias: string, tagValue: string) => sql<boolean>`exists (
      select 1
      from tag_asset
      inner join tag on tag.id = tag_asset."tagId"
      where tag_asset."assetId" = ${sql.ref(`${assetAlias}.id`)}
        and tag.value = ${tagValue}
    )`;

const mlEnrichmentOf = (assetAlias: string) => sql`(
      select asset_metadata.value
      from asset_metadata
      where asset_metadata."assetId" = ${sql.ref(`${assetAlias}.id`)}
        and asset_metadata.key = ${AssetMetadataKey.MlEnrichment}
    )`;

/**
 * FL-2484: whether an item is in one state of the sensitivity review. `enrichment` is its `ml-enrichment` metadata
 * value (null without one): a filter looks it up per item, a count has it joined.
 */
export const sensitivityIs = (
  state: SearchSensitivity,
  assetAlias = 'asset',
  enrichment: RawBuilder<unknown> = mlEnrichmentOf(assetAlias),
): RawBuilder<boolean> => {
  switch (state) {
    case SearchSensitivity.Flagged: {
      return nsfwFlagged(assetAlias);
    }
    case SearchSensitivity.NeedsReview: {
      return sql`((${nsfwFlagged(assetAlias)} and ${enrichment} is not null and ${enrichment} #> '{nsfwDetection,review}' is null)
        or ${hasTagValue(assetAlias, 'nsfw_review')})`;
    }
    case SearchSensitivity.Reviewed: {
      return sql`(${enrichment} #> '{nsfwDetection,review}' is not null)`;
    }
    case SearchSensitivity.Overridden: {
      return sql`coalesce(${enrichment} #>> '{nsfwDetection,review,action}' in ('marked-safe', 'marked-nsfw'), false)`;
    }
    case SearchSensitivity.Failed: {
      return sql`(${enrichment} #>> '{nsfwDetection,status}' is not distinct from 'failed')`;
    }
    case SearchSensitivity.NotChecked: {
      return sql`(${enrichment} #>> '{nsfwDetection,status}' is distinct from 'success')`;
    }
  }
};

const trimmedText = (text: Expression<unknown>) => sql`btrim(${text}, E' \\t\\r\\n')`;

/** A generated description is stored as this block; anything around it, or a changed one, somebody wrote. */
const generatedDescriptionBlock = (enrichment: RawBuilder<unknown>) =>
  sql`case when ${enrichment} #>> '{description,status}' = 'success' and ${enrichment} #>> '{description,appliedDescriptionHash}' is not null
      then ${`${GENERATED_DESCRIPTION_MARK} `}::text || ${trimmedText(sql`${enrichment} #>> '{description,result,description}'`)} end`;

/** FL-2484: whether an item's description is in one state. By default `asset_exif` has to be in the query. */
export const descriptionStatusIs = (
  status: SearchDescriptionStatus,
  assetAlias = 'asset',
  enrichment: RawBuilder<unknown> = mlEnrichmentOf(assetAlias),
  description: RawBuilder<unknown> = sql.ref('asset_exif.description'),
): RawBuilder<boolean> => {
  const words = sql`nullif(${trimmedText(description)}, '')`;
  switch (status) {
    case SearchDescriptionStatus.Generated: {
      return sql`coalesce(strpos(${words}, ${generatedDescriptionBlock(enrichment)}) > 0, false)`;
    }
    case SearchDescriptionStatus.Written: {
      return sql`(${words} is not null and ${words} is distinct from ${generatedDescriptionBlock(enrichment)})`;
    }
    case SearchDescriptionStatus.Missing: {
      return sql`(${words} is null)`;
    }
    case SearchDescriptionStatus.Failed: {
      return sql`(${enrichment} #>> '{description,status}' is not distinct from 'failed')`;
    }
  }
};

/** Any of these states, and none of those. A shared link has no viewer, and learns neither. */
function statePredicates<T extends string>(
  eb: AssetExpressionBuilder,
  filter: { any?: T[]; none?: T[] } | undefined,
  viewerId: string | null | undefined,
  is: (state: T) => Expression<SqlBool>,
): Expression<SqlBool>[] {
  if (filter === undefined) {
    return [];
  }
  if (!viewerId) {
    return [eb.lit(false)];
  }
  const anyOf = (states: T[]) => eb.or([...new Set(states)].map((state) => is(state)));
  return [...(filter.any ? [anyOf(filter.any)] : []), ...(filter.none ? [eb.not(anyOf(filter.none))] : [])];
}

export function withImageEnrichmentFilter<O>(
  qb: SelectQueryBuilder<DB, any, O>,
  filter: ImageEnrichmentFilter,
  assetAlias = 'asset',
) {
  const images = qb.where(sql.ref(`${assetAlias}.type`), '=', AssetType.Image);
  switch (filter) {
    case ImageEnrichmentFilter.Nsfw: {
      return images.where(nsfwFlagged(assetAlias));
    }
    case ImageEnrichmentFilter.NsfwReview: {
      return images.where((eb) =>
        eb.or([
          sql<boolean>`${nsfwFlagged(assetAlias)} and ${mlEnrichmentMetadataExists(assetAlias, sql`asset_metadata.value #> '{nsfwDetection,review}' is null`)}`,
          hasTagValue(assetAlias, 'nsfw_review'),
        ]),
      );
    }
    case ImageEnrichmentFilter.NsfwReviewed: {
      return images.where(
        mlEnrichmentMetadataExists(assetAlias, sql`asset_metadata.value #> '{nsfwDetection,review}' is not null`),
      );
    }
    case ImageEnrichmentFilter.NsfwOverridden: {
      return images.where(
        mlEnrichmentMetadataExists(
          assetAlias,
          sql`asset_metadata.value #>> '{nsfwDetection,review,action}' in ('marked-safe', 'marked-nsfw')`,
        ),
      );
    }
    case ImageEnrichmentFilter.ImageDescriptionFailed: {
      return images.where(
        mlEnrichmentMetadataExists(assetAlias, sql`asset_metadata.value #>> '{description,status}' = 'failed'`),
      );
    }
    case ImageEnrichmentFilter.NsfwDetectionFailed: {
      return images.where(
        mlEnrichmentMetadataExists(assetAlias, sql`asset_metadata.value #>> '{nsfwDetection,status}' = 'failed'`),
      );
    }
    case ImageEnrichmentFilter.MissingImageDescription: {
      return images.where(
        sql<boolean>`not ${mlEnrichmentMetadataExists(assetAlias, sql`asset_metadata.value #>> '{description,status}' = 'success'`)}`,
      );
    }
    case ImageEnrichmentFilter.MissingNsfwDetection: {
      return images.where(
        sql<boolean>`not ${mlEnrichmentMetadataExists(assetAlias, sql`asset_metadata.value #>> '{nsfwDetection,status}' = 'success'`)}`,
      );
    }
  }
}
