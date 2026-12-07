import { sql } from 'kysely';
import type { Expression, Kysely, SqlBool } from 'kysely';
import type { DB } from 'src/schema/index.js';
import { AlbumUserRole, AssetType, LibraryScope, LibraryViewScope, UserMetadataKey } from 'src/enum.js';

export const scopeMatches = (record: LibraryScope, view: LibraryViewScope): boolean =>
  record === view || record === LibraryScope.Both;

export const libraryScopePredicate = (view: LibraryViewScope, alias = 'asset') =>
  sql<SqlBool>`${sql.ref(`${alias}.libraryScope`)} in (${view}, ${LibraryScope.Both})`;

// Explicit incoming shares remain available to personal clients; the owner's design directory does not.
export const personalAlbumScopePredicate = (userId: string, albumId: Expression<string>) => sql<SqlBool>`exists (
  select 1 from album scope_album join album_user scope_member on scope_member."albumId" = scope_album.id
  where scope_album.id = ${albumId} and scope_member."userId" = ${userId}::uuid
    and (${libraryScopePredicate(LibraryScope.Personal, 'scope_album')} or scope_member.role != ${AlbumUserRole.Owner})
)`;

const boardsShownInPhotos = (ownerId: string) => sql<SqlBool>`exists (
  select 1 from user_metadata
  where "userId" = ${ownerId}::uuid and key = ${UserMetadataKey.Preferences}
    and value -> 'boards' ->> 'showInPhotos' = 'true'
)`;

/**
 * FL-1986, "Show Boards albums in Photos": the owner's Boards-only items that sit in one of their Boards
 * albums also show in Photos. Fonts and other non-media files stay in Boards (`setLibraryScope`), and an
 * item in no album stays Boards-only. With `assetIds` this is the new-item path and does nothing unless
 * the owner has the setting on; without it, it is the setting being turned on.
 */
export const showBoardsItemsInPhotos = async (db: Kysely<DB>, ownerId: string, assetIds?: string[]) => {
  if (assetIds?.length === 0) return;
  await sql`
    with shared as (
      update asset set "libraryScope" = ${LibraryScope.Both}
      where "ownerId" = ${ownerId}::uuid and "libraryScope" = ${LibraryScope.Design} and type != ${AssetType.Other}
        and ${assetIds ? sql`id = any(${assetIds}::uuid[]) and ${boardsShownInPhotos(ownerId)}` : sql`true`}
        and exists (
          select 1 from album_asset
          join album on album.id = album_asset."albumId"
          join album_user on album_user."albumId" = album.id
          where album_asset."assetId" = asset.id and album."deletedAt" is null
            and album."libraryScope" in (${LibraryScope.Design}, ${LibraryScope.Both})
            and album_user."userId" = ${ownerId}::uuid and album_user.role = ${AlbumUserRole.Owner}
        )
      returning "livePhotoVideoId"
    )
    update asset set "libraryScope" = ${LibraryScope.Both}
    where id in (select "livePhotoVideoId" from shared) and "libraryScope" = ${LibraryScope.Design}
  `.execute(db);
};

/** FL-1986: whether this owner has "Show Boards albums in Photos" on. */
export const showsBoardsInPhotos = async (db: Kysely<DB>, ownerId: string) => {
  const { rows } = await sql<{ on: boolean }>`select ${boardsShownInPhotos(ownerId)} as on`.execute(db);
  return rows[0].on;
};

/** FL-1986: the setting being turned on. Every Boards album the owner has also shows in the Photos album list. */
export const showBoardsAlbumsInPhotos = async (db: Kysely<DB>, ownerId: string) => {
  await sql`
    update album set "libraryScope" = ${LibraryScope.Both}
    where "libraryScope" = ${LibraryScope.Design} and "deletedAt" is null
      and exists (
        select 1 from album_user
        where "albumId" = album.id and "userId" = ${ownerId}::uuid and role = ${AlbumUserRole.Owner}
      )
  `.execute(db);
};
