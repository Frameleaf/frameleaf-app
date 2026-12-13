import { Kysely, sql } from 'kysely';
import { randomBytes } from 'node:crypto';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { SharedLinkType } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { SharedLinkAssetRepository } from 'src/repositories/shared-link-asset.repository.js';
import { SharedLinkRepository } from 'src/repositories/shared-link.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { DB } from 'src/schema/index.js';
import { SharedLinkService } from 'src/services/shared-link.service.js';
import { clearConfigCache } from 'src/utils/config.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let defaultDatabase: Kysely<DB>;

const setup = () =>
  newMediumService(SharedLinkService, {
    database: defaultDatabase,
    real: [
      AccessRepository,
      ConfigRepository,
      CryptoRepository,
      DatabaseRepository,
      SessionRepository,
      SharedLinkRepository,
      SharedLinkAssetRepository,
      SystemMetadataRepository,
    ],
    mock: [LoggingRepository, StorageRepository],
  });

type Counting = {
  recordSharedLinkActivity: (
    auth: AuthDto,
    kind: 'view' | 'download',
    visitor?: { address?: string; sessionToken?: string },
  ) => Promise<void>;
};

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

beforeEach(() => clearConfigCache());
afterAll(() => clearConfigCache());

/** FL-915: view and download totals of a shared link, against the real table. */
describe('shared link view and download counts (FL-915)', () => {
  const newLink = async (ctx: ReturnType<typeof setup>['ctx']) => {
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const sharedLink = await ctx.get(SharedLinkRepository).create({
      key: randomBytes(50),
      id: factory.uuid(),
      userId: user.id,
      allowUpload: false,
      type: SharedLinkType.Individual,
      assetIds: [asset.id],
    });
    return { user, sharedLink, auth: factory.auth({ user }), visitor: { user, sharedLink } as AuthDto };
  };
  const record = (sut: SharedLinkService, ...args: Parameters<Counting['recordSharedLinkActivity']>) =>
    (sut as unknown as Counting).recordSharedLinkActivity(...args);

  it('starts at nothing, then adds each view and download in one row', async () => {
    const { sut, ctx } = setup();
    const { sharedLink, auth } = await newLink(ctx);
    const repository = ctx.get(SharedLinkRepository);

    await expect(sut.get(auth, sharedLink.id)).resolves.toMatchObject({
      stats: { viewCount: 0, downloadCount: 0, lastViewedAt: null, lastDownloadedAt: null },
    });

    await repository.recordView(sharedLink.id);
    await repository.recordView(sharedLink.id);
    await repository.recordDownload(sharedLink.id);

    const { stats } = await sut.get(auth, sharedLink.id);
    expect(stats).toMatchObject({ viewCount: 2, downloadCount: 1 });
    expect(stats?.lastViewedAt).toBeInstanceOf(Date);
    expect(stats?.lastDownloadedAt).toBeInstanceOf(Date);
    await expect(repository.getActivity([sharedLink.id])).resolves.toHaveLength(1);
  });

  it('adds up views made at the same moment', async () => {
    const { ctx } = setup();
    const { sharedLink } = await newLink(ctx);
    const repository = ctx.get(SharedLinkRepository);

    await Promise.all(Array.from({ length: 20 }, () => repository.recordView(sharedLink.id)));

    await expect(repository.getActivity([sharedLink.id])).resolves.toEqual([
      expect.objectContaining({ sharedLinkId: sharedLink.id, viewCount: 20, downloadCount: 0 }),
    ]);
  });

  it('counts a visitor once inside 30 minutes, and never the owner', async () => {
    const { sut, ctx } = setup();
    const { user, sharedLink, auth, visitor } = await newLink(ctx);
    const token = randomBytes(32).toString('base64url');
    await ctx.newSession({ userId: user.id, token: ctx.get(CryptoRepository).hashSha256(token) });

    // the owner, signed in, opening their own link and downloading from it
    await record(sut, visitor, 'view', { address: '203.0.113.50', sessionToken: token });
    await record(sut, visitor, 'download', { sessionToken: token });
    await expect(sut.get(auth, sharedLink.id)).resolves.toMatchObject({
      stats: { viewCount: 0, downloadCount: 0, lastViewedAt: null },
    });

    // a visitor opening the page, reloading it, and downloading twice
    await record(sut, visitor, 'view', { address: '203.0.113.51' });
    await record(sut, visitor, 'view', { address: '203.0.113.51' });
    await record(sut, visitor, 'download', {});
    await record(sut, visitor, 'download', {});
    // and somebody else
    await record(sut, visitor, 'view', { address: '203.0.113.52' });

    await expect(sut.get(auth, sharedLink.id)).resolves.toMatchObject({
      stats: { viewCount: 2, downloadCount: 2 },
    });
  });

  it('keeps no address and no visitor hash in the table', async () => {
    const { sut, ctx } = setup();
    const { sharedLink, visitor } = await newLink(ctx);

    await record(sut, visitor, 'view', { address: '203.0.113.60' });

    const { rows } = await sql<Record<string, unknown>>`
      select * from shared_link_activity where "sharedLinkId" = ${sharedLink.id}
    `.execute(defaultDatabase);
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]).toSorted()).toEqual([
      'downloadCount',
      'lastDownloadedAt',
      'lastViewedAt',
      'sharedLinkId',
      'viewCount',
    ]);
    expect(JSON.stringify(rows)).not.toContain('203.0.113.60');
  });

  it('gives the figures to the owner only, a whole list in one read', async () => {
    const { sut, ctx } = setup();
    const { sharedLink, auth, visitor } = await newLink(ctx);
    await ctx.get(SharedLinkRepository).recordView(sharedLink.id);

    const [listedLink] = await sut.getAll(auth, {});
    expect(listedLink.stats).toMatchObject({ viewCount: 1, downloadCount: 0 });
    const page = await sut.getPage(auth, { take: 60 });
    expect(page.links[0].stats).toMatchObject({ viewCount: 1, downloadCount: 0 });

    // what the link's visitors are sent says nothing of it
    await expect(sut.getMine(visitor, [])).resolves.not.toHaveProperty('stats');
  });

  it('survives an edit and goes with the link when it is deleted', async () => {
    const { sut, ctx } = setup();
    const { sharedLink, auth } = await newLink(ctx);
    const repository = ctx.get(SharedLinkRepository);
    await repository.recordView(sharedLink.id);
    await repository.recordDownload(sharedLink.id);

    await expect(
      sut.update(auth, sharedLink.id, { description: 'Renamed', allowDownload: false, slug: factory.uuid() }),
    ).resolves.toMatchObject({ description: 'Renamed', stats: { viewCount: 1, downloadCount: 1 } });

    await sut.remove(auth, sharedLink.id);
    await expect(repository.getActivity([sharedLink.id])).resolves.toEqual([]);
  });
});
