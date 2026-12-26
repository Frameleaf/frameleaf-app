import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import type z from 'zod';
import { BUDDY_BLOCK_BYTES, BUDDY_SEALED_OVERHEAD } from 'src/utils/buddy-backup-crypto.js';
import { verifyBuddyResponse } from 'src/utils/buddy-backup-protocol.js';
import { BUDDY_RATE_LIMITED, BUDDY_SCAN_CONTINUES, BuddyVault } from 'src/utils/buddy-backup-vault.js';
import {
  advanceExecutionProgress,
  assertExecutionActive,
  executionDelay,
  executionSignal,
  executionTimeout,
} from 'src/utils/execution-signal.js';
import { BuddyGrantResponse } from 'src/utils/frameleaf-buddy.js';
import { type FrameleafKeySigner, createDpopProof } from 'src/utils/frameleaf-dpop.js';

export class BuddyPeerUnavailable extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterMs?: number,
    /** The host is still verifying this snapshot, got further, and wants the same commit again. */
    readonly scanning = false,
    /** Only too many requests a minute: the same request is taken once the minute is over. */
    readonly rateLimited = false,
  ) {
    super(message);
  }
}

export class BuddyExecutionError extends Error {}

/** A commit asks for a grant that outlives the host's scan of one request, with the envelope's upload before it. */
const COMMIT_GRANT_MS = 120_000;

/** The host counts requests by the minute; hosts before 2026-12 do not say how much of it is left. */
const RATE_WINDOW_MS = 60_000;
/** Longer or more waits than these are left to the run's own requeue. */
const RATE_WAIT_MAX_MS = 2 * RATE_WINDOW_MS;
const RATE_WAITS = 3;

/** The refusal's `code`, from a body no larger than a refusal needs. */
const refusalCode = async (response: Response): Promise<unknown> => {
  let text = '';
  try {
    for await (const chunk of response.body ?? []) {
      text += Buffer.from(chunk).toString();
      if (text.length > 4096) return;
    }
    return (JSON.parse(text) as { code?: unknown } | null)?.code;
  } catch {
    return;
  }
};

/** The same immutable object may resume on a different verified candidate after a route fails. */
export class BuddyBackupClient {
  private nonces = new Map<string, string>();
  connection: string | null = null;

  constructor(
    private grant: (minimumMs?: number) => Promise<z.infer<typeof BuddyGrantResponse>>,
    private signer: () => FrameleafKeySigner,
    private throttle: (bytes: number, direction: 'upload' | 'download') => Promise<void>,
  ) {}

  /** Background work waits out the host's requests-a-minute limit here, so it goes on from the same request. */
  async request<T>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown, block?: Buffer): Promise<T> {
    for (let waits = 0; ; waits++) {
      try {
        return await this.send<T>(method, path, body, block);
      } catch (error) {
        if (!(error instanceof BuddyPeerUnavailable) || !error.rateLimited || !executionSignal()) throw error;
        const waitMs = error.retryAfterMs ?? RATE_WINDOW_MS;
        if (waits >= RATE_WAITS || waitMs > RATE_WAIT_MAX_MS) throw error;
        await executionDelay(waitMs);
      }
    }
  }

  private async send<T>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown, block?: Buffer): Promise<T> {
    // every route is a fixed word or a hex/uuid id, so the path can never leave the vault's routes
    if (!/^[\w-]+(?:\/[\w-]+)*$/.test(path)) throw new BuddyExecutionError('Invalid Buddy route');
    assertExecutionActive();
    const commit = method === 'POST' && path === 'snapshots';
    const grant = await this.grant(commit ? COMMIT_GRANT_MS : undefined);
    assertExecutionActive();
    let failure: unknown = new BuddyPeerUnavailable(503, 'Buddy is offline');
    for (const candidate of grant.connections) {
      const origin = new URL(candidate.uri);
      if (origin.protocol !== 'https:' || origin.username || origin.password || origin.search || origin.hash) continue;
      const url = new URL(`/api/buddy/v1/vaults/${grant.claims.vaultId}/${path}`, origin).href;
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          const proof = createDpopProof(this.signer(), {
            htm: method,
            htu: url,
            accessToken: grant.token,
            nonce: this.nonces.get(origin.origin),
          });
          const requestId = (JSON.parse(Buffer.from(proof.split('.', 2)[1], 'base64url').toString()) as { jti: string })
            .jti;
          const headers: Record<string, string> = { Authorization: `DPoP ${grant.token}`, DPoP: proof };
          let payload: string | Readable | undefined;
          if (block) {
            headers['Content-Type'] = 'application/octet-stream';
            headers['Content-Length'] = String(block.length);
            const throttle = this.throttle;
            payload = Readable.from(
              (async function* () {
                for (let offset = 0; offset < block.length; offset += 64 * 1024) {
                  const piece = block.subarray(offset, offset + 64 * 1024);
                  assertExecutionActive();
                  await throttle(piece.length, 'upload');
                  assertExecutionActive();
                  yield piece;
                  advanceExecutionProgress(piece.length);
                }
              })(),
            );
          } else if (body !== undefined) {
            headers['Content-Type'] = 'application/vnd.frameleaf.buddy+json';
            payload = JSON.stringify(body);
          }
          const remaining = grant.claims.exp * 1000 - Date.now();
          if (remaining <= 0) throw new BuddyPeerUnavailable(401, 'Buddy authorization expired');
          const options = {
            method,
            headers,
            body: payload as BodyInit | undefined,
            redirect: 'error' as const,
            // The host re-reads the snapshot's objects before it commits it, so that answer gets the grant's life.
            signal: executionTimeout(commit ? remaining : Math.min(remaining, block ? 240_000 : 60_000)),
            ...(block && { duplex: 'half' }),
          };
          let response: Response;
          try {
            response = await fetch(url, options);
          } finally {
            if (payload instanceof Readable) {
              payload.destroy();
              await finished(payload).catch(() => {});
            }
          }
          const nonce = response.headers.get('dpop-nonce');
          if (nonce && /^[\w-]{43}$/.test(nonce)) this.nonces.set(origin.origin, nonce);
          if (response.status === 401 && nonce && attempt === 0) {
            await response.body?.cancel();
            continue;
          }
          if (!response.ok) {
            // A commit is also answered 429 when a damaged object has to be uploaded first: only the code tells.
            const code = commit && response.status === 429 ? await refusalCode(response) : undefined;
            if (!response.bodyUsed) await response.body?.cancel();
            if (![401, 403, 429, 507].includes(response.status)) throw new BuddyExecutionError('Buddy transfer failed');
            const retryAfter = response.status === 429 ? response.headers.get('retry-after')?.trim() : undefined;
            const retryAfterSeconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : undefined;
            const retryAfterMs =
              retryAfterSeconds !== undefined && retryAfterSeconds >= 1 && retryAfterSeconds <= 3600
                ? retryAfterSeconds * 1000
                : undefined;
            throw new BuddyPeerUnavailable(
              response.status,
              response.status === 507
                ? 'Buddy storage is full'
                : response.status === 401 || response.status === 403
                  ? 'Buddy authorization needs renewal'
                  : 'Buddy transfer is waiting',
              retryAfterMs,
              code === BUDDY_SCAN_CONTINUES,
              response.status === 429 && (!commit || code === BUDDY_RATE_LIMITED),
            );
          }
          const binary = response.headers.get('content-type')?.startsWith('application/octet-stream');
          const maximum = binary ? BUDDY_BLOCK_BYTES + BUDDY_SEALED_OVERHEAD : 256 * 1024 * 1024;
          const chunks: Buffer[] = [];
          let length = 0;
          if (!response.body) throw new Error('Empty Buddy response');
          for await (const chunk of response.body) {
            length += chunk.length;
            if (length > maximum) throw new Error('Buddy response exceeds the protocol limit');
            if (binary) await this.throttle(chunk.length, 'download');
            assertExecutionActive();
            advanceExecutionProgress(chunk.length);
            chunks.push(Buffer.from(chunk));
          }
          const bytes = Buffer.concat(chunks);
          if (binary) {
            const id = path.split('/').at(-1)!;
            verifyBuddyResponse(
              response.headers.get('buddy-proof') ?? '',
              grant.claims,
              BuddyVault.receipt(id, bytes),
              requestId,
            );
            this.connection = candidate.kind;
            return bytes as T;
          }
          const envelope = JSON.parse(bytes.toString()) as { data: T; proof: string };
          verifyBuddyResponse(envelope.proof, grant.claims, envelope.data, requestId);
          this.connection = candidate.kind;
          return envelope.data;
        }
      } catch (error) {
        assertExecutionActive();
        // Undici can accept response headers before a restarting peer resets its body.
        // Keep transport interruption with the durable worker's existing retry policy;
        // malformed JSON and rejected cryptographic proofs remain protocol failures.
        const cause = error instanceof Error ? error.cause : undefined;
        const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined;
        failure =
          error instanceof Error &&
          (error.message === 'fetch failed' ||
            ['AbortError', 'TimeoutError'].includes(error.name) ||
            (error instanceof TypeError && ['ECONNRESET', 'UND_ERR_SOCKET'].includes(String(code))))
            ? new BuddyExecutionError(
                'Buddy transfer timed out or lost its connection; the verified checkpoint is preserved',
              )
            : error;
        if (error instanceof BuddyPeerUnavailable && [403, 429, 507].includes(error.status)) throw error;
      }
    }
    throw failure;
  }
}
