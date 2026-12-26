import { CompiledQuery, Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { ICloudConfigSchema } from 'src/dtos/icloud-sync.dto.js';
import { NotificationLevel } from 'src/enum.js';
import { ICloudPeopleRepository } from 'src/repositories/icloud-people.repository.js';
import { ICloudScheduledStagingRepository } from 'src/repositories/icloud-scheduled-staging.repository.js';
import {
  ICloudConnection,
  ICloudLibrary,
  ICloudSyncRepository,
  UNSUPPORTED_PAGE,
} from 'src/repositories/icloud-sync.repository.js';
import { ICloudTransportError, ICloudTransportRepository } from 'src/repositories/icloud-transport.repository.js';
import { PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { DB } from 'src/schema/index.js';
import { ICloudSyncService } from 'src/services/icloud-sync.service.js';
import { getKyselyConfig } from 'src/utils/database.js';
import { recordICloudSuccessor } from 'src/utils/icloud-successor.js';
import {
  canonicalDatabaseUrl,
  canonicalTestContext,
  seedCanonicalAsset,
  seedCanonicalUser,
} from 'test/fixtures/canonical-database.js';
import { SCALE_ITEMS } from 'test/medium/scale.js';
import { getKyselyDB } from 'test/utils.js';

const field = (value: unknown) => ({ value });
type PlanNode = { 'Node Type': string; 'Actual Rows': number; Plans?: PlanNode[] };
const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap((child) => nodes(child))];

describe(ICloudSyncRepository.name, () => {
  let db: Kysely<DB>;
  let repository: ICloudSyncRepository;
  let connection: ICloudConnection;
  const captured: CompiledQuery[] = [];
  const library: ICloudLibrary = { area: 'private', zoneID: { zoneName: 'PrimarySync' } };
  const master = {
    recordName: 'master',
    recordType: 'CPLMaster',
    fields: {
      filenameEnc: { value: 'moved-and-renamed.JPG', type: 'STRING' },
      itemType: field('public.jpeg'),
      resOriginalRes: field({
        size: 100,
        fileChecksum: 'opaque-not-content-hash',
        downloadURL: 'https://secret.invalid/?token=secret',
      }),
    },
  };
  const asset = { recordName: 'asset', recordType: 'CPLAsset', fields: { masterRef: field({ recordName: 'master' }) } };

  beforeAll(async () => {
    db = await getKyselyDB();
    const { rows } = await sql<{ name: string }>`SELECT current_database() AS name`.execute(db);
    await db.destroy();
    db = new Kysely<DB>({
      ...getKyselyConfig({
        connectionType: 'url',
        url: canonicalDatabaseUrl(process.env.FRAMELEAF_TEST_POSTGRES_URL!, rows[0].name),
      }),
      log: (event) => {
        if (event.level === 'query') {
          captured.push(event.query);
        }
      },
    });

    // the library side `counts` reads to tell a disappeared source from a deleted asset

    // FL-296: finalize records the source identity

    repository = new ICloudSyncRepository(
      db,
      new ICloudScheduledStagingRepository(db, new ICloudTransportRepository()),
    );
  });
  afterAll(async () => {
    await db.destroy();
  });
  afterEach(() => vi.unstubAllEnvs());
  beforeEach(async () => {
    await sql`TRUNCATE public.icloud_connection CASCADE`.execute(db);
    connection = (await repository.create((await seedCanonicalUser(db)).id, 'Photos', ICloudConfigSchema.parse({})))!;
    await repository.update(connection.id, connection.ownerId, { state: 'connected' });
    connection.state = 'connected';
  });

  it.each(['needs-review', 'preserve-trashed', 'unsupported', 'failed'])(
    'releases unstaged terminal reservations for %s',
    async (status) => {
      await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, true);
      await repository.materialize(connection, 'library', library);
      const resource = (await repository.claim(connection.id, 1000))!;
      expect(resource).toBeDefined();
      await repository.finish(resource, status);
      const finished = await repository.resource(resource.id);
      expect(Number(finished!.reservedBytes)).toBe(0);
      expect(finished!.status).toBe(status);
    },
  );

  it('leaves an item its owner skipped alone on retry and rescan', async () => {
    await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, true);
    await repository.materialize(connection, 'library', library);
    const resource = (await repository.claim(connection.id, 1000))!;
    const { id } = resource;
    await repository.finish(resource, 'failed');
    await expect(repository.skipQueueItem(connection.id, connection.ownerId, id)).resolves.toBe(true);
    await repository.retryFailures(connection.id);
    await repository.resetInventory(connection.id);
    expect((await repository.resource(id))!.status).toBe('unsupported');
    await sql`UPDATE public.icloud_resource SET "lastError"='something_else' WHERE id=${id}::uuid`.execute(db);
    await repository.retryFailures(connection.id);
    expect((await repository.resource(id))!.status).toBe('pending');
  });

  it('sends one keyed notification in its window, however its text changes', async () => {
    const send = (days: number, dedupeKey: string) =>
      repository.notify(connection.ownerId, NotificationLevel.Warning, 'Expiring', `${days} days old`, {
        dedupeHours: 24 * 7,
        dedupeKey,
      });
    await send(50, 'one');
    await send(51, 'one');
    await send(51, 'two');
    const { rows } = await sql<{ description: string }>`SELECT description FROM notification
      WHERE "userId"=${connection.ownerId}::uuid ORDER BY "createdAt"`.execute(db);
    expect(rows.map(({ description }) => description)).toEqual(['50 days old', '51 days old']);
  });

  it('names a blank person copied from a partner as the owner’s own edit', async () => {
    const ctx = canonicalTestContext(db);
    const { ownerId } = connection;
    const partner = await seedCanonicalUser(db);
    await repository.update(connection.id, ownerId, {
      config: { ...connection.config, importPeopleNames: true },
    });
    await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, true);
    await repository.materialize(connection, 'library', library);
    const photo = await seedCanonicalAsset(db, { ownerId });
    await sql`UPDATE public.icloud_resource SET status='finalized',"assetId"=${photo.id}::uuid
      WHERE "connectionId"=${connection.id}::uuid`.execute(db);
    const { person } = await ctx.newPerson({ ownerId, name: '' });
    const { person: source } = await ctx.newPerson({ ownerId: partner.id, name: '' });
    await ctx.newAssetFace({
      assetId: photo.id,
      personGroupId: person.personGroupId,
      imageWidth: 100,
      imageHeight: 100,
      boundingBoxX1: 25,
      boundingBoxY1: 25,
      boundingBoxX2: 75,
      boundingBoxY2: 75,
    });
    await sql`INSERT INTO public.person_origin ("ownerId","personGroupId","sourceOwnerId","sourcePersonGroupId","rootOwnerId","partnerSharedById")
      VALUES (${ownerId}::uuid,${person.personGroupId}::uuid,${partner.id}::uuid,${source.personGroupId}::uuid,${partner.id}::uuid,${partner.id}::uuid)`.execute(
      db,
    );

    const result = await new ICloudPeopleRepository(db).seedBlankPersonNames(
      connection.id,
      ownerId,
      'library',
      [{ personId: 'p1', fullName: 'Grandma', deleted: false }],
      [{ faceCropId: 'c1', personId: 'p1', sourceAssetId: 'asset', x: 0.5, y: 0.5, size: 0.5, deleted: false }],
    );
    expect(result).toEqual({ matchedCrops: 1, namedPersonGroupIds: [person.personGroupId] });
    await new PartnerOriginRepository(db).withPersonOrigin(ownerId, person.personGroupId, (origin) => {
      expect(origin!.overriddenFields).toEqual(['name']);
      return Promise.resolve();
    });
  });

  describe('removing a connection (FL-2305)', () => {
    it('removes a connection that never signed in, as Add connection left it', async () => {
      const fresh = (await repository.create(connection.ownerId, 'Mistake', ICloudConfigSchema.parse({})))!;
      expect(fresh.encryptedSession).toBeNull();
      expect(fresh.state).not.toBe('disconnected');
      expect(await repository.remove(fresh.id, fresh.ownerId, async () => {})).toBe('removed');
      expect(await repository.get(fresh.id)).toBeUndefined();
    });

    it('still asks to disconnect a connection that holds an Apple session first', async () => {
      await repository.update(connection.id, connection.ownerId, { encryptedSession: 'signed-in' });
      expect(await repository.remove(connection.id, connection.ownerId, async () => {})).toBe('still-connected');
      await repository.update(connection.id, connection.ownerId, { encryptedSession: null, state: 'authenticating' });
      expect(await repository.remove(connection.id, connection.ownerId, async () => {})).toBe('still-connected');
    });
  });

  it('saves a record listed and then deleted on one page as deleted, under its own type', async () => {
    const tombstone = { recordName: master.recordName, deleted: true };
    await repository.savePage(connection.id, 'changes:library', 'library', [master, tombstone], null, false);
    const { rows } = await sql<{ recordType: string; deleted: boolean }>`SELECT "recordType", deleted
      FROM public.icloud_record WHERE "connectionId"=${connection.id}::uuid`.execute(db);
    expect(rows).toEqual([{ recordType: 'CPLMaster', deleted: true }]);
  });

  it('only marks a photo deleted in iCloud once Apple confirms a listing gap (FL-1893)', async () => {
    await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, true);
    await repository.materialize(connection, 'library', library);
    // a later full listing that skipped both records, as a rank shift during the listing can
    await repository.forgetListing(connection.id);
    await repository.savePage(connection.id, 'assets:library', 'library', [], null, true);
    const state = async () => ({
      records: (
        await sql<{ recordId: string; deleted: boolean; missing: boolean }>`SELECT "recordId", deleted,
          fields ? '__icloudMissing' AS missing FROM public.icloud_record
          WHERE "connectionId"=${connection.id}::uuid AND "recordType" IN ('CPLAsset','CPLMaster') ORDER BY "recordId"`.execute(
          db,
        )
      ).rows,
      disappeared: (
        await sql<{ flag: string | null }>`SELECT source->>'sourceDisappeared' AS flag FROM public.icloud_resource
          WHERE "connectionId"=${connection.id}::uuid`.execute(db)
      ).rows.map(({ flag }) => flag),
    });
    expect(await state()).toEqual({
      records: [
        { recordId: 'asset', deleted: false, missing: true },
        { recordId: 'master', deleted: false, missing: true },
      ],
      disappeared: [null],
    });
    const suspects = await repository.missingRecords(connection.id, 'library');
    expect(suspects).toEqual(['asset', 'master']);

    // Apple says the photo is gone and has no answer about its master: only the photo is marked
    await repository.settleMissing(connection.id, 'library', suspects, ['asset']);
    expect(await state()).toEqual({
      records: [
        { recordId: 'asset', deleted: true, missing: false },
        { recordId: 'master', deleted: false, missing: false },
      ],
      disappeared: ['true'],
    });
    expect(await repository.missingRecords(connection.id, 'library')).toEqual([]);
  });

  describe('photo review', () => {
    const held = async (reason: string) => {
      await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, true);
      await repository.materialize(connection, 'library', library);
      const resource = (await repository.claim(connection.id, 1000))!;
      await repository.finish(resource, 'needs-review', reason);
      return resource.id;
    };
    const page = (includePrivate = true) =>
      repository.reviewPage(connection.id, connection.ownerId, includePrivate, { page: 1, size: 48 });

    it('keeps what is here on accept, and the photo stays settled across a new listing', async () => {
      const id = await held('retained_edit_limit');
      expect(await page()).toMatchObject({
        total: 1,
        groups: [{ group: 'edits', count: 1 }],
        effects: { keepCurrent: 1 },
        items: [{ resourceId: id, group: 'edits', effect: 'keep-current', reason: 'retained_edit_limit' }],
      });
      expect((await repository.counts(connection.id))['needs-review']).toBe(1);

      await expect(
        repository.acceptReview(connection.id, connection.ownerId, true, { resourceIds: [id] }),
      ).resolves.toEqual({ accepted: 1, requeued: 0 });

      await repository.materialize(connection, 'library', library);
      expect((await repository.resource(id))!.status).toBe('needs-review');
      expect((await page()).total).toBe(0);
      expect((await repository.counts(connection.id))['needs-review']).toBe(0);
    });

    it('tries storage again without recording an answer, so it can come back', async () => {
      const id = await held('quota_exceeded');
      await repository.acceptReview(connection.id, connection.ownerId, true, { all: true, group: 'storage' });
      const resource = (await repository.resource(id))!;
      expect(resource.status).toBe('pending');
      expect((resource.source as { _sync?: { acceptedReasons?: unknown } })._sync?.acceptedReasons).toBeUndefined();
    });

    it('leaves a photo marked for later out of accept all', async () => {
      const id = await held('retained_edit_limit');
      await expect(
        repository.acceptReview(connection.id, connection.ownerId, true, { all: true, exceptResourceIds: [id] }),
      ).resolves.toEqual({ accepted: 0, requeued: 0 });
      expect((await page()).total).toBe(1);
    });

    it('keeps a hidden photo out of an unlocked-only view and out of accept all', async () => {
      const id = await held('retained_edit_limit');
      await sql`UPDATE public.icloud_resource SET source = source || '{"isHidden":true}'::jsonb WHERE id = ${id}::uuid`.execute(
        db,
      );
      expect(await page(false)).toMatchObject({ total: 0, privateWaiting: 1, items: [] });
      await expect(repository.acceptReview(connection.id, connection.ownerId, false, { all: true })).resolves.toEqual({
        accepted: 0,
        requeued: 0,
      });
      expect((await page()).total).toBe(1);
    });

    it.each(['source_hidden_requires_consent', 'multiple_content_matches'])(
      'no longer holds a photo for %s: the next run imports it',
      async (reason) => {
        const id = await held(reason);
        expect((await page()).total).toBe(0);
        await repository.startRun(connection);
        expect(await repository.resource(id)).toMatchObject({ status: 'pending', lastError: null });
      },
    );

    it('shows a held photo with the matching library photo noted when it was held, whatever its name', async () => {
      await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, true);
      await repository.materialize(connection, 'library', library);
      const photo = await seedCanonicalAsset(db, { ownerId: connection.ownerId, originalFileName: 'renamed.jpg' });
      const resource = (await repository.claim(connection.id, 1000))!;
      await repository.finish(resource, 'needs-review', 'saved_checksum_conflict', undefined, [randomUUID(), photo.id]);
      expect((await page()).items).toEqual([
        expect.objectContaining({
          resourceId: resource.id,
          group: 'other',
          effect: 'try-again',
          previewAssetId: photo.id,
          icloudAssetId: null,
          relatedAssetIds: [],
          differences: [],
        }),
      ]);
      await repository.materialize(connection, 'library', library);
      expect((await page()).items[0].previewAssetId).toBe(photo.id);
    });

    it('lists what differs from the library for changed details, and keeps the library version', async () => {
      const id = await held('source_metadata_conflict');
      const photo = await seedCanonicalAsset(db, {
        ownerId: connection.ownerId,
        fileCreatedAt: new Date('2026-08-02T10:00:00.000Z'),
        isFavorite: false,
      });
      await sql`UPDATE public.icloud_resource SET "assetId" = ${photo.id}::uuid,
        source = source || '{"fileCreatedAt":"2026-08-01T10:00:00.000Z","isFavorite":true}'::jsonb
        WHERE id = ${id}::uuid`.execute(db);
      expect((await page()).items[0]).toMatchObject({
        group: 'details',
        effect: 'keep-current',
        icloudAssetId: photo.id,
        previewAssetId: photo.id,
        differences: [
          { field: 'date-taken', icloud: '2026-08-01T10:00:00.000Z', library: '2026-08-02T10:00:00.000Z' },
          { field: 'favorite', icloud: 'true', library: 'false' },
        ],
      });
    });

    it('shows the photos a changed stack sits with in the library', async () => {
      const id = await held('local_stack_membership_override');
      const [photo, other] = [
        await seedCanonicalAsset(db, { ownerId: connection.ownerId }),
        await seedCanonicalAsset(db, { ownerId: connection.ownerId }),
      ];
      const { rows } = await sql<{ id: string }>`INSERT INTO public.stack ("ownerId", "primaryAssetId")
        VALUES (${connection.ownerId}::uuid, ${photo.id}::uuid) RETURNING id`.execute(db);
      await sql`UPDATE public.asset SET "stackId" = ${rows[0].id}::uuid WHERE id IN (${photo.id}::uuid, ${other.id}::uuid)`.execute(
        db,
      );
      await sql`UPDATE public.icloud_resource SET "assetId" = ${photo.id}::uuid WHERE id = ${id}::uuid`.execute(db);
      expect((await page()).items[0]).toMatchObject({ group: 'stack', relatedAssetIds: [other.id] });
    });

    it('lists a hidden source for import whatever the saved setting says', async () => {
      const hiddenAsset = { ...asset, fields: { ...asset.fields, isHidden: field(1) } };
      await repository.savePage(connection.id, 'assets:library', 'library', [hiddenAsset, master], null, true);
      await repository.materialize(connection, 'library', library);
      const resource = (await repository.claim(connection.id, 1000))!;
      expect(resource.source.isHidden).toBe(true);
    });
  });

  describe('a photo Library care asks iCloud for (FL-1472)', () => {
    /** The item mapped to a library photo with an open problem, finished as `status`. */
    const mappedItem = async (status: string) => {
      await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, true);
      await repository.materialize(connection, 'library', library);
      const photo = await seedCanonicalAsset(db, { ownerId: connection.ownerId });
      const resource = (await repository.claim(connection.id, 1000))!;
      await sql`UPDATE icloud_resource SET status=${status},"assetId"=${photo.id}::uuid,"leaseToken"=NULL,"leaseExpiresAt"=NULL,
        "reservedBytes"=0,attempts=3 WHERE id=${resource.id}::uuid`.execute(db);
      const { rows } = await sql<{ id: string }>`INSERT INTO public.asset_health ("assetId", category, status, severity,
          "originalPath", "originalFileName", evidence, resolution, "checkedAt")
        VALUES (${photo.id}::uuid, 'missing', 'missing', 'critical', '/data/upload/IMG_0001.jpg', 'IMG_0001.jpg',
          '{}'::jsonb, '{}'::jsonb, now()) RETURNING id`.execute(db);
      return { resource, photo, healthId: rows[0].id };
    };
    const steps = async (healthId: string) =>
      (
        await sql<{ step: string; outcome: string }>`SELECT step, outcome FROM public.asset_health_step
          WHERE "healthId"=${healthId}::uuid ORDER BY at`.execute(db)
      ).rows.map(({ step, outcome }) => `${step}/${outcome}`);

    it.each(['finalized', 'failed', 'needs-review'])('puts a %s item back in line, first', async (status) => {
      const { resource, photo } = await mappedItem(status);

      await expect(repository.requestRepair(connection.ownerId, photo.id)).resolves.toEqual([
        { connectionId: connection.id, automatic: expect.any(Boolean), due: true },
      ]);

      const asked = await repository.resource(resource.id);
      expect(asked).toMatchObject({ status: 'pending', source: expect.objectContaining({ repairRequested: true }) });
      expect((await repository.claim(connection.id, 1000))?.id).toBe(resource.id);
    });

    it('keeps the ask through the next run’s materialization', async () => {
      const { resource, photo } = await mappedItem('finalized');
      await repository.requestRepair(connection.ownerId, photo.id);
      await repository.startRun(connection);
      await repository.materialize(connection, 'library', library);
      expect((await repository.resource(resource.id))!.source.repairRequested).toBe(true);
    });

    it('asks nothing of a photo no iCloud item came from', async () => {
      await mappedItem('finalized');
      const other = await seedCanonicalAsset(db, { ownerId: connection.ownerId });
      await expect(repository.requestRepair(connection.ownerId, other.id)).resolves.toEqual([]);
    });

    it('says in the history when the asked item ends without the photo', async () => {
      const { photo, healthId } = await mappedItem('finalized');
      await repository.requestRepair(connection.ownerId, photo.id);
      const claimed = (await repository.claim(connection.id, 1000))!;

      await repository.finish(claimed, 'needs-review', 'mapped_asset_identity_changed');

      expect(await steps(healthId)).toEqual(['asked-icloud/not-found']);
      expect((await repository.resource(claimed.id))!.source.repairRequested).toBeUndefined();
    });

    it('tries a failed item again on the next run while its photo is missing', async () => {
      const { resource } = await mappedItem('failed');
      await repository.startRun(connection);
      expect(await repository.resource(resource.id)).toMatchObject({ status: 'pending', attempts: 0 });
    });

    it('asks an unreadable Shared Album again on the next run, even one resuming a listing (FL-1956)', async () => {
      await sql`UPDATE public.icloud_run SET status='failed' WHERE "connectionId"=${connection.id}::uuid`.execute(db);
      await repository.savePage(connection.id, 'changes:SharedCollection-S', 'SharedCollection-S', [], 'token', false);
      await repository.savePage(connection.id, 'skipped:SharedCollection-S', 'SharedCollection-S', [], null, true);

      await repository.startRun(connection);

      expect(await repository.checkpoint(connection.id, 'skipped:SharedCollection-S')).toBeUndefined();
      expect(await repository.checkpoint(connection.id, 'changes:SharedCollection-S')).toMatchObject({
        cursor: 'token',
      });
    });

    it('leaves a failed item alone on the next run when its photo is fine', async () => {
      const { resource, healthId } = await mappedItem('failed');
      await sql`UPDATE public.asset_health SET "resolvedAt"=now() WHERE id=${healthId}::uuid`.execute(db);
      await repository.startRun(connection);
      expect(await repository.resource(resource.id)).toMatchObject({ status: 'failed' });
    });

    describe('a finished item on the next full run', () => {
      /** The listing finished, so the next run is a fresh pass. */
      const nextRun = async () => {
        await repository.savePage(connection.id, 'inventory-complete', '', [], null, true);
        await repository.startRun(connection);
      };

      it('stays finished while its photo is in the library and fine', async () => {
        const { resource, healthId } = await mappedItem('finalized');
        await sql`UPDATE public.asset_health SET "resolvedAt"=now() WHERE id=${healthId}::uuid`.execute(db);
        await nextRun();
        expect(await repository.resource(resource.id)).toMatchObject({ status: 'finalized' });
      });

      it('is checked again while its photo has a missing or damaged file', async () => {
        const { resource } = await mappedItem('finalized');
        await nextRun();
        expect(await repository.resource(resource.id)).toMatchObject({ status: 'pending' });
      });

      it('is checked from a clean slate, without the tries its first import took', async () => {
        const { resource } = await mappedItem('finalized');
        await nextRun();
        expect(await repository.resource(resource.id)).toMatchObject({ status: 'pending', attempts: 0 });
      });

      /** As runs before this one left it: put back in line although nothing was wrong with it. */
      const leftWaiting = async (lastError: string | null) => {
        const { resource, healthId } = await mappedItem('pending');
        await sql`UPDATE public.asset_health SET "resolvedAt"=now() WHERE id=${healthId}::uuid`.execute(db);
        await sql`UPDATE icloud_resource SET sha1=decode(repeat('aa',20),'hex'),sha256=decode(repeat('bb',32),'hex'),verification='{"outcome":"imported"}'::jsonb,
          "stagingPath"='/staging/' || id || '/complete',
          "lastError"=${lastError} WHERE id=${resource.id}::uuid`.execute(db);
        return resource;
      };

      it('is finished again when an earlier run left it waiting with nothing wrong', async () => {
        const resource = await leftWaiting(null);
        await repository.startRun(connection);
        expect(await repository.resource(resource.id)).toMatchObject({ status: 'finalized' });
        expect(await repository.claim(connection.id, 1000)).toBeUndefined();
      });

      it('stays in line when its last try failed', async () => {
        const resource = await leftWaiting('validation_busy');
        await repository.startRun(connection);
        expect(await repository.resource(resource.id)).toMatchObject({ status: 'pending' });
      });

      /** FL-1958: a duplicate merge trashed the item's photo and kept another in its place. */
      const merged = async (status: string, lastError: string | null = null) => {
        const { resource, photo, healthId } = await mappedItem(status);
        await sql`UPDATE public.asset_health SET "resolvedAt"=now() WHERE id=${healthId}::uuid`.execute(db);
        await sql`UPDATE icloud_resource SET verification='{"outcome":"imported"}'::jsonb,"lastError"=${lastError}
          WHERE id=${resource.id}::uuid`.execute(db);
        const kept = await seedCanonicalAsset(db, { ownerId: connection.ownerId });
        const trashedAt = new Date();
        await sql`UPDATE asset SET "deletedAt"=${trashedAt},status='trashed' WHERE id=${photo.id}::uuid`.execute(db);
        await recordICloudSuccessor(db, connection.ownerId, kept.id, [photo.id], trashedAt);
        return { resource, photo, kept };
      };

      it('stays finished while the photo a duplicate merge kept in its place is live', async () => {
        const { resource } = await merged('finalized');
        await nextRun();
        expect(await repository.resource(resource.id)).toMatchObject({ status: 'finalized' });
        expect(await repository.claim(connection.id, 1000)).toBeUndefined();
        expect(await repository.reviewItems(connection.id, connection.ownerId, true)).toEqual([]);
      });

      it.each([
        ['preserve-trashed', 'destination_not_active'],
        ['needs-review', 'mapped_asset_identity_changed'],
      ])('is no longer %s once a merge kept another photo in its place', async (status, lastError) => {
        const { resource, photo } = await merged(status, lastError);
        await repository.startRun(connection);
        expect(await repository.resource(resource.id)).toMatchObject({
          status: 'finalized',
          lastError: null,
          assetId: photo.id,
        });
        expect(await repository.reviewItems(connection.id, connection.ownerId, true)).toEqual([]);
      });

      it('is checked again as before once the kept photo is trashed too', async () => {
        const { resource, kept } = await merged('finalized');
        await sql`UPDATE asset SET "deletedAt"=now(),status='trashed' WHERE id=${kept.id}::uuid`.execute(db);
        await nextRun();
        expect(await repository.resource(resource.id)).toMatchObject({ status: 'pending' });
      });

      it('stays finished through “look through iCloud again”', async () => {
        const { resource, healthId } = await mappedItem('finalized');
        await sql`UPDATE public.asset_health SET "resolvedAt"=now() WHERE id=${healthId}::uuid`.execute(db);
        await repository.resetInventory(connection.id);
        await repository.startRun(connection);
        expect(await repository.resource(resource.id)).toMatchObject({ status: 'finalized' });
      });

      it('is checked again when its photo was moved to the trash', async () => {
        const { resource, photo, healthId } = await mappedItem('finalized');
        await sql`UPDATE public.asset_health SET "resolvedAt"=now() WHERE id=${healthId}::uuid`.execute(db);
        await sql`UPDATE public.asset SET "deletedAt"=now() WHERE id=${photo.id}::uuid`.execute(db);
        await nextRun();
        expect(await repository.resource(resource.id)).toMatchObject({ status: 'pending' });
      });
    });
  });

  it('gives back its share of the staging budget when a try fails with nothing staged', async () => {
    await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, true);
    await repository.materialize(connection, 'library', library);
    const reserved = async (id: string) =>
      (
        await sql<{
          bytes: number;
        }>`SELECT "reservedBytes"::float8 AS bytes FROM icloud_resource WHERE id=${id}::uuid`.execute(db)
      ).rows[0].bytes;
    const resource = (await repository.claim(connection.id, 1000))!;
    expect(await reserved(resource.id)).toBeGreaterThan(0);
    await repository.finish(resource, 'retry', 'icloud_transport_failed');
    expect(await reserved(resource.id)).toBe(0);
  });

  it('waits longer each time Apple throttles, and never stops the connection for it', async () => {
    await repository.startRun(connection);
    const state = async () =>
      (
        await sql<{ state: string; minutes: number }>`SELECT state, extract(epoch from "nextRunAt"-now())/60 AS minutes
          FROM public.icloud_connection WHERE id=${connection.id}::uuid`.execute(db)
      ).rows[0];
    await repository.defer(connection.id, connection.ownerId, 'rate_limited');
    expect((await state()).minutes).toBeLessThan(3);
    for (let count = 0; count < 12; count++) {
      await repository.defer(connection.id, connection.ownerId, 'rate_limited');
    }
    const after = await state();
    expect(after.state).toBe('connected');
    expect(after.minutes).toBeGreaterThan(40);
    expect(after.minutes).toBeLessThan(90);
    // a download getting through clears transport failures, not the throttling back-off
    await repository.transportRecovered(connection.id);
    await repository.defer(connection.id, connection.ownerId, 'rate_limited');
    expect((await state()).minutes).toBeGreaterThan(40);
  });

  it('marks a connection for attention without holding it while a recovery holds the owner (FL-1872)', async () => {
    const waitingOnALock = async () =>
      (
        await sql<{ waiting: number }>`SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname=current_database() AND wait_event_type='Lock'`.execute(db)
      ).rows[0].waiting;
    // recovery's order: the owner row, then the connection
    const { blocked } = await db.transaction().execute(async (recovery) => {
      await recovery.selectFrom('user').select('id').where('id', '=', connection.ownerId).forUpdate().execute();
      const blocked = repository.block(connection.id, connection.ownerId, 'error', 'icloud_transfer_failed');
      for (let tries = 0; tries < 250 && (await waitingOnALock()) === 0; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(await waitingOnALock()).toBe(1);
      // it waits for the owner before it takes the connection, so recovery gets the connection at once
      await expect(
        sql`SELECT 1 FROM public.icloud_connection WHERE id=${connection.id}::uuid FOR SHARE NOWAIT`.execute(recovery),
      ).resolves.toMatchObject({ rows: [expect.anything()] });
      return { blocked };
    });
    await blocked;
    expect(await repository.get(connection.id)).toMatchObject({ state: 'error', lastError: 'icloud_transfer_failed' });
    await expect(
      db.selectFrom('notification').select('level').where('userId', '=', connection.ownerId).execute(),
    ).resolves.toEqual([{ level: 'warning' }]);
  });

  it('counts transport failures from the start once downloads get through again', async () => {
    await repository.startRun(connection);
    const attempts = async () =>
      (
        await sql<{ attempts: string | null }>`SELECT counts->>'transportAttempts' AS attempts FROM public.icloud_run
          WHERE "connectionId"=${connection.id}::uuid AND status='running'`.execute(db)
      ).rows[0].attempts;
    await repository.defer(connection.id, connection.ownerId, 'icloud_transport_failed');
    expect(await attempts()).toBe('1');
    await repository.transportRecovered(connection.id);
    expect(await attempts()).toBeNull();
  });

  it('repairs historic unstaged terminal reservations before admitting another claim', async () => {
    await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, true);
    await repository.materialize(connection, 'library', library);
    const resource = (await repository.claim(connection.id, 1000))!;
    await sql`UPDATE icloud_resource SET status='failed',"leaseToken"=NULL,"leaseExpiresAt"=NULL
      WHERE id=${resource.id}::uuid`.execute(db);
    await repository.claim(connection.id, 1000);
    expect(Number((await repository.resource(resource.id))!.reservedBytes)).toBe(0);
  });

  it('cleans staged terminal files before releasing their reservation and retains it on cleanup failure', async () => {
    await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, true);
    await repository.materialize(connection, 'library', library);
    const resource = (await repository.claim(connection.id, 1000))!;
    await repository.progress(resource, { stagingPath: '/private/staged' });
    const cleanup = vi.fn().mockRejectedValueOnce(new Error('disk unavailable')).mockResolvedValueOnce(undefined);
    await expect(repository.finish(resource, 'unsupported', null, cleanup)).rejects.toThrow('disk unavailable');
    expect(Number((await repository.resource(resource.id))!.reservedBytes)).toBeGreaterThan(0);
    await repository.finish(resource, 'unsupported', null, cleanup);
    expect(cleanup).toHaveBeenLastCalledWith(expect.objectContaining({ stagingPath: '/private/staged' }));
    expect(await repository.resource(resource.id)).toMatchObject({ stagingPath: null, status: 'unsupported' });
    expect(Number((await repository.resource(resource.id))!.reservedBytes)).toBe(0);
  });

  it('frees the partial of an item that left the sync while it waited to be downloaded again', async () => {
    await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, true);
    await repository.materialize(connection, 'library', library);
    const resource = (await repository.claim(connection.id, 1000))!;
    await repository.progress(resource, { stagingPath: '/private/staged' });
    await repository.waitForClaim(resource, new Date());
    expect(await repository.listAbandonedPartials(connection.id)).toEqual([]);

    await sql`UPDATE icloud_resource SET source=source||'{"current":false}'::jsonb
      WHERE id=${resource.id}::uuid`.execute(db);
    const [abandoned] = await repository.listAbandonedPartials(connection.id);
    expect(abandoned).toMatchObject({ id: resource.id, status: 'pending' });
    // one that keeps its file stays listed, and is passed on the next page
    await repository.releaseAbandonedPartial(abandoned, () => Promise.resolve(false));
    expect(await repository.listAbandonedPartials(connection.id)).toHaveLength(1);
    expect(await repository.listAbandonedPartials(connection.id, abandoned.id)).toEqual([]);
    await repository.releaseAbandonedPartial(abandoned, () => Promise.resolve(true));
    const freed = await repository.resource(resource.id);
    expect(freed).toMatchObject({ stagingPath: null });
    expect(Number(freed!.reservedBytes)).toBe(0);
  });

  it('stores opaque materialization names as strings across keyset resume and empty pages', async () => {
    const records = Array.from({ length: 101 }, (_, index) => ({
      ...asset,
      recordName: `ABC-${String(index).padStart(3, '0')}`,
    }));
    await repository.savePage(connection.id, 'assets:library', 'library', [master, ...records], null, true);
    expect(await repository.materialize(connection, 'library', library)).toBe(false);
    expect(await repository.checkpoint(connection.id, 'materialize:library')).toMatchObject({
      cursor: 'ABC-099',
      complete: false,
    });
    expect(await repository.materialize(connection, 'library', library)).toBe(true);
    expect(await repository.checkpoint(connection.id, 'materialize:library')).toMatchObject({
      cursor: 'ABC-100',
      complete: true,
    });
    expect(await repository.materialize(connection, 'library', library)).toBe(true);
    const count = await sql<{ count: number }>`SELECT count(*)::int AS count FROM public.icloud_resource`.execute(db);
    expect(count.rows[0].count).toBe(101);
    expect(await repository.materialize(connection, 'empty', library)).toBe(true);
    expect(await repository.checkpoint(connection.id, 'materialize:empty')).toMatchObject({
      cursor: '',
      complete: true,
    });
  });
  it.each(
    ['FRAMELEAF_ICLOUD_MAX_CONCURRENCY', 'FRAMELEAF_ICLOUD_MAX_STAGING_BYTES'].flatMap((name) =>
      ['garbage', 'NaN', 'Infinity', '-1', '0', '1.5', '9007199254740992'].map((value) => ({ name, value })),
    ),
  )('refuses new admission with invalid $name=$value', async ({ name, value }) => {
    await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, true);
    await repository.materialize(connection, 'library', library);
    vi.stubEnv(name, value);
    expect(await repository.claim(connection.id, 1000)).toBeUndefined();
    const rows = await sql<{
      status: string;
      reservedBytes: number;
      leaseToken: string | null;
    }>`SELECT status,"reservedBytes"::float8 AS "reservedBytes","leaseToken" FROM public.icloud_resource`.execute(db);
    expect(rows.rows[0]).toMatchObject({ status: 'pending', reservedBytes: 0, leaseToken: null });
  });
  it.each(['FRAMELEAF_ICLOUD_MAX_CONCURRENCY', 'FRAMELEAF_ICLOUD_MAX_STAGING_BYTES'])(
    'treats an empty %s as unset and admits with the default',
    async (name) => {
      await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, true);
      await repository.materialize(connection, 'library', library);
      // Compose turns an unset ${VAR} into an empty string
      vi.stubEnv(name, '');
      expect(await repository.claim(connection.id, 1000)).toBeDefined();
    },
  );
  it('allows committed cleanup even when administrator limit settings are malformed', async () => {
    await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, true);
    await repository.materialize(connection, 'library', library);
    await sql`UPDATE public.icloud_resource SET status='committed'`.execute(db);
    vi.stubEnv('FRAMELEAF_ICLOUD_MAX_CONCURRENCY', 'NaN');
    vi.stubEnv('FRAMELEAF_ICLOUD_MAX_STAGING_BYTES', 'NaN');
    expect(await repository.claim(connection.id, 1000)).toMatchObject({ status: 'committed' });
  });
  it('roundtrips typed JSON, keeps split-page master joins and opaque checkpoints, and materializes idempotently', async () => {
    // FL-1724: a new connection downloads 10 at a time
    expect(connection.config.concurrency).toBe(10);
    await repository.savePage(connection.id, 'assets:library', 'library', [asset], 'cursor-page-2', false);
    expect(await repository.checkpoint(connection.id, 'assets:library')).toMatchObject({
      cursor: 'cursor-page-2',
      complete: false,
    });
    await repository.savePage(connection.id, 'assets:library', 'library', [master], null, true);
    expect(await repository.materialize(connection, 'library', library)).toBe(true);
    expect(await repository.materialize(connection, 'library', library)).toBe(true);
    const { rows } = await sql<{
      source: Record<string, unknown>;
      library: ICloudLibrary;
    }>`SELECT source,library FROM public.icloud_resource`.execute(db);
    expect(rows).toHaveLength(1);
    expect(rows[0].source).toMatchObject({ originalFileName: 'moved-and-renamed.JPG', current: true });
    expect(rows[0].library).toEqual(library);
    expect(JSON.stringify(rows)).not.toContain('secret');
    expect(await repository.get(connection.id, randomUUID())).toBeUndefined();
  });

  describe('download while listing (FL-1685)', () => {
    const resources = () =>
      sql<{ sourceAssetId: string }>`SELECT "sourceAssetId" FROM public.icloud_resource ORDER BY "sourceAssetId"`
        .execute(db)
        .then(({ rows }) => rows.map((row) => row.sourceAssetId));
    const orphan = {
      recordName: 'orphan',
      recordType: 'CPLAsset',
      fields: { masterRef: field({ recordName: 'later' }) },
    };

    it('queues a page’s photos at once, leaving one whose master has not arrived for the keyset pass', async () => {
      await repository.savePage(connection.id, 'assets:library', 'library', [asset, master, orphan], 'next', false);
      await repository.materializeEarly(connection, 'library', library, ['asset', 'orphan']);
      expect(await resources()).toEqual(['asset']);
      expect(await repository.claim(connection.id, 1000)).toMatchObject({ sourceAssetId: 'asset' });
      // nothing is marked unsupported before its master could arrive
      const { rows } = await sql<{ unsupported: boolean }>`SELECT fields ? '__icloudUnsupported' AS unsupported
        FROM public.icloud_record WHERE "recordId"='orphan'`.execute(db);
      expect(rows[0].unsupported).toBe(false);
      // and the keyset pass is idempotent over what was queued early
      expect(await repository.materialize(connection, 'library', library)).toBe(true);
      expect(await resources()).toEqual(['asset']);
    });

    it('waits for the albums under an album selection', async () => {
      await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], 'next', false);
      await repository.materializeEarly(
        { ...connection, config: { ...connection.config, albums: ['library:album'] } },
        'library',
        library,
        ['asset'],
      );
      expect(await resources()).toEqual([]);
    });

    const checkpointScopes = () =>
      sql<{
        scope: string;
      }>`SELECT scope FROM public.icloud_checkpoint WHERE "connectionId"=${connection.id}::uuid ORDER BY scope`
        .execute(db)
        .then(({ rows }) => rows.map((row) => row.scope));
    const endRun = () => repository.endRun(connection.id, 'failed');

    it('carries on from a listing the last run did not finish', async () => {
      await repository.startRun(connection);
      await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], 'page-2', false);
      await endRun();
      await repository.startRun(connection);
      expect(await repository.checkpoint(connection.id, 'assets:library')).toMatchObject({
        cursor: 'page-2',
        complete: false,
      });
    });

    it('lists the libraries again when it carries on, so Shared Albums are asked for (FL-1956)', async () => {
      await repository.startRun(connection);
      await repository.savePage(connection.id, 'libraries', '', [], null, true);
      await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], 'page-2', false);
      await endRun();
      await repository.startRun(connection);
      expect(await repository.checkpoint(connection.id, 'libraries')).toBeUndefined();
      expect(await repository.checkpoint(connection.id, 'assets:library')).toMatchObject({ cursor: 'page-2' });
    });

    it('starts a fresh pass after a listing that finished', async () => {
      await repository.startRun(connection);
      await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, true);
      await repository.savePage(connection.id, 'inventory-complete', '', [], null, true);
      await endRun();
      await repository.startRun(connection);
      expect(await checkpointScopes()).toEqual([]);
    });

    /** A run that listed the library in full and read the change feed to its end. */
    const listedInFull = async () => {
      await repository.startRun(connection);
      await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, true);
      await repository.savePage(connection.id, 'changes:library', 'library', [], 'token', true);
      await repository.savePage(connection.id, 'materialize:library', '', [], null, true);
      await repository.savePage(connection.id, 'inventory-complete', '', [], null, true);
      await endRun();
    };

    it('keeps a full listing, however old, and asks the change feed for what is new', async () => {
      await listedInFull();
      await sql`UPDATE public.icloud_checkpoint SET "updatedAt"=now() - interval '90 days' WHERE scope='assets:library'`.execute(
        db,
      );
      await repository.startRun(connection);
      expect(await checkpointScopes()).toEqual(['assets:library', 'changes:library']);
      expect(await repository.checkpoint(connection.id, 'assets:library')).toMatchObject({ complete: true });
      expect(await repository.checkpoint(connection.id, 'changes:library')).toMatchObject({
        cursor: 'token',
        complete: false,
      });
    });

    it('lists in full again when the owner asks to look through iCloud again', async () => {
      await listedInFull();
      await repository.resetInventory(connection.id);
      await repository.startRun(connection);
      expect(await checkpointScopes()).toEqual([]);
    });

    it('lists in full when there is no change token to carry on from', async () => {
      await repository.startRun(connection);
      await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, true);
      await repository.savePage(connection.id, 'inventory-complete', '', [], null, true);
      await endRun();
      await repository.startRun(connection);
      expect(await checkpointScopes()).toEqual([]);
    });

    it('keeps the album list and album photos listed in the last week, and lists them again weekly (FL-1954)', async () => {
      await repository.startRun(connection);
      await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, true);
      await repository.savePage(connection.id, 'albums:library', 'library', [], null, true);
      await repository.savePage(connection.id, 'albums:library:folder', 'library', [], null, true);
      await repository.savePage(connection.id, 'memberships:library:album', 'library', [], null, true);
      // a folder an older bridge could not list is never kept: an upgraded bridge lists it next run
      await repository.savePage(connection.id, 'albums:library:old', 'library', [], UNSUPPORTED_PAGE, true);
      await repository.savePage(connection.id, 'changes:library', 'library', [], 'token', true);
      await repository.savePage(connection.id, 'inventory-complete', '', [], null, true);
      await endRun();
      await repository.startRun(connection);
      expect(await checkpointScopes()).toEqual([
        'albums:library',
        'albums:library:folder',
        'assets:library',
        'changes:library',
        'memberships:library:album',
      ]);
      expect(await repository.checkpoint(connection.id, 'memberships:library:album')).toMatchObject({ complete: true });
      expect(await repository.checkpoint(connection.id, 'albums:library:folder')).toMatchObject({ complete: true });

      // a week on, the albums and their photos are listed in full again
      await sql`UPDATE public.icloud_checkpoint SET "updatedAt"=now() - interval '8 days' WHERE scope='albums:library'`.execute(
        db,
      );
      await repository.savePage(connection.id, 'inventory-complete', '', [], null, true);
      await endRun();
      await repository.startRun(connection);
      expect(await checkpointScopes()).toEqual(['assets:library', 'changes:library']);
    });

    it('forgets the listing for a new sign-in', async () => {
      await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], 'page-2', false);
      await repository.savePage(connection.id, 'changes:library', 'library', [], 'token', true);
      await repository.forgetListing(connection.id);
      expect(await checkpointScopes()).toEqual([]);
    });

    it('lists only the libraries the signed-in account has', async () => {
      const zone = (name: string) => ({
        recordName: name,
        recordType: 'Library',
        fields: { zoneID: { zoneName: name } },
      });
      await repository.savePage(connection.id, 'libraries', '', [zone('old-private'), zone('old-shared')], null, true);
      expect((await repository.inventory(connection.id)).libraries.map(({ id }) => id)).toEqual([
        'old-private',
        'old-shared',
      ]);

      // another Apple Account signs in: its listing starts again and finds only its own library
      await repository.forgetListing(connection.id);
      await repository.savePage(connection.id, 'libraries', '', [zone('new-private')], null, true);
      expect((await repository.inventory(connection.id)).libraries.map(({ id }) => id)).toEqual(['new-private']);
    });

    it('never lists a library or Shared Album that Apple says is deleted (FL-2446)', async () => {
      const zone = (name: string, recordType: string, gone: boolean, deleted = gone) => ({
        recordName: name,
        recordType,
        fields: { zoneID: { zoneName: name }, ...(gone && { deleted: true }) },
        deleted,
      });
      const listed = async () => {
        const { libraries, collections } = await repository.inventory(connection.id);
        return [...libraries, ...collections].map(({ id }) => id);
      };
      const save = (...zones: ReturnType<typeof zone>[]) =>
        repository.savePage(connection.id, 'libraries', '', zones, null, true);

      // stored as live by a server from before the fix, whose waiting run does not ask for the libraries again
      await save(
        zone('a-gone', 'Library', true, false),
        zone('b-gone', 'SharedCollection', true, false),
        zone('primary', 'Library', false),
      );
      expect(await listed()).toEqual(['primary']);

      await save(
        zone('a-gone', 'Library', true),
        zone('b-gone', 'SharedCollection', true),
        zone('primary', 'Library', false),
      );
      expect(await listed()).toEqual(['primary']);

      // listed as live again, it is back
      await save(zone('a-gone', 'Library', false), zone('primary', 'Library', false));
      expect(await listed()).toEqual(['a-gone', 'primary']);
    });

    it('starts a fresh pass when the unfinished listing has not moved for a day', async () => {
      await repository.startRun(connection);
      await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], 'page-2', false);
      await sql`UPDATE public.icloud_checkpoint SET "updatedAt"=now() - interval '2 days'`.execute(db);
      await endRun();
      await repository.startRun(connection);
      expect(await checkpointScopes()).toEqual([]);
    });
  });

  it("gives a resource the Media Types its photo's fields carry, and drops one it lost (FL-1955)", async () => {
    const typed = { ...asset, fields: { ...asset.fields, assetSubtype: field(101), adjustmentRenderType: field(4) } };
    await repository.savePage(connection.id, 'assets:library', 'library', [typed, master], null, true);
    expect(await repository.materialize(connection, 'library', library)).toBe(true);
    const kinds = () =>
      sql<{ kinds: unknown }>`SELECT source->'mediaKinds' AS kinds FROM public.icloud_resource`
        .execute(db)
        .then(({ rows }) => rows.map((row) => row.kinds));
    expect(await kinds()).toEqual([['time-lapse', 'long-exposure']]);

    // a photo whose fields no longer carry a Media Type leaves no key behind on the next materialization
    await repository.savePage(connection.id, 'changes:library', 'library', [asset], null, true);
    await sql`DELETE FROM public.icloud_checkpoint WHERE scope LIKE 'materialize:%'`.execute(db);
    expect(await repository.materialize(connection, 'library', library)).toBe(true);
    expect(await kinds()).toEqual([null]);
  });

  it('gives totals only once every library it takes in has them, all or none (FL-1955)', async () => {
    const zone = (name: string) => ({
      recordName: name,
      recordType: 'Library',
      fields: { zoneID: { zoneName: name } },
    });
    await repository.savePage(connection.id, 'libraries', '', [zone('library'), zone('other')], null, true);
    expect(await repository.counts(connection.id)).not.toHaveProperty('libraryPhotos');
    await repository.savePage(
      connection.id,
      'counts:library',
      'library',
      [],
      { photos: 100, videos: 20, hidden: 3 },
      true,
    );
    // the other library is not counted yet: one library's totals would read as the whole
    expect(await repository.counts(connection.id)).not.toHaveProperty('libraryPhotos');
    await repository.savePage(connection.id, 'counts:other', 'other', [], { photos: 5, videos: 1, hidden: 0 }, true);
    await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, false);
    expect(await repository.counts(connection.id)).toMatchObject({
      libraryPhotos: 105,
      libraryVideos: 21,
      libraryHidden: 3,
      // the photo listed so far; none of it has come in, and the listing is not finished
      libraryItemsFound: 1,
      libraryItemsHere: 0,
      libraryListing: 1,
    });
    // once every expected library finishes its asset listing, libraryListing drops to 0 even before inventory-complete
    await repository.savePage(connection.id, 'assets:library', 'library', [], null, true);
    await repository.savePage(connection.id, 'assets:other', 'other', [], null, true);
    expect(await repository.counts(connection.id)).toMatchObject({
      libraryPhotos: 105,
      libraryVideos: 21,
      libraryHidden: 3,
      libraryItemsFound: 1,
      libraryItemsHere: 0,
      libraryListing: 0,
    });
    // a library iCloud could not count: no totals at all
    await repository.savePage(connection.id, 'counts:other', 'other', [], null, true);
    expect(await repository.counts(connection.id)).not.toHaveProperty('libraryPhotos');
    // only the libraries taken in count (a settings change drops every checkpoint, so the totals are read again)
    await repository.update(connection.id, connection.ownerId, {
      config: ICloudConfigSchema.parse({ libraries: ['library'] }),
    });
    await repository.savePage(
      connection.id,
      'counts:library',
      'library',
      [],
      { photos: 100, videos: 20, hidden: 3 },
      true,
    );
    expect(await repository.counts(connection.id)).toMatchObject({ libraryPhotos: 100, libraryItemsFound: 1 });
    // an album selection has no totals, even with a library's totals still kept
    await repository.update(connection.id, connection.ownerId, {
      config: ICloudConfigSchema.parse({ libraries: ['library'], albums: ['library:album'] }),
    });
    await repository.savePage(
      connection.id,
      'counts:library',
      'library',
      [],
      { photos: 100, videos: 20, hidden: 3 },
      true,
    );
    expect(await repository.counts(connection.id)).not.toHaveProperty('libraryPhotos');
  });

  it('commits page, scalar cursor and rotated session in one transaction and rolls back together', async () => {
    await repository.withSession(connection.id, connection.ownerId, async (_connection, transaction) => {
      await repository.savePage(
        connection.id,
        'assets:library',
        'library',
        [asset, master],
        'CPLAsset-next-page',
        false,
        transaction,
      );
      expect(await repository.checkpoint(connection.id, 'assets:library', transaction)).toMatchObject({
        cursor: 'CPLAsset-next-page',
      });
      await repository.materialize(connection, 'library', library, transaction);
      return { value: undefined, encryptedSession: 'rotated-ciphertext' };
    });
    expect(await repository.get(connection.id)).toMatchObject({ encryptedSession: 'rotated-ciphertext' });
    await expect(
      repository.withSession(connection.id, connection.ownerId, async (_connection, transaction) => {
        await repository.savePage(connection.id, 'failed-page', 'library', [], 'must-rollback', true, transaction);
        throw new Error('transport_failed');
      }),
    ).rejects.toThrow('transport_failed');
    expect(await repository.checkpoint(connection.id, 'failed-page')).toBeUndefined();
    expect(await repository.materialize(connection, 'empty', library)).toBe(true);
    expect(await repository.checkpoint(connection.id, 'materialize:empty')).toMatchObject({
      cursor: '',
      complete: true,
    });
  });

  it('a slow download holds no lock, so the listing goes on, and an older session never replaces a newer one (FL-1728)', async () => {
    let answer!: () => void;
    const apple = new Promise<void>((resolve) => (answer = resolve));
    let asked!: () => void;
    const waiting = new Promise<void>((resolve) => (asked = resolve));
    const read = (await repository.get(connection.id))!.encryptedSession;
    // a download waiting on Apple
    const download = repository.useSession(connection.id, connection.ownerId, async (current) => {
      expect(current.encryptedSession).toBe(read);
      asked();
      await apple;
      return { value: 'downloaded', encryptedSession: 'from-download' };
    });
    await waiting;
    // the listing takes the session and refreshes it while the download still waits
    await expect(
      repository.withSession(connection.id, connection.ownerId, () =>
        Promise.resolve({ value: 'listed', encryptedSession: 'from-listing' }),
      ),
    ).resolves.toBe('listed');
    answer();
    await expect(download).resolves.toBe('downloaded');
    expect((await repository.get(connection.id))?.encryptedSession).toBe('from-listing');

    // nobody changed it meanwhile: the download's session is kept
    await expect(
      repository.useSession(connection.id, connection.ownerId, () =>
        Promise.resolve({ value: 'downloaded', encryptedSession: 'from-download' }),
      ),
    ).resolves.toBe('downloaded');
    expect((await repository.get(connection.id))?.encryptedSession).toBe('from-download');
  });

  it('useSession skips opportunistic session write-back without waiting when the connection row is locked', async () => {
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = repository.withSession(connection.id, connection.ownerId, async () => {
      held.resolve();
      await release.promise;
      return { value: 'held', encryptedSession: 'from-holder' };
    });
    try {
      await held.promise;
      // Another download finishes while the connection row is locked: it returns immediately without queuing.
      await expect(
        repository.useSession(connection.id, connection.ownerId, () =>
          Promise.resolve({ value: 'downloaded', encryptedSession: 'from-download' }),
        ),
      ).resolves.toBe('downloaded');
    } finally {
      release.resolve();
    }
    await expect(holder).resolves.toBe('held');
    expect((await repository.get(connection.id))?.encryptedSession).toBe('from-holder');
  });

  describe('the connection row is free while the service works on something else (FL-2211)', () => {
    const service = (authenticate: () => Promise<{ state: string; session: string }>) => {
      const queue = vi.fn().mockResolvedValue(undefined);
      const sut = Object.assign(Object.create(ICloudSyncService.prototype), {
        repository,
        transport: {
          authenticate,
          decodeSession: (_id: string, stored: string | null) => Promise.resolve(stored),
          encodeSession: (_id: string, session: string) => Promise.resolve(session),
        },
        logger: { warn: vi.fn() },
        response: (row: ICloudConnection) => Promise.resolve(row),
        queue,
      });
      return { sut, queue };
    };
    const auth = () => ({ user: { id: connection.ownerId }, session: {} });
    const login = { action: 'login', appleId: 'user@example.test', password: 'x' };
    const lockNow = () =>
      db
        .transaction()
        .execute((tx) =>
          sql`SELECT id FROM public.icloud_connection WHERE id=${connection.id}::uuid FOR UPDATE NOWAIT`.execute(tx),
        );

    it('asks Apple to sign in without holding the connection', async () => {
      const { sut, queue } = service(async () => {
        await lockNow();
        return { state: 'connected', session: 'signed-in' };
      });
      await expect(sut.authenticate(auth(), connection.id, login, true)).resolves.toMatchObject({
        state: 'connected',
        lastError: null,
        encryptedSession: 'signed-in',
      });
      expect(queue).toHaveBeenCalledOnce();
    });

    it('never brings back a connection its owner disconnected while Apple was answering', async () => {
      for (const dto of [login, { action: 'validate' }]) {
        const { sut, queue } = service(async () => {
          await repository.disconnect(connection.id, connection.ownerId);
          return { state: 'connected', session: 'too-late' };
        });
        await expect(sut.authenticate(auth(), connection.id, dto, true)).resolves.toMatchObject({
          state: 'disconnected',
          encryptedSession: null,
        });
        expect(queue).not.toHaveBeenCalled();
      }
    });

    it('keeps a newer session over the one a session check was asked with', async () => {
      await repository.update(connection.id, connection.ownerId, { encryptedSession: 'asked-with' });
      const { sut } = service(async () => {
        await repository.useSession(connection.id, connection.ownerId, () =>
          Promise.resolve({ value: undefined, encryptedSession: 'from-download' }),
        );
        return { state: 'connected', session: 'from-check' };
      });
      await expect(sut.authenticate(auth(), connection.id, { action: 'validate' }, true)).resolves.toMatchObject({
        state: 'connected',
        encryptedSession: 'from-download',
      });
    });

    it('never lets a late code replace the sign-in that came after it', async () => {
      await repository.update(connection.id, connection.ownerId, {
        encryptedSession: 'asked-with',
        state: 'awaiting-2fa',
      });
      const { sut, queue } = service(async () => {
        await repository.withSession(connection.id, connection.ownerId, () =>
          Promise.resolve({ value: undefined, encryptedSession: 'newer-login', state: 'awaiting-2fa' }),
        );
        return { state: 'connected', session: 'from-code' };
      });
      await expect(
        sut.authenticate(auth(), connection.id, { action: 'two-factor', code: '123456' }, true),
      ).resolves.toMatchObject({ state: 'awaiting-2fa', encryptedSession: 'newer-login' });
      expect(queue).not.toHaveBeenCalled();
    });

    it('keeps the newer of two sign-ins, whatever the older one is answered and however late', async () => {
      const answers = [
        () => Promise.resolve({ state: 'connected', session: 'older' }),
        () => Promise.reject(new ICloudTransportError('account_locked')),
        () => Promise.reject(new ICloudTransportError('icloud_transport_timeout')),
      ];
      for (const answer of answers) {
        await sql`UPDATE public.icloud_connection SET "authAttempts"=0,"authRetryAt"=NULL
          WHERE id=${connection.id}::uuid`.execute(db);
        const newer = service(() => Promise.resolve({ state: 'awaiting-2fa', session: 'newer' }));
        const older = service(async () => {
          await newer.sut.authenticate(auth(), connection.id, { ...login, appleId: 'newer@example.test' }, true);
          return answer();
        });
        const saved = { state: 'awaiting-2fa', encryptedSession: 'newer', lastError: null };
        await expect(older.sut.authenticate(auth(), connection.id, login, true)).resolves.toMatchObject(saved);
        expect((await repository.get(connection.id))!.accountHint).toMatch(/^n/);
        expect(older.queue).not.toHaveBeenCalled();
      }
    });

    it('keeps the lock Apple put on the account while a sign-in was being answered', async () => {
      const { sut, queue } = service(async () => {
        await repository.block(connection.id, connection.ownerId, 'reauthentication-required', 'account_locked');
        return { state: 'connected', session: 'too-late' };
      });
      const { encryptedSession } = (await repository.get(connection.id))!;
      await expect(sut.authenticate(auth(), connection.id, login, true)).resolves.toMatchObject({
        state: 'reauthentication-required',
        lastError: 'account_locked',
        encryptedSession,
      });
      expect(queue).not.toHaveBeenCalled();
    });

    it('queues each page of found photos in a transaction of its own', async () => {
      const save = (scope: string, libraryKey: string, records: unknown[] = []) =>
        repository.savePage(connection.id, scope, libraryKey, records as never, null, true);
      await save('libraries', '', [{ recordName: 'library', recordType: 'Library', fields: library }]);
      for (const scope of ['counts', 'albums', 'assets', 'changes']) {
        await save(`${scope}:library`, 'library');
      }
      const { sut } = service(() => Promise.reject(new Error('not asked')));
      const transactions: string[] = [];
      const pages = vi
        .spyOn(repository, 'materializePage')
        .mockImplementation(async (_connection, _libraryKey, _library, tx) => {
          const { rows } = await sql<{ id: string }>`SELECT pg_current_xact_id()::text AS id`.execute(tx!);
          transactions.push(rows[0].id);
          return transactions.length === 4;
        });
      try {
        await repository.update(connection.id, connection.ownerId, { encryptedSession: 'session' });
        await expect(sut.enumerate((await repository.get(connection.id))!)).resolves.toBe(true);
      } finally {
        pages.mockRestore();
      }
      expect(new Set(transactions).size).toBe(4);
    });
  });

  it('selection changes revoke pending leases and cleanup cannot run for a stale lease', async () => {
    await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, true);
    await repository.materialize(connection, 'library', library);
    const resource = (await repository.claim(connection.id, 1000))!;
    await repository.update(connection.id, connection.ownerId, {
      config: ICloudConfigSchema.parse({ libraries: ['another-library'] }),
    });
    expect(await repository.progress(resource, { status: 'validated' })).toBe(false);
    expect(await repository.claim(connection.id, 1000)).toBeUndefined();
    const cleanup = vi.fn();
    expect(await repository.finalize(resource, cleanup)).toBe(false);
    expect(cleanup).not.toHaveBeenCalled();
  });

  it('leases once across concurrent workers, preserves committed work and keeps trashed/removed tombstones', async () => {
    await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, true);
    await repository.materialize(connection, 'library', library);
    const leases = await Promise.all([repository.claim(connection.id, 1000), repository.claim(connection.id, 1000)]);
    expect(leases.filter(Boolean)).toHaveLength(1);
    const resource = leases.find(Boolean)!;
    await repository.progress(resource, { status: 'committed', verification: { outcome: 'repaired-missing' } });
    await repository.disconnect(connection.id, connection.ownerId);
    expect(await repository.claim(connection.id, 1000)).toBeUndefined();
    expect(await repository.resource(resource.id)).toMatchObject({
      status: 'committed',
      leaseToken: resource.leaseToken,
    });
    await repository.finish(resource, 'removed');
    await repository.resetInventory(connection.id);
    expect(await repository.resource(resource.id)).toMatchObject({ status: 'removed' });
  });

  it('does not apply membership absence on a partial snapshot and preserves local album provenance on source changes', async () => {
    const first = randomUUID(),
      second = randomUUID();
    await repository.saveMembershipPage(connection.id, 'library', 'album', [asset], first, true);
    await repository.saveMembershipPage(connection.id, 'library', 'album', [], second, false);
    const present = () =>
      sql<{ sourcePresent: boolean }>`SELECT "sourcePresent" FROM public.icloud_membership`
        .execute(db)
        .then(({ rows }) => rows[0].sourcePresent);
    expect(await present()).toBe(true);
    await repository.saveMembershipPage(connection.id, 'library', 'album', [], second, true);
    expect(await present()).toBe(false);
    const sourceAlbum = {
      recordName: 'album',
      recordType: 'CPLAlbum',
      fields: { albumNameEnc: { value: 'Original name', type: 'STRING' } },
    };
    await repository.saveAlbums(connection.id, 'library', [sourceAlbum]);
    await sql`UPDATE public.icloud_album SET source=source || '{"_sync":{"name":"manual baseline"}}'::jsonb`.execute(
      db,
    );
    await repository.saveAlbums(connection.id, 'library', [
      { ...sourceAlbum, fields: { albumNameEnc: { value: 'Apple rename', type: 'STRING' } } },
    ]);
    const { rows } = await sql<{
      source: Record<string, unknown>;
    }>`SELECT source FROM public.icloud_album`.execute(db);
    expect(rows[0].source._sync).toEqual({ name: 'manual baseline' });
  });

  it('applies album and photo-in-album changes from the change feed without marking other photos absent (FL-1954)', async () => {
    const name = (value: string) => ({ albumNameEnc: { value, type: 'STRING' } });
    const photo = (recordName: string) => ({ recordName, recordType: 'CPLAsset', fields: {} });
    await repository.saveAlbums(connection.id, 'library', [
      { recordName: 'album', recordType: 'CPLAlbum', fields: name('Trip') },
      { recordName: 'other', recordType: 'CPLAlbum', fields: name('Other') },
    ]);
    await repository.saveMembershipPage(
      connection.id,
      'library',
      'album',
      [photo('kept'), photo('hard'), photo('soft')],
      randomUUID(),
      true,
    );
    await repository.saveAlbumChanges(connection.id, 'library', [
      // renamed and moved into a folder
      { recordName: 'album', recordType: 'CPLAlbum', fields: { ...name('Renamed'), parentId: { value: 'folder' } } },
      // deleted in iCloud: only its name comes down
      { recordName: 'other', deleted: true, fields: {} },
      // new: one at the root, one inside it (listed first), and a Photos project the listing never shows
      { recordName: 'inner', recordType: 'CPLAlbum', fields: { ...name('Inner'), parentId: { value: 'new' } } },
      {
        recordName: 'new',
        recordType: 'CPLAlbum',
        fields: { ...name('New'), parentId: { value: '----Root-Folder----' } },
      },
      {
        recordName: 'project',
        recordType: 'CPLAlbum',
        fields: { ...name('Book'), parentId: { value: '----Project-Root-Folder----' } },
      },
      {
        recordName: 'added-IN-album',
        recordType: 'CPLContainerRelation',
        fields: { itemId: { value: 'added' }, containerId: { value: 'album' } },
      },
      { recordName: 'hard-IN-album', deleted: true, fields: {} },
      { recordName: 'soft-IN-album', recordType: 'CPLContainerRelation', fields: { isDeleted: { value: 1 } } },
    ]);
    expect(
      await sql`SELECT "sourceId",name,"parentSourceId",deleted FROM public.icloud_album ORDER BY "sourceId"`
        .execute(db)
        .then(({ rows }) => rows),
    ).toEqual([
      { sourceId: 'album', name: 'Renamed', parentSourceId: 'folder', deleted: false },
      { sourceId: 'inner', name: 'Inner', parentSourceId: 'new', deleted: false },
      { sourceId: 'new', name: 'New', parentSourceId: '----Root-Folder----', deleted: false },
      { sourceId: 'other', name: 'Other', parentSourceId: null, deleted: true },
    ]);
    expect(
      await sql`SELECT "sourceAssetId","sourcePresent" FROM public.icloud_membership ORDER BY "sourceAssetId"`
        .execute(db)
        .then(({ rows }) => rows),
    ).toEqual([
      { sourceAssetId: 'added', sourcePresent: true },
      { sourceAssetId: 'hard', sourcePresent: false },
      { sourceAssetId: 'kept', sourcePresent: true },
      { sourceAssetId: 'soft', sourcePresent: false },
    ]);
  });

  it('keeps a photo put back in an album while that album is being listed in full (FL-1954)', async () => {
    const photo = (recordName: string) => ({ recordName, recordType: 'CPLAsset', fields: {} });
    // removed earlier: its row is absent under an old snapshot
    await repository.saveMembershipPage(connection.id, 'library', 'album', [photo('back')], randomUUID(), true);
    await repository.saveMembershipPage(connection.id, 'library', 'album', [], randomUUID(), true);
    // a full listing starts and passes where the photo was
    const snapshot = randomUUID();
    await repository.initializeCheckpoint(connection.id, 'memberships:library:album', snapshot);
    await repository.saveMembershipPage(connection.id, 'library', 'album', [photo('other')], snapshot, false);
    // the photo is put back in iCloud and comes down the feed; then the listing ends without it
    await repository.saveAlbumChanges(connection.id, 'library', [
      { recordName: 'back-IN-album', recordType: 'CPLContainerRelation', fields: {} },
    ]);
    await repository.saveMembershipPage(connection.id, 'library', 'album', [], snapshot, true);
    expect(
      await sql`SELECT "sourceAssetId","sourcePresent" FROM public.icloud_membership ORDER BY "sourceAssetId"`
        .execute(db)
        .then(({ rows }) => rows),
    ).toEqual([
      { sourceAssetId: 'back', sourcePresent: true },
      { sourceAssetId: 'other', sourcePresent: true },
    ]);
  });

  it('keyset-materializes a bounded batch from a scale-sized source inventory', async () => {
    await repository.savePage(connection.id, 'assets:library', 'library', [master], null, true);
    await db.transaction().execute(async (transaction) => {
      await sql`INSERT INTO public.icloud_record ("connectionId","libraryKey","recordId","recordType","masterId",fields)
        SELECT ${connection.id}::uuid,'library',lpad(n::text,6,'0'),'CPLAsset','master',
        '{"masterRef":{"value":{"recordName":"master"}}}'::jsonb FROM generate_series(1,${SCALE_ITEMS}) n`.execute(
        transaction,
      );
      // A batch must stay bounded when the planner chooses a hash/merge join too.
      await sql`SET LOCAL enable_nestloop = off`.execute(transaction);
      captured.length = 0;
      expect(await repository.materialize(connection, 'library', library, transaction)).toBe(false);
      const query = captured.find(({ sql }) => sql.includes('AS "recordName"'))!;
      const explained = await transaction.executeQuery<{ 'QUERY PLAN': [{ Plan: PlanNode }] }>(
        CompiledQuery.raw(`EXPLAIN (ANALYZE, FORMAT JSON) ${query.sql}`, [...query.parameters]),
      );
      const joins = nodes(explained.rows[0]['QUERY PLAN'][0].Plan).filter((node) => node['Node Type'].endsWith('Join'));
      expect(joins.length).toBeGreaterThan(0);
      for (const join of joins) {
        expect(join['Actual Rows']).toBeLessThanOrEqual(100);
      }
    });
    expect(await repository.counts(connection.id)).toMatchObject({ logicalAssets: 100, resources: 100 });
    expect(await repository.checkpoint(connection.id, 'materialize:library')).toMatchObject({
      cursor: '000100',
      complete: false,
    });
    expect(await repository.materialize(connection, 'library', library)).toBe(false);
    expect(await repository.counts(connection.id)).toMatchObject({ logicalAssets: 200, resources: 200 });
  }, 60_000);
  it('takes a photo the change feed reports in Recently Deleted as gone from iCloud', async () => {
    await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, true);
    await repository.materialize(connection, 'library', library);
    const trashed = { ...asset, fields: { ...asset.fields, isDeleted: field(1) } };
    await repository.savePage(connection.id, 'changes:library', 'library', [trashed], 'token', true);
    const { rows } = await sql<{ current: string; gone: string }>`SELECT source->>'current' AS current,
      source->>'sourceDisappeared' AS gone FROM public.icloud_resource`.execute(db);
    expect(rows).toEqual([{ current: 'false', gone: 'true' }]);
    expect(await repository.claim(connection.id, 1000)).toBeUndefined();
  });

  it('refreshes only the affected library without consuming cursor recovery attempts', async () => {
    await repository.startRun(connection);
    await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, true);
    await repository.materialize(connection, 'library', library);
    const resource = (await repository.claim(connection.id, 1000))!;
    await repository.savePage(connection.id, 'changes:other', 'other', [], { token: 'keep' }, true);
    await repository.savePage(connection.id, 'changes:library', 'library', [], { token: 'here' }, true);
    await repository.savePage(connection.id, 'albums:library', 'library', [], null, true);
    await repository.refreshResource(resource);
    // the listing stays and the change feed is read on from its token: one edited photo lists nothing again
    expect(await repository.checkpoint(connection.id, 'assets:library')).toMatchObject({ complete: true });
    expect(await repository.checkpoint(connection.id, 'changes:library')).toMatchObject({
      cursor: { token: 'here' },
      complete: false,
    });
    expect(await repository.checkpoint(connection.id, 'materialize:library')).toBeUndefined();
    expect(await repository.checkpoint(connection.id, 'changes:other')).toMatchObject({ cursor: { token: 'keep' } });
    expect(await repository.checkpoint(connection.id, 'albums:library')).toBeDefined();
    expect(await repository.get(connection.id)).toMatchObject({ state: 'connected', lastError: 'resource_changed' });
    const { rows } = await sql<{ counts: Record<string, number> }>`SELECT counts FROM public.icloud_run`.execute(db);
    expect(rows[0].counts.cursorResets).toBeUndefined();
  });
  it.each(['retry', 'rescan'])(
    'explicit %s resets both budgets and relation review while preserving committed outbox',
    async (action) => {
      await repository.startRun(connection);
      await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, true);
      await repository.materialize(connection, 'library', library);
      const resource = (await repository.claim(connection.id, 1000))!;
      const jobs = [{ name: 'asset-generate-thumbnails', data: { id: randomUUID() } }];
      await sql`UPDATE public.icloud_run SET counts='{"cursorResets":3,"transportAttempts":8}'::jsonb`.execute(db);
      await sql`UPDATE public.icloud_resource SET status='committed',attempts=7,"pendingJobs"=${jobs}::jsonb,
      source=source || '{"_sync":{"relations":{"status":"needs-review","signature":"old"}}}'::jsonb`.execute(db);
      await repository.finish(resource, 'committed', 'icloud_transfer_failed');
      expect(await repository.get(connection.id)).toMatchObject({
        state: 'error',
        lastError: 'icloud_finalization_failed',
      });
      expect(await repository.resource(resource.id)).toMatchObject({
        status: 'committed',
        attempts: 8,
        pendingJobs: jobs,
      });
      if (action === 'retry') {
        await repository.retryFailures(connection.id);
      } else {
        await repository.resetInventory(connection.id);
      }
      const saved = (await repository.resource(resource.id))!;
      expect(saved).toMatchObject({ status: 'committed', attempts: 0, pendingJobs: jobs });
      expect(saved.source).toHaveProperty('_sync.relations.status', 'needs-review');
      expect(saved.source).not.toHaveProperty('_sync.relations.signature');
      const { rows } = await sql<{ counts: Record<string, number> }>`SELECT counts FROM public.icloud_run`.execute(db);
      expect(rows[0].counts).toEqual({});
    },
  );

  it('claims a batch under one lock and skips head-of-line items that exceed remaining staging budget', async () => {
    await repository.update(connection.id, connection.ownerId, {
      config: ICloudConfigSchema.parse({ concurrency: 4 }),
    });
    const makePair = (id: string, size: number) => [
      {
        recordName: `master-${id}`,
        recordType: 'CPLMaster',
        fields: {
          filenameEnc: { value: `${id}.JPG`, type: 'STRING' },
          itemType: field('public.jpeg'),
          resOriginalRes: field({
            size,
            fileChecksum: `checksum-${id}`,
            downloadURL: 'https://secret.invalid/?token=secret',
          }),
        },
      },
      {
        recordName: `asset-${id}`,
        recordType: 'CPLAsset',
        fields: { masterRef: field({ recordName: `master-${id}` }) },
      },
    ];
    // 100 bytes + 950 bytes + 100 bytes + 100 bytes under a 1000-byte staging cap:
    // the 950-byte item does not fit after the first 100-byte item (1050 > 1000), so claimBatch skips it
    // and claims the smaller items behind it in the same call.
    await repository.savePage(
      connection.id,
      'assets:library',
      'library',
      [...makePair('1', 100), ...makePair('2', 950), ...makePair('3', 100), ...makePair('4', 100)],
      null,
      true,
    );
    await repository.materialize(connection, 'library', library);
    // Stagger createdAt so the queue order is deterministic (all rows materialized in one transaction share now()).
    for (const [index, sourceAssetId] of ['asset-1', 'asset-2', 'asset-3', 'asset-4'].entries()) {
      await sql`UPDATE public.icloud_resource
        SET "createdAt" = timestamp with time zone '2026-01-01T00:00:00Z' + make_interval(secs => ${index})
        WHERE "connectionId" = ${connection.id}::uuid AND "sourceAssetId" = ${sourceAssetId}`.execute(db);
    }
    // FL-2202: while this connection is busy (a sign-in, a listing), its claim waits without the lock every account shares
    let waiting!: ReturnType<typeof repository.claimBatch>;
    await db.transaction().execute(async (tx) => {
      await sql`SELECT id FROM public.icloud_connection WHERE id=${connection.id}::uuid FOR UPDATE`.execute(tx);
      waiting = repository.claimBatch(connection.id, 1000, 4);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const { rows } = await sql<{ free: boolean }>`
        SELECT pg_try_advisory_xact_lock(hashtextextended('icloud-staging-reservations',0)) AS free`.execute(tx);
      expect(rows[0].free).toBe(true);
    });
    const batch = await waiting;
    expect(batch.map((item) => item.sourceAssetId)).toEqual(['asset-1', 'asset-3', 'asset-4']);
    // After the small items finish, the 950-byte item fits and can be claimed.
    for (const item of batch) {
      await repository.finish(item, 'finalized');
    }
    const next = await repository.claimBatch(connection.id, 1000, 4);
    expect(next.map((item) => item.sourceAssetId)).toEqual(['asset-2']);
  });

  it('caps simultaneous 1 GiB+ downloads to 2 per connection while letting smaller items fill remaining slots', async () => {
    const GiB = 1024 ** 3;
    await repository.update(connection.id, connection.ownerId, {
      config: ICloudConfigSchema.parse({ concurrency: 5, stagingBytes: 100 * GiB }),
    });
    const makePair = (id: string, size: number) => [
      {
        recordName: `master-${id}`,
        recordType: 'CPLMaster',
        fields: {
          filenameEnc: { value: `${id}.MOV`, type: 'STRING' },
          itemType: field('com.apple.quicktime-movie'),
          resOriginalRes: field({
            size,
            fileChecksum: `checksum-${id}`,
            downloadURL: 'https://secret.invalid/?token=secret',
          }),
        },
      },
      {
        recordName: `asset-${id}`,
        recordType: 'CPLAsset',
        fields: { masterRef: field({ recordName: `master-${id}` }) },
      },
    ];
    await repository.savePage(
      connection.id,
      'assets:library',
      'library',
      [
        ...makePair('big-1', 10 * GiB),
        ...makePair('big-2', 20 * GiB),
        ...makePair('big-3', 30 * GiB),
        ...makePair('small-1', 1000),
      ],
      null,
      true,
    );
    await repository.materialize(connection, 'library', library);
    for (const [index, sourceAssetId] of ['asset-big-1', 'asset-big-2', 'asset-big-3', 'asset-small-1'].entries()) {
      await sql`UPDATE public.icloud_resource
        SET "createdAt" = timestamp with time zone '2026-01-01T00:00:00Z' + make_interval(secs => ${index})
        WHERE "connectionId" = ${connection.id}::uuid AND "sourceAssetId" = ${sourceAssetId}`.execute(db);
    }
    const batch = await repository.claimBatch(connection.id, 100 * GiB, 5);
    expect(batch.map((item) => item.sourceAssetId)).toEqual(['asset-big-1', 'asset-big-2', 'asset-small-1']);
    // Third large video waits until one of the two active large videos finishes.
    expect(await repository.claimBatch(connection.id, 100 * GiB, 5)).toEqual([]);
    await repository.finish(batch[0], 'finalized');
    const next = await repository.claimBatch(connection.id, 100 * GiB, 5);
    expect(next.map((item) => item.sourceAssetId)).toEqual(['asset-big-3']);
  });

  it('fills remaining slots with smaller photos even when more than a full candidate window of large videos sits ahead of them', async () => {
    const GiB = 1024 ** 3;
    await repository.update(connection.id, connection.ownerId, {
      config: ICloudConfigSchema.parse({ concurrency: 5, stagingBytes: 100 * GiB }),
    });
    const records: Record<string, unknown>[] = [];
    const assetIds: string[] = [];
    for (let index = 0; index < 60; index++) {
      const id = `vid-${String(index).padStart(2, '0')}`;
      records.push(
        {
          recordName: `master-${id}`,
          recordType: 'CPLMaster',
          fields: {
            filenameEnc: { value: `${id}.MOV`, type: 'STRING' },
            itemType: field('com.apple.quicktime-movie'),
            resOriginalRes: field({
              size: 10 * GiB,
              fileChecksum: `checksum-${id}`,
              downloadURL: 'https://secret.invalid/?token=secret',
            }),
          },
        },
        {
          recordName: `asset-${id}`,
          recordType: 'CPLAsset',
          fields: { masterRef: field({ recordName: `master-${id}` }) },
        },
      );
      assetIds.push(`asset-${id}`);
    }
    for (let index = 0; index < 3; index++) {
      const id = `photo-${index}`;
      records.push(
        {
          recordName: `master-${id}`,
          recordType: 'CPLMaster',
          fields: {
            filenameEnc: { value: `${id}.JPG`, type: 'STRING' },
            itemType: field('public.jpeg'),
            resOriginalRes: field({
              size: 1000,
              fileChecksum: `checksum-${id}`,
              downloadURL: 'https://secret.invalid/?token=secret',
            }),
          },
        },
        {
          recordName: `asset-${id}`,
          recordType: 'CPLAsset',
          fields: { masterRef: field({ recordName: `master-${id}` }) },
        },
      );
      assetIds.push(`asset-${id}`);
    }
    await repository.savePage(connection.id, 'assets:library', 'library', records as never, null, true);
    await repository.materialize(connection, 'library', library);
    for (const [index, sourceAssetId] of assetIds.entries()) {
      await sql`UPDATE public.icloud_resource
        SET "createdAt" = timestamp with time zone '2026-01-01T00:00:00Z' + make_interval(secs => ${index})
        WHERE "connectionId" = ${connection.id}::uuid AND "sourceAssetId" = ${sourceAssetId}`.execute(db);
    }
    const batch = await repository.claimBatch(connection.id, 100 * GiB, 5);
    expect(batch.map((item) => item.sourceAssetId)).toEqual([
      'asset-vid-00',
      'asset-vid-01',
      'asset-photo-0',
      'asset-photo-1',
      'asset-photo-2',
    ]);
  });

  it('exempts 10 GB+ videos from the staging byte limit without blocking smaller items, and requeues prior staging_resource_too_large failures on run start', async () => {
    const GiB = 1024 ** 3;
    vi.stubEnv('FRAMELEAF_ICLOUD_MAX_STAGING_BYTES', String(20 * GiB));
    await repository.update(connection.id, connection.ownerId, {
      config: ICloudConfigSchema.parse({ concurrency: 4, stagingBytes: 5 * GiB }),
    });
    const makePair = (id: string, size: number) => [
      {
        recordName: `master-${id}`,
        recordType: 'CPLMaster',
        fields: {
          filenameEnc: { value: `${id}.MOV`, type: 'STRING' },
          itemType: field('com.apple.quicktime-movie'),
          resOriginalRes: field({
            size,
            fileChecksum: `checksum-${id}`,
            downloadURL: 'https://secret.invalid/?token=secret',
          }),
        },
      },
      {
        recordName: `asset-${id}`,
        recordType: 'CPLAsset',
        fields: { masterRef: field({ recordName: `master-${id}` }) },
      },
    ];
    await repository.savePage(
      connection.id,
      'assets:library',
      'library',
      [...makePair('fifty-gb', 50 * GiB), ...makePair('huge-250gb', 250 * GiB), ...makePair('small', 1000)],
      null,
      true,
    );
    await repository.materialize(connection, 'library', library);
    for (const [index, sourceAssetId] of ['asset-fifty-gb', 'asset-huge-250gb', 'asset-small'].entries()) {
      await sql`UPDATE public.icloud_resource
        SET "createdAt" = timestamp with time zone '2026-01-01T00:00:00Z' + make_interval(secs => ${index})
        WHERE "connectionId" = ${connection.id}::uuid AND "sourceAssetId" = ${sourceAssetId}`.execute(db);
    }
    // Both 10 GB+ videos (up to the 2-large-video concurrency cap) AND the small photo claim together
    // even though 50 GiB + 250 GiB far exceed the 5 GiB connection budget and 20 GiB global cap.
    const batch = await repository.claimBatch(connection.id, 5 * GiB, 4);
    expect(batch.map((item) => item.sourceAssetId)).toEqual(['asset-fifty-gb', 'asset-huge-250gb', 'asset-small']);

    // A previously failed 50 GiB item with staging_resource_too_large is automatically requeued on startRun.
    await repository.finish(batch[0], 'failed', 'staging_resource_too_large');
    await repository.startRun(connection);
    expect(await repository.resource(batch[0].id)).toMatchObject({ status: 'pending', lastError: null, attempts: 0 });
  });

  it('ignores non-photo CloudKit record types on the change feed and updates existing tombstones without inserting new rows', async () => {
    await repository.savePage(connection.id, 'assets:library', 'library', [asset, master], null, true);
    await repository.materialize(connection, 'library', library);
    await repository.savePage(
      connection.id,
      'changes:library',
      'library',
      [
        { recordName: 'face-1', recordType: 'CPLFaceCrop', fields: {} },
        { recordName: 'memory-1', recordType: 'CPLMemory', fields: {} },
        { recordName: 'unknown-deleted', deleted: true },
        { recordName: 'asset', deleted: true, recordChangeTag: 'rev-del' },
      ],
      'token-1',
      true,
    );
    const { rows } = await sql<{ recordId: string; recordType: string; deleted: boolean; revision: string | null }>`
      SELECT "recordId", "recordType", deleted, revision FROM public.icloud_record
      WHERE "connectionId" = ${connection.id}::uuid ORDER BY "recordId"`.execute(db);
    expect(rows).toEqual([
      { recordId: 'asset', recordType: 'CPLAsset', deleted: true, revision: 'rev-del' },
      { recordId: 'master', recordType: 'CPLMaster', deleted: false, revision: null },
    ]);
  });
});
