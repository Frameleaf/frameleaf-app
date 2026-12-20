import { getServerConfig, type LoginResponseDto } from '@frameleaf/sdk';
import { app, utils } from 'src/utils.js';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

describe('System metadata endpoints', () => {
  let adminAccount: LoginResponseDto;

  const authHeaders = () => ({ Authorization: `Bearer ${adminAccount.accessToken}` });

  beforeAll(async () => {
    await utils.resetDatabase();
    adminAccount = await utils.adminSetup({ onboarding: false });
  });

  it('toggles isOnboarded via POST /system-metadata/admin-onboarding', async () => {
    const beforeConfig = await getServerConfig({});
    expect(beforeConfig.isOnboarded).toBe(false);

    const payload = { isOnboarded: true };
    const res = await request(app).post('/system-metadata/admin-onboarding').set(authHeaders()).send(payload);
    expect(res.status).toBe(204);

    const afterConfig = await getServerConfig({});
    expect(afterConfig.isOnboarded).toBe(true);
  });

  it('returns geodata import metadata from GET /system-metadata/reverse-geocoding-state', async () => {
    const res = await request(app).get('/system-metadata/reverse-geocoding-state').set(authHeaders());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ lastUpdate: expect.any(String), lastImportFileName: 'cities500.txt' });
  });
});
