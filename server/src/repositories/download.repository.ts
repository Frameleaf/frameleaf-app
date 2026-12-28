import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { type Expression, type Kysely, type Transaction, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import type { LockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import { AssetAnnotationItemsSchema } from 'src/dtos/asset-annotation.dto.js';
import { LibraryManifestDto } from 'src/dtos/library-manifest.dto.js';
import { AlbumUserRole, AssetFileType, AssetType, AssetVisibility, LibraryScope } from 'src/enum.js';
import { assetAnnotationRevision } from 'src/repositories/asset-annotation.repository.js';
import { BookmarkRepository } from 'src/repositories/bookmark.repository.js';
import { DB } from 'src/schema/index.js';
import { albumsContentIds, assetInAlbums, linkAlbumContentIds } from 'src/utils/album-subtree.js';
import {
  anyUuid,
  asUuid,
  hiddenFromSession,
  withAlbumVisibility,
  withHiddenContentFilter,
  withLockedOwnerScope,
} from 'src/utils/database.js';
import { getHiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { portableCaptureSource } from 'src/utils/library-manifest.js';
import { getLockedOwnerId, isLocked, isNotLocked } from 'src/utils/locked.js';

type DownloadPrivacyOptions = HiddenContentQueryOptions &
  LockedVisibilityOptions & {
    /** The owner of a public link that reaches more than the album itself, and the album that link is for. */
    subAlbumsOf?: string;
    linkAlbumId?: string;
    /** FL-2279: a shared space's download holds what is linked into it too, as its members see it. */
    withSpaceContent?: boolean;
  };

const selectDownloadAssets = (db: Kysely<DB>, options: DownloadPrivacyOptions = {}) =>
  db
    .selectFrom('asset')
    .innerJoin('asset_exif', 'assetId', 'id')
    .select(['asset.id', 'asset.livePhotoVideoId'])
    .select(
      sql<number | null>`COALESCE(asset_exif."fileSizeInByte", 0) + COALESCE((
        SELECT sum(file."sizeInBytes") FROM public.asset_original original
        JOIN public.physical_file file ON file.id = original."physicalFileId"
        WHERE original."assetId" = asset.id
      ), 0)`.as('size'),
    )
    .select(['asset.type', 'asset.originalFileName', 'asset.width', 'asset.height', 'asset_exif.fileSizeInByte'])
    .select(
      sql<number | null>`(
        SELECT file."sizeInBytes" FROM public.asset_file derived
        JOIN public.physical_file file ON file.id = derived."physicalFileId"
        WHERE derived."assetId" = asset.id AND derived.type = ${AssetFileType.FullSize}
        ORDER BY derived."isEdited" DESC LIMIT 1
      )`.as('fullsizeSize'),
    )
    .where('asset.deletedAt', 'is', null)
    .$call((qb) => withHiddenContentFilter(qb, options));

const derivedFileSubquery = (type: AssetFileType, isEdited: boolean) =>
  sql<string | null>`(
    SELECT derived.path FROM public.asset_file derived
    WHERE derived."assetId" = asset.id AND derived.type = ${type} AND derived."isEdited" = ${isEdited}
    LIMIT 1
  )`;

const ownedAlbumPredicate = (userId: string, albumIdRef: Expression<string>) =>
  sql<boolean>`exists (select 1 from album_user member where member."albumId" = ${albumIdRef} and member."userId" = ${userId}::uuid and member.role = ${AlbumUserRole.Owner})`;

@Injectable()
export class DownloadRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  async hasAdditionalOriginals(ids: string[]) {
    const found = await this.db
      .selectFrom('asset_original')
      .select('assetId')
      .where('assetId', '=', anyUuid(ids))
      .limit(1)
      .executeTakeFirst();
    return found !== undefined;
  }

  async getCompanionFiles(ids: string[], ownerId: string) {
    const { rows } = await sql<{
      assetId: string;
      kind: string;
      path: string;
      checksum: Buffer;
      size: string;
      createdAt: Date;
      originalFileName: string;
    }>`
      SELECT c."assetId", c.kind, c.path, c.checksum, c.size::text AS size, c."createdAt", a."originalFileName"
      FROM public.asset_companion_file c
      JOIN public.asset a ON a.id = c."assetId"
      WHERE c."assetId" = ANY(${ids}::uuid[]) AND a."ownerId" = ${ownerId}::uuid
      ORDER BY c."assetId", c.kind
    `.execute(this.db);
    return rows;
  }

  getAdditionalOriginals(ids: string[]) {
    return this.db
      .selectFrom('asset_original')
      .innerJoin('physical_file', 'physical_file.id', 'asset_original.physicalFileId')
      .select(['asset_original.assetId', 'asset_original.originalFileName', 'physical_file.path as originalPath'])
      .where('asset_original.assetId', '=', anyUuid(ids))
      .orderBy('asset_original.assetId')
      .orderBy('physical_file.id')
      .stream();
  }

  getConversionSources(ids: string[]) {
    return this.db
      .selectFrom('asset')
      .select(['asset.id', 'asset.type', 'asset.width', 'asset.height', 'asset.originalFileName'])
      .select(derivedFileSubquery(AssetFileType.FullSize, false).as('fullsizePath'))
      .select(derivedFileSubquery(AssetFileType.Preview, false).as('previewPath'))
      .select(derivedFileSubquery(AssetFileType.Preview, true).as('editedPreviewPath'))
      .where('asset.id', '=', anyUuid(ids))
      .execute();
  }

  downloadAssetIds(ids: string[], options?: DownloadPrivacyOptions) {
    return selectDownloadAssets(this.db, options).where('asset.id', '=', anyUuid(ids)).stream();
  }

  downloadMotionAssetIds(ids: string[], options?: DownloadPrivacyOptions) {
    return selectDownloadAssets(this.db, options)
      .select(['asset.originalPath'])
      .where('asset.id', '=', anyUuid(ids))
      .stream();
  }

  /** The items of these albums, each once however many of the albums hold it. */
  downloadAlbumIds(albumIds: string[], options: DownloadPrivacyOptions = {}) {
    const { subAlbumsOf, linkAlbumId, withSpaceContent } = options;
    const holding = subAlbumsOf
      ? sql<string>`(${sql.join(
          albumIds.map((id) => linkAlbumContentIds(asUuid(id), asUuid(linkAlbumId ?? id), asUuid(subAlbumsOf))),
          sql` union all `,
        )})`
      : withSpaceContent
        ? albumsContentIds(albumIds)
        : sql<string>`(select unnest(${albumIds}::uuid[]))`;
    return selectDownloadAssets(this.db, options)
      .where(assetInAlbums(holding))
      .$call((qb) => withAlbumVisibility(qb, options.lockedOwnerId))
      .stream();
  }

  getSidecars(ids: string[]) {
    return this.db
      .selectFrom('asset_file')
      .select(['asset_file.assetId', 'asset_file.path'])
      .where('asset_file.assetId', '=', anyUuid(ids))
      .where('asset_file.type', '=', AssetFileType.Sidecar)
      .orderBy('asset_file.isEdited', 'asc')
      .execute();
  }

  downloadUserId(userId: string, options?: DownloadPrivacyOptions) {
    return selectDownloadAssets(this.db, options)
      .where('asset.ownerId', '=', userId)
      .where('asset.visibility', '!=', AssetVisibility.Hidden)
      .$call((qb) => withLockedOwnerScope(qb, options?.lockedOwnerId))
      .stream();
  }

  async getLibraryManifest(
    auth: AuthDto,
    files: { id: string; file: string }[],
    bookmarkIds: string[],
    includeSources: boolean,
  ): Promise<LibraryManifestDto> {
    if (auth.sharedLink || auth.apiKey || auth.system) {
      throw new ForbiddenException('Private library export requires a signed-in account');
    }

    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (tx) => this.assembleLibraryManifest(tx, auth, files, bookmarkIds, includeSources));
  }

  private async assembleLibraryManifest(
    tx: Transaction<DB>,
    auth: AuthDto,
    files: { id: string; file: string }[],
    bookmarkIds: string[],
    includeSources: boolean,
  ): Promise<LibraryManifestDto> {
    const assetIds = files.map(({ id }) => id);
    const assetRows = await this.loadExportableAssets(tx, auth, assetIds);
    const bookmarkRows = await this.loadExportableBookmarks(tx, auth, bookmarkIds);

    if (assetRows.length !== new Set(assetIds).size || bookmarkRows.length !== new Set(bookmarkIds).size) {
      throw new ForbiddenException('Selected library records unavailable');
    }

    const ownerId = auth.user.id;
    const assetMemberships =
      assetIds.length === 0
        ? []
        : await tx
            .selectFrom('album_asset')
            .select(['albumId', 'assetId'])
            .where('assetId', 'in', assetIds)
            .where(ownedAlbumPredicate(ownerId, sql.ref('album_asset.albumId')))
            .execute();

    const bookmarkMemberships =
      bookmarkIds.length === 0
        ? []
        : await tx
            .selectFrom('album_bookmark')
            .select(['albumId', 'bookmarkId'])
            .where('bookmarkId', 'in', bookmarkIds)
            .where(ownedAlbumPredicate(ownerId, sql.ref('album_bookmark.albumId')))
            .execute();

    const referencedAlbumIds = [
      ...new Set([...assetMemberships, ...bookmarkMemberships].map(({ albumId }) => albumId)),
    ];

    const albums =
      referencedAlbumIds.length === 0
        ? []
        : await tx
            .selectFrom('album')
            .select([
              'album.id',
              'album.parentId',
              'album.albumName',
              'album.description',
              'album.kind',
              'album.libraryScope',
              'album.icon',
              'album.sortOrder',
            ])
            .where('album.deletedAt', 'is', null)
            .where(ownedAlbumPredicate(ownerId, sql.ref('album.id')))
            .where(
              'album.id',
              'in',
              tx.selectFrom('album_closure').select('id_ancestor').where('id_descendant', 'in', referencedAlbumIds),
            )
            .orderBy('album.id')
            .execute();

    const includedAlbumIds = new Set(albums.map(({ id }) => id));

    const assetTags =
      assetIds.length === 0
        ? []
        : await tx
            .selectFrom('tag_asset')
            .innerJoin('tag', 'tag.id', 'tag_asset.tagId')
            .select(['tag_asset.tagId', 'tag_asset.assetId'])
            .where('assetId', 'in', assetIds)
            .where('tag.userId', '=', ownerId)
            .execute();

    const bookmarkTags =
      bookmarkIds.length === 0
        ? []
        : await tx
            .selectFrom('bookmark_tag')
            .innerJoin('tag', 'tag.id', 'bookmark_tag.tagId')
            .select(['bookmark_tag.tagId', 'bookmark_tag.bookmarkId'])
            .where('bookmarkId', 'in', bookmarkIds)
            .where('tag.userId', '=', ownerId)
            .execute();

    const referencedTagIds = [...new Set([...assetTags, ...bookmarkTags].map(({ tagId }) => tagId))];
    const tags =
      referencedTagIds.length === 0
        ? []
        : await tx
            .selectFrom('tag')
            .select(['tag.id', 'tag.value', 'tag.parentId', 'tag.color'])
            .where('tag.userId', '=', ownerId)
            .where(
              'tag.id',
              'in',
              tx.selectFrom('tag_closure').select('id_ancestor').where('id_descendant', 'in', referencedTagIds),
            )
            .orderBy('tag.id')
            .execute();

    const sources =
      includeSources && assetIds.length > 0
        ? await tx.selectFrom('asset_source').selectAll().where('assetId', 'in', assetIds).orderBy('id').execute()
        : [];

    const boardImageIds = assetRows
      .filter((row) => row.type === AssetType.Image && row.libraryScope !== LibraryScope.Personal)
      .map(({ id }) => id);
    const annotations = await this.loadBoardAnnotations(tx, boardImageIds);

    const albumsByAsset = Map.groupBy(
      assetMemberships.filter((row) => includedAlbumIds.has(row.albumId)),
      (row) => row.assetId,
    );
    const albumsByBookmark = Map.groupBy(
      bookmarkMemberships.filter((row) => includedAlbumIds.has(row.albumId)),
      (row) => row.bookmarkId,
    );
    const tagsByAsset = Map.groupBy(assetTags, (row) => row.assetId);
    const tagsByBookmark = Map.groupBy(bookmarkTags, (row) => row.bookmarkId);
    const sourcesByAsset = Map.groupBy(sources, (row) => row.assetId);
    const fileById = new Map(files.map(({ id, file }) => [id, file]));

    const spaceAlbums =
      includedAlbumIds.size === 0
        ? []
        : await tx
            .selectFrom('shared_space_album')
            .select(['albumId as spaceId', 'linkedAlbumId as albumId'])
            .where('albumId', 'in', [...includedAlbumIds])
            .where('linkedAlbumId', 'in', [...includedAlbumIds])
            .orderBy('albumId')
            .orderBy('linkedAlbumId')
            .execute();

    const parsed = LibraryManifestDto.schema.safeParse({
      version: 1,
      albums: albums.map((row) => ({
        ...row,
        parentId: row.parentId && includedAlbumIds.has(row.parentId) ? row.parentId : null,
      })),
      tags,
      assets: assetRows.map((row) => {
        const annotation = annotations.get(row.id);
        return {
          id: row.id,
          file: fileById.get(row.id),
          checksum: {
            algorithm: row.checksum.length === 20 ? 'sha1' : 'sha256',
            value: row.checksum.toString('hex'),
          },
          libraryScope: row.libraryScope,
          description: row.description ?? '',
          rating: row.rating,
          isFavorite: row.isFavorite,
          isArchived: row.visibility === AssetVisibility.Archive,
          isLocked: row.isLocked,
          albumIds: (albumsByAsset.get(row.id) ?? []).map((entry) => entry.albumId).sort(),
          tagIds: (tagsByAsset.get(row.id) ?? []).map((entry) => entry.tagId).sort(),
          ...(includeSources
            ? { sources: (sourcesByAsset.get(row.id) ?? []).map((source) => portableCaptureSource(source)) }
            : {}),
          ...(annotation
            ? {
                annotations: annotation.items,
                annotationsMatchFile: annotation.matchesFile,
              }
            : {}),
        };
      }),
      bookmarks: bookmarkRows.map((row) => ({
        id: row.id,
        title: row.title,
        url: row.url,
        note: row.note,
        rating: row.rating,
        libraryScope: row.libraryScope,
        isArchived: row.isArchived,
        isLocked: row.isLocked,
        previewAssetId: row.previewAssetId && fileById.has(row.previewAssetId) ? row.previewAssetId : null,
        albumIds: (albumsByBookmark.get(row.id) ?? []).map((entry) => entry.albumId).sort(),
        tagIds: (tagsByBookmark.get(row.id) ?? []).map((entry) => entry.tagId).sort(),
        ...(includeSources ? { source: row.source ? portableCaptureSource(row.source) : null } : {}),
      })),
      spaceAlbums,
    });

    if (!parsed.success) {
      throw new BadRequestException('Selected metadata exceeds portable inventory limits');
    }

    return parsed.data;
  }

  private async loadExportableAssets(tx: Transaction<DB>, auth: AuthDto, assetIds: string[]) {
    if (assetIds.length === 0) {
      return [];
    }

    return tx
      .selectFrom('asset')
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .select([
        'asset.id',
        'asset.checksum',
        'asset.libraryScope',
        'asset.type',
        'asset.isFavorite',
        'asset.visibility',
        'asset_exif.description',
        'asset_exif.rating',
      ])
      .select(isLocked().as('isLocked'))
      .where('asset.id', 'in', assetIds)
      .where('asset.ownerId', '=', auth.user.id)
      .where('asset.deletedAt', 'is', null)
      .where('asset.isOffline', '=', false)
      .where('asset.visibility', '!=', AssetVisibility.Hidden)
      .where(sql<boolean>`not ${hiddenFromSession(getHiddenContentQueryOptions(auth))}`)
      .$if(!getLockedOwnerId(auth), (qb) => qb.where(isNotLocked()))
      .execute();
  }

  private async loadExportableBookmarks(tx: Transaction<DB>, auth: AuthDto, bookmarkIds: string[]) {
    if (bookmarkIds.length === 0) {
      return [];
    }

    const bookmarkRepo = new BookmarkRepository(tx);
    const baseQuery = { mode: 'text' as const, query: '', limit: 200 };
    const [personal, design] = await Promise.all([
      bookmarkRepo.getLibraryBookmarks(
        auth,
        { ...baseQuery, filter: { libraryScope: LibraryScope.Personal } },
        bookmarkIds,
      ),
      bookmarkRepo.getLibraryBookmarks(
        auth,
        { ...baseQuery, filter: { libraryScope: LibraryScope.Design } },
        bookmarkIds,
      ),
    ]);

    return new Map([...personal, ...design].map((row) => [row.id, row])).values().toArray();
  }

  private async loadBoardAnnotations(tx: Transaction<DB>, annotatedIds: string[]) {
    const result = new Map<
      string,
      { items: ReturnType<typeof AssetAnnotationItemsSchema.parse>; matchesFile: boolean }
    >();
    if (annotatedIds.length === 0) {
      return result;
    }

    const rows = await tx
      .selectFrom('asset_annotation')
      .innerJoin('asset', 'asset.id', 'asset_annotation.assetId')
      .select(['asset_annotation.assetId', 'asset_annotation.items'])
      .select(
        sql<boolean>`(
          asset_annotation."sourceRevision" = ${assetAnnotationRevision()}
          and not asset."isEdited"
          and not exists (select 1 from asset_edit e where e."assetId" = asset.id)
          and not exists (
            select 1 from asset_develop_revision d
            where d."assetId" = asset.id and d."ownerId" = asset."ownerId" and d."isCurrent"
          )
        )`.as('matchesFile'),
      )
      .where('asset_annotation.assetId', 'in', annotatedIds)
      .where('asset_annotation.version', '=', 1)
      .execute();

    for (const row of rows) {
      const parsed = AssetAnnotationItemsSchema.safeParse(row.items);
      if (parsed.success && parsed.data.length > 0) {
        result.set(row.assetId, { items: parsed.data, matchesFile: row.matchesFile });
      }
    }

    return result;
  }
}
