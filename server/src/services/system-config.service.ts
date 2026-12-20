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
import type { ArgOf } from 'src/repositories/event.repository.js';
import { OnEvent } from 'src/decorators.js';
import { ConfigCredentialResponseDto, ConfigCredentialUpdateDto } from 'src/dtos/config-credential.dto.js';
import {
  AdminConfigDto,
  PublicConfigDto,
  SystemConfig,
  UserConfigDto,
  defaults,
  mapAdminConfig,
  mapPublicConfig,
  mapUserConfig,
} from 'src/dtos/config.dto.js';
import {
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
import {
  MachineLearningHardwareResponse,
  defaultMachineLearningHardware,
} from 'src/repositories/machine-learning.repository.js';
import { PasskeyRepository } from 'src/repositories/passkey.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { cloudDescriptionDestination } from 'src/utils/cloud-description-batch.js';
import { ConfigHistoryKind, credentialHistoryTitle, readConfigHistory } from 'src/utils/config-history.js';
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
import {
  type FrameleafVia,
  httpsOrigin,
  isHomeAddress,
  isRemoteVia,
  signInClient,
} from 'src/utils/frameleaf-sign-in.js';
import { isImageDescriptionEnabled } from 'src/utils/misc.js';
import { resolveEndpoint } from 'src/utils/ml-destination.js';
import { toPlainObject } from 'src/utils/object.js';
import { remoteAccessPublication } from 'src/utils/public-url.js';
import { wildlifeSetting } from 'src/utils/wildlife.js';

/** Default per-asset estimate when no telemetry data is available. */
const DEFAULT_SECONDS_PER_ASSET = 1.5;

/** FL-67: where each write-only credential lives in the system configuration. */
const CREDENTIAL_PATHS: Record<ConfigCredential, string> = {
  [ConfigCredential.SmtpPassword]: 'notifications.smtp.transport.password',
  [ConfigCredential.OAuthClientSecret]: 'oauth.clientSecret',
  [ConfigCredential.CloudBackupS3SecretKey]: 'frameleafCloud.cloudBackup.s3.secretAccessKey',
};

const CONFIG_FILE_IN_USE_MESSAGE = 'Cannot update configuration while FRAMELEAF_CONFIG_FILE is in use';

const readCredential = (config: SystemConfig, name: ConfigCredential): string => {
  const value: unknown = get(config, CREDENTIAL_PATHS[name]);
  return typeof value === 'string' ? value : '';
};

/** Drops the read-only `...Configured` indicators from a configuration sent by a client. */
const stripCredentialFlags = (config: AdminConfigDto) => {
  delete config.notifications?.smtp?.transport?.passwordConfigured;
  delete config.oauth?.clientSecretConfigured;
  delete config.frameleafCloud?.cloudBackup?.s3?.secretAccessKeyConfigured;
};

/** The credentials whose stored value differs between two configurations. Only names leave this function. */
const changedCredentials = (oldConfig: SystemConfig, newConfig: SystemConfig) =>
  Object.values(ConfigCredential).filter((name) => readCredential(oldConfig, name) !== readCredential(newConfig, name));

/**
 * Resolves the write-only credentials of a configuration sent by a client against the stored
 * configuration. Reads redact them to '' (FL-67), so an empty value coming back means "keep the
 * stored secret", but only for the account it belongs to: a new mail host or username, or a new
 * identity provider, never gets the stored secret, which is cleared instead and has to be replaced
 * for the new server. Clearing one explicitly is DELETE /admin/config/credentials/:name. The
 * read-only `...Configured` flags are dropped so they are never stored and never make an unchanged
 * section look changed (an SMTP section that looked changed would be verified on every save).
 *
 * FL-66: a save runs this twice: once to validate, and again under the settings lock against the
 * configuration read there, because credentials are not part of the settings revision (only
 * whether they are set is). A key rotated in between therefore never makes a draft stale, and
 * the draft's "keep" must keep the rotated key rather than the one seen at validation.
 */
const resolveCredentials = (dto: AdminConfigDto, stored: SystemConfig) => {
  stripCredentialFlags(dto);

  const smtpTransport = dto.notifications?.smtp?.transport;
  const storedTransport = stored.notifications.smtp.transport;
  if (smtpTransport?.password === '') {
    const sameAccount =
      smtpTransport.host === storedTransport.host && smtpTransport.username === storedTransport.username;
    smtpTransport.password = sameAccount ? storedTransport.password : '';
  }
  if (dto.oauth?.clientSecret === '') {
    dto.oauth.clientSecret = dto.oauth.issuerUrl === stored.oauth.issuerUrl ? stored.oauth.clientSecret : '';
  }
  // FL-160: the cloud backup bucket's secret is kept only for the same storage address, bucket and
  // access key; pointing the section at another bucket or key clears it.
  const s3 = dto.frameleafCloud?.cloudBackup?.s3;
  const storedS3 = stored.frameleafCloud.cloudBackup.s3;
  if (s3?.secretAccessKey === '') {
    const sameBucket =
      s3.endpoint === storedS3.endpoint && s3.bucket === storedS3.bucket && s3.accessKeyId === storedS3.accessKeyId;
    s3.secretAccessKey = sameBucket ? storedS3.secretAccessKey : '';
  }
};

/** Copies the credential values (where present) from one configuration onto another. */
const copyCredentials = (target: AdminConfigDto, source: AdminConfigDto) => {
  for (const path of Object.values(CREDENTIAL_PATHS)) {
    const value: unknown = get(source, path);
    if (typeof value === 'string') {
      set(target, path, value);
    }
  }
};

@Injectable()
export class SystemConfigService extends BaseService {
  @Inject(PasskeyRepository)
  private passkeyRepository!: PasskeyRepository;

  // Right after the database is ready, so the settings move to their current source before any handler reads them
  @OnEvent({ name: 'AppBootstrap', priority: BootstrapEventPriority.DatabaseService + 1 })
  async onBootstrapEffectiveConfig() {
    await initializeEffectiveConfig(this.configRepos);
  }

  @OnEvent({ name: 'AppBootstrap', priority: BootstrapEventPriority.SystemConfig })
  async onBootstrap() {
    const config = await this.getConfig({ withCache: false });
    await this.eventRepository.emit('ConfigInit', { newConfig: config });
  }

  async getConfigFileActivation(auth: AuthDto): Promise<ConfigFileActivationResponseDto> {
    if (!auth.session || auth.apiKey || auth.sharedLink || !auth.user.isAdmin)
      throw new ForbiddenException('effective_config_admin_session_required');
    await this.getConfig({ withCache: false });
    const current = await this.systemMetadataRepository.getEffectiveConfigEpoch();
    if (current?.sourceKind !== 'file') throw new ConflictException('effective_config_file_required');
    return { epoch: current.epoch, sourceKind: 'file' };
  }

  async reloadConfigFile(auth: AuthDto, dto: ConfigFileReloadDto): Promise<ConfigFileActivationResponseDto> {
    if (!auth.session || auth.apiKey || auth.sharedLink || !auth.user.isAdmin)
      throw new ForbiddenException('effective_config_admin_session_required');
    const observed = await prepareFileActivation(this.configRepos);
    const candidate = observed.candidate;
    const oldConfig = await this.getConfig({ withCache: false });
    // Validators can send credentials. Admit the observed candidate under current C1/auth first,
    // then release locks for I/O; the commit below repeats the same CAS after validator waits.
    await withEffectiveConfigWrite(this.configRepos, async (repos, tx) => {
      const user = await tx
        .selectFrom('user')
        .select('isAdmin')
        .where('id', '=', auth.user.id)
        .where('deletedAt', 'is', null)
        .forShare()
        .executeTakeFirst();
      if (!user?.isAdmin || !(await currentAuth(tx, auth.user.id, auth.session!.id, true)))
        throw new ForbiddenException('effective_config_admin_session_required');
      const current = await prepareFileActivation(repos);
      if (JSON.stringify(current) !== JSON.stringify(observed) || current.epoch.epoch !== dto.expectedEpoch)
        throw new ConflictException('effective_config_epoch_changed');
    });
    // Validators may use SMTP/provider I/O. No DB lock is held during preparation.
    try {
      await this.eventRepository.emit('ConfigValidate', { newConfig: candidate, oldConfig });
    } catch {
      throw new ConflictException('effective_config_candidate_invalid');
    }
    const epoch = await this.databaseRepository.withLock(DatabaseLock.SystemConfigUpdate, () =>
      withEffectiveConfigWrite(this.configRepos, async (repos, tx) => {
        const user = await tx
          .selectFrom('user')
          .select('isAdmin')
          .where('id', '=', auth.user.id)
          .where('deletedAt', 'is', null)
          .forShare()
          .executeTakeFirst();
        const live = await currentAuth(tx, auth.user.id, auth.session!.id, true);
        if (!live || !user?.isAdmin) throw new ForbiddenException('effective_config_admin_session_required');
        const result = await activateFileConfig(repos, candidate, dto.expectedEpoch, observed);
        if (!(await currentAuth(tx, auth.user.id, auth.session!.id, true)))
          throw new ForbiddenException('effective_config_admin_session_required');
        return result;
      }),
    );
    publishFileConfig(this.configRepos, candidate, epoch);
    try {
      await this.eventRepository.emit('ConfigUpdate', { oldConfig, newConfig: candidate });
    } catch {
      // Activation committed. A failed wakeup must not be reported as a rolled-back file change.
      throw new ServiceUnavailableException('effective_config_activated_notification_pending');
    }
    return { epoch: epoch.epoch, sourceKind: 'file' };
  }

  async getAdminConfig(): Promise<AdminConfigDto> {
    const config = await this.getConfig({ withCache: false });
    return this.mapRuntimeAdminConfig(config);
  }

  private mapRuntimeAdminConfig(config: SystemConfig): AdminConfigDto {
    const response = mapAdminConfig(config);
    // a config file approved before "Birds and wildlife" leaves it out; show it as off
    response.machineLearning.clip.wildlife = wildlifeSetting(config.machineLearning.clip);
    if (this.configRepository.getEnv().metrics?.enabled) {
      response.metrics = { enabled: true };
    }
    return response;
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
   * FL-158: the public configuration, with how Sign in with Frameleaf applies to this visitor. A
   * visitor arriving through remote access (`relay` or `wan`, vouched for by the edge worker) is
   * offered only Sign in with Frameleaf, unless an administrator allowed password sign-in there
   * (FL-161); one who is also on the home network is offered the local address.
   */
  async getPublicConfig(arrival?: { via: FrameleafVia | null; clientIp: string }) {
    const config = await this.getConfig({ withCache: false });
    const env = this.configRepository.getEnv().frameleafCloud;
    const { link, linked } = await readCloudLink({
      configRepository: this.configRepository,
      systemMetadataRepository: this.systemMetadataRepository,
    });
    const via = arrival?.via ?? null;
    const remote = isRemoteVia(via);
    const signInRequired = remote && !config.frameleafCloud.remoteAccess.allowPasswordOverRelay;
    const relayOrigin = link?.services?.relayOrigin;
    let relayHost: string | null;
    try {
      relayHost = typeof relayOrigin === 'string' ? new URL(relayOrigin).host : null;
    } catch {
      relayHost = null;
    }
    const sameNetwork = remote && !!env.localUrl && isHomeAddress(arrival?.clientIp, env.trustedLanCidrs);
    // FL-167: on a home address (not a registered sign-in address) Sign in with Frameleaf goes through
    // the public address and hands the session back: offered only while the relay answers there and
    // this server published home addresses to come back to
    let signInOrigin: string | null = null;
    if (via === 'lan' && linked) {
      const publication = await remoteAccessPublication(config.frameleafCloud.remoteAccess, {
        configRepository: this.configRepository,
        systemMetadataRepository: this.systemMetadataRepository,
      });
      const relayUp = publication.connections.some((connection) => connection.relay);
      const homeNames = publication.connections.some((connection) => connection.kind === 'local');
      signInOrigin = relayUp && homeNames ? httpsOrigin(publication.publicUrl) : null;
    }
    return mapPublicConfig(config, {
      signInAvailable: !!signInClient(link, linked),
      signInRequired,
      via,
      relayHost,
      // the home address is told only to a visitor who is already on the home network
      localUrl: sameNetwork ? env.localUrl : null,
      sameNetwork,
      signInOrigin: signInOrigin ?? null,
    });
  }

  /**
   * FL-161: `/.well-known/frameleaf`, which apps read to find the API, with what the Frameleaf apps need
   * to find this server again: its instance id and published address while it is linked, and whether
   * Sign in with Frameleaf is available.
   */
  async getWellKnown() {
    const deps = { configRepository: this.configRepository, systemMetadataRepository: this.systemMetadataRepository };
    const { link, linked } = await readCloudLink(deps);
    const config = await this.getConfig({ withCache: true });
    // FL-165: the Frameleaf address, or the verified custom hostname when "Use my domain" is chosen
    const { publicUrl } = await remoteAccessPublication(config.frameleafCloud.remoteAccess, deps);
    return {
      api: { endpoint: '/api' },
      frameleaf: {
        instanceId: linked ? (link?.instanceId ?? null) : null,
        publicUrl,
        signIn: !!signInClient(link, linked),
      },
    };
  }

  getPublicConfigDefaults(): PublicConfigDto {
    return mapPublicConfig(defaults);
  }

  /**
   * Hardware of one explicit destination. Without an id, the first enabled local
   * destination is probed; if there is none the defaults are returned. A cloud destination
   * is reached only when its id is named (FL-110).
   */
  async getMachineLearningHardware(destinationId?: string): Promise<MachineLearningHardwareResponse> {
    const destination = destinationId
      ? await this.mlDestinationRepository.getById(destinationId)
      : (await this.mlDestinationRepository.getAll()).find(
          (row) => row.kind === MlDestinationKind.Local && row.enabled,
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

  @OnEvent({ name: 'ConfigInit', priority: -100 })
  onConfigInit({ newConfig: { logging, machineLearning, server } }: ArgOf<'ConfigInit'>) {
    const { logLevel: envLevel } = this.configRepository.getEnv();
    const configLevel = logging.enabled ? logging.level : false;
    const level = envLevel ?? configLevel;
    this.logger.setLogLevel(level);
    this.logger.log(`LogLevel=${level} ${envLevel ? '(set via FRAMELEAF_LOG_LEVEL)' : '(set via system config)'}`);

    this.machineLearningRepository.setup(machineLearning);
    // FL-426: every worker's schedules run in the chosen time zone, before and after they are made
    this.cronRepository.setTimeZone(server.timeZone);
  }

  @OnEvent({ name: 'ConfigUpdate', server: true })
  onConfigUpdate({ newConfig }: ArgOf<'ConfigUpdate'>) {
    this.onConfigInit({ newConfig });
    clearConfigCache();
  }

  @OnEvent({ name: 'ConfigValidate' })
  async onConfigValidate({ newConfig, oldConfig }: ArgOf<'ConfigValidate'>) {
    const { logLevel } = this.configRepository.getEnv();
    if (logLevel && !isEqual(toPlainObject(newConfig.logging), oldConfig.logging)) {
      throw new Error('Logging cannot be changed while the environment variable FRAMELEAF_LOG_LEVEL is set.');
    }

    // FL-161: what remote access may carry can only be loosened on a linked server, through any
    // settings path (PUT admin/cloud/remote-access checks the same); turning it back off always works
    const allow = newConfig.frameleafCloud.remoteAccess;
    const before = oldConfig.frameleafCloud?.remoteAccess;
    const loosened =
      (allow.allowOriginalsOverRelay && !before?.allowOriginalsOverRelay) ||
      (allow.allowPasswordOverRelay && !before?.allowPasswordOverRelay);
    if (loosened) {
      const { linked } = await readCloudLink({
        configRepository: this.configRepository,
        systemMetadataRepository: this.systemMetadataRepository,
      });
      if (!linked) {
        throw new Error(
          'Link this server to Frameleaf Cloud before allowing original downloads or password sign-in over remote access.',
        );
      }
    }

    // FL-165: remote access itself needs a linked server with a Server licence or a plan (FL-437), and the custom
    // hostname only changes through its own DNS check (Settings › Frameleaf Cloud › Remote access)
    if (allow.enabled && !before?.enabled) {
      const problem = await remoteAccessUnavailable({
        configRepository: this.configRepository,
        systemMetadataRepository: this.systemMetadataRepository,
      });
      if (problem) {
        throw new Error(problem);
      }
    }
    const hostname = allow.customHostname ?? { host: '', status: 'pending' };
    const previousHostname = before?.customHostname;
    const hostnameChanged =
      hostname.host !== (previousHostname?.host ?? '') ||
      (hostname.host !== '' && hostname.status !== (previousHostname?.status ?? 'pending'));
    if (hostnameChanged && hostname.host !== '') {
      throw new Error('Add and check a custom hostname from Settings › Frameleaf Cloud › Remote access.');
    }
    if (allow.publicUrl === 'custom' && !verifiedCustomHost({ customHostname: hostname })) {
      throw new Error('Use my domain needs a custom hostname that Frameleaf Cloud verified.');
    }
  }

  /** FL-66: the saved settings with the revision the settings editor sends back on save. */
  async getAdminConfigWithRevision(): Promise<AdminConfigRevisionResponseDto> {
    const config = await this.readConfigForUpdate();
    return { config: this.mapRuntimeAdminConfig(config), revision: getConfigRevision(config) };
  }

  /**
   * FL-66: save the settings editor's draft only when the saved settings still match the
   * revision it was made against; otherwise nothing changes and the editor keeps the draft (409).
   */
  async updateAdminConfigWithRevision(
    { config, expectedRevision }: AdminConfigRevisionUpdateDto,
    auth?: AuthDto,
  ): Promise<AdminConfigRevisionResponseDto> {
    const newConfig = await this.saveAdminConfig(config, auth, expectedRevision);
    return { config: this.mapRuntimeAdminConfig(newConfig), revision: getConfigRevision(newConfig) };
  }

  async updateAdminConfig(dto: AdminConfigDto, auth?: AuthDto): Promise<AdminConfigDto> {
    return this.mapRuntimeAdminConfig(await this.saveAdminConfig(dto, auth));
  }

  /**
   * Unified sign-in: the strictest "Require a passkey or two-step" setting, everyone everywhere, can only
   * be chosen by an account that meets it without Frameleaf Cloud (a local authenticator or a local passkey),
   * so choosing it never locks the person choosing it out. `reset-sign-in-policy` on the CLI undoes it.
   */
  private async requireOwnerCanMeetPolicy(incoming: AdminConfigDto, auth?: AuthDto) {
    if (!auth || incoming.signInPolicy?.require !== 'everyone') {
      return;
    }
    const current = await this.getConfig({ withCache: false });
    if (current.signInPolicy.require === 'everyone') {
      return;
    }
    // password sign-in must stay on: a local authenticator or passkey is no way back in without it
    if (!incoming.passwordLogin?.enabled) {
      throw new BadRequestException(
        'Everyone, everywhere needs password sign-in on, so you can still sign in to this server without Frameleaf.',
      );
    }
    // a local authenticator is a way in only together with a local password; a local passkey is one by itself
    const authenticator =
      !!(await this.userRepository.getTwoFactor(auth.user.id))?.enabledAt &&
      !!(await this.userRepository.getForChangePassword(auth.user.id)).password;
    if (!authenticator && (await this.passkeyRepository.countByUser(auth.user.id)) === 0) {
      throw new BadRequestException(
        'Add a passkey, or a password with Two-Step Verification, to your own account here first, so you can still sign in to this server without Frameleaf.',
      );
    }
  }

  /**
   * One settings save (FL-66). The transaction boundary is the configuration itself.
   *
   * 1. The save is prepared and validated against the saved settings. Validators may reach the
   *    network (the SMTP check), so this happens before the lock; a draft made against older
   *    settings is refused here already.
   * 2. Under the settings lock, which every writer of the configuration holds, the saved settings
   *    are read again straight from storage. If they changed since step 1 a revisioned save is
   *    refused (409, nothing written); an unconditional save (older clients) is prepared and
   *    validated again against them. The settings are persisted to `public.system_metadata`
   *    while the lock is held. Two revisioned saves cannot both pass with the same stale revision.
   * 3. Resources that follow from settings (local machine learning destinations, smart album
   *    backfill, queue concurrency) are reconciled afterwards by
   *    the ConfigUpdate listeners through their own services; a failure there never rolls the
   *    saved settings back.
   */
  private async saveAdminConfig(dto: AdminConfigDto, auth?: AuthDto, expectedRevision?: string): Promise<SystemConfig> {
    const { configFile } = this.configRepository.getEnv();
    if (configFile) {
      throw new BadRequestException(CONFIG_FILE_IN_USE_MESSAGE);
    }

    const incoming = cloneDeep(toPlainObject(dto));
    delete incoming.metrics;
    await this.requireOwnerCanMeetPolicy(incoming, auth);
    let prepared = await this.prepareAdminConfig(cloneDeep(incoming), expectedRevision);

    let committed: { oldConfig: SystemConfig; newConfig: SystemConfig } | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      const outcome = await this.databaseRepository.withLock(DatabaseLock.SystemConfigUpdate, async () => {
        const result = await withEffectiveConfigWrite(this.configRepos, async (repos) => {
          const current = await this.readConfigForUpdate(repos);
          if (getConfigRevision(current) !== prepared.revision) {
            if (expectedRevision !== undefined) {
              throw new ConflictException(SYSTEM_CONFIG_CHANGED_MESSAGE);
            }
            return { retry: current };
          }

          // Credentials are not part of the revision, so one may have been replaced or cleared since
          // step 1 without the draft becoming stale. Resolve the draft's credentials again against
          // the settings read under the lock, so a "keep" keeps what is stored now.
          const credentials = cloneDeep(incoming);
          resolveCredentials(credentials, current);
          copyCredentials(prepared.config, credentials);

          // FL-977: the playback self-test's list is not part of the revision either.
          if (prepared.config.ffmpeg) {
            prepared.config.ffmpeg.softwareFallback = current.ffmpeg.softwareFallback;
          }

          // The re-queue reminder is not part of the revision and may have moved since step 1.
          const description = prepared.config.machineLearning?.imageDescription;
          if (description) {
            const saved = current.machineLearning.imageDescription;
            description.pendingRequeueAt = saved.pendingRequeueAt;
            if (!prepared.descriptionChanged) {
              description.lastConfigChangeAt = saved.lastConfigChangeAt;
            }
          }

          const saved = await this.updateConfig(prepared.config, repos);
          return { oldConfig: current, newConfig: saved };
        });
        if (!result.retry) {
          await this.recordConfigHistory(result.oldConfig, result.newConfig, auth, { kind: 'settings' });
        }
        return result;
      });
      if (outcome.retry) {
        // Revalidation may perform provider I/O; never retain `SystemConfigUpdate` or a DB transaction during it.
        prepared = await this.prepareAdminConfig(cloneDeep(incoming), undefined, outcome.retry);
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

    // A client that still sends a secret through the whole configuration (an older script or a
    // configuration import) is accepted for compatibility, and recorded like the explicit action.
    for (const name of changedCredentials(oldConfig, newConfig)) {
      this.recordCredentialChange(auth, name, readCredential(newConfig, name) ? 'replaced' : 'cleared');
    }

    return newConfig;
  }

  private async prepareAdminConfig(
    dto: AdminConfigDto,
    expectedRevision?: string,
    saved?: SystemConfig,
  ): Promise<{ config: AdminConfigDto; revision: string; descriptionChanged: boolean }> {
    const oldConfig = saved ?? (await this.readConfigForUpdate());
    const revision = getConfigRevision(oldConfig);
    if (expectedRevision !== undefined && revision !== expectedRevision) {
      throw new ConflictException(SYSTEM_CONFIG_CHANGED_MESSAGE);
    }

    resolveCredentials(dto, oldConfig);

    // Older admin clients omit these fields. A settings save keeps the stored choice.
    dto.connectedApps.allowMcp ??= oldConfig.connectedApps.allowMcp;
    // an older settings client omits the sign-in policy (or one of its fields): keep the stored choice
    dto.signInPolicy = {
      require: dto.signInPolicy?.require ?? oldConfig.signInPolicy.require,
      applyToOlderApps: dto.signInPolicy?.applyToOlderApps ?? oldConfig.signInPolicy.applyToOlderApps,
    };
    dto.metadata.faces.write ??= oldConfig.metadata.faces.write;

    // FL-165: remote access itself (the switch, connection, port, published address and custom
    // hostname) changes only through Settings › Frameleaf Cloud › Remote access
    // (`PUT admin/cloud/remote`, which needs `adminRemoteAccess.update` and keeps the link in step)
    // and the hostname's DNS check. A whole-settings save, import or history restore keeps the stored
    // values, so it can neither turn remote access on nor be refused over them.
    if (dto.frameleafCloud?.remoteAccess) {
      const stored = oldConfig.frameleafCloud.remoteAccess;
      dto.frameleafCloud.remoteAccess = {
        ...dto.frameleafCloud.remoteAccess,
        enabled: stored.enabled,
        mode: stored.mode,
        directPort: stored.directPort,
        portMapping: stored.portMapping,
        publicUrl: stored.publicUrl,
        customHostname: stored.customHostname,
      };
    }

    // The two timestamp fields below are server-managed (set by this service,
    // by the cost modal's defer endpoint, or by the re-queue trigger).
    // Inbound writes must not be allowed to clobber them — always overwrite
    // whatever the client sent with the stored values BEFORE comparing the
    // imageDescription block, then maybe bump lastConfigChangeAt below.
    // FL-977: which kinds of video are converted on the processor is written by the playback
    // self-test (`PlaybackSelfTestService`); a settings save keeps the stored list.
    if (dto.ffmpeg) {
      dto.ffmpeg.softwareFallback = oldConfig.ffmpeg.softwareFallback;
    }
    if (dto.machineLearning?.imageDescription) {
      dto.machineLearning.imageDescription.pendingRequeueAt =
        oldConfig.machineLearning.imageDescription.pendingRequeueAt;
      dto.machineLearning.imageDescription.lastConfigChangeAt =
        oldConfig.machineLearning.imageDescription.lastConfigChangeAt;
    }

    // Bump lastConfigChangeAt when the imageDescription block changed, ignoring
    // the two server-managed timestamp fields themselves (otherwise we'd ratchet
    // the timestamp on every save). The bump happens BEFORE updateConfig() so
    // the new timestamp is persisted along with the rest of the config in a
    // single round-trip.
    // Captioning video moments (FL-59) changes no description, so it asks for no re-describe either.
    const oldDescription = omit(oldConfig.machineLearning.imageDescription, [
      'pendingRequeueAt',
      'lastConfigChangeAt',
      'videoMomentCaptions',
    ]);
    const newDescription = omit(dto.machineLearning?.imageDescription ?? {}, [
      'pendingRequeueAt',
      'lastConfigChangeAt',
      'videoMomentCaptions',
    ]);
    const descriptionChanged =
      !!dto.machineLearning?.imageDescription && !isEqual(toPlainObject(oldDescription), toPlainObject(newDescription));
    if (descriptionChanged) {
      dto.machineLearning.imageDescription.lastConfigChangeAt = new Date().toISOString();
    }

    try {
      await this.eventRepository.emit('ConfigValidate', { newConfig: toPlainObject(dto), oldConfig });
    } catch (error) {
      this.logger.warn(`Unable to save system config due to a validation error: ${error}`);
      throw new BadRequestException(error instanceof Error ? error.message : error);
    }

    return { config: dto, revision, descriptionChanged };
  }

  /** FL-67: whether each write-only credential is stored. Values are never returned. */
  async getCredentials(): Promise<ConfigCredentialResponseDto[]> {
    const config = await this.getConfig({ withCache: false });
    return Object.values(ConfigCredential).map((name) => ({ name, configured: readCredential(config, name) !== '' }));
  }

  /** FL-67: replace one credential. The value is stored as sent and never returned or logged. */
  setCredential(auth: AuthDto, name: ConfigCredential, dto: ConfigCredentialUpdateDto) {
    return this.writeCredential(auth, name, dto.value);
  }

  /** FL-67: clear one credential, so the feature that used it stops authenticating. */
  clearCredential(auth: AuthDto, name: ConfigCredential) {
    return this.writeCredential(auth, name, '');
  }

  /**
   * Changes exactly one credential through the same validation and update events as a whole
   * configuration save (so SMTP is verified with the new password), without the value ever passing
   * through a client draft.
   */
  private async writeCredential(
    auth: AuthDto,
    name: ConfigCredential,
    value: string,
  ): Promise<ConfigCredentialResponseDto> {
    const { configFile } = this.configRepository.getEnv();
    if (configFile) {
      throw new BadRequestException(CONFIG_FILE_IN_USE_MESSAGE);
    }

    // Validators may reach the network (the SMTP check), so the change is validated before the
    // settings lock and written under it (FL-66), starting from the settings read there. When
    // another save landed in between it is checked and validated again against those settings.
    let checked = await this.prepareCredential(name, value, await this.readConfigForUpdate());
    if (!checked) {
      return { name, configured: value !== '' };
    }

    let result: { oldConfig: SystemConfig; newConfig: SystemConfig } | undefined;
    for (let attempt = 0; attempt < 3 && !result; attempt++) {
      const { revision } = checked;
      const changed = await this.databaseRepository.withLock(DatabaseLock.SystemConfigUpdate, async () => {
        const outcome = await withEffectiveConfigWrite(this.configRepos, async (repos) => {
          const current = await this.readConfigForUpdate(repos);
          if (getConfigRevision(current) !== revision) return { retry: current };
          if (readCredential(current, name) === value) {
            return;
          }

          const newConfig = cloneDeep(current);
          set(newConfig, CREDENTIAL_PATHS[name], value);
          const saved = await this.updateConfig(newConfig, repos);
          return { oldConfig: current, newConfig: saved };
        });
        if (outcome && !outcome.retry) {
          // FL-71 (CC-10): the credential's own entry, such as "Updated SMTP password" (CommandCenter.jsx:1447).
          await this.recordConfigHistory(outcome.oldConfig, outcome.newConfig, auth, {
            kind: 'credential',
            title: credentialHistoryTitle(name, value ? 'replaced' : 'cleared'),
          });
        }
        return outcome;
      });
      if (changed?.retry) {
        // checked again without the settings lock: the check may reach the network
        checked = await this.prepareCredential(name, value, changed.retry);
      }
      if (!changed || !checked) {
        return { name, configured: value !== '' };
      }
      if (!changed.retry) {
        result = changed;
      }
    }
    if (!result) {
      throw new ConflictException(SYSTEM_CONFIG_CHANGED_MESSAGE);
    }

    const { oldConfig, newConfig: updated } = result;
    await this.eventRepository.emit('ConfigUpdate', { newConfig: updated, oldConfig });
    this.recordCredentialChange(auth, name, value ? 'replaced' : 'cleared');

    return { name, configured: readCredential(updated, name) !== '' };
  }

  /**
   * Checks and validates one credential change against the given settings. Returns nothing when
   * the credential already has that value (nothing to write).
   */
  private async prepareCredential(
    name: ConfigCredential,
    value: string,
    oldConfig: SystemConfig,
  ): Promise<{ revision: string } | undefined> {
    if (readCredential(oldConfig, name) === value) {
      return;
    }

    const newConfig = cloneDeep(oldConfig);
    set(newConfig, CREDENTIAL_PATHS[name], value);

    try {
      await this.eventRepository.emit('ConfigValidate', { newConfig, oldConfig });
    } catch (error) {
      this.logger.warn(`Unable to change the ${name} credential due to a validation error: ${error}`);
      throw new BadRequestException(error instanceof Error ? error.message : error);
    }

    return { revision: getConfigRevision(oldConfig) };
  }

  /** FL-66: the settings change history, newest first. */
  async getConfigHistory(): Promise<SystemConfigHistoryResponseDto> {
    const stored = await this.systemMetadataRepository.get(SystemMetadataKey.SystemConfigHistory);
    return readConfigHistory(stored);
  }

  /**
   * FL-66: adds a saved change to the settings change history. Called under the settings lock
   * right after the write, so entries are appended one at a time in the order the saves landed.
   * Recording never fails or undoes the save it records: if it fails, the save stands and the
   * failure is logged.
   */
  private recordConfigHistory(
    oldConfig: SystemConfig,
    newConfig: SystemConfig,
    auth: AuthDto | undefined,
    options: { kind: ConfigHistoryKind; title?: string },
  ) {
    return this.recordConfigChange(oldConfig, newConfig, auth, options);
  }

  /**
   * FL-67 audit hook for credential changes: names the credential, the change and the actor, and
   * never the value. FL-76's `admin_audit_event` (branch codex/FL-76-account-history, not on this
   * base) records changes against one account; when it can hold server-scoped events, send these
   * through `BaseService.recordAdminEvents` as well. Until then the server log is the record.
   */
  private recordCredentialChange(auth: AuthDto | undefined, name: ConfigCredential, change: 'replaced' | 'cleared') {
    this.logger.log(`Server credential ${name} ${change}${auth ? ` by ${auth.user.id}` : ''}`);
  }

  async getCustomCss(): Promise<string> {
    const { theme } = await this.getConfig({ withCache: false });
    // FL-368: switched off, the text is kept in the settings and an empty style sheet is served.
    return theme.customCssEnabled ? theme.customCss : '';
  }

  async estimateDescriptionRequeue(): Promise<ImageDescriptionRequeueEstimateDto> {
    const { machineLearning } = await this.getConfig({ withCache: false });
    const stats = await this.assetRepository.getDescriptionStats();

    // JobRepository records durations after the PostgreSQL queue accepts completion.
    // Its rolling buffer resets on process restart; use the conservative default
    // until this process has an accepted completion for the job type.
    const avgMs = this.jobRepository.getRollingAvgMs(JobName.ImageDescription);
    const rollingAvgSeconds = avgMs === null ? DEFAULT_SECONDS_PER_ASSET : avgMs / 1000;
    const estimatedTotalSeconds = stats.totalAssets * rollingAvgSeconds;

    return {
      totalAssets: stats.totalAssets,
      withDescription: stats.withDescription,
      withoutDescription: stats.withoutDescription,
      rollingAvgSeconds,
      estimatedTotalSeconds,
      activeBackend: machineLearning.imageDescription.acceleration,
      activeModel: machineLearning.imageDescription.modelName,
    };
  }

  async triggerDescriptionRequeue(): Promise<ImageDescriptionRequeueResponseDto> {
    const oldConfig = await this.getConfig({ withCache: false });
    const { machineLearning } = oldConfig;
    if (!isImageDescriptionEnabled(machineLearning)) {
      throw new BadRequestException('Image description is not enabled');
    }

    // FL-163: while cloud processing is on for descriptions routed to Frameleaf Cloud, they are described
    // in batches from Frameleaf Cloud processing, where the estimate comes first, and the queue-all job
    // queues none of them; while it is off, nothing is claimed to go through batches
    if (await cloudDescriptionDestination(this.mlDestinationRepository, null, oldConfig.frameleafCloud.cloudMl)) {
      return { queued: false, cloudBatches: true };
    }

    // PostgreSQL queue deduplication (configured in job.repository.ts) prevents double-enqueueing
    // the queue-all job. We surface the result to the caller so the UI can react.
    const counts = await this.jobRepository.getJobCounts(QueueName.ImageDescription);
    const alreadyInFlight = (counts.active ?? 0) + (counts.waiting ?? 0) > 0;

    let runId: string | undefined;
    if (!alreadyInFlight) {
      runId = await this.jobRepository.createRun(QueueName.ImageDescription, { force: true }, () =>
        this.jobRepository.queue({ name: JobName.ImageDescriptionQueueAll, data: { force: true } }),
      );

      // The deferred re-queue (if any) has now actually run. Clear the marker
      // so the persistent banner disappears. Direct metadata write — no event
      // emission, since this is a server-side bookkeeping bump that doesn't
      // change any user-visible config field.
      if (machineLearning.imageDescription.pendingRequeueAt) {
        await this.writeImageDescriptionTimestamps({ pendingRequeueAt: null });
      }
    }

    return { queued: !alreadyInFlight, cloudBatches: false, ...(runId && { runId }) };
  }

  /**
   * Set pendingRequeueAt to "now" so the persistent banner can remind the
   * admin to re-queue later. Called by the cost modal's "Re-queue later"
   * button — a lightweight write that doesn't go through the full
   * updateSystemConfig path.
   */
  async deferDescriptionRequeue(): Promise<void> {
    const { machineLearning } = await this.getConfig({ withCache: false });
    if (!isImageDescriptionEnabled(machineLearning)) {
      throw new BadRequestException('Image description is not enabled');
    }

    await this.writeImageDescriptionTimestamps({ pendingRequeueAt: new Date().toISOString() });
  }

  /**
   * Direct write of one or both server-managed timestamps in the
   * imageDescription block, bypassing the validation-heavy full-config update
   * path. Used by:
   *   - deferDescriptionRequeue() — sets pendingRequeueAt
   *   - triggerDescriptionRequeue() — clears pendingRequeueAt on successful enqueue
   *
   * Re-emits ConfigUpdate so any caches (clearConfigCache) and listeners stay
   * in sync.
   */
  private async writeImageDescriptionTimestamps(timestamps: {
    pendingRequeueAt?: string | null;
    lastConfigChangeAt?: string | null;
  }): Promise<void> {
    // FL-66: under the settings lock, from the saved settings, so an administrator's save made in
    // between is never written back over.
    const { oldConfig, newConfig } = await this.updateConfigExclusively((config) => {
      Object.assign(config.machineLearning.imageDescription, timestamps);
    });
    await this.eventRepository.emit('ConfigUpdate', { newConfig, oldConfig });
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

    const kind = dto.kind;
    if (kind && !(kind in smartAlbums.builtIn)) {
      // Defensive — the zod enum should catch this at the controller, but a
      // belt-and-braces check guards against drift if config kinds expand
      // faster than the request schema.
      throw new BadRequestException(`Unknown smart-album kind: ${kind}`);
    }

    // The re-evaluate-all job runs on the shared BackgroundTask queue, so
    // getJobCounts would over-report. Instead, look up the PostgreSQL queue dedup key
    // directly to detect an in-flight job. Matching dedup id is set in
    // job.repository.ts getJobOptions() — kind-scoped dispatches have their
    // own namespace so they don't collide with each other or with all-kinds.
    const dedupId = kind ? `${JobName.SmartAlbumReevaluateAll}:${kind}` : JobName.SmartAlbumReevaluateAll;
    const alreadyInFlight = await this.jobRepository.hasDedupJob(QueueName.BackgroundTask, dedupId);

    if (alreadyInFlight) return { queued: false };
    const runId = await this.jobRepository.createRun(JobName.SmartAlbumReevaluateAll, kind ? { kind } : {}, () =>
      this.jobRepository.queue({ name: JobName.SmartAlbumReevaluateAll, data: kind ? { kind } : undefined }),
    );
    return { queued: true, runId };
  }
}
