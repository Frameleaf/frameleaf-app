import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { cloneDeep, get, isEqual, omit, set } from 'lodash-es';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { ConfigCredentialResponseDto, ConfigCredentialUpdateDto } from 'src/dtos/config-credential.dto.js';
import type { AdminConfigDto, PublicConfigDto, SystemConfig, UserConfigDto } from 'src/dtos/config.dto.js';
import type {
  AdminConfigRevisionResponseDto,
  AdminConfigRevisionUpdateDto,
  ConfigFileActivationResponseDto,
  ConfigFileReloadDto,
  ImageDescriptionRequeueEstimateDto,
  ImageDescriptionRequeueResponseDto,
  SmartAlbumReevaluateEstimateDto,
  SmartAlbumReevaluateRequestDto,
  SmartAlbumReevaluateResponseDto,
  SystemConfigHistoryResponseDto,
} from 'src/dtos/system-config.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { MachineLearningHardwareResponse } from 'src/repositories/machine-learning.repository.js';
import type { ConfigHistoryKind } from 'src/utils/config-history.js';
import type { FrameleafVia } from 'src/utils/frameleaf-sign-in.js';
import { OnEvent } from 'src/decorators.js';
import { defaults, mapAdminConfig, mapPublicConfig, mapUserConfig } from 'src/dtos/config.dto.js';
import {
  BootstrapEventPriority,
  ConfigCredential,
  DatabaseLock,
  JobName,
  MlDestinationKind,
  QueueName,
  SystemMetadataKey,
} from 'src/enum.js';
import { currentAuth } from 'src/repositories/icloud-audit.repository.js';
import { defaultMachineLearningHardware } from 'src/repositories/machine-learning.repository.js';
import { PasskeyRepository } from 'src/repositories/passkey.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { cloudDescriptionDestination } from 'src/utils/cloud-description-batch.js';
import { credentialHistoryTitle, readConfigHistory } from 'src/utils/config-history.js';
import {
  SYSTEM_CONFIG_CHANGED_MESSAGE,
  activateFileConfig,
  clearConfigCache,
  getConfigRevision,
  initializeEffectiveConfig,
  prepareFileActivation,
  publishFileConfig,
  withEffectiveConfigWrite,
} from 'src/utils/config.js';
import { readCloudLink } from 'src/utils/frameleaf-cloud-gateway.js';
import { remoteAccessUnavailable, verifiedCustomHost } from 'src/utils/frameleaf-remote-access.js';
import { httpsOrigin, isHomeAddress, isRemoteVia, signInClient } from 'src/utils/frameleaf-sign-in.js';
import { isImageDescriptionEnabled } from 'src/utils/misc.js';
import { resolveEndpoint } from 'src/utils/ml-destination.js';
import { toPlainObject } from 'src/utils/object.js';
import { remoteAccessPublication } from 'src/utils/public-url.js';
import { wildlifeSetting } from 'src/utils/wildlife.js';

/** Fallback per-asset duration estimate before rolling worker telemetry is collected. */
const DEFAULT_DESCRIPTION_SECONDS_PER_ASSET = 1.5;

const MAX_CONFIG_WRITE_ATTEMPTS = 3;

const CONFIG_FILE_LOCKED_MESSAGE = 'Cannot update configuration while FRAMELEAF_CONFIG_FILE is in use';

const IGNORED_DESCRIPTION_DIFF_KEYS = ['pendingRequeueAt', 'lastConfigChangeAt', 'videoMomentCaptions'] as const;

/** FL-67: dot paths for write-only credentials stored inside SystemConfig. */
const CREDENTIAL_FIELD_PATHS: Record<ConfigCredential, string> = {
  [ConfigCredential.SmtpPassword]: 'notifications.smtp.transport.password',
  [ConfigCredential.OAuthClientSecret]: 'oauth.clientSecret',
  [ConfigCredential.CloudBackupS3SecretKey]: 'frameleafCloud.cloudBackup.s3.secretAccessKey',
};

const getCredentialValue = (config: SystemConfig, credential: ConfigCredential): string => {
  const raw: unknown = get(config, CREDENTIAL_FIELD_PATHS[credential]);
  return typeof raw === 'string' ? raw : '';
};

const removeReadOnlyCredentialFlags = (draft: AdminConfigDto): void => {
  delete draft.notifications?.smtp?.transport?.passwordConfigured;
  delete draft.oauth?.clientSecretConfigured;
  delete draft.frameleafCloud?.cloudBackup?.s3?.secretAccessKeyConfigured;
};

const listChangedCredentials = (previous: SystemConfig, next: SystemConfig): ConfigCredential[] =>
  Object.values(ConfigCredential).filter(
    (credential) => getCredentialValue(previous, credential) !== getCredentialValue(next, credential),
  );

/**
 * FL-67 / FL-66: resolves write-only credentials in a client payload against stored settings.
 * Empty values retain the stored secret only when the corresponding server/provider/bucket
 * identity matches, and read-only `...Configured` indicators are stripped before persistence.
 */
const mergeStoredCredentials = (draft: AdminConfigDto, stored: SystemConfig): void => {
  removeReadOnlyCredentialFlags(draft);

  const smtp = draft.notifications?.smtp?.transport;
  const savedSmtp = stored.notifications.smtp.transport;
  if (smtp?.password === '') {
    const matchesAccount = smtp.host === savedSmtp.host && smtp.username === savedSmtp.username;
    smtp.password = matchesAccount ? savedSmtp.password : '';
  }

  if (draft.oauth?.clientSecret === '') {
    const matchesIssuer = draft.oauth.issuerUrl === stored.oauth.issuerUrl;
    draft.oauth.clientSecret = matchesIssuer ? stored.oauth.clientSecret : '';
  }

  // FL-160: keep the S3 backup secret only when endpoint, bucket, and access key are unchanged.
  const s3 = draft.frameleafCloud?.cloudBackup?.s3;
  const savedS3 = stored.frameleafCloud.cloudBackup.s3;
  if (s3?.secretAccessKey === '') {
    const matchesBucket =
      s3.endpoint === savedS3.endpoint && s3.bucket === savedS3.bucket && s3.accessKeyId === savedS3.accessKeyId;
    s3.secretAccessKey = matchesBucket ? savedS3.secretAccessKey : '';
  }
};

const transferCredentials = (destination: AdminConfigDto, source: AdminConfigDto): void => {
  for (const fieldPath of Object.values(CREDENTIAL_FIELD_PATHS)) {
    const value: unknown = get(source, fieldPath);
    if (typeof value === 'string') {
      set(destination, fieldPath, value);
    }
  }
};

const assertAdminSessionAuth = (auth: AuthDto): void => {
  if (!auth.session || auth.apiKey || auth.sharedLink || !auth.user.isAdmin) {
    throw new ForbiddenException('effective_config_admin_session_required');
  }
};

const parseHostOrNull = (rawOrigin: unknown): string | null => {
  if (typeof rawOrigin !== 'string') {
    return null;
  }
  try {
    return new URL(rawOrigin).host;
  } catch {
    return null;
  }
};

@Injectable()
export class SystemConfigService extends BaseService {
  @Inject(PasskeyRepository)
  private passkeyRepository!: PasskeyRepository;

  // Runs right after database initialization so settings resolve from their active source first.
  @OnEvent({ name: 'AppBootstrap', priority: BootstrapEventPriority.DatabaseService + 1 })
  async onBootstrapEffectiveConfig(): Promise<void> {
    await initializeEffectiveConfig(this.configRepos);
  }

  @OnEvent({ name: 'AppBootstrap', priority: BootstrapEventPriority.SystemConfig })
  async onBootstrap(): Promise<void> {
    const config = await this.getConfig({ withCache: false });
    await this.eventRepository.emit('ConfigInit', { newConfig: config });
  }

  @OnEvent({ name: 'ConfigInit', priority: -100 })
  onConfigInit({ newConfig: { logging, machineLearning, server } }: ArgOf<'ConfigInit'>): void {
    const { logLevel: envOverride } = this.configRepository.getEnv();
    const configuredLevel = logging.enabled ? logging.level : false;
    const effectiveLevel = envOverride ?? configuredLevel;

    this.logger.setLogLevel(effectiveLevel);
    this.logger.log(
      `LogLevel=${effectiveLevel} ${envOverride ? '(set via FRAMELEAF_LOG_LEVEL)' : '(set via system config)'}`,
    );

    this.machineLearningRepository.setup(machineLearning);
    // FL-426: synchronize cron schedule time zone across all workers.
    this.cronRepository.setTimeZone(server.timeZone);
  }

  @OnEvent({ name: 'ConfigUpdate', server: true })
  onConfigUpdate({ newConfig }: ArgOf<'ConfigUpdate'>): void {
    this.onConfigInit({ newConfig });
    clearConfigCache();
  }

  @OnEvent({ name: 'ConfigValidate' })
  async onConfigValidate({ newConfig, oldConfig }: ArgOf<'ConfigValidate'>): Promise<void> {
    const { logLevel } = this.configRepository.getEnv();
    if (logLevel && !isEqual(toPlainObject(newConfig.logging), oldConfig.logging)) {
      throw new Error('Logging cannot be changed while the environment variable FRAMELEAF_LOG_LEVEL is set.');
    }

    await this.validateRemoteAccessChanges(newConfig, oldConfig);
  }

  async getConfigFileActivation(auth: AuthDto): Promise<ConfigFileActivationResponseDto> {
    assertAdminSessionAuth(auth);
    await this.getConfig({ withCache: false });

    const currentEpoch = await this.systemMetadataRepository.getEffectiveConfigEpoch();
    if (currentEpoch?.sourceKind !== 'file') {
      throw new ConflictException('effective_config_file_required');
    }

    return { epoch: currentEpoch.epoch, sourceKind: 'file' };
  }

  async reloadConfigFile(auth: AuthDto, dto: ConfigFileReloadDto): Promise<ConfigFileActivationResponseDto> {
    assertAdminSessionAuth(auth);

    const observed = await prepareFileActivation(this.configRepos);
    const candidate = observed.candidate;
    const oldConfig = await this.getConfig({ withCache: false });

    // Admit the observed candidate under live admin auth before releasing locks for validator I/O.
    await withEffectiveConfigWrite(this.configRepos, async (repos, tx) => {
      const adminRow = await tx
        .selectFrom('user')
        .select('isAdmin')
        .where('id', '=', auth.user.id)
        .where('deletedAt', 'is', null)
        .forShare()
        .executeTakeFirst();
      if (!adminRow?.isAdmin || !(await currentAuth(tx, auth.user.id, auth.session!.id, true))) {
        throw new ForbiddenException('effective_config_admin_session_required');
      }

      const rechecked = await prepareFileActivation(repos);
      if (JSON.stringify(rechecked) !== JSON.stringify(observed) || rechecked.epoch.epoch !== dto.expectedEpoch) {
        throw new ConflictException('effective_config_epoch_changed');
      }
    });

    try {
      await this.eventRepository.emit('ConfigValidate', { newConfig: candidate, oldConfig });
    } catch {
      throw new ConflictException('effective_config_candidate_invalid');
    }

    const committedEpoch = await this.databaseRepository.withLock(DatabaseLock.SystemConfigUpdate, () =>
      withEffectiveConfigWrite(this.configRepos, async (repos, tx) => {
        const adminRow = await tx
          .selectFrom('user')
          .select('isAdmin')
          .where('id', '=', auth.user.id)
          .where('deletedAt', 'is', null)
          .forShare()
          .executeTakeFirst();
        const isLiveBefore = await currentAuth(tx, auth.user.id, auth.session!.id, true);
        if (!isLiveBefore || !adminRow?.isAdmin) {
          throw new ForbiddenException('effective_config_admin_session_required');
        }

        const activation = await activateFileConfig(repos, candidate, dto.expectedEpoch, observed);
        const isLiveAfter = await currentAuth(tx, auth.user.id, auth.session!.id, true);
        if (!isLiveAfter) {
          throw new ForbiddenException('effective_config_admin_session_required');
        }

        return activation;
      }),
    );

    publishFileConfig(this.configRepos, candidate, committedEpoch);

    try {
      await this.eventRepository.emit('ConfigUpdate', { oldConfig, newConfig: candidate });
    } catch {
      // Activation already committed; signal pending notification rather than rollback.
      throw new ServiceUnavailableException('effective_config_activated_notification_pending');
    }

    return { epoch: committedEpoch.epoch, sourceKind: 'file' };
  }

  async getAdminConfig(): Promise<AdminConfigDto> {
    const config = await this.getConfig({ withCache: false });
    return this.toRuntimeAdminConfig(config);
  }

  getAdminConfigDefaults(): AdminConfigDto {
    return mapAdminConfig(defaults);
  }

  async getUserConfig(): Promise<UserConfigDto> {
    const config = await this.getConfig({ withCache: false });
    return mapUserConfig(config);
  }

  getUserConfigDefaults(): UserConfigDto {
    return mapUserConfig(defaults);
  }

  /**
   * FL-158 / FL-161 / FL-167: builds public configuration including remote-access sign-in rules
   * and optional local-network redirect hints for the arriving visitor.
   */
  async getPublicConfig(arrival?: { via: FrameleafVia | null; clientIp: string }) {
    const config = await this.getConfig({ withCache: false });
    const cloudEnv = this.configRepository.getEnv().frameleafCloud;
    const cloudDeps = {
      configRepository: this.configRepository,
      systemMetadataRepository: this.systemMetadataRepository,
    };
    const { link, linked } = await readCloudLink(cloudDeps);

    const via = arrival?.via ?? null;
    const remote = isRemoteVia(via);
    const signInRequired = remote && !config.frameleafCloud.remoteAccess.allowPasswordOverRelay;
    const relayHost = parseHostOrNull(link?.services?.relayOrigin);
    const sameNetwork =
      remote && Boolean(cloudEnv.localUrl) && isHomeAddress(arrival?.clientIp, cloudEnv.trustedLanCidrs);

    let signInOrigin: string | null = null;
    if (via === 'lan' && linked) {
      const publication = await remoteAccessPublication(config.frameleafCloud.remoteAccess, cloudDeps);
      const hasRelay = publication.connections.some((conn) => conn.relay);
      const hasLocal = publication.connections.some((conn) => conn.kind === 'local');
      signInOrigin = hasRelay && hasLocal ? httpsOrigin(publication.publicUrl) : null;
    }

    return mapPublicConfig(config, {
      signInAvailable: Boolean(signInClient(link, linked)),
      signInRequired,
      via,
      relayHost,
      localUrl: sameNetwork ? cloudEnv.localUrl : null,
      sameNetwork,
      signInOrigin: signInOrigin ?? null,
    });
  }

  /** FL-161 / FL-165: discovery payload served at `/.well-known/frameleaf`. */
  async getWellKnown() {
    const cloudDeps = {
      configRepository: this.configRepository,
      systemMetadataRepository: this.systemMetadataRepository,
    };
    const { link, linked } = await readCloudLink(cloudDeps);
    const config = await this.getConfig({ withCache: true });
    const { publicUrl } = await remoteAccessPublication(config.frameleafCloud.remoteAccess, cloudDeps);

    return {
      api: { endpoint: '/api' },
      frameleaf: {
        instanceId: linked ? (link?.instanceId ?? null) : null,
        publicUrl,
        signIn: Boolean(signInClient(link, linked)),
      },
    };
  }

  getPublicConfigDefaults(): PublicConfigDto {
    return mapPublicConfig(defaults);
  }

  /**
   * FL-110: probes hardware for a named destination or, when omitted, the first enabled local destination.
   */
  async getMachineLearningHardware(destinationId?: string): Promise<MachineLearningHardwareResponse> {
    const destination = destinationId
      ? await this.mlDestinationRepository.getById(destinationId)
      : (await this.mlDestinationRepository.getAll()).find(
          (entry) => entry.kind === MlDestinationKind.Local && entry.enabled,
        );

    if (!destination) {
      if (destinationId) {
        throw new NotFoundException(`Machine learning destination ${destinationId} does not exist`);
      }
      return defaultMachineLearningHardware;
    }

    const endpoint = resolveEndpoint(destination);
    if (!endpoint) {
      return defaultMachineLearningHardware;
    }

    await this.mlDestinationRepository.assertRecoveryAuthority(destination);
    return this.machineLearningRepository.getHardware({
      ...endpoint,
      assertAuthority: () => this.mlDestinationRepository.assertRecoveryAuthority(destination),
    });
  }

  /** FL-66: returns admin settings paired with their optimistic-concurrency revision. */
  async getAdminConfigWithRevision(): Promise<AdminConfigRevisionResponseDto> {
    const config = await this.readConfigForUpdate();
    return { config: this.toRuntimeAdminConfig(config), revision: getConfigRevision(config) };
  }

  /** FL-66: saves settings only when the stored revision matches `expectedRevision`. */
  async updateAdminConfigWithRevision(
    { config, expectedRevision }: AdminConfigRevisionUpdateDto,
    auth?: AuthDto,
  ): Promise<AdminConfigRevisionResponseDto> {
    const updated = await this.persistAdminConfig(config, auth, expectedRevision);
    return { config: this.toRuntimeAdminConfig(updated), revision: getConfigRevision(updated) };
  }

  async updateAdminConfig(dto: AdminConfigDto, auth?: AuthDto): Promise<AdminConfigDto> {
    const updated = await this.persistAdminConfig(dto, auth);
    return this.toRuntimeAdminConfig(updated);
  }

  /** FL-67: reports whether each write-only credential is configured without exposing secrets. */
  async getCredentials(): Promise<ConfigCredentialResponseDto[]> {
    const config = await this.getConfig({ withCache: false });
    return Object.values(ConfigCredential).map((name) => ({
      name,
      configured: getCredentialValue(config, name) !== '',
    }));
  }

  /** FL-67: replaces a single write-only credential. */
  setCredential(auth: AuthDto, name: ConfigCredential, dto: ConfigCredentialUpdateDto) {
    return this.updateSingleCredential(auth, name, dto.value);
  }

  /** FL-67: clears a single write-only credential. */
  clearCredential(auth: AuthDto, name: ConfigCredential) {
    return this.updateSingleCredential(auth, name, '');
  }

  /** FL-66: returns settings change history ordered newest-first. */
  async getConfigHistory(): Promise<SystemConfigHistoryResponseDto> {
    const raw = await this.systemMetadataRepository.get(SystemMetadataKey.SystemConfigHistory);
    return readConfigHistory(raw);
  }

  async getCustomCss(): Promise<string> {
    const { theme } = await this.getConfig({ withCache: false });
    // FL-368: serve an empty stylesheet when custom CSS is disabled while keeping stored text.
    return theme.customCssEnabled ? theme.customCss : '';
  }

  async estimateDescriptionRequeue(): Promise<ImageDescriptionRequeueEstimateDto> {
    const { machineLearning } = await this.getConfig({ withCache: false });
    const stats = await this.assetRepository.getDescriptionStats();

    const avgMs = this.jobRepository.getRollingAvgMs(JobName.ImageDescription);
    const rollingAvgSeconds = avgMs === null ? DEFAULT_DESCRIPTION_SECONDS_PER_ASSET : avgMs / 1000;

    return {
      totalAssets: stats.totalAssets,
      withDescription: stats.withDescription,
      withoutDescription: stats.withoutDescription,
      rollingAvgSeconds,
      estimatedTotalSeconds: stats.totalAssets * rollingAvgSeconds,
      activeBackend: machineLearning.imageDescription.acceleration,
      activeModel: machineLearning.imageDescription.modelName,
    };
  }

  async triggerDescriptionRequeue(): Promise<ImageDescriptionRequeueResponseDto> {
    const currentConfig = await this.getConfig({ withCache: false });
    const { machineLearning } = currentConfig;
    if (!isImageDescriptionEnabled(machineLearning)) {
      throw new BadRequestException('Image description is not enabled');
    }

    // FL-163: cloud-routed descriptions run through Frameleaf Cloud batches rather than local queue-all.
    if (await cloudDescriptionDestination(this.mlDestinationRepository, null, currentConfig.frameleafCloud.cloudMl)) {
      return { queued: false, cloudBatches: true };
    }

    const counts = await this.jobRepository.getJobCounts(QueueName.ImageDescription);
    const inFlight = (counts.active ?? 0) + (counts.waiting ?? 0) > 0;

    let runId: string | undefined;
    if (!inFlight) {
      runId = await this.jobRepository.createRun(QueueName.ImageDescription, { force: true }, () =>
        this.jobRepository.queue({ name: JobName.ImageDescriptionQueueAll, data: { force: true } }),
      );

      if (machineLearning.imageDescription.pendingRequeueAt) {
        await this.updateDescriptionTimestamps({ pendingRequeueAt: null });
      }
    }

    return { queued: !inFlight, cloudBatches: false, ...(runId && { runId }) };
  }

  /** Marks `pendingRequeueAt` so the admin reminder banner persists until a requeue runs. */
  async deferDescriptionRequeue(): Promise<void> {
    const { machineLearning } = await this.getConfig({ withCache: false });
    if (!isImageDescriptionEnabled(machineLearning)) {
      throw new BadRequestException('Image description is not enabled');
    }

    await this.updateDescriptionTimestamps({ pendingRequeueAt: new Date().toISOString() });
  }

  async estimateSmartAlbumReevaluate(): Promise<SmartAlbumReevaluateEstimateDto> {
    const stats = await this.assetRepository.getDescriptionStats();
    return { totalAssets: stats.withDescription, withDescription: stats.withDescription };
  }

  async triggerSmartAlbumReevaluate(
    dto: SmartAlbumReevaluateRequestDto = {},
  ): Promise<SmartAlbumReevaluateResponseDto> {
    const { smartAlbums } = await this.getConfig({ withCache: false });
    if (!smartAlbums.enabled) {
      throw new BadRequestException('Smart albums are not enabled');
    }

    const targetKind = dto.kind;
    if (targetKind && !(targetKind in smartAlbums.builtIn)) {
      throw new BadRequestException(`Unknown smart-album kind: ${targetKind}`);
    }

    const dedupKey = targetKind ? `${JobName.SmartAlbumReevaluateAll}:${targetKind}` : JobName.SmartAlbumReevaluateAll;
    const inFlight = await this.jobRepository.hasDedupJob(QueueName.BackgroundTask, dedupKey);
    if (inFlight) {
      return { queued: false };
    }

    const runId = await this.jobRepository.createRun(
      JobName.SmartAlbumReevaluateAll,
      targetKind ? { kind: targetKind } : {},
      () =>
        this.jobRepository.queue({
          name: JobName.SmartAlbumReevaluateAll,
          data: targetKind ? { kind: targetKind } : undefined,
        }),
    );

    return { queued: true, runId };
  }

  private toRuntimeAdminConfig(config: SystemConfig): AdminConfigDto {
    const mapped = mapAdminConfig(config);
    mapped.machineLearning.clip.wildlife = wildlifeSetting(config.machineLearning.clip);
    if (this.configRepository.getEnv().metrics?.enabled) {
      mapped.metrics = { enabled: true };
    }
    return mapped;
  }

  private async validateRemoteAccessChanges(newConfig: SystemConfig, oldConfig: SystemConfig): Promise<void> {
    const nextRemote = newConfig.frameleafCloud.remoteAccess;
    const prevRemote = oldConfig.frameleafCloud?.remoteAccess;
    const cloudDeps = {
      configRepository: this.configRepository,
      systemMetadataRepository: this.systemMetadataRepository,
    };

    // FL-161: loosening relay restrictions requires an active Frameleaf Cloud link.
    const loosenedPolicy =
      (nextRemote.allowOriginalsOverRelay && !prevRemote?.allowOriginalsOverRelay) ||
      (nextRemote.allowPasswordOverRelay && !prevRemote?.allowPasswordOverRelay);
    if (loosenedPolicy) {
      const { linked } = await readCloudLink(cloudDeps);
      if (!linked) {
        throw new Error(
          'Link this server to Frameleaf Cloud before allowing original downloads or password sign-in over remote access.',
        );
      }
    }

    // FL-165 / FL-437: enabling remote access requires cloud eligibility; custom hostnames change only via DNS flow.
    if (nextRemote.enabled && !prevRemote?.enabled) {
      const unavailableReason = await remoteAccessUnavailable(cloudDeps);
      if (unavailableReason) {
        throw new Error(unavailableReason);
      }
    }

    const nextHost = nextRemote.customHostname ?? { host: '', status: 'pending' };
    const prevHost = prevRemote?.customHostname;
    const hostModified =
      nextHost.host !== (prevHost?.host ?? '') ||
      (nextHost.host !== '' && nextHost.status !== (prevHost?.status ?? 'pending'));
    if (hostModified && nextHost.host !== '') {
      throw new Error('Add and check a custom hostname from Settings › Frameleaf Cloud › Remote access.');
    }

    if (nextRemote.publicUrl === 'custom' && !verifiedCustomHost({ customHostname: nextHost })) {
      throw new Error('Use my domain needs a custom hostname that Frameleaf Cloud verified.');
    }
  }

  /** Prevents switching sign-in policy to `everyone` unless the acting owner can sign in locally. */
  private async ensureOwnerCanSatisfyPolicy(incoming: AdminConfigDto, auth?: AuthDto): Promise<void> {
    if (!auth || incoming.signInPolicy?.require !== 'everyone') {
      return;
    }

    const current = await this.getConfig({ withCache: false });
    if (current.signInPolicy.require === 'everyone') {
      return;
    }

    if (!incoming.passwordLogin?.enabled) {
      throw new BadRequestException(
        'Everyone, everywhere needs password sign-in on, so you can still sign in to this server without Frameleaf.',
      );
    }

    const twoFactor = await this.userRepository.getTwoFactor(auth.user.id);
    const hasLocalAuth =
      Boolean(twoFactor?.enabledAt) && Boolean((await this.userRepository.getForChangePassword(auth.user.id)).password);
    if (!hasLocalAuth && (await this.passkeyRepository.countByUser(auth.user.id)) === 0) {
      throw new BadRequestException(
        'Add a passkey, or a password with Two-Step Verification, to your own account here first, so you can still sign in to this server without Frameleaf.',
      );
    }
  }

  private assertConfigFileWritable(): void {
    if (this.configRepository.getEnv().configFile) {
      throw new BadRequestException(CONFIG_FILE_LOCKED_MESSAGE);
    }
  }

  /**
   * FL-66: validates settings outside the lock, then atomically re-checks revision and persists
   * under `DatabaseLock.SystemConfigUpdate`, retrying unconditional saves up to 3 times on races.
   */
  private async persistAdminConfig(
    dto: AdminConfigDto,
    auth?: AuthDto,
    expectedRevision?: string,
  ): Promise<SystemConfig> {
    this.assertConfigFileWritable();

    const incoming = cloneDeep(toPlainObject(dto));
    delete incoming.metrics;
    await this.ensureOwnerCanSatisfyPolicy(incoming, auth);

    let prepared = await this.prepareAdminDraft(cloneDeep(incoming), expectedRevision);
    let committed: { oldConfig: SystemConfig; newConfig: SystemConfig } | undefined;

    for (let attempt = 0; attempt < MAX_CONFIG_WRITE_ATTEMPTS; attempt++) {
      const outcome = await this.databaseRepository.withLock(DatabaseLock.SystemConfigUpdate, async () => {
        const writeOutcome = await withEffectiveConfigWrite(this.configRepos, async (repos) => {
          const current = await this.readConfigForUpdate(repos);
          if (getConfigRevision(current) !== prepared.revision) {
            if (expectedRevision !== undefined) {
              throw new ConflictException(SYSTEM_CONFIG_CHANGED_MESSAGE);
            }
            return { retry: current };
          }

          // Re-resolve credentials and server-managed fields against the locked current config.
          const credentialCopy = cloneDeep(incoming);
          mergeStoredCredentials(credentialCopy, current);
          transferCredentials(prepared.config, credentialCopy);

          if (prepared.config.ffmpeg) {
            prepared.config.ffmpeg.softwareFallback = current.ffmpeg.softwareFallback;
          }

          const descriptionBlock = prepared.config.machineLearning?.imageDescription;
          if (descriptionBlock) {
            const savedDescription = current.machineLearning.imageDescription;
            descriptionBlock.pendingRequeueAt = savedDescription.pendingRequeueAt;
            if (!prepared.descriptionChanged) {
              descriptionBlock.lastConfigChangeAt = savedDescription.lastConfigChangeAt;
            }
          }

          const saved = await this.updateConfig(prepared.config, repos);
          return { oldConfig: current, newConfig: saved };
        });

        if (!writeOutcome.retry) {
          await this.recordConfigHistory(writeOutcome.oldConfig, writeOutcome.newConfig, auth, { kind: 'settings' });
        }
        return writeOutcome;
      });

      if (outcome.retry) {
        prepared = await this.prepareAdminDraft(cloneDeep(incoming), undefined, outcome.retry);
        continue;
      }

      committed = outcome;
      break;
    }

    if (!committed) {
      throw new ConflictException(SYSTEM_CONFIG_CHANGED_MESSAGE);
    }

    const { oldConfig, newConfig } = committed;
    await this.eventRepository.emit('ConfigUpdate', { newConfig, oldConfig });

    for (const credential of listChangedCredentials(oldConfig, newConfig)) {
      this.logCredentialAudit(auth, credential, getCredentialValue(newConfig, credential) ? 'replaced' : 'cleared');
    }

    return newConfig;
  }

  private async prepareAdminDraft(
    draft: AdminConfigDto,
    expectedRevision?: string,
    baseline?: SystemConfig,
  ): Promise<{ config: AdminConfigDto; revision: string; descriptionChanged: boolean }> {
    const oldConfig = baseline ?? (await this.readConfigForUpdate());
    const revision = getConfigRevision(oldConfig);
    if (expectedRevision !== undefined && revision !== expectedRevision) {
      throw new ConflictException(SYSTEM_CONFIG_CHANGED_MESSAGE);
    }

    mergeStoredCredentials(draft, oldConfig);

    // Preserve stored values for fields omitted by older clients.
    draft.connectedApps.allowMcp ??= oldConfig.connectedApps.allowMcp;
    draft.signInPolicy = {
      require: draft.signInPolicy?.require ?? oldConfig.signInPolicy.require,
      applyToOlderApps: draft.signInPolicy?.applyToOlderApps ?? oldConfig.signInPolicy.applyToOlderApps,
    };
    draft.metadata.faces.write ??= oldConfig.metadata.faces.write;

    // FL-165: remote access transport/domain fields are managed strictly by the remote-access endpoints.
    if (draft.frameleafCloud?.remoteAccess) {
      const storedRemote = oldConfig.frameleafCloud.remoteAccess;
      draft.frameleafCloud.remoteAccess = {
        ...draft.frameleafCloud.remoteAccess,
        enabled: storedRemote.enabled,
        mode: storedRemote.mode,
        directPort: storedRemote.directPort,
        portMapping: storedRemote.portMapping,
        publicUrl: storedRemote.publicUrl,
        customHostname: storedRemote.customHostname,
      };
    }

    // FL-2371: the secure home-network address has its own switch (`PUT admin/cloud/local-https`). A
    // settings client that leaves the section out would otherwise save the default and turn it back on.
    if (draft.frameleafCloud) {
      draft.frameleafCloud.localHttps = oldConfig.frameleafCloud.localHttps;
    }

    // Preserve server-managed hardware fallback and description bookkeeping timestamps.
    if (draft.ffmpeg) {
      draft.ffmpeg.softwareFallback = oldConfig.ffmpeg.softwareFallback;
    }
    if (draft.machineLearning?.imageDescription) {
      draft.machineLearning.imageDescription.pendingRequeueAt =
        oldConfig.machineLearning.imageDescription.pendingRequeueAt;
      draft.machineLearning.imageDescription.lastConfigChangeAt =
        oldConfig.machineLearning.imageDescription.lastConfigChangeAt;
    }

    const oldDescription = omit(oldConfig.machineLearning.imageDescription, IGNORED_DESCRIPTION_DIFF_KEYS);
    const newDescription = omit(draft.machineLearning?.imageDescription ?? {}, IGNORED_DESCRIPTION_DIFF_KEYS);
    const descriptionChanged =
      Boolean(draft.machineLearning?.imageDescription) &&
      !isEqual(toPlainObject(oldDescription), toPlainObject(newDescription));
    if (descriptionChanged) {
      draft.machineLearning.imageDescription.lastConfigChangeAt = new Date().toISOString();
    }

    try {
      await this.eventRepository.emit('ConfigValidate', { newConfig: toPlainObject(draft), oldConfig });
    } catch (error) {
      this.logger.warn(`Unable to save system config due to a validation error: ${error}`);
      throw new BadRequestException(error instanceof Error ? error.message : error);
    }

    return { config: draft, revision, descriptionChanged };
  }

  private async updateSingleCredential(
    auth: AuthDto,
    credential: ConfigCredential,
    nextValue: string,
  ): Promise<ConfigCredentialResponseDto> {
    this.assertConfigFileWritable();

    let validated = await this.validateCredentialUpdate(credential, nextValue, await this.readConfigForUpdate());
    if (!validated) {
      return { name: credential, configured: nextValue !== '' };
    }

    let committed: { oldConfig: SystemConfig; newConfig: SystemConfig } | undefined;
    for (let attempt = 0; attempt < MAX_CONFIG_WRITE_ATTEMPTS && !committed; attempt++) {
      const targetRevision = validated.revision;
      const writeResult = await this.databaseRepository.withLock(DatabaseLock.SystemConfigUpdate, async () => {
        const inner = await withEffectiveConfigWrite(this.configRepos, async (repos) => {
          const current = await this.readConfigForUpdate(repos);
          if (getConfigRevision(current) !== targetRevision) {
            return { retry: current };
          }
          if (getCredentialValue(current, credential) === nextValue) {
            return;
          }

          const updatedConfig = cloneDeep(current);
          set(updatedConfig, CREDENTIAL_FIELD_PATHS[credential], nextValue);
          const saved = await this.updateConfig(updatedConfig, repos);
          return { oldConfig: current, newConfig: saved };
        });

        if (inner && !inner.retry) {
          await this.recordConfigHistory(inner.oldConfig, inner.newConfig, auth, {
            kind: 'credential',
            title: credentialHistoryTitle(credential, nextValue ? 'replaced' : 'cleared'),
          });
        }
        return inner;
      });

      if (writeResult?.retry) {
        validated = await this.validateCredentialUpdate(credential, nextValue, writeResult.retry);
      }
      if (!writeResult || !validated) {
        return { name: credential, configured: nextValue !== '' };
      }
      if (!writeResult.retry) {
        committed = writeResult;
      }
    }

    if (!committed) {
      throw new ConflictException(SYSTEM_CONFIG_CHANGED_MESSAGE);
    }

    const { oldConfig, newConfig } = committed;
    await this.eventRepository.emit('ConfigUpdate', { newConfig, oldConfig });
    this.logCredentialAudit(auth, credential, nextValue ? 'replaced' : 'cleared');

    return { name: credential, configured: getCredentialValue(newConfig, credential) !== '' };
  }

  private async validateCredentialUpdate(
    credential: ConfigCredential,
    nextValue: string,
    baseline: SystemConfig,
  ): Promise<{ revision: string } | undefined> {
    if (getCredentialValue(baseline, credential) === nextValue) {
      return undefined;
    }

    const candidate = cloneDeep(baseline);
    set(candidate, CREDENTIAL_FIELD_PATHS[credential], nextValue);

    try {
      await this.eventRepository.emit('ConfigValidate', { newConfig: candidate, oldConfig: baseline });
    } catch (error) {
      this.logger.warn(`Unable to change the ${credential} credential due to a validation error: ${error}`);
      throw new BadRequestException(error instanceof Error ? error.message : error);
    }

    return { revision: getConfigRevision(baseline) };
  }

  private recordConfigHistory(
    oldConfig: SystemConfig,
    newConfig: SystemConfig,
    auth: AuthDto | undefined,
    options: { kind: ConfigHistoryKind; title?: string },
  ) {
    return this.recordConfigChange(oldConfig, newConfig, auth, options);
  }

  private logCredentialAudit(
    auth: AuthDto | undefined,
    credential: ConfigCredential,
    action: 'replaced' | 'cleared',
  ): void {
    const actorSuffix = auth ? ` by ${auth.user.id}` : '';
    this.logger.log(`Server credential ${credential} ${action}${actorSuffix}`);
  }

  private async updateDescriptionTimestamps(timestamps: {
    pendingRequeueAt?: string | null;
    lastConfigChangeAt?: string | null;
  }): Promise<void> {
    const { oldConfig, newConfig } = await this.updateConfigExclusively((draft) => {
      Object.assign(draft.machineLearning.imageDescription, timestamps);
    });
    await this.eventRepository.emit('ConfigUpdate', { newConfig, oldConfig });
  }
}
