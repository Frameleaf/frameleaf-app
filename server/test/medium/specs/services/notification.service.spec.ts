import { Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import {
  AlbumUserRole,
  AssetFileType,
  AssetLockReason,
  AssetMetadataKey,
  JobName,
  JobStatus,
  NotificationLevel,
  NotificationType,
  Permission,
  UserMetadataKey,
} from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { EmailRepository } from 'src/repositories/email.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { NotificationRepository } from 'src/repositories/notification.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { NotificationService } from 'src/services/notification.service.js';
import { IEmailJob } from 'src/types.js';
import { clearConfigCache } from 'src/utils/config.js';
import { AuthFactory } from 'test/factories/auth.factory.js';
import { MediumTestContext, newMediumService } from 'test/medium.factory.js';
import { getActiveForkKyselyDB as getKyselyDB } from 'test/utils.js';

let defaultDatabase: Kysely<DB>;

const setup = (db?: Kysely<DB>) => {
  const { sut, ctx } = newMediumService(NotificationService, {
    database: db || defaultDatabase,
    real: [
      AccessRepository,
      AlbumRepository,
      AssetJobRepository,
      AssetRepository,
      ConfigRepository,
      NotificationRepository,
      SystemMetadataRepository,
      UserRepository,
    ],
    mock: [EmailRepository, EventRepository, JobRepository, LoggingRepository, WebsocketRepository],
  });

  ctx.getMock(EmailRepository).renderEmail.mockResolvedValue({ html: '<html></html>', text: 'text' });
  ctx.getMock(JobRepository).queue.mockResolvedValue();
  ctx.getMock(WebsocketRepository).clientSend.mockReturnValue();

  return { sut, ctx };
};

const nsfwMetadata = (isNsfw: boolean) => ({
  nsfwDetection: {
    status: 'success',
    result: { isNsfw, score: isNsfw ? 0.95 : 0.05, labels: { explicit: isNsfw ? 0.95 : 0.05 } },
  },
});

const enableNsfwHiding = async (ctx: MediumTestContext) => {
  const config = await ctx.getConfig();
  await ctx.updateConfig({
    ...config,
    machineLearning: {
      ...config.machineLearning,
      nsfwDetection: { ...config.machineLearning.nsfwDetection, hideFromLibrary: true },
    },
  });
  clearConfigCache();
};

const newAlbumWithThumbnail = async (ctx: MediumTestContext, { isNsfw }: { isNsfw: boolean }) => {
  const { user: owner } = await ctx.newUser();
  const { user: recipient } = await ctx.newUser();
  const { asset } = await ctx.newAsset({ ownerId: owner.id });
  await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Thumbnail, path: '/path/to/thumbnail.webp' });
  if (isNsfw) {
    await ctx.newMetadata({ assetId: asset.id, key: AssetMetadataKey.MlEnrichment, value: nsfwMetadata(true) });
  }
  const { album } = await ctx.newAlbum({ ownerId: owner.id, albumThumbnailAssetId: asset.id }, [asset.id]);
  await ctx.newAlbumUser({ albumId: album.id, userId: recipient.id });
  return { owner, recipient, asset, album };
};

const getQueuedSendMail = (ctx: MediumTestContext) => {
  const calls = ctx.getMock(JobRepository).queue.mock.calls.filter(([job]) => job.name === JobName.SendMail);
  expect(calls).toHaveLength(1);
  return calls[0][0].data as IEmailJob;
};

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

beforeEach(() => {
  clearConfigCache();
});

describe(NotificationService.name, () => {
  describe('handleAlbumInvite', () => {
    it('should blank the album thumbnail when it is NSFW', async () => {
      const { sut, ctx } = setup();
      await enableNsfwHiding(ctx);
      const { recipient, album, owner } = await newAlbumWithThumbnail(ctx, { isNsfw: true });

      await sut.handleAlbumInvite({ id: album.id, recipientId: recipient.id, senderName: owner.name });

      expect(getQueuedSendMail(ctx).imageAttachments).toBeUndefined();
    });

    it('should keep the album thumbnail when it is safe', async () => {
      const { sut, ctx } = setup();
      await enableNsfwHiding(ctx);
      const { recipient, album, owner } = await newAlbumWithThumbnail(ctx, { isNsfw: false });

      await sut.handleAlbumInvite({ id: album.id, recipientId: recipient.id, senderName: owner.name });

      expect(getQueuedSendMail(ctx).imageAttachments).toEqual([
        expect.objectContaining({ path: '/path/to/thumbnail.webp', cid: 'album-thumbnail' }),
      ]);
    });
  });

  describe('handleAlbumUpdate', () => {
    it('should blank the album thumbnail when it is NSFW', async () => {
      const { sut, ctx } = setup();
      await enableNsfwHiding(ctx);
      const { recipient, album } = await newAlbumWithThumbnail(ctx, { isNsfw: true });

      await sut.handleAlbumUpdate({ id: album.id, recipientId: recipient.id });

      expect(getQueuedSendMail(ctx).imageAttachments).toBeUndefined();
    });

    it('should keep the album thumbnail when it is safe', async () => {
      const { sut, ctx } = setup();
      await enableNsfwHiding(ctx);
      const { recipient, album } = await newAlbumWithThumbnail(ctx, { isNsfw: false });

      await sut.handleAlbumUpdate({ id: album.id, recipientId: recipient.id });

      expect(getQueuedSendMail(ctx).imageAttachments).toEqual([
        expect.objectContaining({ path: '/path/to/thumbnail.webp', cid: 'album-thumbnail' }),
      ]);
    });
  });
});

/** Actual access/asset_lock/album_user state; only mail transport is a no-send fixture. */
describe('queued album delivery current authority (FL-137)', () => {
  const enableAlbumMailFixture = async (ctx: MediumTestContext) => {
    const config = await ctx.getConfig();
    await ctx.updateConfig({
      ...config,
      notifications: { ...config.notifications, smtp: { ...config.notifications.smtp, enabled: true } },
    });
    clearConfigCache();
    ctx.getMock(EmailRepository).sendEmail.mockResolvedValue({ messageId: 'fixture', response: 'fixture' });
  };

  it.each(['invite', 'update'] as const)(
    'refuses a queued %s after its member is removed, before local notification or mail',
    async (kind) => {
      const { sut, ctx } = setup();
      const { album, recipient, owner } = await newAlbumWithThumbnail(ctx, { isNsfw: false });
      await defaultDatabase
        .deleteFrom('album_user')
        .where('albumId', '=', album.id)
        .where('userId', '=', recipient.id)
        .execute();
      const result =
        kind === 'invite'
          ? await sut.handleAlbumInvite({ id: album.id, recipientId: recipient.id, senderName: owner.name })
          : await sut.handleAlbumUpdate({ id: album.id, recipientId: recipient.id });
      expect(result).toBe(JobStatus.Skipped);
      expect(await ctx.get(NotificationRepository).search(recipient.id, {})).toEqual([]);
      expect(ctx.getMock(EmailRepository).renderEmail).not.toHaveBeenCalled();
      expect(ctx.getMock(JobRepository).queue).not.toHaveBeenCalled();
    },
  );

  it.each(['invite', 'update'] as const)(
    'blanks an actual Marked Lock before queued %s attachment selection, with no classifier preferences',
    async (kind) => {
      const { sut, ctx } = setup();
      const { album, recipient, owner, asset } = await newAlbumWithThumbnail(ctx, { isNsfw: false });
      await ctx.get(AssetRepository).lock([asset.id], AssetLockReason.Marked, owner.id);
      const result =
        kind === 'invite'
          ? await sut.handleAlbumInvite({ id: album.id, recipientId: recipient.id, senderName: owner.name })
          : await sut.handleAlbumUpdate({ id: album.id, recipientId: recipient.id });
      expect(result).toBe(JobStatus.Success);
      expect(getQueuedSendMail(ctx).imageAttachments).toBeUndefined();
      expect(ctx.getMock(EmailRepository).renderEmail).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ cid: undefined }) }),
      );
    },
  );

  it.each([AlbumUserRole.Owner, AlbumUserRole.Editor, AlbumUserRole.Viewer])(
    'delivers current safe album mail to %s',
    async (role) => {
      const { sut, ctx } = setup();
      await enableAlbumMailFixture(ctx);
      const { album, recipient, owner } = await newAlbumWithThumbnail(ctx, { isNsfw: false });
      const userId = role === AlbumUserRole.Owner ? owner.id : recipient.id;
      if (role !== AlbumUserRole.Owner)
        await defaultDatabase
          .updateTable('album_user')
          .set({ role })
          .where('albumId', '=', album.id)
          .where('userId', '=', userId)
          .execute();
      await expect(sut.handleAlbumUpdate({ id: album.id, recipientId: userId })).resolves.toBe(JobStatus.Success);
      const mail = getQueuedSendMail(ctx);
      expect(mail.albumMailContext).toEqual({ albumId: album.id, recipientId: userId, kind: 'update' });
      await expect(sut.handleSendEmail(mail)).resolves.toBe(JobStatus.Success);
      expect(ctx.getMock(EmailRepository).sendEmail).toHaveBeenCalledWith(
        expect.objectContaining({ imageAttachments: [expect.objectContaining({ path: '/path/to/thumbnail.webp' })] }),
      );
    },
  );

  it('refuses prepared SendMail after current membership revocation', async () => {
    const { sut, ctx } = setup();
    await enableAlbumMailFixture(ctx);
    const { album, recipient } = await newAlbumWithThumbnail(ctx, { isNsfw: false });
    await sut.handleAlbumUpdate({ id: album.id, recipientId: recipient.id });
    const mail = getQueuedSendMail(ctx);
    await defaultDatabase
      .deleteFrom('album_user')
      .where('albumId', '=', album.id)
      .where('userId', '=', recipient.id)
      .execute();
    await expect(sut.handleSendEmail(mail)).resolves.toBe(JobStatus.Skipped);
    expect(ctx.getMock(EmailRepository).sendEmail).not.toHaveBeenCalled();
  });

  it('rebuilds prepared SendMail after an actual Lock, never forwarding its captured path', async () => {
    const { sut, ctx } = setup();
    await enableAlbumMailFixture(ctx);
    const { album, recipient, owner, asset } = await newAlbumWithThumbnail(ctx, { isNsfw: false });
    await sut.handleAlbumUpdate({ id: album.id, recipientId: recipient.id });
    const mail = getQueuedSendMail(ctx);
    expect(mail.imageAttachments).toHaveLength(1);
    await ctx.get(AssetRepository).lock([asset.id], AssetLockReason.Marked, owner.id);
    await expect(sut.handleSendEmail(mail)).resolves.toBe(JobStatus.Success);
    expect(ctx.getMock(EmailRepository).sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ imageAttachments: undefined }),
    );
  });

  it.each(['revoke', 'Lock'] as const)(
    'refuses prepared mail if %s commits during final template rendering',
    async (mutation) => {
      const { sut, ctx } = setup();
      await enableAlbumMailFixture(ctx);
      const { album, recipient, owner, asset } = await newAlbumWithThumbnail(ctx, { isNsfw: false });
      await sut.handleAlbumUpdate({ id: album.id, recipientId: recipient.id });
      const mail = getQueuedSendMail(ctx);
      ctx.getMock(EmailRepository).renderEmail.mockImplementationOnce(async () => {
        if (mutation === 'revoke')
          await defaultDatabase
            .deleteFrom('album_user')
            .where('albumId', '=', album.id)
            .where('userId', '=', recipient.id)
            .execute();
        else await ctx.get(AssetRepository).lock([asset.id], AssetLockReason.Marked, owner.id);
        return { html: 'fixture', text: 'fixture' };
      });
      await expect(sut.handleSendEmail(mail)).resolves.toBe(JobStatus.Skipped);
      expect(ctx.getMock(EmailRepository).sendEmail).not.toHaveBeenCalled();
    },
  );

  it('refuses a Lock committed during the final actual thumbnail lookup', async () => {
    const { sut, ctx } = setup();
    await enableAlbumMailFixture(ctx);
    const { album, recipient, owner, asset } = await newAlbumWithThumbnail(ctx, { isNsfw: false });
    await sut.handleAlbumUpdate({ id: album.id, recipientId: recipient.id });
    const mail = getQueuedSendMail(ctx);
    const files = ctx.get(AssetJobRepository);
    const original = files.getAlbumThumbnailFiles.bind(files);
    let reads = 0;
    vi.spyOn(files, 'getAlbumThumbnailFiles').mockImplementation(async (...args) => {
      const result = await original(...args);
      if (++reads === 2) await ctx.get(AssetRepository).lock([asset.id], AssetLockReason.Marked, owner.id);
      return result;
    });
    await expect(sut.handleSendEmail(mail)).resolves.toBe(JobStatus.Skipped);
    expect(reads).toBe(2);
    expect(ctx.getMock(EmailRepository).sendEmail).not.toHaveBeenCalled();
  });

  // FL-446 (owner decision, October 17, 2026): an owner's Locked-rule match reaches partners only, so a
  // member's album mail still goes out, but never with that item as its picture
  it("sends album mail without a cover that matches the owner's Locked rules", async () => {
    const { sut, ctx } = setup();
    await enableAlbumMailFixture(ctx);
    const { album, recipient, owner, asset } = await newAlbumWithThumbnail(ctx, { isNsfw: false });
    const { tag } = await ctx.newTag({ userId: owner.id, value: 'Owner private rule' });
    await ctx.newTagAsset({ tagIds: [tag.id], assetIds: [asset.id] });
    await defaultDatabase
      .insertInto('user_metadata')
      .values({
        userId: owner.id,
        key: UserMetadataKey.Preferences,
        value: { privacy: { suppression: { tagIds: [tag.id], scope: 'visible' } } },
      } as never)
      .execute();
    await expect(sut.handleAlbumUpdate({ id: album.id, recipientId: recipient.id })).resolves.toBe(JobStatus.Success);
    await expect(sut.handleSendEmail(getQueuedSendMail(ctx))).resolves.toBe(JobStatus.Success);
    expect(ctx.getMock(EmailRepository).sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ imageAttachments: undefined }),
    );
  });

  it.each(['Welcome to Frameleaf', 'Someone shared an item with you'])(
    'preserves unbound generic mail %s',
    async (subject) => {
      const { sut, ctx } = setup();
      await enableAlbumMailFixture(ctx);
      await expect(
        sut.handleSendEmail({ to: 'fixture@example.test', subject, html: 'generic', text: 'generic' }),
      ).resolves.toBe(JobStatus.Success);
      expect(ctx.getMock(EmailRepository).sendEmail).toHaveBeenCalledWith(
        expect.objectContaining({ subject, html: 'generic', imageAttachments: undefined }),
      );
    },
  );
});

describe('notification detail and retention contracts', () => {
  it('returns an active notification only to its owner', async () => {
    const { sut, ctx } = setup();
    const { user } = await ctx.newUser();
    const { user: other } = await ctx.newUser();
    const item = await ctx.get(NotificationRepository).create({
      userId: user.id,
      title: 'Active fixture',
      description: null,
      data: null,
      readAt: null,
    });
    await expect(sut.get(AuthFactory.create({ id: user.id }), item.id)).resolves.toMatchObject({
      id: item.id,
      title: 'Active fixture',
      readAt: undefined,
    });
    await expect(sut.get(AuthFactory.create({ id: other.id }), item.id)).rejects.toThrow();
  });

  it('does not return a soft-deleted notification through the detail or list query', async () => {
    const { sut, ctx } = setup();
    const { user } = await ctx.newUser();
    const repository = ctx.get(NotificationRepository);
    const item = await repository.create({
      userId: user.id,
      title: 'Deleted fixture',
      description: null,
      data: null,
      readAt: null,
    });
    await repository.delete(item.id);
    await expect(repository.get(item.id)).resolves.toBeUndefined();
    await expect(sut.search(AuthFactory.create({ id: user.id }), {})).resolves.toEqual([]);
  });

  it.each([
    // FL-1603: read ones go two days after they were read (once 15 days old), unread ones after 30 days
    { label: 'old recently read', createdDays: 20, readDays: 1, deletedDays: null, retained: true },
    { label: 'old previously read', createdDays: 20, readDays: 3, deletedDays: null, retained: false },
    { label: 'new previously read', createdDays: 10, readDays: 3, deletedDays: null, retained: true },
    { label: 'old unread', createdDays: 40, readDays: null, deletedDays: null, retained: false },
    { label: 'recent unread', createdDays: 20, readDays: null, deletedDays: null, retained: true },
    { label: 'old soft-deleted', createdDays: 20, readDays: null, deletedDays: 4, retained: false },
  ])(
    'cleans up $label notifications by the retention rules',
    async ({ createdDays, readDays, deletedDays, retained }) => {
      const { ctx } = setup();
      const { user } = await ctx.newUser();
      const repository = ctx.get(NotificationRepository);
      const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
      const item = await repository.create({
        userId: user.id,
        title: 'Retention fixture',
        description: null,
        data: null,
        createdAt: daysAgo(createdDays),
        readAt: readDays === null ? null : daysAgo(readDays),
        deletedAt: deletedDays === null ? null : daysAgo(deletedDays),
      });
      await repository.cleanup();
      const row = await defaultDatabase
        .selectFrom('notification')
        .select('id')
        .where('id', '=', item.id)
        .executeTakeFirst();
      expect(row !== undefined).toBe(retained);
    },
  );
});

describe('who a notification is from, its photos and words (FL-2491)', () => {
  const sharedAlbum = async (count = 1) => {
    const { sut, ctx } = setup();
    const { user: owner } = await ctx.newUser({ name: 'Maria' });
    const { user: recipient } = await ctx.newUser();
    const assets = [];
    for (let index = 0; index < count; index++) {
      assets.push((await ctx.newAsset({ ownerId: owner.id })).asset);
    }
    const { album } = await ctx.newAlbum(
      { ownerId: owner.id },
      assets.map(({ id }) => id),
    );
    await ctx.newAlbumUser({ albumId: album.id, userId: recipient.id });
    const auth = AuthFactory.create({ id: recipient.id });
    const only = async (as = auth) => {
      const items = await sut.search(as, {});
      expect(items).toHaveLength(1);
      return items[0];
    };
    const lock = (id: string) => ctx.get(AssetRepository).lock([id], AssetLockReason.Marked, owner.id);
    const comment = (assetId: string | null) =>
      defaultDatabase
        .insertInto('activity')
        .values({ albumId: album.id, assetId, userId: owner.id, comment: 'Look at the light here' })
        .returning('id')
        .executeTakeFirstOrThrow();
    const mention = async (assetId: string | null) => {
      const { id: activityId } = await comment(assetId);
      await sut.onSharedSpaceMention({
        id: album.id,
        assetId,
        activityId,
        userIds: [recipient.id],
        senderName: owner.name,
      });
      return activityId;
    };
    const update = () => sut.handleAlbumUpdate({ id: album.id, recipientId: recipient.id, senderId: owner.id });
    return { sut, ctx, owner, recipient, assets, album, auth, only, lock, mention, update };
  };

  it('shows the sender without their email, and up to four new photos of an album', async () => {
    const f = await sharedAlbum(6);
    await f.update();
    const item = await f.only();
    expect(item.from).toMatchObject({ id: f.owner.id, name: 'Maria', email: '' });
    expect(item.assetIds).toHaveLength(4);
    expect(f.assets.map(({ id }) => id)).toEqual(expect.arrayContaining(item.assetIds!));
  });

  it('leaves out photos added long before, the receiver’s own, and all of them once the album is not theirs', async () => {
    const f = await sharedAlbum(2);
    await defaultDatabase
      .updateTable('album_asset')
      .set({ createdAt: new Date(Date.now() - 86_400_000) })
      .where('assetId', '=', f.assets[0].id)
      .execute();
    const { asset: own } = await f.ctx.newAsset({ ownerId: f.recipient.id });
    await f.ctx.newAlbumAsset({ albumId: f.album.id, assetId: own.id });
    await f.update();
    expect((await f.only()).assetIds).toEqual([f.assets[1].id]);

    await defaultDatabase.deleteFrom('album_user').where('userId', '=', f.recipient.id).execute();
    expect(await f.only()).not.toHaveProperty('assetIds');
  });

  it('never shows a photo locked since, one marked sensitive, or one the receiver hides', async () => {
    const f = await sharedAlbum(4);
    await enableNsfwHiding(f.ctx);
    await f.update();
    await f.lock(f.assets[0].id);
    await f.ctx.newMetadata({
      assetId: f.assets[1].id,
      key: AssetMetadataKey.MlEnrichment,
      value: nsfwMetadata(true),
    });
    const { tag } = await f.ctx.newTag({ userId: f.owner.id, value: 'private' });
    await f.ctx.newTagAsset({ tagIds: [tag.id], assetIds: [f.assets[2].id] });
    await defaultDatabase
      .insertInto('user_metadata')
      .values({
        userId: f.recipient.id,
        key: UserMetadataKey.Preferences,
        value: { privacy: { suppression: { tagIds: [tag.id], scope: 'visible' } } },
      } as never)
      .execute();
    expect((await f.only()).assetIds).toEqual([f.assets[3].id]);
  });

  it('leaves out a photo that is in the trash, and what was said about it', async () => {
    const f = await sharedAlbum(2);
    await f.mention(f.assets[0].id);
    await f.ctx.softDeleteAsset(f.assets[0].id);
    const item = await f.only();
    expect(item).not.toHaveProperty('assetIds');
    expect(item).not.toHaveProperty('comment');
  });

  it('shows the words and the photo of a mention, until either is gone', async () => {
    const f = await sharedAlbum();
    const activityId = await f.mention(f.assets[0].id);
    expect(await f.only()).toMatchObject({
      from: { id: f.owner.id },
      comment: 'Look at the light here',
      assetIds: [f.assets[0].id],
    });

    await defaultDatabase.deleteFrom('activity').where('id', '=', activityId).execute();
    const gone = await f.only();
    expect(gone).not.toHaveProperty('comment');
    expect(gone).not.toHaveProperty('assetIds');
  });

  it('shows nothing of what a deleted account said (FL-2491)', async () => {
    const f = await sharedAlbum();
    await f.mention(f.assets[0].id);
    await defaultDatabase.updateTable('user').set({ deletedAt: new Date() }).where('id', '=', f.owner.id).execute();
    const item = await f.only();
    for (const field of ['from', 'assetIds', 'comment']) {
      expect(item).not.toHaveProperty(field);
    }
  });

  it('gives each notification of one album the photos that were new then', async () => {
    const f = await sharedAlbum(6);
    const minutes = (value: number) => new Date(Date.now() - value * 60_000);
    const placed = [300, 299, 200, 100, 99, 1];
    for (const [index, ago] of placed.entries()) {
      await defaultDatabase
        .updateTable('album_asset')
        .set({ createdAt: minutes(ago) })
        .where('assetId', '=', f.assets[index].id)
        .execute();
    }
    for (const ago of [298, 98, 0]) {
      await f.update();
      await defaultDatabase
        .updateTable('notification')
        .set({ createdAt: minutes(ago) })
        .where('userId', '=', f.recipient.id)
        .where('createdAt', '>', minutes(0.5))
        .execute();
    }
    const ids = (indexes: number[]) => indexes.map((index) => f.assets[index].id);
    const items = await f.sut.search(f.auth, {});
    expect(items.map(({ assetIds }) => assetIds)).toEqual([ids([5]), ids([4, 3]), ids([1, 0])]);
  });

  it.each([-1, 2.5, 1e12])('reads the list whatever number of photos a notification names (%s)', async (count) => {
    const f = await sharedAlbum();
    await defaultDatabase
      .insertInto('notification')
      .values({
        userId: f.recipient.id,
        type: NotificationType.ItemShare,
        level: NotificationLevel.Info,
        title: 'Photos',
        data: { ownerId: f.owner.id, count },
      })
      .execute();
    expect((await f.only()).title).toBe('Photos');
  });

  it('takes a failure notice away once it works again, and tells the next failure', async () => {
    const { sut, ctx } = setup();
    const { user: admin } = await ctx.newUser({ isAdmin: true });
    const auth = AuthFactory.create({ id: admin.id, isAdmin: true });
    const notice = (dedupeKey: string) => ({
      type: NotificationType.BackupFailed,
      level: NotificationLevel.Error,
      title: dedupeKey,
      description: 'x',
      dedupeKey,
      dedupeDays: 1,
    });
    const titles = async () => (await sut.search(auth, {})).map(({ title }) => title).toSorted();
    await sut.notifyAdmins(notice('cloud-backup:failed'));
    await sut.notifyAdmins(notice('cloud-backup:drill:1'));
    await sut.notifyAdmins(notice('cloud-backup:drill-failed'));
    const settled = (await sut.search(auth, {})).filter(({ title }) => title.startsWith('cloud-backup:drill'));
    const clientSend = ctx.getMock(WebsocketRepository).clientSend;
    clientSend.mockClear();
    await sut.onAdminNoticeSettled({ dedupeKeys: ['cloud-backup:drill'] });
    expect(await titles()).toEqual(['cloud-backup:failed']);
    // each one that went away is told of, by its id, so that open pages leave it out
    const told = clientSend.mock.calls.filter(([event, userId]) => event === 'on_notification' && userId === admin.id);
    expect(told.map(([, , item]) => item)).toEqual(
      expect.arrayContaining(settled.map(({ id, title }) => expect.objectContaining({ id, title }))),
    );
    expect(told).toHaveLength(2);
    await sut.notifyAdmins(notice('cloud-backup:drill-failed'));
    expect(await titles()).toEqual(['cloud-backup:drill-failed', 'cloud-backup:failed']);
  });

  it('tells the next failure after a dismissed one was settled, and leaves that one dismissed', async () => {
    const { sut, ctx } = setup();
    const { user: admin } = await ctx.newUser({ isAdmin: true });
    const auth = AuthFactory.create({ id: admin.id, isAdmin: true });
    const notice = {
      type: NotificationType.BackupFailed,
      level: NotificationLevel.Error,
      title: 'Failed',
      description: 'x',
      dedupeKey: `cloud-backup:${randomUUID()}`,
      dedupeDays: 1,
    };
    await sut.notifyAdmins(notice);
    const [first] = await sut.search(auth, {});
    await sut.delete(auth, first.id);
    const clientSend = ctx.getMock(WebsocketRepository).clientSend;
    clientSend.mockClear();
    await sut.onAdminNoticeSettled({ dedupeKeys: [notice.dedupeKey] });
    expect(clientSend).not.toHaveBeenCalledWith('on_notification', admin.id, expect.anything());
    expect(await sut.search(auth, {})).toEqual([]);

    await sut.notifyAdmins(notice);
    const items = await sut.search(auth, {});
    expect(items).toHaveLength(1);
    expect(items[0].id).not.toBe(first.id);
  });

  it('leaves out the receiver’s own photo once it is in the trash, but not words said about the album', async () => {
    const f = await sharedAlbum();
    const { asset: own } = await f.ctx.newAsset({ ownerId: f.recipient.id });
    await f.ctx.newAlbumAsset({ albumId: f.album.id, assetId: own.id });
    const activityId = await f.mention(own.id);
    expect(await f.only()).toMatchObject({ assetIds: [own.id], comment: 'Look at the light here' });
    await f.ctx.softDeleteAsset(own.id);
    const item = await f.only();
    expect(item).not.toHaveProperty('comment');
    expect(item).not.toHaveProperty('assetIds');

    await defaultDatabase.updateTable('activity').set({ assetId: null }).where('id', '=', activityId).execute();
    expect(await f.only()).toMatchObject({ comment: 'Look at the light here' });
  });

  it('hides what was said about a photo the receiver may no longer see', async () => {
    const f = await sharedAlbum();
    await f.mention(f.assets[0].id);
    await f.lock(f.assets[0].id);
    const item = await f.only();
    expect(item).not.toHaveProperty('comment');
    expect(item).not.toHaveProperty('assetIds');
  });

  it('leaves the receiver’s own Locked photo out in an unlocked session too', async () => {
    const f = await sharedAlbum();
    const { asset: own } = await f.ctx.newAsset({ ownerId: f.recipient.id });
    await f.ctx.newAlbumAsset({ albumId: f.album.id, assetId: own.id });
    await f.mention(own.id);
    await f.ctx.get(AssetRepository).lock([own.id], AssetLockReason.Marked, f.recipient.id);
    const unlocked = AuthFactory.from({ id: f.recipient.id }).session({ hasElevatedPermission: true }).build();
    const item = await f.only(unlocked);
    expect(item).not.toHaveProperty('comment');
    expect(item).not.toHaveProperty('assetIds');
  });

  it('gives an API key only what its permissions allow', async () => {
    const f = await sharedAlbum();
    await f.mention(f.assets[0].id);
    const key = (permissions: Permission[]) => AuthFactory.from({ id: f.recipient.id }).apiKey({ permissions }).build();
    const bare = await f.only(key([Permission.NotificationRead]));
    for (const field of ['from', 'assetIds', 'comment']) {
      expect(bare).not.toHaveProperty(field);
    }
    expect(
      await f.only(
        key([Permission.NotificationRead, Permission.UserRead, Permission.AssetRead, Permission.ActivityRead]),
      ),
    ).toMatchObject({ from: { id: f.owner.id }, assetIds: [f.assets[0].id], comment: 'Look at the light here' });
  });

  it('shows the photos somebody shared directly, while they are still shared', async () => {
    const { sut, ctx } = setup();
    const { user: owner } = await ctx.newUser();
    const { user: recipient } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: owner.id });
    await ctx.newAsset({ ownerId: owner.id });
    await sql`insert into asset_user_share("assetId", "ownerId", "sharedWithId")
      values (${asset.id}, ${owner.id}, ${recipient.id})`.execute(defaultDatabase);
    await sut.onItemShare({ ownerId: owner.id, userId: recipient.id, senderName: owner.name, count: 1, link: null });
    const auth = AuthFactory.create({ id: recipient.id });
    expect(await sut.search(auth, {})).toEqual([
      expect.objectContaining({ from: expect.objectContaining({ id: owner.id }), assetIds: [asset.id] }),
    ]);
    await sql`delete from asset_user_share where "assetId" = ${asset.id}`.execute(defaultDatabase);
    expect((await sut.search(auth, {}))[0]).not.toHaveProperty('assetIds');
  });

  it('brings a dismissed notification back, for its owner only', async () => {
    const f = await sharedAlbum();
    await f.update();
    const { id } = await f.only();
    await f.sut.delete(f.auth, id);
    await expect(f.sut.search(f.auth, {})).resolves.toEqual([]);
    await f.sut.restore(AuthFactory.create({ id: f.owner.id }), { ids: [id] });
    await expect(f.sut.search(f.auth, {})).resolves.toEqual([]);
    // one that is gone for good does not keep the others away
    await f.sut.restore(f.auth, { ids: [randomUUID(), id] });
    expect((await f.only()).id).toBe(id);
  });
});
