import { createApiKey, LoginResponseDto, Permission } from '@frameleaf/sdk';
import { createUserDto } from 'src/fixtures.js';
import { errorDto } from 'src/responses.js';
import { app, asBearerAuth, utils } from 'src/utils.js';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

const issueKey = (token: string, permissions: Permission[], name = 'managed key') =>
  createApiKey({ apiKeyCreateDto: { name, permissions } }, { headers: asBearerAuth(token) });

const keyFields = (name: string, permissions: Permission[]) => ({
  id: expect.any(String),
  name,
  permissions,
  designPermissions: [],
  mediaPermissions: [],
  createdAt: expect.any(String),
  updatedAt: expect.any(String),
  lastUsedAt: null,
  // FL-655: keys created directly via API do not carry a browser sign-in source.
  signedInFrom: null,
});

const bearer = (session: LoginResponseDto) => ({ Authorization: `Bearer ${session.accessToken}` });

describe('/api-keys API', () => {
  let adminSession: LoginResponseDto;
  let memberSession: LoginResponseDto;

  beforeAll(async () => {
    await utils.resetDatabase();
    adminSession = await utils.adminSetup();
    memberSession = await utils.userSetup(adminSession.accessToken, createUserDto.user1);
  });

  beforeEach(async () => {
    await utils.resetDatabase(['api_key']);
  });

  describe('creating keys (POST /api-keys)', () => {
    it('creates a key with bearer auth and full permissions', async () => {
      const res = await request(app)
        .post('/api-keys')
        .set(bearer(adminSession))
        .send({ name: 'Admin Key', permissions: [Permission.All] });

      expect(res.status).toBe(201);
      expect(res.body).toEqual({
        ...keyFields('Admin Key', [Permission.All]),
        secret: expect.any(String),
        apiKey: expect.any(Object),
      });
    });

    it('allows delegated creation when the calling key holds apiKey.create and requested scopes', async () => {
      const parent = await issueKey(memberSession.accessToken, [Permission.ApiKeyCreate, Permission.ApiKeyRead]);
      const res = await request(app)
        .post('/api-keys')
        .set('x-api-key', parent.secret)
        .send({ name: 'Scoped Key', permissions: [Permission.ApiKeyRead] });

      expect(res.status).toBe(201);
      expect(res.body).toEqual({
        ...keyFields('Scoped Key', [Permission.ApiKeyRead]),
        secret: expect.any(String),
        apiKey: expect.any(Object),
      });
    });

    it.each([
      { label: 'wildcard permission', requested: [Permission.All] },
      { label: 'unheld scope', requested: [Permission.ApiKeyRead] },
    ])('rejects privilege escalation when requesting $label', async ({ requested }) => {
      const narrow = await issueKey(memberSession.accessToken, [Permission.ApiKeyCreate]);
      const res = await request(app)
        .post('/api-keys')
        .set('x-api-key', narrow.secret)
        .send({ name: 'Escalated Key', permissions: requested });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(errorDto.badRequest('Cannot grant permissions you do not have'));
    });
  });

  describe('listing, reading, updating, and deleting keys', () => {
    it('returns an empty list initially and includes created keys afterwards', async () => {
      const emptyRes = await request(app).get('/api-keys').set(bearer(adminSession));
      expect(emptyRes.status).toBe(200);
      expect(emptyRes.body).toEqual([]);

      const created = await Promise.all([
        issueKey(adminSession.accessToken, [Permission.All]),
        issueKey(adminSession.accessToken, [Permission.All]),
        issueKey(adminSession.accessToken, [Permission.All]),
      ]);

      const listRes = await request(app).get('/api-keys').set(bearer(adminSession));
      expect(listRes.status).toBe(200);
      expect(listRes.body).toHaveLength(3);
      expect(listRes.body).toEqual(expect.arrayContaining(created.map(({ id }) => expect.objectContaining({ id }))));
    });

    it('fetches, updates, and deletes an individual key', async () => {
      const created = await issueKey(memberSession.accessToken, [Permission.All], 'initial key');

      const getRes = await request(app).get(`/api-keys/${created.id}`).set(bearer(memberSession));
      expect(getRes.status).toBe(200);
      expect(getRes.body).toEqual(keyFields('initial key', [Permission.All]));

      const updatedScopes = [Permission.ActivityCreate, Permission.ActivityRead, Permission.ActivityUpdate];
      const putRes = await request(app)
        .put(`/api-keys/${created.id}`)
        .set(bearer(memberSession))
        .send({ name: 'renamed key', permissions: updatedScopes });
      expect(putRes.status).toBe(200);
      expect(putRes.body).toEqual(keyFields('renamed key', updatedScopes));

      const delRes = await request(app).delete(`/api-keys/${created.id}`).set(bearer(memberSession));
      expect(delRes.status).toBe(204);
    });
  });

  describe('secret rotation and exposure safeguards (POST /api-keys/:id/rotate, FL-67)', () => {
    it('replaces the secret immediately and invalidates the previous one', async () => {
      const original = await issueKey(memberSession.accessToken, [Permission.All]);
      const preCheck = await request(app).get('/users/me').set('x-api-key', original.secret);
      expect(preCheck.status).toBe(200);

      const rotated = await request(app).post(`/api-keys/${original.id}/rotate`).set(bearer(memberSession));
      expect(rotated.status).toBe(201);
      expect(rotated.body).toMatchObject({ id: original.id, secret: expect.any(String) });
      expect(rotated.body.secret).not.toBe(original.secret);

      const staleCheck = await request(app).get('/users/me').set('x-api-key', original.secret);
      expect(staleCheck.status).toBe(401);
      expect(staleCheck.body).toEqual(errorDto.unauthorized('Invalid API key'));

      const activeCheck = await request(app).get('/users/me').set('x-api-key', rotated.body.secret);
      expect(activeCheck.status).toBe(200);
      expect(activeCheck.body).toMatchObject({ id: memberSession.userId });
    });

    it('blocks rotating another user key without leaking or invalidating its secret', async () => {
      const adminKey = await issueKey(adminSession.accessToken, [Permission.All]);
      const res = await request(app).post(`/api-keys/${adminKey.id}/rotate`).set(bearer(memberSession));

      expect(res.status).toBe(400);
      expect(res.body).toEqual(errorDto.badRequest('API Key not found'));
      expect(JSON.stringify(res.body)).not.toContain(adminKey.secret);

      const stillActive = await request(app).get('/users/me').set('x-api-key', adminKey.secret);
      expect(stillActive.status).toBe(200);
    });

    it('blocks rotation by keys lacking target permissions or the rotate scope', async () => {
      const fullKey = await issueKey(memberSession.accessToken, [Permission.All]);
      const rotateOnly = await issueKey(memberSession.accessToken, [Permission.ApiKeyRotate]);

      const underScoped = await request(app).post(`/api-keys/${fullKey.id}/rotate`).set('x-api-key', rotateOnly.secret);
      expect(underScoped.status).toBe(400);
      expect(underScoped.body).toEqual(
        errorDto.badRequest('Cannot rotate an API Key with permissions you do not have'),
      );

      const stillActive = await request(app).get('/users/me').set('x-api-key', fullKey.secret);
      expect(stillActive.status).toBe(200);

      const targetRead = await issueKey(memberSession.accessToken, [Permission.ApiKeyRead]);
      const callerRead = await issueKey(memberSession.accessToken, [Permission.ApiKeyRead]);
      const noRotate = await request(app).post(`/api-keys/${targetRead.id}/rotate`).set('x-api-key', callerRead.secret);
      expect(noRotate.status).toBe(403);
    });

    it('omits secrets from list and detail responses after creation', async () => {
      const created = await issueKey(memberSession.accessToken, [Permission.All]);
      const responses = await Promise.all([
        request(app).get('/api-keys').set(bearer(memberSession)),
        request(app).get(`/api-keys/${created.id}`).set(bearer(memberSession)),
      ]);

      for (const res of responses) {
        expect(res.status).toBe(200);
        const raw = JSON.stringify(res.body);
        expect(raw).not.toContain(created.secret);
        expect(raw).not.toContain('"secret"');
      }
    });
  });

  describe('API key authentication transport', () => {
    it.each([
      { label: 'x-api-key header', send: (secret: string) => request(app).get('/api-keys').set('x-api-key', secret) },
      { label: 'apiKey query parameter', send: (secret: string) => request(app).get(`/api-keys?apiKey=${secret}`) },
    ])('authenticates via $label', async ({ send }) => {
      const { secret } = await issueKey(memberSession.accessToken, [Permission.All]);
      const res = await send(secret);
      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(1);
    });
  });
});
