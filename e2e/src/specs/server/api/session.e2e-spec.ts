import { getSessions, login, type LoginResponseDto, signUpAdmin } from '@frameleaf/sdk';
import { createUserDto, loginDto, signupDto, uuidDto } from 'src/fixtures.js';
import { errorDto } from 'src/responses.js';
import { app, asBearerAuth, utils } from 'src/utils.js';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

const authOf = (token: string) => ({ Authorization: `Bearer ${token}` });
const deleteSession = (token: string, id?: string) =>
  request(app)
    .delete(id ? `/sessions/${id}` : '/sessions')
    .set(authOf(token));

describe('Session management (/sessions)', () => {
  let primary: LoginResponseDto;

  beforeEach(async () => {
    await utils.resetDatabase();
    await signUpAdmin({ signUpDto: signupDto.admin });
    primary = await login({ loginCredentialDto: loginDto.admin });
  });

  it('GET /sessions returns metadata for the active caller session', async () => {
    const res = await request(app).get('/sessions').set(authOf(primary.accessToken));
    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      {
        id: expect.any(String),
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
        current: true,
        isPendingSyncReset: false,
        deviceOS: '',
        deviceType: '',
        appVersion: null,
      },
    ]);
  });

  it('DELETE /sessions clears all sibling sessions while retaining the current one', async () => {
    for (let idx = 0; idx < 5; idx += 1) {
      await login({ loginCredentialDto: loginDto.admin });
    }
    await expect(getSessions({ headers: asBearerAuth(primary.accessToken) })).resolves.toHaveLength(6);

    const res = await deleteSession(primary.accessToken);
    expect(res.status).toBe(204);
    await expect(getSessions({ headers: asBearerAuth(primary.accessToken) })).resolves.toHaveLength(1);
  });

  it('DELETE /sessions/:id rejects unknown session ids', async () => {
    const res = await deleteSession(primary.accessToken, uuidDto.notFound);
    expect(res.status).toBe(400);
    expect(res.body).toEqual(errorDto.badRequest('Not found or no authDevice.delete access'));
  });

  it('DELETE /sessions/:id signs out the current device token', async () => {
    const [active] = await getSessions({ headers: asBearerAuth(primary.accessToken) });
    const signOutRes = await deleteSession(primary.accessToken, active.id);
    expect(signOutRes.status).toBe(204);

    const validateRes = await request(app).post('/auth/validateToken').set(authOf(primary.accessToken));
    expect(validateRes.status).toBe(401);
    expect(validateRes.body).toEqual(errorDto.unauthorized('Invalid user token'));
  });

  // FL-67: revoking another session immediately invalidates its token while keeping the revoker signed in
  it('DELETE /sessions/:id revokes a peer session without disrupting the caller', async () => {
    const peer = await login({ loginCredentialDto: loginDto.admin });
    const list = await getSessions({ headers: asBearerAuth(peer.accessToken) });
    const target = list.find((entry) => !entry.current);
    expect(target).toBeDefined();

    const revokeRes = await deleteSession(peer.accessToken, target!.id);
    expect(revokeRes.status).toBe(204);

    const revoked = await request(app).get('/users/me').set(authOf(primary.accessToken));
    expect(revoked.status).toBe(401);
    expect(revoked.body).toEqual(errorDto.unauthorized('Invalid user token'));

    const active = await request(app).get('/users/me').set(authOf(peer.accessToken));
    expect(active.status).toBe(200);
  });

  // FL-67: accounts cannot revoke another account's session
  it('DELETE /sessions/:id refuses cross-account revocation', async () => {
    const outsider = await utils.userSetup(primary.accessToken, createUserDto.user1);
    const [ownerSession] = await getSessions({ headers: asBearerAuth(primary.accessToken) });

    const attempt = await deleteSession(outsider.accessToken, ownerSession.id);
    expect(attempt.status).toBe(400);
    expect(attempt.body).toEqual(errorDto.badRequest('Not found or no authDevice.delete access'));

    const ownerCheck = await request(app).get('/users/me').set(authOf(primary.accessToken));
    expect(ownerCheck.status).toBe(200);
  });
});
