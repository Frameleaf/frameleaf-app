import { Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { AssetLockReason, AssetVisibility, MemoryType, PushEventType, PushPlatform } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MemoryRepository } from 'src/repositories/memory.repository.js';
import { PushDeviceRepository } from 'src/repositories/push-device.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { emptySuppressionPreferences } from 'src/utils/hidden-content.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;

const key = (fill: number) => Buffer.alloc(32, fill).toString('base64url');

const setup = () => {
  const { ctx } = newMediumService(BaseService, {
    database: db,
    real: [SessionRepository, UserRepository],
    mock: [LoggingRepository],
  });
  return { ctx, sut: new PushDeviceRepository(db) };
};

const registration = (userId: string, sessionId: string, overrides: Record<string, unknown> = {}) => ({
  userId,
  sessionId,
  platform: PushPlatform.Ios,
  pushToken: `apns-${randomUUID()}`,
  pushToStartToken: null,
  apnsEnvironment: null,
  publicKey: key(1),
  backupDeviceKey: null,
  disabledEvents: [],
  ...overrides,
});

beforeAll(async () => {
  db = await getKyselyDB();
});

afterAll(async () => {
  await db?.destroy();
});

describe('push device registry (FL-228)', () => {
  it('keeps replacement tokens after late invalid-token answers and removes matching tokens', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { session } = await ctx.newSession({ userId: user.id });
    const device = await sut.upsert(
      registration(user.id, session.id, { pushToken: 'device-old', pushToStartToken: 'start-old' }),
    );
    const activity = await sut.setActivity(device.id, {
      activityId: 'activity-1',
      kind: 'cloud-backup-activation',
      token: 'activity-old',
    });
    await sut.update(session.id, { pushToken: 'device-new', pushToStartToken: 'start-new' });
    await sut.setActivity(device.id, {
      activityId: 'activity-1',
      kind: 'cloud-backup-activation',
      token: 'activity-new',
    });

    await sut.deleteByIds([{ id: device.id, token: 'device-old', platform: 'apns' }]);
    await sut.clearPushToStartTokens([{ id: device.id, token: 'start-old', platform: 'apns' }]);
    await sut.deleteActivitiesByIds([{ id: activity.id, token: 'activity-old', platform: 'apns' }]);
    expect(await sut.getBySession(session.id)).toMatchObject({
      id: device.id,
      pushToken: 'device-new',
      pushToStartToken: 'start-new',
      activities: [{ id: activity.id, token: 'activity-new' }],
    });

    await sut.clearPushToStartTokens([{ id: device.id, token: 'start-new', platform: 'apns' }]);
    await sut.deleteActivitiesByIds([{ id: activity.id, token: 'activity-new', platform: 'apns' }]);
    expect(await sut.getBySession(session.id)).toMatchObject({ pushToStartToken: null, activities: [] });
    await sut.deleteByIds([{ id: device.id, token: 'device-new', platform: 'apns' }]);
    expect(await sut.getBySession(session.id)).toBeUndefined();
  });

  it.each([PushPlatform.Ios, PushPlatform.Android])(
    'keeps tokens after their APNs environment or platform changes to %s',
    async (platform) => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { session } = await ctx.newSession({ userId: user.id });
      const fields = { pushToken: 'device', pushToStartToken: 'start' };
      const device = await sut.upsert(registration(user.id, session.id, { ...fields, apnsEnvironment: 'sandbox' }));
      const activity = await sut.setActivity(device.id, {
        activityId: 'activity-1',
        kind: 'cloud-backup-activation',
        token: 'activity',
      });
      await sut.upsert(registration(user.id, session.id, { ...fields, platform, apnsEnvironment: null }));

      await sut.deleteByIds([{ id: device.id, token: 'device', platform: 'apns-sandbox' }]);
      await sut.clearPushToStartTokens([{ id: device.id, token: 'start', platform: 'apns-sandbox' }]);
      await sut.deleteActivitiesByIds([{ id: activity.id, token: 'activity', platform: 'apns-sandbox' }]);
      expect(await sut.getBySession(session.id)).toMatchObject({
        id: device.id,
        platform,
        pushToken: 'device',
        pushToStartToken: 'start',
        apnsEnvironment: null,
        activities: [{ id: activity.id, token: 'activity' }],
      });
    },
  );

  it('registers one device per session and rotates its tokens in place', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { session } = await ctx.newSession({ userId: user.id });

    const first = await sut.upsert(registration(user.id, session.id, { pushToken: 'apns-1' }));
    const rotated = await sut.upsert(
      registration(user.id, session.id, { pushToken: 'apns-2', pushToStartToken: 'start-1', publicKey: key(2) }),
    );

    expect(rotated.id).toBe(first.id);
    expect(rotated).toMatchObject({ pushToken: 'apns-2', pushToStartToken: 'start-1', publicKey: key(2) });
    expect(await sut.getByUser(user.id)).toHaveLength(1);
  });

  it('keeps the APNs environment of a development build, and changes it in place (FL-302)', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { session } = await ctx.newSession({ userId: user.id });

    await sut.upsert(registration(user.id, session.id, { apnsEnvironment: 'sandbox' }));
    expect(await sut.getBySession(session.id)).toMatchObject({ apnsEnvironment: 'sandbox' });
    const [target] = await sut.getDeliveryTargets([user.id]);
    expect(target).toMatchObject({ apnsEnvironment: 'sandbox' });

    await sut.update(session.id, { apnsEnvironment: null });
    expect(await sut.getBySession(session.id)).toMatchObject({ apnsEnvironment: null });
  });

  it('moves a push token that reappears under a new session instead of keeping two registrations', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { session: old } = await ctx.newSession({ userId: user.id });
    const { session: next } = await ctx.newSession({ userId: user.id });

    await sut.upsert(registration(user.id, old.id, { pushToken: 'same-token' }));
    await sut.upsert(registration(user.id, next.id, { pushToken: 'same-token' }));

    const devices = await sut.getByUser(user.id);
    expect(devices.map(({ sessionId }) => sessionId)).toEqual([next.id]);
  });

  it('keeps a UnifiedPush-only Android device without a push token, moves its endpoint and forgets it when gone (FL-926)', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { session: old } = await ctx.newSession({ userId: user.id });
    const { session: next } = await ctx.newSession({ userId: user.id });
    const endpoint = 'https://ntfy.example.net/upAbCdEfGhIjKl?up=1';
    const unifiedPush = {
      platform: PushPlatform.Android,
      pushToken: null,
      unifiedPushEndpoint: endpoint,
      unifiedPushPublicKey: 'p256dh',
      unifiedPushAuth: 'auth',
    };

    const first = await sut.upsert(registration(user.id, old.id, unifiedPush));
    expect(first).toMatchObject({ pushToken: null, unifiedPushEndpoint: endpoint });
    await expect(sut.hasUnifiedPushDevices()).resolves.toBe(true);
    await expect(sut.getById(first.id)).resolves.toMatchObject({ id: first.id, activities: [] });

    // the same endpoint under a new session (signed in again) replaces the old registration
    const moved = await sut.upsert(registration(user.id, next.id, unifiedPush));
    expect((await sut.getByUser(user.id)).map(({ id }) => id)).toEqual([moved.id]);

    // a late "gone" for a replaced endpoint keeps the device; one for the current endpoint removes it
    await sut.update(next.id, { unifiedPushEndpoint: `${endpoint}&v=2` });
    await sut.deleteGoneUnifiedPush([{ id: moved.id, endpoint }]);
    expect(await sut.getById(moved.id)).toBeDefined();
    await sut.deleteGoneUnifiedPush([{ id: moved.id, endpoint: `${endpoint}&v=2` }]);
    expect(await sut.getById(moved.id)).toBeUndefined();

    // registering again without UnifiedPush clears it
    const { session: third } = await ctx.newSession({ userId: user.id });
    await sut.upsert(registration(user.id, third.id, unifiedPush));
    const cleared = await sut.upsert(registration(user.id, third.id));
    expect(cleared).toMatchObject({ unifiedPushEndpoint: null, unifiedPushPublicKey: null, unifiedPushAuth: null });

    // a device that also has an FCM token keeps it and goes back to the Cloud gateway
    const { session: fourth } = await ctx.newSession({ userId: user.id });
    const both = await sut.upsert(registration(user.id, fourth.id, { ...unifiedPush, pushToken: 'fcm-both' }));
    await sut.deleteGoneUnifiedPush([{ id: both.id, endpoint }]);
    expect(await sut.getById(both.id)).toMatchObject({
      pushToken: 'fcm-both',
      unifiedPushEndpoint: null,
      unifiedPushPublicKey: null,
      unifiedPushAuth: null,
    });

    // a refused FCM token leaves the UnifiedPush route, and clearing that route never strands the device
    const { session: fifth } = await ctx.newSession({ userId: user.id });
    const dual = await sut.upsert(registration(user.id, fifth.id, { ...unifiedPush, pushToken: 'fcm-dual' }));
    await sut.deleteByIds([{ id: dual.id, token: 'fcm-dual', platform: 'fcm' }]);
    expect(await sut.getById(dual.id)).toMatchObject({ pushToken: null, unifiedPushEndpoint: endpoint });
    await expect(sut.update(fifth.id, { unifiedPushEndpoint: null })).resolves.toBeUndefined();
    expect(await sut.getById(dual.id)).toMatchObject({ unifiedPushEndpoint: endpoint });
  });

  it('removes the registration and its Live Activity tokens when the session is deleted (logout, revoke)', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { session } = await ctx.newSession({ userId: user.id });
    const device = await sut.upsert(registration(user.id, session.id));
    await sut.setActivity(device.id, { activityId: 'activity-1', kind: 'cloud-backup-activation', token: 'update-1' });

    await ctx.get(SessionRepository).delete(session.id);

    expect(await sut.getByUser(user.id)).toEqual([]);
    const activities = await db.selectFrom('push_device_activity').where('deviceId', '=', device.id).execute();
    expect(activities).toEqual([]);
  });

  it('removes every registration of an account that is removed', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { session } = await ctx.newSession({ userId: user.id });
    const { session: other } = await ctx.newSession({ userId: user.id });
    await sut.upsert(registration(user.id, session.id));
    await sut.upsert(registration(user.id, other.id));

    expect(await sut.deleteAllForUser(user.id)).toBe(2);
    expect(await sut.getByUser(user.id)).toEqual([]);

    const { session: again } = await ctx.newSession({ userId: user.id });
    await sut.upsert(registration(user.id, again.id));
    await sql`DELETE FROM "user" WHERE id = ${user.id}`.execute(db);
    expect(await db.selectFrom('push_device').where('userId', '=', user.id).execute()).toEqual([]);
  });

  it('keeps one update token per Live Activity and replaces it when ActivityKit rotates it', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { session } = await ctx.newSession({ userId: user.id });
    const device = await sut.upsert(registration(user.id, session.id));

    await sut.setActivity(device.id, { activityId: 'a', kind: 'cloud-backup-activation', token: 'update-1' });
    await sut.setActivity(device.id, { activityId: 'a', kind: 'cloud-backup-activation', token: 'update-2' });

    const [target] = await sut.getDeliveryTargets([user.id]);
    expect(target.activities).toEqual([
      expect.objectContaining({ activityId: 'a', kind: 'cloud-backup-activation', token: 'update-2' }),
    ]);

    expect(await sut.deleteActivity(device.id, 'a')).toBe(true);
    expect((await sut.getDeliveryTargets([user.id]))[0].activities).toEqual([]);
  });

  it('finds delivery targets of the given users only, with their preferences', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { user: other } = await ctx.newUser();
    const { session } = await ctx.newSession({ userId: user.id });
    const { session: otherSession } = await ctx.newSession({ userId: other.id });
    await sut.upsert(registration(user.id, session.id, { disabledEvents: [PushEventType.Memories] }));
    await sut.upsert(registration(other.id, otherSession.id));

    const targets = await sut.getDeliveryTargets([user.id]);
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({ userId: user.id, disabledEvents: [PushEventType.Memories] });
  });

  it('only offers items for a preview that are neither Locked, hidden, sensitive nor trashed', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { asset: ordinary } = await ctx.newAsset({ ownerId: user.id });
    const { asset: locked } = await ctx.newAsset({ ownerId: user.id });
    const { asset: legacyLocked } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });
    const { asset: hidden } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Hidden });
    const { asset: sensitive } = await ctx.newAsset({ ownerId: user.id });
    const { asset: trashed } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
    await db
      .insertInto('asset_lock')
      .values({ assetId: locked.id, reason: AssetLockReason.Marked, lockedBy: user.id })
      .execute();
    await db.updateTable('asset').set({ is_nsfw: true }).where('id', '=', sensitive.id).execute();

    const safe = await sut.getPreviewSafeAssetIds([
      ordinary.id,
      locked.id,
      legacyLocked.id,
      hidden.id,
      sensitive.id,
      trashed.id,
      randomUUID(),
    ]);

    expect([...safe]).toEqual([ordinary.id]);
    expect(await sut.getPreviewSafeAssetIds([])).toEqual(new Set());
  });

  it("keeps items a recipient hides by person or tag out of that recipient's preview only (FL-293)", async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { user: other } = await ctx.newUser();
    const { asset: ordinary } = await ctx.newAsset({ ownerId: user.id });
    const { asset: withPerson } = await ctx.newAsset({ ownerId: user.id });
    const { asset: withTag } = await ctx.newAsset({ ownerId: user.id });
    const { asset: othersWithPerson } = await ctx.newAsset({ ownerId: other.id });
    const { person } = await ctx.newPerson({ ownerId: user.id, name: 'Hidden' });
    await ctx.newAssetFace({ assetId: withPerson.id, personGroupId: person.personGroupId });
    await ctx.newAssetFace({ assetId: othersWithPerson.id, personGroupId: person.personGroupId });
    const { tag: parent } = await ctx.newTag({ userId: user.id, value: 'private' });
    const { tag: child } = await ctx.newTag({ userId: user.id, value: 'private/letters', parentId: parent.id });
    await ctx.newTagAsset({ tagIds: [child.id], assetIds: [withTag.id] });
    const ids = [ordinary.id, withPerson.id, withTag.id, othersWithPerson.id];
    const rules = {
      userId: user.id,
      includeNsfw: false,
      personIds: [person.personGroupId],
      tagIds: [parent.id],
      petIds: [],
    };

    // somebody without such rules sees all four
    expect(await sut.getPreviewSafeAssetIds(ids)).toEqual(new Set(ids));
    // the rules of this recipient, applying to their own items: the person, and the tag through its parent
    expect(await sut.getPreviewSafeAssetIds(ids, { ...rules, scope: 'owned' })).toEqual(
      new Set([ordinary.id, othersWithPerson.id]),
    );
    // applying to everything they can see
    expect(await sut.getPreviewSafeAssetIds(ids, { ...rules, scope: 'visible' })).toEqual(new Set([ordinary.id]));
  });

  it('finds devices whose phone backup went stale, at most once per wake window', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { session } = await ctx.newSession({ userId: user.id });
    const { session: freshSession } = await ctx.newSession({ userId: user.id });
    const staleKey = randomUUID();
    const freshKey = randomUUID();
    const now = Date.now();
    await db
      .insertInto('backup_device')
      .values([
        {
          ownerId: user.id,
          deviceKey: staleKey,
          displayName: 'Phone',
          model: 'Phone',
          platform: 'ios',
          appVersion: '1',
          pendingCount: 3,
          lastSuccessfulBackupAt: new Date(now - 5 * 86_400_000),
        },
        {
          ownerId: user.id,
          deviceKey: freshKey,
          displayName: 'Tablet',
          model: 'Tablet',
          platform: 'ios',
          appVersion: '1',
          pendingCount: 0,
          lastSuccessfulBackupAt: new Date(now - 3_600_000),
        },
      ])
      .execute();
    const stale = await sut.upsert(registration(user.id, session.id, { backupDeviceKey: staleKey }));
    await sut.upsert(registration(user.id, freshSession.id, { backupDeviceKey: freshKey }));

    const cutoff = new Date(now - 2 * 86_400_000);
    const wakeCutoff = new Date(now - 20 * 3_600_000);
    const targets = await sut.getStaleBackupWakeTargets(cutoff, wakeCutoff);
    expect(targets).toEqual([
      expect.objectContaining({ deviceId: stale.id, userId: user.id, backupDeviceKey: staleKey, pendingCount: 3 }),
    ]);

    await sut.markStaleWake([stale.id]);
    expect(await sut.getStaleBackupWakeTargets(cutoff, wakeCutoff)).toEqual([]);
  });

  it("lists the items of a day's On this day memories, best first, and no memory that holds a hidden item (FL-873)", async () => {
    const { ctx } = setup();
    const memories = new MemoryRepository(db);
    const { user } = await ctx.newUser();
    const { user: other } = await ctx.newUser();
    const { asset: good } = await ctx.newAsset({ ownerId: user.id });
    const { asset: best } = await ctx.newAsset({ ownerId: user.id });
    const { asset: locked } = await ctx.newAsset({ ownerId: user.id });
    const { asset: besideLocked } = await ctx.newAsset({ ownerId: user.id });
    const { asset: byRule } = await ctx.newAsset({ ownerId: user.id });
    const { asset: otherDay } = await ctx.newAsset({ ownerId: user.id });
    const { asset: theirs } = await ctx.newAsset({ ownerId: other.id });
    await sql`insert into asset_best_photo_score ("assetId", "ownerId", score, "scoreVersion", "computedAt") values
      (${best.id}::uuid, ${user.id}::uuid, 0.9, 2, now()), (${besideLocked.id}::uuid, ${user.id}::uuid, 0.99, 2, now())`.execute(
      db,
    );
    await sql`insert into asset_lock ("assetId", reason) values (${locked.id}::uuid, 'marked')`.execute(db);
    const { person } = await ctx.newPerson({ ownerId: user.id, name: 'Secret' });
    await ctx.newAssetFace({ assetId: byRule.id, personGroupId: person.personGroupId });
    const day = '2026-12-10';
    const memory = (ownerId: string, year: number, overrides: Record<string, unknown> = {}) => ({
      ownerId,
      type: MemoryType.OnThisDay,
      data: { year },
      memoryAt: new Date(`${year}-12-10T00:00:00.000Z`),
      showAt: new Date(`${day}T00:00:00.000Z`),
      hideAt: new Date(`${day}T23:59:59.999Z`),
      ...overrides,
    });
    await memories.create(memory(user.id, 2020), new Set([good.id]));
    await memories.create(memory(user.id, 2019), new Set([best.id]));
    // a memory with one Locked item, and one a Locked rule hides, are not announced at all
    await memories.create(memory(user.id, 2018), new Set([besideLocked.id, locked.id]));
    await memories.create(memory(user.id, 2017), new Set([byRule.id]));
    // another day's memory and someone else's are not this day's
    await memories.create(
      memory(user.id, 2016, { showAt: new Date('2026-12-11T00:00:00.000Z'), hideAt: null }),
      new Set([otherDay.id]),
    );
    await memories.create(memory(other.id, 2020), new Set([theirs.id]));

    const rules = { ...emptySuppressionPreferences(), userId: user.id, includeNsfw: true };
    const hidden = (personIds: string[]) => ({ hiddenContent: { ...rules, personIds } });
    const items = await memories.getOnThisDayItems(user.id, day, hidden([person.personGroupId]));
    expect(items.map(({ id }) => id)).toEqual([best.id, good.id]);
    // without the rule its memory counts again; the Locked one never does
    const open = await memories.getOnThisDayItems(user.id, day, hidden([]));
    expect(new Set(open.map(({ id }) => id))).toEqual(new Set([best.id, good.id, byRule.id]));
    // as in the owner's memories list: a memory they hid, a type or a day they asked for less of
    const [hiddenMemory] = await sql<{ id: string }>`select id from memory where "ownerId" = ${user.id}::uuid
      and data->>'year' = '2019'`
      .execute(db)
      .then(({ rows }) => rows);
    expect(
      (await memories.getOnThisDayItems(user.id, day, { ...hidden([]), excludeIds: [hiddenMemory.id] })).map(
        ({ id }) => id,
      ),
    ).not.toContain(best.id);
    expect(
      await memories.getOnThisDayItems(user.id, day, { ...hidden([]), excludeTypes: [MemoryType.OnThisDay] }),
    ).toEqual([]);
    expect(await memories.getOnThisDayItems(user.id, day, { ...hidden([]), excludeDates: ['12-10'] })).toEqual([]);
    // a photo of someone the owner asked to see less of is never the preview
    expect(
      (await memories.getOnThisDayItems(user.id, day, { ...hidden([]), excludePersonIds: [person.personGroupId] })).map(
        ({ id }) => id,
      ),
    ).not.toContain(byRule.id);
  });
});
