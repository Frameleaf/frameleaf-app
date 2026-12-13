import { AssetVisibility, LoginResponseDto, lockAssets, updateAssets } from '@frameleaf/sdk';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createUserDto } from 'src/fixtures.js';
import { app, asBearerAuth, testAssetDir, utils } from 'src/utils.js';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

const TOKEN = 'x-frameleaf-frame-token';

/** The status a request is answered with. */
const statusOf = async (pending: PromiseLike<{ status: number }>) => {
  const { status } = await pending;
  return status;
};

/** FL-858: what a paired frame's token opens, and that removing the frame closes it at once. */
describe('/frames', () => {
  let admin: LoginResponseDto;
  let other: LoginResponseDto;
  let shown: string;
  let archived: string;
  let othersPhoto: string;

  const photo = async (accessToken: string, path: string) => {
    const { id } = await utils.createAsset(accessToken, {
      assetData: { filename: path.split('/').at(-1)!, bytes: await readFile(join(testAssetDir, path)) },
    });
    // the administrator may read the queues; the photo is read as its owner
    await utils.waitForAssetReady(admin.accessToken, id, { headers: asBearerAuth(accessToken) });
    return id;
  };

  beforeAll(async () => {
    await utils.resetDatabase();
    admin = await utils.adminSetup();
    other = await utils.userSetup(admin.accessToken, createUserDto.user1);
    shown = await photo(admin.accessToken, 'formats/jpeg/el_torcal_rocks.jpeg');
    archived = await photo(admin.accessToken, 'metadata/gps-position/thompson-springs.jpg');
    othersPhoto = await photo(other.accessToken, 'metadata/gps-position/empty_gps.jpg');
    await updateAssets(
      { assetBulkUpdateDto: { ids: [archived], visibility: AssetVisibility.Archive } },
      { headers: asBearerAuth(admin.accessToken) },
    );
  }, 120_000);

  /** Pairs as a frame with no keyboard does: it shows a code, the administrator types it in. */
  const pair = async (name: string) => {
    const start = await request(app).post('/frames/v1/pair/start').send({ kind: 'browser' });
    expect(start.status).toBe(200);
    const { code, pollId } = start.body as { code: string; pollId: string };

    const waiting = await request(app).post('/frames/v1/pair/poll').send({ pollId });
    expect(waiting.body).toEqual({ paired: false, token: null });

    const claim = await request(app)
      .post('/frames/pair/claim')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ code, name });
    expect(claim.status).toBe(200);

    const done = await request(app).post('/frames/v1/pair/poll').send({ pollId });
    expect(done.body).toEqual({ paired: true, token: expect.any(String) });
    return { id: claim.body.id as string, token: done.body.token as string, code, pollId };
  };

  it('pairs with a code that works once, and gives the token once', async () => {
    const { code, pollId } = await pair('Once');

    const again = await request(app)
      .post('/frames/pair/claim')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ code });
    expect(again.status).toBe(400);
    const { status } = await request(app).post('/frames/v1/pair/poll').send({ pollId });
    expect(status).toBe(404);
  });

  it('reads its own feed and the photos in it, nothing else', async () => {
    const { token } = await pair('Kitchen');

    const feed = await request(app).get('/frames/v1/feed').set(TOKEN, token);
    expect(feed.status).toBe(200);
    expect(feed.body.items.map(({ assetId }: { assetId: string }) => assetId)).toEqual([shown]);

    const look = await request(app).get('/frames/v1/look').set(TOKEN, token);
    expect(look.body).toMatchObject({ intervalSeconds: 60, clock: 'time' });

    const image = await request(app).get(`/frames/v1/assets/${shown}/image`).set(TOKEN, token);
    expect(image.status).toBe(200);
    expect(image.headers['content-type']).toMatch(/^image\//);

    for (const id of [archived, othersPhoto, crypto.randomUUID()]) {
      const { status } = await request(app).get(`/frames/v1/assets/${id}/image`).set(TOKEN, token);
      expect(status, id).toBe(404);
    }
  });

  it('does not open any other endpoint, whichever way the token is sent', async () => {
    const { token } = await pair('Hallway');
    const paths = ['/users/me', '/frames/feed', '/frames/devices', `/assets/${shown}`, `/assets/${shown}/original`];
    for (const path of paths) {
      for (const [header, value] of [
        [TOKEN, token],
        ['Authorization', `Bearer ${token}`],
        ['x-api-key', token],
      ]) {
        const { status } = await request(app).get(path).set(header, value);
        expect(status, `${path} with ${header}`).toBe(401);
      }
    }
    const { status } = await request(app).post('/frames/pair/offer').set(TOKEN, token);
    expect(status).toBe(401);
  });

  it('refuses a token that never paired, and no token', async () => {
    expect(await statusOf(request(app).get('/frames/v1/feed'))).toBe(401);
    expect(await statusOf(request(app).get('/frames/v1/feed').set(TOKEN, 'nope'))).toBe(401);
  });

  it('stops working with the first request after the frame is removed', async () => {
    const { id, token } = await pair('Gone');
    expect(await statusOf(request(app).get('/frames/v1/feed').set(TOKEN, token))).toBe(200);

    const removed = await request(app)
      .delete(`/frames/devices/${id}`)
      .set('Authorization', `Bearer ${admin.accessToken}`);
    expect(removed.status).toBe(204);

    for (const path of ['/frames/v1/feed', '/frames/v1/look', `/frames/v1/assets/${shown}/image`]) {
      const { status, body } = await request(app).get(path).set(TOKEN, token);
      expect(status, path).toBe(410);
      expect(body).toMatchObject({ code: 'frame_removed' });
    }
  });

  it('lets a locked photo go from the feed at once', async () => {
    const { token } = await pair('Study');
    const later = await photo(admin.accessToken, 'metadata/dates/datetimeoriginal-gps.jpg');
    expect(await statusOf(request(app).get(`/frames/v1/assets/${later}/image`).set(TOKEN, token))).toBe(200);
    await lockAssets({ bulkIdsDto: { ids: [later] } }, { headers: asBearerAuth(admin.accessToken) });
    expect(await statusOf(request(app).get(`/frames/v1/assets/${later}/image`).set(TOKEN, token))).toBe(404);
  });
});
