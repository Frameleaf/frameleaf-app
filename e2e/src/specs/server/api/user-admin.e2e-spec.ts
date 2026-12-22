import {
  createStack,
  deleteUserAdmin,
  getMyUser,
  getUserAdmin,
  getUserPreferencesAdmin,
  login,
  LoginResponseDto,
  type SessionResponseDto,
} from '@frameleaf/sdk';
import { randomUUID } from 'node:crypto';
import { Socket } from 'socket.io-client';
import { createUserDto } from 'src/fixtures.js';
import { errorDto } from 'src/responses.js';
import { app, asBearerAuth, utils } from 'src/utils.js';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

const resolveCurrentSessionId = async (token: string) => {
  const res = await request(app).get('/sessions').set(bearer(token));
  expect(res.status).toBe(200);
  const active = (res.body as SessionResponseDto[]).find((entry) => entry.current);
  expect(active).toBeDefined();
  return active!.id;
};

describe('/admin/users', () => {
  let socket: Socket;
  let adminAccount: LoginResponseDto;
  let memberAccount: LoginResponseDto;
  let softDeletedAccount: LoginResponseDto;
  let removableAccount: LoginResponseDto;

  beforeAll(async () => {
    await utils.resetDatabase();
    adminAccount = await utils.adminSetup({ onboarding: false });

    [socket, memberAccount, softDeletedAccount, removableAccount] = await Promise.all([
      utils.connectWebsocket(adminAccount.accessToken),
      utils.userSetup(adminAccount.accessToken, createUserDto.user1),
      utils.userSetup(adminAccount.accessToken, createUserDto.user2),
      utils.userSetup(adminAccount.accessToken, createUserDto.user3),
    ]);

    await deleteUserAdmin(
      { id: softDeletedAccount.userId, userAdminDeleteDto: {} },
      { headers: asBearerAuth(adminAccount.accessToken) },
    );
  });

  afterAll(() => {
    utils.disconnectWebsocket(socket);
  });

  describe('GET /admin/users', () => {
    it('excludes soft-deleted users by default and includes them with withDeleted=true', async () => {
      const activeRes = await request(app).get('/admin/users').set(bearer(adminAccount.accessToken));
      expect(activeRes.status).toBe(200);
      expect(activeRes.body).toHaveLength(3);
      expect(activeRes.body).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ email: adminAccount.userEmail }),
          expect.objectContaining({ email: memberAccount.userEmail }),
          expect.objectContaining({ email: removableAccount.userEmail }),
        ]),
      );

      const allRes = await request(app).get('/admin/users?withDeleted=true').set(bearer(adminAccount.accessToken));
      expect(allRes.status).toBe(200);
      expect(allRes.body).toHaveLength(4);
      expect(allRes.body).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ email: adminAccount.userEmail }),
          expect.objectContaining({ email: memberAccount.userEmail }),
          expect.objectContaining({ email: removableAccount.userEmail }),
          expect.objectContaining({ email: softDeletedAccount.userEmail }),
        ]),
      );
    });
  });

  describe('POST /admin/users', () => {
    it('creates an administrator account when isAdmin=true is supplied', async () => {
      const res = await request(app).post('/admin/users').set(bearer(adminAccount.accessToken)).send({
        isAdmin: true,
        email: 'user5@example.com',
        password: 'password123',
        name: 'Immich',
      });

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        email: 'user5@example.com',
        isAdmin: true,
        shouldChangePassword: true,
      });
    });
  });

  describe('PUT /admin/users/:id', () => {
    it('promotes a regular user to administrator', async () => {
      const candidate = await utils.userSetup(adminAccount.accessToken, createUserDto.create('admin2'));
      const res = await request(app)
        .put(`/admin/users/${candidate.userId}`)
        .set(bearer(adminAccount.accessToken))
        .send({ isAdmin: true });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ isAdmin: true });
    });

    it('ignores direct profileImagePath overrides', async () => {
      const res = await request(app)
        .put(`/admin/users/${adminAccount.userId}`)
        .set(bearer(adminAccount.accessToken))
        .send({ profileImagePath: 'invalid.jpg' });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: adminAccount.userId, profileImagePath: '' });
    });

    it('updates display name and bumps updatedAt', async () => {
      const prior = await getUserAdmin(
        { id: adminAccount.userId },
        { headers: asBearerAuth(adminAccount.accessToken) },
      );

      const res = await request(app)
        .put(`/admin/users/${adminAccount.userId}`)
        .set(bearer(adminAccount.accessToken))
        .send({ name: 'Name' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        ...prior,
        updatedAt: expect.any(String),
        name: 'Name',
      });
      expect(res.body.updatedAt).not.toEqual(prior.updatedAt);
    });

    it('updates a user password so the new credentials authenticate', async () => {
      const res = await request(app)
        .put(`/admin/users/${memberAccount.userId}`)
        .set(bearer(adminAccount.accessToken))
        .send({ password: 'super-secret' });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ email: memberAccount.userEmail });

      const revoked = await request(app).get('/users/me').set(bearer(memberAccount.accessToken));
      expect(revoked.status).toBe(401);

      const freshLogin = await login({
        loginCredentialDto: { email: memberAccount.userEmail, password: 'super-secret' },
      });
      expect(freshLogin.accessToken).toBeDefined();
      memberAccount.accessToken = freshLogin.accessToken;

      const profile = await getMyUser({ headers: asBearerAuth(freshLogin.accessToken) });
      expect(profile).toMatchObject({ email: memberAccount.userEmail });
    });

    it('persists avatarColor updates', async () => {
      const res = await request(app)
        .put(`/admin/users/${adminAccount.userId}`)
        .set(bearer(adminAccount.accessToken))
        .send({ avatarColor: 'orange' });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ avatarColor: 'orange' });

      const reloaded = await getUserAdmin(
        { id: adminAccount.userId },
        { headers: asBearerAuth(adminAccount.accessToken) },
      );
      expect(reloaded).toMatchObject({ avatarColor: 'orange' });
    });
  });

  describe('GET /admin/users/:id/pin-code (FL-76)', () => {
    it('reports PIN presence without returning the PIN and restricts access to admins', async () => {
      const initial = await request(app)
        .get(`/admin/users/${memberAccount.userId}/pin-code`)
        .set(bearer(adminAccount.accessToken));
      expect(initial.status).toBe(200);
      expect(initial.body).toEqual({ pinCode: false, twoFactorEnabled: false, passkeys: 0 });

      await request(app)
        .put(`/admin/users/${memberAccount.userId}`)
        .set(bearer(adminAccount.accessToken))
        .send({ pinCode: '123456' });

      const populated = await request(app)
        .get(`/admin/users/${memberAccount.userId}/pin-code`)
        .set(bearer(adminAccount.accessToken));
      expect(populated.body).toEqual({ pinCode: true, twoFactorEnabled: false, passkeys: 0 });

      await request(app)
        .put(`/admin/users/${memberAccount.userId}`)
        .set(bearer(adminAccount.accessToken))
        .send({ pinCode: null });

      const forbidden = await request(app)
        .get(`/admin/users/${memberAccount.userId}/pin-code`)
        .set(bearer(memberAccount.accessToken));
      expect(forbidden.status).toBe(403);
    });
  });

  describe('PUT /admin/users/:id/preferences', () => {
    it('updates memories enabled and download archive size', async () => {
      const initial = await getUserPreferencesAdmin(
        { id: adminAccount.userId },
        { headers: asBearerAuth(adminAccount.accessToken) },
      );
      expect(initial).toMatchObject({ memories: { enabled: true } });

      const memoriesRes = await request(app)
        .put(`/admin/users/${adminAccount.userId}/preferences`)
        .set(bearer(adminAccount.accessToken))
        .send({ memories: { enabled: false } });
      expect(memoriesRes.status).toBe(200);
      expect(memoriesRes.body).toMatchObject({ memories: { enabled: false } });
      await expect(
        getUserPreferencesAdmin({ id: adminAccount.userId }, { headers: asBearerAuth(adminAccount.accessToken) }),
      ).resolves.toMatchObject({ memories: { enabled: false } });

      const archiveRes = await request(app)
        .put(`/admin/users/${adminAccount.userId}/preferences`)
        .set(bearer(adminAccount.accessToken))
        .send({ download: { archiveSize: 1_234_567 } });
      expect(archiveRes.status).toBe(200);
      expect(archiveRes.body).toMatchObject({ download: { archiveSize: 1_234_567 } });
      await expect(
        getUserPreferencesAdmin({ id: adminAccount.userId }, { headers: asBearerAuth(adminAccount.accessToken) }),
      ).resolves.toMatchObject({ download: { archiveSize: 1_234_567 } });
    });
  });

  describe('DELETE /admin/users/:id and POST /admin/users/:id/restore', () => {
    it('soft-deletes an account', async () => {
      const res = await request(app)
        .delete(`/admin/users/${removableAccount.userId}`)
        .set(bearer(adminAccount.accessToken))
        .send({});

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        id: removableAccount.userId,
        updatedAt: expect.any(String),
        deletedAt: expect.any(String),
      });
    });

    it('hard-deletes a user and emits userDelete', async () => {
      const tempUser = await utils.userSetup(adminAccount.accessToken, createUserDto.create('hard-delete-1'));

      const res = await request(app)
        .delete(`/admin/users/${tempUser.userId}`)
        .set(bearer(adminAccount.accessToken))
        .send({ force: true });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        id: tempUser.userId,
        updatedAt: expect.any(String),
        deletedAt: expect.any(String),
      });
      await utils.waitForWebsocketEvent({ event: 'userDelete', id: tempUser.userId, timeout: 5000 });
    });

    it(
      'hard-deletes a user owning stacked assets',
      { timeout: process.env.CI ? 155_000 : 55_000 },
      async ({ signal }) => {
        const stackedOwner = await utils.userSetup(
          adminAccount.accessToken,
          createUserDto.create(`hard-delete-stacked-${randomUUID()}`),
        );

        const [first, second] = await Promise.all([
          utils.createAsset(stackedOwner.accessToken, undefined, { signal }),
          utils.createAsset(stackedOwner.accessToken, undefined, { signal }),
        ]);

        await createStack(
          { stackCreateDto: { assetIds: [first.id, second.id] } },
          { headers: asBearerAuth(stackedOwner.accessToken), signal },
        );
        await utils.waitForAllQueuesFinish(adminAccount.accessToken, signal);

        const res = await request(app)
          .delete(`/admin/users/${stackedOwner.userId}`)
          .set(bearer(adminAccount.accessToken))
          .send({ force: true });

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
          id: stackedOwner.userId,
          updatedAt: expect.any(String),
          deletedAt: expect.any(String),
        });
        await utils.waitForWebsocketEvent({ event: 'userDelete', id: stackedOwner.userId, timeout: 5000, signal });
      },
    );

    it('restores a soft-deleted account to active state', async () => {
      const target = await utils.userSetup(adminAccount.accessToken, createUserDto.create('restore'));
      await deleteUserAdmin(
        { id: target.userId, userAdminDeleteDto: {} },
        { headers: asBearerAuth(adminAccount.accessToken) },
      );

      const res = await request(app)
        .post(`/admin/users/${target.userId}/restore`)
        .set(bearer(adminAccount.accessToken));
      expect(res.status).toBe(200);
      expect(res.body).toEqual(
        expect.objectContaining({
          id: target.userId,
          email: target.userEmail,
          status: 'active',
          deletedAt: null,
        }),
      );
    });
  });

  describe('POST /admin/users create-time PIN and storage label (FL-76)', () => {
    it('stores an initial PIN that unlocks the session and rejects wrong PINs', async () => {
      const payload = { ...createUserDto.create('fl76-create-pin'), shouldChangePassword: false, pinCode: '123456' };
      const created = await request(app).post('/admin/users').set(bearer(adminAccount.accessToken)).send(payload);
      expect(created.status).toBe(201);

      const pinState = await request(app)
        .get(`/admin/users/${created.body.id}/pin-code`)
        .set(bearer(adminAccount.accessToken));
      expect(pinState.body).toEqual({ pinCode: true, twoFactorEnabled: false, passkeys: 0 });

      const { accessToken } = await login({ loginCredentialDto: { email: payload.email, password: payload.password } });

      const okUnlock = await request(app)
        .post('/auth/session/unlock')
        .set(bearer(accessToken))
        .send({ pinCode: '123456' });
      expect(okUnlock.status).toBe(204);

      const badUnlock = await request(app)
        .post('/auth/session/unlock')
        .set(bearer(accessToken))
        .send({ pinCode: '654321' });
      expect(badUnlock.status).toBe(400);
      expect(badUnlock.body).toEqual(errorDto.badRequest('Wrong PIN code'));
    });

    it('rejects duplicate storageLabel values across accounts', async () => {
      const first = await request(app)
        .post('/admin/users')
        .set(bearer(adminAccount.accessToken))
        .send({ ...createUserDto.create('fl76-label-a'), storageLabel: 'fl76-shared-label' });
      expect(first.status).toBe(201);

      const duplicate = await request(app)
        .post('/admin/users')
        .set(bearer(adminAccount.accessToken))
        .send({ ...createUserDto.create('fl76-label-b'), storageLabel: 'fl76-shared-label' });
      expect(duplicate.status).toBe(400);
      expect(duplicate.body).toEqual(errorDto.badRequest('Storage label already in use by another account'));
    });
  });

  describe('DELETE /admin/users/:id/sessions/:sessionId (FL-76)', () => {
    it('forbids non-admin callers', async () => {
      const account = await utils.userSetup(adminAccount.accessToken, createUserDto.create('fl76-session-forbidden'));
      const sessionId = await resolveCurrentSessionId(account.accessToken);

      const res = await request(app)
        .delete(`/admin/users/${account.userId}/sessions/${sessionId}`)
        .set(bearer(account.accessToken));
      expect(res.status).toBe(403);
    });

    it('returns 404 when the session belongs to a different account', async () => {
      const [owner, peer] = await Promise.all([
        utils.userSetup(adminAccount.accessToken, createUserDto.create('fl76-session-owner')),
        utils.userSetup(adminAccount.accessToken, createUserDto.create('fl76-session-other')),
      ]);
      const peerSessionId = await resolveCurrentSessionId(peer.accessToken);

      const res = await request(app)
        .delete(`/admin/users/${owner.userId}/sessions/${peerSessionId}`)
        .set(bearer(adminAccount.accessToken));
      expect(res.status).toBe(404);
      expect(res.body).toEqual(errorDto.notFound('Session not found'));

      const stillValid = await request(app).get('/users/me').set(bearer(peer.accessToken));
      expect(stillValid.status).toBe(200);
    });

    it('revokes a matching session and invalidates its token', async () => {
      const account = await utils.userSetup(adminAccount.accessToken, createUserDto.create('fl76-session-revoke'));
      const sessionId = await resolveCurrentSessionId(account.accessToken);

      const res = await request(app)
        .delete(`/admin/users/${account.userId}/sessions/${sessionId}`)
        .set(bearer(adminAccount.accessToken));
      expect(res.status).toBe(204);

      const check = await request(app).get('/users/me').set(bearer(account.accessToken));
      expect(check.status).toBe(401);
    });
  });

  describe('FL-76 refusal paths and secret redaction', () => {
    const samplePin = '482915';

    const assertRedacted = (payload: unknown) => {
      const serialized = JSON.stringify(payload);
      expect(serialized).not.toMatch(/"(password|pinCode)"/);
      expect(serialized).not.toContain(samplePin);
      expect(serialized).not.toMatch(/\$2[aby]\$/);
    };

    it('forbids non-admins from creating, deleting, or restoring accounts', async () => {
      const createRes = await request(app)
        .post('/admin/users')
        .set(bearer(memberAccount.accessToken))
        .send(createUserDto.create('fl76-by-non-admin'));
      expect(createRes.status).toBe(403);

      const target = await utils.userSetup(adminAccount.accessToken, createUserDto.create('fl76-non-admin-delete'));
      const delRes = await request(app)
        .delete(`/admin/users/${target.userId}`)
        .set(bearer(memberAccount.accessToken))
        .send({});
      expect(delRes.status).toBe(403);

      const restoreRes = await request(app)
        .post(`/admin/users/${softDeletedAccount.userId}/restore`)
        .set(bearer(memberAccount.accessToken));
      expect(restoreRes.status).toBe(403);
    });

    it('requires a non-empty password while OAuth is disabled', async () => {
      const { email, name } = createUserDto.create('fl76-no-password');
      const res = await request(app)
        .post('/admin/users')
        .set(bearer(adminAccount.accessToken))
        .send({ email, name, password: '' });
      expect(res.status).toBe(400);
      expect(res.body).toEqual(errorDto.badRequest('password is required'));
    });

    it('rejects duplicate emails matching active or soft-deleted accounts on create and update', async () => {
      const peer = await utils.userSetup(adminAccount.accessToken, createUserDto.create('fl76-dup-email-update'));

      for (const existingEmail of [createUserDto.user1.email, createUserDto.user2.email]) {
        const createRes = await request(app)
          .post('/admin/users')
          .set(bearer(adminAccount.accessToken))
          .send({ ...createUserDto.create(`fl76-dup-${randomUUID()}`), email: existingEmail });
        expect(createRes.status).toBe(400);
        expect(createRes.body).toEqual(errorDto.badRequest('Email is not available'));

        const updateRes = await request(app)
          .put(`/admin/users/${peer.userId}`)
          .set(bearer(adminAccount.accessToken))
          .send({ email: existingEmail });
        expect(updateRes.status).toBe(400);
        expect(updateRes.body).toEqual(errorDto.badRequest('Email is not available'));
      }
    });

    it('rejects PINs that are not six digits on create and update', async () => {
      const badCreate = await request(app)
        .post('/admin/users')
        .set(bearer(adminAccount.accessToken))
        .send({ ...createUserDto.create('fl76-bad-pin'), pinCode: '12345' });
      expect(badCreate.status).toBe(400);

      const badUpdate = await request(app)
        .put(`/admin/users/${memberAccount.userId}`)
        .set(bearer(adminAccount.accessToken))
        .send({ pinCode: 'abcdef' });
      expect(badUpdate.status).toBe(400);
    });

    it('prevents an administrator from demoting or deleting their own account', async () => {
      const demote = await request(app)
        .put(`/admin/users/${adminAccount.userId}`)
        .set(bearer(adminAccount.accessToken))
        .send({ isAdmin: false });
      expect(demote.status).toBe(400);
      expect(demote.body).toEqual(errorDto.badRequest('Admin status can only be changed by another admin'));

      const selfDelete = await request(app)
        .delete(`/admin/users/${adminAccount.userId}`)
        .set(bearer(adminAccount.accessToken))
        .send({});
      expect(selfDelete.status).toBe(403);

      const reloaded = await getUserAdmin(
        { id: adminAccount.userId },
        { headers: asBearerAuth(adminAccount.accessToken) },
      );
      expect(reloaded.isAdmin).toBe(true);
      expect(reloaded.deletedAt).toBeNull();
    });

    it('never exposes passwords, PINs, or bcrypt hashes in account endpoints or history', async () => {
      const created = await request(app)
        .post('/admin/users')
        .set(bearer(adminAccount.accessToken))
        .send({ ...createUserDto.create('fl76-no-secrets'), pinCode: samplePin });
      expect(created.status).toBe(201);
      assertRedacted(created.body);

      const updated = await request(app)
        .put(`/admin/users/${created.body.id}`)
        .set(bearer(adminAccount.accessToken))
        .send({ pinCode: samplePin, password: 'fl76-new-password' });
      expect(updated.status).toBe(200);
      assertRedacted(updated.body);

      for (const route of [
        `/admin/users/${created.body.id}`,
        '/admin/users',
        `/admin/users/${created.body.id}/history`,
      ]) {
        const res = await request(app).get(route).set(bearer(adminAccount.accessToken));
        expect(res.status).toBe(200);
        assertRedacted(res.body);
      }
    });

    it('drops session elevation when an admin rotates a user PIN and enforces the new PIN', async () => {
      const payload = { ...createUserDto.create('fl76-pin-change'), shouldChangePassword: false, pinCode: '111111' };
      const created = await request(app).post('/admin/users').set(bearer(adminAccount.accessToken)).send(payload);
      expect(created.status).toBe(201);

      const { accessToken } = await login({ loginCredentialDto: { email: payload.email, password: payload.password } });

      await request(app).post('/auth/session/unlock').set(bearer(accessToken)).send({ pinCode: '111111' }).expect(204);
      const before = await request(app).get('/auth/status').set(bearer(accessToken));
      expect(before.body).toMatchObject({ pinCode: true, isElevated: true });

      const rotated = await request(app)
        .put(`/admin/users/${created.body.id}`)
        .set(bearer(adminAccount.accessToken))
        .send({ pinCode: '222222' });
      expect(rotated.status).toBe(200);

      const after = await request(app).get('/auth/status').set(bearer(accessToken));
      expect(after.status).toBe(200);
      expect(after.body).toMatchObject({ pinCode: true, isElevated: false });

      await request(app).post('/auth/session/unlock').set(bearer(accessToken)).send({ pinCode: '222222' }).expect(204);

      const oldPin = await request(app)
        .post('/auth/session/unlock')
        .set(bearer(accessToken))
        .send({ pinCode: '111111' });
      expect(oldPin.status).toBe(400);
      expect(oldPin.body).toEqual(errorDto.badRequest('Wrong PIN code'));
    });

    it('invalidates tokens on soft-delete, blocks login until restore, and requires a fresh login after restore', async () => {
      const creds = createUserDto.create('fl76-delete-restore');
      const account = await utils.userSetup(adminAccount.accessToken, creds);

      const deleted = await request(app)
        .delete(`/admin/users/${account.userId}`)
        .set(bearer(adminAccount.accessToken))
        .send({});
      expect(deleted.status).toBe(200);

      const meWhileDeleted = await request(app).get('/users/me').set(bearer(account.accessToken));
      expect(meWhileDeleted.status).toBe(401);
      const loginWhileDeleted = await request(app)
        .post('/auth/login')
        .send({ email: creds.email, password: creds.password });
      expect(loginWhileDeleted.status).toBe(401);

      const restored = await request(app)
        .post(`/admin/users/${account.userId}/restore`)
        .set(bearer(adminAccount.accessToken));
      expect(restored.status).toBe(200);
      expect(restored.body).toMatchObject({ status: 'active', deletedAt: null });

      const meAfterRestore = await request(app).get('/users/me').set(bearer(account.accessToken));
      expect(meAfterRestore.status).toBe(401);
      const loginAfterRestore = await request(app)
        .post('/auth/login')
        .send({ email: creds.email, password: creds.password });
      expect(loginAfterRestore.status).toBe(201);
    });
  });
});
