import { createUserAdmin, getMyUser, login, LoginResponseDto } from '@frameleaf/sdk';
import { createUserDto } from 'src/fixtures.js';
import { errorDto } from 'src/responses.js';
import { app, asBearerAuth, utils } from 'src/utils.js';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

const readPreferences = (token: string) => request(app).get('/users/me/preferences').set(bearer(token));
const writePreferences = (token: string, payload: Record<string, unknown>) =>
  request(app).put('/users/me/preferences').set(bearer(token)).send(payload);
const lockSession = (token: string) => request(app).post('/auth/session/lock').set(bearer(token));
const elevateSession = (token: string, pinCode: string) =>
  request(app).post('/auth/session/unlock').set(bearer(token)).send({ pinCode });

describe('/users', () => {
  let adminAccount: LoginResponseDto;
  let memberAccount: LoginResponseDto;

  beforeAll(async () => {
    await utils.resetDatabase();
    adminAccount = await utils.adminSetup({ onboarding: false });

    // Seed an account requiring a password change and authenticate with password_change capability (FL-2100).
    const { email, password } = createUserDto.user2;
    await createUserAdmin(
      { userAdminCreateDto: { ...createUserDto.user2, shouldChangePassword: true } },
      { headers: asBearerAuth(adminAccount.accessToken) },
    );
    memberAccount = await login({ loginCredentialDto: { email, password, capabilities: ['password_change'] } });
  });

  it('rejects login when password_change is required and the client omits that capability (FL-2100)', async () => {
    const { email, password } = createUserDto.user2;
    const res = await request(app).post('/auth/login').send({ email, password });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('password_change_required');
  });

  describe('PUT /users/me', () => {
    it('allows clearing a required password change via PUT /users/me and blocks subsequent passwordless updates (FL-1767)', async () => {
      const initial = await getMyUser({ headers: asBearerAuth(memberAccount.accessToken) });
      expect(initial.shouldChangePassword).toBe(true);

      const firstUpdate = await request(app)
        .put('/users/me')
        .set(bearer(memberAccount.accessToken))
        .send({ password: 'super-secret' });
      expect(firstUpdate.status).toBe(200);
      expect(firstUpdate.body).toMatchObject({
        email: memberAccount.userEmail,
        shouldChangePassword: false,
      });

      const verifiedLogin = await login({
        loginCredentialDto: { email: memberAccount.userEmail, password: 'super-secret' },
      });
      expect(verifiedLogin.accessToken).toBeDefined();

      // Once no change is due, changing password without supplying the current password is refused.
      const rejectedUpdate = await request(app)
        .put('/users/me')
        .set(bearer(memberAccount.accessToken))
        .send({ password: 'another-secret' });
      expect(rejectedUpdate.status).toBe(400);

      const stillValid = await login({
        loginCredentialDto: { email: memberAccount.userEmail, password: 'super-secret' },
      });
      expect(stillValid.accessToken).toBeDefined();
    });
  });

  describe('PUT /users/me/preferences savedSearches (FL-49)', () => {
    it('persists user saved searches privately without exposing them to administrators', async () => {
      const savedSearches = [{ name: 'Beach', query: { filter: { city: { eq: 'Lisbon' } } } }];
      const res = await writePreferences(memberAccount.accessToken, { savedSearches });
      expect(res.status).toBe(200);
      expect(res.body.savedSearches).toEqual(savedSearches);

      const adminRead = await request(app)
        .get(`/admin/users/${memberAccount.userId}/preferences`)
        .set(bearer(adminAccount.accessToken));
      expect(adminRead.status).toBe(200);
      expect(adminRead.body.savedSearches).toEqual([]);
    });

    it('rejects duplicate saved search names case-insensitively', async () => {
      const res = await writePreferences(memberAccount.accessToken, {
        savedSearches: [
          { name: 'A', query: {} },
          { name: 'a', query: {} },
        ],
      });
      expect(res.status).toBe(400);
    });
  });

  describe('PUT /users/me/preferences Locked rules (FL-67)', () => {
    const accountEmail = 'locked-rules@example.com';
    const accountPassword = 'locked-rules-password';
    const accountPin = '246810';
    let ownerAccount: LoginResponseDto;
    let suppressedTagId: string;

    beforeAll(async () => {
      ownerAccount = await utils.userSetup(adminAccount.accessToken, {
        email: accountEmail,
        name: 'Locked Rules',
        password: accountPassword,
      });

      const pinRes = await request(app)
        .post('/auth/pin-code')
        .set(bearer(ownerAccount.accessToken))
        .send({ pinCode: accountPin });
      expect(pinRes.status).toBe(204);

      const [tag] = await utils.upsertTags(ownerAccount.accessToken, ['FL-67 Locked']);
      suppressedTagId = tag.id;
    });

    it('refuses Locked rule edits when the session is not elevated', async () => {
      await lockSession(ownerAccount.accessToken);
      const res = await writePreferences(ownerAccount.accessToken, {
        privacy: { suppression: { tagIds: [suppressedTagId] } },
      });
      expect(res.status).toBe(403);
      expect(res.body).toEqual(errorDto.forbidden('Unlock with your PIN before changing Locked rules'));
    });

    it('enforces optimistic revision locking on Locked rule updates', async () => {
      const unlockRes = await elevateSession(ownerAccount.accessToken, accountPin);
      expect(unlockRes.status).toBe(204);

      const snapshot = await readPreferences(ownerAccount.accessToken);
      expect(snapshot.status).toBe(200);
      const initialRevision = snapshot.body.revision;
      expect(initialRevision).toEqual(expect.any(String));

      const updated = await writePreferences(ownerAccount.accessToken, {
        expectedRevision: initialRevision,
        privacy: { suppression: { tagIds: [suppressedTagId] } },
      });
      expect(updated.status).toBe(200);
      expect(updated.body.privacy.suppression.tagIds).toEqual([suppressedTagId]);
      expect(updated.body.revision).not.toBe(initialRevision);

      const stale = await writePreferences(ownerAccount.accessToken, {
        expectedRevision: initialRevision,
        privacy: { suppression: { tagIds: [] } },
      });
      expect(stale.status).toBe(409);
      expect(stale.body).toEqual(
        errorDto.conflict(
          'These preferences changed after they were loaded. Load the latest preferences and try again.',
        ),
      );

      const verified = await readPreferences(ownerAccount.accessToken);
      expect(verified.body.privacy.suppression.tagIds).toEqual([suppressedTagId]);
    });

    it('redacts Locked rule ids for un-elevated sessions while preserving scope', async () => {
      const firstUnlockRes = await elevateSession(ownerAccount.accessToken, accountPin);
      expect(firstUnlockRes.status).toBe(204);
      await writePreferences(ownerAccount.accessToken, {
        privacy: { suppression: { tagIds: [suppressedTagId], scope: 'owned' } },
      });

      const peerSession = await login({ loginCredentialDto: { email: accountEmail, password: accountPassword } });
      const peerPrefs = await readPreferences(peerSession.accessToken);
      expect(peerPrefs.status).toBe(200);
      expect(peerPrefs.body.privacy.suppression).toEqual({
        tagIds: [],
        personIds: [],
        petIds: [],
        scope: 'owned',
      });

      await lockSession(ownerAccount.accessToken);
      const lockedPrefs = await readPreferences(ownerAccount.accessToken);
      expect(lockedPrefs.body.privacy.suppression.tagIds).toEqual([]);

      const secondUnlockRes = await elevateSession(ownerAccount.accessToken, accountPin);
      expect(secondUnlockRes.status).toBe(204);
      const revealedPrefs = await readPreferences(ownerAccount.accessToken);
      expect(revealedPrefs.body.privacy.suppression.tagIds).toEqual([suppressedTagId]);
    });
  });
});
