import { Kysely, RawBuilder, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { AlbumKind, JobName } from 'src/enum.js';
import { AssetLocalEffectRepository } from 'src/repositories/asset-local-effect.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ICloudAlbumRepository } from 'src/repositories/icloud-album.repository.js';
import { ICloudMetadataRepository } from 'src/repositories/icloud-metadata.repository.js';
import { ICloudSyncRepository } from 'src/repositories/icloud-sync.repository.js';
import { TrashRepository } from 'src/repositories/trash.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetService } from 'src/services/asset.service.js';
import { ICloudMetadataService } from 'src/services/icloud-metadata.service.js';
import { releaseLockedCoverReferences } from 'src/utils/cover-references.js';
import { recordICloudSuccessor } from 'src/utils/icloud-successor.js';
import {
  canonicalTestContext,
  seedCanonicalAlbum,
  seedCanonicalAsset,
  seedCanonicalUser,
} from 'test/fixtures/canonical-database.js';
import { getKyselyDB, newTestService } from 'test/utils.js';

describe('iCloud source metadata reconciliation (PostgreSQL)', () => {
  let db: Kysely<DB>;
  let repository: ICloudMetadataRepository;
  let service: ICloudMetadataService;
  // the lock follow-up (FL-34) runs in AssetService on this event
  const events = { emit: vi.fn() };
  const jobs = { queueAll: vi.fn() };
  beforeAll(async () => {
    db = await getKyselyDB();

    repository = new ICloudMetadataRepository(db);
    service = new ICloudMetadataService(repository, events as never, jobs as never);
  });
  afterAll(async () => {
    await db?.destroy();
  });
  /** Whether the work ends while a lock is held around it, rather than waiting for that lock. */
  const endsMeanwhile = (work: Promise<unknown>) =>
    Promise.race([work.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 2000))]);
  const first = <T>(query: RawBuilder<T>) => query.execute(db).then(({ rows }) => rows[0]);
  async function setup(source?: Record<string, unknown>) {
    source ??= { isFavorite: true, isHidden: true, fileCreatedAt: '2020-03-04T12:34:56.000Z' };
    const connectionId = randomUUID(),
      ownerId = randomUUID(),
      assetId = randomUUID(),
      resourceId = randomUUID();
    await seedCanonicalUser(db, { id: ownerId });
    await sql`INSERT INTO public.icloud_connection(id,"ownerId",label,state) VALUES(${connectionId}::uuid,${ownerId}::uuid,'Photos','connected')`.execute(
      db,
    );
    await seedCanonicalAsset(db, {
      id: assetId,
      ownerId,
      originalPath: '/original/immutable',
      fileCreatedAt: new Date('2000-01-01T00:00:00Z'),
    });
    await sql`INSERT INTO asset_exif("assetId",description,latitude,longitude) VALUES(${assetId}::uuid,'local caption',51,-114)`.execute(
      db,
    );
    await sql`INSERT INTO asset_job_status("assetId","metadataExtractedAt") VALUES(${assetId}::uuid,now())`.execute(db);
    await sql`INSERT INTO public.icloud_resource(id,"connectionId","ownerId","libraryKey",library,"sourceAssetId","recordId","resourceKey",role,fingerprint,source,"expectedSize",status,"assetId")
      VALUES(${resourceId}::uuid,${connectionId}::uuid,${ownerId}::uuid,'private','{}','logical','master','resOriginalRes','original',${resourceId},${source}::jsonb,3,'finalized',${assetId}::uuid)`.execute(
      db,
    );
    return { connectionId, ownerId, assetId, resourceId };
  }
  const target = (assetId: string) =>
    first(
      sql<{
        isFavorite: boolean;
        visibility: string;
        fileCreatedAt: Date;
      }>`SELECT "isFavorite",
        CASE WHEN EXISTS (SELECT 1 FROM asset_lock l WHERE l."assetId"=asset.id) THEN 'locked' ELSE visibility END AS visibility,
        "fileCreatedAt" FROM asset WHERE id=${assetId}::uuid`,
    );
  const baseline = (id: string) =>
    first(
      sql<{
        metadata: { source: object; applied: object; overridden: string[]; status: string; reason?: string };
      }>`SELECT source#>'{_sync,metadata}' metadata FROM public.icloud_resource WHERE id=${id}::uuid`,
    ).then(({ metadata }) => metadata);
  async function sourceUpdate(id: string, source: object) {
    await sql`UPDATE public.icloud_resource SET source=source || ${source}::jsonb WHERE id=${id}::uuid`.execute(db);
  }

  /** A second photo of the same iCloud account, imported and read like the first. */
  async function another(ctx: { connectionId: string; ownerId: string }, source: Record<string, unknown>) {
    const [assetId, resourceId] = [randomUUID(), randomUUID()];
    await seedCanonicalAsset(db, {
      id: assetId,
      ownerId: ctx.ownerId,
      originalPath: `/original/${assetId}`,
      fileCreatedAt: new Date('2000-01-01T00:00:00Z'),
    });
    await sql`INSERT INTO asset_exif("assetId") VALUES(${assetId}::uuid)`.execute(db);
    await sql`INSERT INTO asset_job_status("assetId","metadataExtractedAt") VALUES(${assetId}::uuid,now())`.execute(db);
    await sql`INSERT INTO public.icloud_resource(id,"connectionId","ownerId","libraryKey",library,"sourceAssetId","recordId","resourceKey",role,fingerprint,source,"expectedSize",status,"assetId")
      VALUES(${resourceId}::uuid,${ctx.connectionId}::uuid,${ctx.ownerId}::uuid,'private','{}',${resourceId},'master','resOriginalRes','original',${resourceId},${source}::jsonb,3,'finalized',${assetId}::uuid)`.execute(
      db,
    );
    return { assetId, resourceId };
  }

  it('applies one photo, and syncs albums, while another photo of the account is still being applied (FL-2209)', async () => {
    const ctx = await setup({ isFavorite: true });
    const other = await another(ctx, { isFavorite: true });
    await sql`UPDATE public.icloud_connection SET config='{"libraries":[],"albums":[]}'::jsonb WHERE id=${ctx.connectionId}::uuid`.execute(
      db,
    );
    let first: Promise<string[]> | undefined;
    await db.transaction().execute(async (held) => {
      // the first photo's job stops on its own photo's lock, with everything it took before that still held
      await sql`SELECT pg_advisory_xact_lock(-1,hashtext(${ctx.assetId})::int)`.execute(held);
      first = repository.afterExtraction(ctx.assetId, ctx.ownerId);
      await vi.waitFor(async () => {
        const { rows } = await sql`SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted
          AND objid=(hashtext(${ctx.assetId})::bigint & 4294967295)::oid`.execute(db);
        expect(rows).toHaveLength(1);
      });
      expect(await endsMeanwhile(new ICloudMetadataRepository(db).afterExtraction(other.assetId, ctx.ownerId))).toBe(
        true,
      );
      expect(await endsMeanwhile(new ICloudAlbumRepository(db).reconcile(ctx.connectionId, ctx.ownerId))).toBe(true);
      expect((await target(other.assetId)).isFavorite).toBe(true);
    });
    await first;
    expect((await target(ctx.assetId)).isFavorite).toBe(true);
  });

  it('applies nothing once the account was disconnected while the job waited for its photo (FL-2209)', async () => {
    const ctx = await setup({ isFavorite: true });
    let job: Promise<string[]> | undefined;
    await db.transaction().execute(async (held) => {
      await sql`SELECT pg_advisory_xact_lock(-1,hashtext(${ctx.assetId})::int)`.execute(held);
      job = repository.afterExtraction(ctx.assetId, ctx.ownerId);
      await vi.waitFor(async () => {
        const { rows } = await sql`SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted
          AND objid=(hashtext(${ctx.assetId})::bigint & 4294967295)::oid`.execute(db);
        expect(rows).toHaveLength(1);
      });
      await new ICloudSyncRepository(db, undefined as never).disconnect(ctx.connectionId, ctx.ownerId);
    });
    await job;
    expect((await target(ctx.assetId)).isFavorite).toBe(false);
  });

  it('applies a photo while the account itself is being listed (FL-2209)', async () => {
    const ctx = await setup({ isFavorite: true });
    const sync = new ICloudSyncRepository(db, undefined as never);
    await sync.withSession(ctx.connectionId, ctx.ownerId, async () => {
      expect(await endsMeanwhile(new ICloudMetadataRepository(db).afterExtraction(ctx.assetId, ctx.ownerId))).toBe(
        true,
      );
      return { value: undefined };
    });
    expect((await target(ctx.assetId)).isFavorite).toBe(true);
  });

  it('waits for a whole stack in id order before locking a hidden photo of it (FL-2209)', async () => {
    const ctx = await setup({ isHidden: true });
    const other = await another(ctx, { isHidden: true });
    const [low, high] = [ctx.assetId, other.assetId].toSorted();
    const stackId = randomUUID();
    await sql`INSERT INTO stack(id,"ownerId","primaryAssetId") VALUES(${stackId}::uuid,${ctx.ownerId}::uuid,${low}::uuid)`.execute(
      db,
    );
    await sql`UPDATE asset SET "stackId"=${stackId}::uuid WHERE id IN (${low}::uuid,${high}::uuid)`.execute(db);
    let job: Promise<string[]> | undefined;
    await db.transaction().execute(async (held) => {
      await sql`SELECT id FROM asset WHERE id=${low}::uuid FOR UPDATE`.execute(held);
      job = repository.afterExtraction(high, ctx.ownerId);
      await vi.waitFor(async () => {
        const { rows } = await sql`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
          AND wait_event_type='Lock' AND query ILIKE '%from asset%'`.execute(db);
        expect(rows.length).toBeGreaterThan(0);
      });
      // the other photo's job would take this row next: holding it while waiting above is a deadlock
      await sql`SELECT id FROM asset WHERE id=${high}::uuid FOR UPDATE NOWAIT`.execute(held);
    });
    await job;
    expect((await target(low)).visibility).toBe('locked');
    expect((await target(high)).visibility).toBe('locked');
  });

  it.each([{ lockedProperties: null }, { lockedProperties: [] }])(
    'uses native unlocked EXIF updates without inventing caption/location/timezone (locks=$lockedProperties)',
    async ({ lockedProperties }) => {
      const ctx = await setup();
      // Both canonical representations mean unlocked; reconciliation must preserve the stored value.
      await db.updateTable('asset_exif').set({ lockedProperties }).where('assetId', '=', ctx.assetId).execute();
      expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);
      expect(await target(ctx.assetId)).toEqual({
        isFavorite: true,
        visibility: 'locked',
        fileCreatedAt: new Date('2020-03-04T12:34:56Z'),
      });
      // the lock's follow-up (new face thumbnails, replaced profile pictures) runs once it commits (FL-34)
      expect(events.emit).toHaveBeenCalledWith('AssetLockAll', { assetIds: [ctx.assetId], userId: ctx.ownerId });
      expect(
        await first(
          sql`SELECT "dateTimeOriginal","lockedProperties",description,latitude,longitude,"timeZone" FROM asset_exif WHERE "assetId"=${ctx.assetId}::uuid`,
        ),
      ).toEqual({
        dateTimeOriginal: new Date('2020-03-04T12:34:56Z'),
        lockedProperties,
        description: 'local caption',
        latitude: 51,
        longitude: -114,
        timeZone: null,
      });
      expect(await baseline(ctx.resourceId)).toMatchObject({
        status: 'applied',
        applied: { isFavorite: true, visibility: 'locked', fileCreatedAt: '2020-03-04T12:34:56.000Z' },
      });
      expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);
    },
  );

  it("keeps a photo it moves into the Locked folder as the cover of its owner's albums (FL-2210)", async () => {
    const ctx = await setup();
    const otherAssetId = randomUUID();
    const [ownAlbumId, otherAlbumId] = [randomUUID(), randomUUID()];
    await seedCanonicalAsset(db, {
      id: otherAssetId,
      ownerId: ctx.ownerId,
      originalPath: '/original/immutable',
      fileCreatedAt: new Date('2000-01-01T00:00:00Z'),
    });
    await seedCanonicalAlbum(db, { id: ownAlbumId, ownerId: ctx.ownerId, albumThumbnailAssetId: ctx.assetId });
    await seedCanonicalAlbum(db, { id: otherAlbumId, ownerId: ctx.ownerId, albumThumbnailAssetId: ctx.assetId });
    await sql`INSERT INTO album_asset("albumId","assetId") VALUES(${ownAlbumId}::uuid,${ctx.assetId}::uuid),(${ownAlbumId}::uuid,${otherAssetId}::uuid),(${otherAlbumId}::uuid,${ctx.assetId}::uuid)`.execute(
      db,
    );

    expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);

    expect(await target(ctx.assetId)).toMatchObject({ visibility: 'locked' });
    const covers = await sql<{ id: string; albumThumbnailAssetId: string | null }>`
      SELECT id,"albumThumbnailAssetId" FROM album WHERE id IN (${ownAlbumId}::uuid,${otherAlbumId}::uuid)`.execute(db);
    expect(Object.fromEntries(covers.rows.map((row) => [row.id, row.albumThumbnailAssetId]))).toEqual({
      [ownAlbumId]: ctx.assetId,
      [otherAlbumId]: ctx.assetId,
    });
  });

  it('releases every other cover, featured photo and face thumbnail the photo it locks was (FL-53)', async () => {
    const ctx = await setup();
    const otherAssetId = randomUUID();
    const [spaceId, personGroupId, lockedFaceId, otherFaceId, linkId, petId] = Array.from({ length: 6 }, () =>
      randomUUID(),
    );
    await seedCanonicalAsset(db, {
      id: otherAssetId,
      ownerId: ctx.ownerId,
      originalPath: '/original/immutable',
      fileCreatedAt: new Date('2000-01-01T00:00:00Z'),
    });

    await seedCanonicalAlbum(db, { id: spaceId, ownerId: ctx.ownerId, kind: AlbumKind.Space });
    const groupOwner = await db
      .selectFrom('user')
      .select('clusterGroupId')
      .where('id', '=', ctx.ownerId)
      .executeTakeFirstOrThrow();
    await db
      .insertInto('person_group')
      .values({ id: personGroupId, clusterGroupId: groupOwner.clusterGroupId })
      .execute();
    await sql`INSERT INTO album_asset("albumId","assetId") VALUES(${spaceId}::uuid,${ctx.assetId}::uuid),(${spaceId}::uuid,${otherAssetId}::uuid)`.execute(
      db,
    );
    await canonicalTestContext(db).newAssetFace({ id: lockedFaceId, assetId: ctx.assetId, personGroupId });
    await canonicalTestContext(db).newAssetFace({ id: otherFaceId, assetId: otherAssetId, personGroupId });
    await canonicalTestContext(db).newPerson({
      ownerId: ctx.ownerId,
      personGroupId,
      faceAssetId: lockedFaceId,
      thumbnailPath: '/thumbs/person.jpeg',
    });
    await sql`INSERT INTO shared_space_person(id,"albumId","personOwnerId","personGroupId","coverAssetId") VALUES(${linkId}::uuid,${spaceId}::uuid,${ctx.ownerId}::uuid,${personGroupId}::uuid,${ctx.assetId}::uuid)`.execute(
      db,
    );
    await sql`INSERT INTO pet(id,"ownerId","featuredAssetId") VALUES(${petId}::uuid,${ctx.ownerId}::uuid,${ctx.assetId}::uuid)`.execute(
      db,
    );

    expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);

    expect(await target(ctx.assetId)).toMatchObject({ visibility: 'locked' });
    expect(
      await first(sql`SELECT "faceAssetId","thumbnailPath" FROM person WHERE "personGroupId"=${personGroupId}::uuid`),
    ).toEqual({ faceAssetId: otherFaceId, thumbnailPath: '' });
    expect(await first(sql`SELECT "coverAssetId" FROM shared_space_person WHERE id=${linkId}::uuid`)).toEqual({
      coverAssetId: otherAssetId,
    });
    expect(await first(sql`SELECT "featuredAssetId" FROM pet WHERE id=${petId}::uuid`)).toEqual({
      featuredAssetId: null,
    });
  });

  it('locks the rest of the stack of a photo it locks and keeps them as covers (FL-2210)', async () => {
    const ctx = await setup();
    const [siblingId, otherAssetId, stackId, albumId] = Array.from({ length: 4 }, () => randomUUID());
    await seedCanonicalAsset(db, { id: siblingId, ownerId: ctx.ownerId });
    await seedCanonicalAsset(db, { id: otherAssetId, ownerId: ctx.ownerId });
    await canonicalTestContext(db).newStack({ id: stackId, ownerId: ctx.ownerId }, [ctx.assetId, siblingId]);
    await seedCanonicalAlbum(db, { id: albumId, ownerId: ctx.ownerId, albumThumbnailAssetId: siblingId });
    await sql`INSERT INTO album_asset("albumId","assetId") VALUES(${albumId}::uuid,${siblingId}::uuid),(${albumId}::uuid,${otherAssetId}::uuid)`.execute(
      db,
    );

    expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);

    expect(await target(ctx.assetId)).toMatchObject({ visibility: 'locked' });
    expect(await target(siblingId)).toMatchObject({ visibility: 'locked' });
    expect(await target(otherAssetId)).toMatchObject({ visibility: 'timeline' });
    expect(await first(sql`SELECT "albumThumbnailAssetId" FROM album WHERE id=${albumId}::uuid`)).toEqual({
      albumThumbnailAssetId: siblingId,
    });
  });

  it('gives a pet the photo of another confirmed observation, a Best Photo first (FL-53)', async () => {
    const ctx = await setup();
    const [newerId, bestId, rejectedId, petId] = Array.from({ length: 4 }, () => randomUUID());
    await seedCanonicalAsset(db, {
      id: newerId,
      ownerId: ctx.ownerId,
      fileCreatedAt: new Date('2024-06-01T00:00:00Z'),
    });
    await seedCanonicalAsset(db, { id: bestId, ownerId: ctx.ownerId, fileCreatedAt: new Date('2020-01-01T00:00:00Z') });
    await seedCanonicalAsset(db, {
      id: rejectedId,
      ownerId: ctx.ownerId,
      fileCreatedAt: new Date('2025-01-01T00:00:00Z'),
    });

    await sql`INSERT INTO public.asset_best_photo_score("assetId","ownerId",score,"scoreVersion","computedAt") VALUES(${bestId}::uuid,${ctx.ownerId}::uuid,0.95,1,now())`.execute(
      db,
    );
    await sql`INSERT INTO pet(id,"featuredAssetId","updatedAt","ownerId") VALUES(${petId}::uuid,${ctx.assetId}::uuid,now(),${ctx.ownerId}::uuid)`.execute(
      db,
    );
    await sql`INSERT INTO pet_observation("petId","assetId",state) VALUES
      (${petId}::uuid,${ctx.assetId}::uuid,'confirmed'),
      (${petId}::uuid,${newerId}::uuid,'confirmed'),
      (${petId}::uuid,${bestId}::uuid,'confirmed'),
      (${petId}::uuid,${rejectedId}::uuid,'rejected')`.execute(db);

    expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);

    expect(await first(sql`SELECT "featuredAssetId" FROM pet WHERE id=${petId}::uuid`)).toEqual({
      featuredAssetId: bestId,
    });

    // without a Best Photo, the newest confirmed photo
    await sql`DELETE FROM public.asset_best_photo_score WHERE "assetId"=${bestId}::uuid`.execute(db);
    await sql`UPDATE pet SET "featuredAssetId"=${ctx.assetId}::uuid WHERE id=${petId}::uuid`.execute(db);
    await releaseLockedCoverReferences(db, [ctx.assetId]);
    expect(await first(sql`SELECT "featuredAssetId" FROM pet WHERE id=${petId}::uuid`)).toEqual({
      featuredAssetId: newerId,
    });
  });

  it('uses source baselines for favorite changes and preserves local edits and all privacy choices', async () => {
    const ctx = await setup();
    await service.reconcile(ctx.connectionId, ctx.ownerId);
    await sourceUpdate(ctx.resourceId, { isFavorite: false, isHidden: false });
    await service.reconcile(ctx.connectionId, ctx.ownerId);
    expect(await target(ctx.assetId)).toMatchObject({ isFavorite: false, visibility: 'locked' });
    // the owner unlocked it into the archive (FL-34: the lock record goes, the visibility is stored)
    await sql`UPDATE asset SET "isFavorite"=true,visibility='archive' WHERE id=${ctx.assetId}::uuid`.execute(db);
    await sql`DELETE FROM asset_lock WHERE "assetId"=${ctx.assetId}::uuid`.execute(db);
    await sourceUpdate(ctx.resourceId, { isHidden: true });
    await service.reconcile(ctx.connectionId, ctx.ownerId);
    expect(await target(ctx.assetId)).toMatchObject({ isFavorite: true, visibility: 'archive' });
    expect(await baseline(ctx.resourceId)).toMatchObject({ overridden: expect.arrayContaining(['isFavorite']) });
  });

  it('preserves native date locks and local timezone, and preserves initial existing favorites', async () => {
    const ctx = await setup({ isFavorite: false, isHidden: false, fileCreatedAt: '2020-03-04T12:34:56.000Z' });
    await sql`UPDATE asset SET "isFavorite"=true,visibility='hidden' WHERE id=${ctx.assetId}::uuid`.execute(db);
    await sql`UPDATE asset_exif SET "lockedProperties"=ARRAY['dateTimeOriginal','description'],"timeZone"='America/Edmonton',"dateTimeOriginal"='2000-01-01Z' WHERE "assetId"=${ctx.assetId}::uuid`.execute(
      db,
    );
    await service.reconcile(ctx.connectionId, ctx.ownerId);
    expect(await target(ctx.assetId)).toEqual({
      isFavorite: true,
      visibility: 'hidden',
      fileCreatedAt: new Date('2000-01-01Z'),
    });
    expect(await baseline(ctx.resourceId)).toMatchObject({ overridden: ['isFavorite', 'fileCreatedAt'] });
    expect(
      await first(sql`SELECT "lockedProperties","timeZone" FROM asset_exif WHERE "assetId"=${ctx.assetId}::uuid`),
    ).toEqual({ lockedProperties: ['dateTimeOriginal', 'description'], timeZone: 'America/Edmonton' });
  });

  it('reapplies source date after extraction and defers initial reconciliation until extraction finishes', async () => {
    const ctx = await setup();
    await sql`UPDATE asset_job_status SET "metadataExtractedAt"=NULL WHERE "assetId"=${ctx.assetId}::uuid`.execute(db);
    await service.reconcile(ctx.connectionId, ctx.ownerId);
    expect(await target(ctx.assetId)).toMatchObject({ isFavorite: false });
    await sql`UPDATE asset_job_status SET "metadataExtractedAt"=now() WHERE "assetId"=${ctx.assetId}::uuid`.execute(db);
    await service.onAssetMetadataExtracted({ assetId: ctx.assetId, userId: ctx.ownerId });
    await sql`UPDATE asset SET "fileCreatedAt"='2001-01-01Z' WHERE id=${ctx.assetId}::uuid`.execute(db);
    await sql`UPDATE asset_job_status SET "metadataExtractedAt"=now() + interval '1 second' WHERE "assetId"=${ctx.assetId}::uuid`.execute(
      db,
    );
    await service.onAssetMetadataExtracted({ assetId: ctx.assetId, userId: ctx.ownerId });
    expect(await target(ctx.assetId)).toMatchObject({ fileCreatedAt: new Date('2020-03-04T12:34:56Z') });
  });

  it('does not erase absent metadata, mutate motion companions, foreign owners', async () => {
    const ctx = await setup({});
    await service.reconcile(ctx.connectionId, ctx.ownerId);
    expect(await target(ctx.assetId)).toEqual({
      isFavorite: false,
      visibility: 'timeline',
      fileCreatedAt: new Date('2000-01-01Z'),
    });
    await sourceUpdate(ctx.resourceId, { isFavorite: true });
    await service.reconcile(ctx.connectionId, randomUUID());
    expect(await target(ctx.assetId)).toMatchObject({ isFavorite: false });

    await sql`UPDATE public.icloud_resource SET role='motion' WHERE id=${ctx.resourceId}::uuid`.execute(db);
    await service.reconcile(ctx.connectionId, ctx.ownerId);
    expect(await target(ctx.assetId)).toMatchObject({ isFavorite: false });
  });

  it('flags conflicting source logical identities sharing bytes instead of oscillating metadata', async () => {
    const ctx = await setup({ isFavorite: true });
    await sql`INSERT INTO public.icloud_resource(id,"connectionId","ownerId","libraryKey",library,"sourceAssetId","recordId","resourceKey",role,fingerprint,source,"expectedSize",status,"assetId")
      VALUES(gen_random_uuid(),${ctx.connectionId}::uuid,${ctx.ownerId}::uuid,'private','{}','logical-2','master','resOriginalRes','original','different','{"isFavorite":false}',3,'finalized',${ctx.assetId}::uuid)`.execute(
      db,
    );
    await service.reconcile(ctx.connectionId, ctx.ownerId);
    expect(await target(ctx.assetId)).toMatchObject({ isFavorite: false });
    const result = await first(
      sql<{
        state: { status: string; reason: string };
      }>`SELECT source#>'{_sync,metadata}' state FROM public.icloud_resource WHERE "assetId"=${ctx.assetId}::uuid AND source#>'{_sync,metadata}' IS NOT NULL`,
    );
    expect(result.state).toMatchObject({ status: 'needs-review', reason: 'source_metadata_conflict' });
    expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);
  });
  it('deduplicates conflict overrides across repeated extraction and reconciliation', async () => {
    const ctx = await setup({ isFavorite: true });
    await sql`INSERT INTO public.icloud_resource(id,"connectionId","ownerId","libraryKey",library,"sourceAssetId","recordId","resourceKey",role,fingerprint,source,"expectedSize",status,"assetId")
      VALUES(gen_random_uuid(),${ctx.connectionId}::uuid,${ctx.ownerId}::uuid,'private','{}','logical-2','master','resOriginalRes','original','different','{"isFavorite":false}',3,'finalized',${ctx.assetId}::uuid)`.execute(
      db,
    );
    for (let index = 0; index < 4; index++) {
      await sql`UPDATE asset_job_status SET "metadataExtractedAt"=now()+${index}*interval '1 second' WHERE "assetId"=${ctx.assetId}::uuid`.execute(
        db,
      );
      await service.reconcile(ctx.connectionId, ctx.ownerId);
      const rows = await sql<{
        overridden: string[];
      }>`SELECT source#>'{_sync,metadata,overridden}' AS overridden FROM public.icloud_resource WHERE "assetId"=${ctx.assetId}::uuid AND source#>'{_sync,metadata}' IS NOT NULL`.execute(
        db,
      );
      expect(rows.rows[0].overridden).toEqual(['isFavorite']);
    }
  });
  it('continues one destination at a time and carries baselines across superseded resource versions', async () => {
    const ctx = await setup({ isFavorite: true });
    const second = randomUUID();
    await seedCanonicalAsset(db, {
      id: second,
      ownerId: ctx.ownerId,
      originalPath: '/original/immutable',
      fileCreatedAt: new Date('2000-01-01T00:00:00Z'),
    });
    await sql`INSERT INTO asset_job_status("assetId","metadataExtractedAt") VALUES(${second}::uuid,now())`.execute(db);
    await sql`INSERT INTO public.icloud_resource(id,"connectionId","ownerId","libraryKey",library,"sourceAssetId","recordId","resourceKey",role,fingerprint,source,"expectedSize",status,"assetId")
      VALUES(gen_random_uuid(),${ctx.connectionId}::uuid,${ctx.ownerId}::uuid,'private','{}','second','master-2','resOriginalRes','original','second','{"isFavorite":true}',3,'committed',${second}::uuid)`.execute(
      db,
    );
    expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(false);
    expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);
    await sql`UPDATE public.icloud_resource SET source=source || '{"current":false}'::jsonb WHERE id=${ctx.resourceId}::uuid`.execute(
      db,
    );
    await sql`INSERT INTO public.icloud_resource(id,"connectionId","ownerId","libraryKey",library,"sourceAssetId","recordId","resourceKey",role,fingerprint,source,"expectedSize",status,"assetId")
      VALUES(gen_random_uuid(),${ctx.connectionId}::uuid,${ctx.ownerId}::uuid,'private','{}','logical','master','resOriginalRes','original','new-version','{"isFavorite":false,"current":true}',3,'finalized',${ctx.assetId}::uuid)`.execute(
      db,
    );
    await service.reconcile(ctx.connectionId, ctx.ownerId);
    expect(await target(ctx.assetId)).toMatchObject({ isFavorite: false });
    expect(await target(second)).toMatchObject({ isFavorite: true });
  });

  it('keeps a durable lock effect when immediate followup fails and can replay the profile/thumbnail handler', async () => {
    const ctx = await setup({ isHidden: true });
    events.emit.mockRejectedValueOnce(new Error('immediate followup failed'));
    await expect(service.reconcile(ctx.connectionId, ctx.ownerId)).rejects.toThrow('immediate followup failed');
    expect(await target(ctx.assetId)).toMatchObject({ visibility: 'locked' });
    const effects = await db
      .selectFrom('asset_local_effect')
      .select('bundle')
      .where('ownerId', '=', ctx.ownerId)
      .execute();
    expect(effects).toHaveLength(1);
    expect(effects[0].bundle).toMatchObject({
      origin: { kind: 'lock' },
      lockedCascade: { assetIds: [ctx.assetId] },
      assets: [],
      stacks: [],
    });
    const { sut, mocks } = newTestService(AssetService);
    mocks.person.getMissingThumbnailsForAssets.mockResolvedValue([]);
    mocks.user.getLockedProfileImageSources.mockResolvedValue([]);
    await sut.onAssetLocalEffects(effects[0].bundle as never);
    expect(mocks.person.getMissingThumbnailsForAssets).toHaveBeenCalledWith([ctx.assetId]);
    expect(mocks.user.getLockedProfileImageSources).toHaveBeenCalled();
    expect(mocks.event.emit).not.toHaveBeenCalledWith('AssetLocked', expect.anything());
  });

  it('rolls back actual locks and outbox rows together without leaking caller ids', async () => {
    const ctx = await setup({ isHidden: true });
    const append = AssetLocalEffectRepository.prototype.append;
    const injected = vi.spyOn(AssetLocalEffectRepository.prototype, 'append').mockImplementation(async function (
      this: AssetLocalEffectRepository,
      ...args
    ) {
      await append.apply(this, args);
      throw new Error('injected effect failure');
    });
    const locked: string[] = [];
    try {
      await expect(repository.reconcile(ctx.connectionId, ctx.ownerId, undefined, locked)).rejects.toThrow(
        'injected effect failure',
      );
    } finally {
      injected.mockRestore();
    }
    expect(locked).toEqual([]);
    expect(await db.selectFrom('asset_lock').select('assetId').where('assetId', '=', ctx.assetId).execute()).toEqual(
      [],
    );
    expect(
      await db.selectFrom('asset_local_effect').select('effectId').where('ownerId', '=', ctx.ownerId).execute(),
    ).toEqual([]);
    expect(
      await db.selectFrom('asset_local_effect_stream').select('ownerId').where('ownerId', '=', ctx.ownerId).execute(),
    ).toEqual([]);
  });

  it('follows up the first committed connection when a later extraction reconciliation fails', async () => {
    const ctx = await setup({ isHidden: true });
    const secondConnection = randomUUID();
    await sql`INSERT INTO public.icloud_connection(id,"ownerId",label,state) VALUES(${secondConnection}::uuid,${ctx.ownerId}::uuid,'Second','connected')`.execute(
      db,
    );
    await sql`INSERT INTO public.icloud_resource(id,"connectionId","ownerId","libraryKey",library,"sourceAssetId","recordId","resourceKey",role,fingerprint,source,"expectedSize",status,"assetId")
      SELECT ${randomUUID()}::uuid,${secondConnection}::uuid,"ownerId","libraryKey",library,"sourceAssetId","recordId","resourceKey",role,fingerprint,source,"expectedSize",status,"assetId"
      FROM public.icloud_resource WHERE id=${ctx.resourceId}::uuid`.execute(db);
    const reconcile = repository.reconcile.bind(repository);
    let calls = 0;
    const injected = vi.spyOn(repository, 'reconcile').mockImplementation(async (...args) => {
      if (++calls === 2) throw new Error('later connection failed');
      return reconcile(...args);
    });
    events.emit.mockClear();
    try {
      await expect(
        service.onAssetMetadataExtracted({ assetId: ctx.assetId, userId: ctx.ownerId } as never),
      ).rejects.toThrow('later connection failed');
    } finally {
      injected.mockRestore();
    }
    expect(await target(ctx.assetId)).toMatchObject({ visibility: 'locked' });
    expect(events.emit).toHaveBeenCalledExactlyOnceWith('AssetLockAll', {
      assetIds: [ctx.assetId],
      userId: ctx.ownerId,
    });
    expect(
      await db.selectFrom('asset_local_effect').select('effectId').where('ownerId', '=', ctx.ownerId).execute(),
    ).toHaveLength(1);
  });

  it('retains every member of a large stack across bounded durable lock bundles', async () => {
    const ctx = await setup({ isHidden: true });
    const ids = [ctx.assetId, ...Array.from({ length: 204 }, () => randomUUID())];
    for (const id of ids.slice(1)) await seedCanonicalAsset(db, { id, ownerId: ctx.ownerId });
    const { id: stackId } = await first(
      sql<{
        id: string;
      }>`INSERT INTO stack("ownerId","primaryAssetId") VALUES(${ctx.ownerId}::uuid,${ctx.assetId}::uuid) RETURNING id`,
    );
    await sql`UPDATE asset SET "stackId"=${stackId}::uuid WHERE id=ANY(${ids}::uuid[])`.execute(db);
    const locked: string[] = [];
    await repository.reconcile(ctx.connectionId, ctx.ownerId, undefined, locked);
    expect(locked.toSorted()).toEqual(ids.toSorted());
    const effects = await db
      .selectFrom('asset_local_effect')
      .select('bundle')
      .where('ownerId', '=', ctx.ownerId)
      .orderBy('sequence')
      .execute();
    const cascades = effects.map(
      (row) => (row.bundle as { lockedCascade: { assetIds: string[] } }).lockedCascade.assetIds,
    );
    expect(cascades.map((ids) => ids.length)).toEqual([100, 100, 5]);
    expect(cascades.flat().toSorted()).toEqual(ids.toSorted());
    expect(await db.selectFrom('asset_lock').select('assetId').where('assetId', 'in', ids).execute()).toHaveLength(205);
  });

  it('preserves timezone interpretation while changing an unlocked capture instant', async () => {
    const ctx = await setup({ fileCreatedAt: '2020-03-04T12:34:56.000Z' });
    await sql`UPDATE asset_exif SET "timeZone"='America/Edmonton',"lockedProperties"=ARRAY['timeZone'] WHERE "assetId"=${ctx.assetId}::uuid`.execute(
      db,
    );
    await service.reconcile(ctx.connectionId, ctx.ownerId);
    expect(await first(sql`SELECT "localDateTime" FROM asset WHERE id=${ctx.assetId}::uuid`)).toEqual({
      localDateTime: new Date('2020-03-04T05:34:56Z'),
    });
    expect(
      await first(sql`SELECT "timeZone","lockedProperties" FROM asset_exif WHERE "assetId"=${ctx.assetId}::uuid`),
    ).toEqual({ timeZone: 'America/Edmonton', lockedProperties: ['timeZone'] });
  });

  describe('details set in Apple Photos (FL-1953)', () => {
    const enc = (text: string) => ({ value: Buffer.from(text).toString('base64'), type: 'ENCRYPTED_BYTES' });
    // binary plists as Photos stores them: { lat: 51.0447, lon: -114.0719, alt, speed, timestamp } and
    // ['Beach', 'Été', '日本', 'a keyword longer than fifteen']
    const location = {
      value:
        'YnBsaXN0MDDVAQIDBAUGBwgJClNhbHRTbGF0U2xvblVzcGVlZFl0aW1lc3RhbXAjQJBWAAAAAAAjQEmFuLrHEMsjwFyEmgJ1JUYjAAAAAAAAAAAjQcdstEAgAAAIExcbHyUvOEFKUwAAAAAAAAEBAAAAAAAAAAsAAAAAAAAAAAAAAAAAAABc',
      type: 'ENCRYPTED_BYTES',
    };
    const keywords = {
      value:
        'YnBsaXN0MDCkAQIDBFVCZWFjaGMAyQB0AOliZeVnLF8QHWEga2V5d29yZCBsb25nZXIgdGhhbiBmaWZ0ZWVuCA0TGh8AAAAAAAABAQAAAAAAAAAFAAAAAAAAAAAAAAAAAAAAPw==',
      type: 'ENCRYPTED_BYTES',
    };
    const assetFields = {
      captionEnc: enc('Sunset'),
      extendedDescEnc: enc('Over the bay'),
      locationV2Enc: location,
      timeZoneOffset: { value: 7200, type: 'INT64' },
      keywordsEnc: keywords,
      rating: { value: 4, type: 'INT64' },
    };
    const exif = (assetId: string) =>
      first(
        sql<{
          description: string;
          latitude: number | null;
          longitude: number | null;
          city: string | null;
          timeZone: string | null;
          rating: number | null;
          lockedProperties: string[] | null;
        }>`SELECT description,latitude,longitude,city,"timeZone",rating,"lockedProperties" FROM asset_exif WHERE "assetId"=${assetId}::uuid`,
      );
    const tags = (assetId: string) =>
      sql<{
        value: string;
      }>`SELECT t.value FROM tag_asset ta JOIN tag t ON t.id=ta."tagId" WHERE ta."assetId"=${assetId}::uuid`
        .execute(db)
        .then(({ rows }) => rows.map(({ value }) => value).toSorted());
    beforeEach(() => jobs.queueAll.mockClear());

    it('imports the caption, title, location, time zone, keywords and rating, and names the new place', async () => {
      const ctx = await setup({ fileCreatedAt: '2020-03-04T12:34:56.000Z', assetFields });
      await sql`UPDATE asset_exif SET city='Calgary',description='',altitude=1045,"imageDirection"=90 WHERE "assetId"=${ctx.assetId}::uuid`.execute(
        db,
      );

      expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);
      // they were taken with the position iCloud replaced
      expect(
        await first(sql`SELECT altitude,"imageDirection" FROM asset_exif WHERE "assetId"=${ctx.assetId}::uuid`),
      ).toEqual({ altitude: null, imageDirection: null });

      expect(await exif(ctx.assetId)).toEqual({
        description: 'Sunset\nOver the bay',
        latitude: 51.0447,
        longitude: -114.0719,
        city: null,
        timeZone: 'UTC+2',
        rating: 4,
        lockedProperties: expect.arrayContaining(['description', 'latitude', 'longitude', 'timeZone', 'rating']),
      });
      expect(await tags(ctx.assetId)).toEqual(['a keyword longer than fifteen', 'Beach', 'Été', '日本'].toSorted());
      // the capture moment stays; its local time is read in the photo's own zone
      expect(await first(sql`SELECT "fileCreatedAt","localDateTime" FROM asset WHERE id=${ctx.assetId}::uuid`)).toEqual(
        {
          fileCreatedAt: new Date('2020-03-04T12:34:56Z'),
          localDateTime: new Date('2020-03-04T14:34:56Z'),
        },
      );
      expect(jobs.queueAll).toHaveBeenCalledExactlyOnceWith([
        { name: JobName.AssetExtractMetadata, data: { id: ctx.assetId } },
      ]);

      // the read that names the place changes nothing iCloud set
      await sql`UPDATE asset_job_status SET "metadataExtractedAt"=now()+interval '1 second' WHERE "assetId"=${ctx.assetId}::uuid`.execute(
        db,
      );
      await service.onAssetMetadataExtracted({ assetId: ctx.assetId, userId: ctx.ownerId });
      expect(jobs.queueAll).toHaveBeenCalledOnce();
    });

    it('keeps what the owner changed in Frameleaf and still follows iCloud for the rest', async () => {
      const ctx = await setup({ assetFields });
      await sql`UPDATE asset_exif SET description='' WHERE "assetId"=${ctx.assetId}::uuid`.execute(db);
      await service.reconcile(ctx.connectionId, ctx.ownerId);
      // the owner rewrites the caption and removes one keyword's tag
      await sql`UPDATE asset_exif SET description='my own words' WHERE "assetId"=${ctx.assetId}::uuid`.execute(db);
      await sql`DELETE FROM tag_asset WHERE "assetId"=${ctx.assetId}::uuid AND "tagId"=(SELECT id FROM tag WHERE "userId"=${ctx.ownerId}::uuid AND value='Beach')`.execute(
        db,
      );

      // in Photos: a new title, five stars, a new time zone, and keywords Beach and Lake
      const lake = 'YnBsaXN0MDCiAQJVQmVhY2hUTGFrZQgLEQAAAAAAAAEBAAAAAAAAAAMAAAAAAAAAAAAAAAAAAAAW';
      await sourceUpdate(ctx.resourceId, {
        assetFields: {
          ...assetFields,
          captionEnc: enc('Sunrise'),
          rating: { value: 5, type: 'INT64' },
          timeZoneOffset: { value: -12_600, type: 'INT64' },
          keywordsEnc: { value: lake, type: 'ENCRYPTED_BYTES' },
        },
      });
      await service.reconcile(ctx.connectionId, ctx.ownerId);

      expect(await exif(ctx.assetId)).toMatchObject({
        description: 'my own words',
        rating: 5,
        timeZone: 'UTC-3:30',
      });
      // Beach stays removed, Lake is added, the keywords Photos dropped go
      expect(await tags(ctx.assetId)).toEqual(['Lake']);
      expect(await baseline(ctx.resourceId)).toMatchObject({ overridden: ['description'] });
    });

    it('keeps a caption, rating or locked zone already on the photo at the first sync, and skips 0,0', async () => {
      const ctx = await setup({
        assetFields: {
          captionEnc: enc('From Photos'),
          locationLatitude: { value: 0, type: 'DOUBLE' },
          locationLongitude: { value: 0, type: 'DOUBLE' },
          timeZoneOffset: { value: 7200, type: 'INT64' },
          rating: { value: 5, type: 'INT64' },
        },
      });
      // the caption and rating may have been typed in Frameleaf: the sidecar write released their locks
      await sql`UPDATE asset_exif SET "lockedProperties"=ARRAY['timeZone'],"timeZone"='America/Edmonton',rating=3 WHERE "assetId"=${ctx.assetId}::uuid`.execute(
        db,
      );
      await service.reconcile(ctx.connectionId, ctx.ownerId);
      expect(await exif(ctx.assetId)).toMatchObject({
        description: 'local caption',
        latitude: 51,
        longitude: -114,
        timeZone: 'America/Edmonton',
        rating: 3,
        lockedProperties: ['timeZone'],
      });
      expect(await baseline(ctx.resourceId)).toMatchObject({
        overridden: expect.arrayContaining(['description', 'timeZone', 'rating']),
      });
      expect(jobs.queueAll).not.toHaveBeenCalled();
    });

    it('treats a named zone with the same offset and a location within 10 cm as already matching', async () => {
      const ctx = await setup({
        fileCreatedAt: '2020-07-04T12:00:00.000Z',
        assetFields: {
          locationLatitude: { value: 51 + 3e-7, type: 'DOUBLE' },
          locationLongitude: { value: -114 - 4e-7, type: 'DOUBLE' },
          timeZoneOffset: { value: 7200, type: 'INT64' },
        },
      });
      await sql`UPDATE asset_exif SET "timeZone"='Europe/Paris',city='Calgary' WHERE "assetId"=${ctx.assetId}::uuid`.execute(
        db,
      );
      await service.reconcile(ctx.connectionId, ctx.ownerId);
      expect(await exif(ctx.assetId)).toMatchObject({
        latitude: 51,
        longitude: -114,
        city: 'Calgary',
        timeZone: 'Europe/Paris',
        lockedProperties: expect.arrayContaining(['latitude', 'longitude', 'timeZone']),
      });
      expect(await baseline(ctx.resourceId)).toMatchObject({
        applied: { location: { latitude: 51, longitude: -114 }, timeZone: 'Europe/Paris' },
        overridden: [],
      });
      expect(jobs.queueAll).not.toHaveBeenCalled();
    });
  });

  // FL-1957: the asset info read of who added a Shared Library photo
  describe('iCloud Shared Library contributors (FL-1957)', () => {
    const contributorsOf = (assetId: string, ownerId: string) =>
      new AssetRepository(db).getICloudContributors(assetId, ownerId);
    const library = (connectionId: string, area: string, zoneName: string, ownerRecordName: string) =>
      sql`INSERT INTO public.icloud_record("connectionId","libraryKey","recordId","recordType",fields)
        VALUES(${connectionId}::uuid,'',${randomUUID()},'Library',${{ area, zoneID: { zoneName, ownerRecordName } }}::jsonb)`.execute(
        db,
      );

    it("reads the contributors, parsed or raw, and the account's own id", async () => {
      const { connectionId, ownerId, assetId, resourceId } = await setup();
      expect(await contributorsOf(assetId, ownerId)).toBeUndefined();

      // synced before the list was parsed: only the raw CPLAsset field
      const raw = { type: 'REFERENCE_LIST', value: [{ recordName: '_partner' }] };
      await sourceUpdate(resourceId, { assetFields: { contributors: raw } });
      await library(connectionId, 'private', 'PrimarySync', '_me');
      await library(connectionId, 'shared', 'SharedSync-1', '_partner');
      expect(await contributorsOf(assetId, ownerId)).toEqual({
        parsed: null,
        asset: raw,
        master: null,
        account: '_me',
      });

      await sourceUpdate(resourceId, { contributors: ['_me', '_partner'] });
      expect(await contributorsOf(assetId, ownerId)).toMatchObject({ parsed: ['_me', '_partner'], account: '_me' });
      expect(await contributorsOf(assetId, randomUUID())).toBeUndefined();
    });
  });

  describe('after a duplicate merge kept another photo (FL-1958)', () => {
    /** The mapped copy was reconciled, then a merge trashed it and kept another file in its place. */
    async function merged() {
      const ctx = await setup({ isFavorite: false, fileCreatedAt: '2020-03-04T12:34:56.000Z' });
      expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);
      const keptId = randomUUID();
      await seedCanonicalAsset(db, {
        id: keptId,
        ownerId: ctx.ownerId,
        originalPath: '/original/kept',
        fileCreatedAt: new Date('2000-01-01T00:00:00Z'),
      });
      await sql`INSERT INTO asset_job_status("assetId","metadataExtractedAt") VALUES(${keptId}::uuid,now())`.execute(
        db,
      );
      const trashedAt = new Date();
      await sql`UPDATE asset SET "deletedAt"=${trashedAt},status='trashed' WHERE id=${ctx.assetId}::uuid`.execute(db);
      await recordICloudSuccessor(db, ctx.ownerId, keptId, [ctx.assetId], trashedAt);
      return { ...ctx, keptId };
    }
    const copyBefore = { isFavorite: false, visibility: 'timeline', fileCreatedAt: new Date('2020-03-04T12:34:56Z') };

    // FL-1963: "Added by" follows the merge to the kept photo
    it('reads the Shared Library contributors of the trashed copy for the kept photo', async () => {
      const ctx = await merged();
      await sourceUpdate(ctx.resourceId, { contributors: ['_partner'] });
      const contributorsOf = (assetId: string) => new AssetRepository(db).getICloudContributors(assetId, ctx.ownerId);
      expect(await contributorsOf(ctx.keptId)).toMatchObject({ parsed: ['_partner'] });
      expect(await contributorsOf(ctx.assetId)).toMatchObject({ parsed: ['_partner'] });

      // a trashed kept photo is no live successor, though the link is still recorded
      await sql`UPDATE asset SET "deletedAt"=now() WHERE id=${ctx.keptId}::uuid`.execute(db);
      expect(await contributorsOf(ctx.keptId)).toBeUndefined();
      await sql`UPDATE asset SET "deletedAt"=NULL WHERE id=${ctx.keptId}::uuid`.execute(db);
      expect(await contributorsOf(ctx.keptId)).toMatchObject({ parsed: ['_partner'] });

      // restoring the copy voids the successor
      await new TrashRepository(db).restoreAll([ctx.assetId]);
      expect(await contributorsOf(ctx.keptId)).toBeUndefined();
    });

    it('reads nothing for a photo with no iCloud item and no successor link', async () => {
      const ctx = await merged();
      await sourceUpdate(ctx.resourceId, { contributors: ['_partner'] });
      const otherId = randomUUID();
      await seedCanonicalAsset(db, { id: otherId, ownerId: ctx.ownerId, originalPath: '/original/other' });
      expect(await new AssetRepository(db).getICloudContributors(otherId, ctx.ownerId)).toBeUndefined();
    });

    it('applies a later iCloud favourite to the kept photo and leaves the trashed copy as it was', async () => {
      const ctx = await merged();
      await sourceUpdate(ctx.resourceId, { isFavorite: true });
      expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);
      expect(await target(ctx.keptId)).toMatchObject({ isFavorite: true });
      expect(await target(ctx.assetId)).toEqual(copyBefore);
    });

    it('keeps a favourite the owner changed on the kept photo', async () => {
      const ctx = await merged();
      expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);
      await sql`UPDATE asset SET "isFavorite"=true WHERE id=${ctx.keptId}::uuid`.execute(db);
      await sourceUpdate(ctx.resourceId, { fileCreatedAt: '2021-01-01T00:00:00.000Z' });
      expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);
      expect(await target(ctx.keptId)).toMatchObject({ isFavorite: true });
      expect((await baseline(ctx.resourceId)).overridden).toContain('isFavorite');
    });

    it('follows iCloud on a kept photo the merge already made a favourite', async () => {
      const ctx = await merged();
      await sql`UPDATE asset SET "isFavorite"=true WHERE id=${ctx.keptId}::uuid`.execute(db);
      expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);
      expect(await target(ctx.keptId)).toMatchObject({ isFavorite: true });
      expect((await baseline(ctx.resourceId)).overridden).not.toContain('isFavorite');
      await sourceUpdate(ctx.resourceId, { isFavorite: true });
      expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);
      await sourceUpdate(ctx.resourceId, { isFavorite: false });
      expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);
      expect(await target(ctx.keptId)).toMatchObject({ isFavorite: false });
    });

    it('keeps a favourite the owner set on the kept photo before the first pass after the merge', async () => {
      const ctx = await merged();
      await sql`UPDATE asset SET "isFavorite"=true WHERE id=${ctx.keptId}::uuid`.execute(db);
      expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);
      await sourceUpdate(ctx.resourceId, { fileCreatedAt: '2021-01-01T00:00:00.000Z' });
      expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);
      expect(await target(ctx.keptId)).toMatchObject({ isFavorite: true });
    });

    it('ignores a late record from an older merge once the copy was restored', async () => {
      const ctx = await merged();
      const { successor } = await first(
        sql<{
          successor: { trashedAt: string };
        }>`SELECT source#>'{_sync,successor}' successor FROM public.icloud_resource WHERE id=${ctx.resourceId}::uuid`,
      );
      await new TrashRepository(db).restoreAll([ctx.assetId]);
      await recordICloudSuccessor(db, ctx.ownerId, ctx.keptId, [ctx.assetId], new Date(successor.trashedAt));
      expect(
        await first(
          sql`SELECT source#>'{_sync,successor}' successor FROM public.icloud_resource WHERE id=${ctx.resourceId}::uuid`,
        ),
      ).toEqual({ successor: null });
    });

    it('keeps a later merge’s record when an older merge’s retry comes after the copy is gone', async () => {
      const ctx = await merged();
      // restored and merged again into the same kept photo; then emptied from the trash
      const later = new Date(Date.now() + 60_000);
      await sql`UPDATE asset SET "deletedAt"=${later} WHERE id=${ctx.assetId}::uuid`.execute(db);
      await recordICloudSuccessor(db, ctx.ownerId, ctx.keptId, [ctx.assetId], later);
      await sql`DELETE FROM asset WHERE id=${ctx.assetId}::uuid`.execute(db);
      await recordICloudSuccessor(db, ctx.ownerId, randomUUID(), [ctx.assetId], new Date(later.getTime() - 120_000));
      expect(
        await first(
          sql<{
            keptId: string;
          }>`SELECT source#>>'{_sync,successor,assetId}' "keptId" FROM public.icloud_resource WHERE id=${ctx.resourceId}::uuid`,
        ),
      ).toEqual({ keptId: ctx.keptId });
    });

    it('leaves a kept photo that has its own iCloud item to that item', async () => {
      const ctx = await merged();
      const ownId = randomUUID();
      await sql`INSERT INTO public.icloud_resource(id,"connectionId","ownerId","libraryKey",library,"sourceAssetId","recordId","resourceKey",role,fingerprint,source,"expectedSize",status,"assetId")
        VALUES(${ownId}::uuid,${ctx.connectionId}::uuid,${ctx.ownerId}::uuid,'private','{}','logical-kept','master-kept','resOriginalRes','original',${ownId},${{ isFavorite: false }}::jsonb,3,'finalized',${ctx.keptId}::uuid)`.execute(
        db,
      );
      await sourceUpdate(ctx.resourceId, { isFavorite: true });
      expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);
      expect(await target(ctx.keptId)).toMatchObject({ isFavorite: false });
    });

    it('applies a later iCloud caption to the kept photo unless the owner wrote one there', async () => {
      const ctx = await merged();
      const caption = { captionEnc: { value: Buffer.from('Sunset').toString('base64'), type: 'ENCRYPTED_BYTES' } };
      const description = (assetId: string) =>
        first(sql<{ description: string }>`SELECT description FROM asset_exif WHERE "assetId"=${assetId}::uuid`);
      await sql`INSERT INTO asset_exif("assetId",description) VALUES(${ctx.keptId}::uuid,'')`.execute(db);
      await sourceUpdate(ctx.resourceId, { assetFields: caption });
      expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);
      expect(await description(ctx.keptId)).toEqual({ description: 'Sunset' });
      expect(await description(ctx.assetId)).toEqual({ description: 'local caption' });

      await sql`UPDATE asset_exif SET description='Mine' WHERE "assetId"=${ctx.keptId}::uuid`.execute(db);
      await sourceUpdate(ctx.resourceId, {
        assetFields: { captionEnc: { value: Buffer.from('Dusk').toString('base64'), type: 'ENCRYPTED_BYTES' } },
      });
      expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);
      expect(await description(ctx.keptId)).toEqual({ description: 'Mine' });
      expect((await baseline(ctx.resourceId)).overridden).toContain('description');
    });

    it('leaves the kept photo’s own date alone: it can be another file', async () => {
      const ctx = await merged();
      expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);
      expect(await target(ctx.keptId)).toMatchObject({ fileCreatedAt: new Date('2000-01-01T00:00:00Z') });
    });

    it('stops once the kept photo is trashed too, without bringing either back', async () => {
      const ctx = await merged();
      await sql`UPDATE asset SET "deletedAt"=now(),status='trashed' WHERE id=${ctx.keptId}::uuid`.execute(db);
      await sourceUpdate(ctx.resourceId, { isFavorite: true });
      expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);
      expect(await target(ctx.keptId)).toMatchObject({ isFavorite: false });
      expect(await target(ctx.assetId)).toEqual(copyBefore);
      expect(
        await first(
          sql`SELECT count(*)::int n FROM asset WHERE "deletedAt" IS NULL AND id IN (${ctx.keptId}::uuid,${ctx.assetId}::uuid)`,
        ),
      ).toEqual({ n: 0 });
    });

    it('goes back to the copy when the merge is undone, and the successor is cleared', async () => {
      const ctx = await merged();
      expect(await new TrashRepository(db).restoreAll([ctx.assetId])).toEqual([ctx.assetId]);
      expect(
        await first(
          sql`SELECT source#>'{_sync,successor}' successor FROM public.icloud_resource WHERE id=${ctx.resourceId}::uuid`,
        ),
      ).toEqual({ successor: null });
      await sourceUpdate(ctx.resourceId, { isFavorite: true });
      expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);
      expect(await target(ctx.assetId)).toMatchObject({ isFavorite: true });
      expect(await target(ctx.keptId)).toMatchObject({ isFavorite: false });
    });

    it('ignores a successor once the copy was restored and trashed again', async () => {
      const ctx = await merged();
      await sql`UPDATE asset SET "deletedAt"=now() + interval '1 second' WHERE id=${ctx.assetId}::uuid`.execute(db);
      await sourceUpdate(ctx.resourceId, { isFavorite: true });
      expect(await service.reconcile(ctx.connectionId, ctx.ownerId)).toBe(true);
      expect(await target(ctx.keptId)).toMatchObject({ isFavorite: false });
    });
  });
});
