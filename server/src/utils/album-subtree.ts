import { type Kysely, type RawBuilder, sql } from 'kysely';
import type { AlbumUserRole } from 'src/enum.js';
import type { DB } from 'src/schema/index.js';

/**
 * FL-2068: `album` may be reached by sharing `root` with its sub-albums. Every album on the way down, `album` itself
 * included, must belong to `owner` and be neither deleted nor Locked: one that is not cuts off everything below it, and
 * sharing your album never shares an album somebody else keeps inside it.
 */
const isShareablePath = (root: RawBuilder<unknown>, album: RawBuilder<unknown>, owner: RawBuilder<unknown>) =>
  sql<boolean>`not exists (
    select 1
    from album_closure from_root
    inner join album_closure to_album on to_album.id_ancestor = from_root.id_descendant
    inner join album step on step.id = from_root.id_descendant
    where from_root.id_ancestor = ${root}
      and from_root.id_descendant <> ${root}
      and to_album.id_descendant = ${album}
      and (
        step."deletedAt" is not null
        or step."isLocked"
        or not exists (
          select 1 from album_user step_owner
          where step_owner."albumId" = step.id and step_owner.role = 'owner' and step_owner."userId" = ${owner}
        )
      )
  )`;

/**
 * `root` and, where `include` holds, the sub-albums a link of `owner` reaches below it. A subquery of ids that does not
 * depend on the item, so a query starts from the albums' items and never walks the library.
 */
export const sharedAlbumIds = (
  root: RawBuilder<unknown>,
  owner: RawBuilder<unknown>,
  include: RawBuilder<boolean> = sql<boolean>`true`,
) => sql<string>`(
  select ${root} as id
  union all
  select below.id_descendant
  from album_closure below
  where ${include}
    and below.id_ancestor = ${root}
    and below.id_descendant <> ${root}
    and ${isShareablePath(root, sql.ref('below.id_descendant'), owner)}
)`;

/** The albums linked into the space `space` that share something, with the sub-albums each link brings, as rows of ids. */
const albumsInSpace = (space: RawBuilder<unknown>, where: RawBuilder<boolean> = sql<boolean>`true`) => sql<string>`
  select linked.id
  from shared_space_album link
  cross join lateral ${sharedAlbumIds(
    sql.ref('link.linkedAlbumId'),
    sql.ref('link.linkedById'),
    sql<boolean>`link."includeSubAlbums"`,
  )} linked
  where link."albumId" = ${space}
    and link."includeSubAlbums" is not null
    and ${where}
    and exists (
      select 1 from album root
      inner join album_user root_owner on root_owner."albumId" = root.id
      where root.id = link."linkedAlbumId"
        and root_owner."userId" = link."linkedById"
        and root_owner.role = 'owner'
        and root."deletedAt" is null
        and not root."isLocked"
    )`;

/**
 * FL-2279: the albums whose items `album` holds, as a subquery of ids. For a shared space that is the space itself and
 * every album its owner linked into it since FL-2070, with the sub-albums the link brings; these are the albums the
 * space's members were given view access to, and what its header counts (`getLinkedAlbumCounts`). A link from before
 * FL-2070 shares nothing, so it adds nothing. For any other album it is the album alone.
 */
export const albumContentIds = (album: RawBuilder<unknown>) => sql<string>`(
  select ${album} as id
  union all
  ${albumsInSpace(album)}
)`;

/**
 * FL-2485: the albums a public link of `owner` to `root` reaches, as a subquery of ids. Where `include` holds that is
 * the sub-albums below `root` or, when `root` is a shared space, the albums `owner` put in it themselves: a link never
 * shows the public an album somebody else keeps in the space. A Locked space passes nothing on.
 */
export const linkAlbumIds = (
  root: RawBuilder<unknown>,
  owner: RawBuilder<unknown>,
  include: RawBuilder<boolean> = sql<boolean>`true`,
) => sql<string>`(
  select own.id from ${sharedAlbumIds(root, owner, include)} own
  union all
  ${albumsInSpace(
    root,
    sql<boolean>`${include} and link."linkedById" = ${owner} and exists (
      select 1 from album space where space.id = link."albumId" and space."deletedAt" is null and not space."isLocked"
    )`,
  )}
)`;

/**
 * What a visitor of a link to `linkAlbum` sees in `album`, one of the albums the link reaches: a space can hold an album
 * without its sub-albums, and those stay out when the album is opened by itself.
 */
export const linkAlbumContentIds = (
  album: RawBuilder<unknown>,
  linkAlbum: RawBuilder<unknown>,
  owner: RawBuilder<unknown>,
) => sql<string>`(
  select inside.id from ${linkAlbumIds(album, owner)} inside
  where inside.id in ${linkAlbumIds(linkAlbum, owner)}
)`;

/** `albumContentIds` of several albums at once. */
export const albumsContentIds = (albumIds: string[]) => sql<string>`(
  select unnest(${albumIds}::uuid[]) as id
  union all
  ${albumsInSpace(sql`any(${albumIds}::uuid[])`)}
)`;

/** The surrounding query's `asset` is in one of these albums. */
export const assetInAlbums = (albumIds: RawBuilder<string>) => sql<boolean>`asset.id in (
  select album_asset."assetId" from album_asset where album_asset."albumId" in ${albumIds}
)`;

/** Whether the link of the surrounding `shared_link` row covers sub-albums, or the albums in a shared space. */
export const linkIncludesSubAlbums = () => sql<boolean>`exists (
  select 1 from shared_link_option
  where shared_link_option."sharedLinkId" = shared_link.id and shared_link_option."includeSubAlbums"
)`;

/** What bringing sub-album access up to date changed, for telling open pages. */
export type SubAlbumAccessChange = { albumId: string; userId: string; role: AlbumUserRole | null };

/**
 * FL-2068: bring access to `albumId` and everything below it in line with the people an album above was shared with
 * "including sub-albums" (`album_user_subtree`).
 * - Someone covered who has no access yet gets it, and `album_user_inherited` remembers where it came from.
 * - Someone whose access came this way follows the role they have above, and loses it when no longer covered (the album
 *   moved away, was Locked, or the share ended), with the links they made to it. Where a household group (FL-777) also
 *   covers them, the group's access takes over instead.
 * - Access given directly, and the owner, are never touched. Someone who left or was taken out of one sub-album by hand
 *   keeps their `album_user_inherited` row, so they are not put back while still covered.
 *
 * FL-2070: an album in a shared space works the same way. Its owner put it there (`shared_space_album`), so everyone
 * in the space has view access to it, and to its sub-albums where the owner chose that, for as long as the album, its
 * owner and they are all in the space. `albumId` may be the space: then every album in it is brought up to date.
 *
 * The caller holds the album hierarchy lock, so no album moves meanwhile.
 */
export const reconcileSubAlbumAccess = async (tx: Kysely<DB>, albumId: string): Promise<SubAlbumAccessChange[]> => {
  // an owner who left the space takes their albums with them
  const { rows: left } = await sql<{ id: string }>`
    delete from shared_space_album link
    where link."albumId" = ${albumId}::uuid and link."includeSubAlbums" is not null and not exists (
      select 1 from album_user adder where adder."albumId" = link."albumId" and adder."userId" = link."linkedById"
    )
    returning link."linkedAlbumId" as id`.execute(tx);
  const scope = sql`(
    select id_descendant from album_closure
    where id_ancestor = ${albumId}::uuid
      or id_ancestor = any(${left.map(({ id }) => id)}::uuid[])
      or id_ancestor in (
        select "linkedAlbumId" from shared_space_album
        where "albumId" = ${albumId}::uuid and "includeSubAlbums" is not null
      )
  )`;
  const { rows: relevant } = await sql`
    select 1 from album_user_inherited where "albumId" in ${scope}
    union all
    select 1 from album_user_subtree
    where "albumId" in (select above.id_ancestor from album_closure above where above.id_descendant in ${scope})
    union all
    select 1 from shared_space_album
    where "includeSubAlbums" is not null
      and "linkedAlbumId" in (select above.id_ancestor from album_closure above where above.id_descendant in ${scope})
    limit 1`.execute(tx);
  if (relevant.length === 0) {
    return [];
  }

  const desired = sql`
    select "albumId", "userId",
      (case when bool_or(editor) then 'editor' else 'viewer' end)::album_user_role_enum as role
    from (
    select below.id_descendant as "albumId", share."userId", member.role = 'editor' as editor
    from album_user_subtree share
    inner join album root on root.id = share."albumId" and root."deletedAt" is null and not root."isLocked"
    inner join album_user member
      on member."albumId" = share."albumId" and member."userId" = share."userId" and member.role <> 'owner'
    inner join album_user root_owner on root_owner."albumId" = share."albumId" and root_owner.role = 'owner'
    inner join album_closure below on below.id_ancestor = share."albumId" and below.id_descendant <> share."albumId"
    where below.id_descendant in ${scope}
      and ${isShareablePath(sql.ref('share.albumId'), sql.ref('below.id_descendant'), sql.ref('root_owner.userId'))}
    union all
    select below.id_descendant, member."userId", false
    from shared_space_album link
    inner join album space on space.id = link."albumId" and space."deletedAt" is null and not space."isLocked"
    inner join album root on root.id = link."linkedAlbumId" and root."deletedAt" is null and not root."isLocked"
    inner join album_user root_owner on root_owner."albumId" = root.id and root_owner.role = 'owner'
      and root_owner."userId" = link."linkedById"
    inner join album_user adder on adder."albumId" = space.id and adder."userId" = link."linkedById"
    inner join album_user member on member."albumId" = space.id and member."userId" <> link."linkedById"
    inner join album_closure below on below.id_ancestor = root.id
    where link."includeSubAlbums" is not null
      and below.id_descendant in ${scope}
      and (
        below.id_descendant = root.id
        or (
          link."includeSubAlbums"
          and ${isShareablePath(sql.ref('root.id'), sql.ref('below.id_descendant'), sql.ref('root_owner.userId'))}
        )
      )
    ) reached
    group by "albumId", "userId"`;

  const { rows: ended } = await sql<{ albumId: string; userId: string }>`
    delete from album_user_inherited inherited
    where inherited."albumId" in ${scope}
      and not exists (
        select 1 from (${desired}) desired
        where desired."albumId" = inherited."albumId" and desired."userId" = inherited."userId"
      )
    returning "albumId", "userId"`.execute(tx);
  const changes: SubAlbumAccessChange[] = [];
  if (ended.length > 0) {
    const pairs = sql`(select * from unnest(
      ${ended.map(({ albumId }) => albumId)}::uuid[], ${ended.map(({ userId }) => userId)}::uuid[]
    ) as pair("albumId", "userId"))`;
    const { rows: kept } = await sql<{ albumId: string; userId: string; role: AlbumUserRole }>`
      with covered as (
        select pair."albumId", pair."userId",
          (case when bool_or(grant_row.role = 'editor') then 'editor' else 'viewer' end)::album_user_role_enum as role
        from ${pairs} pair
        inner join album_group_grant grant_row on grant_row."albumId" = pair."albumId"
        inner join user_group_member on user_group_member."groupId" = grant_row."groupId"
          and user_group_member."userId" = pair."userId"
        inner join album_user on album_user."albumId" = pair."albumId" and album_user."userId" = pair."userId"
          and album_user.role <> 'owner'
        group by pair."albumId", pair."userId"
      ), sourced as (
        insert into album_user_source ("albumId", "userId") select "albumId", "userId" from covered
        on conflict do nothing
      )
      update album_user set role = covered.role from covered
      where album_user."albumId" = covered."albumId" and album_user."userId" = covered."userId"
      returning album_user."albumId", album_user."userId", album_user.role`.execute(tx);
    const { rows: removed } = await sql<{ albumId: string; userId: string }>`
      delete from album_user using ${pairs} pair
      where album_user."albumId" = pair."albumId" and album_user."userId" = pair."userId" and album_user.role <> 'owner'
        and not exists (
          select 1 from album_user_source
          where album_user_source."albumId" = pair."albumId" and album_user_source."userId" = pair."userId"
        )
      returning album_user."albumId", album_user."userId"`.execute(tx);
    if (removed.length > 0) {
      // FL-1767: a link a former member made stops working with their membership
      await sql`
        delete from shared_link using unnest(
          ${removed.map(({ albumId }) => albumId)}::uuid[], ${removed.map(({ userId }) => userId)}::uuid[]
        ) as pair("albumId", "userId")
        where shared_link."albumId" = pair."albumId" and shared_link."userId" = pair."userId"`.execute(tx);
    }
    changes.push(...kept, ...removed.map((row) => ({ ...row, role: null })));
  }

  const { rows: changed } = await sql<{ albumId: string; userId: string; role: AlbumUserRole }>`
    update album_user set role = desired.role
    from (${desired}) desired, album_user_inherited inherited
    where album_user."albumId" = desired."albumId" and album_user."userId" = desired."userId"
      and inherited."albumId" = desired."albumId" and inherited."userId" = desired."userId"
      and album_user.role <> 'owner' and album_user.role <> desired.role
    returning album_user."albumId", album_user."userId", album_user.role`.execute(tx);

  const { rows: added } = await sql<{ albumId: string; userId: string; role: AlbumUserRole }>`
    with added as (
      insert into album_user ("albumId", "userId", role)
      select desired."albumId", desired."userId", desired.role from (${desired}) desired
      where not exists (
        select 1 from album_user_inherited inherited
        where inherited."albumId" = desired."albumId" and inherited."userId" = desired."userId"
      )
      on conflict ("albumId", "userId") do nothing
      returning "albumId", "userId", role
    ), recorded as (
      insert into album_user_inherited ("albumId", "userId") select "albumId", "userId" from added
    )
    select * from added`.execute(tx);
  changes.push(...changed, ...added);
  return changes;
};
