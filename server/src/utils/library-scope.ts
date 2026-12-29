import { sql } from 'kysely';
import type { Expression, Kysely, SqlBool } from 'kysely';
import type { DB } from 'src/schema/index.js';
import { AlbumUserRole, AssetType, LibraryScope, LibraryViewScope, UserMetadataKey } from 'src/enum.js';

/**
 * FL-2493: the choices to show Boards collections and creators in the Library (`user_metadata`), and the marks on the
 * items they brought in or that were taken out by themselves (`asset_metadata`). A free-text key, deliberately not a
 * `UserMetadataKey` or `AssetMetadataKey` member; never sent to the phone apps.
 */
export const BOARDS_LIBRARY_KEY = 'frameleaf.boards-library';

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

const inOwnBoardsAlbum = (ownerId: string) => sql<SqlBool>`exists (
  select 1 from album_asset
  join album on album.id = album_asset."albumId"
  join album_user on album_user."albumId" = album.id
  where album_asset."assetId" = asset.id and album."deletedAt" is null
    and album."libraryScope" in (${LibraryScope.Design}, ${LibraryScope.Both})
    and album_user."userId" = ${ownerId}::uuid and album_user.role = ${AlbumUserRole.Owner}
)`;

/**
 * FL-1986: what sits in one of the owner's Boards albums and should show in both places is marked so.
 * - A Photos item in a Boards album is a Boards item too, always. That is what keeps a trash asked from
 *   Photos from removing it from Boards (`AssetService.deleteAll`).
 * - A Boards-only item also shows in Photos under "Show Boards albums in Photos". Fonts and other non-media
 *   files stay in Boards (`setLibraryScope`), and an item in no album stays Boards-only.
 * With `assetIds` this is the new-item path and follows the owner's setting; without, it is the setting
 * being turned on.
 */
export const showBoardsItemsInPhotos = async (db: Kysely<DB>, ownerId: string, assetIds?: string[]) => {
  if (assetIds?.length === 0) return;
  await sql`
    with shared as (
      update asset set "libraryScope" = ${LibraryScope.Both}
      where "ownerId" = ${ownerId}::uuid
        and ${assetIds ? sql`id = any(${assetIds}::uuid[])` : sql`true`}
        and (
          "libraryScope" = ${LibraryScope.Personal}
          or (
            "libraryScope" = ${LibraryScope.Design} and type != ${AssetType.Other}
            and ${assetIds ? boardsShownInPhotos(ownerId) : sql`true`}
          )
        )
        and ${inOwnBoardsAlbum(ownerId)}
      returning "livePhotoVideoId"
    )
    update asset set "libraryScope" = ${LibraryScope.Both}
    where id in (select "livePhotoVideoId" from shared) and "libraryScope" != ${LibraryScope.Both}
  `.execute(db);
  // FL-2493: the setting shows these from here on, whatever happens to a choice that shows them too.
  await sql`
    delete from asset_metadata using asset
    where asset_metadata."assetId" = asset.id and asset_metadata.key = ${BOARDS_LIBRARY_KEY}
      and asset."ownerId" = ${ownerId}::uuid and ${inOwnBoardsAlbum(ownerId)}
      and ${assetIds ? sql`asset.id = any(${assetIds}::uuid[]) and ${boardsShownInPhotos(ownerId)}` : sql`true`}
  `.execute(db);
};

/**
 * FL-1986: held (shared) by a write that reads "Show Boards albums in Photos" for a new item, so it and the
 * preference save (`DatabaseRepository.withUserPreferencesLock`, the same key, exclusive) run one after the
 * other and the later one sees the earlier one's rows. Take it before any row lock in the transaction: the
 * save holds its side while it waits for rows, so a writer that asks late can deadlock with it.
 */
export const holdBoardsPreference = async (tx: Kysely<DB>, ownerId: string) => {
  await sql`select pg_advisory_xact_lock_shared(-2, hashtext(${ownerId})::int)`.execute(tx);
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

/** FL-1986: "Show Boards albums in Photos" going from off to on, inside the preference save. */
export const turnOnBoardsInPhotos = async (tx: Kysely<DB>, ownerId: string) => {
  await showBoardsAlbumsInPhotos(tx, ownerId);
  await showBoardsItemsInPhotos(tx, ownerId);
};
