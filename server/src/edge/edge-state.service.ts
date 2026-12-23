import { Injectable } from '@nestjs/common';
import { isEqual } from 'lodash-es';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import z from 'zod';
import type { SystemConfig } from 'src/config.js';
import type {
  FrameleafCloudLink,
  FrameleafEdgeCertificate,
  FrameleafEdgeIssuance,
  FrameleafHomeAddress,
  FrameleafLocalEnrollment,
  FrameleafLocalHttps,
  FrameleafRemoteAccess,
  FrameleafRemoteEnrollment,
} from 'src/types.js';
import type { FrameleafKeySigner } from 'src/utils/frameleaf-dpop.js';
import type { SystemNotificationTemplate } from 'src/utils/notification-locale.js';
import { type BuddyRecoveryScope, buddyRecoveryHost, readBuddyRecovery } from 'src/edge/buddy-recovery.js';
import { type EdgeCertificateKind, EdgeCertificateRepository } from 'src/edge/edge-certificate.repository.js';
import { EdgeDirectService } from 'src/edge/edge-direct.service.js';
import { EdgePortMappingService } from 'src/edge/edge-port-mapping.service.js';
import { EdgeProxyService } from 'src/edge/edge-proxy.service.js';
import { type EdgeCloudSession, EdgeRelayService } from 'src/edge/edge-relay.service.js';
import { DatabaseLock, NotificationLevel, NotificationType, SystemMetadataKey } from 'src/enum.js';
import { AssetChecksumRepository } from 'src/repositories/asset-checksum.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository, type HeldLock } from 'src/repositories/database.repository.js';
import { FrameleafCloudRepository } from 'src/repositories/frameleaf-cloud.repository.js';
import { InstanceIdentityRepository } from 'src/repositories/instance-identity.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { NotificationRepository } from 'src/repositories/notification.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { FRAMELEAF_HOME_ADDRESS_KEY } from 'src/types.js';
import { getConfig } from 'src/utils/config.js';
import { identityDirectory, loadInstanceIdentity, readCloudLink } from 'src/utils/frameleaf-cloud-gateway.js';
import { FrameleafCloudError, cloudErrorCode } from 'src/utils/frameleaf-cloud.js';
import { HOME_ADDRESS_FRESH_MS } from 'src/utils/frameleaf-lan-discovery.js';
import { RELAY_NOTICE_AFTER_MS, wanProbeResponseSchema } from 'src/utils/frameleaf-relay.js';
import {
  ACME_ACCOUNT_URI,
  DNS_TXT_TIMEOUT_MS,
  EDGE_POLL_MS,
  LETS_ENCRYPT_DIRECTORY,
  LOCAL_RATION_CODE,
  RELAY_NEEDS_PLAN,
  REMOTE_NEEDS_LICENCE,
  TEARDOWN_MS,
  buildCandidates,
  certificateFacts,
  certificateMatchesKey,
  certificateReport,
  challengeRecordName,
  defaultRouteInterfaces,
  dnsTxtPutResponseSchema,
  enrollResponseSchema,
  enrollmentProblem,
  hostAddresses,
  inContainer,
  localEndpoints,
  localEnrollResponseSchema,
  localEnrollmentProblem,
  localRationWaitMs,
  nextRenewalCheck,
  remoteEndpoints,
  remoteEntitlement,
  remoteNameHosts,
  renewalDue,
  retryDelayMs,
  verifiedCustomHost,
  wildcardNames,
} from 'src/utils/frameleaf-remote-access.js';
import { isHomeAddress } from 'src/utils/frameleaf-sign-in.js';
import { localNotificationText } from 'src/utils/preferences.js';

type RemoteSettings = SystemConfig['frameleafCloud']['remoteAccess'];

type CloudSession = EdgeCloudSession;

/**
 * How a certificate's calls reach Frameleaf Cloud: discovery and the proof's key, with an instance
 * token (remote access) or without one (FL-2371: the home-network routes take the proof alone).
 */
type CertificateSession = {
  document: { api: string };
  token: { signer: FrameleafKeySigner; accessToken?: string };
};

/** What issuing and renewing a certificate needs of an enrolment, remote or home. */
type CertificateEnrollment = Pick<
  FrameleafRemoteEnrollment,
  'label' | 'domain' | 'caa' | 'certProfile' | 'renewBeforeDays'
>;

/**
 * FL-2371: remote access serves nothing (`status` and `reason` say why, as they always did), but the
 * secure address on the home network is on: the wildcard certificate and a home-only listener.
 */
export type EdgeHomeDesired = {
  serve: 'home';
  cloudUrl: string;
  status: 'off' | 'idle';
  reason: string;
  link: FrameleafCloudLink | null;
};

/** What remote access should be doing right now, decided without any network call. */
export type EdgeDesired =
  | EdgeHomeDesired
  | {
      serve: false;
      status: 'off' | 'idle';
      reason: string;
      removeCertificates: boolean;
      link: FrameleafCloudLink | null;
    }
  | {
      serve: true;
      cloudUrl: string;
      link: FrameleafCloudLink & { instanceId: string };
      settings: RemoteSettings;
      buddyRecovery?: BuddyRecoveryScope;
      recoveryOnly?: true;
      buddyOnly?: true;
      /**
       * FL-2371: ordinary remote access is not served (Buddy-only or recovery-only) and the secure home
       * address is on: home visitors get ordinary service on the home names; outside arrivals stay restricted.
       */
      homeOpen?: true;
      /**
       * FL-437: a Server licence and no plan: the enrolment, direct names and certificate, but no relay
       * (and so no relay name or custom hostname). Direct connections are the only way in.
       */
      noRelay?: true;
    };

const RECOVERY_NEEDS_ENROLLMENT =
  'Buddy Backup recovery needs this server to have had remote access set up before, with the same Frameleaf Cloud link.';

/** An enrolment is refreshed (it is idempotent and heals the cloud's records) once a day. */
const ENROLL_REFRESH_MS = 24 * 60 * 60 * 1000;
/** A failed enrolment is retried after 5 minutes, doubling up to an hour. */
const ENROLL_RETRY_FIRST_MS = 5 * 60 * 1000;
const ENROLL_RETRY_MAX_MS = 60 * 60 * 1000;
/** A certificate report that failed is sent again after this long. */
const REPORT_RETRY_MS = 10 * 60 * 1000;
/** When the cloud's name servers do not serve a challenge value yet, wait this long before validating. */
const PROPAGATION_WAIT_MS = 30 * 1000;
/** An unverified WAN candidate is probed again after an hour; a verified one twice a day. */
const WAN_RETRY_MS = 60 * 60 * 1000;
const WAN_RECHECK_MS = 12 * 60 * 60 * 1000;
/** Without a change, the state is written again this often, so the API sees the edge worker is alive. */
const STATE_REFRESH_MS = 20 * 1000;
/** The notice administrators get when a certificate cannot be issued or renewed. */
const CERTIFICATE_NOTICE_KEY = 'frameleaf-remote:certificate';
/** The notice administrators get when the relay tunnel is down for 15 minutes (FL-166). */
const RELAY_NOTICE_KEY = 'frameleaf-remote:relay';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Frameleaf Cloud refused the enrolment itself: the enrolment held so far is not served any more. */
class EnrollmentRefused extends Error {}

/** FL-2371: `429 local-ration`. Frameleaf Cloud has not admitted this server to a new certificate yet. */
class LocalRationed extends Error {
  constructor(readonly retryAt: number) {
    super('Frameleaf Cloud has not admitted this server to a new certificate yet');
  }
}

/** FL-2371: `POST /v1/local/enroll` answers 403 for a suspended server, or one it knows under another key. */
const localEnrollmentRefusal = (error: unknown): string | null => {
  if (!(error instanceof FrameleafCloudError) || error.status !== 403) {
    return null;
  }
  switch (cloudErrorCode(error)) {
    case 'enrollment-suspended': {
      return 'Frameleaf Cloud suspended the secure address for this server.';
    }
    case 'key-mismatch': {
      return 'Frameleaf Cloud knows this server under a different identity key, so it cannot give it a secure address.';
    }
    default: {
      return null;
    }
  }
};

const isLocalRationed = (error: unknown): error is FrameleafCloudError =>
  error instanceof FrameleafCloudError && error.status === 429 && cloudErrorCode(error) === LOCAL_RATION_CODE;

/**
 * FL-437 (FC-147): `POST /v1/remote/enroll` answers 403 `enrollment-suspended` for a suspended or
 * denylisted server, and 403 `entitlement-missing` once neither a Server licence nor a plan is left.
 */
const enrollmentRefusal = (error: unknown): string | null => {
  if (!(error instanceof FrameleafCloudError) || error.status !== 403) {
    return null;
  }
  switch (cloudErrorCode(error)) {
    case 'enrollment-suspended': {
      return 'Frameleaf Cloud suspended remote access for this server. Check Servers in your Frameleaf account.';
    }
    case 'entitlement-missing': {
      return REMOTE_NEEDS_LICENCE;
    }
    default: {
      return null;
    }
  }
};

/**
 * Whether this server is behind carrier-grade NAT: the router's own public address is a shared
 * (100.64.0.0/10) or private one, or not the address Frameleaf Cloud sees check-ins come from.
 */
export const carrierGradeNat = (routerIp: string | null, observedIp: string | null): boolean => {
  if (!routerIp || isIP(routerIp) !== 4) {
    return false;
  }
  const [a, b] = routerIp.split('.', 2).map(Number);
  if ((a === 100 && b >= 64 && b <= 127) || isHomeAddress(routerIp, [])) {
    return true;
  }
  return !!observedIp && isIP(observedIp) === 4 && observedIp !== routerIp;
};

/**
 * The edge worker's desired-state loop (FL-165, CLD-102). Every 10 seconds it reads what remote access
 * should be doing and makes it so:
 *
 * - Exactly one edge worker serves: the one holding `DatabaseLock.FrameleafEdge`. Any other stays idle.
 * - Without `FRAMELEAF_CLOUD_URL` or a link it serves nothing. Ordinary remote access also requires
 *   an active or grace entitlement and `frameleafCloud.remoteAccess.enabled`. A configured active
 *   Buddy pair may use the same paid transports with every request restricted to its vault. A
 *   readable Buddy pair may retain a recovery-only relay after lapse, using an existing enrollment.
 *   Without a Buddy pair, turning remote access off removes the certificates; lapse preserves them.
 * - Otherwise it enrols (`POST /v1/remote/enroll`), keeps the wildcard certificate (and the verified
 *   custom hostname's) issued and renewed through ACME DNS-01 and the cloud's TXT API, reports each
 *   certificate's facts (`POST /v1/remote/certs`), pins the CAA record to its ACME account, and serves
 *   the direct listener.
 * - It keeps the blind relay tunnel up (FL-166, `EdgeRelayService`) and tells administrators when there
 *   has been no tunnel for 15 minutes (once a day at most).
 * - FL-2371: whenever the answer above is "serve nothing" on a server that names a Frameleaf Cloud, and
 *   `frameleafCloud.localHttps.enabled` (on by default), it serves the home network instead: it enrols
 *   without an account (`POST /v1/local/enroll`, a DPoP proof by the instance key and no token), keeps
 *   only the wildcard certificate, and runs the listener home-only. No relay, port mapping, WAN probe,
 *   custom hostname, frameleaf.net name, meter or certificate report. The wildcard's files are shared
 *   with remote access (the same label), so they are removed only when both are off.
 * - It writes what it is doing to `SystemMetadataKey.FrameleafRemoteAccess` for the API: never a key.
 * - On shutdown every socket closes within 5 seconds.
 */
@Injectable()
export class EdgeStateService {
  private timer?: NodeJS.Timeout;
  private running: Promise<void> | null = null;
  private stopped = false;
  private lock: HeldLock | null = null;
  private readonly bootId = randomUUID();
  private served: string | null = null;
  /** What the direct listener serves as the home address beside a recovery tunnel (FL-2371). */
  private servedHome: string | null = null;
  private servingMode: 'ordinary' | 'buddy' | 'recovery' | 'home' = 'ordinary';
  /** FL-2371: when the home-network enrolment is asked for again, and why it waits. */
  private localRetry: { at: number; failures: number; waiting?: true; refused?: string } | null = null;
  /** FL-2371: when telling Frameleaf Cloud the secure address was turned off is tried again. */
  private releaseRetry: { at: number; failures: number } | null = null;
  private lastWritten: { state: Omit<FrameleafRemoteAccess, 'updatedAt'>; at: number } | null = null;
  private enrollRetry: { at: number; failures: number; refused?: string } | null = null;
  /**
   * What the enrolment was last made under (FL-437): a change (a plan bought, a licence back after
   * none) enrols again at once, so Frameleaf Cloud's records follow without waiting a day.
   */
  private enrolledAs: 'none' | 'licence' | 'plan' | null = null;
  private reportAttempts = new Map<EdgeCertificateKind, number>();
  private relayNoticeAt = 0;
  /** Set once the migrations have run (see `schemaReady`). */
  private migrated = false;
  /** Specs replace the waits. */
  wait = (ms: number) => sleep(ms);

  constructor(
    private logger: LoggingRepository,
    private configRepository: ConfigRepository,
    private databaseRepository: DatabaseRepository,
    private systemMetadataRepository: SystemMetadataRepository,
    private instanceIdentityRepository: InstanceIdentityRepository,
    private frameleafCloudRepository: FrameleafCloudRepository,
    private forkSchemaRepository: AssetChecksumRepository,
    private userRepository: UserRepository,
    private notificationRepository: NotificationRepository,
    private certificates: EdgeCertificateRepository,
    private direct: EdgeDirectService,
    private proxy: EdgeProxyService,
    private relay: EdgeRelayService,
    private portMapping: EdgePortMappingService,
  ) {
    this.logger.setContext(EdgeStateService.name);
  }

  /** Start the loop: once now, then every 10 seconds. */
  start() {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), EDGE_POLL_MS);
  }

  /** `AppShutdown`: stop the loop and close the listener and every connection within 5 seconds. */
  async shutdown(timeoutMs = TEARDOWN_MS): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    const started = Date.now();
    // a tick in progress (an ACME order can take a while) is not waited for past the deadline
    await Promise.race([this.running, sleep(Math.max(0, timeoutMs / 2)).then(() => {})]);
    await Promise.all([
      this.direct.stop(Math.max(250, timeoutMs - (Date.now() - started))),
      this.relay.stop(),
      this.portMapping.release(),
    ]);
    this.proxy.destroy();
    await this.lock?.release();
    this.lock = null;
  }

  /** One pass of the loop; a pass already running is not started twice. */
  tick(now = Date.now()): Promise<void> {
    if (this.stopped) {
      return Promise.resolve();
    }
    if (!this.running) {
      this.running = this.reconcile(now)
        .catch((error) => this.logger.error(`Remote access could not be updated: ${message(error)}`))
        .finally(() => {
          this.running = null;
        });
    }
    return this.running;
  }

  // ------------------------------------------------------------------ desired state

  private get gatewayDeps() {
    return {
      configRepository: this.configRepository,
      databaseRepository: this.databaseRepository,
      systemMetadataRepository: this.systemMetadataRepository,
      instanceIdentityRepository: this.instanceIdentityRepository,
      frameleafCloudRepository: this.frameleafCloudRepository,
    };
  }

  private settings() {
    return getConfig(
      {
        configRepo: this.configRepository,
        metadataRepo: this.systemMetadataRepository,
        logger: this.logger,
      },
      { withCache: false },
    );
  }

  /** What remote access should be doing, from local state only. */
  async desired(now = Date.now()): Promise<EdgeDesired> {
    const { cloudUrl, link, linked } = await readCloudLink(this.gatewayDeps);
    if (!cloudUrl) {
      return {
        serve: false,
        status: 'off',
        reason: 'Frameleaf Cloud is not set up on this server.',
        removeCertificates: true,
        link: null,
      };
    }
    const config = await this.settings();
    // FL-2371: where remote access serves nothing, the home network still gets its secure address
    const home = (status: 'off' | 'idle', reason: string, homeLink: FrameleafCloudLink | null): EdgeHomeDesired => ({
      serve: 'home',
      cloudUrl,
      status,
      reason,
      link: homeLink,
    });
    const localHttps = config.frameleafCloud.localHttps.enabled;
    if (!linked || !link?.instanceId) {
      const reason = 'Link this server to a Frameleaf account first.';
      return localHttps
        ? home('off', reason, null)
        : { serve: false, status: 'off', reason, removeCertificates: true, link: null };
    }
    const settings = config.frameleafCloud.remoteAccess;
    const buddyRecovery = await readBuddyRecovery(identityDirectory(this.configRepository), link.instanceId, now);
    const licenses = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafLicense);
    // FL-437: a Server licence or a plan enrols and serves the direct names; only the plan adds the relay
    const entitled = remoteEntitlement(licenses, now);
    const ordinary = settings.enabled && entitled.direct;
    // without the relay, direct connections are the only way in, whatever the connection mode says
    const noRelay = entitled.direct && !entitled.relay;
    if (buddyRecovery) {
      const buddyOnly = !ordinary && entitled.direct && buddyRecovery.backupEnabled;
      const recoveryOnly = !ordinary && !buddyOnly;
      return {
        serve: true,
        cloudUrl,
        link: link as FrameleafCloudLink & { instanceId: string },
        settings: buddyOnly || (noRelay && !recoveryOnly) ? { ...settings, mode: 'relay-and-direct' } : settings,
        buddyRecovery,
        ...(buddyOnly && { buddyOnly: true as const }),
        ...(recoveryOnly && { recoveryOnly: true as const }),
        ...(!ordinary && localHttps && { homeOpen: true as const }),
        ...(noRelay && !recoveryOnly && { noRelay: true as const }),
      };
    }
    if (!settings.enabled) {
      const reason = 'Remote access is off.';
      return localHttps
        ? home('off', reason, link)
        : { serve: false, status: 'off', reason, removeCertificates: true, link };
    }
    if (!ordinary) {
      if (localHttps) {
        return home('idle', REMOTE_NEEDS_LICENCE, link);
      }
      return {
        serve: false,
        status: 'idle',
        reason: REMOTE_NEEDS_LICENCE,
        removeCertificates: false,
        link,
      };
    }
    return {
      serve: true,
      cloudUrl,
      link: link as FrameleafCloudLink & { instanceId: string },
      settings: noRelay ? { ...settings, mode: 'relay-and-direct' } : settings,
      ...(noRelay && { noRelay: true as const }),
    };
  }

  /**
   * On a fresh install the API migrates while this worker starts: reading `system_metadata` before
   * that finishes fails (and every failed query is logged). Each pass waits for a boot that is
   * migrating (`DatabaseLock.Migrations`) and does nothing until the schema is there.
   */
  private async schemaReady(): Promise<boolean> {
    if (!this.migrated) {
      this.migrated = await this.databaseRepository.withLock(DatabaseLock.Migrations, () =>
        this.databaseRepository.isSchemaReady(),
      );
      if (!this.migrated) {
        this.logger.debug('Waiting for the database migrations before starting remote access');
      }
    }
    return this.migrated;
  }

  private async reconcile(now: number) {
    if (!(await this.schemaReady())) {
      return;
    }
    // the lock lives on a connection of its own; it is checked on every pass, and a lost connection
    // (the lock went with it) stops serving at once, before another edge worker can take over
    if (this.lock && !(await this.lock.verify())) {
      // the connection went (the pool retires connections too): take the lock again at once, and
      // stop serving only when another edge worker got it meanwhile
      this.lock = await this.databaseRepository.holdLock(DatabaseLock.FrameleafEdge);
      if (!this.lock) {
        this.logger.warn('This edge worker lost the edge lock; it stops serving remote access');
        await this.stopServing();
        return;
      }
    }
    if (!this.lock) {
      this.lock = await this.databaseRepository.holdLock(DatabaseLock.FrameleafEdge);
      if (!this.lock) {
        // another edge worker serves remote access
        return;
      }
      this.logger.log('This edge worker serves remote access');
    }

    const previous = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafRemoteAccess);
    const desired = await this.desired(now);
    if (desired.serve !== true && desired.reason === REMOTE_NEEDS_LICENCE) {
      // neither a licence nor a plan: Frameleaf Cloud removes the enrolment, so enrol afresh once one is back
      this.enrolledAs = 'none';
    }
    if (desired.serve === 'home') {
      await this.serveHome(desired, previous, now);
      return;
    }
    if (desired.serve && desired.recoveryOnly && desired.homeOpen && !this.recoveryReady(desired, previous)) {
      // FL-2371: recovery has nothing to serve (it never enrols), so this is the home address alone
      await this.serveHome(
        {
          serve: 'home',
          cloudUrl: desired.cloudUrl,
          status: 'idle',
          reason: RECOVERY_NEEDS_ENROLLMENT,
          link: desired.link,
        },
        previous,
        now,
      );
      return;
    }
    if (!desired.serve) {
      await this.idle(desired, previous, now);
      return;
    }
    await this.serve(desired, previous, now);
  }

  // ------------------------------------------------------------------ idle

  private async idle(
    desired: Extract<EdgeDesired, { serve: false }>,
    previous: FrameleafRemoteAccess | null,
    now: number,
  ) {
    await this.stopServing();
    this.localRetry = null;
    if (desired.removeCertificates) {
      // every pass: removing files that are already gone costs nothing, and a pair left by a crash goes too
      await this.certificates.remove(identityDirectory(this.configRepository));
    }
    // FL-2371: the secure address is off too; Frameleaf Cloud is told once, so it stops serving the names
    const localEnrollment = await this.releaseLocalEnrollment(previous?.localHttps?.enrollment, now);
    // an enrolment belongs to the link it was made for
    const names =
      previous?.names && desired.link && previous.names.instanceId === desired.link.instanceId
        ? previous.names
        : undefined;
    await this.writeState(
      {
        status: desired.status,
        bootId: this.bootId,
        reason: desired.reason,
        ...(names && { names }),
        ...(!desired.removeCertificates && {
          certificate: previous?.certificate ?? null,
          customCertificate: previous?.customCertificate ?? null,
        }),
        relay: { connected: false },
        direct: { listening: false, port: this.listenPort(), mapping: null, cgnatSuspected: false },
        candidates: [],
        localHttps: this.localHttpsOff(localEnrollment),
      },
      now,
    );
  }

  // ------------------------------------------------------------------ home network (FL-2371)

  /** The secure address while nothing serves it; a home-mode enrolment still held is carried along. */
  private localHttpsOff(enrollment: FrameleafLocalEnrollment | undefined): FrameleafLocalHttps {
    return {
      status: 'off',
      reason: null,
      suffix: null,
      port: this.listenPort(),
      certificateExpiresAt: null,
      addresses: [],
      ...(enrollment && { enrollment }),
    };
  }

  /** Discovery and this server's key: the home-network routes take a DPoP proof and no token. */
  private async localSession(cloudUrl: string): Promise<CertificateSession> {
    const document = await this.frameleafCloudRepository.discovery(cloudUrl);
    await loadInstanceIdentity(this.gatewayDeps);
    return { document, token: { signer: this.instanceIdentityRepository.currentSigner() } };
  }

  /**
   * This server's instance id. Every server has one, linked or not: the identity (id and key) is created
   * the first time anything asks for it, which on a server that never linked is here.
   */
  private async instanceId(): Promise<string> {
    const stored = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafInstance);
    return stored?.instanceId ?? (await loadInstanceIdentity(this.gatewayDeps)).instanceId;
  }

  /**
   * The home addresses the home-only listener answers names for: `FRAMELEAF_LOCAL_URL`'s, else this
   * host's own (bare metal), else, in a container, the one the LAN discovery companion reported.
   */
  private async homeAddresses(): Promise<string[]> {
    const { localUrl, trustedLanCidrs } = this.configRepository.getEnv().frameleafCloud;
    let addresses = this.addresses().lanAddresses;
    if (addresses.length === 0 && !localUrl) {
      const reported = (await this.systemMetadataRepository.get(
        FRAMELEAF_HOME_ADDRESS_KEY,
      )) as FrameleafHomeAddress | null;
      if (reported && Date.now() - Date.parse(reported.updatedAt) < HOME_ADDRESS_FRESH_MS) {
        addresses = [new URL(reported.url).hostname];
      }
    }
    return addresses.filter((address) => isIP(address) === 4 && isHomeAddress(address, trustedLanCidrs));
  }

  /**
   * `DELETE /v1/local/enrollment`, once the administrator turned the secure address off: Frameleaf Cloud
   * stops serving the names. Returns the enrolment while it could not be told yet (it is tried again).
   */
  private async releaseLocalEnrollment(
    enrollment: FrameleafLocalEnrollment | undefined,
    now: number,
  ): Promise<FrameleafLocalEnrollment | undefined> {
    const cloudUrl = this.configRepository.getEnv().frameleafCloud.url;
    if (!enrollment || !cloudUrl || enrollment.cloudUrl !== cloudUrl) {
      // nothing to tell, or it was made at a Frameleaf Cloud this server no longer names
      this.releaseRetry = null;
      return undefined;
    }
    if (this.releaseRetry && this.releaseRetry.at > now) {
      return enrollment;
    }
    try {
      const { document, token } = await this.localSession(cloudUrl);
      await this.frameleafCloudRepository.requestJson(z.unknown(), {
        method: 'DELETE',
        url: localEndpoints(document).enrollment,
        dpop: token,
        body: { instanceId: enrollment.instanceId },
      });
    } catch (error) {
      if (!(error instanceof FrameleafCloudError && error.status === 404)) {
        const failures = (this.releaseRetry?.failures ?? 0) + 1;
        this.releaseRetry = {
          failures,
          at: now + Math.min(ENROLL_RETRY_MAX_MS, ENROLL_RETRY_FIRST_MS * 2 ** (failures - 1)),
        };
        this.logger.warn(`Frameleaf Cloud could not be told the secure address is off yet: ${message(error)}`);
        return enrollment;
      }
    }
    this.releaseRetry = null;
    return undefined;
  }

  /**
   * The home-network enrolment, refreshed once a day like the remote one. `429 local-ration` waits for
   * its `Retry-After` (an hour to a day) without a notice; a refusal stops serving; anything else backs off.
   */
  private async ensureLocalEnrollment(
    input: {
      cloudUrl: string;
      instanceId: string;
      current: FrameleafLocalEnrollment | undefined;
      waitingUntil?: string;
    },
    now: number,
  ): Promise<FrameleafLocalEnrollment> {
    const { cloudUrl, instanceId } = input;
    const current =
      input.current && input.current.instanceId === instanceId && input.current.cloudUrl === cloudUrl
        ? input.current
        : null;
    if (current && now - Date.parse(current.enrolledAt) < ENROLL_REFRESH_MS) {
      return current;
    }
    // a wait Frameleaf Cloud asked for outlives a restart
    const waitingUntil = input.waitingUntil ? Date.parse(input.waitingUntil) : NaN;
    if (!this.localRetry && waitingUntil > now) {
      this.localRetry = { failures: 1, at: waitingUntil, waiting: true };
    }
    if (this.localRetry && this.localRetry.at > now) {
      if (this.localRetry.refused) {
        throw new EnrollmentRefused(this.localRetry.refused);
      }
      if (current) {
        // a refresh that failed keeps the enrolment it had
        return current;
      }
      if (this.localRetry.waiting) {
        throw new LocalRationed(this.localRetry.at);
      }
      throw new Error('enrolment failed; it is retried shortly');
    }
    try {
      const { document, token } = await this.localSession(cloudUrl);
      const answer = await this.frameleafCloudRepository.requestJson(localEnrollResponseSchema, {
        method: 'POST',
        url: localEndpoints(document).enroll,
        dpop: token,
        body: { instanceId },
      });
      const problem = localEnrollmentProblem(instanceId, answer);
      if (problem) {
        throw new Error(problem);
      }
      this.localRetry = null;
      return {
        cloudUrl,
        instanceId,
        label: answer.label,
        domain: answer.domain,
        names: { lanPattern: answer.names.lanPattern },
        caa: answer.caa,
        certProfile: answer.certProfile,
        renewBeforeDays: answer.renewBeforeDays,
        enrolledAt: new Date(now).toISOString(),
      };
    } catch (error) {
      const failures = (this.localRetry?.failures ?? 0) + 1;
      if (isLocalRationed(error)) {
        // not admitted yet: wait as long as Frameleaf Cloud says, and tell nobody
        const at = now + localRationWaitMs(error.retryAfterSeconds);
        this.localRetry = { failures, at, waiting: true };
        this.logger.log(
          `Frameleaf Cloud has this server in line for a certificate; asking again at ${new Date(at).toISOString()}`,
        );
        if (current) {
          return current;
        }
        throw new LocalRationed(at);
      }
      const refused = localEnrollmentRefusal(error);
      this.localRetry = {
        failures,
        at: now + Math.min(ENROLL_RETRY_MAX_MS, ENROLL_RETRY_FIRST_MS * 2 ** (failures - 1)),
        ...(refused && { refused }),
      };
      if (refused) {
        this.logger.warn(`Frameleaf Cloud refused the secure address enrolment: ${message(error)}`);
        throw new EnrollmentRefused(refused);
      }
      this.logger.warn(`The secure address enrolment failed: ${message(error)}`);
      if (current) {
        return current;
      }
      throw error;
    }
  }

  /**
   * Home mode: remote access stays as `desired` says (off, or waiting for a licence), and the home
   * network gets `https://<a-b-c-d>.<label>.<domain>:<port>` from the wildcard certificate alone.
   */
  private async serveHome(desired: EdgeHomeDesired, previous: FrameleafRemoteAccess | null, now: number) {
    if (this.servingMode !== 'home') {
      // whatever served before (the relay, WAN arrivals, a port mapping) closes first
      await this.stopServing();
      this.servingMode = 'home';
    }
    const identityDir = identityDirectory(this.configRepository);
    if (desired.status === 'off') {
      // remote access is off: its own certificates go as before; the wildcard stays for the home address
      await this.certificates.remove(identityDir, ['custom', 'name']);
    }
    // an enrolment belongs to the link it was made for
    const names =
      previous?.names && desired.link && previous.names.instanceId === desired.link.instanceId
        ? previous.names
        : undefined;
    const state: Omit<FrameleafRemoteAccess, 'updatedAt'> = {
      status: desired.status,
      bootId: this.bootId,
      reason: desired.reason,
      ...(names && { names }),
      acmeAccountUri: previous?.acmeAccountUri,
      // the wildcard's facts: the same files remote access uses, so they carry over both ways
      certificate: previous?.certificate ?? null,
      certificateIssuance: previous?.certificateIssuance,
      ...(desired.status === 'idle' && {
        customCertificate: previous?.customCertificate ?? null,
        nameCertificate: previous?.nameCertificate ?? null,
      }),
      relay: { connected: false },
      // remote access's own direct connections: none; the home-only listener is reported under localHttps
      direct: { listening: false, port: this.listenPort(), mapping: null, cgnatSuspected: false },
      candidates: [],
    };
    let local: FrameleafLocalHttps = {
      ...this.localHttpsOff(previous?.localHttps?.enrollment),
      status: 'issuing',
      certificateExpiresAt: state.certificate?.notAfter ?? null,
    };
    const write = () => this.writeState({ ...state, localHttps: local }, now);

    if (!this.configRepository.getEnv().frameleafCloud.edge.secret) {
      // fail closed: without the secret the API refuses every proxied request
      await this.stopServing();
      local = {
        ...local,
        status: 'error',
        reason: 'FRAMELEAF_EDGE_SECRET is missing, so the secure address stays closed.',
      };
      await write();
      return;
    }

    let enrollment: FrameleafLocalEnrollment;
    let instanceId: string;
    try {
      instanceId = await this.instanceId();
      enrollment = await this.ensureLocalEnrollment(
        {
          cloudUrl: desired.cloudUrl,
          instanceId,
          current: local.enrollment,
          waitingUntil: previous?.localHttps?.status === 'waiting' ? previous.localHttps.retryAt : undefined,
        },
        now,
      );
    } catch (error) {
      // nothing is served without an enrolment: Frameleaf Cloud does not answer for the names
      await this.stopServing();
      local =
        error instanceof LocalRationed
          ? { ...local, status: 'waiting', reason: null, retryAt: new Date(error.retryAt).toISOString() }
          : {
              ...local,
              status: 'error',
              reason:
                error instanceof EnrollmentRefused
                  ? error.message
                  : `Frameleaf Cloud could not set up the secure address: ${message(error)}`,
            };
      await write();
      return;
    }
    local = { ...local, enrollment, suffix: `${enrollment.label}.${enrollment.domain}` };
    // home mode has no Buddy vault, no frameleaf.net name: every request the listener lets in is proxied
    this.proxy.configureRecovery(null, false);
    this.proxy.configureNames(null, []);

    if (!(await this.certificates.read(identityDir, 'wildcard'))) {
      // an order can take a minute: say so before it starts
      await write();
    }
    const wildcard = await this.keepCertificate({
      kind: 'wildcard',
      names: wildcardNames(enrollment),
      identityDir,
      enrollment,
      facts: state.certificate ?? null,
      issuance: state.certificateIssuance,
      cloud: () => this.localSession(desired.cloudUrl),
      now,
      onAccount: (accountUri) => {
        state.acmeAccountUri = accountUri;
      },
      local: { instanceId },
    });
    state.certificate = wildcard.facts;
    state.certificateIssuance = wildcard.issuance;
    if (wildcard.accountPinned) {
      enrollment = { ...enrollment, caa: { ...enrollment.caa, accountUri: wildcard.accountPinned } };
    }
    const addresses = await this.homeAddresses();
    local = { ...local, enrollment, addresses, certificateExpiresAt: wildcard.facts?.notAfter ?? null };
    if (this.stopped) {
      return;
    }
    if (wildcard.pair && Date.parse(wildcard.facts?.notAfter ?? '') > now) {
      const signature = JSON.stringify([
        'home',
        addresses,
        wildcard.facts?.serial,
        enrollment.label,
        enrollment.domain,
      ]);
      if (signature !== this.served) {
        this.direct.configure({
          contexts: { wildcard: wildcard.pair },
          enrollment,
          allowWan: false,
          advertised: addresses,
          homeOnly: true,
        });
        this.served = signature;
      }
      try {
        await this.direct.start();
        local =
          addresses.length > 0
            ? { ...local, status: 'ready', reason: null }
            : {
                ...local,
                status: 'error',
                reason:
                  'This server does not know its address on the home network. Set FRAMELEAF_LOCAL_URL to the address you open it at.',
              };
      } catch (error) {
        local = {
          ...local,
          status: 'error',
          reason: `The secure address could not start on port ${this.listenPort()}: ${message(error)}`,
        };
      }
    } else {
      await this.stopServing();
      local = wildcard.issuance.lastError
        ? { ...local, status: 'error', reason: `The certificate could not be issued: ${wildcard.issuance.lastError}` }
        : { ...local, status: 'issuing', reason: null };
    }
    await write();
  }

  /**
   * Remote mode serves the same home-network names from the same certificate, so the secure address is
   * reported there too (the enrolment is remote access's own; a home-mode one still held is carried).
   */
  private remoteLocalHttps(
    state: Omit<FrameleafRemoteAccess, 'updatedAt'>,
    enrollment: Pick<FrameleafRemoteEnrollment, 'label' | 'domain'>,
    addresses: string[],
    previous: FrameleafRemoteAccess | null,
    now: number,
  ): FrameleafLocalHttps {
    const expiresAt = state.certificate?.notAfter ?? null;
    const valid = !!expiresAt && Date.parse(expiresAt) > now;
    const base = {
      ...this.localHttpsOff(previous?.localHttps?.enrollment),
      suffix: `${enrollment.label}.${enrollment.domain}`,
      certificateExpiresAt: expiresAt,
      addresses,
    };
    if (state.direct.listening && valid) {
      return addresses.length > 0
        ? { ...base, status: 'ready' }
        : {
            ...base,
            status: 'error',
            reason:
              'This server does not know its address on the home network. Set FRAMELEAF_LOCAL_URL to the address you open it at.',
          };
    }
    return state.certificateIssuance?.lastError
      ? {
          ...base,
          status: 'error',
          reason: `The certificate could not be issued: ${state.certificateIssuance.lastError}`,
        }
      : { ...base, status: 'issuing' };
  }

  // ------------------------------------------------------------------ serve

  private async serve(
    desired: Extract<EdgeDesired, { serve: true }>,
    previous: FrameleafRemoteAccess | null,
    now: number,
  ) {
    const mode = desired.recoveryOnly ? 'recovery' : desired.buddyOnly ? 'buddy' : 'ordinary';
    if (mode !== this.servingMode) {
      // The old ordinary tunnel must close before a possibly slow certificate renewal after lapse.
      await this.stopServing();
      this.servingMode = mode;
    }
    if (desired.recoveryOnly) {
      await this.serveRecovery(desired, previous, now);
      return;
    }
    const { settings } = desired;
    const base = {
      bootId: this.bootId,
      relay: { connected: false },
      direct: {
        listening: this.direct.listening,
        port: this.listenPort(),
        mapping: settings.portMapping ? null : { externalPort: settings.directPort, method: 'manual' as const },
        cgnatSuspected: false,
        // the mode actually served: Buddy-only and licence-only (FL-437) serve direct whatever the saved mode
        allowWan: settings.mode === 'relay-and-direct',
      },
      candidates: [],
      localHttps: this.localHttpsOff(previous?.localHttps?.enrollment),
    };

    if (!this.configRepository.getEnv().frameleafCloud.edge.secret) {
      // fail closed: without the secret the API refuses every proxied request
      await this.stopServing();
      await this.writeState(
        {
          ...base,
          status: 'error',
          reason: 'FRAMELEAF_EDGE_SECRET is missing, so remote access stays closed.',
          direct: { ...base.direct, listening: false },
        },
        now,
      );
      return;
    }

    let state: Omit<FrameleafRemoteAccess, 'updatedAt'> = {
      ...base,
      status: 'starting',
      reason: desired.buddyOnly
        ? 'Remote access is off. Only Buddy Backup reaches this server from outside your home network.'
        : desired.noRelay
          ? RELAY_NEEDS_PLAN
          : null,
      names: previous?.names,
      acmeAccountUri: previous?.acmeAccountUri,
      certificate: previous?.certificate ?? null,
      certificateIssuance: previous?.certificateIssuance,
      customCertificate: previous?.customCertificate ?? null,
      customCertificateIssuance: previous?.customCertificateIssuance,
      nameCertificate: previous?.nameCertificate ?? null,
      nameCertificateIssuance: previous?.nameCertificateIssuance,
    };

    // enrolment: the label, names, relay assignment and CAA parameters
    let enrollment: FrameleafRemoteEnrollment | null;
    try {
      enrollment = await this.ensureEnrollment(desired, state.names, now);
    } catch (error) {
      if (error instanceof EnrollmentRefused) {
        // suspended, or no licence or plan left at Frameleaf Cloud: nothing is served on the old enrolment
        await this.stopServing();
        state = { ...state, status: 'error', reason: error.message, direct: { ...state.direct, listening: false } };
      } else {
        state = {
          ...state,
          status: 'error',
          reason: `Frameleaf Cloud could not set up remote access: ${message(error)}`,
        };
      }
      enrollment = null;
    }
    if (!enrollment) {
      await this.writeState(state, now);
      return;
    }
    state.names = enrollment;
    this.proxy.configureRecovery(
      desired.buddyRecovery ? { ...desired.buddyRecovery, host: buddyRecoveryHost(enrollment) } : null,
      !!desired.buddyOnly,
      !!desired.homeOpen,
    );
    const identityDir = identityDirectory(this.configRepository);
    const cloud = () => this.cloud(desired);

    // the wildcard certificate: *.<label>.<domain> and <label>.<domain>
    const wildcard = await this.keepCertificate({
      kind: 'wildcard',
      names: wildcardNames(enrollment),
      identityDir,
      enrollment,
      facts: state.certificate ?? null,
      issuance: state.certificateIssuance,
      cloud,
      now,
      onAccount: (accountUri) => {
        state.acmeAccountUri = accountUri;
      },
    });
    state.certificate = wildcard.facts;
    state.certificateIssuance = wildcard.issuance;
    if (wildcard.accountPinned) {
      state.names = { ...enrollment, caa: { ...enrollment.caa, accountUri: wildcard.accountPinned } };
    }

    // the custom hostname's certificate, once Frameleaf Cloud verified its records
    // a custom hostname reaches this server through the relay only (FL-437: none without a plan)
    const customHost = desired.noRelay ? null : verifiedCustomHost(settings);
    let custom: { host: string; certificate: string; key: string } | null = null;
    if (customHost) {
      const issuance =
        state.customCertificateIssuance?.host === customHost ? state.customCertificateIssuance : undefined;
      const result = await this.keepCertificate({
        kind: 'custom',
        names: [customHost],
        identityDir,
        enrollment: state.names,
        facts: state.customCertificate?.host === customHost ? state.customCertificate : null,
        issuance,
        cloud,
        now,
        onAccount: (accountUri) => {
          state.acmeAccountUri = accountUri;
        },
      });
      state.customCertificate = result.facts ? { ...result.facts, host: customHost } : null;
      state.customCertificateIssuance = { ...result.issuance, host: customHost };
      custom = result.pair ? { host: customHost, ...result.pair } : null;
    } else if (!desired.noRelay && (state.customCertificate || state.customCertificateIssuance)) {
      await this.certificates.remove(identityDir, ['custom']);
      state.customCertificate = null;
      state.customCertificateIssuance = undefined;
    }

    // FL-1197: the frameleaf.net name, and each previous name for its 30 days, through the relay only
    const nameState = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafRemoteName);
    const nameHosts = desired.noRelay
      ? { current: null, previous: [] }
      : remoteNameHosts(nameState, desired.link.instanceId, now);
    const names = nameHosts.current ? [nameHosts.current, ...nameHosts.previous] : [];
    let named: { hosts: string[]; certificate: string; key: string } | null = null;
    if (names.length > 0) {
      const key = names.join(',');
      const result = await this.keepCertificate({
        kind: 'name',
        names,
        identityDir,
        enrollment: state.names,
        facts: state.nameCertificate?.hosts.join(',') === key ? state.nameCertificate : null,
        issuance: state.nameCertificateIssuance?.hosts.join(',') === key ? state.nameCertificateIssuance : undefined,
        cloud,
        now,
        onAccount: (accountUri) => {
          state.acmeAccountUri = accountUri;
        },
      });
      state.nameCertificate = result.facts ? { ...result.facts, hosts: names } : null;
      state.nameCertificateIssuance = { ...result.issuance, hosts: names };
      named = result.pair ? { hosts: names, ...result.pair } : null;
      // a rename waiting on its certificate keeps serving the names the stored one still covers
      named ??= await this.storedNameCertificate(identityDir, now);
    } else if (state.nameCertificate || state.nameCertificateIssuance) {
      await this.certificates.remove(identityDir, ['name']);
      state.nameCertificate = null;
      state.nameCertificateIssuance = undefined;
    }
    // previous names lead to the current one only once it is served; until then they are served as they were
    const servesCurrent = !!nameHosts.current && !!named?.hosts.includes(nameHosts.current);
    this.proxy.configureNames(servesCurrent ? nameHosts.current : null, servesCurrent ? nameHosts.previous : []);

    // the direct listener, with the certificates in hand
    const addresses = this.addresses();
    const trustedLanCidrs = this.configRepository.getEnv().frameleafCloud.trustedLanCidrs;
    // only FRAMELEAF_LOCAL_URL's address, or on bare metal the default-route interface's (never a
    // container bridge that other containers, such as a TLS-passthrough proxy, share)
    const advertised = addresses.lanAddresses.filter((address) => isHomeAddress(address, trustedLanCidrs));
    if (this.stopped) {
      return;
    }
    if (wildcard.pair && Date.parse(wildcard.facts?.notAfter ?? '') > now) {
      const signature = JSON.stringify([
        advertised,
        wildcard.facts?.serial,
        custom?.host,
        state.customCertificate?.serial,
        named?.hosts,
        state.nameCertificate?.serial,
        settings.mode,
        enrollment.label,
        enrollment.domain,
      ]);
      if (signature !== this.served) {
        this.direct.configure({
          contexts: { wildcard: wildcard.pair, custom, ...(named && { name: named }) },
          enrollment,
          allowWan: settings.mode === 'relay-and-direct',
          advertised,
        });
        this.relay.configure({
          contexts: { wildcard: wildcard.pair, custom, ...(named && { name: named }) },
          enrollment,
        });
        this.served = signature;
      }
      // the relay is the baseline path: it runs whatever the direct listener does, given a plan
      await (desired.noRelay
        ? this.relay.stop()
        : this.relay.ensure(
            {
              instanceId: desired.link.instanceId,
              linkKey: `${desired.link.instanceId}|${desired.link.linkedAt ?? ''}`,
              enrollment,
              cloud,
              namesKey: named ? named.hosts.join(',') : '',
              ...(desired.buddyOnly && { buddyOnly: true }),
            },
            now,
          ));
      try {
        await this.direct.start();
      } catch (error) {
        state.status = 'error';
        state.reason = `The direct listener could not start on port ${this.listenPort()}: ${message(error)}`;
      }
    } else {
      await this.stopServing();
      state.status = 'error';
      state.reason ??= wildcard.issuance.lastError
        ? `The certificate could not be issued: ${wildcard.issuance.lastError}`
        : 'Waiting for this server’s certificate.';
    }

    state.direct = { ...state.direct, listening: this.direct.listening };
    // the relay's status first: the router can take a while to answer and never holds it up
    state.relay = desired.noRelay ? { connected: false, needsPlan: true } : this.relay.status();
    const wan = await this.directConnect(desired, previous, state, advertised, now);
    await this.noticeRelayDown(state.relay, now);
    state.candidates = buildCandidates({
      relayConnected: state.relay.connected,
      publicIpv4: wan.publicIpv4,
      wanPort: wan.port,
      wanVerifiedUri: wan.verifiedUri,
      enrollment,
      settings,
      listenPort: this.listenPort(),
      ...addresses,
      ipv6Listening: this.ipv6Listening(),
      trustedLanCidrs,
    });
    // FL-1769: relay only, the direct listener refuses outside connections, so only the relay makes it reachable
    if (state.status === 'starting' && this.direct.listening && (settings.mode !== 'relay' || state.relay.connected)) {
      state.status = 'ready';
    }
    // Buddy-only with the secure address switched off: the listener answers its Buddy vault and nothing else
    if (!desired.buddyOnly || desired.homeOpen) {
      state.localHttps = this.remoteLocalHttps(state, enrollment, advertised, previous, now);
    }
    await this.writeState(state, now);
  }

  /** Whether recovery-only can serve: it reuses the enrolment remote access made for this same link. */
  private recoveryReady(desired: Extract<EdgeDesired, { serve: true }>, previous: FrameleafRemoteAccess | null) {
    const enrollment = previous?.names;
    return (
      !!desired.buddyRecovery &&
      !!this.configRepository.getEnv().frameleafCloud.edge.secret &&
      !!enrollment &&
      enrollment.instanceId === desired.link.instanceId &&
      enrollment.cloudUrl === desired.cloudUrl &&
      enrollment.linkedAt === desired.link.linkedAt
    );
  }

  /** Recovery reuses an existing enrollment; it never obtains paid enrollment or enables direct access. */
  private async serveRecovery(
    desired: Extract<EdgeDesired, { serve: true }>,
    previous: FrameleafRemoteAccess | null,
    now: number,
  ) {
    if (this.direct.listening && !desired.homeOpen) {
      await this.direct.stop();
      this.served = null;
      this.servedHome = null;
    }
    await this.portMapping.release();
    const enrollment = previous?.names;
    const recovery = desired.buddyRecovery;
    let state: Omit<FrameleafRemoteAccess, 'updatedAt'> = {
      bootId: this.bootId,
      status: 'idle',
      reason: 'Buddy Backup recovery only. Ordinary remote access is unavailable.',
      names: enrollment,
      certificate: previous?.certificate ?? null,
      certificateIssuance: previous?.certificateIssuance,
      acmeAccountUri: previous?.acmeAccountUri,
      relay: { connected: false },
      direct: { listening: false, port: this.listenPort(), mapping: null, cgnatSuspected: false },
      candidates: [],
      localHttps: this.localHttpsOff(previous?.localHttps?.enrollment),
    };
    if (!recovery || !enrollment || !this.recoveryReady(desired, previous)) {
      await this.stopServing();
      await this.writeState({ ...state, reason: RECOVERY_NEEDS_ENROLLMENT }, now);
      return;
    }
    this.proxy.configureRecovery({ ...recovery, host: buddyRecoveryHost(enrollment) });
    const cloud = () => this.cloud(desired);
    // DNS-01, CAA and certificate reports remain available for an enrolled linked instance after lapse.
    // No enrollment request is made: a removed/suspended enrollment must be recovered in Cloud first.
    const wildcard = await this.keepCertificate({
      kind: 'wildcard',
      names: wildcardNames(enrollment),
      identityDir: identityDirectory(this.configRepository),
      enrollment,
      facts: state.certificate ?? null,
      issuance: state.certificateIssuance,
      cloud,
      now,
      onAccount: (accountUri) => {
        state.acmeAccountUri = accountUri;
      },
    });
    state = { ...state, certificate: wildcard.facts, certificateIssuance: wildcard.issuance };
    if (wildcard.accountPinned) {
      state.names = { ...enrollment, caa: { ...enrollment.caa, accountUri: wildcard.accountPinned } };
    }
    if (
      wildcard.pair &&
      Date.parse(wildcard.facts?.notBefore ?? '') <= now &&
      Date.parse(wildcard.facts?.notAfter ?? '') > now
    ) {
      const signature = JSON.stringify(['buddy-recovery', wildcard.facts?.serial, enrollment.label, enrollment.domain]);
      if (signature !== this.served) {
        this.relay.configure({ contexts: { wildcard: wildcard.pair }, enrollment });
        this.served = signature;
      }
      await this.relay.ensure(
        {
          instanceId: desired.link.instanceId,
          linkKey: `${desired.link.instanceId}|${desired.link.linkedAt ?? ''}`,
          enrollment,
          cloud,
          recovery,
        },
        now,
      );
      state.relay = this.relay.status();
      if (desired.homeOpen) {
        // FL-2371: beside the restricted recovery tunnel, the home network keeps its secure address. The
        // listener takes home names from home visitors only; recovery arrives through the tunnel alone.
        const addresses = await this.homeAddresses();
        const home = JSON.stringify(['recovery-home', addresses, wildcard.facts?.serial]);
        if (home !== this.servedHome) {
          this.direct.configure({
            contexts: { wildcard: wildcard.pair },
            enrollment,
            allowWan: false,
            advertised: addresses,
            homeOnly: true,
          });
          this.servedHome = home;
        }
        try {
          await this.direct.start();
        } catch (error) {
          this.logger.warn(`The secure home address could not start on port ${this.listenPort()}: ${message(error)}`);
        }
        state.localHttps = this.remoteLocalHttps(
          { ...state, direct: { ...state.direct, listening: this.direct.listening } },
          enrollment,
          addresses,
          previous,
          now,
        );
      }
    } else {
      await this.stopServing();
      state.reason = 'Buddy recovery is waiting for a valid remote certificate.';
    }
    await this.writeState(state, now);
  }

  /**
   * Direct connect (FL-167): in "Relay and direct" mode, keep the router's mapping (or take the
   * manual port), tell carrier-grade NAT from the router's and the check-in's public addresses, and
   * have Frameleaf Cloud probe the WAN name, which is published as verified only once the probe
   * reached it. Nothing here ever holds up the relay.
   */
  private async directConnect(
    desired: Extract<EdgeDesired, { serve: true }>,
    previous: FrameleafRemoteAccess | null,
    state: Omit<FrameleafRemoteAccess, 'updatedAt'>,
    advertised: string[],
    now: number,
  ): Promise<{ publicIpv4: string | null; port: number; verifiedUri: string | null }> {
    const { settings } = desired;
    const observedIp = desired.link.heartbeat?.observedIp ?? null;
    if (settings.mode !== 'relay-and-direct' || !this.direct.listening) {
      await this.portMapping.release();
      state.direct = {
        ...state.direct,
        mapping: null,
        externalIp: null,
        mappingError: null,
        guidance: null,
        wan: null,
      };
      return { publicIpv4: null, port: settings.directPort, verifiedUri: null };
    }

    let externalIp: string | null;
    if (settings.portMapping) {
      const internalHost = advertised.find((address) => isIP(address) === 4);
      if (!internalHost) {
        await this.portMapping.release();
      }
      const mapped = internalHost
        ? await this.portMapping.keep({
            internalHost,
            internalPort: this.listenPort(),
            externalPort: settings.directPort,
            now,
          })
        : null;
      externalIp = mapped?.externalIp ?? null;
      const noRouter = !mapped || mapped.noGateway;
      state.direct = {
        ...state.direct,
        mapping: mapped?.method ? { externalPort: mapped.externalPort!, method: mapped.method } : null,
        externalIp,
        mappingError: mapped ? mapped.error : 'This server does not know its address on the home network.',
        // in a container nothing reaches the router over the bridge network: say what to do instead
        guidance: noRouter && this.inContainer() ? 'bridge' : null,
        cgnatSuspected: carrierGradeNat(externalIp, observedIp),
      };
    } else {
      await this.portMapping.release();
      externalIp = observedIp;
      state.direct = {
        ...state.direct,
        mapping: { externalPort: settings.directPort, method: 'manual' },
        externalIp,
        mappingError: null,
        guidance: null,
        cgnatSuspected: false,
      };
    }

    const publicIpv4 =
      externalIp &&
      isIP(externalIp) === 4 &&
      !state.direct.cgnatSuspected &&
      (!!state.direct.mapping || !settings.portMapping)
        ? externalIp
        : null;
    // the port the router gave, which NAT-PMP may choose other than the one asked for
    const port = state.direct.mapping?.externalPort ?? settings.directPort;
    state.direct.wan = await this.probeWan(desired, previous?.direct.wan ?? null, publicIpv4, port, now);
    return {
      publicIpv4,
      port,
      verifiedUri:
        state.direct.wan?.verified && state.direct.wan.key === `${publicIpv4}:${port}` ? state.direct.wan.uri : null,
    };
  }

  /**
   * `POST /v1/remote/wan-probe {port}`: Frameleaf Cloud connects back to this server's public address
   * with its WAN name. Asked when the address or port changes, then hourly while unverified and twice
   * a day once verified (the cloud allows 10 an hour).
   */
  private async probeWan(
    desired: Extract<EdgeDesired, { serve: true }>,
    previous: NonNullable<FrameleafRemoteAccess['direct']['wan']> | null,
    publicIpv4: string | null,
    port: number,
    now: number,
  ): Promise<FrameleafRemoteAccess['direct']['wan']> {
    if (!publicIpv4) {
      return null;
    }
    const key = `${publicIpv4}:${port}`;
    const age = previous?.key === key ? now - Date.parse(previous.checkedAt) : Infinity;
    if (previous?.key === key && age < (previous.verified ? WAN_RECHECK_MS : WAN_RETRY_MS)) {
      return previous;
    }
    try {
      const { document, token } = await this.cloud(desired);
      const answer = await this.frameleafCloudRepository.requestJson(wanProbeResponseSchema, {
        method: 'POST',
        url: remoteEndpoints(document).wanProbe,
        dpop: token,
        body: { port },
      });
      if (answer.verified) {
        this.logger.log(`Frameleaf Cloud reached this server directly at ${answer.uri}`);
      }
      return {
        key,
        uri: answer.uri,
        verified: answer.verified,
        reason: answer.reason,
        checkedAt: new Date(now).toISOString(),
      };
    } catch (error) {
      this.logger.warn(`Frameleaf Cloud could not test direct connections: ${message(error)}`);
      return { key, uri: null, verified: false, reason: 'unreachable', checkedAt: new Date(now).toISOString() };
    }
  }

  private async stopServing() {
    // Deny every late arrival until a serving pass explicitly installs its next access policy.
    this.proxy.configureRecovery(null, true);
    // Close both admission paths before awaiting either listener's asynchronous drain.
    await Promise.all([
      this.relay.stop(),
      this.direct.listening ? this.direct.stop() : Promise.resolve(),
      this.portMapping.release(),
    ]);
    this.served = null;
    this.servedHome = null;
  }

  /** "Relay disconnected": after 15 minutes without a tunnel while serving, once a day at most. */
  private async noticeRelayDown(relay: FrameleafRemoteAccess['relay'], now: number) {
    const since = relay.disconnectedSince ? Date.parse(relay.disconnectedSince) : NaN;
    if (relay.connected || !(now - since >= RELAY_NOTICE_AFTER_MS) || now - this.relayNoticeAt < 60 * 60 * 1000) {
      return;
    }
    // the stored notices are deduplicated for 24 hours; this only spares the lookup on every pass
    this.relayNoticeAt = now;
    const problem = relay.lastError ? ` The last problem was: ${relay.lastError}` : '';
    const disconnectedSince = String(relay.disconnectedSince);
    try {
      await this.notifyAdmins({
        title: 'Remote access relay disconnected',
        description:
          `This server has not been connected to the Frameleaf relay since ${disconnectedSince}. ` +
          `It keeps trying; at home it works as before.${problem}`,
        systemTemplate: relay.lastError
          ? { version: 1, key: 'relay-disconnected-error', args: { since: disconnectedSince, error: relay.lastError } }
          : { version: 1, key: 'relay-disconnected', args: { since: disconnectedSince } },
        dedupeKey: RELAY_NOTICE_KEY,
      });
    } catch (error) {
      this.logger.warn(`Could not notify administrators: ${message(error)}`);
    }
  }

  // ------------------------------------------------------------------ cloud

  /** Discovery and an instance token (DPoP-bound to this server's key), fetched only when needed. */
  private async cloud(desired: Extract<EdgeDesired, { serve: true }>): Promise<CloudSession> {
    const document = await this.frameleafCloudRepository.discovery(desired.cloudUrl);
    await loadInstanceIdentity(this.gatewayDeps);
    const token = await this.frameleafCloudRepository.accessToken(
      document,
      desired.link.instanceId,
      document.api,
      this.instanceIdentityRepository.currentSigner(),
    );
    return { document, token };
  }

  private async ensureEnrollment(
    desired: Extract<EdgeDesired, { serve: true }>,
    current: FrameleafRemoteEnrollment | undefined,
    now: number,
  ): Promise<FrameleafRemoteEnrollment | null> {
    // FL-437: enrolled under another entitlement (a plan bought, a licence back): enrol again at once
    const entitlement = desired.noRelay ? 'licence' : 'plan';
    const changed = this.enrolledAs !== null && this.enrolledAs !== entitlement;
    // linked again: enrol again at once, which also gives the new sign-in client its relay address
    const fresh =
      !changed &&
      current &&
      current.instanceId === desired.link.instanceId &&
      current.cloudUrl === desired.cloudUrl &&
      current.linkedAt === desired.link.linkedAt &&
      now - Date.parse(current.enrolledAt) < ENROLL_REFRESH_MS;
    if (fresh) {
      this.enrolledAs = entitlement;
      return current;
    }
    if (this.enrollRetry && this.enrollRetry.at > now) {
      if (this.enrollRetry.refused) {
        throw new EnrollmentRefused(this.enrollRetry.refused);
      }
      if (current?.instanceId === desired.link.instanceId && current.cloudUrl === desired.cloudUrl) {
        // a refresh that failed keeps the enrolment it had
        return current;
      }
      throw new Error('enrolment failed; it is retried shortly');
    }
    try {
      const { document, token } = await this.cloud(desired);
      const answer = await this.frameleafCloudRepository.requestJson(enrollResponseSchema, {
        method: 'POST',
        url: remoteEndpoints(document).enroll,
        dpop: token,
        body: {},
      });
      const problem = enrollmentProblem(desired.link.instanceId, answer);
      if (problem) {
        throw new Error(problem);
      }
      this.enrollRetry = null;
      this.enrolledAs = entitlement;
      if (answer.cloneSuspected) {
        this.logger.warn('Frameleaf Cloud enrolled this server for remote access while it suspects a copy of it');
      }
      return {
        cloudUrl: desired.cloudUrl,
        instanceId: desired.link.instanceId,
        label: answer.label,
        domain: answer.domain,
        names: answer.names,
        relay: answer.relay,
        caa: answer.caa,
        certProfile: answer.certProfile,
        renewBeforeDays: answer.renewBeforeDays,
        cloneSuspected: answer.cloneSuspected,
        linkedAt: desired.link.linkedAt,
        enrolledAt: new Date(now).toISOString(),
      };
    } catch (error) {
      const failures = (this.enrollRetry?.failures ?? 0) + 1;
      const refused = enrollmentRefusal(error);
      this.enrollRetry = {
        failures,
        at: now + Math.min(ENROLL_RETRY_MAX_MS, ENROLL_RETRY_FIRST_MS * 2 ** (failures - 1)),
        ...(refused && { refused }),
      };
      if (refused) {
        // the enrolment held so far is not used: Frameleaf Cloud no longer serves its names
        this.logger.warn(`Frameleaf Cloud refused remote access enrolment: ${message(error)}`);
        throw new EnrollmentRefused(refused);
      }
      this.logger.warn(`Remote access enrolment failed: ${message(error)}`);
      if (current?.instanceId === desired.link.instanceId && current.cloudUrl === desired.cloudUrl) {
        return current;
      }
      throw error;
    }
  }

  // ------------------------------------------------------------------ certificates

  /**
   * Keep one certificate current: read it, and issue it when it is missing, does not cover the names,
   * or is due for renewal at the daily check, unless a failure's retry time has not come yet.
   */
  /** The stored name certificate while it is valid and matches its key, for the names it covers. */
  private async storedNameCertificate(identityDir: string, now: number) {
    const pair = await this.certificates.read(identityDir, 'name');
    if (!pair) {
      return null;
    }
    try {
      const facts = certificateFacts(pair.certificate);
      return certificateMatchesKey(pair.certificate, pair.key) && Date.parse(facts.notAfter) > now
        ? { hosts: facts.names.map((name) => name.toLowerCase()), ...pair }
        : null;
    } catch {
      return null;
    }
  }

  async keepCertificate(input: {
    kind: EdgeCertificateKind;
    names: string[];
    identityDir: string;
    enrollment: CertificateEnrollment;
    facts: FrameleafEdgeCertificate | null;
    issuance: FrameleafEdgeIssuance | undefined;
    cloud: () => Promise<CertificateSession>;
    now: number;
    onAccount: (accountUri: string) => void;
    /**
     * FL-2371: home mode. The order goes through the `/v1/local/*` routes (each body names the
     * instance), the certificate is not reported, and a failure is shown in settings, not sent as a notice.
     */
    local?: { instanceId: string };
  }): Promise<{
    pair: { certificate: string; key: string } | null;
    facts: FrameleafEdgeCertificate | null;
    issuance: FrameleafEdgeIssuance;
    accountPinned: string | null;
  }> {
    const { kind, names, identityDir, now } = input;
    let issuance: FrameleafEdgeIssuance = { failures: 0, ...input.issuance };
    let pair = await this.certificates.read(identityDir, kind);
    let facts: FrameleafEdgeCertificate | null = null;
    if (pair) {
      try {
        const read = certificateFacts(pair.certificate);
        // a crash between writing the key and the certificate leaves a pair that does not match
        if (!certificateMatchesKey(pair.certificate, pair.key)) {
          throw new Error('its key does not match');
        }
        const byName = (a: string, b: string) => a.localeCompare(b);
        const covers = isEqual(read.names.toSorted(byName), names.toSorted(byName));
        facts = covers
          ? { ...read, reported: !!input.facts && input.facts.serial === read.serial && input.facts.reported }
          : null;
      } catch (error) {
        this.logger.warn(`The ${kind} certificate could not be read and is issued again: ${message(error)}`);
      }
      if (!facts) {
        pair = null;
      }
    }

    const checkDue = !issuance.nextCheckAt || Date.parse(issuance.nextCheckAt) <= now;
    const needed = !facts || (checkDue && renewalDue(facts, now, input.enrollment.renewBeforeDays));
    if (checkDue && facts && !needed) {
      issuance = { ...issuance, nextCheckAt: nextRenewalCheck(now) };
    }
    const waiting = issuance.nextAttemptAt && Date.parse(issuance.nextAttemptAt) > now;

    let accountPinned: string | null = null;
    if (needed && !waiting) {
      try {
        const issued = await this.issue(input);
        // Checked before it replaces anything: a bad answer must not take down a certificate that still works.
        const issuedFacts = certificateFacts(issued.certificate);
        const byName = (a: string, b: string) => a.localeCompare(b);
        if (
          !certificateMatchesKey(issued.certificate, issued.key) ||
          !isEqual(issuedFacts.names.toSorted(byName), names.toSorted(byName))
        ) {
          throw new Error('the issued certificate does not match this server’s key and names');
        }
        await this.certificates.write(identityDir, kind, issued);
        pair = { certificate: issued.certificate, key: issued.key };
        facts = { ...issuedFacts, reported: false };
        accountPinned = issued.accountPinned;
        this.reportAttempts.delete(kind);
        issuance = { failures: 0, lastAttemptAt: new Date(now).toISOString(), nextCheckAt: nextRenewalCheck(now) };
        this.logger.log(`Issued the ${kind} remote access certificate for ${names.join(', ')}`);
      } catch (error) {
        const failures = issuance.failures + 1;
        issuance = {
          ...issuance,
          failures,
          lastError: message(error),
          lastAttemptAt: new Date(now).toISOString(),
          nextAttemptAt: new Date(now + retryDelayMs(failures)).toISOString(),
        };
        this.logger.warn(
          `The ${kind} remote access certificate could not be issued (attempt ${failures}): ${message(error)}`,
        );
        if (!input.local) {
          await this.notifyCertificateProblem(kind, facts, issuance);
        }
      }
    }

    // the Certificate Transparency baseline: every certificate obtained is reported, once
    const lastReport = this.reportAttempts.get(kind);
    if (!input.local && facts && !facts.reported && (lastReport === undefined || now - lastReport >= REPORT_RETRY_MS)) {
      this.reportAttempts.set(kind, now);
      try {
        const { document, token } = await input.cloud();
        await this.frameleafCloudRepository.requestJson(z.unknown(), {
          method: 'POST',
          url: remoteEndpoints(document).certs,
          dpop: token,
          body: certificateReport(facts),
        });
        facts = { ...facts, reported: true };
      } catch (error) {
        this.logger.warn(`The ${kind} certificate could not be reported to Frameleaf Cloud yet: ${message(error)}`);
      }
    }

    return { pair, facts, issuance, accountPinned };
  }

  /** One ACME order through Frameleaf Cloud's TXT API, with the CAA record pinned to this server's account. */
  private async issue(input: {
    names: string[];
    identityDir: string;
    enrollment: CertificateEnrollment;
    cloud: () => Promise<CertificateSession>;
    onAccount: (accountUri: string) => void;
    local?: { instanceId: string };
  }) {
    const { enrollment } = input;
    const { document, token } = await input.cloud();
    const endpoints = input.local ? localEndpoints(document) : remoteEndpoints(document);
    // the home-network routes carry no token, so every body names the instance the proof's key belongs to
    const instance = input.local ? { instanceId: input.local.instanceId } : {};
    const name = challengeRecordName(enrollment);
    let accountPinned: string | null = null;
    const directoryUrl = this.configRepository.getEnv().frameleafCloud.edge.acmeDirectoryUrl ?? LETS_ENCRYPT_DIRECTORY;

    const result = await this.certificates.issue(input.identityDir, {
      directoryUrl,
      names: input.names,
      profile: enrollment.certProfile,
      onAccount: async (accountUri) => {
        input.onAccount(accountUri);
        if (enrollment.caa.accountUri === accountUri || !ACME_ACCOUNT_URI.test(accountUri)) {
          return;
        }
        // the label's CAA names this server's ACME account, so no other account can be issued for it
        await this.frameleafCloudRepository.requestJson(z.unknown(), {
          method: 'PUT',
          url: endpoints.caa,
          dpop: token,
          body: { ...instance, accountUri },
        });
        accountPinned = accountUri;
      },
      setChallenge: async (value) => {
        const answer = await this.frameleafCloudRepository.requestJson(dnsTxtPutResponseSchema, {
          method: 'PUT',
          url: endpoints.dnsTxt,
          dpop: token,
          body: { ...instance, name, value },
          timeoutMs: DNS_TXT_TIMEOUT_MS,
        });
        if (!answer.propagated) {
          await this.wait(PROPAGATION_WAIT_MS);
        }
      },
      removeChallenge: async (value) => {
        await this.frameleafCloudRepository.requestJson(z.unknown(), {
          method: 'DELETE',
          url: endpoints.dnsTxt,
          dpop: token,
          body: { ...instance, name, value },
        });
      },
    });
    return { ...result, accountPinned };
  }

  /**
   * Tell administrators once a day while a certificate keeps failing. The current certificate keeps
   * serving until it expires; the cloud never serves one in its place.
   */
  private async notifyCertificateProblem(
    kind: EdgeCertificateKind,
    facts: FrameleafEdgeCertificate | null,
    issuance: FrameleafEdgeIssuance,
  ) {
    const which = {
      wildcard: 'this server’s Frameleaf address',
      custom: 'your custom domain',
      name: 'this server’s name on frameleaf.net',
    }[kind];
    // the notice template for each kind of certificate
    const template = ({ wildcard: 'address', custom: 'domain', name: 'name' } as const)[kind];
    const expires = facts ? ` The current certificate works until ${facts.notAfter.slice(0, 10)}.` : '';
    const args = { error: String(issuance.lastError), nextAttemptAt: String(issuance.nextAttemptAt) };
    try {
      await this.notifyAdmins({
        title: 'Remote access certificate could not be renewed',
        description:
          `The certificate for ${which} could not be issued (${issuance.lastError}). ` +
          `It is retried automatically, next at ${issuance.nextAttemptAt}.${expires}`,
        systemTemplate: facts
          ? {
              version: 1,
              key: `edge-certificate-${template}-expiring` as const,
              args: { ...args, until: facts.notAfter.slice(0, 10) },
            }
          : { version: 1, key: `edge-certificate-${template}` as const, args },
        dedupeKey: `${CERTIFICATE_NOTICE_KEY}:${kind}`,
      });
    } catch (error) {
      this.logger.warn(`Could not notify administrators: ${message(error)}`);
    }
  }

  /** The same deduplicated system notice the API sends (`NotificationService.notifyAdmins`), without the live push. */
  private async notifyAdmins(notice: {
    title: string;
    description: string;
    systemTemplate: SystemNotificationTemplate;
    dedupeKey: string;
  }) {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    for (const admin of await this.userRepository.getAdmins()) {
      if (await this.notificationRepository.findRecentByDedupeKey(admin.id, notice.dedupeKey, since)) {
        continue;
      }
      const { title, body } = await localNotificationText(this.userRepository, admin.id, notice.systemTemplate, {
        title: notice.title,
        body: notice.description,
      });
      await this.notificationRepository.create({
        userId: admin.id,
        type: NotificationType.SystemMessage,
        level: NotificationLevel.Warning,
        title,
        description: body,
        data: { dedupeKey: notice.dedupeKey },
      });
    }
  }

  // ------------------------------------------------------------------ state

  /** Whether this worker runs in a container (Docker, Podman). Specs replace it. */
  inContainer = inContainer;

  /** Whether the listener takes IPv6 connections: bound to `::` or an IPv6 address. */
  private ipv6Listening() {
    const { bind } = this.configRepository.getEnv().frameleafCloud.edge;
    return bind === '::' || isIP(bind) === 6;
  }

  private listenPort() {
    return this.configRepository.getEnv().frameleafCloud.edge.port;
  }

  /**
   * The addresses LAN candidates are built from: `FRAMELEAF_LOCAL_URL`'s address when it is one (the
   * address the home network knows this server by, behind Docker's bridge network too), else this
   * host's own interfaces.
   */
  private addresses(): { lanAddresses: string[]; ipv6Addresses: string[] } {
    const interfaces = Object.entries(networkInterfaces()).flatMap(([name, entries]) =>
      (entries ?? []).map(({ address, family, internal }) => ({ name, address, family, internal })),
    );
    return hostAddresses({
      localUrl: this.configRepository.getEnv().frameleafCloud.localUrl,
      inContainer: this.inContainer(),
      interfaces,
      defaultInterfaces: this.defaultInterfaces(),
    });
  }

  /** The interfaces the default routes use (Linux `/proc/net/route` and `ipv6_route`). Specs replace it. */
  defaultInterfaces = defaultRouteInterfaces;

  /** Write the state when it changed, or at least every 20 seconds, so the API sees the edge worker is alive. */
  private async writeState(state: Omit<FrameleafRemoteAccess, 'updatedAt'>, now: number) {
    const unchanged = this.lastWritten && isEqual(this.lastWritten.state, state);
    if (this.stopped || (unchanged && now - this.lastWritten!.at < STATE_REFRESH_MS)) {
      return;
    }
    await this.systemMetadataRepository.set(SystemMetadataKey.FrameleafRemoteAccess, {
      ...state,
      updatedAt: new Date(now).toISOString(),
    });
    this.lastWritten = { state, at: now };
  }
}
