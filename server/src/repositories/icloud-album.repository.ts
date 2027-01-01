import { ConflictException, Injectable } from '@nestjs/common';
import { Kysely, RawBuilder, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { ICloudConfig } from 'src/dtos/icloud-sync.dto.js';
import { AlbumKind, AlbumUserRole, AssetOrder } from 'src/enum.js';
import { AlbumOrderRepository } from 'src/repositories/album-order.repository.js';
import { AlbumRepository, lockAlbumHierarchy } from 'src/repositories/album.repository.js';
import { DB } from 'src/schema/index.js';
import { isOwnedByAlbumOwner } from 'src/utils/album-cover.js';
import { nsfwAssetIdExists } from 'src/utils/database.js';
import { iCloudTargetAssetId } from 'src/utils/icloud-successor.js';
import { isLocked, isNotLocked } from 'src/utils/locked.js';

export type AlbumSyncState = {
  sourceName?: string;
  sourceParentId?: string | null;
  appliedName?: string;
  appliedParentId?: string | null;
  // FL-1952: what we last applied of iCloud's sibling order, sort, photo order and cover
  appliedSortOrder?: number | null;
  appliedOrder?: string;
  appliedCustomOrder?: boolean;
  appliedCover?: string | null;
  /** asset id → the position we last wrote from iCloud */
  appliedPositions?: Record<string, number>;
  /** the iCloud photo order the positions were written from, to skip unchanged albums */
  appliedInputs?: string;
  /** values the user owns: they changed them in Frameleaf, or had before iCloud's were first applied */
  userKept?: string[];
  /** iCloud's look has been applied (or the album was created) since FL-1952 */
  presented?: boolean;
  suppressed?: boolean;
};
type Presentation = {
  sortOrder: number | null;
  order: string;
  isCustomOrder: boolean;
  albumThumbnailAssetId: string | null;
};
type SourceAlbum = {
  connectionId: string;
  libraryKey: string;
  sourceId: string;
  parentSourceId: string | null;
  name: string;
  albumId: string | null;
  source: Record<string, unknown> & {
    _sync?: AlbumSyncState;
  };
};
type DestinationAlbum = {
  id: string;
  albumName: string;
  parentId: string | null;
  icon: string | null;
  sortOrder: number | null;
  kind: string;
};
type Membership = {
  libraryKey: string;
  sourceAlbumId: string;
  sourceAssetId: string;
  albumId: string | null;
  assetId: string | null;
  addedBySync: boolean;
  sourcePresent: boolean;
  targetAlbumId: string | null;
  targetAssetId: string | null;
};
/** A local change wins until the local value again matches our previous applied value. */
export function mergeICloudAlbum(
  current: {
    albumName: string;
    parentId: string | null;
  },
  incoming: {
    name: string;
    parentId: string | null;
    parentSourceId: string | null;
  },
  previous: AlbumSyncState,
) {
  const albumName = current.albumName === previous.appliedName ? incoming.name : current.albumName;
  const parentId = current.parentId === previous.appliedParentId ? incoming.parentId : current.parentId;
  return {
    albumName,
    parentId,
    state: {
      sourceName: incoming.name,
      sourceParentId: incoming.parentSourceId,
      appliedName: current.albumName === previous.appliedName ? albumName : previous.appliedName,
      appliedParentId: current.parentId === previous.appliedParentId ? parentId : previous.appliedParentId,
    } satisfies AlbumSyncState,
  };
}
const fieldNumber = (fields: unknown, key: string): number | undefined => {
  const value = (fields as Record<string, { value?: unknown } | undefined> | undefined)?.[key]?.value;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
};
/**
 * FL-1952: iCloud's look of an album. `sortType` 0 is manual (custom order), 1 is by date (the only date sort
 * Frameleaf has; 2 last modified, 3 import date, 5 title and anything else keep Frameleaf's default).
 */
export function iCloudPresentation(fields: unknown, rank: number, cover: string | null): Partial<Presentation> {
  const sortType = fieldNumber(fields, 'sortType');
  const ascending = fieldNumber(fields, 'sortAscending');
  return {
    sortOrder: rank,
    ...(sortType === 0 && { isCustomOrder: true }),
    ...(sortType === 1 && { isCustomOrder: false }),
    ...(sortType === 1 && ascending !== undefined && { order: ascending ? AssetOrder.Asc : AssetOrder.Desc }),
    ...(cover && { albumThumbnailAssetId: cover }),
  };
}
const presentationDefaults: Presentation = {
  sortOrder: null,
  order: AssetOrder.Desc,
  isCustomOrder: false,
  albumThumbnailAssetId: null,
};
const presentationKeys = [
  ['sortOrder', 'appliedSortOrder'],
  ['order', 'appliedOrder'],
  ['isCustomOrder', 'appliedCustomOrder'],
  ['albumThumbnailAssetId', 'appliedCover'],
] as const;
/**
 * Same rule as `mergeICloudAlbum`: a value follows iCloud while the album still has the value we last applied;
 * once the user changes it in Frameleaf, theirs stays for good. An album mirrored before FL-1952 has no applied
 * values yet: one still at Frameleaf's default takes iCloud's, any other value is the user's.
 */
export function mergeICloudPresentation(
  current: Presentation,
  incoming: Partial<Presentation>,
  previous: AlbumSyncState,
) {
  const changes: Partial<Presentation> = {};
  const kept = new Set(previous.userKept);
  const legacy = previous.presented === undefined && previous.appliedName !== undefined;
  const state: AlbumSyncState = { ...previous, presented: true };
  for (const [key, applied] of presentationKeys) {
    const value = incoming[key];
    if (value === undefined || kept.has(key)) {
      continue;
    }
    const userChanged =
      previous[applied] === undefined
        ? legacy && current[key] !== presentationDefaults[key]
        : current[key] !== previous[applied];
    if (userChanged) {
      kept.add(key);
      continue;
    }
    if (current[key] !== value) {
      (changes as Record<string, unknown>)[key] = value;
    }
    (state as Record<string, unknown>)[applied] = value;
  }
  if (kept.size > 0) {
    state.userKept = [...kept].toSorted();
  }
  return { changes, state };
}
type PresentedAlbum = SourceAlbum &
  Presentation & { albumId: string; rank: number; cover: string | null; inputs: string | null };
/** The albums whose items one step changed, each with the items it put there. */
export type AlbumContents = Map<string, string[]>;
/** Albums and memberships one step changes. */
const RECONCILE_BUDGET = 100;
/** Albums changed while the album hierarchy is locked once. */
const ALBUM_BATCH = 20;

@Injectable()
export class ICloudAlbumRepository {
  constructor(
    @InjectKysely()
    private readonly db: Kysely<DB>,
  ) {}
  /** One bounded step: true once the albums, what is in them and how they look all match iCloud. */
  async reconcile(connectionId: string, ownerId: string, contents: AlbumContents = new Map()): Promise<boolean> {
    // FL-2211: every album change on the server waits for the hierarchy lock, so a step takes it for a few albums
    // at a time, and not at all for what is in them: adding a photo needs only the lock of its own album.
    let budget = RECONCILE_BUDGET;
    for (let more = true; more;) {
      const step = await this.albums(connectionId, ownerId, Math.min(ALBUM_BATCH, budget));
      budget -= step.changed;
      more = step.more;
      if (budget <= 0) {
        return false;
      }
    }
    const changed: AlbumContents = new Map();
    const filled = await this.db.transaction().execute(async (db) => {
      const { config } = await this.connected(db, connectionId, ownerId);
      return this.memberships(db, connectionId, ownerId, budget, config, changed);
    });
    // only once committed, and before anything below can fail
    for (const [albumId, placed] of changed) {
      contents.set(albumId, placed);
    }
    if (!filled) {
      return false;
    }
    // Usually nothing changed: look before taking the lock every album change on the server waits for.
    const current = await this.db.transaction().execute(async (db) => {
      const { config } = await this.connected(db, connectionId, ownerId);
      const rows = await this.presented(db, connectionId, ownerId, config);
      return rows.every((row) => !this.plan(row).due);
    });
    if (current) {
      return true;
    }
    await this.db.transaction().execute(async (db) => {
      // read again here: a cover is chosen by who can see the album, and sharing an album takes this lock
      await lockAlbumHierarchy(db);
      const { config } = await this.connected(db, connectionId, ownerId);
      await this.presentation(db, connectionId, ownerId, config);
    });
    return true;
  }
  private async connected(db: Kysely<DB>, connectionId: string, ownerId: string) {
    // Share-lock the connection: still fences against disconnect, config changes or removal without blocking
    // concurrent downloads (`MediaRecoveryRepository` / `claimBatch`) that also share-lock it.
    const { rows } = await sql<{
      label: string;
      config: ICloudConfig;
    }>`SELECT label,config FROM public.icloud_connection
        WHERE id=${connectionId}::uuid AND "ownerId"=${ownerId}::uuid AND state='connected' FOR SHARE`.execute(db);
    if (!rows[0]) {
      throw new Error('icloud_connection_not_found');
    }
    return rows[0];
  }
  private async albums(
    connectionId: string,
    ownerId: string,
    limit: number,
  ): Promise<{ changed: number; more: boolean }> {
    return this.db.transaction().execute(async (db) => {
      await lockAlbumHierarchy(db);
      const connection = await this.connected(db, connectionId, ownerId);
      const containerResult = await this.container(db, connectionId, ownerId, connection.label);
      const container = containerResult.id;
      const created = containerResult.created ? 1 : 0;
      const budget = limit - created;
      const { rows } = await this.pendingAlbums(db, connectionId, ownerId, connection.config, budget);
      for (const row of rows) {
        const parent = row.parentSourceId
          ? await sql<{
              albumId: string | null;
              suppressed: boolean;
            }>`SELECT "albumId",coalesce((source->'_sync'->>'suppressed')::boolean,false) AS suppressed
          FROM public.icloud_album WHERE "connectionId"=${connectionId}::uuid AND "libraryKey"=${row.libraryKey}
          AND "sourceId"=${row.parentSourceId} AND NOT deleted`
              .execute(db)
              .then(({ rows }) => rows[0])
          : undefined;
        // A folder whose album the owner merged, deleted or gave away is only marked suppressed once its own row is
        // read, which can be after this one: refusing here rolled that back and stopped every later sync too.
        const parentId =
          parent?.albumId && !parent.suppressed && (await this.ownedAlbum(db, parent.albumId, ownerId))
            ? parent.albumId
            : container;
        if (!row.albumId) {
          row.albumId = await this.createAlbum(db, row.name, parentId, ownerId);
          await this.saveState(db, row, {
            sourceName: row.name,
            sourceParentId: row.parentSourceId,
            appliedName: row.name,
            appliedParentId: parentId,
            presented: false,
          });
          continue;
        }
        const current = await this.ownedAlbum(db, row.albumId, ownerId);
        if (!current) {
          // A user removed/transferred this mapping. Do not silently recreate it or touch its new owner.
          row.albumId = null;
          await this.saveState(db, row, { ...row.source._sync, suppressed: true });
          continue;
        }
        const merged = mergeICloudAlbum(
          current,
          { name: row.name, parentId, parentSourceId: row.parentSourceId },
          row.source._sync ?? {},
        );
        if (merged.albumName !== current.albumName) {
          await sql`UPDATE album SET "albumName"=${merged.albumName} WHERE id=${row.albumId}::uuid`.execute(db);
        }
        if (merged.parentId !== current.parentId) {
          await new AlbumRepository(db).reparentIn(db, row.albumId, merged.parentId);
          if (merged.parentId) await this.promoteToCollection(db, merged.parentId);
        }
        await this.saveState(db, row, { ...row.source._sync, ...merged.state });
      }
      const changed = rows.length + created;
      if (rows.length === budget) {
        return { changed, more: true };
      }
      const remaining = await this.pendingAlbums(db, connectionId, ownerId, connection.config, 1);
      if (remaining.rows.length > 0) {
        return { changed, more: true };
      }
      const unresolved = await sql`SELECT 1 FROM public.icloud_album s WHERE s."connectionId"=${connectionId}::uuid
        AND s."libraryKey"<>'' AND NOT s.deleted AND s."albumId" IS NULL AND NOT coalesce((s.source->'_sync'->>'suppressed')::boolean,false)
        AND ${this.selected(connection.config)} LIMIT 1`.execute(db);
      if (unresolved.rows.length > 0) {
        throw new Error('icloud_album_parent_unresolved');
      }
      return { changed, more: false };
    });
  }
  private members(
    connectionId: string,
    album: RawBuilder<unknown>,
    source: RawBuilder<unknown>,
    sourceId: RawBuilder<unknown>,
  ) {
    return sql`public.icloud_membership m JOIN public.icloud_record r ON r."connectionId"=m."connectionId"
        AND r."libraryKey"=m."libraryKey" AND r."recordId"=m."sourceAssetId" || '-IN-' || m."sourceAlbumId" AND NOT r.deleted
        WHERE m."connectionId"=${connectionId}::uuid AND m."libraryKey"=${source} AND m."sourceAlbumId"=${sourceId}
          AND m."sourcePresent" AND m."albumId"=${album} AND m."assetId" IS NOT NULL`;
  }
  /** Every mirrored album as it is and as iCloud has it. */
  // ponytail: one statement over every mirrored album each finished reconcile; track changed albums if it shows.
  private async presented(db: Kysely<DB>, connectionId: string, ownerId: string, config: ICloudConfig) {
    const listed = this.members(connectionId, sql`s."albumId"`, sql`s."libraryKey"`, sql`s."sourceId"`);
    // someone besides the owner sees the album (as `isSharedAlbum` in cover-references), so no sensitive cover
    const shared = sql`(a.kind='space' OR EXISTS(SELECT 1 FROM album_user o WHERE o."albumId"=a.id AND o.role<>'owner')
      OR EXISTS(SELECT 1 FROM shared_space_album l WHERE l."linkedAlbumId"=a.id)
      OR EXISTS(SELECT 1 FROM shared_link k WHERE k."albumId"=a.id))`;
    // FL-2210: any of the owner's Locked photos may be the cover; others are shown a safe one, and the owner none
    // until the session is unlocked. An album that always uses its newest item never takes iCloud's.
    const lockedCover = sql`(${isLocked('x')} AND ${isOwnedByAlbumOwner(sql`a.id`, 'x')})`;
    const { rows } =
      await sql<PresentedAlbum>`SELECT s.*,a."sortOrder",a."order",a."isCustomOrder",a."albumThumbnailAssetId",
        (row_number() OVER (PARTITION BY s."libraryKey",s."parentSourceId"
          ORDER BY (s.source#>>'{fields,position,value}')::float8 NULLS LAST,s."sourceId") - 1)::int AS rank,
        (SELECT m."assetId" FROM ${listed}
          AND r.fields#>>'{isKeyAsset,value}' IN ('1','true')
          AND NOT EXISTS(SELECT 1 FROM public.album_cover_follows_newest n WHERE n."albumId"=a.id)
          AND EXISTS(SELECT 1 FROM asset x WHERE x.id=m."assetId" AND x."deletedAt" IS NULL
            AND ((${isNotLocked('x')} AND (NOT ${nsfwAssetIdExists(sql`x.id`)} OR NOT ${shared})) OR ${lockedCover}))
          ORDER BY m."sourceAssetId" LIMIT 1) AS cover,
        CASE WHEN s.source#>>'{fields,sortType,value}'='0' THEN (SELECT md5(string_agg(m."assetId"::text || ':'
          || coalesce(r.fields#>>'{position,value}',''),',' ORDER BY m."assetId",r.fields#>>'{position,value}')) FROM ${listed})
        END AS inputs
      FROM public.icloud_album s JOIN album a ON a.id=s."albumId" AND a."deletedAt" IS NULL
      JOIN album_user u ON u."albumId"=a.id AND u."userId"=${ownerId}::uuid AND u.role='owner'
      WHERE s."connectionId"=${connectionId}::uuid AND s."libraryKey"<>'' AND NOT s.deleted
        AND NOT coalesce((s.source->'_sync'->>'suppressed')::boolean,false) AND ${this.selected(config)}`.execute(db);
    return rows;
  }
  /** What an album still needs, from what was read about it. */
  private plan(row: PresentedAlbum) {
    const previous = row.source._sync ?? {};
    const { changes, state } = mergeICloudPresentation(
      row,
      iCloudPresentation(row.source.fields, row.rank, row.cover),
      previous,
    );
    // A manual album takes iCloud's photo order while it is in the custom order we set, when iCloud's order or
    // photos changed, unless the user has moved one of the photos we placed.
    const positions =
      row.inputs !== null &&
      { ...row, ...changes }.isCustomOrder &&
      state.appliedCustomOrder === true &&
      !state.userKept?.includes('positions') &&
      (row.inputs !== state.appliedInputs || changes.isCustomOrder !== undefined);
    const due = Object.keys(changes).length > 0 || positions || JSON.stringify(state) !== JSON.stringify(previous);
    return { changes, state, positions, due };
  }
  /** FL-1952: iCloud's album order among siblings, sort, photo order and cover, once every membership is in place. */
  private async presentation(db: Kysely<DB>, connectionId: string, ownerId: string, config: ICloudConfig) {
    for (const row of await this.presented(db, connectionId, ownerId, config)) {
      const { changes, state, positions } = this.plan(row);
      if (Object.keys(changes).length > 0) {
        await sql`UPDATE album SET "sortOrder"=${changes.sortOrder === undefined ? sql`"sortOrder"` : sql`${changes.sortOrder}::float8`},
          "order"=${changes.order ?? sql`"order"`},
          "isCustomOrder"=${changes.isCustomOrder ?? sql`"isCustomOrder"`},
          "albumThumbnailAssetId"=${changes.albumThumbnailAssetId === undefined ? sql`"albumThumbnailAssetId"` : sql`${changes.albumThumbnailAssetId}::uuid`}
          WHERE id=${row.albumId}::uuid`.execute(db);
      }
      if (positions) {
        const placed = state.appliedPositions ?? {};
        const moved = await sql`SELECT 1 FROM album_asset aa WHERE aa."albumId"=${row.albumId}::uuid
          AND ${placed}::jsonb ? aa."assetId"::text
          AND aa.position IS DISTINCT FROM (${placed}::jsonb->>aa."assetId"::text)::float8 LIMIT 1`.execute(db);
        if (moved.rows.length > 0) {
          state.userKept = [...(state.userKept ?? []), 'positions'].toSorted();
        } else {
          const own = this.members(connectionId, sql`aa."albumId"`, sql`${row.libraryKey}`, sql`${row.sourceId}`);
          await sql`UPDATE album_asset aa SET position=(r.fields#>>'{position,value}')::float8 FROM ${own}
            AND m."assetId"=aa."assetId" AND aa."albumId"=${row.albumId}::uuid
            AND jsonb_typeof(r.fields#>'{position,value}')='number'
            AND aa.position IS DISTINCT FROM (r.fields#>>'{position,value}')::float8`.execute(db);
          // photos without an iCloud place (added in Frameleaf) go after iCloud's
          await new AlbumOrderRepository(db).placeUnplaced(row.albumId, (changes.order ?? row.order) as AssetOrder, db);
          // ponytail: one entry a photo in the album's sync state; fine for albums of thousands
          state.appliedPositions = await sql<{ placed: Record<string, number> | null }>`
            SELECT jsonb_object_agg(aa."assetId"::text,aa.position) AS placed FROM album_asset aa, ${own}
              AND m."assetId"=aa."assetId" AND aa."albumId"=${row.albumId}::uuid AND jsonb_typeof(r.fields#>'{position,value}')='number'`
            .execute(db)
            .then(({ rows }) => rows[0]?.placed ?? {});
          state.appliedInputs = row.inputs ?? undefined;
        }
      }
      if (JSON.stringify(state) !== JSON.stringify(row.source._sync ?? {})) {
        await this.saveState(db, row, state);
      }
    }
  }
  // FL-1956: a Shared Album is no library, so a choice of libraries never leaves it out; a choice of albums can
  private selected(config: ICloudConfig) {
    return sql`(${config.libraries.length === 0} OR s."libraryKey"=ANY(${config.libraries}::text[]) OR s.source ? 'sharedCollection')
      AND (${config.albums.length === 0} OR (s."libraryKey" || ':' || s."sourceId")=ANY(${config.albums}::text[])
        OR coalesce((s.source->>'isFolder')::boolean,false))`;
  }
  private pendingAlbums(db: Kysely<DB>, connectionId: string, ownerId: string, config: ICloudConfig, limit: number) {
    return sql<SourceAlbum>`SELECT s.* FROM public.icloud_album s
      LEFT JOIN public.icloud_album p ON p."connectionId"=s."connectionId" AND p."libraryKey"=s."libraryKey"
        AND p."sourceId"=s."parentSourceId" AND NOT p.deleted
      WHERE s."connectionId"=${connectionId}::uuid AND s."libraryKey"<>'' AND NOT s.deleted
        AND NOT coalesce((s.source->'_sync'->>'suppressed')::boolean,false) AND ${this.selected(config)}
        AND (p."sourceId" IS NULL OR p."albumId" IS NOT NULL OR coalesce((p.source->'_sync'->>'suppressed')::boolean,false))
        AND (s."albumId" IS NULL OR s.source->'_sync'->>'sourceName' IS DISTINCT FROM s.name
          OR s.source->'_sync'->>'sourceParentId' IS DISTINCT FROM s."parentSourceId"
          OR NOT EXISTS(SELECT 1 FROM album a JOIN album_user u ON u."albumId"=a.id
            WHERE a.id=s."albumId" AND a."deletedAt" IS NULL AND u."userId"=${ownerId}::uuid AND u.role='owner'))
      ORDER BY s."libraryKey",s."sourceId" LIMIT ${limit}`.execute(db);
  }
  private async ownedAlbum(db: Kysely<DB>, id: string, ownerId: string) {
    const { rows } =
      await sql<DestinationAlbum>`SELECT a.id,a."albumName",a."parentId",a.icon,a."sortOrder",a.kind FROM album a
      JOIN album_user u ON u."albumId"=a.id WHERE a.id=${id}::uuid AND a."deletedAt" IS NULL
        AND u."userId"=${ownerId}::uuid AND u.role='owner' FOR UPDATE OF a`.execute(db);
    return rows[0];
  }
  private async container(db: Kysely<DB>, connectionId: string, ownerId: string, label: string) {
    await sql`INSERT INTO public.icloud_album ("connectionId","libraryKey","sourceId",name)
      VALUES (${connectionId}::uuid,'','__icloud_container__',${`iCloud (${label})`}) ON CONFLICT DO NOTHING`.execute(
      db,
    );
    const row = await sql<SourceAlbum>`SELECT * FROM public.icloud_album WHERE "connectionId"=${connectionId}::uuid
      AND "libraryKey"='' AND "sourceId"='__icloud_container__'`
      .execute(db)
      .then(({ rows }) => rows[0]);
    if (row.source._sync?.suppressed) {
      throw new Error('icloud_container_removed');
    }
    if (row.albumId) {
      if (!(await this.ownedAlbum(db, row.albumId, ownerId))) {
        throw new Error('icloud_container_removed');
      }
      return { id: row.albumId, created: false };
    }
    row.albumId = await this.createAlbum(db, row.name, null, ownerId, 'collection');
    await this.saveState(db, row, {
      sourceName: row.name,
      sourceParentId: null,
      appliedName: row.name,
      appliedParentId: null,
    });
    return { id: row.albumId, created: true };
  }
  private async createAlbum(
    db: Kysely<DB>,
    name: string,
    parentId: string | null,
    ownerId: string,
    kind: 'album' | 'collection' = 'album',
  ) {
    const { id } = await new AlbumRepository(db).create(
      { albumName: name, parentId, kind: kind as AlbumKind },
      [],
      [{ userId: ownerId, role: AlbumUserRole.Owner }],
      ownerId,
    );
    if (parentId) await this.promoteToCollection(db, parentId);
    return id;
  }
  /** An album that holds albums is a collection; mirrored iCloud folders become collections the first time they get a child. */
  private async promoteToCollection(db: Kysely<DB>, id: string) {
    await sql`UPDATE album SET kind='collection' WHERE id=${id}::uuid AND kind='album'`.execute(db);
  }
  private async saveState(db: Kysely<DB>, row: SourceAlbum, state: AlbumSyncState) {
    await sql`UPDATE public.icloud_album SET "albumId"=${row.albumId}::uuid,
      source=jsonb_set(source,'{_sync}',${state}::jsonb,true) WHERE "connectionId"=${row.connectionId}::uuid
      AND "libraryKey"=${row.libraryKey} AND "sourceId"=${row.sourceId}`.execute(db);
  }
  private async memberships(
    db: Kysely<DB>,
    connectionId: string,
    ownerId: string,
    limit: number,
    config: ICloudConfig,
    contents: AlbumContents,
  ): Promise<boolean> {
    const selection = sql<Membership>`SELECT m.*,s."albumId" AS "targetAlbumId",r."assetId" AS "targetAssetId"
      FROM public.icloud_membership m JOIN public.icloud_album s
        ON s."connectionId"=m."connectionId" AND s."libraryKey"=m."libraryKey" AND s."sourceId"=m."sourceAlbumId" AND NOT s.deleted
      LEFT JOIN LATERAL (SELECT a.id AS "assetId" FROM public.icloud_resource r JOIN asset a ON a.id=${iCloudTargetAssetId('r')}
        WHERE r."auditRequestId" IS NULL AND r."connectionId"=m."connectionId" AND r."libraryKey"=m."libraryKey" AND r."sourceAssetId"=m."sourceAssetId"
          AND r."ownerId"=${ownerId}::uuid AND a."ownerId"=${ownerId}::uuid AND a."deletedAt" IS NULL
          AND coalesce((r.source->>'current')::boolean,true)
          AND r.role='original' AND r.status IN ('committed','finalized','reused') ORDER BY r."updatedAt" DESC,r.id LIMIT 1) r ON true
      WHERE m."connectionId"=${connectionId}::uuid
        -- implied by the last condition; without it each entry long gone from iCloud has its photo looked up too
        AND (m."sourcePresent" OR (m."addedBySync" AND m."albumId" IS NOT NULL AND m."assetId" IS NOT NULL))
        AND (${config.libraries.length === 0} OR m."libraryKey"=ANY(${config.libraries}::text[]) OR s.source ? 'sharedCollection')
        AND (${config.albums.length === 0} OR (m."libraryKey" || ':' || m."sourceAlbumId")=ANY(${config.albums}::text[]))
        AND NOT coalesce((s.source#>>'{_sync,suppressed}')::boolean,false)
        AND EXISTS(SELECT 1 FROM album a JOIN album_user u ON u."albumId"=a.id WHERE a.id=s."albumId" AND a."deletedAt" IS NULL
          AND u."userId"=${ownerId}::uuid AND u.role='owner')
        AND ((m."sourcePresent" AND r."assetId" IS NOT NULL AND (m."albumId" IS DISTINCT FROM s."albumId" OR m."assetId" IS DISTINCT FROM r."assetId"))
          OR (NOT m."sourcePresent" AND m."addedBySync" AND m."albumId" IS NOT NULL AND m."assetId" IS NOT NULL
            AND EXISTS(SELECT 1 FROM public.icloud_checkpoint c WHERE c."connectionId"=m."connectionId"
              AND c.scope='memberships:' || m."libraryKey" || ':' || m."sourceAlbumId" AND c.complete)))
      ORDER BY m."libraryKey",m."sourceAlbumId",m."sourceAssetId" LIMIT ${limit}`;
    const candidates = (await selection.execute(db)).rows;
    if (candidates.length === 0) return candidates.length < limit;
    const albumIds = new Set(
      candidates.flatMap(({ albumId, targetAlbumId }) => [albumId, targetAlbumId]).filter((id): id is string => !!id),
    );
    return new AlbumRepository(db).withMembershipWrite([...albumIds], async () => {
      // A manual removal ends source ownership; reread it after that writer releases the album.
      const { rows } = await selection.execute(db);
      if (rows.some(({ albumId, targetAlbumId }) => [albumId, targetAlbumId].some((id) => id && !albumIds.has(id)))) {
        throw new ConflictException('icloud_album_membership_changed');
      }
      for (const row of rows) {
        if (row.addedBySync && row.albumId && row.assetId) {
          await sql`DELETE FROM album_asset aa WHERE aa."albumId"=${row.albumId}::uuid AND aa."assetId"=${row.assetId}::uuid
          AND EXISTS(SELECT 1 FROM album_user u WHERE u."albumId"=aa."albumId" AND u."userId"=${ownerId}::uuid AND u.role='owner')
          AND EXISTS(SELECT 1 FROM asset a WHERE a.id=aa."assetId" AND a."ownerId"=${ownerId}::uuid
            AND (${!row.sourcePresent} OR a."deletedAt" IS NULL))
          AND NOT EXISTS(SELECT 1 FROM public.icloud_membership other WHERE other."albumId"=aa."albumId" AND other."assetId"=aa."assetId"
            AND (other."sourcePresent" OR NOT other."addedBySync")
            AND (other."connectionId",other."libraryKey",other."sourceAlbumId",other."sourceAssetId") IS DISTINCT FROM
              (${connectionId}::uuid,${row.libraryKey},${row.sourceAlbumId},${row.sourceAssetId}))`.execute(db);
          contents.set(row.albumId, contents.get(row.albumId) ?? []);
        }
        let inserted = false;
        if (row.sourcePresent && row.targetAlbumId && row.targetAssetId) {
          inserted =
            (await sql`INSERT INTO album_asset ("albumId","assetId") VALUES (${row.targetAlbumId}::uuid,${row.targetAssetId}::uuid)
          ON CONFLICT DO NOTHING RETURNING "assetId"`
              .execute(db)
              .then(({ rows }) => rows.length)) > 0;
          if (inserted) {
            contents.set(row.targetAlbumId, [...(contents.get(row.targetAlbumId) ?? []), row.targetAssetId]);
          } else {
            inserted =
              (await sql`SELECT 1 FROM public.icloud_membership WHERE "albumId"=${row.targetAlbumId}::uuid
            AND "assetId"=${row.targetAssetId}::uuid AND "addedBySync" AND "sourcePresent" LIMIT 1`
                .execute(db)
                .then(({ rows }) => rows.length)) > 0;
          }
        }
        await sql`UPDATE public.icloud_membership SET "albumId"=${row.sourcePresent ? row.targetAlbumId : null}::uuid,
        "assetId"=${row.sourcePresent ? row.targetAssetId : null}::uuid,"addedBySync"=${inserted}
        WHERE "connectionId"=${connectionId}::uuid AND "libraryKey"=${row.libraryKey} AND "sourceAlbumId"=${row.sourceAlbumId}
          AND "sourceAssetId"=${row.sourceAssetId}`.execute(db);
      }
      return rows.length < limit;
    });
  }
}
