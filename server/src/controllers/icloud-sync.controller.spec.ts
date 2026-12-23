import { UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { ICloudSyncController } from 'src/controllers/icloud-sync.controller.js';
import { ICloudConfigSchema } from 'src/dtos/icloud-sync.dto.js';
import { getAuthenticatedOptions } from 'src/middleware/auth.guard.js';
import { ICloudSyncService } from 'src/services/icloud-sync.service.js';
import { ControllerContext, controllerSetup } from 'test/utils.js';

describe('iCloud API authorization and input boundaries', () => {
  let context: ControllerContext;
  const ownerId = randomUUID(),
    id = randomUUID();
  const repository = {
    get: vi.fn(),
    ownerUploadsPaused: vi.fn().mockResolvedValue(false),
    list: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    counts: vi.fn(),
    latestOperation: vi.fn(),
    remove: vi.fn(),
  };
  const logger = { setContext: vi.fn(), log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const transport = { enabled: () => true, authenticate: vi.fn() };
  const staging = { root: vi.fn() };
  const weekly = {
    status: vi.fn().mockResolvedValue({
      enabled: false,
      includeProtected: false,
      available: false,
      regrantRequired: false,
      executionAvailable: false,
    }),
    setAuthority: vi.fn(),
  };
  beforeAll(async () => {
    const service = new ICloudSyncService(
      repository as never,
      transport as never,
      staging as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      logger as never,
      {} as never,
      {} as never,
      {} as never,
      weekly as never,
      { schedule: vi.fn() } as never,
    );
    context = await controllerSetup(
      ICloudSyncController,
      [{ provide: ICloudSyncService, useValue: service }],
      [
        // stands in for the via middleware: the edge worker vouches that this request arrived over https
        (request, _response, next) => {
          if (request.headers['x-test-edge-https']) {
            (request as { frameleafForwarded?: unknown }).frameleafForwarded = { proto: 'https', for: '192.168.1.20' };
          }
          next();
        },
      ],
    );
  });
  afterAll(async () => {
    await context.close();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    context.reset();
    context.authenticate.mockResolvedValue({ user: { id: ownerId }, session: { hasElevatedPermission: false } });
    repository.list.mockResolvedValue([]);
    repository.latestOperation.mockResolvedValue(undefined);
    repository.get.mockImplementation((_id, owner) =>
      Promise.resolve(owner === ownerId ? { id, ownerId, config: ICloudConfigSchema.parse({}) } : undefined),
    );
  });
  it('keeps the server-wide running count for administrators', () => {
    expect(
      getAuthenticatedOptions(new Reflector(), ICloudSyncController.prototype.getICloudSyncActivity),
    ).toMatchObject({ admin: true });
  });
  it('validates explicit weekly consent without accepting private bindings or API-key authority', async () => {
    const input = { enabled: true, includeProtected: false, requestKey: randomUUID() };
    await request(context.getHttpServer())
      .patch('/icloud-sync/connections/not-a-uuid/identity-reuse-authority')
      .send(input)
      .expect(400);
    await request(context.getHttpServer())
      .patch(`/icloud-sync/connections/${id}/identity-reuse-authority`)
      .send({ ...input, grantGeneration: 1 })
      .expect(400);
    await request(context.getHttpServer())
      .patch(`/icloud-sync/connections/${id}/identity-reuse-authority`)
      .send({ ...input, enabled: false, includeProtected: true })
      .expect(400);
    await request(context.getHttpServer())
      .patch(`/icloud-sync/connections/${id}/identity-reuse-authority`)
      .send({ ...input, requestKey: 'invalid' })
      .expect(400);
    context.authenticate.mockResolvedValue({ user: { id: ownerId }, session: {}, apiKey: {} });
    await request(context.getHttpServer())
      .patch(`/icloud-sync/connections/${id}/identity-reuse-authority`)
      .send(input)
      .expect(403);
    expect(weekly.setAuthority).not.toHaveBeenCalled();
    expect(transport.authenticate).not.toHaveBeenCalled();
  });

  it('requires authentication and rejects malformed IDs and unknown configuration keys', async () => {
    context.authenticate.mockRejectedValueOnce(new UnauthorizedException());
    await request(context.getHttpServer()).get('/icloud-sync/connections').expect(401);
    await request(context.getHttpServer())
      .patch('/icloud-sync/connections/not-a-uuid')
      .send({ label: 'Photos' })
      .expect(400);
    await request(context.getHttpServer())
      .post('/icloud-sync/connections')
      .send({ label: 'Photos', config: { shellCommand: 'touch /tmp/pwn' } })
      .expect(400);
    expect(repository.create).not.toHaveBeenCalled();
  });
  it('refuses a review accept that names neither photos nor all of them', async () => {
    await request(context.getHttpServer()).post(`/icloud-sync/connections/${id}/review/accept`).send({}).expect(400);
    await request(context.getHttpServer())
      .get(`/icloud-sync/connections/${id}/review`)
      .query({ size: 1000 })
      .expect(400);
  });
  it('rejects malformed challenges and plaintext HTTP before sending credentials to Apple', async () => {
    await request(context.getHttpServer())
      .post(`/icloud-sync/connections/${id}/auth`)
      .send({ action: 'two-factor', code: '123' })
      .expect(400);
    await request(context.getHttpServer())
      .post(`/icloud-sync/connections/${id}/auth`)
      .send({ action: 'login', appleId: 'owner@example.test', password: 'private-password' })
      .expect(400);
    expect(transport.authenticate).not.toHaveBeenCalled();
  });
  it('takes a sign-in that arrived over https through the edge worker, as on the secure home address (FL-2371)', async () => {
    const login = { action: 'login', appleId: 'owner@example.test', password: 'private-password' };
    const plain = await request(context.getHttpServer()).post(`/icloud-sync/connections/${id}/auth`).send(login);
    expect(plain.status).toBe(400);
    expect(plain.body.message).toBe('icloud_requires_https');

    // past the https check: the next refusal is the attempt limit, which this repository does not admit
    const admitAuth = vi.fn().mockResolvedValue(undefined);
    Object.assign(repository, { admitAuth });
    const secure = await request(context.getHttpServer())
      .post(`/icloud-sync/connections/${id}/auth`)
      .set('x-test-edge-https', '1')
      .send(login);
    expect(secure.status).toBe(400);
    expect(secure.body.message).toBe('icloud_auth_rate_limited');
    expect(admitAuth).toHaveBeenCalledTimes(1);
    expect(transport.authenticate).not.toHaveBeenCalled();
  });
  it('removes only through the owner-scoped path and never with a malformed ID', async () => {
    await request(context.getHttpServer()).post('/icloud-sync/connections/not-a-uuid/remove').expect(400);
    expect(repository.remove).not.toHaveBeenCalled();
    repository.remove.mockResolvedValue('still-connected');
    await request(context.getHttpServer()).post(`/icloud-sync/connections/${id}/remove`).expect(400);
    expect(repository.remove).toHaveBeenCalledWith(id, ownerId, expect.any(Function));
    repository.remove.mockResolvedValue('removed');
    await request(context.getHttpServer()).post(`/icloud-sync/connections/${id}/remove`).expect(204);
    context.authenticate.mockResolvedValue({ user: { id: randomUUID() }, session: {} });
    repository.remove.mockClear();
    await request(context.getHttpServer()).post(`/icloud-sync/connections/${id}/remove`).expect(404);
    expect(repository.remove).not.toHaveBeenCalled();
  });
});
