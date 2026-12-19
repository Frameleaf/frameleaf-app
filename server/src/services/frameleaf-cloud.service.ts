import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { isEqual } from 'lodash-es';
import { createHash, randomUUID } from 'node:crypto';
import { arch, platform } from 'node:os';
import z from 'zod';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { FrameleafCloudTopic } from 'src/repositories/websocket.repository.js';
import type {
  FrameleafCloudLink,
  FrameleafCloudPermissions,
  FrameleafInstanceIdentity,
  FrameleafLicenseStore,
} from 'src/types.js';
import type { SystemNotificationTemplate } from 'src/utils/notification-locale.js';
import { serverVersion } from 'src/constants.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import {
  CloudAccountConsentsResponseDto,
  type CloudAccountLinkRequest,
  CloudAccountLinkResponseDto,
  CloudAccountLinkVerifyDto,
  CloudPermissionsUpdateDto,
  CloudRemoteAccessUpdateDto,
  CloudSignInPeopleResponseDto,
  CloudSignInUpdateDto,
  CloudStatusResponseDto,
} from 'src/dtos/frameleaf-cloud.dto.js';
import {
  FrameleafSetupErrorCode,
  FrameleafSetupLinkDto,
  FrameleafSetupLinkResponseDto,
} from 'src/dtos/frameleaf-server-setup.dto.js';
import { readBuddyRecovery } from 'src/edge/buddy-recovery.js';
import { emailText } from 'src/emails/components/email-locale.js';
import {
  AdminAuditAction,
  DatabaseLock,
  FrameleafWorker,
  JobName,
  JobStatus,
  MlDestinationKind,
  NotificationLevel,
  NotificationType,
  PushEventType,
  QueueName,
  SystemMetadataKey,
} from 'src/enum.js';
import { jobFailed } from 'src/queue/context.js';
import { EmailTemplate } from 'src/repositories/email.repository.js';
import { FrameleafCloudPublicCall } from 'src/repositories/frameleaf-cloud.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { frameleafBackchannelLogout } from 'src/utils/frameleaf-backchannel-logout.js';
import {
  CLONE_SUSPECTED_NOTICE,
  clearMlSuspension,
  identityDirectory,
  loadInstanceIdentity,
  loadInstanceIdentityLocked,
  readMlSuspension,
  recordMlSuspension,
} from 'src/utils/frameleaf-cloud-gateway.js';
import {
  type BackupPlanNotice,
  type BackupPlanSignal,
  CloudCommand,
  CloudCommandType,
  DEVICE_CODE_GRANT,
  type DataRegion,
  FRAMELEAF_LINK_CLIENT_ID,
  HEARTBEAT_FAILURE_NOTICE_THRESHOLD,
  HEARTBEAT_FIELDS,
  HeartbeatResponse,
  InstanceRegistration,
  KEY_RETIRE_HOURS,
  LINK_REFUSAL_MESSAGES,
  type PasswordLinkAnswer,
  SLOW_DOWN_SECONDS,
  accountLabelOf,
  attemptsLeftOf,
  backupPlanNotices,
  buildHeartbeat,
  commandPermission,
  deviceAuthorizationSchema,
  forgetClearedPlanFull,
  heartbeatResponseSchema,
  instanceRegistrationSchema,
  instanceServicesSchema,
  isDataRegion,
  keyNonceSchema,
  linkEndpoints,
  linkRefusalOf,
  linkTokenSchema,
  nextHeartbeatDelay,
  passwordLinkAnswerSchema,
  passwordLinkRefusalOf,
  permissionsOf,
  readBackupPlan,
  regionMismatchOf,
  rememberNotices,
  signUpConsentsSchema,
} from 'src/utils/frameleaf-cloud-link.js';
import {
  type HeartbeatSettings,
  cloudBackupSettingsOf,
  cloudMlSettingsOf,
  licenseStateOf,
  remoteAccessSettingsOf,
} from 'src/utils/frameleaf-cloud-settings.js';
import {
  CloudErrorCode,
  FrameleafCloudError,
  FrameleafDiscoveryDocument,
  accountServerUrl,
  cloudAddressProblem,
  cloudErrorCode,
  pausedException,
  pausedMessageOf,
  storeAddress,
} from 'src/utils/frameleaf-cloud.js';
import { BoundTokenRefusedError, USE_DPOP_NONCE } from 'src/utils/frameleaf-dpop.js';
import { homeConnectionCandidates } from 'src/utils/frameleaf-lan-discovery.js';
import { acceptPublishedPricing } from 'src/utils/frameleaf-license.js';
import {
  MAX_CANDIDATES,
  type RemoteHostname,
  edgeStateCurrent,
  heartbeatEndpoints,
  hostnameProblem,
  hostnameStatus,
  remoteEndpoints,
  remoteHostnameListSchema,
} from 'src/utils/frameleaf-remote-access.js';
import { type SetupClient, setupRefusal, whileClaimable } from 'src/utils/frameleaf-setup-gate.js';
import { handlePromiseError } from 'src/utils/misc.js';
import { localeOf } from 'src/utils/preferences.js';

/** FL-292: the single-use link token the Frameleaf app hands a new server (as FRAMELEAF_LINK_TOKEN takes). */
/** FL-708: the only hosts a password link may reach over plain HTTP (a cloud on this machine, in tests). */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** FL-708: a password link that was not refused. */
const NO_ACCOUNT_LINK_REFUSAL = {
  refusal: null,
  message: null,
  attemptsLeft: null,
  retryAfterSeconds: null,
  accountRegion: null,
};

const SETUP_LINK_TOKEN = /^fll_[A-Za-z0-9_-]{8,512}$/;

/**
 * Capabilities this build announces when it registers (instance contract step 4). `dpop` (FC-50,
 * CLD-201): every call this server makes to Frameleaf Cloud carries a DPoP proof by its instance key
 * (`FrameleafCloudRepository` refuses to send any other call except the named public ones), so the
 * cloud may refuse this server any unbound token, at the token endpoint, on api. and on ml.<region>.
 */
export const INSTANCE_CAPABILITIES: readonly string[] = [
  'heartbeat',
  'commands',
  'license',
  'oidc',
  'dpop',
  // FC-61: this server runs the `entitlements.refresh` command, which the cloud sends only when listed
  'entitlements.refresh',
  // FL-301 (FC-91): this server reads the heartbeat's `backupPlan` and pushes it to the owner's devices
  'backup.plan',
  // this server ends the sessions named by the heartbeat's `logouts`, as it does a posted back-channel logout
  'oidc.logouts',
];

/**
 * CLD-201 (FC-50): whether the check-in reports `INSTANCE_CAPABILITIES`, so a server linked before it
 * declared `dpop` opts in without relinking. Frameleaf Cloud accepts the field since frameleaf-cloud
 * PR #72 and acts on `dpop` only when the check-in itself is DPoP-bound, which every check-in is
 * (`FrameleafCloudRepository` refuses an unproofed call). Sending it on every check-in is idempotent;
 * turning this off never turns enforcement off again (only a relink resets capabilities).
 */
export const HEARTBEAT_REPORTS_CAPABILITIES: boolean = true;

type RemoteHostnameFailureState = Extract<RemoteHostname['state'], 'failing' | 'failed' | 'caa_blocked'>;

const HOSTNAME_FAILURE_STATES = new Set<RemoteHostnameFailureState>(['failing', 'failed', 'caa_blocked']);
const isHostnameFailureState = (state: RemoteHostname['state']): state is RemoteHostnameFailureState =>
  HOSTNAME_FAILURE_STATES.has(state as RemoteHostnameFailureState);

/** FL-175: the least time between two recovery rotations after a damaged key (the cloud allows 3 an hour). */
const KEY_RECOVERY_RETRY_MS = 20 * 60 * 1000;
/** FL-175: why the link ended when the previous key's window closed during a recovery. */
const KEY_EXPIRED_REASON = 'This server’s identity key could not be replaced before its previous key expired.';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** The longest `detail` a command acknowledgement may carry (Frameleaf Cloud answers 422 to a longer one). */
const COMMAND_ACK_DETAIL_MAX = 2000;

const emptyLink = (cloudUrl: string, previous?: FrameleafCloudLink | null): FrameleafCloudLink => ({
  status: 'unlinked',
  cloudUrl,
  permissions: permissionsOf(previous),
  usedLinkTokens: previous?.usedLinkTokens,
});

/** Fields that identify an authority or unfinished linking attempt, excluding contact and preference updates. */
const linkAttempt = (link: FrameleafCloudLink | null | undefined) =>
  link
    ? {
        status: link.status,
        cloudUrl: link.cloudUrl,
        instanceId: link.instanceId,
        accountId: link.accountId,
        linkedAt: link.linkedAt,
        oidc: link.oidc,
        deviceCode: link.pending?.deviceCode,
        heldToken: link.heldLink?.linkToken,
        usedLinkTokens: link.usedLinkTokens,
        pendingLinkToken: link.pendingLinkToken?.hash,
      }
    : null;

/** FL-433: `link` with `hash` recorded as the link token about to be sent (nothing is spent yet). */
const sendingLinkToken = (link: FrameleafCloudLink, hash: string): FrameleafCloudLink => ({
  ...link,
  pendingLinkToken: { hash, startedAt: new Date().toISOString() },
});

/** FL-433: `link` with `hash` spent: Frameleaf Cloud accepted the token, or refused it as used. */
const spendLinkToken = (link: FrameleafCloudLink, hash: string): FrameleafCloudLink => ({
  ...link,
  pendingLinkToken: undefined,
  usedLinkTokens: [...(link.usedLinkTokens ?? []).filter((used) => used !== hash), hash].slice(-20),
});

/**
 * FL-433: Frameleaf Cloud refused the link token itself (401 `invalid_token`: unknown, expired, revoked or used), the
 * only answer that spends it on this side. A refused DPoP proof or key is about the key, not the token.
 */
const linkTokenRefused = (error: unknown) =>
  error instanceof FrameleafCloudError &&
  error.status === 401 &&
  !['invalid_dpop_proof', 'use_dpop_nonce', CloudErrorCode.KeyRetired].includes(cloudErrorCode(error) ?? '');

/**
 * FL-433: Frameleaf Cloud answered the registration without linking (a refusal), so an unanswered earlier attempt is
 * ruled out. No answer, a server error, or a failure after it answered leave the attempt open.
 */
const linkAnswered = (error: unknown) =>
  !!pausedMessageOf(error) ||
  (error instanceof FrameleafCloudError && error.status !== null && error.status >= 400 && error.status < 500);

/** Tries at one logout a check-in carries before it is given up (see `applyCloudLogouts`). */
const LOGOUT_ATTEMPTS = 3;

/**
 * Linking this server to a Frameleaf account (FL-155, CLD-002; FL-154 status).
 *
 * - Nothing is contacted until an administrator starts linking, or `FRAMELEAF_LINK_TOKEN` is set.
 *   An unset `FRAMELEAF_CLOUD_URL` means "not configured"; no default host is ever used.
 * - The device code and link token are never returned or kept after use; no cloud secret is stored.
 *   The one exception (FC-18): an approved link token the cloud refused with `region-mismatch` was not
 *   spent, so it is kept (never returned) until the administrator links in the account's region or cancels.
 * - The heartbeat sends exactly `HEARTBEAT_FIELDS`; cloud commands run only when the matching
 *   instance-side toggle allows them, and no command or revoke deletes local data.
 * - Unlink and cloud-side revoke clear the link and switch cloud-connected features off.
 */
@Injectable()
export class FrameleafCloudService extends BaseService {
  // ------------------------------------------------------------------ status (FL-154)

  async getStatus(): Promise<CloudStatusResponseDto> {
    const cloudUrl = this.configRepository.getEnv().frameleafCloud.url;
    const identity = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafInstance);
    const stored = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudLink);
    // a link made against another FRAMELEAF_CLOUD_URL does not count here
    const link = cloudUrl && stored?.cloudUrl === cloudUrl ? stored : null;
    const config = await this.getConfig({ withCache: false });
    // FL-185: an ML token refused with clone_suspected counts too, before any check-in reports it
    const mlSuspended =
      !!cloudUrl && !!link?.instanceId && !!(await readMlSuspension(this.gatewayDeps(), cloudUrl, link.instanceId));
    return {
      ...this.mapStatus(cloudUrl, identity, link, mlSuspended),
      // FL-165: the remote access switch (Settings › Frameleaf Cloud › Remote access)
      remoteAccessEnabled: link?.status === 'linked' && !!config.frameleafCloud.remoteAccess?.enabled,
      signInLinkedAccounts: await this.frameleafAccountRepository.countLinks(),
      signInShowOnLocalLogin: !!config.frameleafCloud.signIn?.showOnLocalLogin,
      signInButtonText: config.frameleafCloud.signIn?.buttonText ?? '',
      signInInvitedStorageQuota: config.frameleafCloud.signIn?.invitedStorageQuota ?? null,
      allowOriginalsOverRelay: !!config.frameleafCloud.remoteAccess?.allowOriginalsOverRelay,
      allowPasswordOverRelay: !!config.frameleafCloud.remoteAccess?.allowPasswordOverRelay,
    };
  }

  private mapStatus(
    cloudUrl: string | null,
    identity: FrameleafInstanceIdentity | null,
    link: FrameleafCloudLink | null,
    mlSuspended = false,
  ): Omit<
    CloudStatusResponseDto,
    | 'signInLinkedAccounts'
    | 'signInShowOnLocalLogin'
    | 'signInButtonText'
    | 'signInInvitedStorageQuota'
    | 'allowOriginalsOverRelay'
    | 'allowPasswordOverRelay'
  > {
    const linked = link?.status === 'linked';
    return {
      state: cloudUrl ? (link?.status ?? 'unlinked') : 'not-configured',
      configured: !!cloudUrl,
      cloudHost: cloudUrl ? new URL(cloudUrl).host : null,
      instanceId: link?.instanceId ?? identity?.instanceId ?? null,
      keyFingerprint: identity?.kid ?? null,
      account: linked ? { id: link.accountId ?? null, label: link.accountLabel ?? null } : null,
      dataRegion: linked ? (link.dataRegion ?? null) : null,
      linkedAt: linked ? (link.linkedAt ?? null) : null,
      lastContactAt: linked ? (link.lastContactAt ?? null) : null,
      pending: link?.status === 'pending' && link.pending ? this.mapPending(link.pending) : null,
      linkResult: link?.status === 'pending' ? 'pending' : (link?.lastLinkResult ?? null),
      linkRefusal: link?.status === 'unlinked' ? (link.lastLinkRefusal ?? null) : null,
      regionMismatch: this.mapRegionMismatch(link),
      permissions: permissionsOf(link),
      revoked: link?.status === 'revoked' ? (link.revoked ?? null) : null,
      lastError: link?.lastError ?? null,
      heartbeatFields: [...HEARTBEAT_FIELDS],
      heartbeatFailures: link?.heartbeat?.failures ?? 0,
      cloneSuspected: !!link?.heartbeat?.cloneSuspected || mlSuspended,
      relinkRequested: !!link?.heartbeat?.relinkRequested,
      linkTokenConfigured: !!this.configRepository.getEnv().frameleafCloud.linkToken,
      remoteAccessEnabled: linked && !!link.desired?.remoteAccess,
      // "Manage on frameleaf.cloud": the account site is another origin than the API (never contacted here)
      manageUrl: linked && cloudUrl && link.instanceId ? accountServerUrl(cloudUrl, link.store, link.instanceId) : null,
      signInClientId: linked ? (link.oidc?.clientId ?? null) : null,
      signInIssuer: linked ? (link.oidc?.issuer ?? null) : null,
    };
  }

  /** FC-18: what the region refusal said, while unlinked; the held link token itself is never returned. */
  private mapRegionMismatch(link: FrameleafCloudLink | null | undefined) {
    if (link?.status !== 'unlinked' || link.lastLinkRefusal !== 'region-mismatch') {
      return null;
    }
    const accountRegion = link.heldLink?.accountRegion ?? link.lastRegionMismatch?.accountRegion;
    if (!accountRegion) {
      return null;
    }
    return {
      accountRegion,
      requestedRegion: link.heldLink?.requestedRegion ?? link.lastRegionMismatch?.requestedRegion ?? null,
      canContinue: !!link.heldLink,
    };
  }

  private mapPending(pending: NonNullable<FrameleafCloudLink['pending']>) {
    return {
      userCode: pending.userCode,
      verificationUri: pending.verificationUri,
      verificationUriComplete: pending.verificationUriComplete,
      expiresAt: pending.expiresAt,
      intervalSeconds: pending.intervalSeconds,
    };
  }

  // ------------------------------------------------------------------ device flow (FL-155)

  /** `POST admin/cloud/link`: start an RFC 8628 device authorization. */
  async startLink(auth: AuthDto): Promise<CloudStatusResponseDto> {
    return this.databaseRepository.withLock(DatabaseLock.FrameleafHeartbeat, async () => {
      const cloudUrl = this.requireCloudUrl();
      const current = await this.readLink(cloudUrl);
      if (current?.status === 'linked') {
        throw new ConflictException('This server is already linked to a Frameleaf account. Unlink it first.');
      }

      const identity = await loadInstanceIdentity(this.gatewayDeps());
      const { name } = await this.serverIdentity();
      const authorization = await this.unavailableOnError(async () => {
        const document = await this.discover(cloudUrl);
        return this.frameleafCloudRepository.requestJson(deviceAuthorizationSchema, {
          method: 'POST',
          url: linkEndpoints(document).deviceAuthorization,
          unauthenticated: FrameleafCloudPublicCall.DeviceAuthorization,
          form: {
            client_id: FRAMELEAF_LINK_CLIENT_ID,
            instance_name: name,
            version: serverVersion.toString(),
            jkt: identity.kid,
            platform: this.platform(),
          },
        });
      });

      const now = Date.now();
      const link: FrameleafCloudLink = {
        ...emptyLink(cloudUrl, current),
        status: 'pending',
        pending: {
          deviceCode: authorization.device_code,
          userCode: authorization.user_code,
          verificationUri: authorization.verification_uri,
          verificationUriComplete: authorization.verification_uri_complete,
          expiresAt: new Date(now + authorization.expires_in * 1000).toISOString(),
          intervalSeconds: authorization.interval,
          nextPollAt: new Date(now + authorization.interval * 1000).toISOString(),
          startedBy: auth.user.id,
        },
      };
      if (!(await this.saveLink(link, 'link', { expected: current }))) {
        throw new ConflictException('The Frameleaf Cloud link changed. Try again.');
      }
      return this.getStatus();
    });
  }

  /**
   * `GET admin/cloud/link`: the link state. While a code is pending, asks the cloud whether it was
   * approved, no more often than the interval it set (raised by every `slow_down`).
   */
  async getLink(): Promise<CloudStatusResponseDto> {
    const cloudUrl = this.configRepository.getEnv().frameleafCloud.url;
    if (cloudUrl) {
      await this.databaseRepository.withLock(DatabaseLock.FrameleafHeartbeat, async () => {
        const link = await this.readLink(cloudUrl);
        if (link?.status === 'pending' && link.pending) {
          await this.pollSafely(cloudUrl, link);
        }
      });
    }
    return this.getStatus();
  }

  /** Poll once; a failure is shown on the page as the last error instead of failing the read. */
  private async pollSafely(cloudUrl: string, link: FrameleafCloudLink) {
    try {
      await this.pollDeviceCode(cloudUrl, link);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Frameleaf Cloud link check failed: ${message}`);
      const current = await this.readLink(cloudUrl);
      if (current?.status === 'pending' && current.pending && current.pending.deviceCode === link.pending?.deviceCode) {
        const approved = error instanceof FrameleafCloudError;
        // FC-62: new links are paused. The approved code is spent, so the link ends with the cloud's own
        // message; the administrator links again once it lifts
        const paused = pausedMessageOf(error);
        await this.saveLink(
          approved && paused
            ? { ...emptyLink(cloudUrl, current), lastError: paused }
            : approved && error.status !== null && error.status < 500
              ? {
                  ...emptyLink(cloudUrl, current),
                  lastError: `Linking did not finish: ${message}`,
                  lastLinkRefusal: linkRefusalOf(error) ?? undefined,
                }
              : {
                  ...current,
                  lastError: message,
                  pending: this.afterFailedCheck(current.pending, approved ? error.status : null),
                },
          'link',
          { expected: link },
        );
      }
    }
  }

  /**
   * The next check after one that failed. RFC 8628 section 3.5: a check that got no answer at all (a
   * timeout, a refused connection) waits longer from then on, as `slow_down` does; a 5xx keeps the interval.
   */
  private afterFailedCheck(pending: NonNullable<FrameleafCloudLink['pending']>, status: number | null) {
    const intervalSeconds = status === null ? pending.intervalSeconds + SLOW_DOWN_SECONDS : pending.intervalSeconds;
    return { ...pending, intervalSeconds, nextPollAt: this.after(Date.now(), intervalSeconds) };
  }

  /** A cloud failure while an administrator waits becomes a 503 with the cloud's plain message. */
  private async unavailableOnError<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      // FC-62: staff paused this for now; the cloud's own words say so
      const paused = pausedException(error);
      if (paused) {
        throw paused;
      }
      if (error instanceof FrameleafCloudError) {
        throw new ServiceUnavailableException(`Frameleaf Cloud did not complete the request: ${error.message}`);
      }
      throw error;
    }
  }

  /** `DELETE admin/cloud/link/pending`: give up on a code that is waiting for approval. */
  async cancelLink(): Promise<CloudStatusResponseDto> {
    const cloudUrl = this.requireCloudUrl();
    const link = await this.readLink(cloudUrl);
    if (link?.status === 'pending' || link?.heldLink) {
      // FC-18: cancelling also drops a link token held after a region refusal
      await this.saveLink(emptyLink(cloudUrl, link), 'link', { expected: link });
    }
    return this.getStatus();
  }

  /**
   * FC-18: `POST admin/cloud/link/continue`. Frameleaf Cloud refused the approved link with 409
   * `region-mismatch` and kept the link token usable; link again with that token in the account's own
   * region, so the administrator needs no new code. Another refusal is shown like any link refusal.
   */
  async continueLink(auth: AuthDto): Promise<CloudStatusResponseDto> {
    return this.databaseRepository.withLock(DatabaseLock.FrameleafHeartbeat, async () => {
      const cloudUrl = this.requireCloudUrl();
      const link = await this.readLink(cloudUrl);
      const held = link?.heldLink;
      if (!link || link.status !== 'unlinked' || !held) {
        throw new BadRequestException('There is no refused link to continue. Start linking again.');
      }
      const dataRegion = isDataRegion(held.accountRegion) ? held.accountRegion : undefined;
      try {
        await this.completeLink(
          cloudUrl,
          { linkToken: held.linkToken, actorId: auth.user.id },
          { dataRegion, expected: link },
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(`Frameleaf Cloud did not link this server in its account's region: ${message}`);
        const mismatch = regionMismatchOf(error);
        const current = (await this.readLink(cloudUrl)) ?? link;
        if (mismatch) {
          await this.holdRegionMismatch(cloudUrl, link, held.linkToken, held.startedBy, mismatch);
        } else if (error instanceof FrameleafCloudError && (error.status === null || error.status >= 500)) {
          // not answered, or paused (FC-62): the token was not spent, so it stays held for another try
          await this.saveLink({ ...current, lastError: pausedMessageOf(error) ?? message }, 'link', { expected: link });
        } else {
          await this.saveLink(
            {
              ...emptyLink(cloudUrl, current),
              lastError: `Linking did not finish: ${message}`,
              lastLinkRefusal: linkRefusalOf(error) ?? undefined,
            },
            'link',
            { expected: link },
          );
        }
        const paused = pausedException(error);
        if (paused) {
          throw paused;
        }
        throw new ServiceUnavailableException(`Frameleaf Cloud did not complete the request: ${message}`);
      }
      return this.getStatus();
    });
  }

  /**
   * FC-18: keep an approved link token Frameleaf Cloud refused with `region-mismatch` (it wrote nothing
   * and did not spend the token), with the cloud's message naming both regions.
   */
  private async holdRegionMismatch(
    cloudUrl: string,
    current: FrameleafCloudLink,
    linkToken: string,
    startedBy: string | undefined,
    mismatch: NonNullable<ReturnType<typeof regionMismatchOf>>,
  ) {
    this.logger.warn(`Frameleaf Cloud refused the link: ${mismatch.message}`);
    await this.saveLink(
      {
        ...emptyLink(cloudUrl, current),
        lastError: mismatch.message,
        lastLinkRefusal: 'region-mismatch',
        heldLink: {
          linkToken,
          accountRegion: mismatch.accountRegion,
          requestedRegion: mismatch.requestedRegion,
          startedBy,
        },
      },
      'link',
      { expected: current },
    );
  }

  /**
   * FL-292: the administrator who linked this server (from the web or the Frameleaf app) is
   * connected to the Frameleaf account that approved it (the existing Sign in with Frameleaf link),
   * so their next sign-in needs no server password. Nothing changes when either side is already
   * linked to someone else.
   */
  private async connectLinkingAdministrator(link: FrameleafCloudLink, actorId: string | undefined, email?: string) {
    const accountId = link.accountId;
    if (!actorId || !accountId) {
      return;
    }
    try {
      await this.databaseRepository.withLock(DatabaseLock.FrameleafLinkAuthority, async () => {
        const current = await this.readLink(link.cloudUrl);
        if (
          this.configRepository.getEnv().frameleafCloud.url !== link.cloudUrl ||
          current?.status !== 'linked' ||
          current.instanceId !== link.instanceId ||
          current.accountId !== accountId ||
          current.linkedAt !== link.linkedAt ||
          !isEqual(current.oidc, link.oidc)
        ) {
          return;
        }
        const [actor, existing, owner] = await Promise.all([
          this.userRepository.get(actorId, { withDeleted: false }),
          this.frameleafAccountRepository.getLinkByUser(actorId),
          this.frameleafAccountRepository.getLinkBySub(accountId),
        ]);
        // FL-790: an administrator without email is matched by nothing; they link from their own settings
        const linkEmail = (email ?? actor?.email ?? '').trim().toLowerCase();
        if (!actor?.isAdmin || existing || owner || !linkEmail) {
          return;
        }
        await this.frameleafAccountRepository.upsertLink({
          userId: actor.id,
          sub: accountId,
          email: linkEmail,
          emailVerified: true,
          role: 'admin',
          autoRegistered: false,
          // FL-235: the account that approved the link owns the server
          access: 'owner',
        });
        await this.recordAdminEvents([
          {
            userId: actor.id,
            actorId: actor.id,
            action: AdminAuditAction.FrameleafAccountLinked,
            subject: actor.name,
            detail: link.accountLabel ?? null,
          },
        ]);
        this.logger.log(`Connected ${actor.email} to the Frameleaf account that linked this server`);
      });
    } catch (error) {
      this.logger.warn(`Could not connect the linking administrator to their Frameleaf account: ${error}`);
    }
  }

  /**
   * FL-292: `POST server/setup/link`. The Frameleaf app, on the home network, with a single-use
   * link token (`fll_…`) Frameleaf Cloud minted with its account, links this new server exactly as `FRAMELEAF_LINK_TOKEN` does. The account that minted
   * the token owns the server; its first Sign in with Frameleaf creates the administrator.
   */
  async claimNewServer(dto: FrameleafSetupLinkDto, client: SetupClient): Promise<FrameleafSetupLinkResponseDto> {
    const cloudUrl = this.configRepository.getEnv().frameleafCloud.url;
    return whileClaimable(this.setupGate, client, () =>
      this.databaseRepository.withLock(DatabaseLock.FrameleafHeartbeat, async () => {
        if (!cloudUrl) {
          throw setupRefusal(FrameleafSetupErrorCode.CloudUnavailable);
        }
        if (!SETUP_LINK_TOKEN.test(dto.linkToken)) {
          throw setupRefusal(FrameleafSetupErrorCode.LinkTokenInvalid);
        }
        const current = await this.readLink(cloudUrl);
        if (current?.status === 'linked') {
          throw setupRefusal(FrameleafSetupErrorCode.AlreadyLinked);
        }
        const hash = sha256(dto.linkToken);
        if (current?.usedLinkTokens?.includes(hash)) {
          throw setupRefusal(FrameleafSetupErrorCode.LinkTokenUsed);
        }
        // FL-433: spent only with the link, or when Frameleaf Cloud refuses it as used
        const resent = current?.pendingLinkToken?.hash === hash;
        const reserved = sendingLinkToken(current ?? emptyLink(cloudUrl), hash);
        if (!(await this.saveLink(reserved, null, { expected: current }))) {
          throw setupRefusal(FrameleafSetupErrorCode.LinkFailed);
        }
        let link: FrameleafCloudLink;
        try {
          // the name the person chose: the server is linked, and shows up in the app, under it
          link = await this.completeLink(
            cloudUrl,
            { headlessToken: dto.linkToken },
            { name: dto.serverName, expected: reserved, spendsLinkToken: hash },
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.logger.warn(`The Frameleaf app's link token did not link this server: ${message}`);
          const after = (await this.readLink(cloudUrl)) ?? emptyLink(cloudUrl);
          if (linkTokenRefused(error)) {
            const lost = resent ? await this.undoUnsavedLink(cloudUrl) : null;
            const lastError = lost
              ? `Frameleaf Cloud linked this server, but the server stopped before it saved the link, and Frameleaf Cloud does not send the link again. ${lost}`
              : message;
            await this.saveLink({ ...spendLinkToken(after, hash), lastError }, 'link', { expected: reserved });
            throw lost
              ? setupRefusal(FrameleafSetupErrorCode.LinkFailed, { message: lastError })
              : setupRefusal(FrameleafSetupErrorCode.LinkTokenUsed);
          }
          if (error instanceof FrameleafCloudError && error.status === 401) {
            throw setupRefusal(FrameleafSetupErrorCode.LinkTokenUsed);
          }
          // not answered, a region mismatch or another refusal: the token may still be usable
          await this.saveLink(
            { ...(linkAnswered(error) ? { ...after, pendingLinkToken: undefined } : after), lastError: message },
            'link',
            { expected: reserved },
          );
          throw setupRefusal(FrameleafSetupErrorCode.LinkFailed, {
            message: `Frameleaf Cloud did not link this server: ${message}`,
          });
        }
        if (dto.serverName) {
          // FL-304: saved only now that the server is linked; a refused link leaves the server's name as it was
          const serverName = dto.serverName;
          const { oldConfig, newConfig } = await this.updateConfigExclusively(
            (config) => {
              config.server.name = serverName;
            },
            { source: 'frameleaf-cloud' },
          );
          await this.eventRepository.emit('ConfigUpdate', { oldConfig, newConfig });
        }
        this.logger.log(
          `This server was set up from the Frameleaf app (${client.ip}) and linked to ${link.accountLabel ?? 'a Frameleaf account'}; that account's first Sign in with Frameleaf creates the administrator`,
        );
        return { instanceId: link.instanceId as string, account: link.accountLabel ?? null };
      }),
    );
  }

  /** One poll of the device-code grant (RFC 8628 section 3.4). */
  async pollDeviceCode(cloudUrl: string, link: FrameleafCloudLink, now = Date.now()): Promise<void> {
    const pending = link.pending;
    if (!pending) {
      return;
    }
    if (Date.parse(pending.expiresAt) <= now) {
      await this.endPending(cloudUrl, link, 'expired');
      return;
    }
    if (Date.parse(pending.nextPollAt) > now) {
      return;
    }

    const document = await this.discover(cloudUrl);
    const result = await this.frameleafCloudRepository.requestOAuth(linkTokenSchema, {
      method: 'POST',
      url: linkEndpoints(document).token,
      unauthenticated: FrameleafCloudPublicCall.DeviceToken,
      form: { grant_type: DEVICE_CODE_GRANT, device_code: pending.deviceCode, client_id: FRAMELEAF_LINK_CLIENT_ID },
    });

    if (result.ok) {
      try {
        await this.completeLink(
          cloudUrl,
          { linkToken: result.data.access_token, actorId: pending.startedBy },
          { expected: link },
        );
      } catch (error) {
        // FC-18: the account keeps its data in another region; the unspent link token is kept for a retry
        const mismatch = regionMismatchOf(error);
        if (!mismatch) {
          throw error;
        }
        await this.holdRegionMismatch(cloudUrl, link, result.data.access_token, pending.startedBy, mismatch);
      }
      return;
    }

    switch (result.error) {
      // the cloud answered, so an earlier failed check (a timeout, a 5xx) is no longer shown while waiting
      case 'authorization_pending': {
        await this.saveLink(
          {
            ...link,
            lastError: undefined,
            pending: { ...pending, nextPollAt: this.after(now, pending.intervalSeconds) },
          },
          null,
          { expected: link },
        );
        return;
      }
      case 'slow_down': {
        const intervalSeconds = pending.intervalSeconds + SLOW_DOWN_SECONDS;
        await this.saveLink(
          {
            ...link,
            lastError: undefined,
            pending: { ...pending, intervalSeconds, nextPollAt: this.after(now, intervalSeconds) },
          },
          null,
          { expected: link },
        );
        return;
      }
      case 'expired_token': {
        await this.endPending(cloudUrl, link, 'expired');
        return;
      }
      case 'access_denied': {
        await this.endPending(cloudUrl, link, 'denied');
        return;
      }
      case 'invalid_grant': {
        // RFC 8628: the code can't be exchanged any more (spent by a check whose answer was lost, or revoked),
        // so polling it again until it expires only shows "waiting for approval" for nothing
        await this.saveLink(
          {
            ...emptyLink(cloudUrl, link),
            lastLinkResult: 'expired',
            lastError: 'Frameleaf Cloud no longer accepts this code. Get a new code to link this server.',
          },
          'link',
          { expected: link },
        );
        return;
      }
      default: {
        await this.saveLink(
          {
            ...link,
            lastError: `Frameleaf Cloud refused the code (${result.error})`,
            pending: { ...pending, nextPollAt: this.after(now, pending.intervalSeconds) },
          },
          'link',
          { expected: link },
        );
      }
    }
  }

  private async endPending(cloudUrl: string, link: FrameleafCloudLink, result: 'denied' | 'expired') {
    await this.saveLink({ ...emptyLink(cloudUrl, link), lastLinkResult: result }, 'link', { expected: link });
  }

  /**
   * Register this server with the link token from the device flow, or headlessly with
   * `FRAMELEAF_LINK_TOKEN` (sent as `X-Frameleaf-Link-Token`). The server names its own UUIDv7
   * `instanceId` (as-built decision #4); Frameleaf Cloud registers the Sign in with Frameleaf client
   * itself, so this server never runs dynamic client registration and sends no redirect URIs
   * (decisions #7–#9). A refusal the contract names comes back in words an administrator can act on
   * (`LINK_REFUSAL_MESSAGES`). The registration carries a DPoP proof (no `ath`) signed by the key being
   * linked, which is the key it registers (FL-178); the cloud checks it, and any nonce challenge,
   * before it consumes the link token, so the one nonce retry sends the same link token.
   */
  async completeLink(
    cloudUrl: string,
    source: { linkToken: string; actorId?: string } | { headlessToken: string },
    /**
     * FC-18: `dataRegion` is sent only when the administrator chose one; nothing in this server offers
     * that choice yet, so it is set only when linking again in the account's region after a refusal.
     * FL-304: `name` registers the server under a name that is not saved yet (setup from the app).
     */
    options: {
      dataRegion?: DataRegion;
      name?: string;
      expected?: FrameleafCloudLink | null;
      /** FL-433: the sha256 of the link token sent; it is spent in the same write that saves the link. */
      spendsLinkToken?: string;
    } = {},
  ): Promise<FrameleafCloudLink> {
    const previous = options.expected === undefined ? await this.readLink(cloudUrl) : options.expected;
    if (options.expected !== undefined && !isEqual(linkAttempt(await this.readLink(cloudUrl)), linkAttempt(previous))) {
      throw new ConflictException('The Frameleaf Cloud link changed. Try again.');
    }
    const { instanceId } = await loadInstanceIdentity(this.gatewayDeps());
    // one key for the proof and the registered public key, even if a rotation swapped it meanwhile
    const signer = this.instanceIdentityRepository.currentSigner();
    const identity = { instanceId, kid: signer.kid, publicJwk: signer.publicJwk };
    const document = await this.discover(cloudUrl);
    const endpoints = linkEndpoints(document);
    const permissions = permissionsOf(previous);
    const name = options.name ?? (await this.serverIdentity()).name;

    let registration: InstanceRegistration;
    try {
      registration = await this.frameleafCloudRepository.requestJson(instanceRegistrationSchema, {
        method: 'POST',
        url: endpoints.instances,
        dpop: { signer },
        ...('linkToken' in source
          ? { bearer: source.linkToken }
          : { headers: { 'X-Frameleaf-Link-Token': source.headlessToken } }),
        body: {
          instanceId: identity.instanceId,
          name,
          version: serverVersion.toString(),
          platform: this.platform(),
          jwk: { ...identity.publicJwk, kid: identity.kid },
          bootId: await this.bootId(),
          capabilities: INSTANCE_CAPABILITIES,
          permissions,
          ...(options.dataRegion && { dataRegion: options.dataRegion }),
        },
      });
    } catch (error) {
      const refusal = linkRefusalOf(error);
      if (refusal && error instanceof FrameleafCloudError) {
        throw new FrameleafCloudError(
          error.refusal,
          error.status,
          // FC-18: the cloud's region message names both regions, so it is shown as it is
          regionMismatchOf(error)?.message ?? LINK_REFUSAL_MESSAGES[refusal],
          error.envelope,
          error.oauth,
        );
      }
      throw error;
    }

    const actor = 'actorId' in source ? source.actorId : undefined;
    return this.saveRegistration(cloudUrl, registration, {
      document,
      previous,
      permissions,
      instanceId: identity.instanceId,
      actor,
      spendsLinkToken: options.spendsLinkToken,
    });
  }

  /**
   * Save the link a registration made (`POST /v1/instances`, or FL-708's link with an account during
   * setup), then audit it, connect the administrator who linked and tell the administrators.
   */
  private async saveRegistration(
    cloudUrl: string,
    registration: InstanceRegistration,
    context: {
      document: Awaited<ReturnType<FrameleafCloudService['discover']>>;
      previous: FrameleafCloudLink | null;
      permissions: FrameleafCloudPermissions;
      instanceId: string;
      actor?: string;
      spendsLinkToken?: string;
    },
  ): Promise<FrameleafCloudLink> {
    const { document, previous, permissions } = context;
    const { oidc } = registration;
    const problem = cloudAddressProblem(cloudUrl, 'sign-in issuer', oidc.issuer);
    if (problem) {
      throw new ServiceUnavailableException(
        `Frameleaf Cloud answered with an address this server will not use: ${problem}`,
      );
    }
    if (registration.instanceId !== context.instanceId) {
      // a cloud from before as-built decision #4 names its own id; it is the one it knows this server by
      this.logger.warn(
        `Frameleaf Cloud registered this server as ${registration.instanceId}, not as its own instance ID`,
      );
    }

    const at = new Date().toISOString();
    let link: FrameleafCloudLink = {
      status: 'linked',
      cloudUrl,
      instanceId: registration.instanceId,
      accountId: registration.owner.accountId ?? registration.owner.id,
      accountLabel: accountLabelOf(registration.owner),
      dataRegion: registration.owner.dataRegion ?? registration.owner.region,
      linkedAt: at,
      lastContactAt: at,
      lastLinkResult: 'approved',
      permissions,
      oidc: {
        issuer: oidc.issuer,
        clientId: oidc.clientId,
        scope: oidc.scope,
        roleClaim: oidc.roleClaim,
        storageLabelClaim: oidc.storageLabelClaim,
      },
      services: registration.services,
      store: storeAddress(cloudUrl, document.store) ?? undefined,
      desired: { remoteAccess: false, cloudBackup: false },
      heartbeat: {
        failures: 0,
        nextAt: this.after(Date.now(), nextHeartbeatDelay(null, Math.random, document.intervals?.heartbeatSec)),
      },
      usedLinkTokens: previous?.usedLinkTokens,
    };
    if (context.spendsLinkToken) {
      link = spendLinkToken(link, context.spendsLinkToken);
    }
    this.frameleafCloudRepository.forget();
    // Only fresh approved registration may replace the Cloud authority; background writes must
    // still belong to the currently linked generation.
    if (!(await this.saveLink(link, 'link', { replaceAuthority: true, expected: previous }))) {
      throw new ConflictException('The Frameleaf Cloud link changed. Try again.');
    }
    await this.clearKeyRecovery();
    // FL-185: a new link starts without a cloud processing suspension; the cloud says again if it holds one
    await this.forgetMlSuspension();

    const { actor } = context;
    await this.audit(AdminAuditAction.CloudLinked, link.accountLabel ?? null, actor);
    await this.connectLinkingAdministrator(link, actor, registration.owner.email);
    this.notify({
      level: NotificationLevel.Info,
      title: 'Server linked to Frameleaf',
      description: `This server is linked to ${link.accountLabel ?? 'a Frameleaf account'}. Cloud features you turn on use this link.`,
      systemTemplate: link.accountLabel
        ? { version: 1, key: 'cloud-linked', args: { account: link.accountLabel } }
        : { version: 1, key: 'cloud-linked-unnamed', args: {} },
      dedupeKey: `frameleaf-cloud:linked:${link.linkedAt}`,
    });
    return link;
  }

  // ------------------------------------------------------------------ link with an account (FL-708, FC-222)

  /**
   * FL-708: linking with a Frameleaf account's email and password is for first-run setup only. Once
   * setup is finished, linking uses the approval code (`startLink`).
   */
  private async requireFirstRunSetup() {
    const setup = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafSetup);
    if (setup?.completed === true) {
      throw new ForbiddenException(
        'Linking with a Frameleaf email and password is only for first-time setup. Link with a code instead.',
      );
    }
  }

  /** `GET admin/cloud/link/account/consents`: the statements a new Frameleaf account agrees to (FC-222). */
  async getAccountLinkConsents(): Promise<CloudAccountConsentsResponseDto> {
    await this.requireFirstRunSetup();
    const cloudUrl = this.requireCloudUrl();
    const consents = await this.unavailableOnError(async () => {
      const document = await this.discover(cloudUrl);
      return this.frameleafCloudRepository.requestJson(signUpConsentsSchema, {
        url: linkEndpoints(document).signUpConsents,
        unauthenticated: FrameleafCloudPublicCall.SignUpConsents,
      });
    });
    return {
      tos: { version: consents.tos.version, text: consents.tos.text },
      privacy: { version: consents.privacy.version, text: consents.privacy.text },
    };
  }

  /**
   * `POST admin/cloud/link/account` (FL-708, first-run setup only): create a Frameleaf account, or sign
   * in to one, with an email and password, and link this server to it straight away; no approval code.
   * The request is a DPoP proof signed by this server's key, which is the key it registers, so the
   * cloud binds the link to this server as `POST /v1/instances` does. The password is sent once and
   * never kept. A new account (and an account with an authenticator app) first answers with a code to
   * enter (`code-needed`). An account that keeps its data in the other region is refused with
   * `region-mismatch` and that region, so the administrator chooses whether to link there (`dataRegion`).
   */
  async linkWithAccount(auth: AuthDto, dto: CloudAccountLinkRequest): Promise<CloudAccountLinkResponseDto> {
    return this.databaseRepository.withLock(DatabaseLock.FrameleafHeartbeat, async () => {
      await this.requireFirstRunSetup();
      const cloudUrl = this.requireCloudUrl();
      const previous = await this.readLink(cloudUrl);
      if (previous?.status === 'linked') {
        throw new ConflictException('This server is already linked to a Frameleaf account. Unlink it first.');
      }
      try {
        const attempt = await this.passwordLinkAttempt(cloudUrl, previous);
        // FC-18: a region is sent only when the administrator chose it after a region-mismatch refusal
        const answer = await this.frameleafCloudRepository.requestJson(passwordLinkAnswerSchema, {
          method: 'POST',
          url: attempt.endpoints.passwordLink,
          dpop: { signer: attempt.signer },
          body: {
            mode: dto.mode,
            email: dto.email,
            password: dto.password,
            ...(dto.mode === 'create' && { name: dto.name, consent: dto.consent }),
            instance: { ...attempt.instance, ...(dto.dataRegion && { dataRegion: dto.dataRegion }) },
          },
        });
        return await this.passwordLinkAnswered(cloudUrl, attempt, answer, auth.user.id);
      } catch (error) {
        return this.passwordLinkRefused(error, 'start');
      }
    });
  }

  /** `POST admin/cloud/link/account/verify`: the code a password link asked for (FL-708, FC-222). */
  async verifyAccountLink(auth: AuthDto, dto: CloudAccountLinkVerifyDto): Promise<CloudAccountLinkResponseDto> {
    return this.databaseRepository.withLock(DatabaseLock.FrameleafHeartbeat, async () => {
      await this.requireFirstRunSetup();
      const cloudUrl = this.requireCloudUrl();
      const previous = await this.readLink(cloudUrl);
      if (previous?.status === 'linked') {
        throw new ConflictException('This server is already linked to a Frameleaf account. Unlink it first.');
      }
      try {
        // the cloud only accepts the code from the key that started (FC-222)
        const attempt = await this.passwordLinkAttempt(cloudUrl, previous);
        const answer = await this.frameleafCloudRepository.requestJson(passwordLinkAnswerSchema, {
          method: 'POST',
          url: attempt.endpoints.passwordLinkVerify(dto.challengeId),
          dpop: { signer: attempt.signer },
          body: { code: dto.code },
        });
        return await this.passwordLinkAnswered(cloudUrl, attempt, answer, auth.user.id);
      } catch (error) {
        return this.passwordLinkRefused(error, 'verify');
      }
    });
  }

  /** What a password link sends and signs with: this server's key, registered as it is in `completeLink`. */
  private async passwordLinkAttempt(cloudUrl: string, previous: FrameleafCloudLink | null) {
    const { instanceId } = await loadInstanceIdentity(this.gatewayDeps());
    const signer = this.instanceIdentityRepository.currentSigner();
    const document = await this.discover(cloudUrl);
    const endpoints = linkEndpoints(document);
    // a password (and its code) only ever travels over HTTPS; plain HTTP only to this machine (tests)
    const issuer = new URL(endpoints.passwordLink);
    if (issuer.protocol !== 'https:' && !LOOPBACK_HOSTS.has(issuer.hostname)) {
      throw new ServiceUnavailableException(
        'Frameleaf Cloud is not reached over HTTPS here, so no password is sent. Link with a code instead.',
      );
    }
    const permissions = permissionsOf(previous);
    return {
      signer,
      document,
      previous,
      permissions,
      instanceId,
      endpoints,
      instance: {
        instanceId,
        name: (await this.serverIdentity()).name,
        version: serverVersion.toString(),
        platform: this.platform(),
        jwk: { ...signer.publicJwk, kid: signer.kid },
        bootId: await this.bootId(),
        capabilities: INSTANCE_CAPABILITIES,
        permissions,
      },
    };
  }

  private async passwordLinkAnswered(
    cloudUrl: string,
    attempt: Awaited<ReturnType<FrameleafCloudService['passwordLinkAttempt']>>,
    answer: PasswordLinkAnswer,
    actor: string,
  ): Promise<CloudAccountLinkResponseDto> {
    if ('challengeId' in answer) {
      return {
        ...NO_ACCOUNT_LINK_REFUSAL,
        outcome: 'code-needed',
        challenge: {
          challengeId: answer.challengeId,
          kind: answer.kind,
          expiresAt: this.after(Date.now(), answer.expiresIn),
        },
        status: await this.getStatus(),
      };
    }
    this.frameleafCloudRepository.forget();
    await this.saveRegistration(cloudUrl, answer, { ...attempt, actor });
    return { ...NO_ACCOUNT_LINK_REFUSAL, outcome: 'linked', challenge: null, status: await this.getStatus() };
  }

  /** A refused password link, in words the setup screen shows; this server's link is unchanged. */
  private async passwordLinkRefused(error: unknown, step: 'start' | 'verify'): Promise<CloudAccountLinkResponseDto> {
    if (!(error instanceof FrameleafCloudError)) {
      // ours, not the cloud's (a link that changed meanwhile): shown as it is
      throw error;
    }
    const refusal = passwordLinkRefusalOf(error, step);
    this.logger.warn(`Frameleaf Cloud did not link with the account (${refusal}): ${error.message}`);
    return {
      outcome: 'refused',
      challenge: null,
      refusal,
      message: error.envelope?.message || null,
      attemptsLeft: attemptsLeftOf(error),
      retryAfterSeconds: error.retryAfterSeconds,
      accountRegion: regionMismatchOf(error)?.accountRegion ?? null,
      status: await this.getStatus(),
    };
  }

  /** `DELETE admin/cloud/link`: unlink from this side. Local data is never touched. */
  async unlink(auth: AuthDto): Promise<CloudStatusResponseDto> {
    return this.databaseRepository.withLock(DatabaseLock.FrameleafHeartbeat, async () => {
      const cloudUrl = this.requireCloudUrl();
      const link = await this.readLink(cloudUrl);
      if (!link || (link.status !== 'linked' && link.status !== 'revoked')) {
        throw new BadRequestException('This server is not linked');
      }
      if (link.status === 'linked' && link.instanceId) {
        // tell the cloud when it is reachable; the local unlink happens either way
        try {
          const { document, token } = await this.apiToken(cloudUrl, link);
          await this.frameleafCloudRepository.requestJson(z.unknown(), {
            method: 'DELETE',
            url: linkEndpoints(document).instance,
            dpop: token,
          });
        } catch (error) {
          this.logger.warn(`Frameleaf Cloud was not told about the unlink: ${error}`);
        }
      }
      await this.clearLink(cloudUrl, link, 'unlinked');
      await this.clearKeyRecovery();
      await this.audit(AdminAuditAction.CloudUnlinked, link.accountLabel ?? null, auth.user.id);
      this.notify({
        level: NotificationLevel.Info,
        title: 'Server unlinked from Frameleaf',
        description: 'Cloud features on this server stopped. Local photos, accounts and sign-in are unchanged.',
        systemTemplate: { version: 1, key: 'cloud-unlinked', args: {} },
        dedupeKey: `frameleaf-cloud:unlinked:${Date.now()}`,
      });
      return this.getStatus();
    });
  }

  /** `PUT admin/cloud/permissions`: what Frameleaf Cloud may ask this server to do. */
  async updatePermissions(auth: AuthDto, dto: CloudPermissionsUpdateDto): Promise<CloudStatusResponseDto> {
    return this.databaseRepository.withLock(DatabaseLock.FrameleafHeartbeat, async () => {
      const cloudUrl = this.requireCloudUrl();
      const permissions = await this.databaseRepository.withLock(DatabaseLock.FrameleafLinkAuthority, async () => {
        const link = (await this.readLink(cloudUrl)) ?? emptyLink(cloudUrl);
        const permissions: FrameleafCloudPermissions = { ...permissionsOf(link), ...dto };
        await this.systemMetadataRepository.set(SystemMetadataKey.FrameleafCloudLink, { ...link, permissions });
        return permissions;
      });
      await this.broadcast('link');
      const on = Object.entries(permissions)
        .filter(([, value]) => value)
        .map(([key]) => key)
        .join(',');
      await this.audit(AdminAuditAction.CloudPermissionsChanged, on || 'none', auth.user.id);
      return this.getStatus();
    });
  }

  /**
   * `PUT admin/cloud/sign-in` (FL-158): whether Sign in with Frameleaf is also offered at home, and its
   * button text. Remote access always requires it; this only adds the button to the local login
   * page, once linked.
   */
  async updateSignIn(auth: AuthDto, dto: CloudSignInUpdateDto): Promise<CloudStatusResponseDto> {
    return this.databaseRepository.withLock(DatabaseLock.FrameleafHeartbeat, async () => {
      const cloudUrl = this.requireCloudUrl();
      const link = await this.readLink(cloudUrl);
      if (dto.showOnLocalLogin !== undefined && link?.status !== 'linked') {
        throw new BadRequestException('Link this server first.');
      }
      const { oldConfig, newConfig } = await this.updateConfigExclusively(
        (config) => {
          config.frameleafCloud.signIn = {
            ...config.frameleafCloud.signIn,
            ...(dto.showOnLocalLogin !== undefined && { showOnLocalLogin: dto.showOnLocalLogin }),
            ...(dto.buttonText !== undefined && { buttonText: dto.buttonText }),
            ...(dto.invitedStorageQuota !== undefined && { invitedStorageQuota: dto.invitedStorageQuota }),
          };
        },
        { source: 'frameleaf-cloud', auth },
      );
      await this.eventRepository.emit('ConfigUpdate', { oldConfig, newConfig });
      this.logger.log(`Sign in with Frameleaf settings changed by ${auth.user.id}`);
      return this.getStatus();
    });
  }

  /**
   * `GET admin/cloud/sign-in/people` (FL-541): who here has linked a Frameleaf account, by name, those
   * not linked first, and whether a reminder can be emailed.
   */
  async getSignInPeople(): Promise<CloudSignInPeopleResponseDto> {
    const [users, links, base] = await Promise.all([
      this.userRepository.getList({ withDeleted: false }),
      this.frameleafAccountRepository.listLinks(),
      this.reminderBase(),
    ]);
    const linkedEmail = new Map(links.map((link) => [link.userId, link.email]));
    const people = users
      .map((user) => ({
        id: user.id,
        name: user.name,
        email: user.email,
        linked: linkedEmail.has(user.id),
        frameleafEmail: linkedEmail.get(user.id) ?? null,
      }))
      .sort((a, b) => Number(a.linked) - Number(b.linked) || a.name.localeCompare(b.name));
    return { people, canRemind: !!base };
  }

  /**
   * `POST admin/cloud/sign-in/people/:id/remind` (FL-541): email someone who has not linked a link to
   * their own sign-in settings, where they link their Frameleaf account. Nothing is linked for them.
   */
  async remindSignIn(auth: AuthDto, id: string): Promise<void> {
    const user = await this.userRepository.get(id, { withDeleted: false });
    if (!user) {
      throw new BadRequestException('User not found');
    }
    const links = await this.frameleafAccountRepository.listLinks();
    if (links.some((link) => link.userId === id)) {
      throw new BadRequestException('This person has already linked their Frameleaf account');
    }
    if (!user.email) {
      throw new BadRequestException('This person has no email address, so a reminder cannot be sent');
    }
    const base = await this.reminderBase();
    if (!base) {
      throw new BadRequestException('Email and a public address are needed to send a reminder');
    }
    const { templates } = await this.getConfig({ withCache: true });
    const locale = localeOf(user.metadata);
    const { html, text } = await this.emailRepository.renderEmail({
      template: EmailTemplate.FRAMELEAF_SIGN_IN_REMINDER,
      data: {
        locale,
        baseUrl: base,
        displayName: user.name,
        senderName: auth.user.name,
        link: `${base}/user-settings?area=preferences&section=frameleaf-account`,
        showBranding: templates.email.showBranding,
      },
      customTemplate: '',
    });
    await this.jobRepository.queue({
      name: JobName.SendMail,
      data: { to: user.email, subject: emailText(locale, 'sign_in_reminder_subject'), html, text },
    });
  }

  /** The public address reminders link to; undefined while email is off or there is none. */
  private async reminderBase(): Promise<string | undefined> {
    const { notifications, server } = await this.getConfig({ withCache: true });
    if (!notifications.smtp.enabled) {
      return undefined;
    }
    return (await this.getPublicUrl(server)) || undefined;
  }

  /**
   * `PUT admin/cloud/remote-access` (FL-161): what remote access may carry. Originals, archives and
   * database backups over the relay, and password sign-in away from home, stay off unless an
   * administrator turns them on; turning either on needs a linked server. Turning them off always works.
   */
  async updateRemoteAccess(auth: AuthDto, dto: CloudRemoteAccessUpdateDto): Promise<CloudStatusResponseDto> {
    return this.databaseRepository.withLock(DatabaseLock.FrameleafHeartbeat, async () => {
      const cloudUrl = this.requireCloudUrl();
      const link = await this.readLink(cloudUrl);
      const turningOn = dto.allowOriginalsOverRelay === true || dto.allowPasswordOverRelay === true;
      if (turningOn && link?.status !== 'linked') {
        throw new BadRequestException('Link this server first.');
      }
      const { oldConfig, newConfig } = await this.updateConfigExclusively(
        (config) => {
          config.frameleafCloud.remoteAccess = {
            ...config.frameleafCloud.remoteAccess,
            ...(dto.allowOriginalsOverRelay !== undefined && { allowOriginalsOverRelay: dto.allowOriginalsOverRelay }),
            ...(dto.allowPasswordOverRelay !== undefined && { allowPasswordOverRelay: dto.allowPasswordOverRelay }),
          };
        },
        { source: 'frameleaf-cloud', auth },
      );
      await this.eventRepository.emit('ConfigUpdate', { oldConfig, newConfig });
      const { allowOriginalsOverRelay, allowPasswordOverRelay } = newConfig.frameleafCloud.remoteAccess;
      this.logger.log(
        `Remote access settings changed by ${auth.user.id}: originals over the relay ${allowOriginalsOverRelay}, password sign-in away from home ${allowPasswordOverRelay}`,
      );
      return this.getStatus();
    });
  }

  /**
   * Cloud-side revoke or local unlink: clear the credential and cached tokens, mark the link, remove
   * the Frameleaf Cloud plan certificate, and switch remote access, cloud processing and cloud backup
   * off. Supporter key certificates stay (they work without a link); no photo, account or other local
   * data is deleted.
   */
  private async clearLink(
    cloudUrl: string,
    link: FrameleafCloudLink,
    status: 'unlinked' | 'revoked',
    reason?: string,
  ): Promise<void> {
    // Drain licence refresh and notice writes before removing the plan, preserving the current key.
    await this.databaseRepository.withLock(DatabaseLock.FrameleafLicenseRefresh, async () => {
      this.frameleafCloudRepository.forget();
      const next: FrameleafCloudLink = {
        ...emptyLink(cloudUrl, link),
        status,
        desired: { remoteAccess: false, cloudBackup: false },
        ...(status === 'revoked' && {
          instanceId: link.instanceId,
          revoked: { at: new Date().toISOString(), reason: reason ?? '' },
        }),
      };
      // Fence authority removal together with account/session cleanup. Confirmation uses this same
      // lock through link, role, audit and notification writes, so none can arrive after cleanup.
      const { oldConfig, newConfig } = await this.databaseRepository.withLock(
        DatabaseLock.FrameleafLinkAuthority,
        async () => {
          const current = await this.readLink(cloudUrl);
          if (
            this.configRepository.getEnv().frameleafCloud.url !== cloudUrl ||
            current?.status !== link.status ||
            current.instanceId !== link.instanceId ||
            current.accountId !== link.accountId ||
            current.linkedAt !== link.linkedAt ||
            !isEqual(current.oidc, link.oidc)
          ) {
            throw new ConflictException('The Frameleaf Cloud link changed. Try again.');
          }
          await this.systemMetadataRepository.set(SystemMetadataKey.FrameleafCloudLink, next);
          await this.endFrameleafSignIns();
          await this.broadcast('link');
          await this.systemMetadataRepository.delete(SystemMetadataKey.FrameleafMlWallet);
          // FL-185: an ML suspension belongs to the link that ended
          await this.forgetMlSuspension();
          await this.removePlanCertificate();
          return this.updateConfigExclusively(
            (config) => {
              config.frameleafCloud.cloudMl.enabled = false;
              // FL-161: what remote access may carry goes back to the safe defaults with the link. FL-165: remote
              // access switches off (the edge worker then closes its listener and removes the certificates),
              // and the custom hostname goes too (Frameleaf Cloud releases it with the link); the connection
              // mode and ports stay for a later link
              config.frameleafCloud.remoteAccess = {
                ...config.frameleafCloud.remoteAccess,
                enabled: false,
                allowOriginalsOverRelay: false,
                allowPasswordOverRelay: false,
                publicUrl: 'frameleaf',
                customHostname: { host: '', status: 'pending', checkedAt: null },
              };
            },
            { source: 'frameleaf-cloud' },
          );
        },
      );
      if (!isEqual(oldConfig.frameleafCloud, newConfig.frameleafCloud)) {
        await this.eventRepository.emit('ConfigUpdate', { oldConfig, newConfig });
      }
    });
  }

  /**
   * FL-177 (as-built decision #12): the plan belongs to the link, so its certificate goes with it. A
   * supporter key's certificate is kept. A failure is logged; the plan then ages out on its own.
   */
  private async removePlanCertificate() {
    try {
      const store = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafLicense);
      if (store?.plan) {
        await this.systemMetadataRepository.set(SystemMetadataKey.FrameleafLicense, { ...store, plan: null });
        await this.broadcast('license');
      }
    } catch (error) {
      this.logger.error(`Could not remove the Frameleaf Cloud plan from this server: ${error}`);
    }
  }

  /**
   * FL-158: with the link gone Frameleaf Cloud can no longer vouch for anyone, so every Sign in with
   * Frameleaf session ends and the account links are removed. Local sign-in is unchanged.
   */
  private async endFrameleafSignIns() {
    try {
      const sessionIds = await this.frameleafAccountRepository.deleteAllSessions();
      for (const sessionId of sessionIds) {
        await this.sessionRepository.delete(sessionId);
        await this.eventRepository.emit('SessionDelete', { sessionId });
      }
      await this.frameleafAccountRepository.deleteAllLinks();
    } catch (error) {
      this.logger.error(`Could not end the Sign in with Frameleaf sessions: ${error}`);
    }
  }

  private async revoke(cloudUrl: string, link: FrameleafCloudLink, reason: string): Promise<void> {
    await this.clearLink(cloudUrl, link, 'revoked', reason);
    await this.audit(AdminAuditAction.CloudRevoked, reason, undefined);
    this.notify({
      level: NotificationLevel.Warning,
      title: 'Frameleaf Cloud ended this server’s link',
      description: `${reason} Cloud features stopped; local photos, accounts and sign-in are unchanged. Link again from Settings → Frameleaf Cloud.`,
      systemTemplate: { version: 1, key: 'cloud-revoked', args: { reason } },
      dedupeKey: 'frameleaf-cloud:revoked',
      dedupeDays: 1,
    });
  }

  // ------------------------------------------------------------------ headless link (FL-155)

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrap(): Promise<void> {
    const { url: cloudUrl, linkToken } = this.configRepository.getEnv().frameleafCloud;
    await this.startBoot();
    await this.forgetSignInClientSecret();
    this.cronRepository.create({
      name: 'frameleafHeartbeat',
      expression: '* * * * *',
      onTick: () => handlePromiseError(this.tickHeartbeat(), this.logger),
      start: !!cloudUrl,
    });
    if (cloudUrl && linkToken) {
      await this.linkHeadless(cloudUrl, linkToken);
    }
  }

  /**
   * The minute tick checks in itself (FL-2187). It used to queue a deduplicated BackgroundTask job, but that queue
   * claims first in, first out: on a busy server (a first import) the one queued heartbeat waited behind the whole
   * backlog and every later tick was dropped as its duplicate, so a just-linked server never checked in. A tick still
   * running (a slow cloud) makes the next one skip. A server that isn't linked (or waiting on a link code) has
   * nothing to check in.
   */
  private async tickHeartbeat() {
    if (this.heartbeatTicking) {
      return;
    }
    this.heartbeatTicking = true;
    try {
      const cloudUrl = this.configRepository.getEnv().frameleafCloud.url;
      const link = cloudUrl ? await this.readLink(cloudUrl) : null;
      const checksIn = link?.status === 'linked' || link?.status === 'pending';
      if (checksIn && (await this.handleHeartbeat()) !== JobStatus.Success) {
        return;
      }
      // it answered: what earlier check-ins failed at needs nobody's attention, as after any repeated job
      await this.jobRepository.clearRepeatedFailures(JobName.FrameleafHeartbeat);
    } finally {
      this.heartbeatTicking = false;
    }
  }
  private heartbeatTicking = false;

  /**
   * Link once with `FRAMELEAF_LINK_TOKEN`; a token that was used before is never sent again. FL-433: the token is
   * spent only in the write that saves the link, or when Frameleaf Cloud refuses it as used, so a start that stops
   * (or gets no answer) before then sends the same token at the next start while it is still valid.
   */
  async linkHeadless(cloudUrl: string, token: string): Promise<void> {
    await this.databaseRepository.withLock(DatabaseLock.FrameleafHeartbeat, async () => {
      const link = await this.readLink(cloudUrl);
      const hash = sha256(token);
      if (link?.usedLinkTokens?.includes(hash)) {
        this.logger.log('FRAMELEAF_LINK_TOKEN was already used once; it is ignored. Remove it from the environment.');
        return;
      }
      if (link?.status === 'linked') {
        this.logger.log(
          'FRAMELEAF_LINK_TOKEN is ignored: this server is already linked. Remove it from the environment.',
        );
        return;
      }
      // an earlier start sent this token and never saved Frameleaf Cloud's answer
      const resent = link?.pendingLinkToken?.hash === hash;
      const reserved = sendingLinkToken(link ?? emptyLink(cloudUrl), hash);
      if (!(await this.saveLink(reserved, null, { expected: link }))) return;
      try {
        await this.completeLink(cloudUrl, { headlessToken: token }, { expected: reserved, spendsLinkToken: hash });
        this.logger.log('Linked to Frameleaf with FRAMELEAF_LINK_TOKEN. Remove it from the environment.');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(`FRAMELEAF_LINK_TOKEN did not link this server: ${message}`);
        const current = (await this.readLink(cloudUrl)) ?? emptyLink(cloudUrl);
        const paused = pausedMessageOf(error);
        const mismatch = regionMismatchOf(error);
        // FL-433: without an answer the attempt stays open, so the next start can recognise an unheard acceptance
        const settled: FrameleafCloudLink = linkAnswered(error) ? { ...current, pendingLinkToken: undefined } : current;
        if (mismatch) {
          // FC-18: the cloud wrote nothing and did not spend the token, so it is not burned here either
          this.logger.error(
            `FRAMELEAF_LINK_TOKEN did not link this server: the Frameleaf account keeps its data in region ${mismatch.accountRegion}. ${mismatch.message} The token was not used up; it is tried again at the next start.`,
          );
          await this.saveLink(
            {
              ...settled,
              lastError: mismatch.message,
              lastLinkRefusal: 'region-mismatch',
              lastRegionMismatch: { accountRegion: mismatch.accountRegion, requestedRegion: mismatch.requestedRegion },
            },
            'link',
            { expected: reserved },
          );
          return;
        }
        if (paused) {
          // FC-62: new links are paused and the cloud refused before spending the token, so it is tried again
          await this.saveLink({ ...settled, lastError: paused }, 'link', { expected: reserved });
          return;
        }
        if (linkTokenRefused(error)) {
          const lost = resent ? await this.undoUnsavedLink(cloudUrl) : null;
          if (lost) {
            const lastError = `Frameleaf Cloud linked this server with FRAMELEAF_LINK_TOKEN, but the server stopped before it saved the link, and Frameleaf Cloud does not send the link again. ${lost}`;
            this.logger.error(lastError);
            await this.saveLink({ ...spendLinkToken(current, hash), lastError }, 'link', { expected: reserved });
            return;
          }
          await this.saveLink(
            {
              ...spendLinkToken(current, hash),
              lastError: `The link token did not work: ${message}`,
              lastLinkRefusal: linkRefusalOf(error) ?? undefined,
            },
            'link',
            { expected: reserved },
          );
          return;
        }
        // not answered, or refused for another reason: the token was not spent, so it is tried again
        await this.saveLink(
          {
            ...settled,
            lastError: `The link token did not link this server yet: ${message} It is tried again at the next start.`,
            lastLinkRefusal: linkRefusalOf(error) ?? undefined,
          },
          'link',
          { expected: reserved },
        );
      }
    });
  }

  /**
   * FL-433: Frameleaf Cloud refused a link token as used that an earlier start had sent without saving the answer.
   * When this server's own key still gets a token, that earlier registration was accepted: Frameleaf Cloud holds this
   * server as linked, but the link details (owner, sign-in client) are only ever sent in the registration answer. The
   * unfinished link is undone in Frameleaf Cloud, so a new link token links this server again (a linked server id
   * refuses every new link). Returns what to tell the administrator, or null when the token was not this server's.
   */
  private async undoUnsavedLink(cloudUrl: string): Promise<string | null> {
    const proven = await (async () => {
      const document = await this.discover(cloudUrl);
      const { instanceId } = await loadInstanceIdentity(this.gatewayDeps());
      const signer = this.instanceIdentityRepository.currentSigner();
      return {
        document,
        token: await this.frameleafCloudRepository.accessToken(document, instanceId, document.api, signer),
      };
    })().catch(() => null);
    if (!proven) {
      return null;
    }
    try {
      await this.frameleafCloudRepository.requestJson(z.unknown(), {
        method: 'DELETE',
        url: linkEndpoints(proven.document).instance,
        dpop: proven.token,
      });
      return 'The unfinished link was removed from the Frameleaf account. Create a new link token and start the server with it.';
    } catch (error) {
      this.logger.warn(`Frameleaf Cloud was not told to remove the unfinished link: ${error}`);
      return 'Unlink this server in the Frameleaf account, then create a new link token and start the server with it.';
    } finally {
      this.frameleafCloudRepository.forget();
    }
  }

  /**
   * FL-177 (as-built decision #14): a new boot id each time the server starts, kept in system
   * metadata so every worker (the API one for registration and "Check in now", this one for
   * scheduled check-ins) sends the same value. Two values alternating then only ever means two
   * servers, which is what the cloud's clone rule looks for.
   */
  private async startBoot() {
    try {
      await this.systemMetadataRepository.set(SystemMetadataKey.FrameleafBoot, {
        bootId: randomUUID(),
        startedAt: new Date().toISOString(),
      });
    } catch (error) {
      this.logger.warn(`Could not record this server's boot id: ${error}`);
    }
  }

  /** The boot id of this server start; created here only when no worker recorded one yet. */
  async bootId(): Promise<string> {
    const stored = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafBoot);
    if (stored?.bootId) {
      return stored.bootId;
    }
    const boot = { bootId: randomUUID(), startedAt: new Date().toISOString() };
    await this.systemMetadataRepository.set(SystemMetadataKey.FrameleafBoot, boot);
    return boot.bootId;
  }

  /**
   * FL-177 (as-built decision #10): Sign in with Frameleaf authenticates with this server's key only,
   * and the client secret setting is gone. A secret an earlier version saved is removed from the
   * stored settings once, so no cloud secret stays on the server. A configuration file is left to the
   * administrator who owns it.
   */
  private async forgetSignInClientSecret() {
    try {
      if (this.configRepository.getEnv().configFile) {
        return;
      }
      const stored = await this.systemMetadataRepository.get(SystemMetadataKey.SystemConfig);
      const signIn = stored?.frameleafCloud?.signIn as Record<string, unknown> | undefined;
      if (!signIn || !Object.hasOwn(signIn, 'clientSecret')) {
        return;
      }
      // saving writes the settings back from the current schema, which has no client secret
      await this.updateConfigExclusively(() => {});
      this.logger.log('Removed the unused Sign in with Frameleaf client secret an earlier version saved');
    } catch (error) {
      this.logger.warn(`Could not remove the unused Sign in with Frameleaf client secret: ${error}`);
    }
  }

  // ------------------------------------------------------------------ heartbeat (FL-155)

  @OnJob({ name: JobName.FrameleafHeartbeat, queue: QueueName.BackgroundTask })
  async handleHeartbeat({ force }: { force?: boolean } = {}): Promise<JobStatus> {
    const cloudUrl = this.configRepository.getEnv().frameleafCloud.url;
    if (!cloudUrl) {
      return JobStatus.Skipped;
    }
    return this.databaseRepository.withLock(DatabaseLock.FrameleafHeartbeat, async () => {
      const link = await this.readLink(cloudUrl);
      if (link?.status === 'pending' && link.pending) {
        // keep a waiting code moving even when no administrator has the page open
        await this.pollSafely(cloudUrl, link);
        return JobStatus.Success;
      }
      if (link?.status !== 'linked' || !link.instanceId) {
        return JobStatus.Skipped;
      }
      if (!force && link.heartbeat?.nextAt && Date.parse(link.heartbeat.nextAt) > Date.now()) {
        return JobStatus.Skipped;
      }
      return this.checkIn(cloudUrl, link);
    });
  }

  /** `POST admin/cloud/heartbeat`: check in now ("Check in now"). */
  async checkInNow(): Promise<CloudStatusResponseDto> {
    const cloudUrl = this.requireCloudUrl();
    await this.databaseRepository.withLock(DatabaseLock.FrameleafHeartbeat, async () => {
      const link = await this.readLink(cloudUrl);
      if (link?.status !== 'linked') {
        throw new BadRequestException('This server is not linked');
      }
      const status = await this.checkIn(cloudUrl, link);
      if (status === JobStatus.Failed) {
        const after = await this.readLink(cloudUrl);
        throw new ServiceUnavailableException(after?.lastError ?? 'Frameleaf Cloud did not answer');
      }
    });
    return this.getStatus();
  }

  /**
   * FL-165: a `remote.enable` or `remote.disable` command (allowed by the instance-side toggle) flips
   * the same switch an administrator does; the edge worker follows it.
   */
  private async setRemoteAccessSwitch(enabled: boolean) {
    const { oldConfig, newConfig } = await this.updateConfigExclusively(
      (config) => {
        config.frameleafCloud.remoteAccess = { ...config.frameleafCloud.remoteAccess, enabled };
      },
      { source: 'frameleaf-cloud' },
    );
    if (!isEqual(oldConfig.frameleafCloud, newConfig.frameleafCloud)) {
      await this.eventRepository.emit('ConfigUpdate', { oldConfig, newConfig });
    }
  }

  /**
   * FL-165: what the edge worker reports for the check-in: whether remote access is on, the relay
   * and direct connection, and the connection candidates (the heartbeat's `endpoints`).
   */
  private async remoteAccessReport(link: FrameleafCloudLink) {
    const config = await this.getConfig({ withCache: true });
    const settings = config.frameleafCloud.remoteAccess;
    const enabled = link.status === 'linked' && !!settings?.enabled;
    // Buddy-only transport advertises candidates while ordinary remote access stays disabled.
    const state =
      link.status === 'linked'
        ? await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafRemoteAccess)
        : null;
    const current = edgeStateCurrent(state) && state?.names?.instanceId === link.instanceId;
    const edge = current && state ? heartbeatEndpoints(state.candidates) : [];
    let endpoints = link.status === 'linked' ? await this.withHomeFallback(edge, config.server.lanDiscovery) : edge;
    if (link.status === 'linked' && link.instanceId) {
      endpoints = await this.withBuddyDirect(endpoints, link.instanceId, config.server.externalDomain);
    }
    return {
      endpoints,
      remoteAccess: {
        enabled,
        relayConnected: current && !!state?.relay.connected,
        // FL-437: what the edge worker serves, not the saved mode (a licence-only server is always direct);
        // an edge state written before FL-437 has no allowWan and falls back to the saved mode
        direct:
          current && !!state?.direct.listening && (state?.direct.allowWan ?? settings.mode === 'relay-and-direct'),
      },
    };
  }

  /**
   * FL-218 (owner decision 2026-10-03): home-network access is every user's; only relay and remote access
   * need a Frameleaf Cloud subscription. So a linked server whose edge worker reports no `local` candidate
   * (remote access off, or not enrolled) still publishes its plain-HTTP LAN fallback (the FL-229 candidate
   * `GET /server/connections` returns), so the apps can reach it at home. The admin's LAN discovery switch
   * (`server.lanDiscovery`) turns this off together with the DNS-SD broadcast. The cloud's resources API
   * decides which remote-access candidates an account sees.
   */
  private async withHomeFallback(edge: Array<{ kind: string; url: string }>, lanDiscovery: boolean) {
    if (!lanDiscovery || edge.some(({ kind }) => kind === 'local')) {
      return edge;
    }
    // FL-2187: in a container, the address the LAN discovery sidecar reported when no interface is the LAN's
    const local = heartbeatEndpoints(
      await homeConnectionCandidates({
        configRepository: this.configRepository,
        systemMetadataRepository: this.systemMetadataRepository,
      }),
    );
    return [...local.slice(0, Math.max(0, MAX_CANDIDATES - edge.length)), ...edge];
  }

  /**
   * FL-434 (owner decision 2026-10-10, FC-147): a Buddy pairing needs Server licences. The direct address
   * published here is the one the owner set up themselves: the HTTPS external domain. It is published only
   * while a Buddy pairing can use it (active, or ended and still readable). Cloud decides who receives it:
   * since FL-513 (FC-139, 2026-10-21) the buddy's grant carries this server's WAN, IPv6, custom and relay
   * entries only while its owner has REMOTE_ACCESS (active or grace), otherwise only home-network entries;
   * the apps' reads for a server without a plan keep only home-network entries too.
   */
  private async withBuddyDirect(
    endpoints: Array<{ kind: string; url: string }>,
    instanceId: string,
    externalDomain: string,
  ) {
    let origin: string;
    try {
      const url = new URL(externalDomain);
      if (url.protocol !== 'https:' || url.username || url.password) {
        return endpoints;
      }
      origin = url.origin;
    } catch {
      return endpoints;
    }
    if (
      endpoints.length >= MAX_CANDIDATES ||
      endpoints.some(({ url }) => url === origin) ||
      !(await readBuddyRecovery(identityDirectory(this.configRepository), instanceId, Date.now()))
    ) {
      return endpoints;
    }
    return [...endpoints, { kind: 'custom', url: origin }];
  }

  /** The exact payload of one check-in. */
  async buildHeartbeatPayload(link: FrameleafCloudLink) {
    const license = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafLicense);
    let storage: 'ok' | 'error' = 'ok';
    try {
      await this.storageRepository.stat(StorageCore.getMediaLocation());
    } catch {
      storage = 'error';
    }
    const { endpoints, remoteAccess } = await this.remoteAccessReport(link);
    return buildHeartbeat({
      version: serverVersion.toString(),
      bootId: await this.bootId(),
      uptimeSec: process.uptime(),
      health: { database: 'ok', storage, jobs: 'ok' },
      endpoints,
      remoteAccess,
      permissions: permissionsOf(link),
      licenseKid: license?.plan?.kid ?? license?.key?.kid ?? null,
      ...(HEARTBEAT_REPORTS_CAPABILITIES && { capabilities: INSTANCE_CAPABILITIES }),
      ...(await this.settingsSnapshot(license)),
    });
  }

  /**
   * FC-61: what the administrator chose, as the check-in's settings snapshot. A block that can't be read or
   * would not pass the contract is left out (the cloud clears it), and the check-in goes ahead regardless.
   */
  private async settingsSnapshot(license: FrameleafLicenseStore | null): Promise<HeartbeatSettings> {
    try {
      const { frameleafCloud } = await this.getConfig({ withCache: true });
      const destination = (await this.mlDestinationRepository.getAll()).find(
        (row) => row.kind === MlDestinationKind.FrameleafCloud,
      );
      const backup = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
      return {
        remoteAccessSettings: remoteAccessSettingsOf(frameleafCloud.remoteAccess),
        cloudMl: cloudMlSettingsOf(
          frameleafCloud.cloudMl,
          destination?.consentVersion,
          destination?.lastProbeCloud?.features?.faceRecognition === true,
        ),
        cloudBackup: cloudBackupSettingsOf(frameleafCloud.cloudBackup, backup),
        licenseState: licenseStateOf(license),
      };
    } catch (error) {
      this.logger.warn(`Could not read the settings for the Frameleaf Cloud check-in: ${error}`);
      return {};
    }
  }

  private async checkIn(cloudUrl: string, link: FrameleafCloudLink): Promise<JobStatus> {
    let response: HeartbeatResponse;
    let document: FrameleafDiscoveryDocument;
    let tokenKid: string | undefined;
    try {
      const api = await this.apiToken(cloudUrl, link);
      document = api.document;
      tokenKid = api.token.signer.kid;
      response = await this.frameleafCloudRepository.requestJson(heartbeatResponseSchema, {
        method: 'POST',
        url: linkEndpoints(document).heartbeat,
        dpop: api.token,
        body: await this.buildHeartbeatPayload(link),
      });
    } catch (error) {
      if (cloudErrorCode(error) === CloudErrorCode.KeyRetired) {
        // FL-177 (FC-19): the token was minted with a key the cloud retired or revoked. The link itself
        // is not revoked; only a new link helps unless the key the cloud holds is here after all.
        if (tokenKid && (await this.keyChangedSince(tokenKid))) {
          // FL-178: the token's key was replaced by another worker meanwhile, so this says nothing about
          // the current key; the next check-in mints a token with it
          await this.recordHeartbeatFailure(link, error);
          return JobStatus.Failed;
        }
        if (link.heartbeat?.relinkReason === 'key' || link.heartbeat?.keyRecovery?.closed) {
          // this path already asked for a new link: no candidate lock, no discovery, no repeated warning.
          // A relink the cloud commanded earlier does not skip the candidate, which may still be the key
          // it holds (FL-177 review)
          await this.recordHeartbeatFailure(link, error);
          return JobStatus.Failed;
        }
        // a candidate key the cloud may hold after a lost rotation answer is tried first
        const recovered = await this.tryCandidateKey(cloudUrl, link);
        const current = (await this.readLink(cloudUrl)) ?? link;
        let next = current;
        if (!recovered) {
          // FL-175: an open recovery after a damaged key ends here too, with its own notice and audit
          next = (await this.keyRecoveryOpen())
            ? await this.keyRecoveryClosed(current)
            : this.requireRelink(current, 'key');
        }
        await this.recordHeartbeatFailure(next, error);
        return JobStatus.Failed;
      }
      if (this.isRevocation(error)) {
        // a rotation whose answer was lost may have left the cloud holding the candidate key; only
        // invalid_client can mean that, an explicit instance-revoked never does (key_retired is above)
        if (this.isInvalidClient(error) && (await this.tryCandidateKey(cloudUrl, link))) {
          // this check-in still failed: count it, so repeated failures still reach the administrators
          await this.recordHeartbeatFailure((await this.readLink(cloudUrl)) ?? link, error);
          return JobStatus.Failed;
        }
        // FL-175: a recovery after a key that could not be read was still open, so its window closed
        const recoveryOpen = this.isInvalidClient(error) && (await this.keyRecoveryOpen());
        if (recoveryOpen) {
          await this.clearKeyRecovery();
          await this.auditKeyRecovery('window-closed');
        }
        await this.revoke(
          cloudUrl,
          link,
          recoveryOpen ? KEY_EXPIRED_REASON : 'Frameleaf Cloud no longer recognises this server.',
        );
        return jobFailed(error as Error);
      }
      await this.recordHeartbeatFailure(link, error);
      return JobStatus.Failed;
    }

    const now = Date.now();
    // FL-178: this check-in succeeded, so the cloud accepts the current key again: a relink the
    // key_retired path asked for is no longer needed. A relink the cloud commanded, or one after a
    // closed key recovery, stays until the server is linked again.
    const keyRelinkResolved = link.heartbeat?.relinkReason === 'key' && !link.heartbeat.keyRecovery?.closed;
    let next: FrameleafCloudLink = {
      ...link,
      lastContactAt: new Date(now).toISOString(),
      // FL-177: the store discovery names now (none when it stops naming one)
      store: storeAddress(cloudUrl, document.store) ?? undefined,
      lastError: undefined,
      heartbeat: {
        ...link.heartbeat,
        failures: 0,
        lastFailureAt: undefined,
        cloneSuspected: response.cloneSuspected,
        nextAt: this.after(
          now,
          nextHeartbeatDelay(response.nextHeartbeatSec, Math.random, document.intervals?.heartbeatSec),
        ),
        observedIp: response.observedIp ?? null,
        ...(keyRelinkResolved && { relinkRequested: undefined, relinkReason: undefined }),
      },
    };
    if (response.servicesChanged) {
      this.frameleafCloudRepository.forget();
      next = await this.refreshCustomHostnameAfterServicesChanged(cloudUrl, next, now);
    }
    await this.followCloneSuspicion(cloudUrl, document, link, response);
    await this.applyCloudLogouts(response.logouts ?? []);
    // FC-62: dedupe by the exact id, remembered for the life of a notice; the notification's own
    // 30-day dedupe key stays as a second guard (two check-ins at once)
    const keyOf = (notice: HeartbeatResponse['notices'][number]) => notice.id ?? sha256(notice.message);
    // FL-301: the backup plan's pushes are remembered the same way, once per case and status
    const backupPlan = readBackupPlan(response.backupPlan);
    if (backupPlan === null) {
      this.logger.warn('Frameleaf Cloud sent a backup plan signal this server cannot read; it is ignored');
    }
    // a notice that has nobody to go to yet (no owner signed in, or the lookup failed) is not remembered,
    // so it goes out on the first check-in that can deliver it
    const planNotices = await this.addressBackupPlan(next, backupPlanNotices(backupPlan ?? undefined), backupPlan);
    const remembered = rememberNotices(
      forgetClearedPlanFull(link.heartbeat?.shownNotices ?? {}, backupPlan),
      [...response.notices.map((notice) => keyOf(notice)), ...planNotices.map(({ key }) => key)],
      now,
    );
    next = { ...next, heartbeat: { ...next.heartbeat!, shownNotices: remembered.shown } };
    const fresh = new Set(remembered.fresh);
    for (const notice of planNotices) {
      if (fresh.has(notice.key)) {
        this.notifyBackupPlan(notice);
      }
    }
    for (const notice of response.notices) {
      if (!fresh.has(keyOf(notice))) {
        continue;
      }
      this.notify({
        level:
          notice.level === 'error'
            ? NotificationLevel.Error
            : notice.level === 'warning'
              ? NotificationLevel.Warning
              : NotificationLevel.Info,
        title: 'Message from Frameleaf Cloud',
        description: notice.message,
        systemTemplate: { version: 1, key: 'cloud-message', args: { message: notice.message } },
        dedupeKey: `frameleaf-cloud:notice:${keyOf(notice)}`,
        dedupeDays: 30,
      });
    }
    for (const command of response.commands) {
      next = await this.runCommand(cloudUrl, document, next, command);
    }
    next = await this.rotateAfterDamagedKey(cloudUrl, document, next);
    await this.keepPublishedPricing(response.pricing);
    if (response.entitlementsChanged && permissionsOf(next).allowEntitlementRefresh) {
      await this.jobRepository.queue({ name: JobName.FrameleafLicenseRefresh, data: { force: true } });
    }
    await this.removeRetiredKey();
    return (await this.saveLink(next, 'link')) ? JobStatus.Success : JobStatus.Skipped;
  }

  /**
   * FC-27: `servicesChanged` means cloud-side remote access state may have moved without an admin
   * pressing "Check again". Refresh the custom hostname locally and warn once per failure episode.
   */
  private async refreshCustomHostnameAfterServicesChanged(
    cloudUrl: string,
    link: FrameleafCloudLink,
    now: number,
  ): Promise<FrameleafCloudLink> {
    const config = await this.getConfig({ withCache: false });
    const host = config.frameleafCloud.remoteAccess.customHostname.host;
    if (!host) {
      return this.clearCustomHostnameFailure(link);
    }
    try {
      const { document, token } = await this.apiToken(cloudUrl, link);
      const answer = await this.frameleafCloudRepository.requestJson(remoteHostnameListSchema, {
        method: 'GET',
        url: remoteEndpoints(document).hostnames,
        dpop: token,
      });
      const hostname = answer.hostnames.find((candidate) => candidate.hostname === host);
      if (!hostname) {
        return (await this.saveMissingCustomHostnameFromCloud(host, now))
          ? this.trackCustomHostnameFailure(link, host, 'missing', now, {
              problem: `Frameleaf Cloud no longer lists ${host}. Add it again once its DNS records are back.`,
            })
          : link;
      }
      return (await this.saveCustomHostnameFromCloud(hostname, host, now))
        ? this.trackCustomHostnameFailure(link, hostname.hostname, hostname.state, now, {
            checkedAt: hostname.checkedAt,
            problem: hostnameProblem(hostname) ?? 'Check its DNS records in remote access settings.',
          })
        : link;
    } catch (error) {
      this.logger.warn(`Could not refresh the custom hostname after Frameleaf Cloud services changed: ${error}`);
      return link;
    }
  }

  /** Keep what Frameleaf Cloud said about the hostname without changing the administrator's choice. */
  private async saveCustomHostnameFromCloud(answer: RemoteHostname, host: string, now: number) {
    const status = hostnameStatus(answer.state);
    const checkedAt = answer.checkedAt ?? new Date(now).toISOString();
    let saved = false;
    const { oldConfig, newConfig } = await this.updateConfigExclusively(
      (config) => {
        const remote = config.frameleafCloud.remoteAccess;
        if (remote.customHostname.host !== host) {
          return;
        }
        saved = true;
        config.frameleafCloud.remoteAccess = {
          ...remote,
          publicUrl: status === 'verified' ? remote.publicUrl : 'frameleaf',
          customHostname: {
            host: answer.hostname,
            status,
            checkedAt,
          },
        };
      },
      { source: 'frameleaf-cloud' },
    );
    if (saved) {
      await this.eventRepository.emit('ConfigUpdate', { oldConfig, newConfig });
    }
    return saved;
  }

  private async saveMissingCustomHostnameFromCloud(host: string, now: number) {
    let saved = false;
    const { oldConfig, newConfig } = await this.updateConfigExclusively(
      (config) => {
        const remote = config.frameleafCloud.remoteAccess;
        if (remote.customHostname.host !== host) {
          return;
        }
        saved = true;
        config.frameleafCloud.remoteAccess = {
          ...remote,
          publicUrl: 'frameleaf',
          customHostname: {
            host,
            status: 'pending',
            checkedAt: new Date(now).toISOString(),
          },
        };
      },
      { source: 'frameleaf-cloud' },
    );
    if (saved) {
      await this.eventRepository.emit('ConfigUpdate', { oldConfig, newConfig });
    }
    return saved;
  }

  private trackCustomHostnameFailure(
    link: FrameleafCloudLink,
    host: string,
    state: RemoteHostname['state'] | 'missing',
    now: number,
    detail: { checkedAt?: string | null; problem: string },
  ) {
    if (state !== 'missing' && !isHostnameFailureState(state)) {
      return this.clearCustomHostnameFailure(link, host);
    }
    const current = link.heartbeat?.customHostnameFailure;
    if (current?.host === host) {
      return link;
    }
    const noticedAt = detail.checkedAt ?? new Date(now).toISOString();
    this.notify({
      level: NotificationLevel.Warning,
      title: 'Custom hostname needs attention',
      description: `${host} is not fully verified by Frameleaf Cloud. ${detail.problem}`,
      systemTemplate: { version: 1, key: 'cloud-hostname-failing', args: { host, problem: detail.problem } },
      dedupeKey: `frameleaf-cloud:custom-hostname-failing:${host}:${noticedAt}`,
      dedupeDays: 30,
    });
    return {
      ...link,
      heartbeat: {
        ...link.heartbeat!,
        customHostnameFailure: { host, state, noticedAt },
      },
    };
  }

  private clearCustomHostnameFailure(link: FrameleafCloudLink, host?: string): FrameleafCloudLink {
    const current = link.heartbeat?.customHostnameFailure;
    if (!current || (host && current.host !== host)) {
      return link;
    }
    const heartbeat = { ...link.heartbeat! };
    delete heartbeat.customHostnameFailure;
    return { ...link, heartbeat };
  }

  /**
   * FL-185: what a check-in says about a suspected copy of this server, for cloud processing. A new
   * `cloneSuspected: true` stops ML token requests like a `clone_suspected` token answer does and tells
   * the administrators (the notice's dedupe key keeps repeats out). `cloneSuspected: false` resumes
   * them. While a suspension is recorded and check-ins still report `cloneSuspected: true`, every
   * check-in asks `GET /v1/discovery` and resumes once it no longer reports ML `suspended` (or reports
   * `cloneSuspected: false`), so one failed or missed answer never leaves it stuck. A failure here never
   * fails the check-in; the suspension then stays until the next one (or the gateway's daily probe).
   */
  private async followCloneSuspicion(
    cloudUrl: string,
    document: FrameleafDiscoveryDocument,
    link: FrameleafCloudLink,
    response: HeartbeatResponse,
  ) {
    const instanceId = link.instanceId!;
    let suspended: boolean;
    try {
      suspended = !!(await readMlSuspension(this.gatewayDeps(), cloudUrl, instanceId));
      if (!response.cloneSuspected) {
        if (suspended) {
          await clearMlSuspension(this.gatewayDeps());
          this.logger.log('Frameleaf Cloud no longer suspects a copy of this server; cloud processing resumes');
        }
        return;
      }
      if (!link.heartbeat?.cloneSuspected) {
        this.notify({ ...CLONE_SUSPECTED_NOTICE });
        if (!suspended) {
          await recordMlSuspension(this.gatewayDeps(), cloudUrl, instanceId);
          suspended = true;
        }
      }
    } catch (error) {
      this.logger.warn(`Could not update the cloud processing suspension: ${error}`);
      return;
    }
    if (!suspended) {
      return;
    }
    try {
      if (!(await this.mlStillSuspended(cloudUrl, document, link))) {
        await clearMlSuspension(this.gatewayDeps());
        this.logger.log('Frameleaf Cloud no longer suspends cloud processing for this server; it resumes');
      }
    } catch (error) {
      this.logger.warn(`Could not ask Frameleaf Cloud whether cloud processing is still paused: ${error}`);
    }
  }

  /**
   * Whether `GET /v1/discovery` still reports this server's ML service `suspended` (FL-185). A
   * top-level `cloneSuspected: false` there means it is not, whatever the service status says.
   */
  private async mlStillSuspended(cloudUrl: string, document: FrameleafDiscoveryDocument, link: FrameleafCloudLink) {
    const { token } = await this.apiToken(cloudUrl, link);
    const answer = await this.frameleafCloudRepository.requestJson(instanceServicesSchema, {
      method: 'GET',
      url: linkEndpoints(document).instanceDiscovery,
      dpop: token,
    });
    return answer.cloneSuspected !== false && answer.services.ml?.status === 'suspended';
  }

  /** FL-185: drop the cloud processing suspension; a failure is logged and never stops the caller. */
  private async forgetMlSuspension() {
    try {
      await clearMlSuspension(this.gatewayDeps());
    } catch (error) {
      this.logger.warn(`Could not clear the cloud processing suspension: ${error}`);
    }
  }

  /**
   * Keep the plan pricing a heartbeat published (`acceptPublishedPricing`). A storage failure only
   * logs a warning: the check-in, whose commands have already run, still succeeds, and the last good
   * pricing stays.
   */
  private async keepPublishedPricing(raw: unknown) {
    try {
      const stored = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafPricing);
      const next = acceptPublishedPricing(raw, stored);
      if (!isEqual(next, stored ?? { current: null })) {
        await this.systemMetadataRepository.set(SystemMetadataKey.FrameleafPricing, next);
      }
    } catch (error) {
      this.logger.warn(`Could not keep the plan pricing Frameleaf Cloud published: ${error}`);
    }
  }

  private async recordHeartbeatFailure(link: FrameleafCloudLink, error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    const failures = (link.heartbeat?.failures ?? 0) + 1;
    this.logger.warn(`Frameleaf Cloud check-in failed (${failures} in a row): ${message}`);
    const saved = await this.saveLink(
      {
        ...link,
        lastError: message,
        heartbeat: {
          ...link.heartbeat,
          failures,
          lastFailureAt: new Date().toISOString(),
          nextAt: this.after(
            Date.now(),
            nextHeartbeatDelay(
              null,
              Math.random,
              this.frameleafCloudRepository.peekDiscovery(link.cloudUrl)?.intervals?.heartbeatSec,
            ),
          ),
        },
      },
      'link',
    );
    if (!saved) {
      return;
    }
    if (failures >= HEARTBEAT_FAILURE_NOTICE_THRESHOLD) {
      this.notify({
        level: NotificationLevel.Warning,
        title: 'This server cannot reach Frameleaf Cloud',
        description: `The last ${failures} check-ins failed (${message}). Cloud features may pause; local features keep working.`,
        systemTemplate: { version: 1, key: 'cloud-heartbeat-failed', args: { count: failures, error: message } },
        dedupeKey: 'frameleaf-cloud:heartbeat-failing',
        dedupeDays: 1,
      });
    }
  }

  /**
   * A token or check-in refusal that means the cloud ended this server's link: `invalid_client` at
   * the token endpoint, or `instance_revoked` (`instance-revoked` from earlier drafts too). An
   * `invalid_token` (FL-177) only means the access token was not accepted: any 401 drops the cached
   * tokens and the next call mints a new one, so it is never a revoke.
   */
  private isRevocation(error: unknown): boolean {
    if (!(error instanceof FrameleafCloudError) || (error.status !== 401 && error.status !== 403)) {
      return false;
    }
    const code = error.oauth?.error ?? cloudErrorCode(error) ?? '';
    return ['invalid_client', CloudErrorCode.InstanceRevoked, 'instance-revoked'].includes(code);
  }

  /** The token endpoint refused this server's key (not an explicit revoke). */
  private isInvalidClient(error: unknown): boolean {
    return error instanceof FrameleafCloudError && (error.oauth?.error ?? cloudErrorCode(error)) === 'invalid_client';
  }

  /**
   * The token endpoint issued a parsed token response this server refused (FL-178). Only
   * `BoundTokenRefusedError` means that: any other failure with a 2xx status (HTML from a captive
   * portal, invalid JSON, an oversized body) says nothing about whether the cloud checked the key.
   */
  private isIssuedButRefused(error: unknown): boolean {
    return error instanceof BoundTokenRefusedError;
  }

  /**
   * Logouts the check-in carried: the back-channel logout tokens Frameleaf Cloud could not post to this server
   * (it has no address the cloud can reach), each verified and applied exactly as a posted one. One that fails
   * is logged and never fails the check-in.
   */
  private async applyCloudLogouts(logouts: { token: string }[]) {
    if (logouts.length === 0) {
      return;
    }
    const deps = {
      ...this.gatewayDeps(),
      oauthRepository: this.oauthRepository,
      frameleafAccountRepository: this.frameleafAccountRepository,
      sessionRepository: this.sessionRepository,
      eventRepository: this.eventRepository,
      logger: this.logger,
    };
    // Frameleaf Cloud counts a logout delivered once a check-in carries it, and its token is good for two minutes
    // only, so one that fails here (a session delete, say) is retried now; a token it refused stays refused
    // ponytail: a fault lasting through every try leaves those sessions signed in; store the ended account and retry
    // on the next check-in if that is ever seen
    for (const { token } of logouts) {
      for (let attempt = 1; ; attempt++) {
        try {
          if (!(await frameleafBackchannelLogout(deps, token))) {
            this.logger.warn('Frameleaf Cloud sent a logout for another sign-in client; it is ignored');
          }
          break;
        } catch (error) {
          if (error instanceof BadRequestException || attempt >= LOGOUT_ATTEMPTS) {
            this.logger.error(`Could not apply a logout from Frameleaf Cloud: ${error}`);
            break;
          }
        }
      }
    }
  }

  // ------------------------------------------------------------------ commands (FL-155)

  private async runCommand(
    cloudUrl: string,
    document: FrameleafDiscoveryDocument,
    link: FrameleafCloudLink,
    command: CloudCommand,
  ): Promise<FrameleafCloudLink> {
    const needed = commandPermission(command.type);
    const permissions = permissionsOf(link);
    let next = link;
    let result: 'done' | 'refused' | 'failed' = 'done';
    let detail: string | undefined;

    if (needed === null) {
      result = 'refused';
      detail = 'unknown command';
    } else if (needed !== 'always' && !permissions[needed]) {
      result = 'refused';
      detail = `not allowed on this server (${needed} is off)`;
    } else {
      try {
        next = await this.applyCommand(cloudUrl, document, link, command.type as CloudCommandType);
      } catch (error) {
        result = 'failed';
        detail = error instanceof Error ? error.message : String(error);
        // A file system error names a local path, which stays in this server's log and never goes to Cloud.
        if (error instanceof Error && 'syscall' in error) {
          this.logger.warn(`Frameleaf Cloud command ${command.type} (${command.id}) failed: ${detail}`);
          detail = 'a file operation failed on this server';
        }
      }
    }

    this.logger.log(
      `Frameleaf Cloud command ${command.type} (${command.id}): ${result}${detail ? ` — ${detail}` : ''}`,
    );
    try {
      const { token } = await this.apiToken(cloudUrl, next);
      await this.frameleafCloudRepository.requestJson(z.unknown(), {
        method: 'POST',
        url: linkEndpoints(document).commandAck(command.id),
        dpop: token,
        body: { result, detail: detail?.slice(0, COMMAND_ACK_DETAIL_MAX) ?? null },
      });
    } catch (error) {
      this.logger.warn(`Could not acknowledge Frameleaf Cloud command ${command.id}: ${error}`);
    }
    return next;
  }

  /** What each allowed command does. None of them deletes local data. */
  private async applyCommand(
    cloudUrl: string,
    document: FrameleafDiscoveryDocument,
    link: FrameleafCloudLink,
    type: CloudCommandType,
  ): Promise<FrameleafCloudLink> {
    const desired = link.desired ?? { remoteAccess: false, cloudBackup: false };
    switch (type) {
      case CloudCommandType.RemoteEnable: {
        await this.setRemoteAccessSwitch(true);
        return { ...link, desired: { ...desired, remoteAccess: true } };
      }
      case CloudCommandType.RemoteDisable: {
        await this.setRemoteAccessSwitch(false);
        return { ...link, desired: { ...desired, remoteAccess: false } };
      }
      case CloudCommandType.BackupRun: {
        // "Back up now" from the account site: the run the schedule would start, queued now (a run already
        // queued or running is the answer; one waiting for a check or restore starts when that has finished)
        const { frameleafCloud } = await this.getConfig({ withCache: false });
        const settings = frameleafCloud.cloudBackup;
        if (!settings.enabled || settings.target === 'off') {
          throw new Error('cloud backup is not set up on this server');
        }
        if (!(await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup))) {
          throw new Error('cloud backup is turned on but its storage is not set up yet on this server');
        }
        await this.jobRepository.queue({ name: JobName.CloudBackupSchedule, data: {} });
        return link;
      }
      case CloudCommandType.SecretRotate: {
        // FL-177 (as-built decision #10): no client secret exists; tokens come from the key, so the rotation
        // is dropping the cached tokens and discovery
        this.frameleafCloudRepository.forget();
        return link;
      }
      case CloudCommandType.KeyRotate: {
        await this.rotateOnCommand(cloudUrl, document, link);
        return link;
      }
      case CloudCommandType.Relink: {
        return this.requireRelink(link, 'command');
      }
      case CloudCommandType.EntitlementsRefresh: {
        // FC-61: as for a check-in's `entitlementsChanged`: the licence refresh fetches every certificate
        // again (one queued refresh, however many ask for it)
        await this.jobRepository.queue({ name: JobName.FrameleafLicenseRefresh, data: { force: true } });
        return link;
      }
    }
  }

  /**
   * A rotation the cloud asked for (`key.rotate`). A candidate key an earlier rotation left (its answer
   * was lost) may be what the cloud holds, so it is resolved first, exactly as a recovery does (FL-178
   * review of FL-175), and before any nonce is fetched: promoted when the cloud holds it (the new key
   * the command asked for), discarded when refused, and with no clear answer the command fails and
   * the candidate stays for the next check-in. Only then does a new rotation start.
   */
  private async rotateOnCommand(cloudUrl: string, document: FrameleafDiscoveryDocument, link: FrameleafCloudLink) {
    const candidate = await this.resolveCandidate(cloudUrl, link, () => KEY_RETIRE_HOURS);
    if (candidate === 'accepted') {
      return;
    }
    if (candidate === 'unknown') {
      throw new Error(
        'a key from an earlier rotation is still waiting for Frameleaf Cloud’s answer; the next check-in asks again',
      );
    }
    await this.rotateKey(cloudUrl, document, link);
  }

  /**
   * Ask the administrators to link this server again: on the cloud's `relink` command, or when every
   * instance route answers 401 `key_retired` (FL-177). Nothing on this server is removed. `relinkReason`
   * records why. A commanded relink always wins and stays until the server is linked again; a `key`
   * reason lets later `key_retired` check-ins stay quiet, and a later check-in that succeeds clears it
   * (FL-178), so a passing `key_retired` leaves no stale relink request behind.
   */
  private requireRelink(link: FrameleafCloudLink, why: 'command' | 'key'): FrameleafCloudLink {
    this.notify({
      level: NotificationLevel.Warning,
      title: 'Link this server to Frameleaf again',
      description: `${
        why === 'key'
          ? 'Frameleaf Cloud no longer accepts this server’s key.'
          : 'Frameleaf Cloud asked for this server to be linked again.'
      } Open Settings → Frameleaf Cloud → Account & link, unlink and link again. Nothing on this server is removed.`,
      systemTemplate: { version: 1, key: why === 'key' ? 'cloud-relink-key' : 'cloud-relink-command', args: {} },
      dedupeKey: 'frameleaf-cloud:relink',
      dedupeDays: 1,
    });
    return {
      ...link,
      heartbeat: {
        ...link.heartbeat,
        failures: link.heartbeat?.failures ?? 0,
        relinkRequested: true,
        relinkReason: why === 'command' || link.heartbeat?.relinkReason === 'command' ? 'command' : 'key',
      },
    };
  }

  /**
   * FL-175: the key the cloud accepted in the last rotation could not be read and was set aside, so
   * this server still signs with its previous key. For the cloud that key is retiring: it accepts a
   * rotation proven by it (and a token asserted by it) until the original rotation's retire deadline,
   * which a recovery never extends. So rotate again while this check-in shows the key still works,
   * with retries spaced out (the cloud allows three rotations an hour), and once the window has
   * closed stop and ask for the server to be linked again. Returns the link to save.
   */
  private async rotateAfterDamagedKey(
    cloudUrl: string,
    document: FrameleafDiscoveryDocument,
    link: FrameleafCloudLink,
  ): Promise<FrameleafCloudLink> {
    const heartbeat = { ...link.heartbeat, failures: link.heartbeat?.failures ?? 0 };
    const identity = await loadInstanceIdentity(this.gatewayDeps());
    const needed = identity.rotationNeeded;
    if (!needed) {
      return heartbeat.keyRecovery ? { ...link, heartbeat: { ...heartbeat, keyRecovery: undefined } } : link;
    }
    if (heartbeat.keyRecovery?.closed) {
      return link;
    }
    const now = Date.now();
    const until = Date.parse(needed.until);
    if (until <= now) {
      // a day after the key was set aside the previous key's window has closed: relinking is the only way
      return this.keyRecoveryClosed(link);
    }
    const nextAttemptAt = heartbeat.keyRecovery?.nextAttemptAt;
    if (nextAttemptAt && Date.parse(nextAttemptAt) > now) {
      return link;
    }
    this.notify({
      level: NotificationLevel.Warning,
      title: 'This server’s new identity key could not be read',
      description:
        'The key Frameleaf Cloud accepted in the last key rotation could not be read, so it was set aside and this server keeps using its previous key. A new rotation is under way. If it does not finish before the previous key expires (within a day of that rotation), the link to Frameleaf Cloud stops working and this server must be linked again. This rotation runs whatever the cloud command permissions are set to.',
      systemTemplate: { version: 1, key: 'cloud-identity-key-damaged', args: {} },
      dedupeKey: 'frameleaf-cloud:identity-key-damaged',
      dedupeDays: 1,
    });

    const outcome = await this.attemptKeyRecovery(cloudUrl, document, link, needed);
    if (outcome.result === 'rotated') {
      await this.auditKeyRecovery('rotated');
      return { ...link, heartbeat: { ...heartbeat, keyRecovery: undefined } };
    }
    if (outcome.result === 'key-retired') {
      return this.keyRecoveryClosed(link);
    }
    // never later than the window itself: past it, relinking is the only way
    const at = Math.min(now + Math.max(KEY_RECOVERY_RETRY_MS, outcome.retryAfterMs), until);
    if (!heartbeat.keyRecovery?.nextAttemptAt) {
      // audited when retrying starts, not on every attempt
      await this.auditKeyRecovery('retrying');
    }
    return { ...link, heartbeat: { ...heartbeat, keyRecovery: { nextAttemptAt: new Date(at).toISOString() } } };
  }

  /**
   * One recovery attempt (FL-175). A candidate key an earlier attempt left (its answer was lost) may be
   * what the cloud now holds, so it is asked about first and promoted when accepted; a new rotation
   * only starts once the cloud refused it, so it can never replace a key the cloud holds.
   */
  private async attemptKeyRecovery(
    cloudUrl: string,
    document: FrameleafDiscoveryDocument,
    link: FrameleafCloudLink,
    needed: { until: string },
  ): Promise<{ result: 'rotated' | 'key-retired' | 'retry'; retryAfterMs: number }> {
    try {
      const candidate = await this.resolveCandidate(cloudUrl, link, (now) => this.hoursUntil(needed.until, now));
      if (candidate === 'unknown') {
        return { result: 'retry', retryAfterMs: 0 };
      }
      if (candidate !== 'accepted') {
        // a fresh token, asserted by the key that signs the proof: the cloud requires both from the same key
        this.frameleafCloudRepository.forget();
        await this.rotateKey(cloudUrl, document, link, needed);
      }
      this.logger.log('Replaced the identity key after the last rotation left a key that could not be read');
      return { result: 'rotated', retryAfterMs: 0 };
    } catch (error) {
      if (this.rotationRefusal(error) === 'key-retired') {
        return { result: 'key-retired', retryAfterMs: 0 };
      }
      this.logger.warn(`Could not replace the identity key after one that could not be read: ${error}`);
      const retryAfterMs = error instanceof FrameleafCloudError ? (error.retryAfterSeconds ?? 0) * 1000 : 0;
      return { result: 'retry', retryAfterMs };
    }
  }

  /** Whether the current identity key is no longer `kid` (another worker rotated meanwhile). */
  private async keyChangedSince(kid: string) {
    try {
      return (await loadInstanceIdentity(this.gatewayDeps())).kid !== kid;
    } catch (error) {
      this.logger.warn(`Could not read the identity key state: ${error}`);
      return false;
    }
  }

  /** Whether a recovery after a key that could not be read is still open (FL-175). */
  private async keyRecoveryOpen() {
    try {
      return !!(await loadInstanceIdentity(this.gatewayDeps())).rotationNeeded;
    } catch (error) {
      this.logger.warn(`Could not read the identity key state: ${error}`);
      return false;
    }
  }

  /** The recovery audit event; a failure to record it never changes the recovery's outcome. */
  private async auditKeyRecovery(detail: 'rotated' | 'retrying' | 'window-closed') {
    try {
      await this.audit(AdminAuditAction.CloudKeyRecoveryRotation, detail, undefined);
    } catch (error) {
      this.logger.warn(`Could not record the identity key recovery (${detail}): ${error}`);
    }
  }

  /** Hours from `now` to `until`; pass the `now` the deadline is later stamped from, so it lands exactly on `until`. */
  private hoursUntil(until: string, now = Date.now()) {
    return Math.max(0, (Date.parse(until) - now) / (60 * 60 * 1000));
  }

  /**
   * Why the cloud refused a key rotation (FC-19 error codes of the nonce and rotate endpoints):
   * - `key_retired` (401): the proof or client-assertion key is revoked or past its window; relink.
   * - `nonce_invalid` (401): unknown, reused or expired nonce; one retry with a fresh nonce.
   * - `rate-limited` (429, with Retry-After in seconds): more than three rotations an hour.
   * The contract fixtures (packages/contracts fixtures/errors/key-retired.json, nonce-invalid.json,
   * rotation-rate-limited.json) arrive with FC-19. Only a 401 without an envelope code (the token
   * endpoint's OAuth errors, or an older cloud) falls back to reading "nonce" in the message, and
   * counts as the key no longer accepted only for `invalid_client`; anything else (such as
   * `invalid_grant` from clock skew) only backs off.
   */
  private rotationRefusal(error: unknown): 'key-retired' | 'nonce-invalid' | 'rate-limited' | null {
    if (!(error instanceof FrameleafCloudError)) {
      return null;
    }
    const code = error.envelope?.code;
    if (code === 'key_retired') {
      return 'key-retired';
    }
    if (code === 'nonce_invalid') {
      return 'nonce-invalid';
    }
    if (code === 'rate-limited' || error.status === 429) {
      return 'rate-limited';
    }
    // a DPoP nonce challenge (FL-178) the one retry did not satisfy is not a rotation nonce refusal
    if (code || error.status !== 401 || error.oauth?.error === USE_DPOP_NONCE) {
      return null;
    }
    if (/nonce/i.test(`${error.oauth?.error ?? ''} ${error.message}`)) {
      return 'nonce-invalid';
    }
    return error.oauth?.error === 'invalid_client' ? 'key-retired' : null;
  }

  /**
   * The previous key's window closed before a recovery rotation finished: the server must link again.
   * The repeat rotation is forgotten; linking again registers the current key.
   */
  private async keyRecoveryClosed(link: FrameleafCloudLink): Promise<FrameleafCloudLink> {
    await this.clearKeyRecovery();
    await this.auditKeyRecovery('window-closed');
    this.logger.error('The identity key could not be replaced before the previous key expired; link this server again');
    this.notify({
      level: NotificationLevel.Error,
      title: 'Link this server to Frameleaf again',
      description:
        'This server’s identity key could not be replaced before its previous key expired, so Frameleaf Cloud no longer accepts it. Open Settings → Frameleaf Cloud → Account & link, unlink and link again. Nothing on this server is removed.',
      systemTemplate: { version: 1, key: 'cloud-identity-key-expired', args: {} },
      dedupeKey: 'frameleaf-cloud:identity-key-expired',
      dedupeDays: 1,
    });
    return {
      ...link,
      heartbeat: {
        ...link.heartbeat,
        failures: link.heartbeat?.failures ?? 0,
        relinkRequested: true,
        keyRecovery: { closed: true },
      },
    };
  }

  /** FL-175: forget a repeat rotation after a key that could not be read (linking again, unlinking, expiry). */
  private async clearKeyRecovery() {
    await this.databaseRepository.withLock(DatabaseLock.FrameleafIdentity, async () => {
      await this.instanceIdentityRepository.clearRotationNeeded(identityDirectory(this.configRepository));
      await loadInstanceIdentityLocked(this.gatewayDeps());
    });
  }

  /**
   * Key rotation: nonce, then the new key with a proof signed by the current key. `recovery` is set
   * for the rotation after a damaged key (FL-175): the previous key keeps its original retire deadline
   * (`until`), which the cloud never extends, so the local record keeps it too.
   */
  private async rotateKey(
    cloudUrl: string,
    document: FrameleafDiscoveryDocument,
    link: FrameleafCloudLink,
    recovery?: { until: string },
  ) {
    try {
      await this.rotateKeyOnce(cloudUrl, document, link, recovery);
    } catch (error) {
      if (this.rotationRefusal(error) !== 'nonce-invalid') {
        throw error;
      }
      // FC-19: the nonce was unknown, reused or expired; one more try with a fresh one, then the caller's backoff
      this.logger.warn(`Frameleaf Cloud refused the key rotation nonce; trying once more with a fresh one: ${error}`);
      await this.rotateKeyOnce(cloudUrl, document, link, recovery);
    }
  }

  private async rotateKeyOnce(
    cloudUrl: string,
    document: FrameleafDiscoveryDocument,
    link: FrameleafCloudLink,
    recovery?: { until: string },
  ) {
    const endpoints = linkEndpoints(document);
    const { token } = await this.apiToken(cloudUrl, link);
    const { nonce } = await this.frameleafCloudRepository.requestJson(keyNonceSchema, {
      url: endpoints.keyNonce,
      dpop: token,
    });
    // under the identity lock, so no other worker loads the key while it is being swapped; the swap
    // itself survives a crash (InstanceIdentityRepository.recoverRotation). The identity is loaded
    // under the same lock, so the proof is signed by the key that is current at this moment.
    await this.databaseRepository.withLock(DatabaseLock.FrameleafIdentity, async () => {
      const identity = await loadInstanceIdentityLocked(this.gatewayDeps());
      if (recovery && !identity.rotationNeeded) {
        // another worker finished the recovery meanwhile
        return;
      }
      if (identity.kid !== token.signer.kid) {
        // FC-19 needs the proof, the token's assertion and its DPoP proofs from one key (FL-178)
        throw new Error('The identity key changed while this rotation was being prepared; it is tried again later');
      }
      const now = Date.now();
      const retireHours = recovery ? this.hoursUntil(recovery.until, now) : KEY_RETIRE_HOURS;
      const rotated = await this.instanceIdentityRepository.rotate(
        identity,
        async (newJwk, signWithCurrent) => {
          await this.frameleafCloudRepository.requestJson(z.unknown(), {
            method: 'POST',
            url: endpoints.keyRotate,
            dpop: token,
            body: { newJwk, proof: signWithCurrent({ nonce, jkt: newJwk.kid }) },
          });
        },
        retireHours,
        now,
        // only a refusal the cloud answered deletes the new key; a lost answer keeps it as the candidate
        (error) =>
          error instanceof FrameleafCloudError && error.status !== null && error.status >= 400 && error.status < 500,
      );
      this.frameleafCloudRepository.forget();
      await this.systemMetadataRepository.set(SystemMetadataKey.FrameleafInstance, rotated);
    });
  }

  /**
   * The cloud refused the current key (`invalid_client`). If a rotation left a candidate key (its
   * answer was lost), ask the cloud for a token with that key: when it is accepted the rotation is
   * finished and the link lives on; when it is refused too, the candidate is discarded and the
   * refusal stands. Returns whether the refusal must not be treated as a revoke (yet).
   */
  private async tryCandidateKey(cloudUrl: string, link: FrameleafCloudLink): Promise<boolean> {
    const answer = await this.resolveCandidate(cloudUrl, link, () => KEY_RETIRE_HOURS);
    return answer === 'accepted' || answer === 'unknown';
  }

  /**
   * Ask the cloud whether it holds the candidate key, with a token asserted by that key: promote it
   * when accepted (the key it replaces retires for `retireHours()`), discard it when refused, keep it
   * when there is no clear answer (it lasts at most a day). `none` when there is no candidate.
   */
  private async resolveCandidate(
    cloudUrl: string,
    link: FrameleafCloudLink,
    retireHours: (now: number) => number,
  ): Promise<'none' | 'accepted' | 'refused' | 'unknown'> {
    const instanceId = link.instanceId;
    if (!instanceId) {
      return 'none';
    }
    return this.databaseRepository.withLock(DatabaseLock.FrameleafIdentity, async () => {
      // already under the identity lock, which is not re-entrant
      const identity = await loadInstanceIdentityLocked(this.gatewayDeps());
      if (!identity.candidate) {
        return 'none';
      }
      this.frameleafCloudRepository.forget();
      try {
        const document = await this.discover(cloudUrl);
        const signer = await this.instanceIdentityRepository.candidateSigner(identity);
        try {
          await this.frameleafCloudRepository.accessToken(document, instanceId, document.api, signer);
        } catch (error) {
          // FL-178: the token endpoint answered success but this server refused the token it issued (not
          // DPoP-bound, bound to another key, or unreadable). The cloud only issues a token after checking
          // the client assertion against a key it holds for this server, so it holds the candidate: that
          // counts as accepted. Promoting keeps the current key as retiring, so nothing is lost, while
          // treating it as unclear would ask again every check-in until the candidate expired with the
          // only key the cloud may still accept.
          if (!this.isIssuedButRefused(error)) {
            throw error;
          }
          this.logger.warn(
            `Frameleaf Cloud accepted the candidate identity key, but its token was not usable: ${error}`,
          );
        }
      } catch (error) {
        this.frameleafCloudRepository.forget();
        // key_retired (FC-19): the cloud retired or revoked this key, which is a refusal too
        if (!this.isRevocation(error) && cloudErrorCode(error) !== CloudErrorCode.KeyRetired) {
          // no clear answer: keep the candidate (at most a day) and ask again at the next check-in
          return 'unknown';
        }
        await this.systemMetadataRepository.set(
          SystemMetadataKey.FrameleafInstance,
          await this.instanceIdentityRepository.discardCandidate(identity),
        );
        return 'refused';
      }
      this.frameleafCloudRepository.forget();
      const now = Date.now();
      const promoted = await this.instanceIdentityRepository.promoteCandidate(identity, retireHours(now), now);
      await this.systemMetadataRepository.set(SystemMetadataKey.FrameleafInstance, promoted);
      this.logger.log('Frameleaf Cloud holds the new identity key after all; the key rotation is finished');
      return 'accepted';
    });
  }

  /**
   * Remove the retired key once its window closed. Decided from disk under the identity lock (the
   * retiring key and its sidecar, not the stored record), so a rotation in another worker can never
   * lose its retiring key to an older decision (FL-175).
   */
  private async removeRetiredKey() {
    await this.databaseRepository.withLock(DatabaseLock.FrameleafIdentity, async () => {
      const identity = await loadInstanceIdentityLocked(this.gatewayDeps());
      if (identity.retiring && Date.parse(identity.retiring.until) <= Date.now()) {
        await this.systemMetadataRepository.set(
          SystemMetadataKey.FrameleafInstance,
          await this.instanceIdentityRepository.removeRetired(identityDirectory(this.configRepository), identity),
        );
      }
    });
  }

  // ------------------------------------------------------------------ helpers

  private requireCloudUrl(): string {
    const cloudUrl = this.configRepository.getEnv().frameleafCloud.url;
    if (!cloudUrl) {
      throw new BadRequestException('Frameleaf Cloud is not configured on this server (FRAMELEAF_CLOUD_URL is unset)');
    }
    return cloudUrl;
  }

  private async readLink(cloudUrl: string): Promise<FrameleafCloudLink | null> {
    const link = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudLink);
    return link && link.cloudUrl === cloudUrl ? link : null;
  }

  private async saveLink(
    link: FrameleafCloudLink,
    topic: FrameleafCloudTopic | null,
    options: { replaceAuthority?: boolean; expected?: FrameleafCloudLink | null } = {},
  ): Promise<boolean> {
    const saved = await this.databaseRepository.withLock(DatabaseLock.FrameleafLinkAuthority, async () => {
      const stored = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudLink);
      const current = stored?.cloudUrl === link.cloudUrl ? stored : null;
      if (this.configRepository.getEnv().frameleafCloud.url !== link.cloudUrl) return false;
      if (Object.hasOwn(options, 'expected') && !isEqual(linkAttempt(current), linkAttempt(options.expected)))
        return false;
      if (link.status === 'linked' && !options.replaceAuthority && !isEqual(linkAttempt(current), linkAttempt(link)))
        return false;
      // Pending/background results must not roll back preferences changed while their request waited.
      const permissions = current?.cloudUrl === link.cloudUrl ? permissionsOf(current) : permissionsOf(link);
      await this.systemMetadataRepository.set(SystemMetadataKey.FrameleafCloudLink, { ...link, permissions });
      return true;
    });
    if (saved && topic) {
      await this.broadcast(topic);
    }
    return saved;
  }

  /** Tell open admin pages that something changed; only the topic travels. */
  async broadcast(topic: FrameleafCloudTopic) {
    try {
      for (const admin of await this.userRepository.getAdmins()) {
        this.websocketRepository.clientSend('on_frameleaf_cloud', admin.id, { topic });
      }
    } catch (error) {
      this.logger.warn(`Could not tell administrators about a Frameleaf Cloud change: ${error}`);
    }
  }

  /**
   * FL-301: who hears each backup plan notice. A tier-overflow case goes to the server owner's devices
   * only (the administrator signed in with the Frameleaf account the server is linked to); a full plan to
   * every administrator, except the owner while their own case already says so. Notices nobody can get
   * yet are dropped; a failed lookup drops them all and never fails the check-in.
   */
  private async addressBackupPlan(
    link: FrameleafCloudLink,
    notices: BackupPlanNotice[],
    signal: BackupPlanSignal | null | undefined,
  ): Promise<Array<BackupPlanNotice & { userIds: string[] }>> {
    if (notices.length === 0) {
      return [];
    }
    try {
      const admins = await this.userRepository.getAdmins();
      const ownerLink = link.accountId ? await this.frameleafAccountRepository.getLinkBySub(link.accountId) : undefined;
      const ownerId = admins.find(({ id }) => id === ownerLink?.userId)?.id;
      return notices
        .map((notice) => ({
          ...notice,
          userIds:
            notice.audience === 'owner'
              ? ownerId
                ? [ownerId]
                : []
              : admins.map(({ id }) => id).filter((id) => !(signal?.tierOverflow && id === ownerId)),
        }))
        .filter(({ userIds }) => userIds.length > 0);
    } catch (error) {
      this.logger.warn(`Could not tell who hears about the Frameleaf backup plan: ${error}`);
      return [];
    }
  }

  private notifyBackupPlan({
    key,
    audience,
    title,
    body,
    data,
    systemTemplate,
    userIds,
  }: BackupPlanNotice & { userIds: string[] }) {
    if (audience === 'admins') {
      this.notify({
        level: NotificationLevel.Warning,
        title,
        description: body,
        systemTemplate,
        dedupeKey: `frameleaf-cloud:${key}`,
      });
    }
    this.eventRepository
      .emit('PushNotify', {
        type: PushEventType.BackupNeedsAttention,
        userIds,
        title,
        body,
        data,
        systemTemplate,
        dedupeKey: key,
      })
      .catch((error) => this.logger.warn(`Could not push the Frameleaf backup plan notice: ${error}`));
  }

  private notify(notice: {
    level: NotificationLevel;
    title: string;
    description: string;
    dedupeKey: string;
    dedupeDays?: number;
    /** FL-406: every notice here renders in each administrator's language; title/description stay the English fallback. */
    systemTemplate: SystemNotificationTemplate;
  }) {
    this.eventRepository.emit('AdminNotify', { type: NotificationType.SystemMessage, ...notice }).catch((error) => {
      this.logger.warn(`Could not notify administrators: ${error}`);
    });
  }

  private async audit(action: AdminAuditAction, detail: string | null, actorId: string | undefined) {
    const admins = await this.userRepository.getAdmins();
    const subject = (actorId && admins.find((admin) => admin.id === actorId)) || admins[0];
    if (!subject) {
      return;
    }
    await this.recordAdminEvents([
      { userId: subject.id, actorId: actorId ?? null, action, subject: subject.name, detail },
    ]);
  }

  private async discover(cloudUrl: string) {
    return this.frameleafCloudRepository.discovery(cloudUrl);
  }

  /**
   * A DPoP-bound access token for the cloud API (FL-178), minted with this server's current key, which
   * then signs every call's proof: during a recovery after a damaged key (FL-175) that is the previous
   * key, for the cloud the retiring one. Never a candidate or next key; only `resolveCandidate` mints
   * with a candidate, deliberately (FC-19 refuses a retiring key's rotation once the active key was used).
   */
  private async apiToken(cloudUrl: string, link: FrameleafCloudLink) {
    if (!link.instanceId) {
      throw new BadRequestException('This server is not linked');
    }
    const document = await this.discover(cloudUrl);
    await loadInstanceIdentity(this.gatewayDeps());
    const token = await this.frameleafCloudRepository.accessToken(
      document,
      link.instanceId,
      document.api,
      this.instanceIdentityRepository.currentSigner(),
    );
    return { document, token };
  }

  private gatewayDeps() {
    return {
      configRepository: this.configRepository,
      databaseRepository: this.databaseRepository,
      systemMetadataRepository: this.systemMetadataRepository,
      instanceIdentityRepository: this.instanceIdentityRepository,
      frameleafCloudRepository: this.frameleafCloudRepository,
    };
  }

  private async serverIdentity() {
    const config = await this.getConfig({ withCache: true });
    return { name: config.server.name?.trim() || 'Frameleaf server' };
  }

  private platform() {
    return `${platform()}/${arch()}`;
  }

  private after(now: number, seconds: number) {
    return new Date(now + seconds * 1000).toISOString();
  }
}
