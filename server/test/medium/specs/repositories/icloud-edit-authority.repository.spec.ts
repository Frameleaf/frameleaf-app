import { Kysely, sql } from 'kysely';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { ICloudIdentityController } from 'src/controllers/icloud-identity.controller.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { ICloudEditBaselineSchema, ICloudEditSuccessorSchema } from 'src/dtos/icloud-identity.dto.js';
import { ICloudConfigSchema } from 'src/dtos/icloud-sync.dto.js';
import {
  AssetLockReason,
  AssetStatus,
  AssetType,
  AssetVisibility,
  ChecksumAlgorithm,
  DatabaseLock,
  MediaOperationDestination,
  MediaOperationKind,
  Permission,
  SharedLinkType,
} from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { ApiKeyRepository } from 'src/repositories/api-key.repository.js';
import {
  type AssetLocalEffectBundle,
  AssetLocalEffectRepository,
} from 'src/repositories/asset-local-effect.repository.js';
import {
  AssetUploadResource,
  AssetUploadResourceRepository,
} from 'src/repositories/asset-upload-resource.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { BackupDeviceRepository } from 'src/repositories/backup-device.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { currentAuth } from 'src/repositories/icloud-audit.repository.js';
import { ICloudEditAuthorityRepository } from 'src/repositories/icloud-edit-authority.repository.js';
import { ICloudIdentityRepository } from 'src/repositories/icloud-identity.repository.js';
import { ICloudRelationsRepository } from 'src/repositories/icloud-relations.repository.js';
import { ICloudScheduledStagingRepository } from 'src/repositories/icloud-scheduled-staging.repository.js';
import { ICloudResource, ICloudSyncRepository } from 'src/repositories/icloud-sync.repository.js';
import { ICloudTransportRepository } from 'src/repositories/icloud-transport.repository.js';
import { IntegrityRepository } from 'src/repositories/integrity.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { MediaRecoveryRepository } from 'src/repositories/media-recovery.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { SharedLinkRepository } from 'src/repositories/shared-link.repository.js';
import { StackRepository } from 'src/repositories/stack.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { StudioProjectRepository } from 'src/repositories/studio-project.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TrashRepository } from 'src/repositories/trash.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { AuthService } from 'src/services/auth.service.js';
import { ICloudAuditService } from 'src/services/icloud-audit.service.js';
import { ICloudIdentityService } from 'src/services/icloud-identity.service.js';
import { ICloudRelationsService } from 'src/services/icloud-relations.service.js';
import { MediaIntegrityService } from 'src/services/media-integrity.service.js';
import { StudioResourceService } from 'src/services/studio-resource.service.js';
import { StudioRevocationService } from 'src/services/studio-revocation.service.js';
import { initializeEffectiveConfig, readConfig, updateConfig, withEffectiveConfigWrite } from 'src/utils/config.js';
import { StudioDestination } from 'src/utils/studio-resources.js';
import { TrashReviewAction } from 'src/utils/trash-review.js';
import { canonicalTestContext, expectCanonicalTables } from 'test/fixtures/canonical-database.js';
import { newMediumService } from 'test/medium.factory.js';
import { controllerSetup, getKyselyDB } from 'test/utils.js';

const ITEM = '32A01DD9-75DF-41B2-8773-80C153D73A5A';
const identifier = `${ITEM}:001:AQohY6yKZR0+tXlMi9FUQ82zySGo`;
const digest = (value: string) => createHash('sha256').update(value).digest();

/** Canonical migration clone + actual repository transactions. Starts at the separately verified-byte boundary. */
describe('administrative iCloud edit authority', () => {
  let db: Kysely<DB>;
  let edits: ICloudEditAuthorityRepository;
  let identities: ICloudIdentityRepository;
  let uploads: AssetUploadResourceRepository;
  beforeAll(async () => {
    db = await getKyselyDB();
    await initializeEffectiveConfig({
      configRepo: new ConfigRepository(),
      metadataRepo: new SystemMetadataRepository(db),
      logger: LoggingRepository.create(),
    });
    await expectCanonicalTables(db, [
      'icloud_edit_authority',
      'icloud_edit_version',
      'icloud_edit_alias',
      'icloud_edit_decision',
    ]);
    edits = new ICloudEditAuthorityRepository(db);
    identities = new ICloudIdentityRepository(db);
    uploads = new AssetUploadResourceRepository(db);
  });
  afterAll(async () => {
    await db.destroy();
  });

  async function fixture() {
    const ctx = canonicalTestContext(db);
    const { user } = await ctx.newUser();
    const { session } = await ctx.newSession({ userId: user.id });
    const auth = { user, session: { ...session, hasElevatedPermission: false } } as AuthDto;
    const deviceKey = randomUUID();
    await new BackupDeviceRepository(db).register(user.id, {
      deviceKey,
      displayName: 'fixture',
      model: 'fixture',
      platform: 'fixture',
      appVersion: '1',
      pendingCount: 0,
      lastSuccessfulBackupAt: null,
    });
    const sha256 = digest(randomUUID());
    const { asset } = await ctx.newAsset({
      ownerId: user.id,
      checksum: sha256,
      checksumAlgorithm: ChecksumAlgorithm.sha256File,
    });
    await identities.recordDevice({
      ownerId: user.id,
      assetId: asset.id,
      parsed: { cplAssetRecordName: ITEM, cplMasterRecordName: 'AQohY6yKZR0+tXlMi9FUQ82zySGo' },
      cloudIdentifier: identifier,
      role: 'original',
      editVersion: '',
      sha256,
      claimId: null,
      deviceKey,
      metadata: {},
    });
    const receipt = await sql<{
      id: string;
    }>`SELECT id FROM public.icloud_source_identity WHERE "ownerId"=${user.id}::uuid AND "assetId"=${asset.id}::uuid`.execute(
      db,
    );
    const baseline = ICloudEditBaselineSchema.parse({
      requestId: randomUUID(),
      expectedGeneration: 0,
      receiptId: receipt.rows[0].id,
      holder: { kind: 'device', id: deviceKey },
      sourceIncarnation: randomUUID(),
      nativeVersion: 'original-baseline',
    });
    const authority = await edits.baseline(auth, baseline);
    const [claim] = await identities.claim(user.id, [ITEM], `device:${deviceKey}`, 600);
    return { ctx, user, auth, deviceKey, asset, baseline, authority, claim };
  }
  it('discovers actual receipt facts separately from administrative authority without extending elevation', async () => {
    const f = await fixture();
    const snapshot = await edits.discover(f.auth, f.asset.id);
    expect(snapshot.complete).toBe(true);
    expect(snapshot.items).toHaveLength(1);
    expect(snapshot.items[0].receipts).toEqual([
      expect.objectContaining({
        receiptId: f.baseline.receiptId,
        assetId: f.asset.id,
        sha256: f.asset.checksum.toString('hex'),
        role: 'original',
        nativeVersion: '',
        suggestedAdministrativeLabel: 'administrative-original',
      }),
    ]);
    expect(snapshot.items[0].authority).toEqual(
      expect.objectContaining({
        evidenceType: 'administrative',
        generation: f.authority.generation,
        versionId: f.authority.versionId,
      }),
    );
    await expect(edits.discover({ ...f.auth, session: undefined }, f.asset.id)).rejects.toThrow(
      'edit_owner_session_required',
    );
    await db.updateTable('asset').set({ status: AssetStatus.Trashed }).where('id', '=', f.asset.id).execute();
    await expect(edits.discover(f.auth, f.asset.id)).rejects.toThrow('edit_evidence_unavailable');
  });
  it.each(['keep', 'supersede'] as const)(
    'C2 explicit original-revert %s uses actual authenticated HTTP discovery and strict policy intent',
    async (retention) => {
      const f = await fixture(),
        row = await resource(f, 'before-original-revert');
      await edits.successor(f.auth, decision(f, row));
      const prior = await publish(row);
      const authService = newMediumService(AuthService, {
        database: db,
        // the sign-in rule reads the server's settings on every session request
        real: [
          CryptoRepository,
          SessionRepository,
          UserRepository,
          ApiKeyRepository,
          SharedLinkRepository,
          ConfigRepository,
          SystemMetadataRepository,
        ],
        mock: [LoggingRepository],
      }).sut;
      const relations = new ICloudRelationsService(new ICloudRelationsRepository(db), {
        emit: async () => {},
      } as unknown as EventRepository);
      const identityService = new ICloudIdentityService(
        identities,
        new IntegrityRepository(db),
        LoggingRepository.create(),
        relations,
      );
      const http = await controllerSetup(ICloudIdentityController, [
        { provide: ICloudIdentityService, useValue: identityService },
        { provide: ICloudAuditService, useValue: {} },
        { provide: AuthService, useValue: authService },
      ]);
      try {
        const token = f.auth.session!.id;
        const found = await request(http.getHttpServer())
          .get('/icloud-sync/edits/evidence')
          .set('Authorization', 'Bearer ' + token)
          .query({ assetId: f.asset.id })
          .expect(200);
        expect(found.headers['cache-control']).toBe('private, no-store');
        const publicationId = found.body.items[0].authority.currentPublicationId;
        expect(publicationId).toBeDefined();
        const body = {
          ...f.baseline,
          requestId: randomUUID(),
          expectedGeneration: f.authority.generation,
          nativeVersion: 'explicit-local-original-revert',
          intent: { kind: 'original-revert', expectedPublicationId: publicationId, retention },
        };
        await request(http.getHttpServer()).post('/icloud-sync/edits/baseline').send(body).expect(401);
        await request(http.getHttpServer())
          .post('/icloud-sync/edits/baseline')
          .set('Authorization', 'Bearer ' + token)
          .send({ ...body, intent: { ...body.intent, providerRevision: 1 } })
          .expect(400);
        await request(http.getHttpServer())
          .post('/icloud-sync/edits/baseline')
          .set('Authorization', 'Bearer ' + token)
          .send({ ...body, requestId: randomUUID(), intent: { ...body.intent, expectedPublicationId: randomUUID() } })
          .expect(409);
        const result = await request(http.getHttpServer())
          .post('/icloud-sync/edits/baseline')
          .set('Authorization', 'Bearer ' + token)
          .send(body)
          .expect(200);
        expect(result.body.versionId).toBe(f.authority.versionId);
        expect(result.body.evidenceType).toBe('administrative');
        await request(http.getHttpServer())
          .post('/icloud-sync/edits/baseline')
          .set('Authorization', 'Bearer ' + token)
          .send(body)
          .expect(200, result.body);
        const asset = await db
          .selectFrom('asset')
          .select('stackId')
          .where('id', '=', prior.resultAssetId!)
          .executeTakeFirstOrThrow();
        expect(
          (
            await db
              .selectFrom('stack')
              .select('primaryAssetId')
              .where('id', '=', asset.stackId!)
              .executeTakeFirstOrThrow()
          ).primaryAssetId,
        ).toBe(f.asset.id);
        expect(
          await db.selectFrom('asset_local_effect').select('effectId').where('ownerId', '=', f.user.id).execute(),
        ).toHaveLength(2);
        expect(
          (
            await db
              .selectFrom('asset')
              .select('status')
              .where('id', '=', prior.resultAssetId!)
              .executeTakeFirstOrThrow()
          ).status,
        ).toBe(retention === 'supersede' ? AssetStatus.Trashed : AssetStatus.Active);
        expect(JSON.stringify(result.body)).not.toMatch(/"(?:originalPath|metadata|token|fileName)"\s*:/);
      } finally {
        await http.close();
      }
    },
  );
  it.each([
    ['pin-expiry', 'keep'],
    ['locked', 'keep'],
    ['pin-expiry', 'supersede'],
    ['locked', 'supersede'],
  ] as const)(
    'C2 original-revert refuses after %s for %s during sorted asset wait and rolls back the whole policy',
    async (change, retention) => {
      const f = await fixture(),
        row = await resource(f, 'before-revert-wait');
      const accepted = await edits.successor(f.auth, decision(f, row)),
        published = await publish(row);
      const policy = (await edits.discover(f.auth, f.asset.id)).items[0].authority!.currentPublicationId!;
      if (change === 'pin-expiry') await new AssetRepository(db).lock([f.asset.id], AssetLockReason.Marked, f.user.id);
      let blockerPid = 0;
      const entered = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      const blocker = db.connection().execute((connection) =>
        connection.transaction().execute(async (tx) => {
          const original = await tx
            .selectFrom('asset')
            .select('stackId')
            .where('id', '=', f.asset.id)
            .executeTakeFirstOrThrow();
          await tx
            .selectFrom('asset')
            .select('id')
            .where('stackId', '=', original.stackId!)
            .orderBy('id')
            .forUpdate()
            .execute();
          blockerPid = (await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(tx)).rows[0].pid;
          entered.resolve();
          await release.promise;
          if (change === 'locked')
            await new AssetRepository(db).lock([f.asset.id], AssetLockReason.Marked, f.user.id, tx);
        }),
      );
      await entered.promise;
      if (change === 'pin-expiry')
        await sql`UPDATE session SET "pinExpiresAt"=clock_timestamp()+interval '2 seconds' WHERE id=${f.auth.session!.id}::uuid`.execute(
          db,
        );
      else if (change === 'locked')
        await sql`UPDATE session SET "pinExpiresAt"=NULL WHERE id=${f.auth.session!.id}::uuid`.execute(db);
      const requestBody = ICloudEditBaselineSchema.parse({
        ...f.baseline,
        requestId: randomUUID(),
        expectedGeneration: f.authority.generation,
        nativeVersion: 'explicit-revert-wait',
        intent: { kind: 'original-revert', expectedPublicationId: policy, retention },
      });
      const pending = edits
        .baseline(f.auth, requestBody)
        .then(() => ({ success: true, error: undefined }))
        .catch((error) => ({ success: false, error }));
      try {
        await expect
          .poll(
            async () => {
              const { rows } = await sql<{
                waiting: boolean;
              }>`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE ${blockerPid}=ANY(pg_blocking_pids(pid))) AS waiting`.execute(
                db,
              );
              return rows[0].waiting;
            },
            { timeout: 4000, interval: 25 },
          )
          .toBe(true);
        if (change === 'pin-expiry') {
          await expect
            .poll(
              async () => {
                const { rows } = await sql<{
                  expired: boolean;
                }>`SELECT "pinExpiresAt"<clock_timestamp() AS expired FROM session WHERE id=${f.auth.session!.id}::uuid`.execute(
                  db,
                );
                return rows[0].expired;
              },
              { timeout: 4000, interval: 25 },
            )
            .toBe(true);
        }
      } finally {
        release.resolve();
        await blocker;
      }
      const result = await pending;
      expect(result.success).toBe(false);
      expect(result.error.message).toBe('edit_evidence_unavailable');
      const authority = await db
        .selectFrom('icloud_edit_authority')
        .selectAll()
        .where('ownerId', '=', f.user.id)
        .where('item', '=', ITEM)
        .executeTakeFirstOrThrow();
      expect(authority.generation).toBe(f.authority.generation);
      expect(authority.currentVersionId).toBe(accepted.versionId);
      const current = await db
        .selectFrom('asset')
        .select('stackId')
        .where('id', '=', published.resultAssetId!)
        .executeTakeFirstOrThrow();
      expect(
        (
          await db
            .selectFrom('stack')
            .select('primaryAssetId')
            .where('id', '=', current.stackId!)
            .executeTakeFirstOrThrow()
        ).primaryAssetId,
      ).toBe(published.resultAssetId);
      expect(
        await db.selectFrom('icloud_edit_decision').select('id').where('id', '=', requestBody.requestId).execute(),
      ).toHaveLength(0);
      expect(
        await db.selectFrom('asset_local_effect').select('effectId').where('ownerId', '=', f.user.id).execute(),
      ).toHaveLength(1);
    },
  );
  it('refuses oversized discovery instead of returning a silently truncated receipt set', async () => {
    const f = await fixture();
    for (let count = 0; count < 100; count++) {
      const item = randomUUID().toUpperCase();
      await identities.recordDevice({
        ownerId: f.user.id,
        assetId: f.asset.id,
        parsed: { cplAssetRecordName: item, cplMasterRecordName: 'AQohY6yKZR0+tXlMi9FUQ82zySGo' },
        cloudIdentifier: item + ':001:AQohY6yKZR0+tXlMi9FUQ82zySGo',
        role: 'original',
        editVersion: '',
        sha256: f.asset.checksum,
        claimId: null,
        deviceKey: f.deviceKey,
        metadata: {},
      });
    }
    await expect(edits.discover(f.auth, f.asset.id)).rejects.toThrow('edit_evidence_too_large');
  });
  async function resource(
    f: Awaited<ReturnType<typeof fixture>>,
    token: string,
    checksum: Buffer = digest(randomUUID()),
  ) {
    const row = await uploads.create(randomUUID(), f.user.id, {
      checksum,
      contentType: 'image/jpeg',
      size: 4,
      metadata: {
        filename: 'render.jpg',
        fileCreatedAt: new Date(),
        fileModifiedAt: new Date(),
        sourceIdentity: {
          kind: 'icloud',
          cloudIdentifier: identifier,
          role: 'edit-render',
          editVersion: token,
          deviceKey: f.deviceKey,
          claimId: f.claim.id,
        },
      },
    });
    // The real PG writer tests begin at the durable verification boundary, as the existing live-photo suite.
    return db
      .updateTable('asset_upload_resource')
      .set({
        state: 'verified',
        offset: 4,
        verifiedChecksum: checksum,
        legacyChecksum: Buffer.alloc(20, 7),
        finalPath: `/private/${row.id}/render.jpg`,
      })
      .where('id', '=', row.id)
      .returningAll()
      .executeTakeFirstOrThrow();
  }
  const prepared = (row: AssetUploadResource, originalFileName = 'render.jpg', type = AssetType.Image) => ({
    asset: {
      ownerId: row.ownerId!,
      libraryId: null,
      checksum: row.verifiedChecksum!,
      checksumAlgorithm: ChecksumAlgorithm.sha256File,
      originalPath: row.finalPath!,
      originalFileName,
      type,
      fileCreatedAt: new Date(),
      fileModifiedAt: new Date(),
      localDateTime: new Date(),
      visibility: AssetVisibility.Timeline,
    },
    lock: undefined,
  });
  const publish = (row: AssetUploadResource) =>
    uploads.locked(row.id, row.ownerId!, (tx, current) =>
      // The real finalize path settles an already committed resource without publishing again.
      current.state === 'published' ? Promise.resolve(current) : uploads.publish(tx, current, prepared(current)),
    );
  const decision = (
    f: Awaited<ReturnType<typeof fixture>>,
    row: AssetUploadResource,
    expectedVersionId = f.authority.versionId,
    policy: 'keep' | 'supersede' = 'keep',
    expectedPublicationId?: string | null,
  ) =>
    ICloudEditSuccessorSchema.parse({
      requestId: randomUUID(),
      expectedGeneration: f.authority.generation,
      expectedVersionId,
      channel: 'device',
      resourceId: row.id,
      policy,
      ...(expectedPublicationId !== undefined && { expectedPublicationId }),
    });

  it.each(['keep', 'supersede'] as const)(
    'serves real authenticated HTTP discovery and both %s decisions with strict serialization and live PG fences',
    async (policy) => {
      const f = await fixture(),
        row = await resource(f, 'http-token');
      const authService = newMediumService(AuthService, {
        database: db,
        // the sign-in rule reads the server's settings on every session request
        real: [
          CryptoRepository,
          SessionRepository,
          UserRepository,
          ApiKeyRepository,
          SharedLinkRepository,
          ConfigRepository,
          SystemMetadataRepository,
        ],
        mock: [LoggingRepository],
      }).sut;
      const relations = new ICloudRelationsService(new ICloudRelationsRepository(db), {
        emit: async () => {},
      } as unknown as EventRepository);
      const identityService = new ICloudIdentityService(
        identities,
        new IntegrityRepository(db),
        LoggingRepository.create(),
        relations,
      );
      const http = await controllerSetup(ICloudIdentityController, [
        { provide: ICloudIdentityService, useValue: identityService },
        { provide: ICloudAuditService, useValue: {} },
        { provide: AuthService, useValue: authService },
      ]);
      try {
        const uri = '/icloud-sync/edits/evidence';
        const unauthenticated = await request(http.getHttpServer()).get(uri).query({ assetId: f.asset.id }).expect(401);
        expect(unauthenticated.headers['cache-control']).toBe('private, no-store');
        await request(http.getHttpServer())
          .get(uri)
          .set('Authorization', 'Bearer invalid')
          .query({ assetId: f.asset.id })
          .expect(401);
        const apiKey = randomUUID();
        await new ApiKeyRepository(db).create({
          name: 'fixture',
          userId: f.user.id,
          key: digest(apiKey),
          permissions: [Permission.All],
        });
        const apiDenied = await request(http.getHttpServer())
          .get(uri)
          .set('x-api-key', apiKey)
          .query({ assetId: f.asset.id })
          .expect(403);
        expect(apiDenied.headers['cache-control']).toBe('private, no-store');
        for (const [path, body] of [
          ['baseline', f.baseline],
          ['successor', decision(f, row)],
        ] as const) {
          await request(http.getHttpServer())
            .post('/icloud-sync/edits/' + path)
            .set('x-api-key', apiKey)
            .send(body)
            .expect(403);
        }
        const shareKey = Buffer.from(randomUUID());
        await db
          .insertInto('shared_link')
          .values({
            userId: f.user.id,
            key: shareKey,
            type: SharedLinkType.Individual,
            allowUpload: true,
            albumId: null,
            description: null,
            expiresAt: null,
            password: null,
            slug: null,
          })
          .execute();
        for (const [path, body] of [
          ['baseline', f.baseline],
          ['successor', decision(f, row)],
        ] as const) {
          await request(http.getHttpServer())
            .post('/icloud-sync/edits/' + path)
            .set('x-frameleaf-share-key', shareKey.toString('base64url'))
            .send(body)
            .expect(403);
        }
        const sharedDenied = await request(http.getHttpServer())
          .get(uri)
          .set('x-frameleaf-share-key', shareKey.toString('base64url'))
          .query({ assetId: f.asset.id })
          .expect(403);
        expect(sharedDenied.headers['cache-control']).toBe('private, no-store');
        const token = f.auth.session!.id;
        const rejected = await request(http.getHttpServer())
          .get(uri)
          .set('Authorization', 'Bearer ' + token)
          .query({ assetId: f.asset.id, includePrivate: true })
          .expect(400);
        expect(rejected.headers['cache-control']).toBe('private, no-store');
        await sql`UPDATE session SET "pinExpiresAt"=clock_timestamp()+interval '2 minutes' WHERE id=${token}::uuid`.execute(
          db,
        );
        const before = await db
          .selectFrom('session')
          .select('pinExpiresAt')
          .where('id', '=', token)
          .executeTakeFirstOrThrow();
        const found = await request(http.getHttpServer())
          .get(uri)
          .set('Authorization', 'Bearer ' + token)
          .query({ assetId: f.asset.id })
          .expect(200);
        expect(found.headers['cache-control']).toBe('private, no-store');
        expect(found.body).toMatchObject({
          complete: true,
          admissionGuaranteed: false,
          items: [expect.objectContaining({ authority: expect.objectContaining({ evidenceType: 'administrative' }) })],
        });
        expect(
          await db.selectFrom('session').select('pinExpiresAt').where('id', '=', token).executeTakeFirst(),
        ).toEqual(before);
        expect(JSON.stringify(found.body)).not.toMatch(/"(?:originalPath|finalPath|metadata|token|fileName)"\s*:/);
        await request(http.getHttpServer())
          .post('/icloud-sync/edits/baseline')
          .set('Authorization', 'Bearer ' + token)
          .send(f.baseline)
          .expect(200, f.authority);
        await request(http.getHttpServer())
          .post('/icloud-sync/edits/successor')
          .set('Authorization', 'Bearer ' + token)
          .send({ ...decision(f, row), providerRevision: 1 })
          .expect(400);
        if (policy === 'supersede')
          await request(http.getHttpServer())
            .post('/icloud-sync/edits/successor')
            .set('Authorization', 'Bearer ' + token)
            .send({ ...decision(f, row), policy })
            .expect(400);
        const body = decision(
          f,
          row,
          f.authority.versionId,
          policy,
          policy === 'supersede' ? found.body.items[0].authority.currentPublicationId : undefined,
        );
        const accepted = await request(http.getHttpServer())
          .post('/icloud-sync/edits/successor')
          .set('Authorization', 'Bearer ' + token)
          .send(body)
          .expect(200);
        expect(accepted.body.evidenceType).toBe('administrative');
        expect((await publish(row)).state).toBe('published');
        await request(http.getHttpServer())
          .post('/icloud-sync/edits/successor')
          .set('Authorization', 'Bearer ' + token)
          .send(body)
          .expect(200, accepted.body);
        await db.deleteFrom('session').where('id', '=', token).execute();
        await request(http.getHttpServer())
          .get(uri)
          .set('Authorization', 'Bearer ' + token)
          .query({ assetId: f.asset.id })
          .expect(401);
      } finally {
        await http.close();
      }
    },
  );
  it('requires an explicit successor decision; opaque unequal tokens never imply chronological order', async () => {
    const f = await fixture();
    const row = await resource(f, 'arbitrary-new-token');
    await expect(publish(row)).rejects.toThrow('edit_successor_decision_required');
    expect((await uploads.get(row.id, f.user.id)).state).toBe('verified');
    const dto = decision(f, row);
    const accepted = await edits.successor(f.auth, dto);
    expect(accepted.evidenceType).toBe('administrative');
    expect(await edits.successor(f.auth, dto)).toEqual(accepted);
    const committed = await publish(row);
    expect(committed.state).toBe('published');
    const authority = await db
      .selectFrom('icloud_edit_authority')
      .selectAll()
      .where('ownerId', '=', f.user.id)
      .executeTakeFirstOrThrow();
    expect(authority.currentVersionId).toBe(accepted.versionId);
    const receipt = await db
      .selectFrom('icloud_edit_decision')
      .selectAll()
      .where('id', '=', dto.requestId)
      .executeTakeFirstOrThrow();
    expect(receipt.assetId).toBe(committed.resultAssetId);
    expect(
      (
        await db
          .selectFrom('asset')
          .select('checksum')
          .where('id', '=', committed.resultAssetId!)
          .executeTakeFirstOrThrow()
      ).checksum,
    ).toEqual(row.verifiedChecksum);
  });
  it.each(['active', 'locked', 'trashed'] as const)(
    'refuses unrelated identical-byte device target %s without accepted binding',
    async (state) => {
      const f = await fixture();
      const row = await resource(f, 'unbound');
      await edits.successor(f.auth, decision(f, row));
      const { asset: unrelated } = await f.ctx.newAsset({
        ownerId: f.user.id,
        checksum: row.verifiedChecksum!,
        checksumAlgorithm: ChecksumAlgorithm.sha256File,
      });
      if (state === 'locked') {
        await sql`INSERT INTO asset_lock ("assetId",reason) VALUES (${unrelated.id}::uuid,'marked')`.execute(db);
      } else if (state === 'trashed') {
        await db
          .updateTable('asset')
          .set({ status: AssetStatus.Trashed, deletedAt: new Date() })
          .where('id', '=', unrelated.id)
          .execute();
      }
      await expect(publish(row)).rejects.toThrow('edit_bound_asset_required');
      expect((await uploads.get(row.id, f.user.id)).resultAssetId).toBeNull();
      expect(
        await db.selectFrom('icloud_edit_version').select('id').where('ownerId', '=', f.user.id).execute(),
      ).toHaveLength(1);
      expect(
        (await db.selectFrom('asset').select('status').where('id', '=', unrelated.id).executeTakeFirstOrThrow()).status,
      ).toBe(state === 'trashed' ? AssetStatus.Trashed : AssetStatus.Active);
    },
  );
  it.each(['locked', 'trashed', 'changed-bytes'] as const)(
    'rechecks accepted existing device target after %s',
    async (state) => {
      const f = await fixture();
      const first = await resource(f, 'same');
      const accepted = await edits.successor(f.auth, decision(f, first));
      const published = await publish(first);
      const next = await resource(f, 'same', first.verifiedChecksum!);
      await edits.successor(f.auth, decision(f, next, accepted.versionId));
      const assetId = published.resultAssetId!;
      if (state === 'locked') {
        await sql`INSERT INTO asset_lock ("assetId",reason) VALUES (${assetId}::uuid,'marked')`.execute(db);
      } else if (state === 'trashed') {
        await db
          .updateTable('asset')
          .set({ status: AssetStatus.Trashed, deletedAt: new Date() })
          .where('id', '=', assetId)
          .execute();
      } else {
        await db
          .updateTable('asset')
          .set({ checksum: digest('changed bytes') })
          .where('id', '=', assetId)
          .execute();
      }
      await expect(publish(next)).rejects.toThrow('edit_evidence_unavailable');
      expect((await uploads.get(next.id, f.user.id)).resultAssetId).toBeNull();
      expect(
        (
          await db
            .selectFrom('icloud_edit_authority')
            .select('currentVersionId')
            .where('ownerId', '=', f.user.id)
            .executeTakeFirstOrThrow()
        ).currentVersionId,
      ).toBe(accepted.versionId);
    },
  );
  it('refuses baseline replay after the same receipt is upserted to different verified bytes', async () => {
    const f = await fixture();
    const changed = digest('changed actual receipt bytes');
    await db.updateTable('asset').set({ checksum: changed }).where('id', '=', f.asset.id).execute();
    await identities.recordDevice({
      ownerId: f.user.id,
      assetId: f.asset.id,
      parsed: { cplAssetRecordName: ITEM, cplMasterRecordName: 'AQohY6yKZR0+tXlMi9FUQ82zySGo' },
      cloudIdentifier: identifier,
      role: 'original',
      editVersion: '',
      sha256: changed,
      claimId: null,
      deviceKey: f.deviceKey,
      metadata: {},
    });
    // Same-ID digest refresh as sync receipt upserts; the receipt itself was produced by the real repository.
    await sql`UPDATE public.icloud_source_identity SET sha256=${changed} WHERE id=${f.baseline.receiptId}::uuid`.execute(
      db,
    );
    expect(
      (
        await sql<{
          id: string;
        }>`SELECT id FROM public.icloud_source_identity WHERE \"ownerId\"=${f.user.id}::uuid`.execute(db)
      ).rows[0].id,
    ).toBe(f.baseline.receiptId);
    await expect(edits.baseline(f.auth, f.baseline)).rejects.toThrow('edit_decision_conflict');
    expect(
      (
        await db
          .selectFrom('icloud_edit_version')
          .select('sha256')
          .where('id', '=', f.authority.versionId)
          .executeTakeFirstOrThrow()
      ).sha256,
    ).toEqual(f.asset.checksum);
  });
  it('refreshes an actual item lease after discovery waits on the final asset fence', async () => {
    const f = await fixture();
    await resource(f, 'lease-wait');
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const blocker = db.connection().execute((connection) =>
      connection.transaction().execute(async (tx) => {
        await tx.selectFrom('asset').select('id').where('id', '=', f.asset.id).forUpdate().execute();
        entered.resolve();
        await release.promise;
      }),
    );
    await entered.promise;
    await identities.renew(f.user.id, [f.claim.id], 'device:' + f.deviceKey, 3);
    const pending = edits.discover(f.auth, f.asset.id);
    try {
      await vi.waitFor(async () => {
        const waits = await sql<{
          count: number;
        }>`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%asset%'`.execute(
          db,
        );
        expect(waits.rows[0].count).toBeGreaterThan(0);
      });
      await vi.waitFor(
        async () => {
          const expiry = await sql<{
            expired: boolean;
          }>`SELECT "expiresAt"<=clock_timestamp() AS expired FROM public.icloud_claim WHERE id=${f.claim.id}::uuid`.execute(
            db,
          );
          expect(expiry.rows[0].expired).toBe(true);
        },
        { timeout: 4000, interval: 25 },
      );
    } finally {
      release.resolve();
      await blocker;
    }
    const snapshot = await pending;
    expect(snapshot.items[0].claims).toEqual([]);
    expect(snapshot.items[0].incoming).toEqual([
      expect.objectContaining({ nativeVersion: 'lease-wait', claimLive: false }),
    ]);
  });
  it.each(['baseline', 'successor', 'discovery'] as const)(
    'refuses %s after PIN expires during the evidence asset lock wait',
    async (kind) => {
      const f = await fixture();
      const row = await resource(f, 'pin-wait');
      await sql`INSERT INTO asset_lock ("assetId",reason) VALUES (${f.asset.id}::uuid,'marked')`.execute(db);
      const entered = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      const blocker = db.connection().execute((connection) =>
        connection.transaction().execute(async (tx) => {
          await tx.selectFrom('asset').select('id').where('id', '=', f.asset.id).forUpdate().execute();
          entered.resolve();
          await release.promise;
        }),
      );
      await entered.promise;
      await sql`UPDATE session SET "pinExpiresAt"=clock_timestamp()+interval '2 seconds' WHERE id=${f.auth.session!.id}::uuid`.execute(
        db,
      );
      const dto =
        kind === 'baseline' ? { ...f.baseline, requestId: randomUUID(), expectedGeneration: 1 } : decision(f, row);
      const pending = (
        kind === 'discovery'
          ? edits.discover(f.auth, f.asset.id)
          : kind === 'baseline'
            ? edits.baseline(f.auth, dto as typeof f.baseline)
            : edits.successor(f.auth, dto as ReturnType<typeof decision>)
      )
        .then(() => {})
        .catch((error: Error) => error);
      try {
        await vi.waitFor(async () => {
          const waits = await sql<{
            count: number;
          }>`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%asset%'`.execute(
            db,
          );
          expect(waits.rows[0].count).toBeGreaterThan(0);
        });
        await vi.waitFor(
          async () => {
            const expired = await sql<{
              expired: boolean;
            }>`SELECT "pinExpiresAt"<=clock_timestamp() AS expired FROM session WHERE id=${f.auth.session!.id}::uuid`.execute(
              db,
            );
            expect(expired.rows[0].expired).toBe(true);
          },
          { timeout: 3000, interval: 25 },
        );
      } finally {
        release.resolve();
        await blocker;
      }
      expect((await pending)?.message).toBe('edit_evidence_unavailable');
      expect(
        await db.selectFrom('icloud_edit_decision').select('id').where('id', '=', dto.requestId).execute(),
      ).toHaveLength(0);
      expect(
        (
          await db
            .selectFrom('icloud_edit_authority')
            .select('generation')
            .where('ownerId', '=', f.user.id)
            .executeTakeFirstOrThrow()
        ).generation,
      ).toBe(1);
    },
  );
  it('refuses first publication after takeover but settles the already committed result', async () => {
    const f = await fixture();
    const first = await resource(f, 'first');
    const firstDecision = decision(f, first);
    const accepted = await edits.successor(f.auth, firstDecision);
    const committed = await publish(first);
    const second = await resource(f, 'second');
    await edits.successor(f.auth, decision(f, second, accepted.versionId));
    await identities.release(f.user.id, [f.claim.id], `device:${f.deviceKey}`);
    const replacement = randomUUID();
    await new BackupDeviceRepository(db).register(f.user.id, {
      deviceKey: replacement,
      displayName: 'replacement',
      model: 'fixture',
      platform: 'fixture',
      appVersion: '1',
      pendingCount: 0,
      lastSuccessfulBackupAt: null,
    });
    const next = await edits.baseline(f.auth, {
      ...f.baseline,
      requestId: randomUUID(),
      expectedGeneration: 1,
      holder: { kind: 'device', id: replacement },
      sourceIncarnation: randomUUID(),
    });
    expect(next.generation).toBe(2);
    expect(await edits.baseline(f.auth, f.baseline)).toEqual(f.authority);
    expect(await edits.successor(f.auth, firstDecision)).toEqual(accepted);
    await expect(publish(second)).rejects.toThrow('edit_owner_stale');
    const token = randomUUID();
    expect(await uploads.claimIngestion(first.id, f.user.id, token)).toBeDefined();
    expect((await uploads.completeIngestion(first.id, f.user.id, token)).ingested).toBe(true);
    expect((await uploads.get(first.id, f.user.id)).resultAssetId).toBe(committed.resultAssetId);
    expect(
      (
        await db
          .selectFrom('icloud_edit_authority')
          .select('currentVersionId')
          .where('ownerId', '=', f.user.id)
          .executeTakeFirstOrThrow()
      ).currentVersionId,
    ).toBe(next.versionId);
  });
  it('preserves committed stack provenance across an explicit administrative rebaseline', async () => {
    const f = await fixture();
    const first = await resource(f, 'first-managed');
    await edits.successor(f.auth, decision(f, first));
    const committed = await publish(first);
    const next = await edits.baseline(f.auth, { ...f.baseline, requestId: randomUUID(), expectedGeneration: 1 });
    const row = await resource(f, 'after-rebaseline');
    const updated = { ...f, authority: next };
    await edits.successor(f.auth, decision(updated, row));
    const current = await publish(row);
    const stack = await db.selectFrom('stack').selectAll().where('ownerId', '=', f.user.id).executeTakeFirstOrThrow();
    expect(stack.primaryAssetId).toBe(current.resultAssetId);
    expect(
      (await db.selectFrom('asset').select('id').where('stackId', '=', stack.id).execute()).map((a) => a.id).sort(),
    ).toEqual([f.asset.id, committed.resultAssetId!, current.resultAssetId!].sort());
    const receipts = await db
      .selectFrom('asset_local_effect')
      .select([sql<string>`sequence::text`.as('sequence'), 'bundle'])
      .where('ownerId', '=', f.user.id)
      .orderBy('sequence')
      .execute();
    expect(receipts.map((r) => r.sequence)).toEqual(['1', '2']);
    expect(receipts[0].bundle.stacks).toEqual([
      {
        stackId: stack.id,
        primaryAssetId: committed.resultAssetId,
        memberAssetIds: [f.asset.id, committed.resultAssetId!].sort(),
      },
    ]);
  });
  it('preserves an intervening manual primary instead of borrowing a prior policy receipt', async () => {
    const f = await fixture(),
      first = await resource(f, 'managed-before-manual');
    const accepted = await edits.successor(f.auth, decision(f, first));
    const committed = await publish(first);
    const stack = await db.selectFrom('stack').selectAll().where('ownerId', '=', f.user.id).executeTakeFirstOrThrow();
    await new StackRepository(db).update(stack.id, { primaryAssetId: f.asset.id }, {}, f.auth);
    const row = await resource(f, 'after-manual');
    await edits.successor(f.auth, decision(f, row, accepted.versionId));
    await expect(publish(row)).rejects.toThrow('edit_manual_stack_conflict');
    expect((await uploads.get(row.id, f.user.id)).state).toBe('verified');
    expect(
      (await db.selectFrom('stack').select('primaryAssetId').where('id', '=', stack.id).executeTakeFirstOrThrow())
        .primaryAssetId,
    ).toBe(f.asset.id);
    expect(
      (
        await db
          .selectFrom('icloud_edit_authority')
          .select('currentVersionId')
          .where('ownerId', '=', f.user.id)
          .executeTakeFirstOrThrow()
      ).currentVersionId,
    ).toBe(accepted.versionId);
    expect(
      (await db.selectFrom('asset').select('id').where('stackId', '=', stack.id).execute()).map((a) => a.id).sort(),
    ).toEqual([f.asset.id, committed.resultAssetId!].sort());
    expect(
      await db.selectFrom('asset_local_effect').select('effectId').where('ownerId', '=', f.user.id).execute(),
    ).toHaveLength(2);
  });
  it.each([
    ['image/jpeg', 'IMG_0001_edited.jpg', AssetType.Image],
    ['video/quicktime', 'IMG_E0001.MOV', AssetType.Video],
  ])(
    'publishes a phone edit render (%s) of an item nobody put under the edit ledger as an ordinary asset (FL-2188)',
    async (contentType, filename, type) => {
      const { user } = await canonicalTestContext(db).newUser();
      const checksum = digest(randomUUID());
      const created = await uploads.create(randomUUID(), user.id, {
        checksum,
        contentType,
        size: 4,
        metadata: {
          filename,
          fileCreatedAt: new Date(),
          fileModifiedAt: new Date(),
          // no claim and no device key: an iPhone backing up with no iCloud connection on the server
          sourceIdentity: { kind: 'icloud', cloudIdentifier: identifier, role: 'edit-render', editVersion: 'v1' },
        },
      });
      const row = await db
        .updateTable('asset_upload_resource')
        .set({
          state: 'verified',
          offset: 4,
          verifiedChecksum: checksum,
          legacyChecksum: Buffer.alloc(20, 7),
          finalPath: `/private/${created.id}/${filename}`,
        })
        .where('id', '=', created.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      const published = await uploads.locked(row.id, user.id, async (tx, current) => {
        expect(await edits.publication(tx, user.id, 'device', row.id)).toBeUndefined();
        return uploads.publish(tx, current, prepared(current, filename, type));
      });
      expect(published).toMatchObject({ state: 'published', resultStatus: 'created' });
      await expect(
        db
          .selectFrom('asset')
          .select(['type', 'originalFileName'])
          .where('id', '=', published.resultAssetId!)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ type, originalFileName: filename });
    },
  );
  it('holds the same item fence through first publication while a baseline decision waits', async () => {
    const f = await fixture();
    const row = await resource(f, 'held');
    await edits.successor(f.auth, decision(f, row));
    const { promise: atFence, resolve: entered } = Promise.withResolvers<void>();
    const { promise: barrier, resolve: release } = Promise.withResolvers<void>();
    const publishing = uploads.locked(row.id, f.user.id, async (tx, current) => {
      await edits.publication(tx, f.user.id, 'device', row.id);
      entered();
      await barrier;
      return uploads.publish(tx, current, prepared(current));
    });
    await atFence;
    const takeover = edits.baseline(f.auth, { ...f.baseline, requestId: randomUUID(), expectedGeneration: 1 });
    try {
      await vi.waitFor(async () => {
        const waiting = await sql<{
          count: number;
        }>`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database()
          AND wait_event='advisory' AND query LIKE '%pg_advisory_xact_lock%'`.execute(db);
        expect(waiting.rows[0].count).toBeGreaterThan(0);
      });
    } finally {
      release();
    }
    expect((await publishing).state).toBe('published');
    expect((await takeover).generation).toBe(2);
  });
  it('fences every publication asset and exact digest after the final sorted asset wait', async () => {
    const f = await fixture();
    const checksum = digest(randomUUID());
    const { asset } = await f.ctx.newAsset({
      ownerId: f.user.id,
      checksum,
      checksumAlgorithm: ChecksumAlgorithm.sha256File,
    });
    const proofs = [
      { assetId: f.asset.id, sha256: f.asset.checksum },
      { assetId: asset.id, sha256: checksum },
    ].sort((a, b) => a.assetId.localeCompare(b.assetId));
    const check = (bindings = proofs) => db.transaction().execute((tx) => edits['ownedAssets'](tx, f.auth, bindings));
    expect((await check()).user.id).toBe(f.user.id);
    await expect(
      check([
        { ...proofs[0], sha256: proofs[1].sha256 },
        { ...proofs[1], sha256: proofs[0].sha256 },
      ]),
    ).rejects.toThrow('edit_evidence_unavailable');
    await sql`INSERT INTO asset_lock ("assetId",reason) VALUES (${proofs[0].assetId}::uuid,'marked')`.execute(db);
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const blocker = db.connection().execute((connection) =>
      connection.transaction().execute(async (tx) => {
        await tx.selectFrom('asset').select('id').where('id', '=', proofs[1].assetId).forUpdate().execute();
        entered.resolve();
        await release.promise;
      }),
    );
    await entered.promise;
    await sql`UPDATE session SET "pinExpiresAt"=clock_timestamp()+interval '2 seconds' WHERE id=${f.auth.session!.id}::uuid`.execute(
      db,
    );
    const pending = check()
      .then(() => {})
      .catch((error: Error) => error);
    try {
      await vi.waitFor(async () => {
        const waits = await sql<{
          count: number;
        }>`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%asset%'`.execute(
          db,
        );
        expect(waits.rows[0].count).toBeGreaterThan(0);
      });
      await vi.waitFor(
        async () => {
          const expired = await sql<{
            expired: boolean;
          }>`SELECT "pinExpiresAt"<=clock_timestamp() AS expired FROM session WHERE id=${f.auth.session!.id}::uuid`.execute(
            db,
          );
          expect(expired.rows[0].expired).toBe(true);
        },
        { timeout: 3000, interval: 25 },
      );
    } finally {
      release.resolve();
      await blocker;
    }
    expect((await pending)?.message).toBe('edit_evidence_unavailable');
    expect(
      await db.selectFrom('icloud_edit_version').select('id').where('ownerId', '=', f.user.id).execute(),
    ).toHaveLength(1);
  });
  it('enforces twenty active retained edit assets across actual sequential first publications', async () => {
    const f = await fixture();
    let current = f.authority.versionId;
    let last!: AssetUploadResource;
    // Prepare through the actual upload API up to its genuine four-active-resource
    // limit. Every decision/publication/ingestion stays sequential, and the next
    // preparation wave starts only after this entire wave has settled.
    for (let start = 0; start < 20; start += 4) {
      const rows = await Promise.all(Array.from({ length: 4 }, (_, offset) => resource(f, `edit-${start + offset}`)));
      for (const row of rows) {
        last = row;
        const accepted = await edits.successor(f.auth, decision(f, row, current));
        await publish(row);
        const token = randomUUID();
        await uploads.claimIngestion(row.id, f.user.id, token);
        await uploads.completeIngestion(row.id, f.user.id, token);
        current = accepted.versionId;
      }
    }
    const excess = await resource(f, 'edit-21');
    await edits.successor(f.auth, decision(f, excess, current));
    await expect(publish(excess)).rejects.toThrow('edit_capacity_reached');
    expect(
      await db.selectFrom('icloud_edit_version').selectAll().where('ownerId', '=', f.user.id).execute(),
    ).toHaveLength(21); // 20 edits + original baseline
    expect((await uploads.get(excess.id, f.user.id)).state).toBe('verified');
    const replay = await resource(f, 'edit-19', last.verifiedChecksum!);
    expect((await edits.successor(f.auth, decision(f, replay, current))).versionId).toBe(current);
    expect((await publish(replay)).resultStatus).toBe('duplicate');
    expect(
      await db.selectFrom('icloud_edit_version').selectAll().where('ownerId', '=', f.user.id).execute(),
    ).toHaveLength(21);
    const next = await resource(f, 'replace-at-active-cap');
    const publicationId = (await edits.discover(f.auth, f.asset.id)).items[0].authority!.currentPublicationId;
    await edits.successor(f.auth, decision(f, next, current, 'supersede', publicationId));
    const replaced = await publish(next);
    const ledger = await db.selectFrom('icloud_edit_version').selectAll().where('ownerId', '=', f.user.id).execute();
    expect(ledger).toHaveLength(22);
    const statuses = await db
      .selectFrom('asset')
      .select(['id', 'status'])
      .where(
        'id',
        'in',
        ledger.map((v) => v.assetId),
      )
      .execute();
    expect(statuses.filter((a) => a.status === AssetStatus.Trashed)).toHaveLength(20);
    expect(
      statuses
        .filter((a) => a.status === AssetStatus.Active)
        .map((a) => a.id)
        .sort(),
    ).toEqual([f.asset.id, replaced.resultAssetId!].sort());
  });
  it('supersede refuses a disable-enable effective config epoch roundtrip, without policy changes', async () => {
    const f = await fixture(),
      first = await resource(f, 'config-before');
    const previous = await edits.successor(f.auth, decision(f, first));
    const prior = await publish(first);
    const publicationId = (await edits.discover(f.auth, f.asset.id)).items[0].authority!.currentPublicationId;
    const next = await resource(f, 'config-after');
    await edits.successor(f.auth, decision(f, next, previous.versionId, 'supersede', publicationId));
    const configRepo = new ConfigRepository(),
      logger = LoggingRepository.create(),
      metadataRepo = new SystemMetadataRepository(db);
    const database = new DatabaseRepository(db, logger, configRepo);
    for (const enabled of [false, true])
      await database.withLock(DatabaseLock.SystemConfigUpdate, () =>
        withEffectiveConfigWrite({ configRepo, logger, metadataRepo }, async (repos) => {
          const config = await readConfig(repos);
          config.trash.enabled = enabled;
          await updateConfig(repos, config);
        }),
      );
    const before = await db.selectFrom('asset_local_effect').selectAll().where('ownerId', '=', f.user.id).execute();
    await expect(publish(next)).rejects.toThrow('edit_policy_acceptance_stale');
    expect((await uploads.get(next.id, f.user.id)).state).toBe('verified');
    expect(
      (await db.selectFrom('asset').select('status').where('id', '=', prior.resultAssetId!).executeTakeFirstOrThrow())
        .status,
    ).toBe(AssetStatus.Active);
    expect(await db.selectFrom('asset_local_effect').selectAll().where('ownerId', '=', f.user.id).execute()).toEqual(
      before,
    );
  });

  it('supersede rechecks protected victim evidence after the owner-counter wait and rolls back every effect', async () => {
    const f = await fixture(),
      first = await resource(f, 'pin-before-counter');
    const previous = await edits.successor(f.auth, decision(f, first));
    const prior = await publish(first);
    await sql`UPDATE session SET "pinExpiresAt"=clock_timestamp()+interval '1 hour' WHERE id=${f.auth.session!.id}::uuid`.execute(
      db,
    );
    await new AssetRepository(db).lock([prior.resultAssetId!], AssetLockReason.Marked, f.user.id);
    const publicationId = (await edits.discover(f.auth, f.asset.id)).items[0].authority!.currentPublicationId;
    const next = await resource(f, 'pin-after-counter');
    await edits.successor(f.auth, decision(f, next, previous.versionId, 'supersede', publicationId));
    const before = await db.selectFrom('asset_local_effect').selectAll().where('ownerId', '=', f.user.id).execute();
    await sql`UPDATE session SET "pinExpiresAt"=clock_timestamp()+interval '2 seconds' WHERE id=${f.auth.session!.id}::uuid`.execute(
      db,
    );
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    let blockerPid = 0;
    const blocker = db.connection().execute((connection) =>
      connection.transaction().execute(async (tx) => {
        blockerPid = (await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(tx)).rows[0].pid;
        await tx
          .selectFrom('asset_local_effect_stream')
          .select('ownerId')
          .where('ownerId', '=', f.user.id)
          .forUpdate()
          .execute();
        entered.resolve();
        await release.promise;
      }),
    );
    await entered.promise;
    const failed = expect(publish(next)).rejects.toThrow('edit_evidence_unavailable');
    try {
      await vi.waitFor(async () => {
        expect(
          (
            await sql<{ count: number }>`SELECT count(*)::int AS count FROM pg_stat_activity
          WHERE datname=current_database() AND ${blockerPid}=ANY(pg_blocking_pids(pid))`.execute(db)
          ).rows[0].count,
        ).toBeGreaterThan(0);
      });
      await vi.waitFor(
        async () => {
          expect(
            (
              await sql<{
                expired: boolean;
              }>`SELECT "pinExpiresAt"<=clock_timestamp() AS expired FROM session WHERE id=${f.auth.session!.id}::uuid`.execute(
                db,
              )
            ).rows[0].expired,
          ).toBe(true);
        },
        { timeout: 3000 },
      );
    } finally {
      release.resolve();
    }
    await blocker;
    await failed;
    expect((await uploads.get(next.id, f.user.id)).state).toBe('verified');
    expect(
      (await db.selectFrom('asset').select('status').where('id', '=', prior.resultAssetId!).executeTakeFirstOrThrow())
        .status,
    ).toBe(AssetStatus.Active);
    expect(await db.selectFrom('asset_local_effect').selectAll().where('ownerId', '=', f.user.id).execute()).toEqual(
      before,
    );
    expect(
      await db.selectFrom('icloud_edit_version').select('id').where('ownerId', '=', f.user.id).execute(),
    ).toHaveLength(2);
  });

  it('supersede preserves 100 real ledger members and refuses the next publication without deleting history', async () => {
    const f = await fixture();
    let current = f.authority.versionId,
      publicationId: string | null = null;
    for (let i = 0; i < 99; i++) {
      const row = await resource(f, `bounded-history-${i}`);
      const accepted = await edits.successor(f.auth, decision(f, row, current, 'supersede', publicationId));
      await publish(row);
      const token = randomUUID();
      await uploads.claimIngestion(row.id, f.user.id, token);
      await uploads.completeIngestion(row.id, f.user.id, token);
      current = accepted.versionId;
      publicationId = accepted.decisionId;
    }
    const versions = await db.selectFrom('icloud_edit_version').selectAll().where('ownerId', '=', f.user.id).execute();
    expect(versions).toHaveLength(100);
    const statuses = await db
      .selectFrom('asset')
      .select('status')
      .where(
        'id',
        'in',
        versions.map((v) => v.assetId),
      )
      .execute();
    expect(statuses.filter((a) => a.status === AssetStatus.Active)).toHaveLength(2);
    expect(statuses.filter((a) => a.status === AssetStatus.Trashed)).toHaveLength(98);
    const next = await resource(f, 'beyond-history');
    await edits.successor(f.auth, decision(f, next, current, 'supersede', publicationId));
    const before = await db
      .selectFrom('asset_local_effect_stream')
      .selectAll()
      .where('ownerId', '=', f.user.id)
      .executeTakeFirstOrThrow();
    await expect(publish(next)).rejects.toThrow('edit_family_too_large');
    expect(
      await db.selectFrom('icloud_edit_version').select('id').where('ownerId', '=', f.user.id).execute(),
    ).toHaveLength(100);
    expect(
      await db
        .selectFrom('asset_local_effect_stream')
        .selectAll()
        .where('ownerId', '=', f.user.id)
        .executeTakeFirstOrThrow(),
    ).toEqual(before);
    expect((await uploads.get(next.id, f.user.id)).state).toBe('verified');
  }, 120_000);

  it('refuses foreign/missing session evidence and changed replay payload without mutating authority', async () => {
    const f = await fixture();
    await expect(edits.baseline({ ...f.auth, session: undefined }, f.baseline)).rejects.toThrow(
      'edit_owner_session_required',
    );
    await expect(edits.baseline(f.auth, { ...f.baseline, nativeVersion: 'other' })).rejects.toThrow(
      'edit_decision_conflict',
    );
    const { user } = await f.ctx.newUser();
    await expect(edits.baseline({ ...f.auth, user } as AuthDto, f.baseline)).rejects.toThrow(
      'edit_evidence_unavailable',
    );
    expect(
      (
        await db
          .selectFrom('icloud_edit_authority')
          .select('generation')
          .where('ownerId', '=', f.user.id)
          .executeTakeFirstOrThrow()
      ).generation,
    ).toBe(1);
  });
  it('uses current sync health and the actual 72-hour boundary for automatic administrative handover', async () => {
    const f = await fixture(),
      sync = new ICloudSyncRepository(db, new ICloudScheduledStagingRepository(db, new ICloudTransportRepository()));
    const connection = (await sync.create(f.user.id, 'fixture', ICloudConfigSchema.parse({ includeEdits: true })))!;
    await sync.update(connection.id, f.user.id, { state: 'connected' });
    await identities.release(f.user.id, [f.claim.id], 'device:' + f.deviceKey);
    const authority = await edits.baseline(f.auth, {
      ...f.baseline,
      requestId: randomUUID(),
      expectedGeneration: 1,
      holder: { kind: 'icloud-sync', id: connection.id },
      sourceIncarnation: randomUUID(),
    });
    const next = { ...f.baseline, requestId: randomUUID(), expectedGeneration: authority.generation };
    await expect(edits.baseline(f.auth, { ...next, takeOver: true })).rejects.toThrow('edit_owner_held');
    await sync.update(connection.id, f.user.id, { state: 'error' });
    await sql`UPDATE public.icloud_connection SET "unhealthySince"=clock_timestamp()-interval '71 hours' WHERE id=${connection.id}::uuid`.execute(
      db,
    );
    expect(
      (await edits.discover(f.auth, f.asset.id)).items[0].holders.find(
        (h) => h.holder === 'icloud-sync:' + connection.id,
      )?.automaticTakeoverEligible,
    ).toBe(false);
    await expect(edits.baseline(f.auth, next)).rejects.toThrow('edit_owner_held');
    await sql`UPDATE public.icloud_connection SET "unhealthySince"=clock_timestamp()-interval '73 hours' WHERE id=${connection.id}::uuid`.execute(
      db,
    );
    expect(
      (await edits.discover(f.auth, f.asset.id)).items[0].holders.find(
        (h) => h.holder === 'icloud-sync:' + connection.id,
      )?.automaticTakeoverEligible,
    ).toBe(true);
    expect((await edits.baseline(f.auth, next)).generation).toBe(3);
    expect((await edits.baseline(f.auth, next)).generation).toBe(3);
  });
  it('does not accept same-token different-byte rendering or silently substitute keep for supersede', async () => {
    const f = await fixture();
    const first = await resource(f, 'A');
    const accepted = await edits.successor(f.auth, decision(f, first));
    await publish(first);
    const changed = await resource(f, 'A');
    await expect(edits.successor(f.auth, decision(f, changed, accepted.versionId))).rejects.toThrow(
      'edit_render_conflict',
    );
    const next = await resource(f, 'B');
    expect(() => decision(f, next, accepted.versionId, 'supersede')).toThrow(
      'Supersede requires current publication CAS',
    );
    await expect(publish(next)).rejects.toThrow('edit_successor_decision_required');
    expect(
      (await db.selectFrom('asset').select('status').where('id', '=', f.asset.id).executeTakeFirstOrThrow()).status,
    ).toBe('active');
  });
  it('C2 RED: an associated Locked cascade captures old interactive admissions and preserves background work', async () => {
    const f = await fixture(),
      assets = new AssetRepository(db),
      operations = new MediaOperationRepository(db);
    const { asset: other } = await f.ctx.newAsset({ ownerId: f.user.id, type: AssetType.Image });
    const { sut: resources } = newMediumService(StudioResourceService, {
      database: db,
      real: [AccessRepository, AssetRepository, CryptoRepository, IntegrityRepository],
      mock: [LoggingRepository],
    });
    const context = {
      projectId: randomUUID(),
      ownerId: f.user.id,
      revision: 1,
      graph: { tracks: [{ clips: [{ assetId: other.id }] }] },
      destination: StudioDestination.Local,
    };
    const before = (await resources.resolveProjectResources(f.auth, context)).manifest;
    expect(before.complete).toBe(true);
    const oldStream = await operations.create({
      ownerId: f.user.id,
      kind: MediaOperationKind.StudioPreviewStream,
      destination: MediaOperationDestination.Local,
      label: 'actual old interactive admission',
      snapshot: {
        kind: 'studio-preview-stream',
        sourceEpochs: before.sourceEpochs,
        interactiveAdmissionView: before.interactiveAdmissionView,
      },
      settings: {},
    });
    const background = await operations.create({
      ownerId: f.user.id,
      kind: MediaOperationKind.StudioExport,
      destination: MediaOperationDestination.Local,
      label: 'actual owner background admission',
      snapshot: { kind: 'studio-export', sourceEpochs: before.sourceEpochs },
      settings: {},
    });
    await assets.lock([f.asset.id], AssetLockReason.Marked, f.user.id);
    await sql`UPDATE session SET "pinExpiresAt"=clock_timestamp()+interval '2 minutes' WHERE id=${f.auth.session!.id}::uuid`.execute(
      db,
    );
    const stack = await new StackRepository(db).create({ ownerId: f.user.id }, [f.asset.id, other.id], f.auth);
    expect(stack.lockedAssetIds).toContain(other.id);
    const effect = await db
      .selectFrom('asset_local_effect')
      .select('bundle')
      .where('ownerId', '=', f.user.id)
      .executeTakeFirstOrThrow();
    expect(effect.bundle.lockedCascade).toEqual({
      assetIds: [other.id],
      interactiveAdmissions: [
        { id: oldStream.id, ownerId: f.user.id, kind: MediaOperationKind.StudioPreviewStream, projectId: null },
      ],
    });
    expect((await operations.getForOwner(background.id, f.user.id))!.cancelRequestedAt).toBeNull();
    expect((await AssetLocalEffectRepository.sourceEpochs(db, [other.id]))[0].epoch).toBe('0');
    const actualAuth = await currentAuth(db, f.user.id, f.auth.session!.id, false);
    expect(actualAuth).toBeDefined();
    const fresh = (await resources.resolveProjectResources(actualAuth!, context)).manifest;
    expect(fresh.complete).toBe(true);
    const newStream = await operations.create({
      ownerId: f.user.id,
      kind: MediaOperationKind.StudioPreviewStream,
      destination: MediaOperationDestination.Local,
      label: 'new revealed Locked admission',
      snapshot: {
        kind: 'studio-preview-stream',
        sourceEpochs: fresh.sourceEpochs,
        interactiveAdmissionView: fresh.interactiveAdmissionView,
      },
      settings: {},
    });
    expect(
      (effect.bundle.lockedCascade as { interactiveAdmissions: { id: string }[] }).interactiveAdmissions.map(
        (row) => row.id,
      ),
    ).not.toContain(newStream.id);
    // Delay only the receiver's asynchronous frame-cleanup boundary. Security facts,
    // bundle membership and actual operation cancellation remain real PostgreSQL state.
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const revocations = new StudioRevocationService(
      LoggingRepository.create(),
      new StudioProjectRepository(db),
      { forgetInteractiveAdmissions: () => {}, forgetSourceAdmissions: () => {} } as never,
      {
        revokeAdmissions: async (ids: string[]) => {
          expect(ids).toEqual([oldStream.id]);
          entered.resolve();
          await release.promise;
        },
      } as never,
      { revokeAdmissions: async () => {} } as never,
      operations,
    );
    const delivery = revocations.onAssetLocalEffects(effect.bundle as never);
    await entered.promise;
    const newest = await operations.create({
      ownerId: f.user.id,
      kind: MediaOperationKind.StudioPreviewStream,
      destination: MediaOperationDestination.Local,
      label: 'actual admission during delayed old effect',
      snapshot: {
        kind: 'studio-preview-stream',
        sourceEpochs: fresh.sourceEpochs,
        interactiveAdmissionView: fresh.interactiveAdmissionView,
      },
      settings: {},
    });
    release.resolve();
    await delivery;
    expect((await operations.getForOwner(oldStream.id, f.user.id))!.cancelRequestedAt).not.toBeNull();
    for (const id of [newStream.id, newest.id, background.id])
      expect((await operations.getForOwner(id, f.user.id))!.cancelRequestedAt).toBeNull();
    // Duplicate immutable delivery still targets the old operation exclusively.
    await revocations.onAssetLocalEffects(effect.bundle as never);
    expect((await operations.getForOwner(newest.id, f.user.id))!.cancelRequestedAt).toBeNull();
  });

  it('C2 RED: ordinary stack writes cannot attach a foreign asset outside the accepted item family', async () => {
    const f = await fixture(),
      { user: other } = await f.ctx.newUser(),
      { asset: foreign } = await f.ctx.newAsset({ ownerId: other.id });
    await expect(new StackRepository(db).create({ ownerId: f.user.id }, [foreign.id], f.auth)).rejects.toThrow(
      'edit_evidence_unavailable',
    );
    expect(
      (await db.selectFrom('asset').select('stackId').where('id', '=', foreign.id).executeTakeFirstOrThrow()).stackId,
    ).toBeNull();
    expect(await db.selectFrom('stack').select('id').where('ownerId', '=', f.user.id).execute()).toEqual([]);
  });

  it('C2 RED: associated manual stack create/primary/delete commit in the same owner-local order', async () => {
    const f = await fixture();
    const { asset: other } = await f.ctx.newAsset({ ownerId: f.user.id });
    const stacks = new StackRepository(db);
    const before = await db.selectFrom('icloud_edit_authority').selectAll().where('ownerId', '=', f.user.id).execute();
    const sequenced: boolean[] = [];
    const stack = await stacks.create({ ownerId: f.user.id }, [other.id, f.asset.id], f.auth, (value) => {
      sequenced.push(value);
    });
    expect(stack.primaryAssetId).toBe(other.id);
    await stacks.update(stack.id, { primaryAssetId: f.asset.id }, {}, f.auth, (value) => {
      sequenced.push(value);
    });
    expect((await stacks.getById(stack.id))!.primaryAssetId).toBe(f.asset.id);
    await stacks.delete(stack.id, f.auth, (value) => {
      sequenced.push(value);
    });
    expect(await stacks.getById(stack.id)).toBeUndefined();
    const effects = await db
      .selectFrom('asset_local_effect')
      .select('bundle')
      .where('ownerId', '=', f.user.id)
      .orderBy('sequence')
      .execute();
    expect(effects.map((row) => row.bundle.origin)).toEqual([{ kind: 'stack' }, { kind: 'stack' }, { kind: 'stack' }]);
    expect(sequenced).toEqual([true, true, true]);
    expect(await db.selectFrom('icloud_edit_authority').selectAll().where('ownerId', '=', f.user.id).execute()).toEqual(
      before,
    );
    expect(
      (await db.selectFrom('asset').select('stackId').where('id', '=', f.asset.id).executeTakeFirstOrThrow()).stackId,
    ).toBeNull();
  });

  it('stacks, re-covers and unstacks more than 100 photos that include iCloud ones', async () => {
    const f = await fixture();
    const others: string[] = [];
    for (let index = 0; index < 120; index++) {
      const { asset } = await f.ctx.newAsset({ ownerId: f.user.id });
      const item = randomUUID().toUpperCase();
      await identities.recordDevice({
        ownerId: f.user.id,
        assetId: asset.id,
        parsed: { cplAssetRecordName: item, cplMasterRecordName: 'AQohY6yKZR0+tXlMi9FUQ82zySGo' },
        cloudIdentifier: item + ':001:AQohY6yKZR0+tXlMi9FUQ82zySGo',
        role: 'original',
        editVersion: '',
        sha256: digest(asset.id),
        claimId: null,
        deviceKey: f.deviceKey,
        metadata: {},
      });
      others.push(asset.id);
    }
    const stacks = new StackRepository(db);
    const members = () => db.selectFrom('asset').select('id').where('ownerId', '=', f.user.id);
    const stack = await stacks.create({ ownerId: f.user.id }, [f.asset.id, ...others], f.auth);
    expect(await members().where('stackId', '=', stack.id).execute()).toHaveLength(121);
    await stacks.update(stack.id, { primaryAssetId: others[0] }, {}, f.auth);
    await stacks.delete(stack.id, f.auth);
    expect(await members().where('stackId', 'is not', null).execute()).toEqual([]);
    const effects = await db
      .selectFrom('asset_local_effect')
      .select('bundle')
      .where('ownerId', '=', f.user.id)
      .execute();
    expect(effects).toHaveLength(3);
  });

  it('re-covers and unstacks a large stack that holds several edited photos', async () => {
    const f = await fixture();
    const others: string[] = [];
    for (let index = 0; index < 120; index++) {
      const { asset } = await f.ctx.newAsset({ ownerId: f.user.id });
      others.push(asset.id);
    }
    // 9 edited photos in a stack of 121 make 1,089 pairs of photo and edit, but only 121 photos and 9 edits
    await db
      .insertInto('icloud_edit_version')
      .values(
        others.slice(0, 8).map((assetId) => ({
          id: randomUUID(),
          ownerId: f.user.id,
          item: randomUUID().toUpperCase(),
          assetId,
          sha256: digest(assetId),
          isOriginal: true,
        })),
      )
      .execute();
    const stacks = new StackRepository(db);
    const stack = await stacks.create({ ownerId: f.user.id }, [f.asset.id, ...others], f.auth);
    await stacks.update(stack.id, { primaryAssetId: others[0] }, {}, f.auth);
    await stacks.delete(stack.id, f.auth);
    expect(await stacks.getById(stack.id)).toBeUndefined();
  });

  it("changes the cover of an edited photo's stack while a stack-mate is being permanently deleted", async () => {
    const f = await fixture();
    const { asset: kept } = await f.ctx.newAsset({ ownerId: f.user.id });
    const { asset: removed } = await f.ctx.newAsset({ ownerId: f.user.id });
    const stacks = new StackRepository(db);
    const stack = await stacks.create({ ownerId: f.user.id }, [f.asset.id, kept.id, removed.id], f.auth);
    await db
      .updateTable('asset')
      .set({ status: AssetStatus.Deleted, deletedAt: new Date() })
      .where('id', '=', removed.id)
      .execute();
    await stacks.update(stack.id, { primaryAssetId: kept.id }, {}, f.auth);
    const effect = await db
      .selectFrom('asset_local_effect')
      .select('bundle')
      .where('ownerId', '=', f.user.id)
      .orderBy('sequence', 'desc')
      .executeTakeFirstOrThrow();
    expect(effect.bundle.stacks).toEqual([
      { stackId: stack.id, primaryAssetId: kept.id, memberAssetIds: [f.asset.id, kept.id].sort() },
    ]);
  });

  it('C2 RED: ordinary associated Trash and restore commit distinct ordered intents without changing authority or primary', async () => {
    const f = await fixture();
    const trash = new TrashRepository(db);
    const before = await db.selectFrom('icloud_edit_authority').selectAll().where('ownerId', '=', f.user.id).execute();
    const sequenced: string[][] = [];
    expect(
      await trash.applyReviewed(
        f.user.id,
        TrashReviewAction.Trash,
        [f.asset.id],
        {},
        (rows) => rows.length === 1,
        f.auth,
        (ids) => {
          sequenced.push(ids);
        },
      ),
    ).toEqual([f.asset.id]);
    expect(
      await trash.restoreAll([f.asset.id], f.auth, (ids) => {
        sequenced.push(ids);
      }),
    ).toEqual([f.asset.id]);
    const effects = await db
      .selectFrom('asset_local_effect')
      .select([sql<string>`sequence::text`.as('sequence'), 'bundle'])
      .where('ownerId', '=', f.user.id)
      .orderBy('sequence')
      .execute();
    expect(effects.map((row) => row.bundle.origin)).toEqual([{ kind: 'trash' }, { kind: 'restore' }]);
    expect(sequenced).toEqual([[f.asset.id], [f.asset.id]]);
    expect(await db.selectFrom('icloud_edit_authority').selectAll().where('ownerId', '=', f.user.id).execute()).toEqual(
      before,
    );
    expect(
      await db
        .selectFrom('asset')
        .select(['status', 'deletedAt', 'stackId'])
        .where('id', '=', f.asset.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: AssetStatus.Active, deletedAt: null, stackId: null });
  });

  it('C2 RED: accepted device supersede publishes once and moves only the prior render to reversible Trash', async () => {
    const f = await fixture();
    const first = await resource(f, 'accepted-first');
    const firstDecision = await edits.successor(f.auth, decision(f, first));
    const prior = await publish(first);
    expect(prior.state).toBe('published');
    const { sut: studio } = newMediumService(StudioResourceService, {
      database: db,
      real: [AccessRepository, AssetRepository, CryptoRepository, IntegrityRepository],
      mock: [LoggingRepository],
    });
    const context = {
      projectId: randomUUID(),
      ownerId: f.user.id,
      revision: 1,
      graph: { id: 'sequence', tracks: [{ id: 'video', kind: 'video', clips: [{ assetId: prior.resultAssetId! }] }] },
      destination: StudioDestination.Local,
    };
    const oldManifest = (await studio.resolveProjectResources(f.auth, context)).manifest;
    expect(oldManifest.complete).toBe(true);
    const oldGrant = studio.issuePreviewGrant(oldManifest, { workerId: 'actual-worker' });
    expect((await studio.verifyReadGrant(oldGrant, { workerId: 'actual-worker', auth: f.auth })).valid).toBe(true);
    const operations = new MediaOperationRepository(db);
    const operation = (sourceEpochs: typeof oldManifest.sourceEpochs) => ({
      ownerId: f.user.id,
      kind: MediaOperationKind.StudioExport,
      destination: MediaOperationDestination.Local,
      label: 'actual supersede admission',
      snapshot: { kind: 'studio-export', sourceEpochs },
      settings: {},
    });
    const oldOperation = await operations.create(operation(oldManifest.sourceEpochs));
    const next = await resource(f, 'accepted-successor');
    const publicationId = (await edits.discover(f.auth, f.asset.id)).items[0].authority!.currentPublicationId;
    const successor = await edits.successor(
      f.auth,
      decision(f, next, firstDecision.versionId, 'supersede', publicationId),
    );

    const committed = await publish(next);

    expect(committed.state).toBe('published');
    expect(committed.resultAssetId).not.toBe(prior.resultAssetId);
    const assets = await db
      .selectFrom('asset')
      .select(['id', 'status', 'deletedAt', 'stackId'])
      .where('id', 'in', [f.asset.id, prior.resultAssetId!, committed.resultAssetId!])
      .execute();
    expect(assets.find((asset) => asset.id === prior.resultAssetId)).toMatchObject({
      status: AssetStatus.Trashed,
      deletedAt: expect.any(Date),
    });
    expect(assets.find((asset) => asset.id === f.asset.id)).toMatchObject({
      status: AssetStatus.Active,
      deletedAt: null,
    });
    const current = assets.find((asset) => asset.id === committed.resultAssetId)!;
    expect(current).toMatchObject({ status: AssetStatus.Active, deletedAt: null });
    expect(current.stackId).not.toBeNull();
    expect(new Set(assets.map((asset) => asset.stackId))).toEqual(new Set([current.stackId]));
    expect(
      await db
        .selectFrom('stack')
        .select('primaryAssetId')
        .where('id', '=', current.stackId!)
        .executeTakeFirstOrThrow(),
    ).toEqual({ primaryAssetId: committed.resultAssetId });
    expect(
      await db.selectFrom('icloud_edit_version').select('id').where('ownerId', '=', f.user.id).execute(),
    ).toHaveLength(3);
    expect(
      await db
        .selectFrom('icloud_edit_authority')
        .select('currentVersionId')
        .where('ownerId', '=', f.user.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ currentVersionId: successor.versionId });
    expect((await publish(next)).resultAssetId).toBe(committed.resultAssetId);
    expect((await studio.verifyReadGrant(oldGrant, { workerId: 'actual-worker', auth: f.auth })).valid).toBe(false);
    const effectRow = await db
      .selectFrom('asset_local_effect')
      .select('bundle')
      .where('ownerId', '=', f.user.id)
      .where('effectId', '=', successor.decisionId)
      .executeTakeFirstOrThrow();
    expect(await new TrashRepository(db).restoreAll([prior.resultAssetId!], f.auth)).toEqual([prior.resultAssetId]);
    expect((await studio.verifyReadGrant(oldGrant, { workerId: 'actual-worker', auth: f.auth })).valid).toBe(false);
    const fresh = (await studio.resolveProjectResources(f.auth, context)).manifest;
    expect(fresh.complete).toBe(true);
    await expect(operations.create(operation(oldManifest.sourceEpochs))).rejects.toThrow(
      'studio_source_admission_changed',
    );
    const freshOperation = await operations.create(operation(fresh.sourceEpochs));
    const targets = await operations.listRevokedSourceAdmissions(
      (effectRow.bundle as unknown as AssetLocalEffectBundle).revocations,
    );
    expect(targets.map((row) => row.id)).toContain(oldOperation.id);
    expect(targets.map((row) => row.id)).not.toContain(freshOperation.id);
    const freshGrant = studio.issuePreviewGrant(fresh, { workerId: 'actual-worker' });
    expect((await studio.verifyReadGrant(freshGrant, { workerId: 'actual-worker', auth: f.auth })).valid).toBe(true);
  });
  it.each(['trash-restore', 'primary-roundtrip'] as const)(
    'supersede refuses equal-state %s after acceptance, then permits fresh acceptance',
    async (change) => {
      const f = await fixture(),
        first = await resource(f, 'roundtrip-before');
      const previous = await edits.successor(f.auth, decision(f, first));
      const prior = await publish(first);
      const publicationId = (await edits.discover(f.auth, f.asset.id)).items[0].authority!.currentPublicationId;
      const next = await resource(f, 'roundtrip-after');
      const dto = decision(f, next, previous.versionId, 'supersede', publicationId);
      await edits.successor(f.auth, dto);
      const stack = await db
        .selectFrom('asset')
        .select('stackId')
        .where('id', '=', prior.resultAssetId!)
        .executeTakeFirstOrThrow();
      if (change === 'trash-restore') {
        const trash = new TrashRepository(db);
        expect(
          await trash.applyReviewed(
            f.user.id,
            TrashReviewAction.Trash,
            [prior.resultAssetId!],
            {},
            (rows) => rows.length === 1,
            f.auth,
          ),
        ).toEqual([prior.resultAssetId]);
        expect(await trash.restoreAll([prior.resultAssetId!], f.auth)).toEqual([prior.resultAssetId]);
      } else {
        const stacks = new StackRepository(db);
        await stacks.update(stack.stackId!, { primaryAssetId: f.asset.id }, {}, f.auth);
        await stacks.update(stack.stackId!, { primaryAssetId: prior.resultAssetId! }, {}, f.auth);
      }
      const before = await db
        .selectFrom('asset_local_effect_stream')
        .selectAll()
        .where('ownerId', '=', f.user.id)
        .executeTakeFirstOrThrow();
      await expect(publish(next)).rejects.toThrow('edit_policy_acceptance_stale');
      expect((await uploads.get(next.id, f.user.id)).state).toBe('verified');
      expect(
        (await db.selectFrom('asset').select('status').where('id', '=', prior.resultAssetId!).executeTakeFirstOrThrow())
          .status,
      ).toBe(AssetStatus.Active);
      expect(
        await db
          .selectFrom('asset_local_effect_stream')
          .selectAll()
          .where('ownerId', '=', f.user.id)
          .executeTakeFirstOrThrow(),
      ).toEqual(before);
      // The resource has one immutable decision. A fresh resource/decision explicitly accepts the new projection.
      const fresh = await resource(f, 'roundtrip-fresh');
      await edits.successor(f.auth, decision(f, fresh, previous.versionId, 'supersede', publicationId));
      expect((await publish(fresh)).state).toBe('published');
    },
  );

  it('supersede first publication initializes the stream/cursor pair and replays without another effect', async () => {
    const f = await fixture(),
      row = await resource(f, 'first-supersede');
    const dto = decision(f, row, f.authority.versionId, 'supersede', null);
    const accepted = await edits.successor(f.auth, dto);
    expect(
      await db.selectFrom('asset_local_effect_cursor').select('ownerId').where('ownerId', '=', f.user.id).execute(),
    ).toHaveLength(1);
    expect(
      await db.selectFrom('asset_local_effect').select('effectId').where('ownerId', '=', f.user.id).execute(),
    ).toHaveLength(0);
    const committed = await publish(row);
    const before = await db
      .selectFrom('asset_local_effect_stream')
      .selectAll()
      .where('ownerId', '=', f.user.id)
      .executeTakeFirstOrThrow();
    expect(await edits.successor(f.auth, dto)).toEqual(accepted);
    expect((await publish(row)).resultAssetId).toBe(committed.resultAssetId);
    expect(
      await db
        .selectFrom('asset_local_effect_stream')
        .selectAll()
        .where('ownerId', '=', f.user.id)
        .executeTakeFirstOrThrow(),
    ).toEqual(before);
    await expect(edits.successor(f.auth, { ...dto, expectedPublicationId: randomUUID() })).rejects.toThrow(
      'edit_decision_conflict',
    );
  });

  it.each(['keep', 'supersede', 'supersede-pin'] as const)(
    'uses real sync recovery %s and file digests, with decision refusal and post-takeover settlement',
    async (mode) => {
      const policy = mode === 'keep' ? 'keep' : 'supersede';
      const f = await fixture();
      let priorRender: string | undefined;
      if (policy === 'supersede') {
        const first = await resource(f, 'prior-device-for-sync');
        await edits.successor(f.auth, decision(f, first));
        priorRender = (await publish(first)).resultAssetId!;
      }
      const sync = new ICloudSyncRepository(
        db,
        new ICloudScheduledStagingRepository(db, new ICloudTransportRepository()),
      );
      const recovery = new MediaRecoveryRepository(db);
      const connection = (await sync.create(f.user.id, 'fixture', ICloudConfigSchema.parse({ includeEdits: true })))!;
      await sync.update(connection.id, f.user.id, { state: 'connected' });
      await identities.release(f.user.id, [f.claim.id], `device:${f.deviceKey}`);
      expect(await identities.claimForSync(f.user.id, ITEM, connection.id)).toBeNull();
      const baseline = await edits.baseline(f.auth, {
        ...f.baseline,
        requestId: randomUUID(),
        expectedGeneration: 1,
        holder: { kind: 'icloud-sync', id: connection.id },
        sourceIncarnation: randomUUID(),
      });
      const body = Buffer.from('actual isolated file digest boundary');
      const field = (value: unknown) => ({ value });
      const master = 'AQohY6yKZR0+tXlMi9FUQ82zySGo';
      await sync.savePage(
        connection.id,
        'assets:library',
        'library',
        [
          {
            recordName: master,
            recordType: 'CPLMaster',
            fields: {
              filenameEnc: field('source.jpg'),
              itemType: field('public.jpeg'),
              resOriginalRes: field({ size: body.length }),
            },
          },
          {
            recordName: ITEM,
            recordType: 'CPLAsset',
            fields: {
              masterRef: field({ recordName: master }),
              adjustmentType: field('com.apple.photo'),
              adjustmentTimestamp: field(1),
              resJPEGFullRes: field({ size: body.length }),
              resJPEGFullFileType: field('public.jpeg'),
            },
          },
        ],
        null,
        true,
      );
      await sync.materialize({ ...connection, state: 'connected' }, 'library', {
        area: 'private',
        zoneID: { zoneName: 'PrimarySync' },
      });
      const directory = await mkdtemp(join(tmpdir(), 'fl296-owned-edit-'));
      const path = join(directory, 'render.jpg');
      try {
        await writeFile(path, body);
        const logger = LoggingRepository.create();
        const integrity = new MediaIntegrityService(
          new StorageRepository(logger),
          new CryptoRepository(),
          new MediaRepository(logger),
        );
        const verifyFinal = () =>
          integrity.validate({ path, originalFileName: 'render.jpg', type: AssetType.Image, deep: false });
        const verified = await verifyFinal();
        if (verified.status !== 'healthy') {
          throw new Error('fixture_actual_digest_failed');
        }
        const leaseToken = randomUUID();
        const source =
          await sql<ICloudResource>`UPDATE public.icloud_resource SET status='validated',sha256=${verified.sha256},sha1=${verified.sha1},
        "leaseToken"=${leaseToken}::uuid,"leaseExpiresAt"=clock_timestamp()+interval '1 hour'
        WHERE "connectionId"=${connection.id}::uuid AND role='edited-image' RETURNING *`.execute(db);
        expect(source.rows).toHaveLength(1);
        const resource = source.rows[0];
        const authority = { resourceId: resource.id, leaseToken, ownerId: f.user.id, includeHidden: false };
        const reservation = await recovery.reserve({ ...authority, verified, outcome: 'imported', proposedPath: path });
        expect(reservation).toBeDefined();
        const commit = () =>
          recovery.commit({
            ...authority,
            reservation: reservation!,
            verified,
            originalFileName: 'render.jpg',
            type: AssetType.Image,
            verifyFinal,
          });
        expect(await commit()).toEqual({ outcome: 'needs-review', reason: 'edit_successor_decision_required' });
        if (mode === 'supersede-pin') {
          await sql`UPDATE session SET "pinExpiresAt"=clock_timestamp()+interval '1 hour' WHERE id=${f.auth.session!.id}::uuid`.execute(
            db,
          );
          await new AssetRepository(db).lock([priorRender!], AssetLockReason.Marked, f.user.id);
        }
        const accepted = await edits.successor(
          f.auth,
          ICloudEditSuccessorSchema.parse({
            requestId: randomUUID(),
            expectedGeneration: baseline.generation,
            expectedVersionId: baseline.versionId,
            channel: 'icloud-sync',
            resourceId: resource.id,
            policy,
            ...(policy === 'supersede' && {
              expectedPublicationId: (await edits.discover(f.auth, f.asset.id)).items[0].authority!
                .currentPublicationId,
            }),
          }),
        );
        // Actual candidate lookup/reservation, then status/lock races: identical bytes are not an accepted binding.
        const { asset: unrelated } = await f.ctx.newAsset({
          ownerId: f.user.id,
          originalPath: path,
          checksum: verified.sha256,
          checksumAlgorithm: ChecksumAlgorithm.sha256File,
        });
        await db
          .insertInto('asset_exif')
          .values({ assetId: unrelated.id, fileSizeInByte: verified.sizeInBytes })
          .onConflict((oc) => oc.column('assetId').doUpdateSet({ fileSizeInByte: verified.sizeInBytes }))
          .execute();
        const candidate = (await recovery.findCandidates(f.user.id, verified, unrelated.id)).find(
          (row) => row.id === unrelated.id,
        )!;
        expect(candidate.matchesContent).toBe(true);
        // Reset only this owned verified fixture's first reservation; reserve the real candidate through production API.
        await sql`UPDATE public.icloud_resource SET \"expectedTarget\"=NULL,\"promotedPath\"=NULL WHERE id=${resource.id}::uuid`.execute(
          db,
        );
        const reuseReservation = await recovery.reserve({
          ...authority,
          verified,
          candidate,
          outcome: 'reused',
          proposedPath: path,
        });
        expect(reuseReservation?.target.assetId).toBe(unrelated.id);
        await sql`UPDATE public.icloud_resource SET \"assetId\"=${unrelated.id}::uuid WHERE id=${resource.id}::uuid`.execute(
          db,
        );
        for (const state of ['active', 'locked', 'trashed'] as const) {
          if (state === 'locked') {
            await sql`INSERT INTO asset_lock ("assetId",reason) VALUES (${unrelated.id}::uuid,'marked')`.execute(db);
          } else if (state === 'trashed') {
            await db
              .updateTable('asset')
              .set({ status: AssetStatus.Trashed, deletedAt: new Date() })
              .where('id', '=', unrelated.id)
              .execute();
          }
          const currentCandidate = (await recovery.findCandidates(f.user.id, verified, unrelated.id)).find(
            (row) => row.id === unrelated.id,
          )!;
          expect(
            await recovery.commitVerifiedReuse({ ...authority, candidate: currentCandidate, verified, verifyFinal }),
          ).toEqual({ outcome: 'needs-review', reason: 'edit_bound_asset_required' });
          expect(
            await recovery.commit({
              ...authority,
              reservation: reuseReservation!,
              verified,
              originalFileName: 'render.jpg',
              type: AssetType.Image,
              verifyFinal,
            }),
          ).toEqual({ outcome: 'needs-review', reason: 'edit_bound_asset_required' });
          expect(
            await db.selectFrom('icloud_edit_version').select('id').where('id', '=', accepted.versionId).execute(),
          ).toHaveLength(0);
        }
        // Remove only the isolated unrelated fixture after proving refusal: recovery refuses new import while any managed match remains.
        await db.deleteFrom('asset').where('id', '=', unrelated.id).execute();
        // Restore the original genuine new-asset reservation.
        await sql`UPDATE public.icloud_resource SET \"assetId\"=NULL,\"expectedTarget\"=${reservation!.target}::jsonb,\"promotedPath\"=${reservation!.promotedPath} WHERE id=${resource.id}::uuid`.execute(
          db,
        );
        if (mode === 'supersede-pin') {
          await sql`UPDATE session SET "pinExpiresAt"=clock_timestamp()+interval '2 seconds' WHERE id=${f.auth.session!.id}::uuid`.execute(
            db,
          );
          const entered = Promise.withResolvers<void>(),
            release = Promise.withResolvers<void>();
          let blockerPid = 0;
          const blocker = db.connection().execute((connection) =>
            connection.transaction().execute(async (tx) => {
              blockerPid = (await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(tx)).rows[0].pid;
              await tx
                .selectFrom('asset_local_effect_stream')
                .select('ownerId')
                .where('ownerId', '=', f.user.id)
                .forUpdate()
                .execute();
              entered.resolve();
              await release.promise;
            }),
          );
          await entered.promise;
          const pending = commit();
          try {
            await vi.waitFor(async () =>
              expect(
                (
                  await sql<{ count: number }>`SELECT count(*)::int AS count FROM pg_stat_activity
              WHERE datname=current_database() AND ${blockerPid}=ANY(pg_blocking_pids(pid))`.execute(db)
                ).rows[0].count,
              ).toBeGreaterThan(0),
            );
            await vi.waitFor(
              async () =>
                expect(
                  (
                    await sql<{
                      expired: boolean;
                    }>`SELECT "pinExpiresAt"<=clock_timestamp() AS expired FROM session WHERE id=${f.auth.session!.id}::uuid`.execute(
                      db,
                    )
                  ).rows[0].expired,
                ).toBe(true),
              { timeout: 3000 },
            );
          } finally {
            release.resolve();
          }
          await blocker;
          expect(await pending).toEqual({ outcome: 'needs-review', reason: 'edit_evidence_unavailable' });
          expect(
            (await db.selectFrom('asset').select('status').where('id', '=', priorRender!).executeTakeFirstOrThrow())
              .status,
          ).toBe(AssetStatus.Active);
          expect(
            await db.selectFrom('icloud_edit_version').select('id').where('id', '=', accepted.versionId).execute(),
          ).toHaveLength(0);
          await sql`UPDATE session SET "pinExpiresAt"=clock_timestamp()+interval '1 hour' WHERE id=${f.auth.session!.id}::uuid`.execute(
            db,
          );
        }
        const result = await commit();
        expect(result.outcome).toBe('imported');
        if (priorRender)
          expect(
            (await db.selectFrom('asset').select('status').where('id', '=', priorRender).executeTakeFirstOrThrow())
              .status,
          ).toBe(AssetStatus.Trashed);
        expect(
          (
            await db
              .selectFrom('icloud_edit_version')
              .selectAll()
              .where('id', '=', accepted.versionId)
              .executeTakeFirstOrThrow()
          ).sha256,
        ).toEqual(verified.sha256);
        // A healthy source is protected even with manual takeOver.
        await expect(
          edits.baseline(f.auth, { ...f.baseline, requestId: randomUUID(), expectedGeneration: 2, takeOver: true }),
        ).rejects.toThrow('edit_item_claimed');
        const syncClaim = (await identities.claims(f.user.id, [ITEM]))[0];
        await identities.release(f.user.id, [syncClaim.id], `icloud-sync:${connection.id}`);
        await expect(
          edits.baseline(f.auth, { ...f.baseline, requestId: randomUUID(), expectedGeneration: 2, takeOver: true }),
        ).rejects.toThrow('edit_owner_held');
        await sync.update(connection.id, f.user.id, { state: 'error' });
        await expect(
          edits.baseline(f.auth, { ...f.baseline, requestId: randomUUID(), expectedGeneration: 2 }),
        ).rejects.toThrow('edit_owner_held');
        const next = await edits.baseline(f.auth, {
          ...f.baseline,
          requestId: randomUUID(),
          expectedGeneration: 2,
          takeOver: true,
        });
        expect(next.generation).toBe(3);
        expect((await commit()).reason).toBe('lease_changed'); // Existing disconnected-source first-commit admission remains refused.
        await sync.update(connection.id, f.user.id, { state: 'connected' });
        if (mode === 'supersede-pin') {
          const before = await db
            .selectFrom('asset_local_effect_stream')
            .selectAll()
            .where('ownerId', '=', f.user.id)
            .executeTakeFirstOrThrow();
          const protectedReplay = await commit();
          expect(protectedReplay).toMatchObject({ outcome: 'needs-review', reason: 'mapped_asset_identity_changed' });
          expect((await sync.resource(resource.id))!.status).toBe('committed');
          expect(
            await db
              .selectFrom('asset_local_effect_stream')
              .selectAll()
              .where('ownerId', '=', f.user.id)
              .executeTakeFirstOrThrow(),
          ).toEqual(before);
        } else {
          expect((await commit()).reason).toBe('already_committed');
        }
        // The existing finalizer drains the immutable committed result rather than republishing it.
        const committed = (await sync.resource(resource.id))!;
        await sync.clearOutbox(committed);
        let cleanup = 0;
        expect(
          await sync.finalize(committed, () => {
            cleanup++;
            return Promise.resolve();
          }),
        ).toBe(true);
        expect(cleanup).toBe(1);
        expect(
          (
            await db
              .selectFrom('icloud_edit_authority')
              .select('currentVersionId')
              .where('ownerId', '=', f.user.id)
              .executeTakeFirstOrThrow()
          ).currentVersionId,
        ).toBe(next.versionId);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
});
