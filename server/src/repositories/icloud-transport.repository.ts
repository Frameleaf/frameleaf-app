import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { AsyncLocalStorage } from 'node:async_hooks';
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { Agent as HttpAgent, type IncomingMessage, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ICloudAuthDto } from 'src/dtos/icloud-sync.dto.js';
import type { ICloudLibrary, ICloudRecord } from 'src/repositories/icloud-sync.repository.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { decryptICloudSession, encryptICloudSession } from 'src/utils/icloud-sync.js';

export type ICloudPage = {
  version: 1;
  session: unknown;
  records: ICloudRecord[];
  nextCursor?: unknown;
  /** Optional zone change cursor seeded from getCurrentSyncToken=true on an initial assets listing page. */
  changeCursor?: unknown;
  complete: boolean;
  capabilities: Record<string, unknown>;
  /** FL-1955: with kind `counts`, the library's totals as the bridge read them. */
  counts?: Record<string, unknown>;
};
export type ICloudDownloadRange = {
  start: number;
  end?: number;
};

const parseContentRange = (header: unknown): { start: number; end: number; total: number } | null => {
  if (typeof header !== 'string') {
    return null;
  }
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(header.trim());
  if (!match) {
    return null;
  }
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(total) ||
    start < 0 ||
    end < start ||
    end >= total
  ) {
    return null;
  }
  return { start, end, total };
};

const parseRetryAfterSeconds = (bodyValue: unknown, headerValue: unknown): number | undefined => {
  const fromBody =
    bodyValue && typeof bodyValue === 'object'
      ? (bodyValue as { error?: { retryAfterSeconds?: unknown } }).error?.retryAfterSeconds
      : undefined;
  const candidate =
    typeof fromBody === 'number'
      ? fromBody
      : typeof headerValue === 'string' && /^\d+$/.test(headerValue.trim())
        ? Number(headerValue.trim())
        : undefined;
  if (candidate === undefined || !Number.isFinite(candidate) || candidate <= 0) {
    return undefined;
  }
  return Math.min(3600, Math.max(1, Math.trunc(candidate)));
};

export class ICloudTransportError extends Error {
  constructor(
    public code: string,
    public retryAfterSeconds?: number,
  ) {
    super(code);
  }
}

const BUNDLED_BRIDGE = '/usr/local/bin/icloud-bridge';
/**
 * Minimum time a bridge request may stay silent. Longer than the bridge's default allowances added up
 * (60s response headers + 120s idle + 60s headroom = 240s), so the bridge gives up first and logs why.
 */
const BRIDGE_SILENCE_MS = 240_000;
const BRIDGE_DEFAULT_IDLE_MS = 120_000;
const BRIDGE_MIN_IDLE_MS = 15_000;
const BRIDGE_MAX_IDLE_MS = 30 * 60_000;
const BRIDGE_DEFAULT_RESPONSE_HEADER_MS = 60_000;
const BRIDGE_MIN_RESPONSE_HEADER_MS = 10_000;
const BRIDGE_MAX_RESPONSE_HEADER_MS = 10 * 60_000;
const BRIDGE_SILENCE_HEADROOM_MS = 60_000;

const DURATION_UNITS_MS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
};

/** Parses a Go-style duration string (e.g. `5m`, `+10m`, `.5h`, `1m30s`) or signed bare integer seconds into clamped milliseconds. */
export const parseBridgeDurationMs = (
  raw: string | undefined,
  fallbackMs: number,
  minMs: number,
  maxMs: number,
): number => {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return fallbackMs;
  }
  let parsedMs: number | undefined;
  if (/^[+-]?\d+$/.test(trimmed)) {
    parsedMs = Number(trimmed) * 1000;
  } else {
    let sign = 1;
    let body = trimmed;
    if (body.startsWith('+') || body.startsWith('-')) {
      sign = body[0] === '-' ? -1 : 1;
      body = body.slice(1);
    }
    const tokenPattern = /(\d+(?:\.\d*)?|\.\d+)(ns|us|µs|μs|ms|s|m|h)/g;
    let total = 0;
    let consumed = 0;
    for (const match of body.matchAll(tokenPattern)) {
      if (match.index !== consumed) {
        parsedMs = undefined;
        break;
      }
      consumed += match[0].length;
      total += Number(match[1]) * DURATION_UNITS_MS[match[2]];
      parsedMs = sign * total;
    }
    if (body.length === 0 || consumed !== body.length) {
      parsedMs = undefined;
    }
  }
  if (parsedMs === undefined || !Number.isFinite(parsedMs)) {
    return fallbackMs;
  }
  return Math.min(maxMs, Math.max(minMs, Math.round(parsedMs)));
};

/**
 * Resolves the bridge idle timeout in milliseconds, matching `icloud-bridge`'s clamping (15s..30m, default 2m).
 */
export const resolveBridgeIdleTimeoutMs = (env: NodeJS.ProcessEnv = process.env): number =>
  parseBridgeDurationMs(env.ICLOUD_BRIDGE_IDLE_TIMEOUT, BRIDGE_DEFAULT_IDLE_MS, BRIDGE_MIN_IDLE_MS, BRIDGE_MAX_IDLE_MS);

/**
 * Computes Node's client silence timeout dynamically so operators increasing `ICLOUD_BRIDGE_IDLE_TIMEOUT`
 * or `ICLOUD_BRIDGE_RESPONSE_HEADER_TIMEOUT` beyond 4 minutes do not hit a hardcoded 240s client timeout first.
 */
export const resolveBridgeSilenceMs = (env: NodeJS.ProcessEnv = process.env): number => {
  const idleMs = resolveBridgeIdleTimeoutMs(env);
  const headerMs = parseBridgeDurationMs(
    env.ICLOUD_BRIDGE_RESPONSE_HEADER_TIMEOUT,
    BRIDGE_DEFAULT_RESPONSE_HEADER_MS,
    BRIDGE_MIN_RESPONSE_HEADER_MS,
    BRIDGE_MAX_RESPONSE_HEADER_MS,
  );
  return Math.max(BRIDGE_SILENCE_MS, idleMs + headerMs + BRIDGE_SILENCE_HEADROOM_MS);
};

/** Server-owned home for the bundled bridge's secrets and staging; nothing here is user-configured. */
export const bundledICloudDirectory = () => {
  const media = resolve(StorageCore.getMediaLocation());
  return join(existsSync(media) ? realpathSync(media) : media, '.frameleaf-icloud');
};

/** Reads a generated secret, creating it atomically so API and worker processes agree on one value. */
const readOrCreateSecret = async (path: string, bytes: number, encoding: 'base64' | 'hex') => {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  const temporary = `${path}.${randomUUID()}`;
  await writeFile(temporary, randomBytes(bytes).toString(encoding), { mode: 0o600 });
  try {
    await link(temporary, path).catch((error) => {
      if (error.code !== 'EEXIST') {
        throw error;
      }
    });
  } finally {
    await unlink(temporary).catch(() => {});
  }
  return readFile(path);
};

const freeLoopbackPort = () =>
  new Promise<number>((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolvePort(port));
    });
  });

/**
 * Protocol v1 names a library by its area and zone only. A stored library record also carries the server's own
 * bookkeeping (FL-1685's `__icloudSnapshot`), and the bridge rejects unknown fields as invalid_request.
 */
const bridgeLibrary = ({ area, zoneID }: ICloudLibrary): ICloudLibrary => ({ area, zoneID });

@Injectable()
export class ICloudTransportRepository implements OnModuleDestroy {
  // Static: weeklyIdentityAdoptionActive builds its own instance and must see the same answer.
  private static switchedOn = true;
  private bundledBridge?: Promise<URL>;
  private bundledChild?: ChildProcess;
  private controlHttpAgent?: HttpAgent;
  private controlHttpsAgent?: HttpsAgent;
  private downloadHttpAgent?: HttpAgent;
  private downloadHttpsAgent?: HttpsAgent;
  /** Bumped when switched off, so a startup already under way cannot leave a bridge running. */
  private bridgeGeneration = 0;
  private readonly sessionCrypto = new AsyncLocalStorage<{ key: Buffer } | { error: unknown }>();
  private readonly logger = new Logger('ICloudBridge');

  /**
   * Keeps control-plane traffic (`auth`, `inventory`, `capabilities`, `stats`) on a dedicated agent pool
   * separate from bulk `download` streams so parallel video segments can never starve metadata or sign-in calls.
   */
  private getAgent(protocol: string, pool: 'control' | 'download'): HttpAgent | HttpsAgent {
    const isDownload = pool === 'download';
    const options = {
      keepAlive: true,
      keepAliveMsecs: 30_000,
      maxSockets: isDownload ? 128 : 32,
      maxFreeSockets: isDownload ? 32 : 16,
    };
    if (protocol === 'https:') {
      if (isDownload) {
        this.downloadHttpsAgent ??= new HttpsAgent(options);
        return this.downloadHttpsAgent;
      }
      this.controlHttpsAgent ??= new HttpsAgent(options);
      return this.controlHttpsAgent;
    }
    if (isDownload) {
      this.downloadHttpAgent ??= new HttpAgent(options);
      return this.downloadHttpAgent;
    }
    this.controlHttpAgent ??= new HttpAgent(options);
    return this.controlHttpAgent;
  }

  private destroyAgents(): void {
    this.controlHttpAgent?.destroy();
    this.controlHttpAgent = undefined;
    this.controlHttpsAgent?.destroy();
    this.controlHttpsAgent = undefined;
    this.downloadHttpAgent?.destroy();
    this.downloadHttpAgent = undefined;
    this.downloadHttpsAgent?.destroy();
    this.downloadHttpsAgent = undefined;
  }

  onModuleDestroy(): void {
    this.bridgeGeneration++;
    this.bundledChild?.kill();
    this.bundledChild = undefined;
    this.bundledBridge = undefined;
    this.destroyAgents();
  }

  /** Capture configuration before locks; retain failure only if this operation actually needs crypto. */
  async withSessionCrypto<T>(action: () => Promise<T>): Promise<T> {
    if (this.sessionCrypto.getStore()) return action();
    let prepared: { key: Buffer } | { error: unknown };
    try {
      prepared = { key: (await this.configuration()).key };
    } catch (error) {
      prepared = { error };
    }
    return this.sessionCrypto.run(prepared, action);
  }

  private async sessionKey(): Promise<Buffer> {
    const prepared = this.sessionCrypto.getStore();
    if (!prepared) return (await this.configuration()).key;
    if ('error' in prepared) throw prepared.error;
    return prepared.key;
  }

  enabled(): boolean {
    return (
      ICloudTransportRepository.switchedOn && (!!process.env.FRAMELEAF_ICLOUD_BRIDGE_URL || existsSync(BUNDLED_BRIDGE))
    );
  }

  /** The administrator's iCloud Photos switch. Off stops this process's bridge; it restarts on next use once on. */
  setSwitchedOn(on: boolean): void {
    ICloudTransportRepository.switchedOn = on;
    if (!on) {
      this.bridgeGeneration++;
      this.bundledChild?.kill();
      this.bundledChild = undefined;
      this.bundledBridge = undefined;
      this.destroyAgents();
    }
  }

  private async configuration() {
    if (!ICloudTransportRepository.switchedOn) {
      throw new ICloudTransportError('icloud_disabled');
    }
    const raw = process.env.FRAMELEAF_ICLOUD_BRIDGE_URL || undefined;
    if (!raw) {
      return this.bundledConfiguration();
    }
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
      throw new ICloudTransportError('icloud_bridge_configuration_invalid');
    }
    const paths = [
      process.env.FRAMELEAF_ICLOUD_KEY_FILE || undefined,
      process.env.FRAMELEAF_ICLOUD_BRIDGE_TOKEN_FILE || undefined,
      process.env.FRAMELEAF_ICLOUD_CA_FILE || undefined,
    ];
    if (paths.some((value) => !value)) {
      throw new ICloudTransportError('icloud_secrets_not_configured');
    }
    const [keyFile, tokenFile, ca] = await Promise.all(paths.map((value) => readFile(value!)));
    const key = Buffer.from(keyFile.toString().trim(), 'base64');
    const token = tokenFile.toString().trim();
    if (key.length !== 32 || token.length < 32 || /[\r\n]/.test(token)) {
      throw new ICloudTransportError('icloud_secrets_invalid');
    }
    return { url, key, token, ca };
  }

  private async bundledConfiguration() {
    if (!existsSync(BUNDLED_BRIDGE)) {
      throw new ICloudTransportError('icloud_disabled');
    }
    const directory = bundledICloudDirectory();
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const tokenPath = join(directory, 'bridge-token');
    const [keyFile, tokenFile] = await Promise.all([
      readOrCreateSecret(join(directory, 'encryption-key'), 32, 'base64'),
      readOrCreateSecret(tokenPath, 32, 'hex'),
    ]);
    const token = tokenFile.toString().trim();
    if (!this.bundledBridge) {
      const startup: Promise<URL> = this.startBundledBridge(tokenPath, token).catch((error) => {
        if (this.bundledBridge === startup) {
          this.bundledBridge = undefined;
        }
        throw error;
      });
      this.bundledBridge = startup;
    }
    const url = await this.bundledBridge;
    return { url, key: Buffer.from(keyFile.toString().trim(), 'base64'), token };
  }

  // ponytail: one bridge per server process; the bridge keeps no sync state, so API and worker need not share.
  private async startBundledBridge(tokenPath: string, token: string): Promise<URL> {
    const generation = this.bridgeGeneration;
    if (!ICloudTransportRepository.switchedOn) {
      throw new ICloudTransportError('icloud_disabled');
    }
    const port = await freeLoopbackPort();
    if (generation !== this.bridgeGeneration) {
      throw new ICloudTransportError('icloud_disabled');
    }
    // Only these variables: the child must not inherit database or other server secrets.
    const child = spawn(BUNDLED_BRIDGE, [], {
      // stderr carries the bridge's one-line reasons for failed requests (fixed tags, nothing of Apple's or the user's)
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        ICLOUD_BRIDGE_LISTEN: `127.0.0.1:${port}`,
        ICLOUD_BRIDGE_TOKEN_FILE: tokenPath,
        ICLOUD_BRIDGE_ALLOW_LOOPBACK_HTTP: 'true',
        ...(process.env.ICLOUD_BRIDGE_IDLE_TIMEOUT && {
          ICLOUD_BRIDGE_IDLE_TIMEOUT: process.env.ICLOUD_BRIDGE_IDLE_TIMEOUT,
        }),
        ...(process.env.ICLOUD_BRIDGE_RESPONSE_HEADER_TIMEOUT && {
          ICLOUD_BRIDGE_RESPONSE_HEADER_TIMEOUT: process.env.ICLOUD_BRIDGE_RESPONSE_HEADER_TIMEOUT,
        }),
        // rclone looks for a config folder under HOME and logs three errors at each start without one (FL-1888)
        HOME: dirname(tokenPath),
      },
    });
    this.bundledChild = child;
    child.stderr?.setEncoding('utf8').on('data', (text: string) => {
      for (const line of text.split('\n')) {
        if (line.trim()) {
          this.logger.warn(line.trim().slice(0, 300));
        }
      }
    });
    const stop = () => child.kill();
    process.once('exit', stop);
    let running = true;
    const onGone = (reason?: unknown, signal?: unknown) => {
      if (running) {
        // every request in flight just failed with it; without this line that looks like Apple being down
        this.logger.warn(
          `iCloud bridge stopped (${reason instanceof Error ? reason.message : `exit ${reason}, signal ${signal}`})`,
        );
      }
      running = false;
      // A bridge that was replaced must not clear its replacement.
      if (this.bundledChild === child) {
        this.bundledChild = undefined;
        this.bundledBridge = undefined;
      }
      process.removeListener('exit', stop);
    };
    child.once('error', onGone);
    child.once('exit', onGone);

    const url = new URL(`http://127.0.0.1:${port}/`);
    for (let attempt = 0; attempt < 50 && running && generation === this.bridgeGeneration; attempt++) {
      const ready = await fetch(new URL('/health', url), {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(1000),
      })
        .then((response) => response.ok)
        .catch(() => false);
      if (ready && generation === this.bridgeGeneration) {
        return url;
      }
      await sleep(100);
    }
    child.kill();
    // Its exit comes later; by then a new bridge may be starting, which this one must not clear.
    if (this.bundledChild === child) {
      this.bundledChild = undefined;
    }
    throw new ICloudTransportError('icloud_transport_failed');
  }

  async encodeSession(connectionId: string, session: unknown): Promise<string> {
    return encryptICloudSession(await this.sessionKey(), connectionId, session);
  }

  async decodeSession(connectionId: string, encrypted: string | null): Promise<unknown> {
    if (!encrypted) {
      throw new ICloudTransportError('reauthentication_required');
    }
    return decryptICloudSession(await this.sessionKey(), connectionId, encrypted);
  }

  private async send(
    endpoint: 'auth' | 'inventory' | 'download' | 'capabilities' | 'stats',
    body?: unknown,
    signal?: AbortSignal,
    extraHeaders?: Record<string, string>,
  ): Promise<IncomingMessage> {
    const configuration = await this.configuration();
    const { url, token } = configuration;
    const ca = 'ca' in configuration ? configuration.ca : undefined;
    const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const agent = this.getAgent(url.protocol, endpoint === 'download' ? 'download' : 'control');
    const silenceMs = resolveBridgeSilenceMs();
    // capabilities and stats are reads without a request body
    const method = endpoint === 'capabilities' || endpoint === 'stats' ? 'GET' : 'POST';
    const data = Buffer.from(method === 'GET' ? '' : JSON.stringify(body));
    if (data.length > 2 * 1024 ** 2) {
      throw new ICloudTransportError('icloud_request_too_large');
    }
    const ranged = endpoint === 'download' && Boolean(extraHeaders?.range);
    return new Promise((resolve, reject) => {
      const req = request(
        new URL(`/v1/${endpoint}`, url),
        {
          method,
          agent,
          ca,
          signal,
          maxHeaderSize: 1024 ** 2,
          timeout: silenceMs,
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            'content-length': data.length,
            ...extraHeaders,
          },
        },
        (res) => {
          res.setTimeout(silenceMs, () => res.destroy(new ICloudTransportError('icloud_transport_timeout')));
          if (res.statusCode === 200 || (ranged && res.statusCode === 206)) {
            resolve(res);
            return;
          }
          void this.readJson(res)
            .then((value) => {
              const code = (value as { error?: { code?: string } }).error?.code;
              const safe = new Set([
                'reauthentication_required',
                'device_approval_required',
                'account_locked',
                'resource_changed',
                'invalid_change_token',
                'range_not_satisfiable',
                'rate_limited',
                'unsupported',
                'invalid_request',
                'resource_unavailable',
              ]);
              if (!code || !safe.has(code)) {
                const shown = typeof code === 'string' && /^[a-z_]{1,40}$/.test(code) ? code : 'no usable code';
                this.logger.warn(`iCloud bridge ${endpoint} answered ${res.statusCode}: ${shown}`);
              }
              const retryAfterSeconds =
                code === 'rate_limited' ? parseRetryAfterSeconds(value, res.headers['retry-after']) : undefined;
              reject(
                new ICloudTransportError(code && safe.has(code) ? code : 'icloud_transport_failed', retryAfterSeconds),
              );
            })
            .catch(() => reject(new ICloudTransportError('icloud_transport_failed')));
        },
      );
      req.on('timeout', () => req.destroy(new ICloudTransportError('icloud_transport_timeout')));
      req.on('error', (error: NodeJS.ErrnoException) => {
        if (signal?.aborted) {
          reject(new ICloudTransportError('icloud_cancelled'));
          return;
        }
        this.logger.warn(`iCloud bridge ${endpoint} request failed: ${error.code ?? error.name}`);
        reject(error instanceof ICloudTransportError ? error : new ICloudTransportError('icloud_transport_failed'));
      });
      req.end(data);
    });
  }

  private async readJson(stream: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > 16 * 1024 ** 2) {
        stream.destroy();
        throw new ICloudTransportError('icloud_response_too_large');
      }
      chunks.push(Buffer.from(chunk));
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString());
    } catch {
      throw new ICloudTransportError('icloud_response_invalid');
    }
  }

  async authenticate(
    dto: ICloudAuthDto,
    session?: unknown,
  ): Promise<{
    state: string;
    session: unknown;
    phoneNumbers?: Array<{ id: number; maskedNumber: string; mode: 'sms' | 'voice' }>;
  }> {
    const value = await this.readJson(await this.send('auth', { ...dto, session }));
    if (
      !value ||
      typeof value !== 'object' ||
      !('version' in value) ||
      value.version !== 1 ||
      !('state' in value) ||
      !('session' in value) ||
      typeof value.state !== 'string' ||
      !['connected', 'awaiting-2fa', 'awaiting-device-approval', 'reauthentication-required'].includes(value.state) ||
      !value.session ||
      typeof value.session !== 'object' ||
      !('version' in value.session) ||
      value.session.version !== 1
    ) {
      throw new ICloudTransportError('icloud_response_invalid');
    }
    let phoneNumbers: Array<{ id: number; maskedNumber: string; mode: 'sms' | 'voice' }> | undefined;
    if ('phoneNumbers' in value && Array.isArray(value.phoneNumbers)) {
      phoneNumbers = [];
      for (const entry of value.phoneNumbers.slice(0, 16)) {
        if (
          entry &&
          typeof entry === 'object' &&
          'id' in entry &&
          typeof entry.id === 'number' &&
          Number.isSafeInteger(entry.id) &&
          entry.id > 0 &&
          'maskedNumber' in entry &&
          typeof entry.maskedNumber === 'string' &&
          entry.maskedNumber.trim().length > 0
        ) {
          const mode = 'mode' in entry && entry.mode === 'voice' ? 'voice' : 'sms';
          phoneNumbers.push({ id: entry.id, maskedNumber: entry.maskedNumber.trim().slice(0, 64), mode });
        }
      }
    }
    return { state: value.state, session: value.session, ...(phoneNumbers !== undefined && { phoneNumbers }) };
  }

  /** FL-1289: what the bridge supports (`GET /v1/capabilities`), e.g. `lookup`. */
  async capabilities(): Promise<Record<string, unknown>> {
    const value = await this.readJson(await this.send('capabilities'));
    const capabilities = value && typeof value === 'object' ? (value as { capabilities?: unknown }).capabilities : null;
    if (!capabilities || typeof capabilities !== 'object') {
      throw new ICloudTransportError('icloud_response_invalid');
    }
    return capabilities as Record<string, unknown>;
  }

  /** PII-free bridge transfer counters (`GET /v1/stats`). */
  async stats(): Promise<Record<string, number>> {
    const value = await this.readJson(await this.send('stats'));
    const rawStats = value && typeof value === 'object' ? (value as { stats?: unknown }).stats : null;
    if (!rawStats || typeof rawStats !== 'object' || Array.isArray(rawStats)) {
      throw new ICloudTransportError('icloud_response_invalid');
    }
    const result: Record<string, number> = {};
    for (const [key, entry] of Object.entries(rawStats as Record<string, unknown>)) {
      if (typeof entry === 'number' && Number.isFinite(entry) && entry >= 0) {
        result[key] = entry;
      }
    }
    return result;
  }

  async inventory(input: {
    session: unknown;
    kind: 'libraries' | 'albums' | 'assets' | 'changes' | 'memberships' | 'lookup' | 'counts' | 'people';
    library?: ICloudLibrary;
    albumId?: string;
    cursor?: unknown;
    /** FL-1893: with kind `lookup`, the records to ask Apple about (at most 100). */
    recordIds?: string[];
    /** FL-1956: with kind `libraries`, also list Shared Albums; only for a bridge with `sharedCollections`. */
    collections?: boolean;
  }): Promise<ICloudPage> {
    const value = await this.readJson(
      await this.send('inventory', {
        ...input,
        ...(input.library && { library: bridgeLibrary(input.library) }),
        limit: 100,
      }),
    );
    if (
      !value ||
      typeof value !== 'object' ||
      !('version' in value) ||
      value.version !== 1 ||
      !('session' in value) ||
      !value.session ||
      typeof value.session !== 'object' ||
      !('version' in value.session) ||
      value.session.version !== 1 ||
      !('records' in value) ||
      !Array.isArray(value.records) ||
      value.records.length > 1000 ||
      !('complete' in value) ||
      typeof value.complete !== 'boolean'
    ) {
      throw new ICloudTransportError('icloud_response_invalid');
    }
    return value as ICloudPage;
  }

  async download(
    input: {
      session: unknown;
      library: ICloudLibrary;
      recordId: string;
      resourceKey: string;
      expectedFingerprint?: string;
      range?: ICloudDownloadRange;
    },
    signal?: AbortSignal,
  ) {
    const { range, ...payload } = input;
    let headers: Record<string, string> | undefined;
    if (range) {
      if (
        !Number.isSafeInteger(range.start) ||
        range.start < 0 ||
        (range.end !== undefined && (!Number.isSafeInteger(range.end) || range.end < range.start))
      ) {
        throw new ICloudTransportError('invalid_request');
      }
      headers = { range: `bytes=${range.start}-${range.end ?? ''}` };
    }
    const stream = headers
      ? await this.send('download', { ...payload, library: bridgeLibrary(payload.library) }, signal, headers)
      : await this.send('download', { ...payload, library: bridgeLibrary(payload.library) }, signal);
    const header = stream.headers['x-icloud-session'];
    const fingerprint = stream.headers['x-icloud-resource-fingerprint'];
    const size = Number(stream.headers['x-icloud-resource-size']);
    if (typeof header !== 'string' || typeof fingerprint !== 'string' || !Number.isSafeInteger(size) || size <= 0) {
      stream.destroy();
      throw new ICloudTransportError('icloud_download_invalid');
    }
    let contentRange: { start: number; end: number; total: number } | undefined;
    if (range) {
      const parsed = parseContentRange(stream.headers['content-range']);
      const expectedEnd = range.end === undefined ? size - 1 : Math.min(range.end, size - 1);
      if (
        stream.statusCode !== 206 ||
        !parsed ||
        parsed.total !== size ||
        parsed.start !== range.start ||
        parsed.end !== expectedEnd
      ) {
        stream.destroy();
        throw new ICloudTransportError('icloud_download_invalid');
      }
      contentRange = parsed;
    }
    let session: unknown;
    try {
      session = JSON.parse(Buffer.from(header, 'base64url').toString());
    } catch {
      stream.destroy();
      throw new ICloudTransportError('icloud_session_invalid');
    }
    if (!session || typeof session !== 'object' || !('version' in session) || session.version !== 1) {
      stream.destroy();
      throw new ICloudTransportError('icloud_session_invalid');
    }
    const upstreamRangesHeader = stream.headers['x-icloud-upstream-ranges'];
    const upstreamRanges: 'bytes' | 'none' | undefined =
      upstreamRangesHeader === 'bytes' || upstreamRangesHeader === 'none' ? upstreamRangesHeader : undefined;
    const acceptRanges = stream.headers['accept-ranges'] === 'bytes';
    return { stream, session, fingerprint, size, contentRange, upstreamRanges, acceptRanges };
  }
}
