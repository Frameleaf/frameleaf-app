import type { LoginResponseDto } from '@frameleaf/sdk';
import { errorDto } from 'src/responses.js';
import { app, utils } from 'src/utils.js';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

const MAINTENANCE_COOKIE_RE = /^frameleaf_maintenance_token=[A-Za-z0-9-_]*\.[A-Za-z0-9-_]*\.[A-Za-z0-9-_]*$/;

const postAction = (action: 'start' | 'end', auth: { bearer?: string; cookie?: string }) => {
  const req = request(app).post('/admin/maintenance');
  if (auth.bearer) {
    req.set('Authorization', `Bearer ${auth.bearer}`);
  }
  if (auth.cookie) {
    req.set('cookie', auth.cookie);
  }
  return req.send({ action });
};

const awaitMaintenanceFlag = async (expectedActive: boolean) => {
  await expect
    .poll(
      async () => {
        const res = await request(app).get('/server/config');
        expect(res.status).toBe(200);
        return Boolean(res.body.maintenanceMode);
      },
      { interval: 500, timeout: 60_000 },
    )
    .toBe(expectedActive);
};

describe('Maintenance mode API (/admin/maintenance)', () => {
  let maintenanceCookie: string | undefined;
  let adminAccount: LoginResponseDto;

  beforeAll(async () => {
    await utils.resetDatabase();
    adminAccount = await utils.adminSetup();
    await utils.resetBackups(adminAccount.accessToken);
  });

  describe('outside maintenance mode', () => {
    it('reports inactive config and status and rejects maintenance login', async () => {
      const [cfgRes, statusRes, loginRes] = await Promise.all([
        request(app).get('/server/config'),
        request(app).get('/admin/maintenance/status').send({ token: 'token' }),
        request(app).post('/admin/maintenance/login').send({ token: 'token' }),
      ]);

      expect(cfgRes.status).toBe(200);
      expect(cfgRes.body.maintenanceMode).toBeFalsy();

      expect(statusRes.status).toBe(200);
      expect(statusRes.body).toEqual({ active: false, action: 'end' });

      expect(loginRes.status).toBe(400);
      expect(loginRes.body).toEqual(errorDto.badRequest('Not in maintenance mode'));
    });
  });

  describe('entering maintenance mode', { concurrent: false }, () => {
    it('treats action=end as a no-op when inactive', async () => {
      const res = await postAction('end', { bearer: adminAccount.accessToken });
      expect(res.status).toBe(201);
    });

    it('starts maintenance mode and sets frameleaf_maintenance_token cookie', async () => {
      const res = await postAction('start', { bearer: adminAccount.accessToken });
      expect(res.status).toBe(201);

      maintenanceCookie = res.headers['set-cookie'][0].split(';', 1)[0];
      expect(maintenanceCookie).toEqual(expect.stringMatching(MAINTENANCE_COOKIE_RE));

      await awaitMaintenanceFlag(true);
    });
  });

  describe('while in maintenance mode', { concurrent: false }, () => {
    it('reports active maintenance in config and status endpoints', async () => {
      const [cfgRes, statusRes] = await Promise.all([
        request(app).get('/server/config'),
        request(app).get('/admin/maintenance/status').send({ token: 'token' }),
      ]);

      expect(cfgRes.status).toBe(200);
      expect(cfgRes.body.maintenanceMode).toBeTruthy();

      expect(statusRes.status).toBe(200);
      expect(statusRes.body).toEqual({ active: true, action: 'start' });
    });

    it('authenticates /admin/maintenance/login with cookie or token and rejects missing credentials', async () => {
      const missing = await request(app).post('/admin/maintenance/login').send({});
      expect(missing.status).toBe(401);
      expect(missing.body).toEqual(errorDto.unauthorized('Missing JWT Token'));

      const viaCookie = await request(app).post('/admin/maintenance/login').set('cookie', maintenanceCookie!).send({});
      expect(viaCookie.status).toBe(201);
      expect(viaCookie.body).toMatchObject({ username: 'Immich Admin' });

      const rawToken = maintenanceCookie!.split('=', 2)[1].trim();
      const viaBody = await request(app).post('/admin/maintenance/login').send({ token: rawToken });
      expect(viaBody.status).toBe(201);
      expect(viaBody.body).toMatchObject({ username: 'Immich Admin' });
    });

    it('treats duplicate action=start requests as a no-op', async () => {
      const res = await postAction('start', { cookie: maintenanceCookie! });
      expect(res.status).toBe(201);
    });
  });

  describe('exiting maintenance mode', { concurrent: false }, () => {
    it('ends maintenance mode and waits for normal workers to resume', async () => {
      const res = await postAction('end', { cookie: maintenanceCookie! });
      expect(res.status).toBe(201);

      await awaitMaintenanceFlag(false);
    }, 90_000);
  });
});
