import { Kysely, sql } from 'kysely';
import { randomBytes, randomUUID } from 'node:crypto';
import type { QueueExecution } from 'src/queue/types.js';
import type { MediaImportAuthority } from 'src/repositories/media-import.repository.js';
import {
  MediaCreatorItemsQueryDto,
  MediaImportCreateDto,
  MediaSubscriptionCreateDto,
} from 'src/dtos/media-import.dto.js';
import { LibraryScope, Permission, UserMetadataKey } from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { AlbumMergeRepository } from 'src/repositories/album-merge.repository.js';
import { AssetUploadResourceRepository } from 'src/repositories/asset-upload-resource.repository.js';
import { CaptureRepository } from 'src/repositories/capture.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaImportRepository } from 'src/repositories/media-import.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getActiveForkKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;
beforeAll(async () => {
  db = await getActiveForkKyselyDB();
}, 60_000);
afterAll(async () => {
  await db?.destroy();
});
const entry = {
  provider: 'fixture',
  creatorId: 'creator',
  postId: 'post',
  attachmentId: 'attachment',
  pageUrl: 'https://example.org/post',
  title: 'Post',
  description: 'Text',
  creator: 'Creator',
  publishedAt: '2026-01-01T00:00:00Z',
  kind: 'image' as const,
};
const setup = async () => {
  const ctx = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] }).ctx;
  const { user } = await ctx.newUser();
  const { album } = await ctx.newAlbum({ ownerId: user.id, libraryScope: LibraryScope.Design });
  const key = await db
    .insertInto('api_key')
    .values({
      userId: user.id,
      name: 'Media',
      key: randomBytes(32),
      permissions: [Permission.MediaImportCreate, Permission.MediaSubscriptionWrite],
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const auth = { user, apiKey: { id: key.id, permissions: key.permissions } };
  const repo = new MediaImportRepository(db, new CaptureRepository(db));
  const preview = await repo.inspect(user.id, key.id, { urls: [entry.pageUrl] });
  await db.updateTable('media_import').set({ state: 'ready' }).where('id', '=', preview.id).execute();
  const item = await db
    .insertInto('media_import_item')
    .values({ ownerId: user.id, importId: preview.id, sourceKey: 'source', entry })
    .returningAll()
    .executeTakeFirstOrThrow();
  const dto = MediaImportCreateDto.schema.parse({
    inspectionId: preview.id,
    itemIds: [item.id],
    albumId: album.id,
    idempotencyKey: randomUUID(),
  });
  return { ctx, auth, repo, preview, item, dto, album };
};
async function claim(ownerId: string, importId: string, itemId: string): Promise<MediaImportAuthority> {
  const id = randomUUID(),
    token = randomUUID();
  await db
    .insertInto('job_queue')
    .values({ name: 'backgroundTask', concurrency: 2 })
    .onConflict((oc) => oc.doNothing())
    .execute();
  await sql`insert into job (id, queue, name, data, state, token, "safeToRetry", "deadlineMs", "leaseExpiresAt")
    values (${id}::uuid,'backgroundTask','media-import',${JSON.stringify({ id: importId })}::jsonb,'active',${token}::uuid,true,3600000,now()+interval '1 hour')`.execute(
    db,
  );
  return { ownerId, importId, itemId, generation: 1, subscriptionGeneration: null, jobId: id, jobToken: token };
}

describe('durable Boards media imports', () => {
  it('serializes unresolved inspections with downloads and caps known providers at two', async () => {
    const { repo } = await setup();
    const row = { connectionId: null };
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const inspection = repo.withCapacity(row, null, async () => {
      entered.resolve();
      await release.promise;
      return true;
    });
    await entered.promise;
    try {
      expect(await repo.withCapacity(row, 'youtube', () => Promise.resolve(true))).toBeUndefined();
      expect(await repo.withCapacity(row, null, () => Promise.resolve(true))).toBeUndefined();
    } finally {
      release.resolve();
      await inspection;
    }
    const knownEntered = Promise.withResolvers<void>(),
      knownRelease = Promise.withResolvers<void>();
    const first = repo.withCapacity(row, 'youtube', async () => {
      knownEntered.resolve();
      await knownRelease.promise;
      return true;
    });
    await knownEntered.promise;
    try {
      expect(await repo.withCapacity(row, 'youtube', () => Promise.resolve(true))).toBeUndefined();
      expect(await repo.withCapacity(row, null, () => Promise.resolve(true))).toBeUndefined();
      expect(
        await repo.withCapacity(row, 'vimeo', async () => {
          expect(
            await repo.withCapacity({ connectionId: randomUUID() }, 'other', () => Promise.resolve(true)),
          ).toBeUndefined();
          return true;
        }),
      ).toBe(true);
    } finally {
      knownRelease.resolve();
      await first;
    }
  });
  it('gives its locks back when the job was stopped (FL-1845)', async () => {
    const { repo } = await setup();
    const row = { connectionId: randomUUID() };
    const stop = new AbortController();
    await expect(
      queueExecution.run({ signal: stop.signal } as QueueExecution, () =>
        repo.withCapacity(row, 'youtube', () => {
          stop.abort(new Error('Stopped attempt'));
          return Promise.reject(new Error('Stopped attempt'));
        }),
      ),
    ).rejects.toThrow('Stopped attempt');
    const { rows } = await sql<{ held: number }>`select count(*)::int as held from pg_locks
      where locktype = 'advisory' and classid in (4294965868, 4294965869, 4294965867)
        and database = (select oid from pg_database where datname = current_database())`.execute(db);
    expect(rows[0].held).toBe(0);
    expect(await repo.withCapacity(row, 'youtube', () => Promise.resolve(true))).toBe(true);
  });

  it('serializes duplicate submissions and rejects a changed idempotent request', async () => {
    const { repo, auth, dto } = await setup();
    const [first, second] = await Promise.all([repo.create(auth, dto), repo.create(auth, dto)]);
    expect(first.id).toBe(second.id);
    expect(await repo.items(first.id)).toHaveLength(1);
    await expect(repo.create(auth, { ...dto, streamMp4: true })).rejects.toThrow('Idempotency');
  });
  it('does not expose another owner’s inspection or connection', async () => {
    const one = await setup(),
      two = await setup();
    await expect(one.repo.get(two.auth.user.id, one.preview.id)).rejects.toThrow('unavailable');
    await expect(one.repo.create(two.auth, one.dto)).rejects.toThrow('unavailable');
    const connection = await one.repo.addSiteConnection({
      id: randomUUID(),
      ownerId: one.auth.user.id,
      provider: 'fixture',
      label: 'Fixture',
      domains: ['example.org'],
      encryptedSession: 'ciphertext',
    });
    await expect(one.repo.connection(two.auth.user.id, connection.id)).rejects.toThrow('unavailable');
  });
  it('uses the owner’s sign-in for the site when a download names no connection', async () => {
    const one = await setup(),
      two = await setup();
    const add = (ownerId: string, domains: string[]) =>
      one.repo.addSiteConnection({
        id: randomUUID(),
        ownerId,
        provider: 'twitter',
        label: 'X',
        domains,
        encryptedSession: 'ciphertext',
      });
    await add(two.auth.user.id, ['x.com', 'twitter.com']);
    const post = 'https://x.com/someone/status/1';
    const before = await one.repo.inspect(one.auth.user.id, one.auth.apiKey.id, { urls: [post] });
    expect(before.connectionId).toBeNull();

    const x = await add(one.auth.user.id, ['twitter.com', 'x.com']);
    await add(one.auth.user.id, ['example.org']);
    const after = await one.repo.inspect(one.auth.user.id, one.auth.apiKey.id, { urls: [post] });
    expect(after).toMatchObject({ connectionId: x.id, connectionRevision: x.revision });

    // A download saved before the site was connected picks it up on retry.
    await db.updateTable('media_import').set({ state: 'failed' }).where('id', '=', before.id).execute();
    await expect(one.repo.retry(one.auth.user.id, before.id, randomUUID())).resolves.toMatchObject({
      connectionId: x.id,
      connectionRevision: x.revision,
    });
  });
  it('requires a current job token, live authorization and destination at publication', async () => {
    const { repo, auth, dto, album } = await setup();
    const operation = await repo.create(auth, dto);
    const item = (await repo.items(operation.id))[0];
    const authority = await claim(auth.user.id, operation.id, item.id);
    await expect(repo.assertAuthority(authority)).resolves.toHaveProperty('user.id', auth.user.id);
    await expect(repo.assertAuthority({ ...authority, jobToken: randomUUID() })).rejects.toThrow('revoked');
    await db.deleteFrom('album_user').where('albumId', '=', album.id).execute();
    await expect(repo.assertAuthority(authority)).rejects.toThrow('unavailable');
  });
  it('cancellation revokes authority without deleting published receipts', async () => {
    const { repo, auth, dto } = await setup();
    const operation = await repo.create(auth, dto),
      item = (await repo.items(operation.id))[0];
    const authority = await claim(auth.user.id, operation.id, item.id);
    await repo.cancel(auth.user.id, operation.id);
    await expect(repo.assertAuthority(authority)).rejects.toThrow();
    expect(await repo.items(operation.id)).toHaveLength(1);
  });
  it('revokes queued work when its API key loses media permission', async () => {
    const { repo, auth, dto } = await setup();
    const operation = await repo.create(auth, dto);
    const item = (await repo.items(operation.id))[0];
    const authority = await claim(auth.user.id, operation.id, item.id);
    await db
      .updateTable('api_key')
      .set({ permissions: [Permission.CaptureCreate] })
      .where('id', '=', auth.apiKey.id)
      .execute();
    await expect(repo.assertAuthority(authority)).rejects.toThrow('authorization was revoked');
  });
  it('keeps accepted Library work after extension sign-out', async () => {
    const { repo, auth, dto } = await setup();
    await db
      .insertInto('browser_extension_access')
      .values({
        userId: auth.user.id,
        apiKeyId: auth.apiKey.id,
        client: 'chrome',
        redirectOrigin: 'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org',
        installationId: randomUUID(),
      })
      .execute();
    const operation = await repo.create(auth, dto),
      item = (await repo.items(operation.id))[0];
    expect(operation.apiKeyId).toBeNull();
    const authority = await claim(auth.user.id, operation.id, item.id);
    await db.deleteFrom('api_key').where('id', '=', auth.apiKey.id).execute();
    await expect(repo.assertAuthority(authority)).resolves.toHaveProperty('user.id', auth.user.id);
    await db.updateTable('user').set({ uploadsPaused: true }).where('id', '=', auth.user.id).execute();
    await expect(repo.assertAuthority(authority)).rejects.toThrow('paused');
  });
  it('disconnects retained access and fences already-claimed work', async () => {
    const { repo, auth, dto, preview } = await setup();
    const connection = await repo.addSiteConnection({
      id: randomUUID(),
      ownerId: auth.user.id,
      provider: 'fixture',
      label: 'Fixture',
      domains: ['example.org'],
      encryptedSession: 'ciphertext',
    });
    await db
      .updateTable('media_import')
      .set({ connectionId: connection.id, connectionRevision: connection.revision })
      .where('id', '=', preview.id)
      .execute();
    const operation = await repo.create(auth, dto);
    const item = (await repo.items(operation.id))[0];
    const authority = await claim(auth.user.id, operation.id, item.id);
    await expect(repo.assertAuthority(authority)).resolves.toBeDefined();
    await repo.updateConnection(auth.user.id, connection.id, null);
    await expect(repo.assertAuthority(authority)).rejects.toThrow();
    expect(await repo.connection(auth.user.id, connection.id)).toMatchObject({
      encryptedSession: null,
      status: 'disconnected',
      revision: 2,
    });
    expect((await repo.get(auth.user.id, operation.id)).state).toBe('paused');
  });
  it('replaces expired staging receipts while retaining committed upload identity', async () => {
    const { repo, auth, dto } = await setup();
    const operation = await repo.create(auth, dto),
      item = (await repo.items(operation.id))[0];
    const authority = await claim(auth.user.id, operation.id, item.id);
    const file = { filename: 'fixture.png', sha256: Buffer.alloc(32, 1).toString('hex') };
    const id = await repo.uploadId(authority, file);
    await new AssetUploadResourceRepository(db).create(id, auth.user.id, {
      checksum: Buffer.from(file.sha256, 'hex'),
      contentType: 'image/png',
      size: 10,
      metadata: {
        filename: file.filename,
        fileCreatedAt: new Date(),
        fileModifiedAt: new Date(),
        libraryScope: LibraryScope.Design,
        publication: 'media-import',
        mediaImportItemId: item.id,
      },
    });
    expect(await repo.uploadId(authority, file)).toBe(id);
    await db
      .updateTable('asset_upload_resource')
      .set({ expiresAt: new Date(0) })
      .where('id', '=', id)
      .execute();
    expect(await repo.uploadId(authority, file)).not.toBe(id);
    expect(
      (await db.selectFrom('asset_upload_resource').select('state').where('id', '=', id).executeTakeFirstOrThrow())
        .state,
    ).toBe('cancelled');
    await db.updateTable('asset_upload_resource').set({ state: 'published' }).where('id', '=', id).execute();
    await db.updateTable('media_import_item').set({ uploadId: id }).where('id', '=', item.id).execute();
    expect(await repo.uploadId(authority, file)).toBe(id);
  });
  it('rolls back publication and membership if the receipt cannot commit', async () => {
    const { repo, auth, dto, ctx } = await setup();
    const operation = await repo.create(auth, dto),
      item = (await repo.items(operation.id))[0];
    const authority = await claim(auth.user.id, operation.id, item.id);
    const { asset } = await ctx.newAsset({ ownerId: auth.user.id, libraryScope: LibraryScope.Design });
    await repo.uploadId(authority);
    let reachedCommit = false;
    await expect(
      db.transaction().execute(async (tx) => {
        await repo.publish(tx, authority, () => Promise.resolve({ id: asset.id, status: 'created' as const }));
        reachedCommit = true;
        throw new Error('crash before commit');
      }),
    ).rejects.toThrow('crash before commit');
    expect(reachedCommit).toBe(true);
    expect((await repo.items(operation.id))[0].state).toBe('discovered');
    expect(
      await db
        .selectFrom('album_asset')
        .selectAll()
        .where('albumId', '=', dto.albumId!)
        .where('assetId', '=', asset.id)
        .execute(),
    ).toHaveLength(0);
  });
  it('keeps exactly one publication receipt across repeats and suppresses deleted media', async () => {
    const { repo, auth, dto, ctx } = await setup();
    const operation = await repo.create(auth, dto),
      item = (await repo.items(operation.id))[0];
    const authority = await claim(auth.user.id, operation.id, item.id);
    await repo.uploadId(authority);
    const { asset } = await ctx.newAsset({ ownerId: auth.user.id, libraryScope: LibraryScope.Design });
    const publish = vi.fn(() => Promise.resolve({ id: asset.id, status: 'created' as const }));
    for (let attempt = 0; attempt < 2; attempt++)
      await db.transaction().execute((tx) => repo.publish(tx, authority, publish));
    expect(publish).toHaveBeenCalledTimes(1);
    await repo.progress(authority, 'failed', undefined, 'failure after commit');
    expect((await repo.items(operation.id))[0].state).toBe('saved');
    expect(await db.selectFrom('asset_source').selectAll().where('assetId', '=', asset.id).execute()).toHaveLength(1);
    const { tag } = await ctx.newTag({ userId: auth.user.id, value: 'Added on reimport' });
    const tagged = await repo.create(auth, { ...dto, tagIds: [tag.id], idempotencyKey: randomUUID() });
    const taggedItem = (await repo.items(tagged.id))[0];
    const taggedAuthority = await claim(auth.user.id, tagged.id, taggedItem.id);
    expect(await repo.reusePublished(taggedAuthority, taggedItem)).toBe(true);
    expect(
      await db
        .selectFrom('tag_asset')
        .selectAll()
        .where('assetId', '=', asset.id)
        .where('tagId', '=', tag.id)
        .execute(),
    ).toHaveLength(1);
    await db.updateTable('asset').set({ deletedAt: new Date() }).where('id', '=', asset.id).execute();
    const removed = (await repo.items(operation.id))[0];
    expect(removed.suppression).toBe('owner');
    const another = await repo.create(auth, { ...dto, idempotencyKey: randomUUID() });
    expect(await repo.suppressed(another, (await repo.items(another.id))[0])).toBe(true);
    expect(await repo.suppressed({ ...another, overrideSuppression: true }, (await repo.items(another.id))[0])).toBe(
      false,
    );
    await db.deleteFrom('asset').where('id', '=', asset.id).execute();
    expect((await repo.items(operation.id))[0].assetId).toBe(asset.id);
  });
  it('files an already saved item under every list it is saved from later (FL-1980)', async () => {
    const { repo, auth, dto, ctx } = await setup();
    const operation = await repo.create(auth, dto),
      item = (await repo.items(operation.id))[0];
    const authority = await claim(auth.user.id, operation.id, item.id);
    await repo.uploadId(authority);
    const { asset } = await ctx.newAsset({ ownerId: auth.user.id, libraryScope: LibraryScope.Design });
    await db
      .transaction()
      .execute((tx) =>
        repo.publish(tx, authority, () => Promise.resolve({ id: asset.id, status: 'created' as const })),
      );
    /** The item's lists, and how many source rows it has: always one, so caption search finds it once. */
    const lists = async () => {
      const { rows } = await sql<{ list: string; title: string; index: number; count: number; sources: number }>`
        select member."listId" as list, member.title, member."index", member."count",
          (select count(*)::int from asset_source where "assetId" = ${asset.id}) as sources
        from asset_source_list member join asset_source source on source.id = member."sourceId"
        where source."assetId" = ${asset.id} order by member."listId"`.execute(db);
      expect(rows.every((row) => row.sources === 1)).toBe(true);
      return rows.map((row) => [row.list, row.title, row.index, row.count]);
    };
    expect(await lists()).toEqual([]);
    /** The same item saved again, this time from a list. */
    const again = async (list: object) => {
      const repeat = await repo.create(auth, { ...dto, idempotencyKey: randomUUID() });
      const [receipt] = await repo.items(repeat.id);
      const reused = await repo.reusePublished(await claim(auth.user.id, repeat.id, receipt.id), {
        ...receipt,
        entry: { ...receipt.entry, ...list },
      });
      expect(reused).toBe(true);
    };

    // saved by a channel check, then from a playlist: the one row joins the playlist
    await again({ playlistId: 'A', playlistTitle: 'First', playlistIndex: 2, playlistCount: 5 });
    expect(await lists()).toEqual([['A', 'First', 2, 5]]);
    // then from another playlist: it is in both, each with its own place, and no second row appears
    await again({ playlistId: 'B', playlistTitle: 'Second', playlistIndex: 1, playlistCount: 3 });
    expect(await lists()).toEqual([
      ['A', 'First', 2, 5],
      ['B', 'Second', 1, 3],
    ]);
    // the first playlist again, reordered: its place moves, the other list's does not
    await again({ playlistId: 'A', playlistTitle: 'First', playlistIndex: 4, playlistCount: 6 });
    expect(await lists()).toEqual([
      ['A', 'First', 4, 6],
      ['B', 'Second', 1, 3],
    ]);
  });
  it('retains collection removals for the subscription and leaves other imports alone', async () => {
    const { repo, auth, dto, ctx, preview } = await setup();
    await db
      .updateTable('media_import')
      .set({
        inspection: {
          kind: 'feed',
          provider: 'fixture',
          creatorId: 'creator',
          creator: 'Creator',
          title: 'Creator',
          canonicalUrl: entry.pageUrl,
          checkpoint: null,
          complete: true,
          limitation: null,
        },
      })
      .where('id', '=', preview.id)
      .execute();
    const subscription = await repo.createSubscription(
      auth,
      MediaSubscriptionCreateDto.schema.parse({
        inspectionId: preview.id,
        history: { mode: 'all' },
        idempotencyKey: randomUUID(),
      }),
    );
    const operation = await repo.create(auth, { ...dto, albumId: subscription.albumId! });
    await db
      .updateTable('media_import')
      .set({ subscriptionId: subscription.id, subscriptionGeneration: 1 })
      .where('id', '=', operation.id)
      .execute();
    const item = (await repo.items(operation.id))[0];
    const authority = { ...(await claim(auth.user.id, operation.id, item.id)), subscriptionGeneration: 1 };
    await repo.finishSubscription(
      authority,
      {
        ...preview.inspection!,
        kind: 'feed',
        provider: 'fixture',
        creatorId: 'creator',
        creator: 'Creator',
        title: 'Creator',
        canonicalUrl: entry.pageUrl,
        checkpoint: null,
        complete: true,
        limitation: null,
        entries: [],
      },
      true,
    );
    expect((await repo.subscription(auth.user.id, subscription.id)).historyComplete).toBe(false);
    await repo.uploadId(authority);
    const { asset } = await ctx.newAsset({ ownerId: auth.user.id, libraryScope: LibraryScope.Design });
    await db
      .transaction()
      .execute((tx) =>
        repo.publish(tx, authority, () => Promise.resolve({ id: asset.id, status: 'created' as const })),
      );
    await db
      .deleteFrom('album_asset')
      .where('albumId', '=', subscription.albumId!)
      .where('assetId', '=', asset.id)
      .execute();
    expect((await repo.items(operation.id))[0].suppression).toBe('subscription');
    expect(await db.selectFrom('asset').select('id').where('id', '=', asset.id).execute()).toHaveLength(1);
    await repo.updateSubscription(auth.user.id, subscription.id, { action: 'unsubscribe' });
    expect((await repo.subscription(auth.user.id, subscription.id)).status).toBe('unsubscribed');
    expect(await db.selectFrom('album').select('id').where('id', '=', subscription.albumId!).execute()).toHaveLength(1);
  });
});

describe('Boards creators', () => {
  const identify = (id: string, kind: 'item' | 'feed') =>
    db
      .updateTable('media_import')
      .set({
        inspection: {
          kind,
          provider: 'fixture',
          creatorId: 'creator',
          creator: 'Creator',
          title: 'Creator',
          canonicalUrl: entry.pageUrl,
          checkpoint: null,
          complete: true,
          limitation: null,
          profile: { handle: '@creator', avatarUrl: 'https://cdn.example.org/avatar', bannerUrl: 'file:///etc/hosts' },
        },
      })
      .where('id', '=', id)
      .execute();
  const page = (query: object = {}) => MediaCreatorItemsQueryDto.schema.parse(query);
  /** One download with no collection chosen, published as one asset of its creator. */
  const saved = async () => {
    const context = await setup();
    const { repo, auth, dto, ctx, preview, item } = context;
    await identify(preview.id, 'item');
    await db
      .updateTable('media_import_item')
      .set({
        entry: {
          ...entry,
          section: 'short',
          tags: ['larch', 'x'.repeat(200)],
          duration: 42,
          playlistId: 'list',
          playlistTitle: 'Joinery',
          playlistIndex: 3,
          playlistCount: 8,
          pinned: true,
        },
      })
      .where('id', '=', item.id)
      .execute();
    const operation = await repo.create(auth, { ...dto, albumId: undefined, idempotencyKey: randomUUID() });
    const [receipt] = await repo.items(operation.id);
    const authority = await claim(auth.user.id, operation.id, receipt.id);
    await repo.uploadId(authority);
    const { asset } = await ctx.newAsset({ ownerId: auth.user.id, libraryScope: LibraryScope.Design });
    await db
      .transaction()
      .execute((tx) =>
        repo.publish(tx, authority, () => Promise.resolve({ id: asset.id, status: 'created' as const })),
      );
    const [creator] = await repo.creators(auth.user.id);
    return { ...context, operation, asset, creator };
  };

  it('adds the creator of a single download without following, then follows into the same collection', async () => {
    const { repo, auth, dto, preview, operation, asset, creator } = await saved();
    expect(creator).toMatchObject({
      provider: 'fixture',
      creatorId: 'creator',
      name: 'Creator',
      handle: '@creator',
      avatarUrl: 'https://cdn.example.org/avatar',
      bannerUrl: null,
      albumId: operation.albumId,
      subscription: null,
      savedCount: 1,
      newCount: 1,
    });
    expect(operation.mediaCreatorId).toBe(creator.id);
    const album = await db
      .selectFrom('album')
      .select('albumName')
      .where('id', '=', operation.albumId!)
      .executeTakeFirstOrThrow();
    expect(album.albumName).toBe('Creator · fixture');
    const [listed] = await repo.creatorItems(auth.user.id, creator.id, page());
    expect(listed).toMatchObject({
      assetId: asset.id,
      creatorId: creator.id,
      section: 'short',
      tags: ['larch', 'x'.repeat(64)],
      duration: 42,
      playlistId: 'list',
      playlistIndex: 3,
      playlistCount: 8,
      // a one-off save keeps the pin it saw while the creator has no other pinned post
      pinned: true,
      postId: entry.postId,
      subscribed: false,
      watched: null,
    });
    // FL-1966: one list of the creator, and the post the account pins now
    expect(await repo.creatorItems(auth.user.id, creator.id, page({ list: 'list' }))).toHaveLength(1);
    expect(await repo.creatorItems(auth.user.id, creator.id, page({ list: 'another' }))).toHaveLength(0);
    await repo.pinned(creator.id, null);
    expect((await repo.creatorItems(auth.user.id, creator.id, page()))[0].pinned).toBe(false);
    await repo.pinned(creator.id, entry.postId);
    expect((await repo.creatorItems(auth.user.id, creator.id, page()))[0].pinned).toBe(true);
    // FL-1980: saved again from a second list: it is in both, each with its own place, and once on the page itself
    const repeat = await repo.create(auth, { ...dto, albumId: undefined, idempotencyKey: randomUUID() });
    const [receipt] = await repo.items(repeat.id);
    const second = { playlistId: 'second', playlistTitle: 'Second', playlistIndex: 1, playlistCount: 2 };
    expect(
      await repo.reusePublished(await claim(auth.user.id, repeat.id, receipt.id), {
        ...receipt,
        entry: { ...receipt.entry, ...second },
      }),
    ).toBe(true);
    expect(await repo.creatorItems(auth.user.id, creator.id, page({ list: 'list' }))).toMatchObject([
      { assetId: asset.id, playlistId: 'list', playlistIndex: 3 },
    ]);
    expect(await repo.creatorItems(auth.user.id, creator.id, page({ list: 'second' }))).toMatchObject([
      { assetId: asset.id, playlistId: 'second', playlistTitle: 'Second', playlistIndex: 1, playlistCount: 2 },
    ]);
    // the page itself shows it once, under its first list, and names both lists for their cards
    const both = [
      { id: 'list', title: 'Joinery', index: 3, count: 8 },
      { id: 'second', title: 'Second', index: 1, count: 2 },
    ];
    expect(await repo.creatorItems(auth.user.id, creator.id, page())).toEqual([
      expect.objectContaining({ playlistId: 'list', playlistIndex: 3, lists: both }),
    ]);
    expect((await repo.creators(auth.user.id))[0].savedCount).toBe(1);
    // the same file saved from another post of the creator, in a third list: a second source row, and still
    // one item that every one of its lists finds, each list named once
    await sql`with other as (insert into asset_source ("assetId", "captureId", "pageUrl", title, "capturedAt",
          provider, "postId", "mediaCreatorId")
        select "assetId", gen_random_uuid(), "pageUrl", title, "capturedAt", provider, 'another post', "mediaCreatorId"
        from asset_source where "assetId" = ${asset.id} returning id)
      insert into asset_source_list ("sourceId", "listId", title, "index") select id, 'third', 'Third', 7 from other`.execute(
      db,
    );
    for (const [list, index] of [
      ['list', 3],
      ['second', 1],
      ['third', 7],
    ] as const) {
      expect(await repo.creatorItems(auth.user.id, creator.id, page({ list }))).toMatchObject([
        { assetId: asset.id, playlistId: list, playlistIndex: index },
      ]);
    }
    expect(await repo.creatorItems(auth.user.id, creator.id, page())).toMatchObject([
      { playlistId: 'list', lists: [...both, { id: 'third', title: 'Third', index: 7, count: null }] },
    ]);
    await db.deleteFrom('asset_source').where('postId', '=', 'another post').execute();
    expect(await repo.creatorItems(auth.user.id, creator.id, page({ section: 'video' }))).toHaveLength(0);
    expect(await repo.creatorItems(auth.user.id, creator.id, page({ q: 'LARCH' }))).toHaveLength(1);
    expect(await repo.creatorItems(auth.user.id, creator.id, page({ q: '100%' }))).toHaveLength(0);
    expect(await repo.newItems(auth.user.id, 10)).toHaveLength(1);

    await repo.seen(auth.user.id, creator.id);
    expect((await repo.creators(auth.user.id))[0].newCount).toBe(0);
    expect(await repo.newItems(auth.user.id, 10)).toHaveLength(0);

    await identify(preview.id, 'feed');
    const subscription = await repo.createSubscription(
      auth,
      MediaSubscriptionCreateDto.schema.parse({
        inspectionId: preview.id,
        history: { mode: 'recent' },
        saves: { shorts: false },
        quality: '720',
        idempotencyKey: randomUUID(),
      }),
    );
    expect(subscription).toMatchObject({
      albumId: operation.albumId,
      mediaCreatorId: creator.id,
      history: { mode: 'recent', count: 20 },
      saves: { shorts: false },
      quality: '720',
    });
    const [followed] = await repo.creators(auth.user.id);
    expect(followed.subscription?.id).toBe(subscription.id);
    expect(await repo.creators(auth.user.id)).toHaveLength(1);
  });

  it('never shows a creator, its items or what was watched to another account', async () => {
    const { repo, auth, asset, creator } = await saved();
    const other = await setup();
    await repo.watch(auth.user.id, asset.id, { watched: true, position: 12.5 });
    expect((await repo.creatorItems(auth.user.id, creator.id, page()))[0]).toMatchObject({
      watched: true,
      position: 12.5,
    });
    expect(await repo.creatorItems(auth.user.id, creator.id, page({ unwatched: 'true' }))).toHaveLength(0);

    expect(await repo.creators(other.auth.user.id)).toHaveLength(0);
    expect(await repo.newItems(other.auth.user.id, 10)).toHaveLength(0);
    await expect(repo.creator(other.auth.user.id, creator.id)).rejects.toThrow('unavailable');
    await expect(repo.creatorItems(other.auth.user.id, creator.id, page())).rejects.toThrow('unavailable');
    await expect(repo.seen(other.auth.user.id, creator.id)).rejects.toThrow('unavailable');
    await expect(repo.moveCreator(other.auth.user.id, creator.id, null)).rejects.toThrow('unavailable');
    await expect(repo.poster(other.auth.user.id, asset.id)).rejects.toThrow('unavailable');
    await expect(repo.watch(other.auth.user.id, asset.id, { watched: true, position: 0 })).rejects.toThrow(
      'unavailable',
    );
    expect(await db.selectFrom('media_watch').select('ownerId').where('assetId', '=', asset.id).execute()).toEqual([
      { ownerId: auth.user.id },
    ]);
  });

  it('moves a creator into a private folder and keeps the cover the site gave', async () => {
    const { repo, auth, ctx, asset, creator } = await saved();
    const { album: folder } = await ctx.newAlbum({ ownerId: auth.user.id, libraryScope: LibraryScope.Design });
    await repo.moveCreator(auth.user.id, creator.id, folder.id);
    expect((await repo.creators(auth.user.id))[0].parentAlbumId).toBe(folder.id);
    await repo.moveCreator(auth.user.id, creator.id, null);
    expect((await repo.creators(auth.user.id))[0].parentAlbumId).toBeNull();
    const other = await setup();
    await expect(repo.moveCreator(auth.user.id, creator.id, other.album.id)).rejects.toThrow('unavailable');

    await expect(repo.poster(auth.user.id, asset.id)).rejects.toThrow('unavailable');
    await repo.setPoster(auth.user.id, asset.id, entry, '/private/poster.jpg');
    expect(await repo.poster(auth.user.id, asset.id)).toBe('/private/poster.jpg');
    await repo.setCreatorImage(creator.id, 'avatar', 'https://cdn.example.org/other', '/private/stale.jpg');
    expect((await repo.creator(auth.user.id, creator.id)).avatarPath).toBeNull();
    await repo.setCreatorImage(creator.id, 'avatar', 'https://cdn.example.org/avatar', '/private/avatar.jpg');
    expect((await repo.creator(auth.user.id, creator.id)).avatarPath).toBe('/private/avatar.jpg');
  });

  it('looks further back when the reach widens and removes nothing when it narrows', async () => {
    const { repo, auth, preview, asset } = await saved();
    await identify(preview.id, 'feed');
    const subscription = await repo.createSubscription(
      auth,
      MediaSubscriptionCreateDto.schema.parse({
        inspectionId: preview.id,
        history: { mode: 'new' },
        idempotencyKey: randomUUID(),
      }),
    );
    await db
      .updateTable('media_subscription')
      .set({ historyComplete: true, checkpoint: 'marker', lastReconcileAt: new Date() })
      .where('id', '=', subscription.id)
      .execute();
    const wider = await repo.updateSubscription(auth.user.id, subscription.id, { history: { mode: 'all' } });
    expect(wider).toMatchObject({
      history: { mode: 'all' },
      historyComplete: false,
      checkpoint: null,
      lastReconcileAt: null,
      generation: subscription.generation + 1,
    });
    await db
      .updateTable('media_subscription')
      .set({ historyComplete: true })
      .where('id', '=', subscription.id)
      .execute();
    const narrower = await repo.updateSubscription(auth.user.id, subscription.id, {
      history: { mode: 'new' },
      saves: { live: false },
      quality: 'audio',
    });
    expect(narrower).toMatchObject({
      history: { mode: 'new' },
      saves: { live: false },
      quality: 'audio',
      historyComplete: true,
      generation: wider.generation,
    });
    expect(await db.selectFrom('asset').select('id').where('id', '=', asset.id).execute()).toHaveLength(1);
  });
  it('keeps a download that matched a Photos item as one item in both places (FL-1986)', async () => {
    const { repo, auth, dto, ctx } = await setup();
    const operation = await repo.create(auth, dto),
      item = (await repo.items(operation.id))[0];
    const authority = await claim(auth.user.id, operation.id, item.id);
    await repo.uploadId(authority);
    const { asset } = await ctx.newAsset({ ownerId: auth.user.id });
    await db
      .transaction()
      .execute((tx) => repo.publish(tx, authority, () => Promise.resolve({ id: asset.id, status: 'duplicate' })));
    const rows = await db
      .selectFrom('asset')
      .select(['id', 'libraryScope'])
      .where('ownerId', '=', auth.user.id)
      .execute();
    expect(rows).toEqual([{ id: asset.id, libraryScope: LibraryScope.Both }]);
    expect(await db.selectFrom('album_asset').select('assetId').where('albumId', '=', dto.albumId!).execute()).toEqual([
      { assetId: asset.id },
    ]);
  });
  it('shows a new download in Photos while "Show Boards albums in Photos" is on (FL-1986)', async () => {
    const { repo, auth, dto, ctx } = await setup();
    await db
      .insertInto('user_metadata')
      .values({ userId: auth.user.id, key: UserMetadataKey.Preferences, value: { boards: { showInPhotos: true } } })
      .execute();
    const operation = await repo.create(auth, dto),
      item = (await repo.items(operation.id))[0];
    const authority = await claim(auth.user.id, operation.id, item.id);
    await repo.uploadId(authority);
    const { asset } = await ctx.newAsset({ ownerId: auth.user.id, libraryScope: LibraryScope.Design });
    await db
      .transaction()
      .execute((tx) => repo.publish(tx, authority, () => Promise.resolve({ id: asset.id, status: 'created' })));
    expect(
      await db.selectFrom('asset').select('libraryScope').where('id', '=', asset.id).executeTakeFirstOrThrow(),
    ).toEqual({ libraryScope: LibraryScope.Both });
  });
  it('keeps downloading into the album a Boards album was merged into (FL-1986)', async () => {
    const { repo, auth, dto, ctx, album } = await setup();
    const { album: photos } = await ctx.newAlbum({ ownerId: auth.user.id });
    const creator = await db
      .insertInto('media_creator')
      .values({ ownerId: auth.user.id, provider: 'fixture', creatorId: 'creator', name: 'Creator', albumId: album.id })
      .returning('id')
      .executeTakeFirstOrThrow();
    await expect(repo.destination(db, auth.user.id, photos.id)).rejects.toThrow('Boards collection is unavailable');

    const merge = new AlbumMergeRepository(db);
    await merge.moveImportAlbums(album.id, photos.id);
    await merge.keepInBoth(album.id, photos.id, auth.user.id);

    await expect(repo.destination(db, auth.user.id, photos.id)).resolves.not.toThrow();
    expect(
      await db.selectFrom('media_creator').select('albumId').where('id', '=', creator.id).executeTakeFirstOrThrow(),
    ).toEqual({ albumId: photos.id });
    // a new download goes where the creator now points
    const operation = await repo.create(auth, { ...dto, albumId: photos.id }),
      item = (await repo.items(operation.id))[0];
    const authority = await claim(auth.user.id, operation.id, item.id);
    await repo.uploadId(authority);
    const { asset } = await ctx.newAsset({ ownerId: auth.user.id, libraryScope: LibraryScope.Design });
    await db
      .transaction()
      .execute((tx) => repo.publish(tx, authority, () => Promise.resolve({ id: asset.id, status: 'created' })));
    expect(await db.selectFrom('album_asset').select('assetId').where('albumId', '=', photos.id).execute()).toEqual([
      { assetId: asset.id },
    ]);
  });
  it('keeps the album in Photos when the Boards album is the one that stays (FL-1986)', async () => {
    const { auth, ctx, album } = await setup();
    const { asset } = await ctx.newAsset({ ownerId: auth.user.id });
    const { album: photos } = await ctx.newAlbum({ ownerId: auth.user.id });
    await db.insertInto('album_asset').values({ albumId: album.id, assetId: asset.id }).execute();
    const scope = async (table: 'album' | 'asset', id: string) =>
      (await db.selectFrom(table).select('libraryScope').where('id', '=', id).executeTakeFirstOrThrow()).libraryScope;

    const merge = new AlbumMergeRepository(db);
    await merge.keepInBoth(photos.id, album.id, auth.user.id);
    expect(await scope('album', album.id)).toBe(LibraryScope.Both);
    // a Photos item in the album that stays is a Boards item too
    expect(await scope('asset', asset.id)).toBe(LibraryScope.Both);

    // a Photos album merged into one already in both places: the items it brought are Boards items too
    const { asset: brought } = await ctx.newAsset({ ownerId: auth.user.id });
    await db.insertInto('album_asset').values({ albumId: album.id, assetId: brought.id }).execute();
    await merge.keepInBoth(photos.id, album.id, auth.user.id);
    expect(await scope('asset', brought.id)).toBe(LibraryScope.Both);

    // two albums of the same kind are left as they are
    const { album: other } = await ctx.newAlbum({ ownerId: auth.user.id });
    const { album: another } = await ctx.newAlbum({ ownerId: auth.user.id });
    await merge.keepInBoth(other.id, another.id, auth.user.id);
    expect(await scope('album', another.id)).toBe(LibraryScope.Personal);
  });
  it('pages the Downloads list with true counts, pauses all per owner and removes only the list entry (FL-1745)', async () => {
    const { repo, auth, dto, album, ctx } = await setup();
    const owner = auth.user.id;
    const { user: other } = await ctx.newUser();
    // three downloads a day apart, oldest first; the preview they came from is not a download
    const made: string[] = [];
    for (const day of [1, 2, 3]) {
      const row = await repo.create(auth, { ...dto, idempotencyKey: randomUUID() });
      await db
        .updateTable('media_import')
        .set({ createdAt: new Date(Date.UTC(2026, 0, day)) })
        .where('id', '=', row.id)
        .execute();
      made.push(row.id);
    }
    const [saved, failed, waiting] = made;
    const settle = async (id: string, state: 'saved' | 'failed') => {
      await db.updateTable('media_import').set({ state }).where('id', '=', id).execute();
      await db.updateTable('media_import_item').set({ state }).where('importId', '=', id).execute();
    };
    await settle(saved, 'saved');
    await settle(failed, 'failed');
    // stopped before it found any file: it still needs its owner
    const { id: stopped } = await db
      .insertInto('media_import')
      .values({ ownerId: owner, urls: [entry.pageUrl], albumId: album.id, state: 'paused' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const ids = async (options: Parameters<typeof repo.downloads>[1]) =>
      (await repo.downloads(owner, options)).map(({ id }) => id);

    // newest first, and one row more than asked says another page follows
    expect(await ids({ limit: 2 })).toEqual([stopped, waiting, failed]);
    expect(await ids({ limit: 2, cursor: waiting })).toEqual([failed, saved]);
    expect(await ids({ limit: 50, show: 'needs' })).toEqual([stopped, failed]);
    expect(await ids({ limit: 50, show: 'saved' })).toEqual([saved]);
    expect(await ids({ limit: 50, show: 'waiting' })).toEqual([waiting]);
    expect(await ids({ limit: 50, show: 'running' })).toEqual([]);
    expect(await repo.downloadCounts(owner)).toEqual({ all: 3, saved: 1, running: 0, waiting: 1, needs: 2 });
    // never another account's
    expect(await repo.downloads(other.id, { limit: 50 })).toEqual([]);
    expect(await repo.downloads(other.id, { limit: 50, cursor: waiting })).toEqual([]);
    expect(await repo.downloadCounts(other.id)).toEqual({ all: 0, saved: 0, running: 0, waiting: 0, needs: 0 });

    // Pause all: this owner's downloads stop being handed out; a preview, and everyone else, carries on
    const preview = await repo.inspect(owner, null, { urls: [entry.pageUrl] });
    // old enough to be among the first the scheduler hands out, whatever else this database holds
    await db
      .updateTable('media_import')
      .set({ createdAt: new Date(Date.UTC(2026, 0, 4)) })
      .where('id', '=', preview.id)
      .execute();
    const due = async () => (await repo.recoverable()).filter(({ ownerId }) => ownerId === owner).map(({ id }) => id);
    expect(await repo.downloadsPaused(owner)).toBe(false);
    expect(await due()).toEqual(expect.arrayContaining([waiting, preview.id]));
    await repo.pauseDownloads(owner, true);
    expect(await repo.downloadsPaused(owner)).toBe(true);
    expect(await repo.downloadsPaused(other.id)).toBe(false);
    expect(await due()).toEqual([preview.id]);
    // it is kept with the account's preferences, beside the ones already there
    await db
      .updateTable('user_metadata')
      .set({ value: { boards: { showInPhotos: true, downloadsPaused: true } } })
      .where('userId', '=', owner)
      .where('key', '=', UserMetadataKey.Preferences)
      .execute();
    await repo.pauseDownloads(owner, false);
    expect(await repo.downloadsPaused(owner)).toBe(false);
    expect(
      await db
        .selectFrom('user_metadata')
        .select('value')
        .where('userId', '=', owner)
        .where('key', '=', UserMetadataKey.Preferences)
        .executeTakeFirstOrThrow(),
    ).toEqual({ value: { boards: { showInPhotos: true, downloadsPaused: false } } });
    expect(await due()).toEqual(expect.arrayContaining([waiting, preview.id]));

    // Remove: not while it runs, not another account's, and what it saved is still on record
    await expect(repo.remove(owner, waiting)).rejects.toThrow('Stop this download before removing it');
    await expect(repo.remove(other.id, saved)).rejects.toThrow('Media import unavailable');
    await repo.remove(owner, saved);
    expect(await ids({ limit: 50 })).toEqual([stopped, waiting, failed]);
    expect(await repo.items(saved)).toMatchObject([{ state: 'saved', sourceKey: 'source' }]);
    expect((await repo.downloadCounts(owner)).saved).toBe(0);

    // a removed download never comes back: not on the older list, and never tried again (with no collection a
    // retry would inspect the site afresh); a preview still is listed and can be tried again
    await repo.remove(owner, failed);
    await expect(repo.retry(owner, failed, randomUUID())).rejects.toThrow('This download was removed');
    expect(await db.selectFrom('media_import').select('state').where('id', '=', failed).executeTakeFirst()).toEqual({
      state: 'failed',
    });
    expect(await repo.items(failed)).toMatchObject([{ state: 'failed' }]);
    const listed = (await repo.list(owner)).map(({ id }) => id);
    expect(listed).toEqual(expect.arrayContaining([waiting, stopped, preview.id]));
    expect(listed).not.toContain(saved);
    expect(listed).not.toContain(failed);
    await db.updateTable('media_import').set({ state: 'failed' }).where('id', '=', preview.id).execute();
    await expect(repo.retry(owner, preview.id, randomUUID())).resolves.toMatchObject({ state: 'inspecting' });
  });
});
