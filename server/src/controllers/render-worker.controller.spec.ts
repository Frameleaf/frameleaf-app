import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { RenderWorkerController } from 'src/controllers/render-worker.controller.js';
import { AssetType, CacheControl } from 'src/enum.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { RenderWorkerService } from 'src/services/render-worker.service.js';
import { StudioResourceService } from 'src/services/studio-resource.service.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import { signInputGrant } from 'src/utils/render-admission.js';
import { StudioDestination } from 'src/utils/studio-resources.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { AuthFactory } from 'test/factories/auth.factory.js';
import { newUuid, newUuidV7 } from 'test/small.factory.js';
import { ControllerContext, automock, controllerSetup, newTestService } from 'test/utils.js';

describe(RenderWorkerController.name, () => {
  let ctx: ControllerContext;
  const service = automock(RenderWorkerService, { args: [{ setContext: () => {} }], strict: false });

  beforeAll(async () => {
    ctx = await controllerSetup(RenderWorkerController, [
      { provide: RenderWorkerService, useValue: service },
      { provide: LoggingRepository, useValue: automock(LoggingRepository, { strict: false }) },
    ]);
    return () => ctx.close();
  });

  /** The longest grant a claim would hand out for a project of `count` library videos. */
  const claimGrant = async (count: number) => {
    const { sut, mocks } = newTestService(StudioResourceService);
    mocks.crypto.signJwt.mockImplementation((...args) => new CryptoRepository().signJwt(...args));
    const auth = AuthFactory.create();
    const assets = Array.from({ length: count }, () =>
      AssetFactory.create({ ownerId: auth.user.id, type: AssetType.Video }),
    );
    mocks.asset.getByIds.mockResolvedValue(assets as never);
    mocks.access.asset.checkOwnerAccess.mockImplementation((_, ids) => Promise.resolve(new Set(ids)));
    mocks.integrityReport.sourceEpochs.mockImplementation((ids) =>
      Promise.resolve(ids.map((assetId) => ({ assetId, ownerId: auth.user.id, epoch: '123456' }))),
    );
    const { manifest } = await sut.resolveProjectResources(auth, {
      projectId: newUuid(),
      ownerId: auth.user.id,
      revision: 3,
      graph: {
        id: 'seq-main',
        tracks: [{ id: 't-video', kind: 'video', clips: assets.map((asset) => ({ assetId: asset.id })) }],
      },
      destination: StudioDestination.Local,
      backgroundRunner: true,
    });
    const operationId = newUuidV7();
    const grants = sut
      .issueReadGrants(manifest, { workerId: newUuid(), sourceEpochs: manifest.sourceEpochs })
      .map((grant) =>
        signInputGrant(
          {
            operationId,
            inputId: grant.key,
            resourceId: grant.id,
            token: grant.token,
            expiresAt: Date.now() + 60_000,
          },
          { claimToken: newUuid(), sessionTokenHash: Buffer.alloc(32, 1) },
        ),
      );
    expect(grants).toHaveLength(count);
    return { operationId, grant: grants.toSorted((a, b) => b.length - a.length)[0] };
  };

  it('tells the claim that its worker has gone (FL-2511)', async () => {
    const gone = Promise.withResolvers<void>();
    const waiting = Promise.withResolvers<void>();
    service.claim.mockImplementation((_session, _dto, signal) => {
      signal!.addEventListener('abort', () => gone.resolve());
      waiting.resolve();
      return gone.promise as Promise<undefined>;
    });
    const claim = request(ctx.getHttpServer())
      .post('/render-workers/claims')
      .set('x-frameleaf-worker-session', 'session')
      .send({});
    claim.end(() => {});
    await waiting.promise;
    claim.abort();
    await gone.promise;
  });

  it('serves every input of a project with 200 sources', async () => {
    const path = join(tmpdir(), `frameleaf-render-input-${newUuid()}`);
    await writeFile(path, 'input bytes');
    service.readInput.mockResolvedValue(
      new FileDownloadResponse({
        path,
        contentType: 'video/mp4',
        cacheControl: CacheControl.PrivateWithoutCache,
      }) as never,
    );
    const { operationId, grant } = await claimGrant(200);
    await request(ctx.getHttpServer())
      .get(`/render-workers/operations/${operationId}/inputs/${grant}`)
      .set('x-frameleaf-worker-session', 'session')
      .expect(200);
    expect(service.readInput).toHaveBeenCalledWith('session', operationId, grant);
  });
});
