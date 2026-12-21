import { getConfig, LoginResponseDto } from '@frameleaf/sdk';
import { createUserDto } from 'src/fixtures.js';
import { errorDto } from 'src/responses.js';
import { app, asBearerAuth, utils } from 'src/utils.js';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

const fetchConfig = (token: string) => getConfig({ headers: asBearerAuth(token) });

const fetchCredentials = async (token: string) => {
  const res = await request(app).get('/admin/config/credentials').set(bearer(token));
  expect(res.status).toBe(200);
  return res.body as Array<{ name: string; configured: boolean }>;
};

const putCredential = (token: string, key: string, value: string) =>
  request(app).put(`/admin/config/credentials/${key}`).set(bearer(token)).send({ value });

const removeCredential = (token: string, key: string) =>
  request(app).delete(`/admin/config/credentials/${key}`).set(bearer(token));

describe('/system-config', () => {
  let adminAccount: LoginResponseDto;
  let memberAccount: LoginResponseDto;

  beforeAll(async () => {
    await utils.resetDatabase();
    adminAccount = await utils.adminSetup();
    memberAccount = await utils.userSetup(adminAccount.accessToken, createUserDto.user1);
  });

  describe('PUT /system-config', () => {
    it('returns the persisted configuration on update and revert', async () => {
      const baseline = await fetchConfig(adminAccount.accessToken);
      const modified = { ...baseline, server: { ...baseline.server, loginPageMessage: 'Updated login message' } };

      const applyRes = await request(app).put('/system-config').set(bearer(adminAccount.accessToken)).send(modified);
      expect(applyRes.status).toBe(200);
      expect(applyRes.body).toEqual(modified);

      const revertRes = await request(app).put('/system-config').set(bearer(adminAccount.accessToken)).send(baseline);
      expect(revertRes.status).toBe(200);
      expect(revertRes.body).toEqual(baseline);
    });

    // FL-80: automatic release checks can be toggled on and off by administrators
    it('toggles automatic version checks on and off', async () => {
      const baseline = await fetchConfig(adminAccount.accessToken);

      const turnedOn = { ...baseline, newVersionCheck: { ...baseline.newVersionCheck, enabled: true } };
      const onRes = await request(app).put('/system-config').set(bearer(adminAccount.accessToken)).send(turnedOn);
      expect(onRes.status).toBe(200);
      expect(onRes.body).toEqual(turnedOn);
      await expect(fetchConfig(adminAccount.accessToken)).resolves.toEqual(turnedOn);

      const turnedOff = { ...baseline, newVersionCheck: { ...baseline.newVersionCheck, enabled: false } };
      const offRes = await request(app).put('/system-config').set(bearer(adminAccount.accessToken)).send(turnedOff);
      expect(offRes.status).toBe(200);
      expect(offRes.body).toEqual(turnedOff);
    });

    // FL-71: update-check frequency supports daily/weekly and rejects unsupported intervals
    it('persists valid update-check frequencies and rejects unknown ones', async () => {
      const baseline = await fetchConfig(adminAccount.accessToken);
      expect(baseline.newVersionCheck.frequency).toBe('daily');

      const weeklyConfig = { ...baseline, newVersionCheck: { ...baseline.newVersionCheck, frequency: 'weekly' } };
      const saved = await request(app).put('/system-config').set(bearer(adminAccount.accessToken)).send(weeklyConfig);
      expect(saved.status).toBe(200);
      await expect(fetchConfig(adminAccount.accessToken)).resolves.toEqual(weeklyConfig);

      const invalidConfig = { ...baseline, newVersionCheck: { ...baseline.newVersionCheck, frequency: 'hourly' } };
      const rejected = await request(app)
        .put('/system-config')
        .set(bearer(adminAccount.accessToken))
        .send(invalidConfig);
      expect(rejected.status).toBe(400);
    });

    it('rejects an invalid storage template expression', async () => {
      const current = await fetchConfig(adminAccount.accessToken);
      const res = await request(app)
        .put('/system-config')
        .set(bearer(adminAccount.accessToken))
        .send({
          ...current,
          storageTemplate: { enabled: true, hashVerificationEnabled: true, template: '{{foo}}' },
        });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(errorDto.badRequest(expect.stringContaining('Invalid storage template')));
    });

    it('rejects stale revision writes on /admin/config/revision without clobbering newer updates', async () => {
      const peerAdmin = await utils.userSetup(adminAccount.accessToken, {
        email: 'settings-second-admin@example.com',
        name: 'Second administrator',
        password: 'password',
        isAdmin: true,
      });

      const snapshot = await request(app).get('/admin/config/revision').set(bearer(adminAccount.accessToken));
      expect(snapshot.status).toBe(200);

      const firstWrite = await request(app)
        .put('/admin/config/revision')
        .set(bearer(peerAdmin.accessToken))
        .send({
          config: {
            ...snapshot.body.config,
            trash: { ...snapshot.body.config.trash, days: snapshot.body.config.trash.days + 1 },
          },
          expectedRevision: snapshot.body.revision,
        });
      expect(firstWrite.status).toBe(200);
      expect(firstWrite.body.revision).not.toBe(snapshot.body.revision);

      const staleWrite = await request(app)
        .put('/admin/config/revision')
        .set(bearer(adminAccount.accessToken))
        .send({
          config: {
            ...snapshot.body.config,
            trash: { ...snapshot.body.config.trash, days: snapshot.body.config.trash.days + 2 },
          },
          expectedRevision: snapshot.body.revision,
        });
      expect(staleWrite.status).toBe(409);

      const latest = await request(app).get('/admin/config/revision').set(bearer(adminAccount.accessToken));
      expect(latest.status).toBe(200);
      expect(latest.body.revision).toBe(firstWrite.body.revision);
      expect(latest.body.config.trash.days).toBe(firstWrite.body.config.trash.days);
    });
  });

  describe('/admin/config/credentials (FL-67)', () => {
    const credentialName = 'oauth-client-secret';
    const secretValue = 'fl67-write-only-client-secret';

    it('lists all managed credentials with their configured status only', async () => {
      await removeCredential(adminAccount.accessToken, credentialName);
      const list = await fetchCredentials(adminAccount.accessToken);
      expect(list).toHaveLength(3);
      expect(list).toEqual(
        expect.arrayContaining([
          { name: 'smtp-password', configured: false },
          { name: credentialName, configured: false },
          { name: 'cloud-backup-s3-secret-key', configured: false },
        ]),
      );
    });

    it('stores a write-only credential without exposing its plaintext anywhere', async () => {
      const res = await putCredential(adminAccount.accessToken, credentialName, secretValue);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ name: credentialName, configured: true });

      expect(await fetchCredentials(adminAccount.accessToken)).toContainEqual({
        name: credentialName,
        configured: true,
      });

      const [sysConfigRes, adminConfigRes] = await Promise.all([
        request(app).get('/system-config').set(bearer(adminAccount.accessToken)),
        request(app).get('/admin/config').set(bearer(adminAccount.accessToken)),
      ]);
      expect(sysConfigRes.status).toBe(200);
      expect(sysConfigRes.body.oauth).toMatchObject({ clientSecret: '', clientSecretConfigured: true });
      expect(JSON.stringify(sysConfigRes.body)).not.toContain(secretValue);
      expect(JSON.stringify(adminConfigRes.body)).not.toContain(secretValue);
    });

    it('preserves stored credentials when saving back a redacted configuration', async () => {
      await putCredential(adminAccount.accessToken, credentialName, secretValue);
      const redacted = await fetchConfig(adminAccount.accessToken);

      const saved = await request(app).put('/system-config').set(bearer(adminAccount.accessToken)).send(redacted);
      expect(saved.status).toBe(200);
      expect(saved.body.oauth).toMatchObject({ clientSecret: '', clientSecretConfigured: true });
      expect(await fetchCredentials(adminAccount.accessToken)).toContainEqual({
        name: credentialName,
        configured: true,
      });
    });

    it('clears a stored credential via DELETE', async () => {
      await putCredential(adminAccount.accessToken, credentialName, secretValue);

      const cleared = await removeCredential(adminAccount.accessToken, credentialName);
      expect(cleared.status).toBe(200);
      expect(cleared.body).toEqual({ name: credentialName, configured: false });

      expect(await fetchCredentials(adminAccount.accessToken)).toContainEqual({
        name: credentialName,
        configured: false,
      });
      const current = await fetchConfig(adminAccount.accessToken);
      expect(current.oauth).toMatchObject({ clientSecret: '', clientSecretConfigured: false });
    });

    it('rejects whitespace-only credential values', async () => {
      const res = await putCredential(adminAccount.accessToken, credentialName, ' '.repeat(3));
      expect(res.status).toBe(400);
    });

    it('forbids non-admin accounts from reading or mutating credentials', async () => {
      const [getRes, putRes, delRes] = await Promise.all([
        request(app).get('/admin/config/credentials').set(bearer(memberAccount.accessToken)),
        putCredential(memberAccount.accessToken, credentialName, secretValue),
        removeCredential(memberAccount.accessToken, credentialName),
      ]);
      expect(getRes.status).toBe(403);
      expect(putRes.status).toBe(403);
      expect(delRes.status).toBe(403);
    });
  });
});
