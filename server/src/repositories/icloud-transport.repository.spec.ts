import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { StorageCore } from 'src/cores/storage.core.js';
import {
  ICloudTransportRepository,
  parseBridgeDurationMs,
  resolveBridgeIdleTimeoutMs,
  resolveBridgeSilenceMs,
} from 'src/repositories/icloud-transport.repository.js';

const spawned = vi.hoisted(() => [] as Array<{ kill: ReturnType<typeof vi.fn>; emit: (event: string) => boolean }>);
vi.mock('node:child_process', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    spawn: () => {
      const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
      spawned.push(child);
      return child;
    },
  };
});
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: (path: string) => path === '/usr/local/bin/icloud-bridge' || actual.existsSync(path),
  };
});

// Fixtures exercise actual JSON parsing and stream disposal; only the internal HTTPS send seam is replaced.
describe(ICloudTransportRepository.name, () => {
  let sut: ICloudTransportRepository;
  const session = { version: 1, state: 'connected' };
  const respond = (value: unknown, headers: Record<string, string> = {}) => {
    const stream = Object.assign(Readable.from([Buffer.from(JSON.stringify(value))]), { headers });
    vi.spyOn(sut as unknown as { send: () => Promise<IncomingMessage> }, 'send').mockResolvedValue(
      stream as unknown as IncomingMessage,
    );
    return stream;
  };
  beforeEach(() => {
    sut = new ICloudTransportRepository();
  });
  it('reports disabled and refuses the bridge while switched off', async () => {
    vi.stubEnv('FRAMELEAF_ICLOUD_BRIDGE_URL', 'https://bridge.test/');
    expect(sut.enabled()).toBe(true);
    sut.setSwitchedOn(false);
    try {
      expect(new ICloudTransportRepository().enabled()).toBe(false);
      await expect(sut.capabilities()).rejects.toMatchObject({ code: 'icloud_disabled' });
    } finally {
      sut.setSwitchedOn(true);
      vi.unstubAllEnvs();
    }
  });
  describe('bundled bridge across the switch', () => {
    const configuration = () => (sut as unknown as { configuration: () => Promise<unknown> }).configuration();

    beforeEach(async () => {
      spawned.length = 0;
      vi.stubEnv('FRAMELEAF_ICLOUD_BRIDGE_URL', '');
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
      StorageCore.setMediaLocation(await mkdtemp(join(tmpdir(), 'icloud-bridge-')));
    });

    afterEach(() => {
      sut.setSwitchedOn(true);
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    });

    it('starts nothing when switched off while starting up', async () => {
      const pending = configuration();
      sut.setSwitchedOn(false);
      await expect(pending).rejects.toMatchObject({ code: 'icloud_disabled' });
      expect(spawned).toHaveLength(0);
    });

    it('does not let a stopped bridge clear its replacement', async () => {
      await configuration();
      sut.setSwitchedOn(false);
      expect(spawned[0].kill).toHaveBeenCalled();
      sut.setSwitchedOn(true);
      await configuration();
      spawned[0].emit('exit');
      await configuration();
      expect(spawned).toHaveLength(2);
    });
  });

  it.each(['connected', 'awaiting-2fa', 'awaiting-device-approval', 'reauthentication-required'])(
    'accepts supported auth state %s',
    async (state) => {
      respond({ version: 1, state, session });
      expect(await sut.authenticate({ action: 'validate' })).toEqual({ state, session });
    },
  );
  it.each([
    { version: 2, state: 'connected', session },
    { state: 'connected', session },
    { version: 1, state: 'administrator', session },
    { version: 1, state: 'connected', session: null },
    { version: 1, state: 'connected', session: { version: 2 } },
    { version: 1, state: 'connected', session: {} },
  ])('rejects unsupported auth envelope %j', async (value) => {
    respond(value);
    await expect(sut.authenticate({ action: 'validate' })).rejects.toMatchObject({ code: 'icloud_response_invalid' });
  });
  it('accepts protocol v1 inventory with session v1', async () => {
    const page = { version: 1, session, records: [], complete: true, capabilities: {} };
    respond(page);
    expect(await sut.inventory({ session, kind: 'assets' })).toEqual(page);
  });
  it('sends a stored library as protocol fields only, without the server bookkeeping (FL-1685)', async () => {
    respond({ version: 1, session, records: [], complete: true, capabilities: {} });
    const send = (sut as unknown as { send: ReturnType<typeof vi.fn> }).send;
    const zoneID = { zoneName: 'PrimarySync', ownerRecordName: '_owner', zoneType: 'REGULAR_CUSTOM_ZONE' };
    const stored = { area: 'private', zoneID, __icloudSnapshot: 'snapshot-1' } as never;
    await sut.inventory({ session, kind: 'albums', library: stored });
    expect(send).toHaveBeenCalledWith('inventory', {
      session,
      kind: 'albums',
      library: { area: 'private', zoneID },
      limit: 100,
    });
  });
  it.each([
    { version: 2, session },
    { session },
    { version: 1 },
    { version: 1, session: null },
    { version: 1, session: { version: 2 } },
    { version: 1, session: {} },
  ])('rejects unsupported inventory envelope %j', async (envelope) => {
    respond({ ...envelope, records: [], complete: true, capabilities: {} });
    await expect(sut.inventory({ session, kind: 'assets' })).rejects.toMatchObject({ code: 'icloud_response_invalid' });
  });
  it.each([null, {}, { version: 2 }])('destroys download stream with unsupported session %j', async (value) => {
    const stream = respond('original bytes', {
      'x-icloud-session': Buffer.from(JSON.stringify(value)).toString('base64url'),
      'x-icloud-resource-fingerprint': 'fingerprint',
      'x-icloud-resource-size': '14',
    });
    await expect(
      sut.download({ session, library: { scope: 'private' } as never, recordId: 'asset', resourceKey: 'original' }),
    ).rejects.toMatchObject({ code: 'icloud_session_invalid' });
    expect(stream.destroyed).toBe(true);
  });
  it('accepts a download session v1 and retains the readable body', async () => {
    const stream = respond('original bytes', {
      'x-icloud-session': Buffer.from(JSON.stringify(session)).toString('base64url'),
      'x-icloud-resource-fingerprint': 'fingerprint',
      'x-icloud-resource-size': '14',
    });
    expect(
      await sut.download({
        session,
        library: { scope: 'private' } as never,
        recordId: 'asset',
        resourceKey: 'original',
      }),
    ).toMatchObject({ session, stream, fingerprint: 'fingerprint', size: 14 });
    expect(stream.destroyed).toBe(false);
    stream.destroy();
  });

  it('sends Range as a header (never in JSON body), validates 206 Content-Range, and surfaces upstream range support', async () => {
    const stream = Object.assign(Readable.from([Buffer.from('4567')]), {
      statusCode: 206,
      headers: {
        'x-icloud-session': Buffer.from(JSON.stringify(session)).toString('base64url'),
        'x-icloud-resource-fingerprint': 'fingerprint',
        'x-icloud-resource-size': '10',
        'content-range': 'bytes 4-7/10',
        'accept-ranges': 'bytes',
        'x-icloud-upstream-ranges': 'bytes',
      },
    });
    const send = vi
      .spyOn(sut as unknown as { send: () => Promise<IncomingMessage> }, 'send')
      .mockResolvedValue(stream as unknown as IncomingMessage);
    const zoneID = { zoneName: 'PrimarySync' };
    const result = await sut.download({
      session,
      library: { area: 'private', zoneID },
      recordId: 'asset',
      resourceKey: 'resOriginalRes',
      range: { start: 4, end: 7 },
    });
    expect(send).toHaveBeenCalledWith(
      'download',
      { session, library: { area: 'private', zoneID }, recordId: 'asset', resourceKey: 'resOriginalRes' },
      undefined,
      { range: 'bytes=4-7' },
    );
    expect(result).toMatchObject({
      session,
      stream,
      fingerprint: 'fingerprint',
      size: 10,
      contentRange: { start: 4, end: 7, total: 10 },
      upstreamRanges: 'bytes',
      acceptRanges: true,
    });
    stream.destroy();
  });

  it('destroys ranged download streams whose status or Content-Range does not match the request', async () => {
    const badStream = Object.assign(Readable.from([Buffer.from('4567')]), {
      statusCode: 200,
      headers: {
        'x-icloud-session': Buffer.from(JSON.stringify(session)).toString('base64url'),
        'x-icloud-resource-fingerprint': 'fingerprint',
        'x-icloud-resource-size': '10',
        'content-range': 'bytes 4-7/10',
      },
    });
    vi.spyOn(sut as unknown as { send: () => Promise<IncomingMessage> }, 'send').mockResolvedValueOnce(
      badStream as unknown as IncomingMessage,
    );
    await expect(
      sut.download({
        session,
        library: { area: 'private', zoneID: { zoneName: 'PrimarySync' } },
        recordId: 'asset',
        resourceKey: 'resOriginalRes',
        range: { start: 4, end: 7 },
      }),
    ).rejects.toMatchObject({ code: 'icloud_download_invalid' });
    expect(badStream.destroyed).toBe(true);

    const mismatchedRange = Object.assign(Readable.from([Buffer.from('0123')]), {
      statusCode: 206,
      headers: {
        'x-icloud-session': Buffer.from(JSON.stringify(session)).toString('base64url'),
        'x-icloud-resource-fingerprint': 'fingerprint',
        'x-icloud-resource-size': '10',
        'content-range': 'bytes 0-3/10',
      },
    });
    vi.spyOn(sut as unknown as { send: () => Promise<IncomingMessage> }, 'send').mockResolvedValueOnce(
      mismatchedRange as unknown as IncomingMessage,
    );
    await expect(
      sut.download({
        session,
        library: { area: 'private', zoneID: { zoneName: 'PrimarySync' } },
        recordId: 'asset',
        resourceKey: 'resOriginalRes',
        range: { start: 4, end: 7 },
      }),
    ).rejects.toMatchObject({ code: 'icloud_download_invalid' });
    expect(mismatchedRange.destroyed).toBe(true);
  });

  it('propagates sanitized retryAfterSeconds on rate_limited errors and reads GET /v1/stats', async () => {
    const http = await import('node:http');
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'icloud-transport-stats-'));
    try {
      const server = http.createServer((req, res) => {
        if (req.url === '/v1/stats' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              version: 1,
              stats: { downloadsActive: 1, downloadsCompleted: 7, bytesStreamed: 4096, rateLimited: 2 },
            }),
          );
          return;
        }
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '45' });
        res.end(JSON.stringify({ version: 1, error: { code: 'rate_limited', retryAfterSeconds: 45 } }));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const { port } = server.address() as { port: number };
      const key = Buffer.alloc(32, 7);
      const token = 'a'.repeat(64);
      vi.spyOn(sut as unknown as { configuration: () => Promise<unknown> }, 'configuration').mockResolvedValue({
        url: new URL(`http://127.0.0.1:${port}/`),
        key,
        token,
      });
      try {
        expect(await sut.stats()).toEqual({
          downloadsActive: 1,
          downloadsCompleted: 7,
          bytesStreamed: 4096,
          rateLimited: 2,
        });
        await expect(sut.capabilities()).rejects.toMatchObject({
          code: 'rate_limited',
          retryAfterSeconds: 45,
        });
      } finally {
        sut.onModuleDestroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      // keep unused imports check clean
      await writeFile(join(dir, 'ok'), 'ok');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps control-plane HTTP agents separate from download agents', () => {
    const getAgent = (sut as unknown as { getAgent: (protocol: string, pool: 'control' | 'download') => unknown })
      .getAgent;
    const controlHttp = getAgent.call(sut, 'http:', 'control');
    const downloadHttp = getAgent.call(sut, 'http:', 'download');
    const controlHttps = getAgent.call(sut, 'https:', 'control');
    const downloadHttps = getAgent.call(sut, 'https:', 'download');

    expect(controlHttp).not.toBe(downloadHttp);
    expect(controlHttps).not.toBe(downloadHttps);
    expect(getAgent.call(sut, 'http:', 'control')).toBe(controlHttp);
    expect(getAgent.call(sut, 'http:', 'download')).toBe(downloadHttp);
    sut.onModuleDestroy();
  });

  it('computes client silence timeout dynamically from ICLOUD_BRIDGE_IDLE_TIMEOUT and RESPONSE_HEADER_TIMEOUT', () => {
    expect(resolveBridgeSilenceMs({})).toBe(240_000);
    expect(resolveBridgeIdleTimeoutMs({})).toBe(120_000);
    expect(resolveBridgeIdleTimeoutMs({ ICLOUD_BRIDGE_IDLE_TIMEOUT: '10s' })).toBe(15_000);
    expect(resolveBridgeIdleTimeoutMs({ ICLOUD_BRIDGE_IDLE_TIMEOUT: '45m' })).toBe(30 * 60_000);
    expect(
      resolveBridgeSilenceMs({
        ICLOUD_BRIDGE_IDLE_TIMEOUT: '10m',
        ICLOUD_BRIDGE_RESPONSE_HEADER_TIMEOUT: '2m',
      }),
    ).toBe((10 + 2 + 1) * 60_000);
    expect(
      resolveBridgeSilenceMs({
        ICLOUD_BRIDGE_IDLE_TIMEOUT: '300',
        ICLOUD_BRIDGE_RESPONSE_HEADER_TIMEOUT: '1m30s',
      }),
    ).toBe((300 + 90 + 60) * 1000);
    expect(resolveBridgeSilenceMs({ ICLOUD_BRIDGE_IDLE_TIMEOUT: '+10m' })).toBe((10 + 1 + 1) * 60_000);
    expect(resolveBridgeIdleTimeoutMs({ ICLOUD_BRIDGE_IDLE_TIMEOUT: '.5h' })).toBe(30 * 60_000);
    expect(resolveBridgeIdleTimeoutMs({ ICLOUD_BRIDGE_IDLE_TIMEOUT: '2.m' })).toBe(2 * 60_000);
    expect(resolveBridgeIdleTimeoutMs({ ICLOUD_BRIDGE_IDLE_TIMEOUT: '+300' })).toBe(300_000);
    expect(resolveBridgeIdleTimeoutMs({ ICLOUD_BRIDGE_IDLE_TIMEOUT: '-10m' })).toBe(15_000);
    expect(resolveBridgeIdleTimeoutMs({ ICLOUD_BRIDGE_IDLE_TIMEOUT: '-5' })).toBe(15_000);
    expect(parseBridgeDurationMs('bogus', 120_000, 15_000, 1_800_000)).toBe(120_000);
    expect(parseBridgeDurationMs('.h', 120_000, 15_000, 1_800_000)).toBe(120_000);
    expect(parseBridgeDurationMs('+', 120_000, 15_000, 1_800_000)).toBe(120_000);
    expect(parseBridgeDurationMs('1m+30s', 120_000, 15_000, 1_800_000)).toBe(120_000);
  });
});
