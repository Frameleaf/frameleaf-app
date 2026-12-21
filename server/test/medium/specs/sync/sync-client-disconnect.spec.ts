import { Writable } from 'node:stream';
import { SyncEntityType, SyncRequestType } from 'src/enum.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

const TOTAL_SEEDED_ASSETS = 100;
const DISCONNECT_CHUNK_LIMIT = 5;
const POOL_SATURATION_ATTEMPTS = 12;

class TruncatingSink extends Writable {
  readonly receivedChunks: string[] = [];
  readonly #maxChunks: number;

  constructor(maxChunks: number) {
    super({ highWaterMark: 1 });
    this.#maxChunks = maxChunks;
  }

  override _write(chunk: Buffer | string, _encoding: BufferEncoding, done: () => void): void {
    this.receivedChunks.push(chunk.toString());

    if (this.receivedChunks.length >= this.#maxChunks) {
      this.destroy();
      return;
    }

    setImmediate(done);
  }
}

const seedAccountWithAssets = async (assetCount = TOTAL_SEEDED_ASSETS) => {
  const database = await getKyselyDB();
  const context = new SyncTestContext(database);
  const { auth, user, session } = await context.newSyncAuthUser();

  for (let index = 0; index < assetCount; index++) {
    await context.newAsset({ ownerId: auth.user.id });
  }

  return { context, auth, user, session };
};

describe('sync stream client disconnection handling', () => {
  it('halts streaming early once the client sink closes mid-transfer', async () => {
    const { context, auth } = await seedAccountWithAssets();
    const sink = new TruncatingSink(DISCONNECT_CHUNK_LIMIT);

    await expect(context.sut.stream(auth, sink, { types: [SyncRequestType.AssetsV2] })).resolves.toBeUndefined();

    expect(sink.receivedChunks).toHaveLength(DISCONNECT_CHUNK_LIMIT);
    expect(sink.receivedChunks.length).toBeLessThan(TOTAL_SEEDED_ASSETS);
  });

  it('returns database connections to the pool after repeated mid-stream disconnects', async () => {
    const { context, auth } = await seedAccountWithAssets();

    // Exceeds the connection pool capacity to verify connections are released on abort
    for (let attempt = 0; attempt < POOL_SATURATION_ATTEMPTS; attempt++) {
      const sink = new TruncatingSink(DISCONNECT_CHUNK_LIMIT);
      await context.sut.stream(auth, sink, { types: [SyncRequestType.AssetsV2] });
    }

    const events = await context.syncStream(auth, [SyncRequestType.UsersV1]);
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 })]));
  });
});
