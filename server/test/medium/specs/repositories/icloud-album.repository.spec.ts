import { Kysely, RawBuilder, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { ICloudConfigSchema } from 'src/dtos/icloud-sync.dto.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import {
  type AlbumContents,
  ICloudAlbumRepository,
  mergeICloudAlbum,
} from 'src/repositories/icloud-album.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { DB } from 'src/schema/index.js';
import { ICloudAlbumService } from 'src/services/icloud-album.service.js';
import { recordICloudSuccessor } from 'src/utils/icloud-successor.js';
import { seedCanonicalAsset, seedCanonicalUser } from 'test/fixtures/canonical-database.js';
import { getKyselyDB } from 'test/utils.js';

describe('iCloud album owner and provenance reconciliation (PostgreSQL)', () => {
  let db: Kysely<DB>;
  let service: ICloudAlbumService;
  const queueAll = vi.fn().mockResolvedValue(undefined);
  beforeAll(async () => {
    db = await getKyselyDB();

    service = new ICloudAlbumService(new ICloudAlbumRepository(db), new PartnerOriginRepository(db), {
      queueAll,
    } as unknown as JobRepository);
  });
  afterAll(async () => {
    await db?.destroy();
  });
  beforeEach(async () => {});

  async function arrange() {
    const connectionId = randomUUID(),
      ownerId = randomUUID();
    await seedCanonicalUser(db, { id: ownerId });
    await sql`INSERT INTO public.icloud_connection(id,"ownerId",label,state,config)
      VALUES(${connectionId}::uuid,${ownerId}::uuid,'Family','connected',${ICloudConfigSchema.parse({})}::jsonb)`.execute(
      db,
    );
    return { connectionId, ownerId };
  }
  async function source(connectionId: string, sourceId: string, parentSourceId: string | null = null, folder = false) {
    await sql`INSERT INTO public.icloud_album("connectionId","libraryKey","sourceId","parentSourceId",name,source)
      VALUES(${connectionId}::uuid,'private',${sourceId},${parentSourceId},${sourceId},${{ isFolder: folder }}::jsonb)`.execute(
      db,
    );
  }
  async function finish(context: { connectionId: string; ownerId: string }) {
    for (let i = 0; i < 10; i++) {
      if (await service.reconcile(context.connectionId, context.ownerId)) {
        return;
      }
    }
    throw new Error('unbounded reconciliation');
  }
  const rows = <T>(query: RawBuilder<T>) => query.execute(db).then((result) => result.rows);
  const first = <T>(query: RawBuilder<T>) => rows(query).then((result) => result[0]);
  const mapped = (connectionId: string, sourceId: string) =>
    first(
      sql<{
        albumId: string;
      }>`SELECT "albumId" FROM public.icloud_album WHERE "connectionId"=${connectionId}::uuid AND "sourceId"=${sourceId}`,
    ).then((row) => row.albumId);
  async function membership(
    context: { connectionId: string; ownerId: string },
    sourceAssetId: string,
    assetId = randomUUID(),
  ) {
    await seedCanonicalAsset(db, { id: assetId, ownerId: context.ownerId });
    await sql`INSERT INTO public.icloud_resource("connectionId","ownerId","libraryKey",library,"sourceAssetId","recordId","resourceKey",role,fingerprint,source,"expectedSize",status,"assetId")
      VALUES(${context.connectionId}::uuid,${context.ownerId}::uuid,'private','{}',${sourceAssetId},'master','resOriginalRes','original','v1','{}',3,'finalized',${assetId}::uuid)`.execute(
      db,
    );
    await sql`INSERT INTO public.icloud_membership("connectionId","libraryKey","sourceAlbumId","sourceAssetId","snapshotId")
      VALUES(${context.connectionId}::uuid,'private','album',${sourceAssetId},${randomUUID()}::uuid)`.execute(db);
    return assetId;
  }
  it('maps and reparents nested IDs with canonical album closure', async () => {
    const context = await arrange();
    await source(context.connectionId, 'folder', null, true);
    await source(context.connectionId, 'other', null, true);
    await source(context.connectionId, 'child', 'folder');
    await finish(context);
    const child = await mapped(context.connectionId, 'child'),
      parent = await mapped(context.connectionId, 'folder'),
      other = await mapped(context.connectionId, 'other');
    expect(await first(sql`SELECT "parentId" FROM album WHERE id=${child}::uuid`)).toEqual({ parentId: parent });
    await sql`UPDATE public.icloud_album SET name='Renamed',"parentSourceId"='other' WHERE "connectionId"=${context.connectionId}::uuid AND "sourceId"='child'`.execute(
      db,
    );
    await finish(context);
    expect(await mapped(context.connectionId, 'child')).toBe(child);
    expect(await first(sql`SELECT "albumName","parentId" FROM album WHERE id=${child}::uuid`)).toEqual({
      albumName: 'Renamed',
      parentId: other,
    });
    expect(
      await rows(sql`SELECT 1 FROM album_closure WHERE id_ancestor=${parent}::uuid AND id_descendant=${child}::uuid`),
    ).toHaveLength(0);
    expect(
      await rows(
        sql`SELECT 1 FROM public.album_closure WHERE id_ancestor=${other}::uuid AND id_descendant=${child}::uuid`,
      ),
    ).toHaveLength(1);
    expect(
      await first(
        sql`SELECT source FROM public.icloud_album WHERE "connectionId"=${context.connectionId}::uuid AND "sourceId"='child'`,
      ),
    ).toMatchObject({ source: { _sync: { appliedName: 'Renamed' } } });
  });
  it('preserves manual rename/move and source deletion', async () => {
    const context = await arrange();
    await source(context.connectionId, 'album');
    await finish(context);
    const id = await mapped(context.connectionId, 'album');
    await sql`UPDATE album SET "albumName"='My name',"parentId"=NULL WHERE id=${id}::uuid`.execute(db);
    await sql`UPDATE public.icloud_album SET name='Source changed' WHERE "connectionId"=${context.connectionId}::uuid AND "sourceId"='album'`.execute(
      db,
    );
    await finish(context);
    expect(await first(sql`SELECT "albumName","parentId" FROM album WHERE id=${id}::uuid`)).toEqual({
      albumName: 'My name',
      parentId: null,
    });
    await sql`UPDATE public.icloud_album SET deleted=true WHERE "connectionId"=${context.connectionId}::uuid`.execute(
      db,
    );
    await finish(context);
    expect(await rows(sql`SELECT id FROM album WHERE id=${id}::uuid`)).toHaveLength(1);
  });
  it('deduplicates original memberships and requires complete snapshot for removal', async () => {
    const context = await arrange();
    await source(context.connectionId, 'album');
    await finish(context);
    const albumId = await mapped(context.connectionId, 'album');
    const assetId = await membership(context, 'logical-a');
    await membership(context, 'logical-b', assetId);
    const placed: AlbumContents = new Map();
    await new ICloudAlbumRepository(db).reconcile(context.connectionId, context.ownerId, placed);
    expect(placed).toEqual(new Map([[albumId, [assetId]]]));
    await finish(context);
    expect(await rows(sql`SELECT 1 FROM album_asset WHERE "albumId"=${albumId}::uuid`)).toHaveLength(1);
    await sql`UPDATE public.icloud_membership SET "sourcePresent"=false WHERE "connectionId"=${context.connectionId}::uuid`.execute(
      db,
    );
    await sql`INSERT INTO public.icloud_checkpoint("connectionId",scope,complete,"snapshotId") VALUES(${context.connectionId}::uuid,'memberships:private:album',false,${randomUUID()}::uuid)`.execute(
      db,
    );
    await finish(context);
    expect(await rows(sql`SELECT 1 FROM album_asset WHERE "albumId"=${albumId}::uuid`)).toHaveLength(1);
    await sql`UPDATE public.icloud_checkpoint SET complete=true WHERE "connectionId"=${context.connectionId}::uuid`.execute(
      db,
    );
    await finish(context);
    expect(await rows(sql`SELECT 1 FROM album_asset WHERE "albumId"=${albumId}::uuid`)).toHaveLength(0);
  });
  it.each(['single', 'all'])(
    'preserves a manual re-add after %s removal when the iCloud source later drops the item',
    async (mode) => {
      const context = await arrange();
      await source(context.connectionId, 'album');
      await finish(context);
      const albumId = await mapped(context.connectionId, 'album');
      const assetId = await membership(context, 'logical');
      await finish(context);
      const albums = new AlbumRepository(db);
      if (mode === 'single') await albums.removeAssetIds(albumId, [assetId]);
      else await albums.removeAssetsFromAll([assetId]);
      await albums.addAssetIds(albumId, [assetId]);
      expect(
        await first(
          sql`SELECT "addedBySync" FROM public.icloud_membership WHERE "connectionId"=${context.connectionId}::uuid`,
        ),
      ).toEqual({ addedBySync: false });
      await sql`UPDATE public.icloud_membership SET "sourcePresent"=false WHERE "connectionId"=${context.connectionId}::uuid`.execute(
        db,
      );
      await sql`INSERT INTO public.icloud_checkpoint("connectionId",scope,complete,"snapshotId") VALUES(${context.connectionId}::uuid,'memberships:private:album',true,${randomUUID()}::uuid)`.execute(
        db,
      );
      await finish(context);
      expect(await rows(sql`SELECT "assetId" FROM album_asset WHERE "albumId"=${albumId}::uuid`)).toEqual([
        { assetId },
      ]);
    },
  );

  it('rereads manual ownership after waiting for a remove/readd on a separate connection', async () => {
    const context = await arrange();
    await source(context.connectionId, 'album');
    await finish(context);
    const albumId = await mapped(context.connectionId, 'album');
    const assetId = await membership(context, 'logical');
    await finish(context);
    await sql`UPDATE public.icloud_membership SET "sourcePresent"=false WHERE "connectionId"=${context.connectionId}::uuid`.execute(
      db,
    );
    await sql`INSERT INTO public.icloud_checkpoint("connectionId",scope,complete,"snapshotId") VALUES(${context.connectionId}::uuid,'memberships:private:album',true,${randomUUID()}::uuid)`.execute(
      db,
    );
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const connection = Promise.withResolvers<number>();
    let manual: Promise<void> | undefined;
    let sync: Promise<unknown> | undefined;
    try {
      manual = db.transaction().execute((tx) =>
        new AlbumRepository(tx).withMembershipWrite([albumId], async (_tx, albums) => {
          await albums.removeAssetIds(albumId, [assetId]);
          await albums.addAssetIds(albumId, [assetId]);
          entered.resolve();
          await release.promise;
        }),
      );
      await Promise.race([
        entered.promise,
        manual.then(() => {
          throw new Error('Manual writer did not enter');
        }),
      ]);
      sync = db
        .connection()
        .execute(async (db) => {
          const { rows } = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(db);
          connection.resolve(rows[0].pid);
          return new ICloudAlbumRepository(db).reconcile(context.connectionId, context.ownerId);
        })
        .then((value) => ({ value }))
        .catch((error: unknown) => ({ error }));
      const pid = await Promise.race([
        connection.promise,
        sync.then(() => {
          throw new Error('Sync did not enter its connection');
        }),
      ]);
      await vi.waitFor(
        async () => {
          const { rows } = await sql<{ blocked: boolean }>`SELECT cardinality(pg_blocking_pids(${pid}::int)) > 0
          AND query LIKE '%for no key update%' AS blocked FROM pg_stat_activity WHERE pid=${pid}::int`.execute(db);
          expect(rows[0]?.blocked).toBe(true);
        },
        { timeout: 5000, interval: 25 },
      );
      release.resolve();
      await manual;
      expect(await sync).toEqual({ value: true });
      expect(await rows(sql`SELECT "assetId" FROM album_asset WHERE "albumId"=${albumId}::uuid`)).toEqual([
        { assetId },
      ]);
      expect(
        await first(
          sql`SELECT "addedBySync" FROM public.icloud_membership WHERE "connectionId"=${context.connectionId}::uuid`,
        ),
      ).toEqual({ addedBySync: false });
    } finally {
      release.resolve();
      await Promise.allSettled([manual, sync].filter((value): value is Promise<unknown> => !!value));
    }
  });

  it('leaves the album hierarchy free while it waits to put photos in an album (FL-2211)', async () => {
    const context = await arrange();
    await source(context.connectionId, 'album');
    await finish(context);
    const albumId = await mapped(context.connectionId, 'album');
    const assetId = await membership(context, 'photo');
    let reconciling: Promise<void> | undefined;
    await db.transaction().execute(async (tx) => {
      await sql`SELECT id FROM album WHERE id=${albumId}::uuid FOR UPDATE`.execute(tx);
      reconciling = finish(context);
      reconciling.catch(() => {});
      const waiting = () =>
        sql<{ waiting: boolean }>`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
          WHERE datname=current_database() AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting`
          .execute(tx)
          .then(({ rows }) => rows[0].waiting);
      for (let attempt = 0; attempt < 100 && !(await waiting()); attempt++) {
        await new Promise((done) => setTimeout(done, 10));
      }
      expect(await waiting()).toBe(true);
      const { rows } = await sql<{ free: boolean }>`SELECT pg_try_advisory_xact_lock(
        hashtextextended('frameleaf:album-hierarchy', 0)) AS free`.execute(tx);
      expect(rows[0].free).toBe(true);
    });
    await reconciling;
    expect(await rows(sql`SELECT "assetId" FROM album_asset WHERE "albumId"=${albumId}::uuid`)).toEqual([{ assetId }]);
  });
  it('does not lock the albums to present them again when nothing changed (FL-2436)', async () => {
    const context = await arrange();
    await source(context.connectionId, 'album');
    await membership(context, 'photo');
    await finish(context);
    const repository = new ICloudAlbumRepository(db);
    const presentation = vi.spyOn(repository as unknown as { presentation: () => Promise<void> }, 'presentation');
    expect(await repository.reconcile(context.connectionId, context.ownerId)).toBe(true);
    expect(presentation).not.toHaveBeenCalled();

    await sql`UPDATE public.icloud_album SET source=jsonb_set(source,'{fields}','{"sortType":{"value":1},"sortAscending":{"value":1}}')
      WHERE "connectionId"=${context.connectionId}::uuid AND "sourceId"='album'`.execute(db);
    expect(await repository.reconcile(context.connectionId, context.ownerId)).toBe(true);
    expect(presentation).toHaveBeenCalledTimes(1);
    const albumId = await mapped(context.connectionId, 'album');
    expect(await first(sql`SELECT "order" FROM album WHERE id=${albumId}::uuid`)).toEqual({ order: 'asc' });
  });
  it('leaves manual collision provenance false and preserves manual membership', async () => {
    const context = await arrange();
    await source(context.connectionId, 'album');
    await finish(context);
    const albumId = await mapped(context.connectionId, 'album');
    const assetId = await membership(context, 'logical');
    await sql`INSERT INTO album_asset("albumId","assetId") VALUES(${albumId}::uuid,${assetId}::uuid)`.execute(db);
    await finish(context);
    expect(
      await first(
        sql`SELECT "addedBySync" FROM public.icloud_membership WHERE "connectionId"=${context.connectionId}::uuid`,
      ),
    ).toEqual({ addedBySync: false });
    await sql`UPDATE public.icloud_membership SET "sourcePresent"=false WHERE "connectionId"=${context.connectionId}::uuid`.execute(
      db,
    );
    await sql`INSERT INTO public.icloud_checkpoint("connectionId",scope,complete,"snapshotId") VALUES(${context.connectionId}::uuid,'memberships:private:album',true,${randomUUID()}::uuid)`.execute(
      db,
    );
    await finish(context);
    expect(await rows(sql`SELECT 1 FROM album_asset WHERE "albumId"=${albumId}::uuid`)).toHaveLength(1);
  });
  it('keeps syncing when the album of an iCloud folder is gone, whichever of its albums is read first', async () => {
    const context = await arrange();
    await source(context.connectionId, 'folder', null, true);
    await source(context.connectionId, 'a-gone', 'folder');
    await source(context.connectionId, 'b-renamed', 'folder');
    await finish(context);
    const [folder, gone, renamed] = await Promise.all(
      ['folder', 'a-gone', 'b-renamed'].map((id) => mapped(context.connectionId, id)),
    );
    await sql`UPDATE album SET "parentId"=NULL WHERE id=${renamed}::uuid`.execute(db);
    await sql`DELETE FROM album WHERE id=${gone}::uuid`.execute(db);
    await sql`DELETE FROM album WHERE id=${folder}::uuid`.execute(db);
    await sql`UPDATE public.icloud_album SET name='New name' WHERE "connectionId"=${context.connectionId}::uuid AND "sourceId"='b-renamed'`.execute(
      db,
    );
    // sorts before its folder, so it is read while the folder still looks linked
    await source(context.connectionId, 'c-new', 'folder');

    await finish(context);

    const container = await mapped(context.connectionId, '__icloud_container__');
    expect(await mapped(context.connectionId, 'folder')).toBeNull();
    expect(await mapped(context.connectionId, 'a-gone')).toBeNull();
    expect(await first(sql`SELECT "albumName","parentId" FROM album WHERE id=${renamed}::uuid`)).toEqual({
      albumName: 'New name',
      parentId: null,
    });
    const added = await mapped(context.connectionId, 'c-new');
    expect(await first(sql`SELECT "parentId" FROM album WHERE id=${added}::uuid`)).toEqual({ parentId: container });
  });
  it('rejects foreign ownership, cyclic source hierarchy atomically', async () => {
    const context = await arrange();
    await source(context.connectionId, 'a', 'b', true);
    await source(context.connectionId, 'b', 'a', true);
    await expect(service.reconcile(context.connectionId, randomUUID())).rejects.toThrow('icloud_connection_not_found');
    await expect(service.reconcile(context.connectionId, context.ownerId)).rejects.toThrow(
      'icloud_album_parent_unresolved',
    );
    expect(
      await rows(
        sql`SELECT 1 FROM public.icloud_album WHERE "connectionId"=${context.connectionId}::uuid AND "albumId" IS NOT NULL`,
      ),
    ).toHaveLength(0);
  });
  it('bounds each page including container creation to 100 logical album changes', async () => {
    const context = await arrange();
    await sql`INSERT INTO public.icloud_album("connectionId","libraryKey","sourceId",name)
      SELECT ${context.connectionId}::uuid,'private','album-'||n,'Album '||n FROM generate_series(1,205)n`.execute(db);
    expect(await service.reconcile(context.connectionId, context.ownerId)).toBe(false);
    expect(
      await first(
        sql`SELECT count(*)::int AS count FROM public.icloud_album WHERE "connectionId"=${context.connectionId}::uuid AND "albumId" IS NOT NULL`,
      ),
    ).toEqual({ count: 100 });
    await finish(context);
    expect(
      await first(
        sql`SELECT count(*)::int AS count FROM public.icloud_album WHERE "connectionId"=${context.connectionId}::uuid AND "albumId" IS NOT NULL`,
      ),
    ).toEqual({ count: 206 });
  });
  it('does not adopt a manual override as a new sync baseline', () => {
    expect(
      mergeICloudAlbum(
        { albumName: 'local', parentId: 'local-parent' },
        { name: 'new', parentId: 'new-parent', parentSourceId: 'new' },
        { appliedName: 'old', appliedParentId: 'old-parent' },
      ),
    ).toMatchObject({
      albumName: 'local',
      parentId: 'local-parent',
      state: { sourceName: 'new', appliedName: 'old', appliedParentId: 'old-parent' },
    });
  });
  it.each(['library', 'album', 'noncurrent'])(
    'does not attach a queued membership after %s selection is revoked',
    async (revoked) => {
      const context = await arrange();
      await source(context.connectionId, 'album');
      await finish(context);
      const albumId = await mapped(context.connectionId, 'album');
      const existing = await membership(context, 'existing');
      await finish(context);
      const queued = await membership(context, 'queued');
      if (revoked === 'noncurrent') {
        await sql`UPDATE public.icloud_resource SET source=source || '{"current":false}'::jsonb
        WHERE "connectionId"=${context.connectionId}::uuid AND "sourceAssetId"='queued'`.execute(db);
      } else {
        const config = ICloudConfigSchema.parse(
          revoked === 'library' ? { libraries: ['different'] } : { albums: ['private:different'] },
        );
        await sql`UPDATE public.icloud_connection SET config=${config}::jsonb WHERE id=${context.connectionId}::uuid`.execute(
          db,
        );
      }
      await finish(context);
      expect(await rows(sql`SELECT "assetId" FROM album_asset WHERE "albumId"=${albumId}::uuid`)).toEqual([
        { assetId: existing },
      ]);
      expect(
        await rows(sql`SELECT 1 FROM album_asset WHERE "albumId"=${albumId}::uuid AND "assetId"=${queued}::uuid`),
      ).toHaveLength(0);
      await sql`UPDATE public.icloud_connection SET config=${ICloudConfigSchema.parse({})}::jsonb WHERE id=${context.connectionId}::uuid`.execute(
        db,
      );
      await sql`UPDATE public.icloud_resource SET source=source || '{"current":true}'::jsonb WHERE "connectionId"=${context.connectionId}::uuid`.execute(
        db,
      );
      await finish(context);
      expect(await rows(sql`SELECT 1 FROM album_asset WHERE "albumId"=${albumId}::uuid`)).toHaveLength(2);
    },
  );
  it('does not recreate a container suppressed during official handoff', async () => {
    const context = await arrange();
    await finish(context);
    await sql`UPDATE public.icloud_album SET "albumId"=NULL,source=jsonb_set(source,'{_sync,suppressed}','true')
      WHERE "connectionId"=${context.connectionId}::uuid AND "sourceId"='__icloud_container__'`.execute(db);
    await expect(service.reconcile(context.connectionId, context.ownerId)).rejects.toThrow('icloud_container_removed');
    expect(await rows(sql`SELECT 1 FROM album_user WHERE "userId"=${context.ownerId}::uuid`)).toHaveLength(1);
  });
  // FL-2210: any of the owner's Locked photos may be the cover, which only they see, when unlocked
  it('gives an album its Locked iCloud cover, without waiting for the photo being locked', async () => {
    const context = await arrange();
    await source(context.connectionId, 'album');
    const assetId = await membership(context, 'photo');
    for (let index = 0; index < 4; index++) {
      await membership(context, `other-${index}`);
    }
    await sql`INSERT INTO public.icloud_record("connectionId","libraryKey","recordId","recordType",fields)
      VALUES(${context.connectionId}::uuid,'private','photo-IN-album','CPLContainerRelation','{"isKeyAsset":{"value":1}}'::jsonb)`.execute(
      db,
    );
    await db.transaction().execute(async (tx) => {
      // as `AssetRepository.lock` does: the photo's row, then its lock record
      await sql`SELECT id FROM asset WHERE id=${assetId}::uuid FOR NO KEY UPDATE`.execute(tx);
      await sql`INSERT INTO asset_lock("assetId",reason) VALUES(${assetId}::uuid,'marked')`.execute(tx);
      await finish(context);
    });
    await finish(context);
    const albumId = await mapped(context.connectionId, 'album');
    expect(await first(sql`SELECT "albumThumbnailAssetId" AS cover FROM album WHERE id=${albumId}::uuid`)).toEqual({
      cover: assetId,
    });
    // and one that was Locked before it was ever the cover
    await sql`UPDATE album SET "albumThumbnailAssetId"=NULL WHERE id=${albumId}::uuid`.execute(db);
    await sql`UPDATE public.icloud_album SET source=source - '_sync' WHERE "albumId"=${albumId}::uuid`.execute(db);
    await finish(context);
    expect(await first(sql`SELECT "albumThumbnailAssetId" AS cover FROM album WHERE id=${albumId}::uuid`)).toEqual({
      cover: assetId,
    });
  });

  it('leaves the cover of an album that always uses its newest item alone (FL-2210)', async () => {
    const context = await arrange();
    await source(context.connectionId, 'album');
    const key = await membership(context, 'photo');
    const other = await membership(context, 'other');
    await finish(context);
    const albumId = await mapped(context.connectionId, 'album');
    await sql`INSERT INTO asset_lock("assetId",reason) VALUES(${key}::uuid,'marked')`.execute(db);
    await sql`INSERT INTO public.album_cover_follows_newest("albumId") VALUES(${albumId}::uuid)`.execute(db);
    await sql`UPDATE album SET "albumThumbnailAssetId"=${other}::uuid WHERE id=${albumId}::uuid`.execute(db);
    // the album's cover still follows iCloud, as far as the sync state says
    await sql`UPDATE public.icloud_album SET source=jsonb_set(source,'{_sync,appliedCover}',to_jsonb(${other}::text))
      WHERE "albumId"=${albumId}::uuid`.execute(db);
    await sql`INSERT INTO public.icloud_record("connectionId","libraryKey","recordId","recordType",fields)
      VALUES(${context.connectionId}::uuid,'private','photo-IN-album','CPLContainerRelation','{"isKeyAsset":{"value":1}}'::jsonb)`.execute(
      db,
    );
    await finish(context);
    expect(await first(sql`SELECT "albumThumbnailAssetId" AS cover FROM album WHERE id=${albumId}::uuid`)).toEqual({
      cover: other,
    });
  });

  it('keeps iCloud sibling order, photo order, date sort and cover, and the user wins (FL-1952)', async () => {
    const context = await arrange();
    const album = async (sourceId: string, parent: string | null, fields: Record<string, unknown>, folder = false) => {
      await sql`INSERT INTO public.icloud_album("connectionId","libraryKey","sourceId","parentSourceId",name,source)
        VALUES(${context.connectionId}::uuid,'private',${sourceId},${parent},${sourceId},${{ isFolder: folder, fields }}::jsonb)`.execute(
        db,
      );
    };
    const position = (value: number) => ({ position: { value } });
    // a folder holding B, A, C in that order; 'album' (the membership helper's album) is manual, C is by date ascending
    await album('folder', null, {}, true);
    await album('B', 'folder', { ...position(1024), sortType: { value: 1 }, sortAscending: { value: 0 } });
    await album('album', 'folder', { ...position(2048), sortType: { value: 0 } });
    await album('C', 'folder', { ...position(3072), sortType: { value: 1 }, sortAscending: { value: 1 } });
    const relation = async (sourceAssetId: string, value: number, cover = false) => {
      await sql`INSERT INTO public.icloud_record("connectionId","libraryKey","recordId","recordType",fields)
        VALUES(${context.connectionId}::uuid,'private',${`${sourceAssetId}-IN-album`},'CPLContainerRelation',
          ${{ ...position(value), ...(cover && { isKeyAsset: { value: 1 } }) }}::jsonb)
        ON CONFLICT ("connectionId","libraryKey","recordId") DO UPDATE SET fields=excluded.fields`.execute(db);
    };
    const first1 = await membership(context, 'one');
    const second = await membership(context, 'two');
    const third = await membership(context, 'three');
    await relation('one', 3072);
    await relation('two', 1024, true);
    await relation('three', 2048);
    await finish(context);

    const order = await rows(
      sql<{
        albumName: string;
      }>`SELECT "albumName" FROM album WHERE "parentId"=${await mapped(context.connectionId, 'folder')}::uuid
        ORDER BY "sortOrder"`,
    );
    expect(order.map(({ albumName }) => albumName)).toEqual(['B', 'album', 'C']);
    const albumId = await mapped(context.connectionId, 'album');
    expect(
      await first(sql`SELECT "isCustomOrder","albumThumbnailAssetId" FROM album WHERE id=${albumId}::uuid`),
    ).toEqual({ isCustomOrder: true, albumThumbnailAssetId: second });
    const photos = () =>
      rows(
        sql<{ assetId: string }>`SELECT "assetId" FROM album_asset WHERE "albumId"=${albumId}::uuid ORDER BY position`,
      ).then((result) => result.map(({ assetId }) => assetId));
    expect(await photos()).toEqual([second, third, first1]);
    expect(
      await first(
        sql`SELECT "order","isCustomOrder" FROM album WHERE id=${await mapped(context.connectionId, 'B')}::uuid`,
      ),
    ).toEqual({ order: 'desc', isCustomOrder: false });
    expect(
      await first(sql`SELECT "order" FROM album WHERE id=${await mapped(context.connectionId, 'C')}::uuid`),
    ).toEqual({ order: 'asc' });

    // iCloud reorders and moves the cover: an untouched album follows
    await relation('one', 512, true);
    await relation('two', 1024);
    await finish(context);
    expect(await photos()).toEqual([first1, second, third]);
    expect(await first(sql`SELECT "albumThumbnailAssetId" FROM album WHERE id=${albumId}::uuid`)).toEqual({
      albumThumbnailAssetId: first1,
    });

    // iCloud drops a photo and reorders: the album still follows (a removal is not a user reorder)
    await sql`UPDATE public.icloud_membership SET "sourcePresent"=false WHERE "connectionId"=${context.connectionId}::uuid
      AND "sourceAssetId"='three'`.execute(db);
    await sql`INSERT INTO public.icloud_checkpoint("connectionId",scope,complete,"snapshotId")
      VALUES(${context.connectionId}::uuid,'memberships:private:album',true,${randomUUID()}::uuid)`.execute(db);
    await relation('two', 100);
    await finish(context);
    expect(await photos()).toEqual([second, first1]);

    // the user picks a cover and reorders: iCloud's next changes leave both alone
    await sql`UPDATE album SET "albumThumbnailAssetId"=${second}::uuid WHERE id=${albumId}::uuid`.execute(db);
    await sql`UPDATE album_asset SET position=-position WHERE "albumId"=${albumId}::uuid`.execute(db);
    await relation('one', 50, true);
    await relation('two', 10);
    await finish(context);
    expect(await photos()).toEqual([first1, second]);
    expect(await first(sql`SELECT "albumThumbnailAssetId" FROM album WHERE id=${albumId}::uuid`)).toEqual({
      albumThumbnailAssetId: second,
    });
  });

  describe('after a duplicate merge kept another photo (FL-1958)', () => {
    async function merge(ownerId: string, copy: string) {
      const kept = randomUUID();
      await seedCanonicalAsset(db, { id: kept, ownerId });
      const trashedAt = new Date();
      await sql`UPDATE asset SET "deletedAt"=${trashedAt},status='trashed' WHERE id=${copy}::uuid`.execute(db);
      await recordICloudSuccessor(db, ownerId, kept, [copy], trashedAt);
      return kept;
    }
    const members = (albumId: string) =>
      rows(sql<{ assetId: string }>`SELECT "assetId" FROM album_asset WHERE "albumId"=${albumId}::uuid`).then(
        (found) => new Set(found.map(({ assetId }) => assetId)),
      );

    it('puts a photo added to an iCloud album after the merge on the photo kept', async () => {
      const context = await arrange();
      await source(context.connectionId, 'album');
      const copy = await membership(context, 'logical');
      const kept = await merge(context.ownerId, copy);
      await finish(context);
      expect(await members(await mapped(context.connectionId, 'album'))).toEqual(new Set([kept]));
    });

    it('adds the kept photo and leaves the trashed copy in the album it was in', async () => {
      const context = await arrange();
      await source(context.connectionId, 'album');
      const copy = await membership(context, 'logical');
      await finish(context);
      const albumId = await mapped(context.connectionId, 'album');
      expect(await members(albumId)).toEqual(new Set([copy]));
      const kept = await merge(context.ownerId, copy);
      await finish(context);
      expect(await members(albumId)).toEqual(new Set([copy, kept]));
    });
  });
});
