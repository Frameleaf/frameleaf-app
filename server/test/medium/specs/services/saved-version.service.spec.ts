import { Kysely, sql } from 'kysely';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { AssetDevelopRevisionKind, AssetDevelopRevisionStatus } from 'src/dtos/asset-develop.dto.js';
import { AssetMediaSize } from 'src/dtos/asset-media.dto.js';
import { AssetFileType, SharedLinkType } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AssetDevelopRepository } from 'src/repositories/asset-develop.repository.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DownloadRepository } from 'src/repositories/download.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import { PhotoToolsRepository } from 'src/repositories/photo-tools.repository.js';
import { PhotographyWorkflowRepository } from 'src/repositories/photography-workflow.repository.js';
import { SharedLinkRepository } from 'src/repositories/shared-link.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetDevelopService } from 'src/services/asset-develop.service.js';
import { AssetMediaService } from 'src/services/asset-media.service.js';
import { defaultDevelopRecipe } from 'src/utils/develop-recipe.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

/** FL-2099, FL-2102, FL-2104: what everyone a photo is shared with is shown once its owner saves a version. */
let db: Kysely<DB>;
let folder: string;
beforeAll(async () => {
  db = await getKyselyDB();
  folder = await mkdtemp(join(tmpdir(), 'saved-version-'));
  StorageCore.setMediaLocation(folder);
});
afterAll(async () => {
  await db?.destroy();
  await rm(folder, { recursive: true, force: true });
});

const ORIGINAL = { width: 800, height: 600 };
const VERSION = { width: 300, height: 600 };

const picture = async (name: string, size: { width: number; height: number }, background: string) => {
  const path = join(folder, name);
  await sharp({ create: { ...size, channels: 3, background } })
    .jpeg()
    .toFile(path);
  return path;
};

const setup = async () => {
  const { sut: media, ctx } = newMediumService(AssetMediaService, {
    database: db,
    real: [
      AccessRepository,
      AssetRepository,
      ConfigRepository,
      DownloadRepository,
      SharedLinkRepository,
      SystemMetadataRepository,
      UserRepository,
    ],
    mock: [LoggingRepository, WebsocketRepository],
  });
  const logger = { setContext() {}, log() {}, warn() {}, error() {}, debug() {}, verbose() {} } as never;
  const jobs = {
    queue: vi.fn(),
    queueAll: vi.fn(),
    collectFollowups: vi.fn((action: () => Promise<void>) => action()),
  };
  const revisions = new AssetDevelopRepository(db);
  const develop: AssetDevelopService = new AssetDevelopService(
    logger,
    new AccessRepository(db),
    new AssetRepository(db),
    new AssetJobRepository(db),
    revisions,
    new ConfigRepository(),
    new CryptoRepository(),
    jobs as never,
    new MediaRepository(logger),
    new PhotoToolsRepository(db),
    new StorageRepository(logger),
    new SystemMetadataRepository(db),
    new MediaOperationRepository(db),
    {} as never,
    { emit: vi.fn((_: string, event: { assetId: string }) => develop.showSavedVersion(event)) } as never,
  );

  const { user: owner } = await ctx.newUser();
  const { user: member } = await ctx.newUser();
  const { user: recipient } = await ctx.newUser();
  const original = await picture(`${owner.id}-original.jpg`, ORIGINAL, 'red');
  const { asset } = await ctx.newAsset({ ownerId: owner.id, originalPath: original, ...ORIGINAL });
  await ctx.newExif({ assetId: asset.id, exifImageWidth: ORIGINAL.width, exifImageHeight: ORIGINAL.height });
  for (const type of [AssetFileType.Thumbnail, AssetFileType.Preview, AssetFileType.FullSize]) {
    await ctx.newAssetFile({ assetId: asset.id, type, path: original, isEdited: false });
  }
  const { album } = await ctx.newAlbum({ ownerId: owner.id }, [asset.id]);
  await ctx.newAlbumUser({ albumId: album.id, userId: member.id });
  await sql`INSERT INTO asset_user_share ("assetId", "ownerId", "sharedWithId")
    VALUES (${asset.id}, ${owner.id}, ${recipient.id})`.execute(db);
  const link = await ctx.get(SharedLinkRepository).create({
    userId: owner.id,
    type: SharedLinkType.Individual,
    key: Buffer.from(owner.id),
    allowUpload: false,
    allowDownload: true,
    showExif: true,
    assetIds: [asset.id],
  });
  const ownerAuth = factory.auth({ user: { id: owner.id } });
  const everyoneElse: [string, AuthDto][] = [
    ['an album member', factory.auth({ user: { id: member.id } })],
    ['a person it is shared with', factory.auth({ user: { id: recipient.id } })],
    ['a shared link visitor', { user: ownerAuth.user, sharedLink: link } as never],
  ];

  const save = async (name: string, size = VERSION, unsaved = false) => {
    const previewPath = await picture(`${asset.id}-${name}-preview.jpg`, size, name);
    const masterPath = await picture(`${asset.id}-${name}-master.jpg`, size, name);
    const created = await revisions.create({
      assetId: asset.id,
      ownerId: owner.id,
      recipe: defaultDevelopRecipe(),
      recipeVersion: 1,
      label: name,
      status: AssetDevelopRevisionStatus.Rendered,
      kind: AssetDevelopRevisionKind.External,
    });
    await revisions.update(created.id, { previewPath, masterPath, ...size, renderedAt: new Date() });
    if (unsaved) {
      await revisions.createGenerativeEdit(
        {
          assetId: asset.id,
          ownerId: owner.id,
          revisionId: created.id,
          mode: 'instruct',
          prompt: 'warmer',
          params: {},
          seed: 1,
          referenceAssetId: null,
        },
        [],
      );
    }
    await revisions.setCurrent(asset.id, created.id);
    await develop.showSavedVersion({ assetId: asset.id });
    return { id: created.id, previewPath, masterPath };
  };
  const view = async (auth: AuthDto, size: AssetMediaSize, edited: boolean | undefined = true) =>
    (await media.viewThumbnail(auth, asset.id, { size, edited })) as { path?: string; targetSize?: string };
  const row = () =>
    db
      .selectFrom('asset')
      .select(['width', 'height', 'thumbhash'])
      .where('id', '=', asset.id)
      .executeTakeFirstOrThrow();
  const thumbnailOf = async (id: string) =>
    (
      await sql<{
        path: string | null;
      }>`SELECT "thumbnailPath" AS path FROM asset_develop_revision WHERE id = ${id}`.execute(db)
    ).rows[0].path;

  const clientProof = async () => (await new PhotographyWorkflowRepository(db).proofSource(asset.id))?.path;

  return { clientProof, media, develop, asset, original, ownerAuth, everyoneElse, save, view, row, thumbnailOf };
};

describe('a saved version', () => {
  it('is what everyone the photo is shared with sees and downloads, and the original comes back on revert', async () => {
    const { clientProof, media, develop, asset, original, ownerAuth, everyoneElse, save, view, thumbnailOf } =
      await setup();
    const version = await save('blue');
    const thumbnail = await thumbnailOf(version.id);
    expect(thumbnail).toMatch(/_thumbnail\./);
    for (const [who, auth] of everyoneElse) {
      // whatever they ask for: the original stays the owner's
      for (const edited of [true, false]) {
        expect((await view(auth, AssetMediaSize.THUMBNAIL, edited)).path, who).toBe(thumbnail);
        expect((await view(auth, AssetMediaSize.PREVIEW, edited)).path, who).toBe(version.previewPath);
        expect((await view(auth, AssetMediaSize.FULLSIZE, edited)).path, who).toBe(version.masterPath);
        expect((await media.downloadOriginal(auth, asset.id, { edited })).path, who).toBe(version.masterPath);
      }
    }
    expect((await view(ownerAuth, AssetMediaSize.THUMBNAIL)).path).toBe(thumbnail);
    expect(await clientProof()).toBe(version.previewPath);
    // the owner can still ask for the original
    expect((await media.downloadOriginal(ownerAuth, asset.id, { edited: false })).path).toBe(original);

    await develop.revert(ownerAuth, asset.id, {});
    expect(await clientProof()).toBe(original);
    for (const [who, auth] of everyoneElse) {
      expect((await view(auth, AssetMediaSize.THUMBNAIL)).path, who).toBe(original);
      expect((await view(auth, AssetMediaSize.PREVIEW)).path, who).toBe(original);
      expect((await media.downloadOriginal(auth, asset.id, {})).path, who).toBe(original);
    }
  });

  it('gives the photo its own size and thumbhash, again on a second save, and the original its own on revert', async () => {
    const { develop, asset, ownerAuth, save, row } = await setup();
    const before = await row();
    await save('blue');
    const first = await row();
    expect(first).toMatchObject(VERSION);
    expect(first.thumbhash).not.toEqual(before.thumbhash);
    await save('green', { width: 600, height: 300 });
    const second = await row();
    expect(second).toMatchObject({ width: 600, height: 300 });
    expect(second.thumbhash).not.toEqual(first.thumbhash);
    await develop.revert(ownerAuth, asset.id, {});
    const reverted = await row();
    expect(reverted).toMatchObject(ORIGINAL);
    expect(reverted.thumbhash).not.toEqual(second.thumbhash);
  });

  it('keeps an unsaved Generate try with its owner: others stay on the version before it', async () => {
    const { ownerAuth, everyoneElse, save, view, row } = await setup();
    const saved = await save('blue');
    const unsaved = await save('green', { width: 600, height: 300 }, true);
    expect((await view(ownerAuth, AssetMediaSize.PREVIEW)).path).toBe(unsaved.previewPath);
    for (const [who, auth] of everyoneElse) {
      expect((await view(auth, AssetMediaSize.PREVIEW)).path, who).toBe(saved.previewPath);
    }
    expect(await row()).toMatchObject(VERSION);
  });
});
