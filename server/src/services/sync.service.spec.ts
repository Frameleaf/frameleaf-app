import { Writable as NodeWritable } from 'node:stream';
import { SyncEntityType as EntityKind } from 'src/enum.js';
import { SyncService, send } from 'src/services/sync.service.js';
import { ClientDisconnectedError as DisconnectError } from 'src/utils/response.js';
import { serialize as encodeEvent } from 'src/utils/sync.js';

interface SinkFixture {
  sink: NodeWritable;
  written: string[];
  releaseOne: () => void;
  inFlightCount: () => number;
}

async function flushMicrotasks(turns = 1) {
  for (let i = 0; i < turns; i++) {
    await new Promise<void>((resolve) => queueMicrotask(resolve));
  }
}
function buildWritableSink(limitBytes: number): SinkFixture {
  const written: string[] = [];
  const callbacks: Array<() => void> = [];
  function onWrite(chunk: Buffer | string, _enc: BufferEncoding, done: () => void) {
    written.push(chunk.toString());
    callbacks.push(done);
  }
  const sink = new NodeWritable({ highWaterMark: limitBytes, write: onWrite });
  const releaseOne = () => callbacks.shift()?.();
  const inFlightCount = () => callbacks.length;
  return { sink, written, releaseOne, inFlightCount };
}
describe('sync stream send helper', suiteBlock_1);
function suiteBlock_1() {
  const completeEvent = { type: EntityKind.SyncCompleteV1 as const, data: {}, ids: ['sync-complete-1'] as [string] };
  it('resolves without waiting for drain when buffer space is available', specCase_2);
  async function specCase_2() {
    const { sink, written, releaseOne } = buildWritableSink(1024 * 1024);
    const pending = send(sink, completeEvent);
    releaseOne();
    await pending;
    expect(written).toEqual([encodeEvent(completeEvent)]);
  }
  it('awaits a drain event whenever write returns backpressure', specCase_3);
  async function specCase_3() {
    const { sink, written, releaseOne, inFlightCount } = buildWritableSink(1);
    let done = false;
    const markDone = () => {
      done = true;
    };
    const pending = send(sink, completeEvent).then(markDone);
    await flushMicrotasks(2);
    expect(done).toBe(false);
    expect(inFlightCount()).toBe(1);

    releaseOne();
    await pending;

    expect(done).toBe(true);
    expect(written).toEqual([encodeEvent(completeEvent)]);
  }

  it('rejects with ClientDisconnectedError if the stream is already destroyed', specCase_1);
  async function specCase_1() {
    const { sink, written } = buildWritableSink(1024 * 1024);
    sink.destroy();

    await expect(send(sink, completeEvent)).rejects.toBeInstanceOf(DisconnectError);
    expect(written).toEqual([]);
  }

  it('rejects with ClientDisconnectedError when destroyed mid-write', specCase_5);
  async function specCase_5() {
    const { sink } = buildWritableSink(1);

    const pending = send(sink, completeEvent);
    await flushMicrotasks();
    sink.destroy();

    await expect(pending).rejects.toBeInstanceOf(DisconnectError);
  }

  it('propagates underlying stream errors', specCase_4);
  async function specCase_4() {
    const { sink } = buildWritableSink(1);
    const failure = new Error('socket hang up');

    const pending = send(sink, completeEvent);
    await flushMicrotasks();
    sink.emit('error', failure);

    await expect(pending).rejects.toBe(failure);
  }
}

describe('SyncService.setAcks', suiteBlock_2);
function suiteBlock_2() {
  it('rejects a bootstrap year-zero cursor before touching PostgreSQL', specCase_6);
  async function specCase_6() {
    const upsertAll = vi.fn();
    const encodedCursor = Buffer.from(
      JSON.stringify(['0000-01-01T00:00:00.000001Z', '00000000-0000-4000-8000-000000000000']),
    ).toString('base64url');

    await expect(
      SyncService.prototype.setAcks.call(
        { syncCheckpointRepository: { upsertAll } } as never,
        { session: { id: 'session-id' } } as never,
        { acks: [`${EntityKind.AssetBootstrapV1}|00000000-0000-4000-8000-000000000000|${encodedCursor}`] },
      ),
    ).rejects.toThrow('Invalid asset bootstrap cursor');

    expect(upsertAll).not.toHaveBeenCalled();
  }
}

describe('SyncService.stream', () => {
  it('uses getSettledNow instead of getNow for the sync upper-bound cut-off', async () => {
    const getAll = vi.fn().mockResolvedValue([]);
    const getNow = vi.fn();
    const getSettledNow = vi.fn().mockResolvedValue({ nowId: 'settled-now-id' });
    const isPendingSyncReset = vi.fn().mockResolvedValue(false);
    const { sink, written } = buildWritableSink(1024 * 1024);

    const service = Object.assign(Object.create(SyncService.prototype) as SyncService, {
      logger: { debug: vi.fn() },
      sessionRepository: { isPendingSyncReset },
      syncCheckpointRepository: { getAll, getNow, getSettledNow },
    });

    await service.stream({ user: { id: 'user-1' }, session: { id: 'session-1' } } as never, sink, { types: [] });

    expect(getSettledNow).toHaveBeenCalledTimes(1);
    expect(getNow).not.toHaveBeenCalled();
    expect(written).toEqual([encodeEvent({ type: EntityKind.SyncCompleteV1, ids: ['settled-now-id'], data: {} })]);
  });
});
