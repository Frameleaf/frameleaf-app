import { type RawBuilder, sql } from 'kysely';

/**
 * SQL predicate: `descendantAlbumId` is a strict descendant of `rootAlbumId` in `album_closure`,
 * is not deleted or locked, and has no deleted or locked intermediate album along the path from `rootAlbumId`.
 */
export const isShareableSubAlbum = (
  rootAlbumId: RawBuilder<string>,
  descendantAlbumId: RawBuilder<string>,
): RawBuilder<boolean> => sql<boolean>`(
  exists (
    select 1
    from album_closure sub_closure
    inner join album sub_album on sub_album.id = sub_closure.id_descendant
    where sub_closure.id_ancestor = ${rootAlbumId}
      and sub_closure.id_descendant = ${descendantAlbumId}
      and sub_closure.id_descendant <> ${rootAlbumId}
      and sub_album."deletedAt" is null
      and sub_album."isLocked" = false
      and not exists (
        select 1
        from album_closure mid_from_root
        inner join album_closure mid_to_leaf on mid_to_leaf.id_ancestor = mid_from_root.id_descendant
        inner join album mid_album on mid_album.id = mid_from_root.id_descendant
        where mid_from_root.id_ancestor = ${rootAlbumId}
          and mid_from_root.id_descendant <> ${rootAlbumId}
          and mid_to_leaf.id_descendant = sub_album.id
          and (mid_album."deletedAt" is not null or mid_album."isLocked" = true)
      )
  )
)`;
