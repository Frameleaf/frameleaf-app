import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import z from 'zod';
import { FrameleafCloudPublicCall, FrameleafCloudRepository } from 'src/repositories/frameleaf-cloud.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { HEARTBEAT_REPORTS_CAPABILITIES, INSTANCE_CAPABILITIES } from 'src/services/frameleaf-cloud.service.js';
import { buildHeartbeat, defaultPermissions } from 'src/utils/frameleaf-cloud-link.js';
import { FrameleafKeySigner } from 'src/utils/frameleaf-dpop.js';

/**
 * FC-50 (CLD-201): this server declares the `dpop` capability, so Frameleaf Cloud refuses it every
 * unbound token, at the token endpoint, on api. and on ml.<region>. That is only safe while every
 * cloud call carries a DPoP proof by the instance key. These checks fail when a new cloud call could
 * go out without one: every call goes through `FrameleafCloudRepository`, which refuses to send a
 * request that is neither DPoP-signed nor one of the named public calls, and no other file may open
 * its own connection without being reviewed and listed here.
 */
const SRC = join(import.meta.dirname, '..');

const sourceFiles = (dir = SRC): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return sourceFiles(path);
    }
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') ? [relative(SRC, path)] : [];
  });

const filesMatching = (pattern: RegExp) =>
  sourceFiles()
    .filter((file) => pattern.test(readFileSync(join(SRC, file), 'utf8')))
    .toSorted();

/**
 * Every file that calls `fetch` itself, and why that is not an unproofed Frameleaf Cloud call. A new
 * file here must send its cloud calls through `FrameleafCloudRepository` instead.
 */
const RAW_FETCH = {
  // Bounded request/body transport used only by the local and self-hosted ML prediction path below.
  'queue/http.ts': 'ML worker deadline transport',
  // the one Frameleaf Cloud client: every api., id. and ml. call, DPoP-signed or a named public call
  'repositories/frameleaf-cloud.repository.ts': 'the Frameleaf Cloud client',
  // presigned job-storage addresses (no instance token), each checked by cloudAddressProblem
  'repositories/frameleaf-cloud-ml.repository.ts': 'presigned ML job storage',
  // SigV4 requests to the backup bucket with the grant's scoped credentials (the grant itself is DPoP)
  'repositories/cloud-backup-store.repository.ts': 'backup object storage',
  // FL-379: the Gmail API and Microsoft Graph, at three fixed addresses, with the connected account's own
  // access token; never a Frameleaf Cloud call (the broker calls go through FrameleafCloudRepository, DPoP-signed)
  'repositories/email.repository.ts': 'Gmail API and Microsoft Graph send',
  // FL-1294: the bundled iCloud bridge's health check, on loopback
  'repositories/icloud-transport.repository.ts': 'local bridge health probe',
  // local and self-hosted ML workers
  'repositories/machine-learning.repository.ts': 'ML workers',
  // FL-355: fixed public icon pack, FL-987: fixed public place-name pack. Anonymous whole-pack downloads with a
  // pinned checksum; no instance token.
  'repositories/map.repository.ts': 'public landmark icon and place-name packs',
  // FL-632: Save a link reads a typed page's title and picture through the guarded public-only fetch
  // (no private addresses, checked at connect and on each redirect); anonymous, no instance token.
  // FL-1420: also every hop of a user's workflow HTTP step (fetchAutomationHop)
  // FL-926: and UnifiedPush messages to a device's push server (sendWebhook, same address checks)
  'utils/public-fetch.ts': 'link preview of a public page, automation messages, workflow HTTP steps and UnifiedPush',
  // generic OIDC profile pictures
  'repositories/oauth.repository.ts': 'OIDC profile picture',
  // the public release feed: anonymous on purpose, no instance identity is ever sent (FL-80, FL-192)
  'repositories/server-info.repository.ts': 'public release feed',
  // FL-488: in-app help from the help website (frameleaf.app): the article
  // index, an article's Markdown and Ask Frameleaf. Anonymous; no instance token or identity is sent.
  'services/help.service.ts': 'help website articles and Ask',
  // FL-283: fixed api.stripe.com checkout/reconciliation with the studio's Stripe key; never a Cloud/media call.
  'services/photography-workflow.service.ts': 'studio-owned Stripe checkout and payment reconciliation',
  // FL-1064: presigned regional print-file upload slots checked by cloudAddressProblem (no instance token); every
  // Frameleaf Cloud API call in this service goes through FrameleafCloudRepository with a DPoP proof.
  'services/print-cloud.service.ts': 'presigned print-file upload storage',
  // FL-920: import connections read the person's own Dropbox, Google Drive and OneDrive at those services' fixed
  // addresses with that account's token; broker sign-in goes through FrameleafCloudRepository.
  'import-connectors/dropbox.source.ts': 'Dropbox API with the connected account token',
  'import-connectors/google-drive.source.ts': 'Google Drive API with the connected account token',
  'import-connectors/onedrive.source.ts': 'Microsoft Graph with the connected account token',
  'import-connectors/provider-http.ts': 'shared transport for those three provider APIs',
  'import-connectors/smugmug.source.ts': 'SmugMug API (OAuth 1.0a) with the connected account keys',
  // FL-1012: another household's server, with a Cloud-issued grant bound by a DPoP proof on every request.
  'utils/household-client.ts': 'DPoP-authenticated household peer transport',
  // Buddy vault requests carry source-key DPoP and require a pinned destination receipt (buddy-backup-client.spec.ts).
  // Cloud grants still use FrameleafCloudRepository through BuddyBackupPeerService.cloud.
  'utils/buddy-backup-client.ts': 'DPoP-authenticated Buddy peer transport',
};

/** Every file that opens a socket itself. */
const RAW_SOCKETS = {
  // Operator-configured isolated PhotoPrism restore; source database credentials only, never Cloud identity.
  'library-import/photoprism-mariadb-source.ts': 'isolated PhotoPrism database restore',
  // Operator-configured restored PiGallery2 database; source DB credentials only, never Cloud identity.
  'library-import/pigallery2-mysql-source.ts': 'isolated PiGallery2 database restore',
  // Operator-configured restored Piwigo database; source DB credentials only, never a Cloud token or instance identity.
  'library-import/piwigo-source.ts': 'isolated Piwigo database restore',
  // Reads the Piwigo copy's table prefix on 127.0.0.1 (the preparation shares only that copy's network namespace).
  'library-import/preparation/piwigo.ts': 'isolated Piwigo database restore',
  // the relay tunnel: its token comes from a DPoP call and the tunnel's PROOF is signed by the instance key
  'edge/edge-relay.service.ts': 'relay tunnel',
  // the edge worker's own upstream (this server) on the local host
  'edge/edge-proxy.service.ts': 'local upstream',
  // a probe of this server's own direct listener
  'services/frameleaf-remote-access.service.ts': 'local direct-listener probe',
};

/** Where each named public call is made; anything else must carry `dpop`. */
const PUBLIC_CALLS: Array<[string, FrameleafCloudPublicCall]> = [
  ['repositories/frameleaf-cloud-ml.repository.ts', FrameleafCloudPublicCall.MlPing],
  ['repositories/frameleaf-cloud.repository.ts', FrameleafCloudPublicCall.Discovery],
  ['services/frameleaf-cloud.service.ts', FrameleafCloudPublicCall.DeviceAuthorization],
  ['services/frameleaf-cloud.service.ts', FrameleafCloudPublicCall.DeviceToken],
  // FL-708 (FC-222): the public consent statements; the password link itself carries a proof
  ['services/frameleaf-cloud.service.ts', FrameleafCloudPublicCall.SignUpConsents],
  ['services/frameleaf-license.service.ts', FrameleafCloudPublicCall.UnlinkedLicense],
  ['services/frameleaf-license.service.ts', FrameleafCloudPublicCall.UnlinkedLicense],
];

const signer: FrameleafKeySigner = {
  kid: 'kid-1',
  publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'x' },
  sign: () => 'proof',
};

describe('every Frameleaf Cloud call sends a DPoP proof (FC-50, CLD-201)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('source', () => {
    it('keeps the landmark and place-name pack requests anonymous and bounded by their timeouts', () => {
      const source = readFileSync(join(SRC, 'repositories/map.repository.ts'), 'utf8');
      expect(source.match(/\bfetch\(/g)).toHaveLength(2);
      expect(source).toContain('fetch(pack.url, { signal: AbortSignal.timeout(LANDMARK_ICON_DOWNLOAD_TIMEOUT_MS) })');
      expect(source).toContain('fetch(pack.url, { signal: AbortSignal.timeout(PLACE_NAME_PACK_TIMEOUT_MS) })');
    });

    it('has no raw fetch outside the reviewed list', () => {
      expect(filesMatching(/\bfetch\(/)).toEqual(Object.keys(RAW_FETCH).toSorted());
    });

    it('restricts the deadline transport to the reviewed ML worker caller', () => {
      expect(filesMatching(/\bfetchJobText\(/)).toEqual([
        'queue/http.ts',
        'repositories/machine-learning.repository.ts',
      ]);
    });

    it('bounds the photography exception to studio-owned Stripe requests without media or client secrets (FL-283)', () => {
      const source = readFileSync(join(SRC, 'services/photography-workflow.service.ts'), 'utf8');
      expect(source.match(/\bfetch\(/g)).toHaveLength(1);
      expect(source).toContain('fetch(`https://api.stripe.com/v1/${endpoint}`, {');
      // FL-1037: the deprecated server-wide key (FRAMELEAF_CLIENTS_STRIPE_SECRET_KEY, formerly PHOTOGRAPHY_…).
      expect(source).toContain("const secret = legacyStripeEnv('STRIPE_SECRET_KEY');");
      expect(source).toContain('headers: { Authorization: `Bearer ${this.stripeConfig()}`, ...options.headers },');
      expect(
        source
          .matchAll(/\bthis\.stripe\(([\s\S]*?)\);/g)
          .map(([, args]) => args.replaceAll(/\s+/g, ' ').trim())
          .toArray(),
      ).toEqual([
        "'checkout/sessions', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Idempotency-Key': `photography-${order.id}` }, body: form, }",
        '`payment_intents/${encodeURIComponent(object.payment_intent)}`',
        '`checkout/sessions/${encodeURIComponent(order.checkoutId)}?expand[]=payment_intent.latest_charge`,',
      ]);
      // The only outbound payload is an immutable order quote and studio return URLs.
      const form = source.match(/const form = new URLSearchParams\(\{([\s\S]*?)\}\);/)?.[1];
      expect(
        form
          ?.trim()
          .split('\n')
          .map((line) => line.trim()),
      ).toEqual([
        "mode: 'payment',",
        'success_url: success,',
        'cancel_url: cancel,',
        'client_reference_id: order.id,',
        "'metadata[orderId]': order.id,",
        "'payment_intent_data[metadata][orderId]': order.id,",
        "'line_items[0][quantity]': '1',",
        "'line_items[0][price_data][currency]': order.currency.toLowerCase(),",
        "'line_items[0][price_data][unit_amount]': String(order.total),",
        "'line_items[0][price_data][product_data][name]': 'Digital photograph order',",
      ]);
    });

    it('opens no socket outside the reviewed list', () => {
      expect(
        filesMatching(/\b(?:tls|net|https?)\.(?:connect|request|get)\(|\bcreateConnection\(|new WebSocket\(/),
      ).toEqual(Object.keys(RAW_SOCKETS).toSorted());
    });

    it('names the public calls only where they are made', () => {
      const found: Array<[string, FrameleafCloudPublicCall]> = [];
      for (const file of sourceFiles()) {
        for (const [, name] of readFileSync(join(SRC, file), 'utf8').matchAll(
          /unauthenticated: FrameleafCloudPublicCall\.(\w+)/g,
        )) {
          found.push([file, FrameleafCloudPublicCall[name as keyof typeof FrameleafCloudPublicCall]]);
        }
      }
      found.sort(([a, x], [b, y]) => `${a} ${x}`.localeCompare(`${b} ${y}`));
      expect(found).toEqual(PUBLIC_CALLS.toSorted(([a, x], [b, y]) => `${a} ${x}`.localeCompare(`${b} ${y}`)));
    });

    it('sends a plain bearer credential only with the registration, beside its DPoP proof', () => {
      const bearers = sourceFiles().flatMap((file) => {
        const lines = readFileSync(join(SRC, file), 'utf8').split('\n');
        return lines.flatMap((line, index) =>
          /\bbearer: /.test(line) ? [{ file, call: lines.slice(Math.max(0, index - 6), index + 1).join('\n') }] : [],
        );
      });
      expect(bearers.map(({ file }) => file)).toEqual(['services/frameleaf-cloud.service.ts']);
      expect(bearers[0].call).toMatch(/dpop: \{ signer \}/);
    });
  });

  describe('FrameleafCloudRepository', () => {
    const repository = () => new FrameleafCloudRepository(LoggingRepository.create());
    const url = 'https://api.cloud.test/v1/instance/thing';

    it('refuses to send a call without a proof, and sends nothing', async () => {
      const fetch = vi.spyOn(globalThis, 'fetch');
      await expect(repository().requestJson(z.unknown(), { method: 'POST', url, body: {} })).rejects.toThrow(
        'carries no DPoP proof',
      );
      await expect(
        repository().requestJson(z.unknown(), {
          url,
          bearer: 'token',
          unauthenticated: FrameleafCloudPublicCall.Discovery,
        }),
      ).rejects.toThrow('carries no DPoP proof');
      await expect(
        repository().requestJson(z.unknown(), {
          url,
          dpop: { signer, accessToken: 'token' },
          unauthenticated: FrameleafCloudPublicCall.Discovery,
        }),
      ).rejects.toThrow('either DPoP-signed or a named public call');
      expect(fetch).not.toHaveBeenCalled();
    });

    it('signs a fresh proof for every call, with ath, htm and htu, and never a Bearer token', async () => {
      const proofs: Array<Record<string, unknown>> = [];
      const recording: FrameleafKeySigner = {
        ...signer,
        sign: (header, payload) => {
          proofs.push({ header, ...payload });
          return 'proof';
        },
      };
      const fetch = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(() => Promise.resolve(new Response('{}', { status: 200 })));
      const cloud = repository();
      await cloud.requestJson(z.unknown(), { method: 'POST', url, dpop: { signer: recording, accessToken: 'token' } });
      await cloud.requestJson(z.unknown(), {
        method: 'POST',
        url: `${url}?q=1`,
        dpop: { signer: recording, accessToken: 'token' },
      });

      expect(proofs).toHaveLength(2);
      expect(proofs[0]).toMatchObject({ htm: 'POST', htu: url, ath: expect.any(String), iat: expect.any(Number) });
      expect(proofs[1]).toMatchObject({ htu: url });
      expect(proofs[0].jti).not.toBe(proofs[1].jti);
      for (const [, init] of fetch.mock.calls) {
        const headers = (init as RequestInit).headers as Record<string, string>;
        expect(headers.Authorization).toBe('DPoP token');
        expect(headers.DPoP).toBe('proof');
      }
    });
  });

  describe('the dpop capability', () => {
    it('is declared at registration, with every call covered', () => {
      expect(INSTANCE_CAPABILITIES).toContain('dpop');
    });

    it('is reported in every check-in, so servers linked earlier opt in without relinking', () => {
      expect(HEARTBEAT_REPORTS_CAPABILITIES).toBe(true);
      const input = {
        version: '2.0.0',
        bootId: 'boot',
        uptimeSec: 1,
        health: { database: 'ok', storage: 'ok', jobs: 'ok' } as const,
        endpoints: [],
        remoteAccess: { enabled: false, relayConnected: false, direct: false },
        permissions: defaultPermissions(),
        licenseKid: null,
      };
      expect(buildHeartbeat(input)).not.toHaveProperty('capabilities');
      expect(buildHeartbeat({ ...input, capabilities: INSTANCE_CAPABILITIES })).toMatchObject({
        capabilities: [...INSTANCE_CAPABILITIES],
      });
    });
  });
});
