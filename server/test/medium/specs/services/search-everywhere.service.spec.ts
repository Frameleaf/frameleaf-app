import { Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { EverywhereSearchDto, SearchMatchKind, SearchMatchStatus } from 'src/dtos/search.dto.js';
import { AssetLockReason, AssetType, AssetVisibility, MediaOperationKind } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MachineLearningRepository } from 'src/repositories/machine-learning.repository.js';
import { MapRepository } from 'src/repositories/map.repository.js';
import { MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { MlDestinationRepository } from 'src/repositories/ml-destination.repository.js';
import { PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { SpeechRepository } from 'src/repositories/speech.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { SearchService } from 'src/services/search.service.js';
import { clearConfigCache } from 'src/utils/config.js';
import { upsertTags } from 'src/utils/tag.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory, newEmbedding } from 'test/small.factory.js';
import { getActiveForkKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;
let dimensions: number;

beforeAll(async () => {
  StorageCore.setMediaLocation('/data');
  db = await getActiveForkKyselyDB();
  dimensions = (await new DatabaseRepository(db, LoggingRepository.create(), new ConfigRepository()).getDimensionSize(
    'smart_search',
  )) as number;
});
afterAll(async () => {
  await db?.destroy();
});
afterEach(async () => {
  // a video left waiting would be the next one claimed
  await db.deleteFrom('media_operation').execute();
});

const setup = async () => {
  clearConfigCache();
  const { sut, ctx } = newMediumService(SearchService, {
    database: db,
    real: [
      AccessRepository,
      AssetRepository,
      ConfigRepository,
      DatabaseRepository,
      MapRepository,
      PartnerRepository,
      PersonRepository,
      SearchRepository,
      SystemMetadataRepository,
      TagRepository,
      UserRepository,
    ],
    mock: [LoggingRepository, MachineLearningRepository, MlDestinationRepository, JobRepository],
  });
  ctx.getMock(JobRepository).pinDestination.mockImplementation((_workload, id) => Promise.resolve(id));
  const machineLearning = ctx.getMock(MachineLearningRepository);
  machineLearning.clipCacheKey.mockResolvedValue(randomUUID());
  machineLearning.clipIndexStale.mockResolvedValue(false);
  machineLearning.captureClipRead.mockResolvedValue({
    assertCurrent: () => Promise.resolve(),
    publish: (write) => write(),
  });
  machineLearning.encodeText.mockResolvedValue(newEmbedding(dimensions));

  const { user } = await ctx.newUser();
  const locked = factory.auth({ user: { id: user.id } });
  const unlocked = factory.auth({ user: { id: user.id }, session: { hasElevatedPermission: true } });

  const photo = async (dto: Parameters<typeof ctx.newAsset>[0] = {}, exif: Record<string, unknown> = {}) => {
    const { asset } = await ctx.newAsset({ ownerId: user.id, originalFileName: 'IMG_1.jpg', ...dto });
    await ctx.newExif({ assetId: asset.id, fileSizeInByte: 1000, ...exif });
    return asset.id;
  };
  const lock = (assetId: string) =>
    db.insertInto('asset_lock').values({ assetId, reason: AssetLockReason.Marked }).execute();
  const show = (assetId: string) =>
    db
      .insertInto('smart_search')
      .values({ assetId, embedding: newEmbedding(dimensions) })
      .execute();
  const read = (assetId: string, text: string) => db.insertInto('ocr_search').values({ assetId, text }).execute();
  const personIn = async (name: string, assetIds: string[], extra = {}) => {
    const { person } = await ctx.newPerson({ ownerId: user.id, name, ...extra });
    for (const assetId of assetIds) {
      await ctx.newAssetFace({ assetId, personGroupId: person.personGroupId });
    }
    return person;
  };
  const search = (query: string, extra: Partial<EverywhereSearchDto> = {}, auth: AuthDto = locked) =>
    sut.searchEverywhere(auth, { query, size: 100, ...extra });

  return { sut, ctx, user, locked, unlocked, photo, lock, show, read, personIn, search, machineLearning };
};

type Result = Awaited<ReturnType<SearchService['searchEverywhere']>>;
const idsOf = (result: Result) => result.items.map(({ asset }) => asset.id);
const counts = (result: Result) =>
  Object.fromEntries(result.kinds.filter(({ count }) => count > 0).map(({ kind, count }) => [kind, count]));
const statusOf = (result: Result, kind: SearchMatchKind) => result.kinds.find((item) => item.kind === kind)?.status;
const reasons = (result: Result, id: string) => result.items.find(({ asset }) => asset.id === id)?.matches;

/** Makes the videos of a library say these words, as the speech index stores them. */
const say = async (ownerId: string, words: string[], count = 1) => {
  const speech = new SpeechRepository(db);
  const operations = new MediaOperationRepository(db);
  if (!(await speech.settings(ownerId))) {
    const { generation } = await speech.configure(ownerId, {
      expectedGeneration: null,
      enabled: true,
      scope: 'library',
      albumIds: [],
      destinationId: randomUUID(),
    });
    await speech.setModel(ownerId, generation, 'a'.repeat(64));
  }
  await speech.reconcile(ownerId);
  for (let index = 0; index < count; index++) {
    const { operation, claimToken } = (await operations.claimNext({
      kinds: [MediaOperationKind.SpeechTranscription],
      workerId: 'test',
      leaseMs: 60_000,
    }))!;
    const said = words.map((text, i) => ({ text, startMs: i * 1000, endMs: i * 1000 + 900 }));
    await speech.saveChunk(operation, claimToken, 0, said, 'whisper-small', 'en');
    await operations.beginValidation(operation.id, claimToken, true);
    await speech.publish(operation, claimToken, 'whisper-small', 'en');
  }
};

describe('SearchService.searchEverywhere', () => {
  it('finds words in quotes in names, file names, folders and descriptions too (FL-2484)', async () => {
    const { user, photo, personIn, search } = await setup();
    const file = await photo({ originalFileName: 'Lake Louise 3.jpg' });
    const folder = await photo({ originalPath: `/data/library/${user.id}/Trips/Lake Louise/IMG_1.jpg` });
    const described = await photo({}, { description: 'Morning at Lake Louise' });
    const named = await photo();
    await personIn('Lake Louise Lodge', [named]);
    await photo({ originalFileName: 'Louise at the lake.jpg' });

    const found = await search('"lake louise"');
    expect(idsOf(found).toSorted()).toEqual([file, folder, described, named].toSorted());
    expect(counts(found)).toEqual({ names: 1, fileName: 2, description: 1 });
  });

  it('finds the words in every kind, lists each photo once and says why', async () => {
    const { user, photo, show, read, personIn, search } = await setup();
    const both = await photo({ originalFileName: 'harbour-1.jpg' }, { city: 'Harbour Grace', country: 'Canada' });
    const shown = await photo();
    const named = await photo();
    const text = await photo();
    const video = await photo({ type: AssetType.Video });
    const described = await photo({}, { description: 'Grandpa and the boats in the harbour, 1974' });
    const credited = await photo({}, { make: 'Canon', model: 'Canon EOS R5', artist: 'Harbour Studio' });
    await photo({ originalFileName: 'other.jpg' }, { city: 'Calgary' });
    await show(shown);
    await personIn('Harbour Lee', [named]);
    await read(text, 'open daily until nine at the harbour cafe by the pier');
    await say(user.id, ['see', 'you', 'at', 'the', 'harbour', 'tonight']);

    const result = await search('harbour');

    expect(result.total).toBe(7);
    expect(result.capped).toBe(false);
    expect(new Set(idsOf(result))).toEqual(new Set([both, shown, named, text, video, described, credited]));
    expect(idsOf(result)).toHaveLength(7);
    expect(idsOf(result)[0]).toBe(shown);
    expect(new Set(idsOf(result).slice(1, 3))).toEqual(new Set([both, named]));
    expect(counts(result)).toEqual({
      shows: 1,
      names: 1,
      places: 1,
      text: 1,
      spoken: 1,
      fileName: 1,
      description: 1,
      camera: 1,
    });
    expect(result.kinds.every(({ status }) => status === SearchMatchStatus.Ready)).toBe(true);
    expect(reasons(result, both)).toEqual([
      { kind: 'places', text: 'Harbour Grace' },
      { kind: 'fileName', text: 'harbour-1.jpg' },
    ]);
    expect(reasons(result, shown)).toEqual([{ kind: 'shows' }]);
    expect(reasons(result, named)).toEqual([{ kind: 'names', text: 'Harbour Lee' }]);
    expect(reasons(result, text)).toEqual([
      { kind: 'text', text: expect.stringContaining('the harbour cafe') as unknown as string },
    ]);
    expect(reasons(result, video)).toEqual([
      { kind: 'spoken', text: 'see you at the harbour tonight', startMs: 4000, endMs: 4900 },
    ]);
    expect(reasons(result, described)).toEqual([{ kind: 'description', text: '…the boats in the harbour, 1974' }]);
    expect(reasons(result, credited)).toEqual([{ kind: 'camera', text: 'Harbour Studio' }]);
  });

  it('finds folders by the path shown for the photo, never by the file in it', async () => {
    const { user, photo, search } = await setup();
    const own = `/data/library/${user.id}`;
    const id = await photo({ originalPath: `${own}/2019/Été en Provence/IMG_1.jpg` });
    const moved = await photo({ originalPath: '/data/library/x/provence/2.jpg', libraryPath: `${own}/2020/2.jpg` });
    await photo({ originalPath: `${own}/2019/provence.jpg` });
    expect(reasons(await search('ete en prov'), id)).toEqual([
      { kind: 'fileName', text: 'IMG_1.jpg', folder: '2019/Été en Provence' },
    ]);
    expect(idsOf(await search('provence'))).toEqual([id]);
    expect(reasons(await search('/2020'), moved)).toEqual([{ kind: 'fileName', text: 'IMG_1.jpg', folder: '2020' }]);
  });

  it('counts a photo once when its file name and its folder both have the words, and names the file only', async () => {
    const { user, photo, search } = await setup();
    const originalPath = `/data/library/${user.id}/Été/ete.jpg`;
    const both = await photo({ originalFileName: 'ete.jpg', originalPath });
    const inFolder = await photo({ originalPath: `/data/library/${user.id}/Été/IMG_1.jpg` });
    const result = await search('été', { foundIn: [SearchMatchKind.FileName] });
    expect(new Set(idsOf(result))).toEqual(new Set([both, inFolder]));
    expect(result.total).toBe(2);
    expect(counts(result)).toEqual({ fileName: 2 });
    expect(reasons(result, both)).toEqual([{ kind: 'fileName', text: 'ete.jpg' }]);
    expect(reasons(result, inFolder)).toEqual([{ kind: 'fileName', text: 'IMG_1.jpg', folder: 'Été' }]);
  });

  it('never finds folders by where Frameleaf keeps its files, only by folders people named', async () => {
    const { user, photo, search } = await setup();
    await photo({ originalPath: `/data/upload/${user.id}/ab/cd/1.jpg` });
    await photo({ originalPath: '/data/library/sarah/2020/2.jpg' });
    await photo({ originalPath: '/mnt/x/3.jpg', libraryPath: '/library/sarah/2020/3.jpg' });
    for (const word of ['data', 'upload', 'library', 'sarah', user.id, 'ab/cd', 'library/sarah']) {
      expect((await search(word)).total, word).toBe(0);
    }

    for (const word of ['data', 'upload', 'library', 'sarah']) {
      const id = await photo({ originalPath: `/data/library/sarah/My ${word}/4.jpg` });
      const result = await search(word);
      expect(idsOf(result), word).toEqual([id]);
      expect(reasons(result, id)).toEqual([{ kind: 'fileName', text: 'IMG_1.jpg', folder: `My ${word}` }]);
    }
  });

  it('never finds folders by the import path of an external library, only by those below it', async () => {
    const { user, photo, search } = await setup();
    const { id: libraryId } = await db
      .insertInto('library')
      .values({ ownerId: user.id, name: 'Home', importPaths: ['/mnt/photos', '/mnt/scans/'], exclusionPatterns: [] })
      .returning('id')
      .executeTakeFirstOrThrow();
    await photo({ libraryId, originalPath: '/mnt/photos/1.jpg' });
    await photo({ libraryId, originalPath: '/mnt/scans/upload/2.jpg' });
    expect((await search('mnt')).total).toBe(0);
    expect((await search('photos')).total).toBe(0);
    expect((await search('scans')).total).toBe(0);

    const below = await photo({ libraryId, originalPath: '/mnt/photos/Old photos/library/3.jpg' });
    expect(reasons(await search('photos'), below)).toEqual([
      { kind: 'fileName', text: 'IMG_1.jpg', folder: 'Old photos/library' },
    ]);
    expect(idsOf(await search('photos'))).toEqual([below]);
    expect(idsOf(await search('library'))).toEqual([below]);
    expect((await search('upload')).total).toBe(1);
  });

  it('finds cameras, lenses and credits by the words in any of them, and never by part of a word', async () => {
    const { photo, search } = await setup();
    const id = await photo(
      {},
      { make: 'Canon', model: 'EOS R5', lensModel: 'RF24-70mm F2.8 L', copyright: 'Zoë Hart' },
    );
    await photo({}, { make: 'Apple', model: 'iPhone 15' });
    const reasonFor = async (query: string) => reasons(await search(query), id);

    expect(await reasonFor('canon r5')).toEqual([{ kind: 'camera', text: 'EOS R5' }]);
    expect(await reasonFor('rf24')).toEqual([{ kind: 'camera', text: 'RF24-70mm F2.8 L' }]);
    expect(await reasonFor('zoe')).toEqual([{ kind: 'camera', text: 'Zoë Hart' }]);
    expect((await search('canon iphone')).total).toBe(0);
    expect((await search('anon')).total).toBe(0);
  });

  it('narrows to the kinds asked for and still counts the others', async () => {
    const { photo, read, search } = await setup();
    const inName = await photo({ originalFileName: 'lantern.jpg' });
    const inText = await photo();
    await read(inText, 'lantern festival');

    const result = await search('lantern', { foundIn: [SearchMatchKind.Text] });
    expect(idsOf(result)).toEqual([inText]);
    expect(result.total).toBe(1);
    expect(counts(result)).toEqual({ text: 1, fileName: 1 });

    const more = await search('lantern', { foundIn: [SearchMatchKind.Text, SearchMatchKind.FileName] });
    expect(new Set(idsOf(more))).toEqual(new Set([inName, inText]));
  });

  it('finds places by province, by a named place, and never by part of a word', async () => {
    const { user, photo, search } = await setup();
    const lake = await photo({}, { city: 'Lake Louise', state: 'Alberta', country: 'Canada' });
    const home = await photo({}, { latitude: 51.05, longitude: -114.07 });
    await photo({}, { city: 'Stuttgart', country: 'Germany' });
    await db
      .insertInto('user_place')
      .values({ ownerId: user.id, name: 'Artist cabin', latitude: 51.05, longitude: -114.07, radiusMeters: 200 })
      .execute();
    const { user: other } = await setup();
    await db
      .insertInto('user_place')
      .values({ ownerId: other.id, name: 'Artist den', latitude: 51.05, longitude: -114.07, radiusMeters: 200 })
      .execute();

    const lakes = await search('lake lou');
    expect(reasons(lakes, lake)).toEqual([{ kind: 'places', text: 'Lake Louise' }]);
    const province = await search('alberta');
    expect(reasons(province, lake)).toEqual([{ kind: 'places', text: 'Alberta' }]);
    const art = await search('art');
    expect(idsOf(art)).toEqual([home]);
    expect(reasons(art, home)).toEqual([{ kind: 'places', text: 'Artist cabin' }]);
  });

  it('finds photos by the community they were taken in, alone or with its city', async () => {
    const { photo, search, unlocked, lock } = await setup();
    const { photo: photoOfOther } = await setup();
    const inCommunity = async (take: typeof photo, name: string, communityId: number) => {
      const assetId = await take({}, { city: 'Calgary', state: 'Alberta', country: 'Canada' });
      await sql`insert into asset_community ("assetId", "communityId", name)
        values (${assetId}, ${communityId}, ${name})`.execute(db);
      return assetId;
    };
    const bowness = await inCommunity(photo, 'Bowness', 1);
    const inglewood = await inCommunity(photo, 'Inglewood', 2);
    const secret = await inCommunity(photo, 'Bowness', 1);
    await lock(secret);
    await inCommunity(photoOfOther, 'Bowness', 1);

    for (const words of ['bowness', 'bown', 'Bowness Calgary']) {
      const result = await search(words);
      expect(idsOf(result), words).toEqual([bowness]);
      expect(counts(result), words).toEqual({ places: 1 });
      expect(reasons(result, bowness), words).toEqual([{ kind: 'places', text: 'Bowness' }]);
    }
    expect(new Set(idsOf(await search('bowness', {}, unlocked)))).toEqual(new Set([bowness, secret]));

    const city = await search('calgary');
    expect(new Set(idsOf(city))).toEqual(new Set([bowness, inglewood]));
    expect(reasons(city, bowness)).toEqual([{ kind: 'places', text: 'Calgary' }]);
  });

  it('pages without a repeat or a gap, also when photos arrive in between', async () => {
    const { photo, show, search } = await setup();
    const ids: string[] = [];
    for (let index = 0; index < 23; index++) {
      const at = new Date(Date.UTC(2020, 0, 1 + (index % 5)));
      const id = await photo(
        { originalFileName: `meadow-${index}.jpg`, fileCreatedAt: at },
        index % 3 === 0 ? { city: 'Meadow Lake' } : {},
      );
      if (index % 2 === 0) {
        await show(id);
      }
      ids.push(id);
    }

    const all = idsOf(await search('meadow'));
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await search('meadow', { size: 5, cursor });
      seen.push(...idsOf(page));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(all);
    expect(new Set(seen)).toEqual(new Set(ids));

    const first = await search('meadow', { size: 5, foundIn: [SearchMatchKind.FileName] });
    await photo({ originalFileName: 'meadow-new.jpg', fileCreatedAt: new Date(Date.UTC(2024, 0, 1)) });
    const second = await search('meadow', {
      size: 100,
      foundIn: [SearchMatchKind.FileName],
      cursor: first.nextCursor!,
    });
    const together = [...idsOf(first), ...idsOf(second)];
    expect(together).toHaveLength(ids.length);
    expect(new Set(together)).toEqual(new Set(ids));
  });

  it('answers without a kind that does not, and pages on without it when it comes back', async () => {
    const { photo, show, search, machineLearning } = await setup();
    const files = [await photo({ originalFileName: 'kite-1.jpg' }), await photo({ originalFileName: 'kite-2.jpg' })];
    await show(await photo());
    machineLearning.encodeText.mockRejectedValue(new Error('connect ECONNREFUSED'));

    const down = await search('kite', { size: 1 });
    expect(statusOf(down, SearchMatchKind.Shows)).toBe('unavailable');
    expect(statusOf(down, SearchMatchKind.FileName)).toBe('ready');
    expect(down.total).toBe(2);

    machineLearning.encodeText.mockResolvedValue(newEmbedding(dimensions));
    const next = await search('kite', { size: 1, cursor: down.nextCursor! });
    expect(statusOf(next, SearchMatchKind.Shows)).toBe('unavailable');
    expect(new Set([...idsOf(down), ...idsOf(next)])).toEqual(new Set(files));

    expect((await search('kite')).total).toBe(3);
  });

  it('names what is turned off or still being prepared, and still searches what was read before', async () => {
    const { ctx, user, photo, show, read, search } = await setup();
    const text = await photo();
    const video = await photo({ type: AssetType.Video });
    await show(text);
    await read(text, 'gondola tickets');
    await say(user.id, ['gondola']);
    await photo({ type: AssetType.Video });
    await new SpeechRepository(db).reconcile(user.id);
    const config = await ctx.getConfig({ withCache: false });
    config.machineLearning.clip.enabled = false;
    config.machineLearning.ocr.enabled = false;
    await ctx.updateConfig(config);
    clearConfigCache();
    try {
      const result = await search('gondola');
      expect(statusOf(result, SearchMatchKind.Shows)).toBe('off');
      expect(statusOf(result, SearchMatchKind.Text)).toBe('off');
      expect(statusOf(result, SearchMatchKind.Spoken)).toBe('preparing');
      expect(counts(result)).toEqual({ text: 1, spoken: 1 });
      expect(new Set(idsOf(result))).toEqual(new Set([text, video]));
    } finally {
      config.machineLearning.clip.enabled = true;
      config.machineLearning.ocr.enabled = true;
      await ctx.updateConfig(config);
      clearConfigCache();
    }
  });

  describe('what a viewer may see', () => {
    /** One photo found in every way but speech and names. */
    const everyWay = async (test: Awaited<ReturnType<typeof setup>>, dto: Parameters<typeof test.photo>[0] = {}) => {
      const id = await test.photo(
        { originalFileName: 'willow.jpg', ...dto },
        { city: 'Willow Creek', description: 'under the willow', artist: 'Willow Studio' },
      );
      await test.show(id);
      await test.read(id, 'willow street');
      return id;
    };
    const nothing = { total: 0, items: [], nextCursor: null };

    it('never finds, counts or explains with the photos of someone else, a partner included', async () => {
      const mine = await setup();
      const theirs = await setup();
      await mine.ctx.newPartner({ sharedById: theirs.user.id, sharedWithId: mine.user.id });
      await everyWay(theirs);
      const video = await theirs.photo({ type: AssetType.Video });
      await say(theirs.user.id, ['willow'], 1);
      await theirs.personIn('Willow Hart', [video]);

      for (const auth of [mine.locked, mine.unlocked]) {
        const result = await mine.search('willow', {}, auth);
        expect(result).toMatchObject(nothing);
        expect(counts(result)).toEqual({});
      }
      expect((await theirs.search('willow')).total).toBe(2);
    });

    it('searches the copy a partner share keeps in the own library like any other photo', async () => {
      const mine = await setup();
      const theirs = await setup();
      await mine.ctx.newPartner({ sharedById: theirs.user.id, sharedWithId: mine.user.id });
      const sourceId = await everyWay(theirs);
      const id = await everyWay(mine);
      await mine.ctx.get(PartnerOriginRepository).createAssetOrigin({
        id,
        sourceId,
        ownerId: mine.user.id,
        rootOwnerId: theirs.user.id,
        partnerSharedById: theirs.user.id,
      });
      const result = await mine.search('willow');
      expect(idsOf(result)).toEqual([id]);
      expect(counts(result)).toEqual({ shows: 1, places: 1, text: 1, fileName: 1, description: 1, camera: 1 });
    });

    it('searches a shared album for its member, and never the Locked photos in it', async () => {
      const owner = await setup();
      const member = await setup();
      const open = await everyWay(owner);
      const hidden = await everyWay(owner);
      await owner.lock(hidden);
      const { album } = await owner.ctx.newAlbum({ ownerId: owner.user.id }, [open, hidden]);
      const filter = { albumIds: { any: [album.id] } };

      await expect(member.search('willow', { filter })).rejects.toThrow('Not found or no album.read access');

      await owner.ctx.newAlbumUser({ albumId: album.id, userId: member.user.id });
      for (const auth of [member.locked, member.unlocked]) {
        const result = await member.search('willow', { filter }, auth);
        expect(idsOf(result)).toEqual([open]);
        expect(result.total).toBe(1);
        expect(counts(result)).toEqual({ shows: 1, places: 1, text: 1, fileName: 1, description: 1, camera: 1 });
      }
      // outside the album it is still not the member's photo
      expect(await member.search('willow')).toMatchObject(nothing);
    });

    it('leaves Locked photos out of results, counts and reasons until the PIN, then treats them as any other', async () => {
      const test = await setup();
      const id = await everyWay(test);
      await test.personIn('Willow Hart', [id]);
      await test.lock(id);

      const locked = await test.search('willow');
      expect(locked).toMatchObject(nothing);
      expect(counts(locked)).toEqual({});

      const unlocked = await test.search('willow', {}, test.unlocked);
      expect(idsOf(unlocked)).toEqual([id]);
      expect(counts(unlocked)).toEqual({
        shows: 1,
        names: 1,
        places: 1,
        text: 1,
        fileName: 1,
        description: 1,
        camera: 1,
      });
      await expect(test.search('willow', { filter: { visibility: { eq: AssetVisibility.Locked } } })).rejects.toThrow();
    });

    it('never tells what is said in a Locked video', async () => {
      const test = await setup();
      const id = await test.photo({ type: AssetType.Video });
      await say(test.user.id, ['willow']);
      expect(idsOf(await test.search('willow'))).toEqual([id]);
      await test.lock(id);
      expect(await test.search('willow')).toMatchObject(nothing);
    });

    it('leaves out photos hidden by a rule, hidden people, motion parts and the trash', async () => {
      const test = await setup();
      const shown = await everyWay(test);
      const tagged = await everyWay(test);
      await everyWay(test, { visibility: AssetVisibility.Hidden });
      const trashed = await everyWay(test, { deletedAt: new Date() });
      const archived = await everyWay(test, { visibility: AssetVisibility.Archive });
      const secret = await test.photo();
      const hiddenPerson = await test.personIn('Willow Hidden', [secret], { isHidden: true });
      const [tag] = await upsertTags(test.ctx.get(TagRepository), { userId: test.user.id, tags: ['private'] });
      await test.ctx.newTagAsset({ tagIds: [tag.id], assetIds: [tagged] });
      const auth = {
        ...test.locked,
        hiddenContent: {
          userId: test.user.id,
          includeNsfw: false,
          tagIds: [tag.id],
          personIds: [hiddenPerson.personGroupId],
          petIds: [],
          scope: 'owned' as const,
        },
      };

      const result = await test.search('willow', {}, auth);
      expect(new Set(idsOf(result))).toEqual(new Set([shown, archived]));
      expect(counts(result)).toEqual({ shows: 2, places: 2, text: 2, fileName: 2, description: 2, camera: 2 });

      const trash = await test.search('willow', { filter: { trashedAt: { ne: null } } });
      expect(idsOf(trash)).toEqual([trashed]);
    });
  });
});
