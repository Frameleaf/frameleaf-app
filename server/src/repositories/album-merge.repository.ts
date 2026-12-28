import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { AlbumKind, AlbumUserRole, DatabaseLock, LibraryScope } from 'src/enum.js';
import {
  ALBUM_CHANGE_SOFT_DELETED,
  type AlbumChangeInput,
  type AlbumChangeReversal,
  type AlbumChangeRow,
} from 'src/repositories/album-change-run.repository.js';
import { DB } from 'src/schema/index.js';
import { reconcileSubAlbumAccess } from 'src/utils/album-subtree.js';
import { showBoardsItemsInPhotos } from 'src/utils/library-scope.js';

/** The kinds of change a merge records, in the order a merge makes them. Undo walks them backwards. */
export const AlbumChangeKind = {
  ParentChanged: 'album.parent_changed',
  AssetAdded: 'album.asset_added',
  BookmarkAdded: 'album.bookmark_added',
  ActivityMoved: 'album.activity_moved',
  SourceLinkMoved: 'album.source_link_moved',
  ICloudAlbumMoved: 'album.icloud_album_moved',
  TakeoutFolderMoved: 'album.takeout_folder_moved',
  FolderAlbumMoved: 'album.folder_album_moved',
  ImportAlbumMoved: 'album.import_album_moved',
  EagleAlbumMoved: 'album.eagle_album_moved',
  ChoiceMoved: 'album.choice_moved',
  LockChanged: 'album.lock_changed',
  SoftDeleted: ALBUM_CHANGE_SOFT_DELETED,
} as const;

export interface MergeAlbumRow {
  id: string;
  albumName: string;
  createdAt: Date;
  parentId: string | null;
  isLocked: boolean;
  kind: string;
}

/**
 * FL-1840: importers that remember an album by its id in one column. A merge points them at the winner so the next
 * import, subscription check, catalog read-in or restoration adds to the merged album instead of making it again.
 */
type ImportAlbumTable =
  'media_creator' | 'media_subscription' | 'media_import' | 'photo_source_album' | 'preservation_album';
const IMPORT_ALBUM_TABLES = new Set<ImportAlbumTable>([
  'media_creator',
  'media_subscription',
  'media_import',
  'photo_source_album',
  'preservation_album',
]);

/** Lists a person picks albums for: what they chose must not silently drop out when an album goes. */
type ChoiceTable = 'cloud_backup_selection' | 'speech_settings';
const CHOICE_TABLES: ChoiceTable[] = ['cloud_backup_selection', 'speech_settings'];

const choiceOwner = (table: ChoiceTable, ownerId: string) =>
  table === 'cloud_backup_selection'
    ? sql`"userId" = ${ownerId}::uuid AND destination = 'cloud'`
    : sql`"ownerId" = ${ownerId}::uuid`;

/**
 * FL-1298: the writes of a merge and their undoing. Each step records what it did so Undo can take back
 * exactly that, and each reversal leaves alone anything the person changed since. Always built on the
 * transaction that also writes the run record.
 */
@Injectable()
export class AlbumMergeRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  /** Both albums, fenced in id order, as long as this person still owns both and neither is deleted. */
  async lockPair(firstId: string, secondId: string, ownerId: string): Promise<MergeAlbumRow[]> {
    const rows = await this.db
      .selectFrom('album')
      .innerJoin('album_user', (join) =>
        join
          .onRef('album_user.albumId', '=', 'album.id')
          .on('album_user.userId', '=', ownerId)
          .on('album_user.role', '=', AlbumUserRole.Owner),
      )
      .select(['album.id', 'album.albumName', 'album.createdAt', 'album.parentId', 'album.isLocked', 'album.kind'])
      .where('album.id', 'in', [firstId, secondId])
      .where('album.deletedAt', 'is', null)
      .orderBy('album.id')
      .forUpdate('album')
      .$castTo<MergeAlbumRow>()
      .execute();
    if (rows.length !== 2) {
      throw new BadRequestException('Both albums must be yours and still exist');
    }
    if (rows.some(({ kind }) => kind !== AlbumKind.Album)) {
      throw new BadRequestException('Only albums can be merged');
    }
    return rows;
  }

  /** True when `albumId` sits anywhere below `ancestorId`. */
  async isInside(ancestorId: string, albumId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('album_closure')
      .select('id_descendant')
      .where('id_ancestor', '=', ancestorId)
      .where('id_descendant', '=', albumId)
      .where('id_ancestor', '!=', albumId)
      .executeTakeFirst();
    return !!row;
  }

  async getChildIds(parentId: string): Promise<string[]> {
    const rows = await this.db.selectFrom('album').select('id').where('parentId', '=', parentId).execute();
    return rows.map(({ id }) => id);
  }

  /** Copies the loser's photos into the winner. Records exactly the rows it added, with each one's generation. */
  async copyMemberships(runId: string, loserId: string, winnerId: string): Promise<number> {
    const { rows } = await sql<{ count: number }>`
      WITH added AS (
        INSERT INTO album_asset ("albumId", "assetId")
        SELECT ${winnerId}::uuid, "assetId" FROM album_asset WHERE "albumId" = ${loserId}::uuid
        ON CONFLICT DO NOTHING
        RETURNING "assetId", "updateId"
      ), base AS (
        SELECT coalesce(max(seq), 0) AS seq FROM album_change WHERE "runId" = ${runId}::uuid
      ), recorded AS (
        INSERT INTO album_change ("runId", seq, kind, "albumId", "assetId", after)
        SELECT ${runId}::uuid, base.seq + row_number() OVER (), ${AlbumChangeKind.AssetAdded}, ${winnerId}::uuid, added."assetId",
          jsonb_build_object('updateId', added."updateId")
        FROM added CROSS JOIN base
        RETURNING 1
      )
      SELECT count(*)::int AS count FROM recorded
    `.execute(this.db);
    return rows[0].count;
  }

  /** Unions the loser's links into the winner, recording the rows it added. */
  async copyBookmarks(runId: string, loserId: string, winnerId: string): Promise<void> {
    await sql`
      WITH added AS (
        INSERT INTO album_bookmark ("albumId", "bookmarkId")
        SELECT ${winnerId}::uuid, "bookmarkId" FROM album_bookmark WHERE "albumId" = ${loserId}::uuid
        ON CONFLICT DO NOTHING
        RETURNING "bookmarkId", "createdAt"
      ), base AS (
        SELECT coalesce(max(seq), 0) AS seq FROM album_change WHERE "runId" = ${runId}::uuid
      )
      INSERT INTO album_change ("runId", seq, kind, "albumId", after)
      SELECT ${runId}::uuid, base.seq + row_number() OVER (), ${AlbumChangeKind.BookmarkAdded}, ${winnerId}::uuid,
        jsonb_build_object('bookmarkId', added."bookmarkId", 'createdAt', added."createdAt")
      FROM added CROSS JOIN base
    `.execute(this.db);
  }

  /** Moves comments and likes. A like the winner already holds stays behind, as the duplicate it would be. */
  async moveActivity(runId: string, loserId: string, winnerId: string): Promise<void> {
    await sql`
      WITH moved AS (
        UPDATE activity a SET "albumId" = ${winnerId}::uuid
        WHERE a."albumId" = ${loserId}::uuid
          AND NOT (a."isLiked" AND EXISTS (
            SELECT 1 FROM activity o WHERE o."albumId" = ${winnerId}::uuid AND o."isLiked"
              AND (o."userId" = a."userId" OR o."remoteAuthorId" = a."remoteAuthorId")
              AND o."assetId" IS NOT DISTINCT FROM a."assetId"))
        RETURNING a.id
      ), base AS (
        SELECT coalesce(max(seq), 0) AS seq FROM album_change WHERE "runId" = ${runId}::uuid
      )
      INSERT INTO album_change ("runId", seq, kind, "albumId", before, after)
      SELECT ${runId}::uuid, base.seq + row_number() OVER (), ${AlbumChangeKind.ActivityMoved}, ${winnerId}::uuid,
        jsonb_build_object('albumId', ${loserId}::uuid),
        jsonb_build_object('activityId', moved.id)
      FROM moved CROSS JOIN base
    `.execute(this.db);
    // FL-2487: a reply's thread row names its album too, and would go with the merged one
    await sql`
      UPDATE shared_space_comment_thread t SET "albumId" = a."albumId"
      FROM activity a
      WHERE a.id = t."activityId" AND t."albumId" = ${loserId}::uuid AND a."albumId" = ${winnerId}::uuid
    `.execute(this.db);
  }

  async getICloudAlbums(loserId: string): Promise<{ connectionId: string; libraryKey: string; sourceId: string }[]> {
    const { rows } = await sql<{ connectionId: string; libraryKey: string; sourceId: string }>`
      SELECT "connectionId", "libraryKey", "sourceId" FROM public.icloud_album
      WHERE "albumId" = ${loserId}::uuid
      ORDER BY "connectionId", "libraryKey", "sourceId"
    `.execute(this.db);
    return rows;
  }

  /**
   * Points an iCloud album and its memberships at the winner, so the next sync neither stops following it
   * nor recreates it. A photo the winner already held by hand stops being the sync's to remove.
   */
  async moveICloudAlbum(
    runId: string,
    source: { connectionId: string; libraryKey: string; sourceId: string },
    loserId: string,
    winnerId: string,
  ): Promise<{ syncAddedAssetIds: string[] }> {
    const key = sql`"connectionId" = ${source.connectionId}::uuid AND "libraryKey" = ${source.libraryKey}`;
    await sql`UPDATE public.icloud_album SET "albumId" = ${winnerId}::uuid WHERE ${key} AND "sourceId" = ${source.sourceId}`.execute(
      this.db,
    );
    const { rows } = await sql<{ assetId: string }>`
      SELECT m."assetId" FROM public.icloud_membership m
      WHERE ${key} AND m."sourceAlbumId" = ${source.sourceId} AND m."albumId" = ${loserId}::uuid AND m."addedBySync"
        AND m."assetId" IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM album_change c
          WHERE c."runId" = ${runId}::uuid AND c.kind = ${AlbumChangeKind.AssetAdded}
            AND c."albumId" = ${winnerId}::uuid AND c."assetId" = m."assetId")
    `.execute(this.db);
    const inWinnerAlready = rows.map(({ assetId }) => assetId);
    await sql`
      UPDATE public.icloud_membership
      SET "albumId" = ${winnerId}::uuid,
        "addedBySync" = "addedBySync" AND NOT coalesce("assetId" = ANY(${inWinnerAlready}::uuid[]), false)
      WHERE ${key} AND "sourceAlbumId" = ${source.sourceId} AND "albumId" = ${loserId}::uuid
    `.execute(this.db);
    return { syncAddedAssetIds: inWinnerAlready };
  }

  /** Keeps a later Google Takeout import of the folder adding to the merged album. */
  async moveTakeoutFolders(loserId: string, winnerId: string): Promise<{ id: string; folder: string }[]> {
    const { rows } = await sql<{ id: string; folder: string }>`
      UPDATE takeout_album SET "albumId" = ${winnerId}::uuid WHERE "albumId" = ${loserId}::uuid RETURNING id, folder
    `.execute(this.db);
    return rows;
  }

  /**
   * FL-1837: a library folder whose album is merged keeps syncing into the merged album instead of making its album
   * again. The link counts as the owner's edit and is kept as it is (`isKept`), so the sync never renames, moves or
   * removes the merged album, and the folder's own photos keep joining it.
   */
  async moveFolderAlbums(
    loserId: string,
    winnerId: string,
  ): Promise<{ id: string; folderPath: string; isUserEdited: boolean; isKept: boolean }[]> {
    await this.holdFolderAlbumSync(loserId);
    const { rows } = await sql<{ id: string; folderPath: string; isUserEdited: boolean; isKept: boolean }>`
      WITH old AS (
        SELECT id, "isUserEdited", "isKept" FROM library_folder_album WHERE "albumId" = ${loserId}::uuid FOR UPDATE
      )
      UPDATE library_folder_album link SET "albumId" = ${winnerId}::uuid, "isUserEdited" = true, "isKept" = true
      FROM old WHERE link.id = old.id
      RETURNING link.id, link."folderPath", old."isUserEdited", old."isKept"
    `.execute(this.db);
    return rows;
  }

  /**
   * FL-1837: a folder-album sync reads the links once and decides from them, so no link moves while one runs. The lock
   * is held to the end of this transaction; with a sync running the merge is refused rather than kept waiting (it
   * holds album rows the sync may need).
   */
  private async holdFolderAlbumSync(albumId: string): Promise<void> {
    const { rows } = await sql<{ libraryId: string }>`
      SELECT DISTINCT "libraryId" FROM library_folder_album
      WHERE "albumId" = ${albumId}::uuid
      ORDER BY "libraryId"
    `.execute(this.db);
    if (rows.length === 0) {
      return;
    }
    for (const { libraryId } of rows) {
      const { rows: held } = await sql<{ held: boolean }>`
        SELECT pg_try_advisory_xact_lock(${DatabaseLock.LibraryFolderAlbums}::int, hashtext(${libraryId})::int) AS held
      `.execute(this.db);
      if (!held[0]?.held) {
        throw new ConflictException('Albums from folders are being updated. Try again in a minute.');
      }
    }
  }

  /** FL-1840: points every importer mapping of the loser at the winner. One change per row moved. */
  async moveImportAlbums(loserId: string, winnerId: string): Promise<AlbumChangeInput[]> {
    const changes: AlbumChangeInput[] = [];
    for (const table of IMPORT_ALBUM_TABLES) {
      const { rows } = await sql<{ id: string }>`
        UPDATE ${sql.table(table)} SET "albumId" = ${winnerId}::uuid WHERE "albumId" = ${loserId}::uuid RETURNING id
      `.execute(this.db);
      for (const { id } of rows) {
        changes.push({
          kind: AlbumChangeKind.ImportAlbumMoved,
          albumId: winnerId,
          before: { table, albumId: loserId },
          after: { id },
        });
      }
    }
    return changes;
  }

  /**
   * FL-1986: when a Boards album and a Photos album merge, whichever stays is in both places. Boards still lists
   * it and its creators and subscriptions keep downloading into it (`MediaImportRepository.destination`), and
   * Photos still lists it when the Boards album was the larger one. Its Photos items become Boards items too
   * (`showBoardsItemsInPhotos`). Two albums of the same kind are left as they are.
   * ponytail: an undone merge leaves the album in both places; record a change kind if that ever matters.
   */
  async keepInBoth(loserId: string, winnerId: string, ownerId: string): Promise<void> {
    await sql`
      UPDATE album SET "libraryScope" = ${LibraryScope.Both}
      WHERE id = ${winnerId}::uuid AND "libraryScope" != ${LibraryScope.Both}
        AND EXISTS (
          SELECT 1 FROM album loser
          WHERE loser.id = ${loserId}::uuid AND loser."libraryScope" != album."libraryScope"
        )
    `.execute(this.db);
    // always: a Photos album merged into one already in both places brings Photos items too (a no-op for a Photos album)
    const members = await this.db.selectFrom('album_asset').select('assetId').where('albumId', '=', winnerId).execute();
    await showBoardsItemsInPhotos(
      this.db,
      ownerId,
      members.map(({ assetId }) => assetId),
    );
  }

  /** FL-1840: an Eagle import's folders (and the collection it went inside) that became the loser now go to the winner. */
  async moveEagleAlbums(loserId: string, winnerId: string): Promise<AlbumChangeInput[]> {
    await this.holdEagleImports(loserId);
    const { rows } = await sql<{ id: string; folders: string[] | null; root: boolean; inside: boolean }>`
      WITH found AS (
        SELECT id, "rootAlbumId" = ${loserId}::uuid AS root, target->>'inside' = ${loserId}::text AS inside,
          (SELECT array_agg(entry.key ORDER BY entry.key) FROM jsonb_each_text(albums) entry WHERE entry.value = ${loserId}::text)
            AS folders
        FROM eagle_import
        WHERE "rootAlbumId" = ${loserId}::uuid OR target->>'inside' = ${loserId}::text
          OR EXISTS (SELECT 1 FROM jsonb_each_text(albums) entry WHERE entry.value = ${loserId}::text)
        FOR UPDATE
      ), moved AS (
        UPDATE eagle_import SET
          "rootAlbumId" = CASE WHEN found.root THEN ${winnerId}::uuid ELSE eagle_import."rootAlbumId" END,
          target = CASE WHEN found.inside THEN jsonb_set(eagle_import.target, '{inside}', to_jsonb(${winnerId}::text))
            ELSE eagle_import.target END,
          albums = CASE WHEN found.folders IS NULL THEN eagle_import.albums ELSE (
            SELECT jsonb_object_agg(entry.key, CASE WHEN entry.value = ${loserId}::text THEN ${winnerId}::text ELSE entry.value END)
            FROM jsonb_each_text(eagle_import.albums) entry) END
        FROM found WHERE eagle_import.id = found.id
        RETURNING eagle_import.id
      )
      SELECT found.id, found.folders, coalesce(found.root, false) AS root, coalesce(found.inside, false) AS inside
      FROM found JOIN moved ON moved.id = found.id
    `.execute(this.db);
    return rows.map(({ id, folders, root, inside }) => ({
      kind: AlbumChangeKind.EagleAlbumMoved,
      albumId: winnerId,
      before: { albumId: loserId },
      after: { id, folders: folders ?? [], root, inside },
    }));
  }

  /**
   * FL-1840: a running Eagle import keeps its folders' albums in memory and would write the old one back over a
   * merge or its undo. The imports that hold the album are locked first (a worker's claim skips locked rows), then a
   * live one refuses the change rather than waiting.
   */
  private async holdEagleImports(albumId: string): Promise<void> {
    const { rows } = await sql<{ busy: boolean }>`
      SELECT status IN ('running', 'stopping') AND coalesce("leaseExpiresAt" > now(), false) AS busy
      FROM eagle_import
      WHERE "rootAlbumId" = ${albumId}::uuid OR target->>'inside' = ${albumId}::text
        OR EXISTS (SELECT 1 FROM jsonb_each_text(albums) entry WHERE entry.value = ${albumId}::text)
      FOR UPDATE
    `.execute(this.db);
    if (rows.some(({ busy }) => busy)) {
      throw new ConflictException('An Eagle import is adding to this album. Try again when it has finished.');
    }
  }

  /** What the person chose albums for: a loser that was chosen becomes the winner, so nothing drops out. */
  async moveChoices(loserId: string, winnerId: string, ownerId: string): Promise<AlbumChangeInput[]> {
    const changes: AlbumChangeInput[] = [];
    for (const table of CHOICE_TABLES) {
      const owned = choiceOwner(table, ownerId);
      const { rows } = await sql<{ albumIds: string[] }>`
        SELECT "albumIds" FROM ${sql.table(table)}
        WHERE ${owned} AND ${loserId}::uuid = ANY("albumIds")
        FOR UPDATE
      `.execute(this.db);
      for (const { albumIds } of rows) {
        const next = albumIds.includes(winnerId)
          ? albumIds.filter((id) => id !== loserId)
          : albumIds.map((id) => (id === loserId ? winnerId : id));
        await sql`UPDATE ${sql.table(table)} SET "albumIds" = ${next}::uuid[] WHERE ${owned}`.execute(this.db);
        changes.push({
          kind: AlbumChangeKind.ChoiceMoved,
          albumId: winnerId,
          before: { table, ownerId, albumIds },
          after: { albumIds: next },
        });
      }
    }
    return changes;
  }

  /** Drops the Locked flag on a winner that was locked when the other album was not. */
  async setLocked(albumId: string, isLocked: boolean): Promise<void> {
    await this.db.updateTable('album').set({ isLocked }).where('id', '=', albumId).execute();
    await reconcileSubAlbumAccess(this.db, albumId);
  }

  async softDelete(albumId: string): Promise<Date> {
    const { deletedAt } = await this.db
      .updateTable('album')
      .set({ deletedAt: new Date() })
      .where('id', '=', albumId)
      .returning('deletedAt')
      .executeTakeFirstOrThrow();
    // FL-2068: a deleted album passes nothing on to what is below it
    await reconcileSubAlbumAccess(this.db, albumId);
    return deletedAt as Date;
  }

  /** The name to report a skipped album by; an album gone meanwhile is not worth reporting. */
  private async nameOf(albumId: string | null): Promise<string | undefined> {
    if (!albumId) {
      return undefined;
    }
    const row = await this.db.selectFrom('album').select('albumName').where('id', '=', albumId).executeTakeFirst();
    return row?.albumName;
  }

  /** Removes copies the merge added, unless they were re-added or commented on since. */
  async reverseMemberships(changes: AlbumChangeRow[]): Promise<AlbumChangeReversal> {
    const rows = changes.filter((change) => change.albumId && change.assetId);
    if (rows.length === 0) {
      return { reversed: 0, skipped: [] };
    }
    const albumIds = rows.map(({ albumId }) => albumId!);
    const assetIds = rows.map(({ assetId }) => assetId!);
    const updateIds = rows.map(({ after }) => (after as { updateId: string }).updateId);
    const { rows: removed } = await sql<{ albumId: string; assetId: string }>`
      DELETE FROM album_asset aa
      USING unnest(${albumIds}::uuid[], ${assetIds}::uuid[], ${updateIds}::uuid[]) AS c("albumId", "assetId", "updateId")
      WHERE aa."albumId" = c."albumId" AND aa."assetId" = c."assetId" AND aa."updateId" = c."updateId"
        AND NOT EXISTS (SELECT 1 FROM activity a WHERE a."albumId" = aa."albumId" AND a."assetId" = aa."assetId")
      RETURNING aa."albumId", aa."assetId"
    `.execute(this.db);
    const gone = new Set(removed.map(({ albumId, assetId }) => `${albumId}:${assetId}`));
    const remaining = rows.filter(({ albumId, assetId }) => !gone.has(`${albumId}:${assetId}`));
    const { rows: kept } = await sql<{ albumId: string }>`
      SELECT DISTINCT aa."albumId" FROM album_asset aa
      JOIN unnest(${remaining.map(({ albumId }) => albumId!)}::uuid[], ${remaining.map(({ assetId }) => assetId!)}::uuid[])
        AS c("albumId", "assetId")
      ON aa."albumId" = c."albumId" AND aa."assetId" = c."assetId"
    `.execute(this.db);
    const skipped: string[] = [];
    for (const { albumId } of kept) {
      const name = await this.nameOf(albumId);
      if (name !== undefined) {
        skipped.push(name);
      }
    }
    return { reversed: removed.length, skipped };
  }

  /** Removes links the merge added, unless one was removed and added again since. */
  async reverseBookmarks(changes: AlbumChangeRow[]): Promise<AlbumChangeReversal> {
    let reversed = 0;
    for (const change of changes) {
      if (!change.albumId) {
        continue;
      }
      const { bookmarkId, createdAt } = change.after as { bookmarkId: string; createdAt: string };
      const { numAffectedRows } = await sql`
        DELETE FROM album_bookmark
        WHERE "albumId" = ${change.albumId}::uuid AND "bookmarkId" = ${bookmarkId}::uuid AND "createdAt" = ${createdAt}::timestamptz
      `.execute(this.db);
      reversed += Number(numAffectedRows ?? 0);
    }
    return { reversed, skipped: [] };
  }

  /** Moves comments and likes back. A comment deleted since is simply gone. */
  async reverseActivity(changes: AlbumChangeRow[]): Promise<AlbumChangeReversal> {
    let reversed = 0;
    for (const change of changes) {
      if (!change.albumId) {
        continue;
      }
      const { activityId } = change.after as { activityId: string };
      const { albumId: originalAlbumId } = change.before as { albumId: string };
      const { numAffectedRows } = await sql`
        UPDATE activity SET "albumId" = ${originalAlbumId}::uuid
        WHERE id = ${activityId}::uuid AND "albumId" = ${change.albumId}::uuid
      `.execute(this.db);
      await sql`
        UPDATE shared_space_comment_thread t SET "albumId" = a."albumId"
        FROM activity a
        WHERE a.id = t."activityId" AND a.id = ${activityId}::uuid AND t."albumId" IS DISTINCT FROM a."albumId"
      `.execute(this.db);
      reversed += Number(numAffectedRows ?? 0);
    }
    return { reversed, skipped: [] };
  }

  async reverseICloudAlbums(changes: AlbumChangeRow[]): Promise<AlbumChangeReversal> {
    let reversed = 0;
    const skipped: string[] = [];
    for (const change of changes) {
      const before = change.before as {
        connectionId: string;
        libraryKey: string;
        sourceId: string;
        albumId: string;
        syncAddedAssetIds: string[];
      };
      const winnerId = change.albumId;
      const key = sql`"connectionId" = ${before.connectionId}::uuid AND "libraryKey" = ${before.libraryKey}`;
      const { numAffectedRows } = await sql`
        UPDATE public.icloud_album SET "albumId" = ${before.albumId}::uuid
        WHERE ${key} AND "sourceId" = ${before.sourceId} AND "albumId" = ${winnerId}::uuid
      `.execute(this.db);
      if (Number(numAffectedRows ?? 0) === 0) {
        const name = await this.nameOf(before.albumId);
        if (name !== undefined) {
          skipped.push(name);
        }
        continue;
      }
      await sql`
        UPDATE public.icloud_membership
        SET "albumId" = ${before.albumId}::uuid,
          "addedBySync" = "addedBySync" OR coalesce("assetId" = ANY(${before.syncAddedAssetIds}::uuid[]), false)
        WHERE ${key} AND "sourceAlbumId" = ${before.sourceId} AND "albumId" = ${winnerId}::uuid
      `.execute(this.db);
      reversed += 1;
    }
    return { reversed, skipped };
  }

  async reverseTakeoutFolders(changes: AlbumChangeRow[]): Promise<AlbumChangeReversal> {
    let reversed = 0;
    const skipped: string[] = [];
    for (const change of changes) {
      const { albumId } = change.before as { albumId: string };
      const { id, folder } = change.after as { id: string; folder: string };
      const { numAffectedRows } = await sql`
        UPDATE takeout_album SET "albumId" = ${albumId}::uuid
        WHERE id = ${id}::uuid AND "albumId" = ${change.albumId}::uuid
      `.execute(this.db);
      if (Number(numAffectedRows ?? 0) === 0) {
        skipped.push(folder);
      } else {
        reversed += 1;
      }
    }
    return { reversed, skipped };
  }

  async reverseFolderAlbums(changes: AlbumChangeRow[]): Promise<AlbumChangeReversal> {
    // the winner, which every moved link points at; null once the winner itself was deleted
    const winnerId = changes[0]?.albumId;
    if (winnerId) {
      await this.holdFolderAlbumSync(winnerId);
    }
    let reversed = 0;
    const skipped: string[] = [];
    for (const change of changes) {
      const { albumId, isUserEdited, isKept } = change.before as {
        albumId: string;
        isUserEdited: boolean;
        isKept?: boolean;
      };
      const { id, folderPath } = change.after as { id: string; folderPath: string };
      const { numAffectedRows } = await sql`
        UPDATE library_folder_album
        SET "albumId" = ${albumId}::uuid, "isUserEdited" = ${isUserEdited}, "isKept" = ${isKept ?? false}
        WHERE id = ${id}::uuid AND "albumId" = ${change.albumId}::uuid
      `.execute(this.db);
      if (Number(numAffectedRows ?? 0) === 0) {
        skipped.push(folderPath);
      } else {
        reversed += 1;
      }
    }
    return { reversed, skipped };
  }

  /** Points an importer mapping back at the merged-away album, unless it was moved again since. */
  async reverseImportAlbums(changes: AlbumChangeRow[]): Promise<AlbumChangeReversal> {
    let reversed = 0;
    for (const change of changes) {
      const { table, albumId } = change.before as { table: ImportAlbumTable; albumId: string };
      const { id } = change.after as { id: string };
      if (!change.albumId || !IMPORT_ALBUM_TABLES.has(table)) {
        continue;
      }
      const { numAffectedRows } = await sql`
        UPDATE ${sql.table(table)} SET "albumId" = ${albumId}::uuid
        WHERE id = ${id}::uuid AND "albumId" = ${change.albumId}::uuid
      `.execute(this.db);
      reversed += Number(numAffectedRows ?? 0);
    }
    return { reversed, skipped: [] };
  }

  /** Puts an Eagle import's folders back on the merged-away album where they still point at the winner. */
  async reverseEagleAlbums(changes: AlbumChangeRow[]): Promise<AlbumChangeReversal> {
    for (const albumId of new Set(changes.flatMap(({ albumId }) => albumId ?? []))) {
      await this.holdEagleImports(albumId);
    }
    let reversed = 0;
    for (const change of changes) {
      if (!change.albumId) {
        continue;
      }
      const { albumId } = change.before as { albumId: string };
      const { id, folders, root, inside } = change.after as {
        id: string;
        folders: string[];
        root: boolean;
        inside?: boolean;
      };
      const { numAffectedRows } = await sql`
        UPDATE eagle_import SET
          "rootAlbumId" = CASE WHEN ${root} AND "rootAlbumId" = ${change.albumId}::uuid THEN ${albumId}::uuid
            ELSE "rootAlbumId" END,
          target = CASE WHEN ${inside ?? false} AND target->>'inside' = ${change.albumId}::text
            THEN jsonb_set(target, '{inside}', to_jsonb(${albumId}::text)) ELSE target END,
          albums = coalesce((
            SELECT jsonb_object_agg(entry.key,
              CASE WHEN entry.key = ANY(${folders}::text[]) AND entry.value = ${change.albumId}::text THEN ${albumId}::text
                ELSE entry.value END)
            FROM jsonb_each_text(albums) entry), '{}'::jsonb)
        WHERE id = ${id}::uuid
      `.execute(this.db);
      reversed += Number(numAffectedRows ?? 0);
    }
    return { reversed, skipped: [] };
  }

  async reverseChoices(changes: AlbumChangeRow[]): Promise<AlbumChangeReversal> {
    let reversed = 0;
    const skipped: string[] = [];
    for (const change of changes) {
      const before = change.before as { table: ChoiceTable; ownerId: string; albumIds: string[] };
      const { albumIds: expected } = change.after as { albumIds: string[] };
      const { numAffectedRows } = await sql`
        UPDATE ${sql.table(before.table)} SET "albumIds" = ${before.albumIds}::uuid[]
        WHERE ${choiceOwner(before.table, before.ownerId)} AND "albumIds" = ${expected}::uuid[]
      `.execute(this.db);
      if (Number(numAffectedRows ?? 0) === 0) {
        const name = await this.nameOf(change.albumId);
        if (name !== undefined) {
          skipped.push(name);
        }
      } else {
        reversed += 1;
      }
    }
    return { reversed, skipped };
  }

  /** Puts a Locked flag back only if the person hasn't changed it since. */
  async reverseLock(changes: AlbumChangeRow[]): Promise<AlbumChangeReversal> {
    let reversed = 0;
    const skipped: string[] = [];
    for (const change of changes) {
      if (!change.albumId) {
        continue;
      }
      const { isLocked } = change.before as { isLocked: boolean };
      const result = await this.db
        .updateTable('album')
        .set({ isLocked })
        .where('id', '=', change.albumId)
        .where('isLocked', '=', (change.after as { isLocked: boolean }).isLocked)
        .where('deletedAt', 'is', null)
        .executeTakeFirst();
      if (Number(result.numUpdatedRows) === 0) {
        const name = await this.nameOf(change.albumId);
        if (name !== undefined) {
          skipped.push(name);
        }
      } else {
        await reconcileSubAlbumAccess(this.db, change.albumId);
        reversed += 1;
      }
    }
    return { reversed, skipped };
  }

  /**
   * Restores merged-away albums. The album and its rows were never touched, but phones forgot them when
   * they saw it deleted, so each member is treated as newly added and gets the album's photos again.
   */
  async reverseSoftDelete(changes: AlbumChangeRow[]): Promise<AlbumChangeReversal> {
    let reversed = 0;
    for (const change of changes) {
      if (!change.albumId) {
        continue;
      }
      const result = await this.db
        .updateTable('album')
        .set({ deletedAt: null })
        .where('id', '=', change.albumId)
        .where('deletedAt', 'is not', null)
        .executeTakeFirst();
      if (Number(result.numUpdatedRows) === 0) {
        continue;
      }
      await sql`UPDATE album_user SET "createId" = uuidv7() WHERE "albumId" = ${change.albumId}::uuid`.execute(this.db);
      await reconcileSubAlbumAccess(this.db, change.albumId);
      reversed += 1;
    }
    return { reversed, skipped: [] };
  }
}
