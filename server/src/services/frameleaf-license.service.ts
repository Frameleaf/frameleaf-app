import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import z from 'zod';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { FrameleafLicense, FrameleafLicenseStore } from 'src/types.js';
import { FRAMELEAF_LICENSE_KEYS } from 'src/constants.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import {
  LINK_CODE_PATTERN,
  LicenseActivateDto,
  LicenseCertificateDto,
  LicenseCheckoutDto,
  LicenseCheckoutResponseDto,
  LicenseLinkCodeDto,
  LicenseLinkCodeResponseDto,
  LicenseProductsResponseDto,
  LicenseStatusResponseDto,
} from 'src/dtos/frameleaf-license.dto.js';
import { LicenseResponseDto } from 'src/dtos/license.dto.js';
import {
  AdminAuditAction,
  DatabaseLock,
  FrameleafWorker,
  JobName,
  JobStatus,
  NotificationLevel,
  NotificationType,
  Permission,
  QueueName,
  SystemMetadataKey,
  UserMetadataKey,
} from 'src/enum.js';
import { FrameleafCloudPublicCall } from 'src/repositories/frameleaf-cloud.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { isGranted } from 'src/utils/access.js';
import { FRAMELEAF_BUILD_CHANNEL, FrameleafBuildChannel } from 'src/utils/frameleaf-build-channel.js';
import { CLOUD_GATES } from 'src/utils/frameleaf-cloud-gates.js';
import { loadInstanceIdentity, readCloudLink } from 'src/utils/frameleaf-cloud-gateway.js';
import {
  CloudErrorCode,
  FrameleafCloudError,
  accountStoreUrl,
  cloudAddressProblem,
  cloudErrorCode,
  storeAddress,
} from 'src/utils/frameleaf-cloud.js';
import { ExtraLicenseKeys, extraLicenseKeysLog, loadExtraLicenseKeys } from 'src/utils/frameleaf-license-extra-keys.js';
import {
  BUNDLED_PRICING,
  LicenseSigningKey,
  certificateKind,
  certificateProblem,
  checkLicenseKey,
  effectivePricing,
  entitlementFlags,
  isLicensed,
  isRefreshDue,
  licenseKeyProblem,
  licenseStatus,
  nextRefreshAt,
  verifyLicenseCertificate,
} from 'src/utils/frameleaf-license.js';
import { handlePromiseError } from 'src/utils/misc.js';

/**
 * Bundled price snapshots in US dollars, matching the prices Frameleaf Cloud records (owner decision,
 * 2026-09-25): a plan is $9.99 a month or $99.90 a year and includes 1 TB of cloud backup.
 */
export const LICENSE_PRODUCTS = Object.freeze([
  { id: 'cloud-monthly', kind: 'plan', period: 'month', priceUsd: 9.99 },
  { id: 'cloud-annual', kind: 'plan', period: 'year', priceUsd: 99.9 },
  { id: 'supporter-server', kind: 'supporter', period: 'one-time', priceUsd: 100 },
  { id: 'supporter-individual', kind: 'supporter', period: 'one-time', priceUsd: 25 },
  // AI credit presets (never discounted); the store also takes $20 to $500 (docs/ai-wallet.md)
  { id: 'credit-25', kind: 'credit', period: 'one-time', priceUsd: 25 },
  { id: 'credit-50', kind: 'credit', period: 'one-time', priceUsd: 50 },
  { id: 'credit-100', kind: 'credit', period: 'one-time', priceUsd: 100 },
] as const);

/** A plan includes this much cloud backup; more is sold in whole blocks at this rate per TB a month. */
export const CLOUD_BACKUP_PRICE = Object.freeze({ includedTb: 1, blockTb: 1, usdPerTbMonth: 9.99 });

/**
 * The bundled share a Server licence takes off plans, used until Frameleaf Cloud publishes one on a
 * heartbeat. AI credit and extra backup blocks are never discounted (FL-156).
 */
export const LICENSED_DISCOUNT = BUNDLED_PRICING.licensedDiscountPercent / 100;

const certificateResponseSchema = z.object({
  certificate: z
    .string()
    .min(1)
    .max(64 * 1024),
  activationId: z.string().max(200).optional(),
});
/** FC-152: what the cloud answers a combined checkout with. */
const checkoutResponseSchema = z.object({
  checkoutId: z.string().min(1).max(200),
  url: z.string().min(1).max(2048),
  expiresAt: z.string().max(64),
});
/** The complete current set: a plan certificate when present, then one per key activation; empty is valid. */
const refreshResponseSchema = z.object({
  certificates: z
    .array(
      z
        .string()
        .min(1)
        .max(64 * 1024),
    )
    .max(10),
});

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
/** A personal licence's uniqueness key, from its licence id: the same whether the key was pasted or redeemed. */
const licenceKeySha256 = (licenceId: string) => sha256(`lic:${licenceId}`);

/**
 * FL-177: Frameleaf Cloud refused an activation because this server's ID is already registered
 * with a different identity key (409 `instance-id-taken`), usually after the key was replaced here.
 */
export const IDENTITY_KEY_MISMATCH_MESSAGE =
  'This server’s identity key does not match the one Frameleaf Cloud has registered for it. Link this server again from Settings → Frameleaf Cloud → Account & link, then activate the key.';

/**
 * CLD-004: the cloud's link-code refusals ("Licence link codes" in the instance contract). The cloud's
 * own message is shown when it sends one (these are the fallbacks), always followed by the way that
 * works without the cloud: pasting the key.
 */
const LINK_CODE_REFUSALS: Record<string, string> = {
  link_code_not_found: 'This link from your Frameleaf account is not valid. Open it again from My licences.',
  link_code_expired: 'This link from your Frameleaf account has expired. Open it again from My licences.',
  link_code_used: 'This link from your Frameleaf account was already used. Open it again from My licences.',
  link_code_wrong_account:
    'This licence belongs to a different Frameleaf account, or another server, than the one this server is linked to.',
  link_code_kind_mismatch: 'This server can’t use this kind of licence here.',
  activation_limit: 'This key is already active on another server. Deactivate it in your Frameleaf account first.',
  forbidden: 'This licence is on hold while a payment dispute is open.',
  'request-invalid': 'Frameleaf Cloud did not accept this request for this server.',
  'rate-limited': 'Too many attempts. Try again later.',
};

/** CLD-004: what every link-code refusal ends with. */
export const LINK_CODE_PASTE_KEY = 'Or paste the key under “Already have a key?” instead.';

/** CLD-004: a link code cannot be redeemed here; the key can still be pasted. */
export const LINK_CODE_UNAVAILABLE_MESSAGE =
  'Link this server to Frameleaf Cloud to use links from your Frameleaf account, or paste the key instead.';

/** CLD-004: a code that is not shaped like one is never sent to the cloud. */
export const LINK_CODE_INVALID_MESSAGE =
  'This link from your Frameleaf account isn’t valid. Paste the key under “Already have a key?” instead.';

/** CLD-004: a personal key reaching someone who may only hold a server key, or the reverse. */
const LINK_CODE_SERVER_KEY_MESSAGE =
  'This is a server key. An administrator activates it on Support Frameleaf or under Frameleaf Cloud → Licence.';

/** `POST /v1/licenses/redeem-link-code` 200: the activation's answer plus the licence's kind and last four. */
const redeemResponseSchema = certificateResponseSchema.extend({
  kind: z.enum(['server', 'individual']),
  last4: z.string().min(1).max(8),
});

/** The cloud refused a redemption only because the licence is of `kind` (the code is not consumed). */
const isKindMismatch = (error: unknown, kind: 'server' | 'individual') =>
  error instanceof FrameleafCloudError &&
  error.status === 409 &&
  cloudErrorCode(error) === 'link_code_kind_mismatch' &&
  error.envelope?.data?.kind === kind;

/** FL-1769: at most this many removed keys wait to be deactivated with the cloud. */
const MAX_PENDING_KEY_REMOVALS = 10;

/** FL-1769: the pending removals without the key just activated again, so its refreshes keep it. */
const withoutRemoval = (store: FrameleafLicenseStore, license: FrameleafLicense) => {
  const remaining = (store.pendingKeyRemovals ?? []).filter(
    (removal) => !removal.licenseId || removal.licenseId !== license.claims.lic?.id,
  );
  return remaining.length > 0 ? remaining : undefined;
};

/**
 * The pending removals without the personal activation just made, so the retry never ends it. Cloud answers the same
 * person, server and key with the same activation; the removal of another key is still sent.
 */
const withoutPersonalRemoval = (store: FrameleafLicenseStore, activationId: string | undefined, binding: string) => {
  const remaining = (store.pendingKeyRemovals ?? []).filter((removal) =>
    // an answer without an activation id cannot tell this person's removals apart: the key in use is kept
    activationId ? removal.activationId !== activationId : removal.user !== binding,
  );
  return remaining.length > 0 ? remaining : undefined;
};

/** How long a signed activation from an unlinked server may be used (the token assertions' limit). */
const ACTIVATION_PROOF_TTL_SECONDS = 120;

/**
 * Frameleaf licence certificates replace the inherited product key (FL-156, CLD-003).
 *
 * - Certificates are verified only with the keys pinned in `FRAMELEAF_LICENSE_KEYS`, plus, on a
 *   pre-release integration build only, the keys of `FRAMELEAF_LICENSE_EXTRA_JWKS_FILE`
 *   (`frameleaf-license-extra-keys.ts`). A release build never reads that file.
 * - The supporter key and the Frameleaf Cloud plan are held separately, so each can be removed alone.
 * - A daily refresh keeps them current; while it fails they stay on in grace, then the cloud flags
 *   turn off. Local data and self-hosted features never depend on any of this.
 * - Personal supporter keys (`FL-I…`) live in `public.frameleaf_user_license`.
 */
@Injectable()
export class FrameleafLicenseService extends BaseService {
  /** The pinned signing keys; a spec may pin its own. */
  protected licenseKeys: readonly LicenseSigningKey[] = FRAMELEAF_LICENSE_KEYS;
  /** The channel compiled into this build; a spec may set its own. Never read from the environment. */
  protected buildChannel: FrameleafBuildChannel = FRAMELEAF_BUILD_CHANNEL;
  /** The extra licence keys, loaded once per process (integration builds only). */
  private extraKeys?: ExtraLicenseKeys;

  /** Load (once) and log the extra licence keys setting at startup, in every worker that verifies. */
  @OnEvent({ name: 'AppBootstrap' })
  onBootstrapLicenseKeys() {
    this.extraLicenseKeys();
  }

  /** The extra licence keys this process trusts: none unless this is an integration build with a valid file. */
  private extraLicenseKeys(): readonly LicenseSigningKey[] {
    if (!this.extraKeys) {
      this.extraKeys = loadExtraLicenseKeys({
        channel: this.buildChannel,
        path: this.configRepository.getEnv().frameleafCloud.licenseExtraJwksFile,
        pinned: this.licenseKeys,
      });
      const line = extraLicenseKeysLog(this.extraKeys);
      if (line?.level === 'warn') {
        this.logger.warn(line.message);
      } else if (line?.level === 'error') {
        this.logger.error(line.message);
      }
    }
    return this.extraKeys.state === 'active' && this.buildChannel === 'integration' ? this.extraKeys.keys : [];
  }

  // ------------------------------------------------------------------ status

  async getStatus(now = Date.now()): Promise<LicenseStatusResponseDto> {
    const store = await this.readStore();
    const { cloudUrl, linked, link } = await readCloudLink(this.gatewayDeps());
    const identity = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafInstance);
    const key = store.key ? this.mapSlot(store.key, now) : null;
    const plan = store.plan ? this.mapSlot(store.plan, now) : null;
    const lead = plan ?? key;
    const leadLicense = store.plan ?? store.key;
    return {
      state: lead?.state ?? 'none',
      kind: lead?.kind ?? null,
      keyHint: key?.keyHint ?? null,
      expiresAt: lead?.expiresAt ?? null,
      graceUntil: lead?.graceUntil ?? null,
      fingerprint: {
        instanceId: (linked ? link?.instanceId : undefined) ?? identity?.instanceId ?? null,
        jkt: identity?.kid ?? null,
      },
      entitlements: entitlementFlags([store.key, store.plan], now),
      licensed: isLicensed(store, now),
      refresh: {
        refreshedAt: leadLicense?.refreshedAt ?? null,
        nextRefreshAt: leadLicense?.nextRefreshAt ?? null,
        lastError: leadLicense?.lastRefreshError ?? null,
      },
      offline: !!leadLicense && leadLicense.source === 'file',
      linked,
      configured: !!cloudUrl,
      key,
      plan,
    };
  }

  private mapSlot(license: FrameleafLicense, now: number) {
    const status = licenseStatus(license, now);
    return {
      state: status.state,
      kind: license.kind,
      source: license.source,
      keyHint: license.keyHint ?? null,
      activatedAt: license.verifiedAt,
      expiresAt: status.expiresAt?.toISOString() ?? null,
      graceUntil: status.graceUntil?.toISOString() ?? null,
      refreshedAt: license.refreshedAt ?? null,
    };
  }

  /**
   * `GET license/products`: bundled prices, the plan discounts Frameleaf Cloud published that are in
   * effect by the server clock (else the bundled ones) and the deployment's store. Makes no outbound
   * call.
   */
  async getProducts(): Promise<LicenseProductsResponseDto> {
    const storeUrl = await this.storeUrl();
    const pricing = effectivePricing(await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafPricing));
    return {
      currency: 'USD',
      pricesVersion: pricing.pricesVersion,
      licensedDiscount: pricing.licensedDiscountPercent / 100,
      individualDiscount: pricing.individualDiscountPercent / 100,
      storeUrl,
      products: LICENSE_PRODUCTS.map((product) => ({
        ...product,
        storeUrl: storeUrl ? `${storeUrl}?product=${encodeURIComponent(product.id)}` : null,
      })),
      credit: { minimumUsd: 20, maximumUsd: 500 },
      backup: { ...CLOUD_BACKUP_PRICE },
    };
  }

  /**
   * The store (FL-177, as-built decision #29): the one discovery names (`store`, on the account site),
   * as the link last recorded it or as this process already holds discovery, else `/store` on the
   * account site (`accountStoreUrl`, never the API host); none when no cloud is configured. Either way it must
   * pass the cloud address rule. Nothing is fetched here.
   */
  private async storeUrl(): Promise<string | null> {
    const cloudUrl = this.configRepository.getEnv().frameleafCloud.url;
    if (!cloudUrl) {
      return null;
    }
    const { link } = await readCloudLink(this.gatewayDeps());
    const recorded = link?.cloudUrl === cloudUrl ? storeAddress(cloudUrl, link.store) : null;
    const held = storeAddress(cloudUrl, this.frameleafCloudRepository.peekDiscovery(cloudUrl)?.store);
    return accountStoreUrl(cloudUrl, recorded ?? held);
  }

  // ------------------------------------------------------------------ server key and file

  /** `PUT admin/license/activate`: activate a server supporter key with Frameleaf Cloud. */
  async activate(auth: AuthDto, dto: LicenseActivateDto): Promise<LicenseStatusResponseDto> {
    const check = checkLicenseKey(dto.key);
    if (!check.valid) {
      throw new BadRequestException(licenseKeyProblem(check.reason));
    }
    if (check.kind !== 'server') {
      throw new BadRequestException(
        'This is a personal key. Activate it for your own account under Your preferences or Support Frameleaf.',
      );
    }
    const { certificate, activationId } = await this.activateWithCloud(check.key, {});
    const license = await this.verifyForStore(certificate, 'key', { keyHint: check.last4, activationId });
    await this.databaseRepository.withLock(DatabaseLock.FrameleafLicenseRefresh, async () => {
      const store = await this.readStore();
      await this.writeStore({ ...store, key: license, pendingKeyRemovals: withoutRemoval(store, license) });
    });
    await this.audit(auth, AdminAuditAction.LicenseActivated, check.last4);
    return this.getStatus();
  }

  /** `PUT admin/license/certificate`: install an offline licence file for this server. */
  async installCertificate(auth: AuthDto, dto: LicenseCertificateDto): Promise<LicenseStatusResponseDto> {
    const certificate = this.certificateFromFile(dto.certificate);
    const license = await this.verifyForStore(certificate, 'file', {});
    if (license.kind === 'individual') {
      throw new BadRequestException('This licence is for one person. Activate it in your own settings.');
    }
    await this.databaseRepository.withLock(DatabaseLock.FrameleafLicenseRefresh, async () => {
      const store = await this.readStore();
      await this.writeStore(
        license.kind === 'plan'
          ? { ...store, plan: license, planDeclined: undefined }
          : { ...store, key: license, pendingKeyRemovals: withoutRemoval(store, license) },
      );
    });
    await this.audit(auth, AdminAuditAction.LicenseActivated, 'file');
    return this.getStatus();
  }

  /** `DELETE admin/license`: remove the supporter key, deactivating it with the cloud when reachable. */
  async removeKey(auth: AuthDto): Promise<LicenseStatusResponseDto> {
    await this.databaseRepository.withLock(DatabaseLock.FrameleafLicenseRefresh, async () => {
      const store = await this.readStore();
      if (!store.key) {
        throw new NotFoundException('This server has no licence key');
      }
      const told = await this.deactivateWithCloud(store.key);
      // FL-1769: a key Cloud still lists as active here would come back on the next refresh; keep the
      // removal and retry it before each refresh instead
      const removal = { licenseId: store.key.claims.lic?.id ?? null, activationId: store.key.activationId ?? null };
      const pendingKeyRemovals =
        told || (!removal.licenseId && !removal.activationId)
          ? store.pendingKeyRemovals
          : [...(store.pendingKeyRemovals ?? []), removal].slice(-MAX_PENDING_KEY_REMOVALS);
      await this.writeStore({ ...store, key: null, pendingKeyRemovals });
      await this.audit(auth, AdminAuditAction.LicenseRemoved, store.key.keyHint ?? null);
    });
    return this.getStatus();
  }

  /**
   * `DELETE admin/license/plan`: remove the plan from this server; the subscription is untouched.
   * FL-1769: Cloud still lists the plan, so the removal is remembered for this link and automatic
   * refreshes leave the plan out. A checkout, a plan file, an explicit refresh or a new link takes it back.
   */
  async removePlan(auth: AuthDto): Promise<LicenseStatusResponseDto> {
    await this.databaseRepository.withLock(DatabaseLock.FrameleafLicenseRefresh, async () => {
      const store = await this.readStore();
      if (!store.plan) {
        throw new NotFoundException('This server has no Frameleaf Cloud plan');
      }
      const { link } = await readCloudLink(this.gatewayDeps());
      await this.writeStore({
        ...store,
        plan: null,
        planDeclined: { accountId: link?.accountId ?? null, linkedAt: link?.linkedAt ?? null },
      });
      await this.audit(auth, AdminAuditAction.LicenseRemoved, 'plan');
    });
    return this.getStatus();
  }

  /** FL-1769: the administrator asked for the plan again; the next refresh may store it. */
  private async acceptPlanAgain() {
    await this.databaseRepository.withLock(DatabaseLock.FrameleafLicenseRefresh, async () => {
      const store = await this.readStore();
      if (store.planDeclined) {
        await this.writeStore({ ...store, planDeclined: undefined });
      }
    });
  }

  /**
   * `POST admin/license/checkout` (FL-544, FC-152): start the combined licence-and-plan purchase for
   * this linked server. The cloud answers with the store page; the buyer signs into the account that
   * owns this server and pays there. An Individual licence is bound to the person asking, with the same
   * fingerprint a personal key uses. The plan and licence arrive on the next licence refresh.
   */
  async startCheckout(auth: AuthDto, dto: LicenseCheckoutDto): Promise<LicenseCheckoutResponseDto> {
    const { cloudUrl, linked, link } = await readCloudLink(this.gatewayDeps());
    if (!cloudUrl || !linked || !link?.instanceId) {
      throw new BadRequestException(CLOUD_GATES.linkFirst);
    }
    const identity = await loadInstanceIdentity(this.gatewayDeps());
    const body = {
      licence: dto.licence,
      plan: dto.plan,
      ...(dto.licence === 'supporter-individual'
        ? { userFingerprint: sha256(`${identity.instanceId}${auth.user.id}`) }
        : {}),
    };
    let answer: z.infer<typeof checkoutResponseSchema>;
    try {
      const { document, token } = await this.apiToken(cloudUrl, link.instanceId);
      answer = await this.frameleafCloudRepository.requestJson(checkoutResponseSchema, {
        method: 'POST',
        url: `${document.api.replace(/\/+$/, '')}/v1/billing/licensed-checkout`,
        dpop: token,
        body,
      });
    } catch (error) {
      if (error instanceof FrameleafCloudError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
    // the page must be on the cloud, like every other address the cloud names
    const problem = cloudAddressProblem(cloudUrl, 'checkout', answer.url);
    if (problem) {
      throw new BadRequestException(problem);
    }
    // FL-1769: buying a plan for this server is asking for it here again
    await this.acceptPlanAgain();
    return answer;
  }

  /** `POST admin/license/refresh`: ask Frameleaf Cloud for current certificates now. */
  async refreshNow(): Promise<LicenseStatusResponseDto> {
    const store = await this.readStore();
    const { linked } = await readCloudLink(this.gatewayDeps());
    if (!linked) {
      throw new BadRequestException(
        store.key?.source === 'file' || store.plan?.source === 'file'
          ? 'This licence came from a file. Install a newer file to update it.'
          : CLOUD_GATES.linkFirst,
      );
    }
    // FL-1769: an administrator asking for current certificates takes a plan they stopped using back
    await this.databaseRepository.withLock(DatabaseLock.FrameleafLicenseRefresh, () =>
      this.refresh(true, Date.now(), { acceptPlan: true }),
    );
    const after = await this.readStore();
    const error = after.plan?.lastRefreshError ?? after.key?.lastRefreshError;
    if (
      error &&
      after.plan?.refreshedAt === store.plan?.refreshedAt &&
      after.key?.refreshedAt === store.key?.refreshedAt
    ) {
      throw new ConflictException(error);
    }
    return this.getStatus();
  }

  // ------------------------------------------------------------------ daily refresh

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  onBootstrap() {
    this.cronRepository.create({
      name: 'frameleafLicenseRefresh',
      expression: '17 * * * *',
      onTick: () =>
        handlePromiseError(this.jobRepository.queue({ name: JobName.FrameleafLicenseRefresh, data: {} }), this.logger),
      start: true,
    });
  }

  @OnJob({ name: JobName.FrameleafLicenseRefresh, queue: QueueName.BackgroundTask })
  async handleRefresh({ force }: { force?: boolean } = {}): Promise<JobStatus> {
    return this.databaseRepository.withLock(DatabaseLock.FrameleafLicenseRefresh, async () => {
      const { linked } = await readCloudLink(this.gatewayDeps());
      if (linked) {
        await this.refresh(!!force);
      } else {
        // an unlinked server signs its removals, so a refused or unreachable one is retried here
        await this.retryKeyRemovals(await this.readStore());
      }
      await this.noticeStateChange();
      return JobStatus.Success;
    });
  }

  /** FL-1769: tell Cloud about keys removed while it was unreachable; answers the store without those it took. */
  private async retryKeyRemovals(store: FrameleafLicenseStore) {
    if (!store.pendingKeyRemovals?.length) {
      return store;
    }
    const stillPending: NonNullable<FrameleafLicenseStore['pendingKeyRemovals']> = [];
    for (const removal of store.pendingKeyRemovals) {
      const told = await this.deactivateWithCloud(null, removal);
      if (!told) {
        stillPending.push(removal);
      }
    }
    if (stillPending.length === store.pendingKeyRemovals.length) {
      return store;
    }
    const next = { ...store, pendingKeyRemovals: stillPending.length > 0 ? stillPending : undefined };
    await this.writeStore(next);
    return next;
  }

  /**
   * Refresh every certificate that is due (or all, when forced) with `POST /v1/licenses/refresh`.
   * A failure is kept on the certificate; its state then moves into grace by itself.
   */
  private async refresh(force: boolean, now = Date.now(), options: { acceptPlan?: boolean } = {}) {
    let store = await this.readStore();
    const { cloudUrl, link, linked } = await readCloudLink(this.gatewayDeps());
    // FC-62: the staff-set interval in the discovery document this process holds (read again within the hour)
    const interval = cloudUrl
      ? this.frameleafCloudRepository.peekDiscovery(cloudUrl)?.intervals?.entitlementRefreshSec
      : null;
    // only a certificate this server holds can be due (FC-62: one held alone no longer refreshes every tick)
    const heldCertificates = [store.key, store.plan].filter((license): license is FrameleafLicense => !!license);
    const due =
      force ||
      heldCertificates.length === 0 ||
      heldCertificates.some((license) => isRefreshDue(license, now, interval));
    if (!linked || !cloudUrl || !link?.instanceId) {
      return;
    }
    // FL-1769: a key removed here is never taken back from this answer, even one Cloud just confirmed
    const removedKeys = new Set(
      (store.pendingKeyRemovals ?? []).map((removal) => removal.licenseId).filter((id): id is string => !!id),
    );
    // FL-1769: tell Cloud about keys removed while it was unreachable before asking what is active, and every hour
    // even while no certificate is due
    store = await this.retryKeyRemovals(store);
    if (!due) {
      return;
    }
    const declined = store.planDeclined;
    const planDeclined =
      !options.acceptPlan &&
      !!declined &&
      declined.accountId === (link.accountId ?? null) &&
      declined.linkedAt === (link.linkedAt ?? null);
    let nextStore: FrameleafLicenseStore;
    try {
      const { document, token } = await this.apiToken(cloudUrl, link.instanceId);
      const response = await this.frameleafCloudRepository.requestJson(refreshResponseSchema, {
        method: 'POST',
        url: `${document.api.replace(/\/+$/, '')}/v1/licenses/refresh`,
        dpop: token,
        body: {
          instanceId: link.instanceId,
          certificates: [store.key, store.plan].filter(Boolean).map((license) => license!.claims.jti ?? null),
        },
      });
      // The answer replaces the complete held set, including omitted plans and keys. An account that
      // never subscribed may have no plan certificate; an ended plan is represented by a signed empty plan.
      let plan: FrameleafLicense | null = null;
      let key: FrameleafLicense | null = null;
      for (const certificate of response.certificates) {
        const license = await this.verifyForStore(certificate, 'account', {}, now);
        switch (license.kind) {
          case 'plan': {
            if (!planDeclined) {
              plan ??= { ...license, source: store.plan?.source === 'file' ? 'file' : 'account' };
            }
            break;
          }
          case 'server': {
            if (license.claims.lic?.id && removedKeys.has(license.claims.lic.id)) {
              // removed here; Cloud has not heard yet
              break;
            }
            // this server holds one key certificate: the activation of the key it already holds, else the first
            const sameKey = !!store.key && store.key.claims.lic?.id === license.claims.lic?.id;
            if (!key || sameKey) {
              key = {
                ...license,
                source: 'key',
                keyHint: (sameKey ? store.key?.keyHint : undefined) ?? license.keyHint,
                activationId: sameKey ? store.key?.activationId : undefined,
              };
            }
            break;
          }
          case 'individual': {
            // a personal key is held per person (users/me/license), never as this server's certificate
            break;
          }
        }
      }
      if (store.key && !key) {
        this.logger.log(
          'Frameleaf Cloud no longer lists the key activation on this server; its certificate is removed',
        );
      }
      const refreshEvery = document.intervals?.entitlementRefreshSec;
      const stamp = (license: FrameleafLicense | null) =>
        license && {
          ...license,
          refreshedAt: new Date(now).toISOString(),
          lastRefreshError: undefined,
          nextRefreshAt: nextRefreshAt(license.claims, Math.random, refreshEvery, Math.floor(now / 1000)).toISOString(),
        };
      nextStore = {
        ...store,
        key: stamp(key),
        plan: stamp(plan),
        planDeclined: options.acceptPlan ? undefined : store.planDeclined,
      };
    } catch (error) {
      const message =
        error instanceof FrameleafCloudError || error instanceof BadRequestException ? error.message : String(error);
      this.logger.warn(`Frameleaf licence refresh failed: ${message}`);
      const retry = new Date(now + 60 * 60 * 1000).toISOString();
      const fail = (license: FrameleafLicense | null) =>
        license ? { ...license, lastRefreshError: message, nextRefreshAt: retry } : license;
      nextStore = { ...store, key: fail(store.key), plan: fail(store.plan) };
    }
    // Issuer work finishes before locking publication; a replacement link cannot inherit this answer.
    await this.databaseRepository.withLock(DatabaseLock.FrameleafLinkAuthority, async () => {
      const current = await readCloudLink(this.gatewayDeps());
      if (
        !current.linked ||
        !current.link ||
        current.cloudUrl !== cloudUrl ||
        current.link.instanceId !== link.instanceId ||
        current.link.accountId !== link.accountId ||
        current.link.linkedAt !== link.linkedAt
      ) {
        return;
      }
      await this.writeStore(nextStore);
    });
  }

  /** Tell administrators once when the licence enters grace and once when it expires. */
  private async noticeStateChange(now = Date.now()) {
    const store = await this.readStore();
    const lead = store.plan ?? store.key;
    if (!lead) {
      return;
    }
    const { state, graceUntil } = licenseStatus(lead, now);
    if (state !== 'active' && state !== 'grace' && state !== 'expired') {
      return;
    }
    if (store.noticeState === state) {
      return;
    }
    await this.writeStore({ ...store, noticeState: state });
    if (state === 'grace') {
      await this.eventRepository.emit('AdminNotify', {
        type: NotificationType.SystemMessage,
        level: NotificationLevel.Warning,
        title: 'Your Frameleaf Cloud renewal did not go through',
        description: `Remote access and cloud backup keep working until ${graceUntil?.toISOString().slice(0, 10)}. Update your payment method in your Frameleaf account to avoid a pause. Local features are not affected.`,
        systemTemplate: graceUntil
          ? { version: 1, key: 'license-grace', args: { until: graceUntil.toISOString().slice(0, 10) } }
          : undefined,
        dedupeKey: `frameleaf-license:grace:${lead.claims.jti ?? lead.kid}`,
        dedupeDays: 30,
      });
    } else if (state === 'expired') {
      await this.eventRepository.emit('AdminNotify', {
        type: NotificationType.SystemMessage,
        level: NotificationLevel.Error,
        title: 'Your Frameleaf Cloud plan has ended',
        description:
          'Remote access and cloud backup are paused. Everything else on this server, including every photo, keeps working.',
        systemTemplate: { version: 1, key: 'license-expired', args: {} },
        dedupeKey: `frameleaf-license:expired:${lead.claims.jti ?? lead.kid}`,
        dedupeDays: 30,
      });
    }
  }

  // ------------------------------------------------------------------ personal supporter keys

  /** `GET users/me/license`: the person's own supporter key. */
  async getUserSupporter(auth: AuthDto): Promise<LicenseResponseDto> {
    const row = await this.frameleafUserLicenseRepository.get(auth.user.id);
    if (!row) {
      throw new NotFoundException();
    }
    return { kind: 'individual', keyHint: row.keyHint, activatedAt: row.activatedAt };
  }

  /** `PUT users/me/license`: activate a personal supporter key (`FL-I…`) for this account. */
  async activateUserSupporter(auth: AuthDto, dto: LicenseActivateDto): Promise<LicenseResponseDto> {
    const check = checkLicenseKey(dto.key);
    if (!check.valid) {
      throw new BadRequestException(licenseKeyProblem(check.reason));
    }
    if (check.kind !== 'individual') {
      throw new BadRequestException(
        'This is a server key. An administrator activates it under Frameleaf Cloud → Licence.',
      );
    }
    const keySha256 = sha256(check.key);
    const existing = await this.frameleafUserLicenseRepository.getByKeyHash(keySha256);
    if (existing && existing.userId !== auth.user.id) {
      throw new ConflictException('This key is already active for another account on this server.');
    }
    const identity = await loadInstanceIdentity(this.gatewayDeps());
    const binding = sha256(`${identity.instanceId}${auth.user.id}`);
    // the whole activation is under the lock, so a retried removal of this key cannot land between Cloud's answer and here
    return this.databaseRepository.withLock(DatabaseLock.FrameleafLicenseRefresh, async () => {
      const { certificate, activationId } = await this.activateWithCloud(check.key, { user: binding });
      const license = await this.verifyForStore(certificate, 'key', { keyHint: check.last4, activationId });
      if (license.kind !== 'individual') {
        throw new BadRequestException('Frameleaf Cloud returned a licence that is not a personal one.');
      }
      // the licence id is what a link-code redemption knows too, so one licence has one key in either path
      const licenceId = license.claims.lic?.id;
      const licenceSha256 = licenceId ? licenceKeySha256(licenceId) : keySha256;
      if (licenceSha256 !== keySha256) {
        const holder = await this.frameleafUserLicenseRepository.getByKeyHash(licenceSha256);
        if (holder && holder.userId !== auth.user.id) {
          throw new ConflictException('This key is already active for another account on this server.');
        }
      }
      const row = await this.frameleafUserLicenseRepository.upsert({
        userId: auth.user.id,
        keyHint: check.last4,
        keySha256: licenceSha256,
        binding,
        certificate,
        activationId: activationId ?? null,
      });
      await this.keepPersonalActivation(activationId, binding);
      await this.userRepository.upsertMetadata(auth.user.id, {
        key: UserMetadataKey.License,
        value: { kind: 'individual', keyHint: row.keyHint, activatedAt: new Date(row.activatedAt).toISOString() },
      });
      return { kind: 'individual', keyHint: row.keyHint, activatedAt: row.activatedAt };
    });
  }

  /** Drop the pending removal of a personal key that is active again. Call it under the licence lock. */
  private async keepPersonalActivation(activationId: string | undefined, binding: string) {
    const store = await this.readStore();
    const pendingKeyRemovals = withoutPersonalRemoval(store, activationId, binding);
    if (pendingKeyRemovals?.length !== store.pendingKeyRemovals?.length) {
      await this.writeStore({ ...store, pendingKeyRemovals });
    }
  }

  // ------------------------------------------------------------------ link codes (CLD-004)

  /**
   * `POST license/link-code`: redeem a one-time link code from the Frameleaf account site. The cloud
   * activates the licence for this server directly, so the key never reaches this server or the
   * browser. Linked servers only (DPoP-bound instance token), and only while discovery advertises
   * `features.licenseLinkCode`. A non-administrator can only redeem a personal key. The code is never
   * logged or echoed.
   */
  async redeemLinkCode(auth: AuthDto, dto: LicenseLinkCodeDto): Promise<LicenseLinkCodeResponseDto> {
    // never send the cloud anything that is not shaped like a link code
    if (!LINK_CODE_PATTERN.test(dto.code)) {
      throw new BadRequestException(LINK_CODE_INVALID_MESSAGE);
    }
    // the whole activation is under the lock, so a retried removal of this key cannot land between Cloud's answer and here
    return this.databaseRepository.withLock(DatabaseLock.FrameleafLicenseRefresh, () =>
      this.redeemWithCloud(auth, dto.code),
    );
  }

  /** Redeem a link code and store what it activates. Call it under the licence lock. */
  private async redeemWithCloud(auth: AuthDto, code: string): Promise<LicenseLinkCodeResponseDto> {
    const { cloudUrl, linked, link } = await readCloudLink(this.gatewayDeps());
    if (!cloudUrl || !linked || !link?.instanceId) {
      throw new BadRequestException(LINK_CODE_UNAVAILABLE_MESSAGE);
    }
    const instanceId = link.instanceId;
    // a server key needs what `PUT admin/license/activate` needs: an administrator, and an API key only
    // when it also holds that permission
    const isAdmin =
      !!auth.user.isAdmin &&
      (!auth.apiKey || isGranted({ requested: [Permission.ServerLicenseUpdate], current: auth.apiKey.permissions }));
    const identity = await loadInstanceIdentity(this.gatewayDeps());
    const binding = sha256(`${identity.instanceId}${auth.user.id}`);
    const config = await this.getConfig({ withCache: true });
    const instanceName = config.server.name?.trim() || 'Frameleaf server';

    let answer: z.infer<typeof redeemResponseSchema>;
    try {
      const { document } = await this.apiToken(cloudUrl, instanceId);
      if (document.features?.licenseLinkCode !== true) {
        throw new BadRequestException(LINK_CODE_UNAVAILABLE_MESSAGE);
      }
      const url =
        document.endpoints?.licenseLinkCode ?? `${document.api.replace(/\/+$/, '')}/v1/licenses/redeem-link-code`;
      // The cloud binds a server key to the server and refuses `fingerprint.user` with it (422), and a
      // personal key needs `user`: the kind is unknown until the cloud answers. An administrator asks
      // for a server key first; `link_code_kind_mismatch` (409, the code is not consumed) naming a
      // personal key then asks again for this person. Anyone else asks for a personal key only.
      const redeem = async (kind: 'server' | 'individual') => {
        const { token } = await this.apiToken(cloudUrl, instanceId);
        return this.frameleafCloudRepository.requestJson(redeemResponseSchema, {
          method: 'POST',
          url,
          dpop: token,
          body: {
            code,
            fingerprint:
              kind === 'server'
                ? { instanceId, jkt: token.signer.kid }
                : { instanceId, jkt: token.signer.kid, user: binding },
            instanceName,
            allowKinds: [kind],
          },
        });
      };
      if (isAdmin) {
        try {
          answer = await redeem('server');
        } catch (error) {
          if (!isKindMismatch(error, 'individual')) {
            throw error;
          }
          answer = await redeem('individual');
        }
      } else {
        answer = await redeem('individual');
      }
    } catch (error) {
      throw this.linkCodeError(error, isAdmin);
    }

    const license = await this.verifyForStore(answer.certificate, 'key', {
      keyHint: answer.last4,
      activationId: answer.activationId,
    });
    const keyHint = license.keyHint ?? null;
    if (license.kind !== answer.kind) {
      throw new BadRequestException('Frameleaf Cloud returned a licence that does not match what it said it was.');
    }
    if (license.kind === 'server' && isAdmin) {
      const store = await this.readStore();
      await this.writeStore({ ...store, key: license, pendingKeyRemovals: withoutRemoval(store, license) });
      await this.audit(auth, AdminAuditAction.LicenseActivated, keyHint);
      return { kind: 'server', keyHint };
    }
    if (license.kind === 'individual') {
      // the key itself never reaches this server: the licence id stands in for it in the uniqueness check
      const keySha256 = licenceKeySha256(license.claims.lic?.id ?? license.claims.jti ?? answer.certificate);
      const existing = await this.frameleafUserLicenseRepository.getByKeyHash(keySha256);
      if (existing && existing.userId !== auth.user.id) {
        throw new ConflictException('This key is already active for another account on this server.');
      }
      const row = await this.frameleafUserLicenseRepository.upsert({
        userId: auth.user.id,
        keyHint: keyHint ?? '',
        keySha256,
        binding,
        certificate: answer.certificate,
        activationId: answer.activationId ?? null,
      });
      await this.keepPersonalActivation(answer.activationId, binding);
      await this.userRepository.upsertMetadata(auth.user.id, {
        key: UserMetadataKey.License,
        value: { kind: 'individual', keyHint: row.keyHint, activatedAt: new Date(row.activatedAt).toISOString() },
      });
      return { kind: 'individual', keyHint: row.keyHint };
    }
    // the cloud answered with a kind this person may not hold (it checks allowKinds too): keep nothing
    throw new BadRequestException('Frameleaf Cloud returned a licence this account cannot activate here.');
  }

  /** The person-facing refusal for a failed redemption; the code is never part of it. */
  private linkCodeError(error: unknown, isAdmin: boolean): Error {
    if (error instanceof BadRequestException || error instanceof ConflictException) {
      return error;
    }
    const code = cloudErrorCode(error);
    if (code === CloudErrorCode.InstanceIdTaken) {
      return new ConflictException(IDENTITY_KEY_MISMATCH_MESSAGE);
    }
    if (code === 'link_code_kind_mismatch' && !isAdmin) {
      return new BadRequestException(LINK_CODE_SERVER_KEY_MESSAGE);
    }
    if (error instanceof FrameleafCloudError) {
      if (error.status === 401) {
        return new BadRequestException(LINK_CODE_UNAVAILABLE_MESSAGE);
      }
      if (code && LINK_CODE_REFUSALS[code]) {
        // the cloud's own words when it sends them; a code is never echoed
        const said = (error.envelope?.message ?? '').replaceAll(/flc_[a-z0-9]*/gi, '').trim();
        return new BadRequestException(`${said || LINK_CODE_REFUSALS[code]} ${LINK_CODE_PASTE_KEY}`);
      }
      return error.status !== null && error.status < 500
        ? new BadRequestException(`Frameleaf Cloud did not accept this link. ${LINK_CODE_PASTE_KEY}`)
        : new ConflictException(`Frameleaf Cloud could not be reached. Try again later. ${LINK_CODE_PASTE_KEY}`);
    }
    return error instanceof Error ? error : new Error(String(error));
  }

  /** `DELETE users/me/license`: remove the person's key; deactivated with the cloud when reachable. */
  async removeUserSupporter(auth: AuthDto): Promise<void> {
    const row = await this.frameleafUserLicenseRepository.get(auth.user.id);
    if (row) {
      await this.databaseRepository.withLock(DatabaseLock.FrameleafLicenseRefresh, async () => {
        const removal = { licenseId: null, activationId: row.activationId, user: row.binding };
        if (!(await this.deactivateWithCloud(null, removal)) && row.activationId) {
          // kept like the server key's (FL-1769), so Cloud still hears of it once it can
          const store = await this.readStore();
          const pendingKeyRemovals = [...(store.pendingKeyRemovals ?? []), removal].slice(-MAX_PENDING_KEY_REMOVALS);
          await this.writeStore({ ...store, pendingKeyRemovals });
        }
        await this.frameleafUserLicenseRepository.delete(auth.user.id);
      });
    }
    await this.userRepository.deleteMetadata(auth.user.id, UserMetadataKey.License);
  }

  /** A removed account takes its supporter key row with it (the fork table has no foreign key). */
  @OnEvent({ name: 'UserDelete' })
  async onUserDelete({ id }: ArgOf<'UserDelete'>) {
    try {
      await this.frameleafUserLicenseRepository.delete(id);
    } catch (error) {
      this.logger.warn(`Could not remove the supporter key of a removed account: ${error}`);
    }
  }

  // ------------------------------------------------------------------ helpers

  /**
   * `POST /v1/licenses/activate {key, fingerprint {instanceId, jkt}, instanceName}`. A linked server
   * sends it as JSON with its instance token. An unlinked server has no token, so the body travels as
   * a compact JWS signed by this server's identity key (`application/jose`, header `jwk` = the public
   * key and `kid` = its thumbprint, the `jkt`),
   * with `aud` (the activation address), `iat`, `exp` and `jti` so a copy cannot be replayed; the
   * cloud binds the certificate to that key (FL-177, as-built decision #28).
   */
  private async activateWithCloud(key: string, extra: { user?: string }) {
    const { cloudUrl, linked, link } = await readCloudLink(this.gatewayDeps());
    if (!cloudUrl) {
      throw new BadRequestException(
        'Frameleaf Cloud is not set up on this server. Install a licence file from your Frameleaf account instead.',
      );
    }
    const identity = await loadInstanceIdentity(this.gatewayDeps());
    const instanceId = (linked && link?.instanceId) || identity.instanceId;
    const config = await this.getConfig({ withCache: true });
    try {
      const api = linked ? await this.apiToken(cloudUrl, instanceId) : null;
      const document = api?.document ?? (await this.frameleafCloudRepository.discovery(cloudUrl));
      const url = `${document.api.replace(/\/+$/, '')}/v1/licenses/activate`;
      // one key snapshot names the key in the fingerprint and signs the request: the DPoP token's key
      // when linked (FL-178), else the key that signs the activation JWS (FL-177 review)
      const signer = api?.token.signer ?? this.instanceIdentityRepository.currentSigner();
      const body = {
        key,
        fingerprint: { instanceId, jkt: signer.kid, ...extra },
        instanceName: config.server.name?.trim() || 'Frameleaf server',
      };
      if (api) {
        return await this.frameleafCloudRepository.requestJson(certificateResponseSchema, {
          method: 'POST',
          url,
          dpop: api.token,
          body,
        });
      }
      const issuedAt = Math.floor(Date.now() / 1000);
      // the header carries the public key (`jwk`) beside its thumbprint (`kid`): the cloud holds no key
      // for a server that was never linked, so it verifies against the header key (FL-177 review). This
      // is not a DPoP proof: an unlinked server has no instance token.
      const proof = this.instanceIdentityRepository.signJwsWithPublicKey(
        { ...body, aud: url, iat: issuedAt, exp: issuedAt + ACTIVATION_PROOF_TTL_SECONDS, jti: randomUUID() },
        { signer },
      );
      return await this.frameleafCloudRepository.requestJson(certificateResponseSchema, {
        method: 'POST',
        url,
        unauthenticated: FrameleafCloudPublicCall.UnlinkedLicense,
        raw: { contentType: 'application/jose', body: proof },
      });
    } catch (error) {
      if (cloudErrorCode(error) === CloudErrorCode.InstanceIdTaken) {
        // FL-177: this server's ID is registered with Frameleaf Cloud under another identity key
        throw new ConflictException(IDENTITY_KEY_MISMATCH_MESSAGE);
      }
      if (error instanceof FrameleafCloudError) {
        throw error.status !== null && error.status < 500
          ? new BadRequestException(error.message || 'Frameleaf Cloud did not accept this key.')
          : new ConflictException(`Frameleaf Cloud could not be reached: ${error.message}`);
      }
      throw error;
    }
  }

  /**
   * `POST /v1/licenses/deactivate`, best effort: removing a key locally never waits on the cloud.
   * Answers whether the cloud accepted it (true when there is no cloud to tell). A linked server sends
   * JSON with its instance token. An unlinked server signs the body with its identity key, as it signs
   * an activation: Cloud frees an activation bound to a server key only with that key's proof.
   */
  private async deactivateWithCloud(
    license: FrameleafLicense | null,
    extra: { activationId?: string | null; licenseId?: string | null; user?: string } = {},
  ): Promise<boolean> {
    const { cloudUrl, linked, link } = await readCloudLink(this.gatewayDeps());
    if (!cloudUrl) {
      return true;
    }
    let signed = false;
    try {
      const identity = await loadInstanceIdentity(this.gatewayDeps());
      const instanceId = (linked && link?.instanceId) || identity.instanceId;
      const api = linked ? await this.apiToken(cloudUrl, instanceId) : null;
      const document = api?.document ?? (await this.frameleafCloudRepository.discovery(cloudUrl));
      const url = `${document.api.replace(/\/+$/, '')}/v1/licenses/deactivate`;
      const body = {
        activationId: extra.activationId ?? license?.activationId ?? null,
        licenseId: extra.licenseId ?? license?.claims.lic?.id ?? null,
        fingerprint: { instanceId, ...(extra.user && { user: extra.user }) },
      };
      if (api) {
        // linked: DPoP-bound (FC-50)
        await this.frameleafCloudRepository.requestJson(z.unknown(), { method: 'POST', url, dpop: api.token, body });
        return true;
      }
      // not linked: no instance token, so the identity key signs it (the key the activation is bound to)
      const signer = this.instanceIdentityRepository.currentSigner();
      const issuedAt = Math.floor(Date.now() / 1000);
      const proof = this.instanceIdentityRepository.signJwsWithPublicKey(
        {
          ...body,
          fingerprint: { ...body.fingerprint, jkt: signer.kid },
          aud: url,
          iat: issuedAt,
          exp: issuedAt + ACTIVATION_PROOF_TTL_SECONDS,
          jti: randomUUID(),
        },
        { signer },
      );
      signed = true;
      await this.frameleafCloudRepository.requestJson(z.unknown(), {
        method: 'POST',
        url,
        unauthenticated: FrameleafCloudPublicCall.UnlinkedLicense,
        raw: { contentType: 'application/jose', body: proof },
      });
      return true;
    } catch (error) {
      this.logger.warn(`Frameleaf Cloud was not told about the removed licence: ${error}`);
      // a refusal the cloud answered (it holds no such activation, say) is final: trying again changes nothing.
      // A cloud from before signed deactivations refuses the signed body (415, or 422 as it finds no JSON); it
      // may take it once updated, so that removal is kept
      return (
        error instanceof FrameleafCloudError &&
        error.status !== null &&
        error.status >= 400 &&
        error.status < 500 &&
        ![401, 408, 429].includes(error.status) &&
        !(signed && [415, 422].includes(error.status))
      );
    }
  }

  /** Verify a certificate for this server and shape what is stored. */
  private async verifyForStore(
    certificate: string,
    source: FrameleafLicense['source'],
    extra: { keyHint?: string; activationId?: string },
    now = Date.now(),
  ): Promise<FrameleafLicense> {
    const identity = await loadInstanceIdentity(this.gatewayDeps());
    const { linked, link } = await readCloudLink(this.gatewayDeps());
    const instanceIds = [...new Set([linked ? link?.instanceId : undefined, identity.instanceId].filter(Boolean))];
    let result: ReturnType<typeof verifyLicenseCertificate> = { ok: false, reason: 'instance' };
    for (const instanceId of instanceIds) {
      result = verifyLicenseCertificate(certificate, {
        keys: [...this.licenseKeys, ...this.extraLicenseKeys()],
        instanceId: instanceId!,
        accountId: linked ? link?.accountId : null,
        jkt: identity.kid,
        now,
      });
      if (result.ok || result.reason !== 'instance') {
        break;
      }
    }
    if (!result.ok) {
      throw new BadRequestException(certificateProblem(result.reason));
    }
    return {
      certificate: certificate.trim(),
      kind: certificateKind(result.claims),
      source,
      kid: result.kid,
      keyHint: extra.keyHint ?? result.claims.lic?.last4,
      activationId: extra.activationId,
      claims: result.claims,
      verifiedAt: new Date(now).toISOString(),
      nextRefreshAt: nextRefreshAt(result.claims).toISOString(),
    };
  }

  /** A licence file is the certificate itself, or JSON holding it as `certificate`. */
  private certificateFromFile(text: string): string {
    const trimmed = text.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as { certificate?: unknown };
        if (typeof parsed.certificate === 'string') {
          return parsed.certificate;
        }
      } catch {
        // fall through to the plain refusal
      }
      throw new BadRequestException('This is not a Frameleaf licence file.');
    }
    return trimmed;
  }

  /** A DPoP-bound instance token for the cloud API, minted with this server's current key (FL-178). */
  private async apiToken(cloudUrl: string, instanceId: string) {
    const document = await this.frameleafCloudRepository.discovery(cloudUrl);
    await loadInstanceIdentity(this.gatewayDeps());
    const token = await this.frameleafCloudRepository.accessToken(
      document,
      instanceId,
      document.api,
      this.instanceIdentityRepository.currentSigner(),
    );
    return { document, token };
  }

  private async readStore(): Promise<FrameleafLicenseStore> {
    return (await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafLicense)) ?? { key: null, plan: null };
  }

  private async writeStore(store: FrameleafLicenseStore) {
    await this.systemMetadataRepository.set(SystemMetadataKey.FrameleafLicense, store);
    try {
      for (const admin of await this.userRepository.getAdmins()) {
        this.websocketRepository.clientSend('on_frameleaf_cloud', admin.id, { topic: 'license' });
      }
    } catch (error) {
      this.logger.warn(`Could not tell administrators about a licence change: ${error}`);
    }
  }

  private async audit(auth: AuthDto, action: AdminAuditAction, detail: string | null) {
    await this.recordAdminEvents([
      { userId: auth.user.id, actorId: auth.user.id, action, subject: auth.user.name, detail },
    ]);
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
}
