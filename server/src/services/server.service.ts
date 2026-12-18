import { Injectable } from '@nestjs/common';
import type { IncomingHttpHeaders } from 'node:http';
import type { FrameleafKeySigner } from 'src/utils/frameleaf-dpop.js';
import { serverVersion } from 'src/constants.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent } from 'src/decorators.js';
import { UserVisibility, assistantSettings, effectiveUserVisibility } from 'src/dtos/config.dto.js';
import { RemoteConnectionsResponseDto } from 'src/dtos/frameleaf-remote-access.dto.js';
import {
  ImageCapabilitiesDto,
  ServerAboutResponseDto,
  ServerAppReleasesResponseDto,
  ServerConfigDto,
  ServerFeaturesDto,
  ServerIdentityChallengeResponseDto,
  ServerIdentityResponseDto,
  ServerMediaTypesResponseDto,
  ServerPingResponse,
  ServerStatsResponseDto,
  ServerStorageBreakdownDto,
  ServerStorageResponseDto,
  UsageByUserDto,
} from 'src/dtos/server.dto.js';
import { defaultGateways } from 'src/edge/edge-direct.service.js';
import { StorageFolder, SystemMetadataKey } from 'src/enum.js';
import { UserStatsQueryResponse } from 'src/repositories/user.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { DEFAULT_RAW_PROMPT_TEMPLATE } from 'src/services/prompt-assembler.service.js';
import { FRAMELEAF_HOME_ADDRESS_KEY } from 'src/types.js';
import { withBasePath } from 'src/utils/base-path.js';
import { asHumanReadable } from 'src/utils/bytes.js';
import { loadInstanceIdentity, readCloudLink } from 'src/utils/frameleaf-cloud-gateway.js';
import {
  HOME_ADDRESS_SAVE_MS,
  homeConnectionCandidates,
  reportedHomeAddress,
} from 'src/utils/frameleaf-lan-discovery.js';
import { entitlementFlags, isLicensed } from 'src/utils/frameleaf-license.js';
import { assertIdentityNonce, signLanIdentity } from 'src/utils/frameleaf-server-identity-proof.js';
import { serverIdentity } from 'src/utils/frameleaf-server-identity.js';
import { type FrameleafVia, isRemoteVia, signInClient } from 'src/utils/frameleaf-sign-in.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import {
  isDuplicateDetectionEnabled,
  isFacialRecognitionEnabled,
  isImageDescriptionEnabled,
  isNsfwDetectionEnabled,
  isNsfwHidingEnabled,
  isOcrEnabled,
  isSmartSearchEnabled,
  isVideoUnderstandingEnabled,
} from 'src/utils/misc.js';
import { arePrintsAvailable } from 'src/utils/print-lab.js';
import { remoteAccessPublication } from 'src/utils/public-url.js';
import { systemTimeZone } from 'src/utils/server-time-zone.js';
import { startupSummary } from 'src/utils/startup-summary.js';

@Injectable()
export class ServerService extends BaseService {
  private static readonly STORAGE_BREAKDOWN_TTL_MS = 5 * 60 * 1000;
  private static readonly STORAGE_BREAKDOWN_COLD_WAIT_MS = 500;
  private storageBreakdownCache: { at: number; value: ServerStorageBreakdownDto } | null = null;
  private storageBreakdownPending: Promise<ServerStorageBreakdownDto | undefined> | null = null;
  /** Marks config-file servers as set up, logs feature flags and the startup summary, and loads the identity key. */
  @OnEvent({ name: 'AppBootstrap' })
  async onBootstrap(): Promise<void> {
    const featureFlags = await this.getFeatures();
    if (featureFlags.configFile) {
      await this.systemMetadataRepository.set(SystemMetadataKey.AdminOnboarding, {
        isOnboarded: true,
      });
      // FL-176: a configuration file owns the settings setup would change, so setup never runs.
      const setup = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafSetup);
      if (!setup?.completed) {
        await this.systemMetadataRepository.set(SystemMetadataKey.FrameleafSetup, {
          completed: true,
          completedAt: new Date().toISOString(),
          flow: setup?.flow ?? null,
          progress: null,
          updatedAt: new Date().toISOString(),
        });
      }
    }
    this.logger.log(`Feature Flags: ${JSON.stringify(await this.getFeatures())}`);
    // Diagnostics only: a failure here must never stop the identity key or the rest of startup.
    try {
      await this.logStartupSummary();
    } catch (error) {
      this.logger.warn(`Could not print the startup summary: ${error}`);
    }
    // FL-430: every server has an identity key from its first boot (not only once it links), so apps
    // can pin it at sign-in; creation is exclusive, so workers booting together end with one key
    try {
      await loadInstanceIdentity(this.identityDeps);
    } catch (error) {
      this.logger.warn(`Could not load this server's identity key: ${error}`);
    }
  }

  /** Logs which worker, database, media folder, machine learning and port this process is using. */
  private async logStartupSummary() {
    const { database, storage, port } = this.configRepository.getEnv();
    const { machineLearning } = await this.getConfig({ withCache: true });
    for (const line of startupSummary({
      worker: this.configRepository.getWorker(),
      version: serverVersion.toString(),
      database: database.config,
      postgresVersion: await this.databaseRepository.getPostgresVersion(),
      mediaLocation: StorageCore.getMediaLocation(),
      importRoots: storage.importRoots,
      machineLearning,
      port,
    })) {
      this.logger.log(line);
    }
  }

  private get identityDeps() {
    return {
      configRepository: this.configRepository,
      databaseRepository: this.databaseRepository,
      systemMetadataRepository: this.systemMetadataRepository,
      instanceIdentityRepository: this.instanceIdentityRepository,
      frameleafCloudRepository: this.frameleafCloudRepository,
    };
  }

  /**
   * FL-430: the signers for the current identity key and, during a rotation's overlap, the retiring
   * one. The key a rotation (in another worker) swapped in is picked up by comparing the stored public
   * record with the loaded key, so most requests take no lock and read no key file.
   */
  private async identitySigners(): Promise<{ current: FrameleafKeySigner; retiring: FrameleafKeySigner | null }> {
    const stored = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafInstance);
    let loaded: FrameleafKeySigner | null;
    try {
      loaded = this.instanceIdentityRepository.currentSigner();
    } catch {
      // not loaded in this worker yet
      loaded = null;
    }
    const identity = stored && loaded?.kid === stored.kid ? stored : await loadInstanceIdentity(this.identityDeps);
    const current = this.instanceIdentityRepository.currentSigner();
    const retiring = await this.instanceIdentityRepository.retiringSigner(identity);
    return { current, retiring: retiring && retiring.kid !== current.kid ? retiring : null };
  }

  /** FL-430 `GET /server/identity`: the identity keys an app pins (over a trusted path) at sign-in. */
  async getIdentity(): Promise<ServerIdentityResponseDto> {
    const [{ id, linked }, { current, retiring }] = await Promise.all([
      serverIdentity(this.identityDeps),
      this.identitySigners(),
    ]);
    return {
      instanceId: id,
      linked,
      identityKeys: [current, ...(retiring ? [retiring] : [])].map(({ kid, publicJwk }) => ({ kid, jwk: publicJwk })),
    };
  }

  /**
   * FL-430 `POST /server/identity/challenge`: sign the app's nonce, this server's id and the origin the
   * request arrived on with the identity key (and the retiring key during an overlap).
   */
  async identityChallenge(nonce: string, origin: string): Promise<ServerIdentityChallengeResponseDto> {
    assertIdentityNonce(nonce);
    const [{ id }, { current, retiring }] = await Promise.all([
      serverIdentity(this.identityDeps),
      this.identitySigners(),
    ]);
    const claims = { instanceId: id, nonce, iat: Math.floor(Date.now() / 1000), origin };
    const sign = (signer: FrameleafKeySigner) => {
      if (!signer.signBytes) {
        throw new Error('The identity key cannot sign raw bytes');
      }
      return signLanIdentity({ kid: signer.kid, signBytes: signer.signBytes }, claims);
    };
    return {
      instanceId: id,
      origin,
      iat: claims.iat,
      proof: sign(current),
      ...(retiring && { retiringProof: sign(retiring) }),
    };
  }

  async getAboutInfo(): Promise<ServerAboutResponseDto> {
    const version = `v${serverVersion.toString()}`;
    const { buildMetadata } = this.configRepository.getEnv();
    const buildVersions = await this.serverInfoRepository.getBuildVersions();
    // FL-156: licensed while the supporter key or the plan certificate is active or in grace
    const licenses = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafLicense);
    const licensed = isLicensed(licenses);

    return {
      version,
      // Releases are tagged frameleaf-v<version>-<n> (.github/frameleaf-release.cjs) and carry GitHub's generated notes;
      // the server only knows <version>, so link the release search for it.
      versionUrl: `https://github.com/Frameleaf/frameleaf-app/releases?q=frameleaf-${version}&expanded=true`,
      licensed,
      systemTimeZone: systemTimeZone(),
      ...buildMetadata,
      ...buildVersions,
    };
  }

  /** The phone apps' store listings, for the Mobile apps page and the app card (FL-82, FL-1195). */
  getAppReleases(): ServerAppReleasesResponseDto {
    const { iosUrl, androidStoreUrl } = this.configRepository.getEnv().appReleases;
    return {
      android: { available: true, storeUrl: androidStoreUrl },
      ios: { available: true, url: iosUrl },
    };
  }

  async getStorage(): Promise<ServerStorageResponseDto> {
    const libraryBase = StorageCore.getBaseFolder(StorageFolder.Library);
    const [diskInfo, breakdown] = await Promise.all([
      this.storageRepository.checkDiskUsage(libraryBase),
      this.getStorageBreakdown(),
    ]);

    const usagePercentage = (((diskInfo.total - diskInfo.free) / diskInfo.total) * 100).toFixed(2);

    const serverInfo = new ServerStorageResponseDto();
    serverInfo.diskAvailable = asHumanReadable(diskInfo.available);
    serverInfo.diskSize = asHumanReadable(diskInfo.total);
    serverInfo.diskUse = asHumanReadable(diskInfo.total - diskInfo.free);
    serverInfo.diskAvailableRaw = diskInfo.available;
    serverInfo.diskSizeRaw = diskInfo.total;
    serverInfo.diskUseRaw = diskInfo.total - diskInfo.free;
    serverInfo.diskUsagePercentage = Number(usagePercentage);
    if (breakdown) {
      serverInfo.breakdown = breakdown;
    }
    return serverInfo;
  }

  private async getStorageBreakdown(): Promise<ServerStorageBreakdownDto | undefined> {
    const now = Date.now();
    if (this.storageBreakdownCache) {
      if (now - this.storageBreakdownCache.at >= ServerService.STORAGE_BREAKDOWN_TTL_MS) {
        // Stale-while-revalidate: serve the cached breakdown immediately and refresh in the background
        // so user-facing GET /api/server/storage requests never stall on recursive folder walks.
        void this.refreshStorageBreakdown();
      }
      return this.storageBreakdownCache.value;
    }
    // Cold start: bound how long an HTTP request waits for the initial folder walk; on large NAS libraries
    // the walk finishes in the background and warms the cache for subsequent calls.
    const pending = this.refreshStorageBreakdown();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pending,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), ServerService.STORAGE_BREAKDOWN_COLD_WAIT_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private refreshStorageBreakdown(): Promise<ServerStorageBreakdownDto | undefined> {
    if (this.storageBreakdownPending) {
      return this.storageBreakdownPending;
    }
    const compute = async (): Promise<ServerStorageBreakdownDto | undefined> => {
      try {
        const [userStats, encodedVideosBytes, thumbnailsBytes, backupsBytes] = await Promise.all([
          this.userRepository.getUserStats(),
          this.storageRepository.getFolderBytes(StorageCore.getBaseFolder(StorageFolder.EncodedVideo)),
          this.storageRepository.getFolderBytes(StorageCore.getBaseFolder(StorageFolder.Thumbnails)),
          this.storageRepository.getFolderBytes(StorageCore.getBaseFolder(StorageFolder.Backups)),
        ]);
        if (
          !Array.isArray(userStats) ||
          typeof encodedVideosBytes !== 'number' ||
          typeof thumbnailsBytes !== 'number' ||
          typeof backupsBytes !== 'number'
        ) {
          return undefined;
        }
        let originalsBytes = 0;
        for (const user of userStats) {
          originalsBytes += Math.max(0, (user.usage ?? 0) - (user.copyUsage ?? 0));
        }
        const value: ServerStorageBreakdownDto = {
          originalsBytes: Math.max(0, Math.round(originalsBytes)),
          encodedVideosBytes: Math.max(0, Math.round(encodedVideosBytes)),
          thumbnailsBytes: Math.max(0, Math.round(thumbnailsBytes)),
          backupsBytes: Math.max(0, Math.round(backupsBytes)),
        };
        this.storageBreakdownCache = { at: Date.now(), value };
        return value;
      } catch (error) {
        this.logger.warn(`Could not compute storage breakdown: ${error}`);
        return undefined;
      } finally {
        this.storageBreakdownPending = null;
      }
    };
    this.storageBreakdownPending = compute();
    return this.storageBreakdownPending;
  }

  /**
   * FL-229 (NAPI-005): identity on every route, unauthenticated, so an app can confirm it reached
   * the server it expects before signing in - see serverIdentity() for what `id`/`linked` mean.
   */
  async ping(request?: { headers: IncomingHttpHeaders; peer: string | undefined }): Promise<ServerPingResponse> {
    if (request) {
      await this.rememberHomeAddress(reportedHomeAddress({ ...request, gateways: defaultGateways }));
    }
    const deps = { configRepository: this.configRepository, systemMetadataRepository: this.systemMetadataRepository };
    const [{ id, linked }, config, admin] = await Promise.all([
      serverIdentity(deps),
      this.getConfig({ withCache: true }),
      this.userRepository.getAdmin(),
    ]);
    return {
      res: 'pong',
      id,
      linked,
      lanDiscovery: config.server.lanDiscovery,
      name: config.server.name?.trim() || 'Frameleaf server',
      setup: admin || !this.configRepository.getEnv().setup.allow ? 'complete' : 'needed',
      cloud: this.configRepository.getEnv().frameleafCloud.url ? 'available' : 'unavailable',
    };
  }

  /** FL-2187: saved when it changes, else at most every ten minutes (the sidecar reports every 30 s). */
  private async rememberHomeAddress(url: string | null) {
    const now = Date.now();
    if (!url || (this.homeAddressSaved?.url === url && now - this.homeAddressSaved.at < HOME_ADDRESS_SAVE_MS)) {
      return;
    }
    await this.systemMetadataRepository.set(FRAMELEAF_HOME_ADDRESS_KEY, {
      url,
      updatedAt: new Date(now).toISOString(),
    });
    this.homeAddressSaved = { url, at: now };
  }
  private homeAddressSaved: { url: string; at: number } | null = null;

  async getFeatures(): Promise<ServerFeaturesDto> {
    const {
      reverseGeocoding,
      metadata,
      map,
      machineLearning,
      trash,
      oauth,
      passwordLogin,
      notifications,
      ffmpeg,
      localFeatures,
    } = await this.getConfig({ withCache: true });
    const { configFile, environment } = this.configRepository.getEnv();
    const cloud = await this.frameleafCloudFlags();
    const capacity = this.jobRepository.getExecutionCapacity();

    return {
      ...cloud,
      imageCapabilities: await this.imageCapabilities(),
      smartSearch: isSmartSearchEnabled(machineLearning),
      // FL-31: Ask Search answers through smart search, so it needs both the setting and smart search
      askSearch: localFeatures.askSearch.enabled && isSmartSearchEnabled(machineLearning),
      // FL-885: the assistant's rule planner answers without smart search, so only its own setting counts
      assistant: assistantSettings({ localFeatures }).enabled,
      facialRecognition: isFacialRecognitionEnabled(machineLearning),
      duplicateDetection: isDuplicateDetectionEnabled(machineLearning),
      map: map.enabled,
      reverseGeocoding: reverseGeocoding.enabled,
      importFaces: metadata.faces.import,
      sidecar: true,
      search: true,
      trash: trash.enabled,
      oauth: oauth.enabled,
      oauthAutoLaunch: oauth.autoLaunch,
      ocr: isOcrEnabled(machineLearning),
      passwordLogin: passwordLogin.enabled,
      configFile: !!configFile,
      email: notifications.smtp.enabled,
      imageDescription: isImageDescriptionEnabled(machineLearning),
      nsfwDetection: isNsfwDetectionEnabled(machineLearning),
      videoUnderstanding: isVideoUnderstandingEnabled(machineLearning),
      nsfwHiding: isNsfwHidingEnabled(machineLearning),
      // universal storage: one file per content is always on
      physicalDeduplication: true,
      realtimeTranscoding: ffmpeg.realtime.enabled,
      prints: arePrintsAvailable(environment),
      jobCapacity: { value: capacity.value, fromEnvironment: capacity.source === 'environment' },
    };
  }

  private async imageCapabilities(): Promise<ImageCapabilitiesDto> {
    const result: ImageCapabilitiesDto = {
      // Deprecated twin of `qualified`, for app builds that still require the field.
      experimentalEnabled: false,
      // True once the HDR codec is installed: real iPhone samples and a physical HDR display passed (owner, 2026-12-12).
      qualified: false,
      renderer: null,
      codecs: {},
      decode: [],
      render: [],
      export: [],
      unavailable: ['apple-gain-map-heic', 'iso-adaptive-heif', 'hdr-heic'],
    };
    try {
      const codec = await this.mediaRepository.getHdrCodecCapabilities();
      if (!codec) return result;
      result.qualified = true;
      result.experimentalEnabled = true;
      result.renderer = codec.renderer ?? 'frameleaf-develop-hdr/1';
      result.codecs = { libheif: codec.libheif, libultrahdr: codec.libultrahdr };
      result.decode = [
        'gain-map-jpeg',
        ...(codec.heicDecoder ? ['sdr-heic', 'pq-heic', 'hlg-heic'] : []),
        ...(codec.avifDecoder ? ['sdr-avif', 'pq-avif', 'hlg-avif'] : []),
      ];
      if (codec.heicDecoder && codec.appleGainMapDecoder) {
        result.decode.push('apple-gain-map-heic');
        result.unavailable = result.unavailable.filter((format) => format !== 'apple-gain-map-heic');
      }
      if (codec.isoGainMapDecoder && (codec.heicDecoder || codec.avifDecoder)) {
        result.decode.push('iso-adaptive-heif');
        result.unavailable = result.unavailable.filter((format) => format !== 'iso-adaptive-heif');
      }
      result.render = ['linear-hdr-develop'];
      result.export = ['sdr-jpeg', 'hdr-jpeg'];
      if (codec.heicPqEncoder) {
        result.export.push('hdr-heic');
        result.unavailable = result.unavailable.filter((format) => format !== 'hdr-heic');
      }
    } catch {
      this.logger.warn('HDR codec capability probe unavailable');
    }
    return result;
  }

  /**
   * FL-156: what cloud-connected features the server may offer. `frameleafCloud` is true while the
   * server is linked; the others follow the licence certificates. Self-hosted features never read
   * these flags.
   */
  private async frameleafCloudFlags() {
    const { linked } = await readCloudLink({
      configRepository: this.configRepository,
      systemMetadataRepository: this.systemMetadataRepository,
    });
    const licenses = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafLicense);
    const flags = entitlementFlags([licenses?.key, licenses?.plan]);
    return {
      frameleafCloud: linked,
      remoteAccess: linked && flags.remoteAccess,
      cloudMl: linked && flags.cloudMl,
      cloudBackup: linked && flags.cloudBackup,
      supporter: flags.supporter,
    };
  }

  async getSystemConfig(via: FrameleafVia | null = null): Promise<ServerConfigDto> {
    const config = await this.getConfig({ withCache: true });
    const isInitialized = !(await this.isSetupAvailable());
    // FL-176: the server counts as onboarded once Frameleaf first-run setup is complete.
    const setup = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafSetup);
    // FL-402: the worker flags this while it re-imports the place data (MapRepository.init)
    const geocoding = await this.systemMetadataRepository.get(SystemMetadataKey.ReverseGeocodingState);
    // FL-161: how this request arrived and what that asks of it, for the web app and the apps
    const deps = { configRepository: this.configRepository, systemMetadataRepository: this.systemMetadataRepository };
    const { link, linked } = await readCloudLink(deps);
    // FL-165: the address remote access publishes (the Frameleaf address, or the verified custom hostname)
    const { publicUrl } = await remoteAccessPublication(config.frameleafCloud.remoteAccess, deps);

    return {
      loginPageMessage: config.server.loginPageMessage,
      loginPageMessageFormat: config.server.loginPageMessageFormat,
      serverName: config.server.name,
      serverLogo: config.server.logo,
      accountRequests: config.server.accountRequests,
      trashDays: config.trash.days,
      sharedLinkDefaultExpiryDays: config.sharedLinks.defaultExpiryDays,
      userDeleteDelay: config.user.deleteDelay,
      oauthButtonText: config.oauth.buttonText,
      oauthAccountManagementUrl: config.oauth.accountManagementUrl,
      isInitialized,
      isOnboarded: setup?.completed === true,
      // setup saves the new-server flow as soon as the administrator exists; an existing library has none yet
      isNewServerSetup: setup?.completed !== true && setup?.flow === 'new',
      // FL-962: the public web address, with the sub-path a reverse proxy serves it under
      externalDomain: withBasePath(config.server.externalDomain, this.configRepository.getEnv().basePath),
      basePath: this.configRepository.getEnv().basePath,
      // FL-865: true only while everyone is listed, for apps that predate userVisibility
      publicUsers: effectiveUserVisibility(config.server) === UserVisibility.Everyone,
      userVisibility: effectiveUserVisibility(config.server),
      mapDarkStyleUrl: config.map.darkStyle,
      mapLightStyleUrl: config.map.lightStyle,
      maintenanceMode: false,
      placesRestoring: geocoding?.restoring === true,
      defaultImageDescriptionRawPromptTemplate: DEFAULT_RAW_PROMPT_TEMPLATE,
      minFaces: config.machineLearning.facialRecognition.minFaces,
      frameleaf: {
        via,
        // FL-168: first-run setup features linking only where the deployment set up Frameleaf Cloud
        cloudConfigured: !!this.configRepository.getEnv().frameleafCloud.url,
        signInAvailable: !!signInClient(link, linked),
        signInRequired: isRemoteVia(via) && !config.frameleafCloud.remoteAccess.allowPasswordOverRelay,
        publicUrl,
      },
    };
  }

  /**
   * FL-165: `GET server/connections`: the ways to reach this server, in the order apps should try them
   * (local, wan, ipv6, the custom hostname, then the relay; the cloud's `connections[]` shape), and the
   * address it publishes. Empty unless the server is linked and remote access is on.
   */
  /**
   * FL-229 (NAPI-005): a signed-in caller always gets at least one `local` candidate, even
   * unlinked or with remote access off - the welcome screen's "Use Home Server on this Wi-Fi"
   * and the account sheet's Home indicator need a way to reach this server on its own network
   * regardless of Frameleaf Cloud enrollment. The cloud-reported candidates (a wildcard
   * certificate over HTTPS) win when they exist; this is only the fallback plain-HTTP address
   * when nothing better is available yet.
   */
  async getConnections(): Promise<RemoteConnectionsResponseDto> {
    const config = await this.getConfig({ withCache: false });
    const publication = await remoteAccessPublication(config.frameleafCloud.remoteAccess, {
      configRepository: this.configRepository,
      systemMetadataRepository: this.systemMetadataRepository,
    });
    if (publication.connections.some((connection) => connection.kind === 'local')) {
      return publication;
    }
    const local = await homeConnectionCandidates({
      configRepository: this.configRepository,
      systemMetadataRepository: this.systemMetadataRepository,
    });
    return { ...publication, connections: [...publication.connections, ...local] };
  }

  async getStatistics(): Promise<ServerStatsResponseDto> {
    const userStats: UserStatsQueryResponse[] = await this.userRepository.getUserStats();
    const serverStats = new ServerStatsResponseDto();
    serverStats.photos ??= 0;
    serverStats.videos ??= 0;
    serverStats.usage ??= 0;
    serverStats.usagePhotos ??= 0;
    serverStats.usageVideos ??= 0;
    serverStats.usageByUser ??= [];

    for (const user of userStats) {
      const usage = new UsageByUserDto();
      usage.userId = user.userId;
      usage.userName = user.userName;
      usage.photos = user.photos;
      usage.videos = user.videos;
      usage.usage = user.usage;
      usage.usagePhotos = user.usagePhotos;
      usage.usageVideos = user.usageVideos;
      usage.quotaSizeInBytes = user.quotaSizeInBytes;
      usage.lastActiveAt = user.lastActiveAt ?? null;

      // a partner copy shows in its account's row but counts once in the totals
      serverStats.photos += usage.photos - user.copyPhotos;
      serverStats.videos += usage.videos - user.copyVideos;
      serverStats.usage += usage.usage - user.copyUsage;
      serverStats.usagePhotos += usage.usagePhotos - user.copyUsagePhotos;
      serverStats.usageVideos += usage.usageVideos - user.copyUsageVideos;

      serverStats.usageByUser.push(usage);
    }

    return serverStats;
  }

  getSupportedMediaTypes(): ServerMediaTypesResponseDto {
    return {
      video: Object.keys(mimeTypes.video),
      image: Object.keys(mimeTypes.image),
      sidecar: Object.keys(mimeTypes.sidecar),
      font: Object.keys(mimeTypes.font),
      boardsOriginals: true,
    };
  }
}
