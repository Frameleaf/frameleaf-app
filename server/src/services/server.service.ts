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
import { publishedLocalHttps } from 'src/utils/frameleaf-remote-access.js';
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
import { arePrintStoreAvailable, arePrintsAvailable } from 'src/utils/print-lab.js';
import { remoteAccessPublication } from 'src/utils/public-url.js';
import { systemTimeZone } from 'src/utils/server-time-zone.js';
import { startupSummary } from 'src/utils/startup-summary.js';

const BREAKDOWN_CACHE_TTL_MS = 5 * 60 * 1000;
const BREAKDOWN_COLD_TIMEOUT_MS = 500;
const DEFAULT_SERVER_NAME = 'Frameleaf server';
const DEFAULT_HDR_RENDERER = 'frameleaf-develop-hdr/1';

const createEmptyImageCapabilities = (): ImageCapabilitiesDto => ({
  experimentalEnabled: false,
  qualified: false,
  renderer: null,
  codecs: {},
  decode: [],
  render: [],
  export: [],
  unavailable: ['apple-gain-map-heic', 'iso-adaptive-heif', 'hdr-heic'],
});

const toUsageRow = (entry: UserStatsQueryResponse): UsageByUserDto =>
  Object.assign(new UsageByUserDto(), {
    userId: entry.userId,
    userName: entry.userName,
    photos: entry.photos,
    videos: entry.videos,
    usage: entry.usage,
    usagePhotos: entry.usagePhotos,
    usageVideos: entry.usageVideos,
    quotaSizeInBytes: entry.quotaSizeInBytes,
    lastActiveAt: entry.lastActiveAt ?? null,
  });

const waitWithUnref = (ms: number): { promise: Promise<undefined>; cancel: () => void } => {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<undefined>((resolve) => {
    handle = setTimeout(() => resolve(undefined), ms);
    handle.unref?.();
  });
  return {
    promise,
    cancel: () => {
      if (handle) {
        clearTimeout(handle);
      }
    },
  };
};

@Injectable()
export class ServerService extends BaseService {
  private breakdownCache: { capturedAt: number; value: ServerStorageBreakdownDto } | null = null;
  private breakdownInFlight: Promise<ServerStorageBreakdownDto | undefined> | null = null;
  private savedHomeAddress: { url: string; recordedAt: number } | null = null;

  @OnEvent({ name: 'AppBootstrap' })
  async onBootstrap(): Promise<void> {
    const features = await this.getFeatures();
    if (features.configFile) {
      await this.markConfigFileSetupComplete();
    }

    this.logger.log(`Feature Flags: ${JSON.stringify(await this.getFeatures())}`);

    try {
      await this.emitStartupSummary();
    } catch (error) {
      this.logger.warn(`Could not print the startup summary: ${error}`);
    }

    try {
      await loadInstanceIdentity(this.identityContext);
    } catch (error) {
      this.logger.warn(`Could not load this server's identity key: ${error}`);
    }
  }

  async getIdentity(): Promise<ServerIdentityResponseDto> {
    const [identity, signers] = await Promise.all([
      serverIdentity(this.identityContext),
      this.resolveIdentitySigners(),
    ]);

    const activeSigners = signers.retiring ? [signers.current, signers.retiring] : [signers.current];
    return {
      instanceId: identity.id,
      linked: identity.linked,
      identityKeys: activeSigners.map((signer) => ({ kid: signer.kid, jwk: signer.publicJwk })),
    };
  }

  async identityChallenge(nonce: string, origin: string): Promise<ServerIdentityChallengeResponseDto> {
    assertIdentityNonce(nonce);

    const [identity, signers] = await Promise.all([
      serverIdentity(this.identityContext),
      this.resolveIdentitySigners(),
    ]);

    const claims = {
      instanceId: identity.id,
      nonce,
      iat: Math.floor(Date.now() / 1000),
      origin,
    };

    const signClaims = (signer: FrameleafKeySigner): string => {
      if (!signer.signBytes) {
        throw new Error('The identity key cannot sign raw bytes');
      }
      return signLanIdentity({ kid: signer.kid, signBytes: signer.signBytes }, claims);
    };

    return {
      instanceId: identity.id,
      origin,
      iat: claims.iat,
      proof: signClaims(signers.current),
      ...(signers.retiring && { retiringProof: signClaims(signers.retiring) }),
    };
  }

  async getAboutInfo(): Promise<ServerAboutResponseDto> {
    const versionTag = `v${serverVersion.toString()}`;
    const { buildMetadata } = this.configRepository.getEnv();
    const buildVersions = await this.serverInfoRepository.getBuildVersions();
    const licenses = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafLicense);

    return {
      version: versionTag,
      versionUrl: `https://github.com/Frameleaf/frameleaf-app/releases?q=frameleaf-${versionTag}&expanded=true`,
      licensed: isLicensed(licenses),
      systemTimeZone: systemTimeZone(),
      ...buildMetadata,
      ...buildVersions,
    };
  }

  getAppReleases(): ServerAppReleasesResponseDto {
    const { iosUrl, androidStoreUrl } = this.configRepository.getEnv().appReleases;
    return {
      android: { available: true, storeUrl: androidStoreUrl },
      ios: { available: true, url: iosUrl },
    };
  }

  async getStorage(): Promise<ServerStorageResponseDto> {
    const libraryRoot = StorageCore.getBaseFolder(StorageFolder.Library);
    const [diskStats, breakdown] = await Promise.all([
      this.storageRepository.checkDiskUsage(libraryRoot),
      this.readStorageBreakdown(),
    ]);

    const usedBytes = diskStats.total - diskStats.free;
    const usedPercent = Number(((usedBytes / diskStats.total) * 100).toFixed(2));

    const dto = new ServerStorageResponseDto();
    dto.diskAvailable = asHumanReadable(diskStats.available);
    dto.diskSize = asHumanReadable(diskStats.total);
    dto.diskUse = asHumanReadable(usedBytes);
    dto.diskAvailableRaw = diskStats.available;
    dto.diskSizeRaw = diskStats.total;
    dto.diskUseRaw = usedBytes;
    dto.diskUsagePercentage = usedPercent;
    if (breakdown) {
      dto.breakdown = breakdown;
    }

    return dto;
  }

  async ping(request?: { headers: IncomingHttpHeaders; peer: string | undefined }): Promise<ServerPingResponse> {
    if (request) {
      const address = reportedHomeAddress({ ...request, gateways: defaultGateways });
      await this.persistHomeAddress(address);
    }

    const env = this.configRepository.getEnv();
    const [identity, config, admin] = await Promise.all([
      serverIdentity(this.cloudContext),
      this.getConfig({ withCache: true }),
      this.userRepository.getAdmin(),
    ]);

    return {
      res: 'pong',
      id: identity.id,
      linked: identity.linked,
      lanDiscovery: config.server.lanDiscovery,
      name: config.server.name?.trim() || DEFAULT_SERVER_NAME,
      setup: admin || !env.setup.allow ? 'complete' : 'needed',
      cloud: env.frameleafCloud.url ? 'available' : 'unavailable',
    };
  }

  async getFeatures(): Promise<ServerFeaturesDto> {
    const config = await this.getConfig({ withCache: true });
    const { configFile, environment } = this.configRepository.getEnv();
    const [cloudFlags, imageCapabilities] = await Promise.all([
      this.resolveCloudFlags(),
      this.probeImageCapabilities(),
    ]);
    const capacity = this.jobRepository.getExecutionCapacity();
    const smartSearch = isSmartSearchEnabled(config.machineLearning);

    return {
      ...cloudFlags,
      imageCapabilities,
      smartSearch,
      askSearch: config.localFeatures.askSearch.enabled && smartSearch,
      assistant: assistantSettings({ localFeatures: config.localFeatures }).enabled,
      mcp: config.connectedApps.allowMcp !== false,
      facialRecognition: isFacialRecognitionEnabled(config.machineLearning),
      duplicateDetection: isDuplicateDetectionEnabled(config.machineLearning),
      map: config.map.enabled,
      reverseGeocoding: config.reverseGeocoding.enabled,
      importFaces: config.metadata.faces.import,
      sidecar: true,
      search: true,
      trash: config.trash.enabled,
      oauth: config.oauth.enabled,
      oauthAutoLaunch: config.oauth.autoLaunch,
      ocr: isOcrEnabled(config.machineLearning),
      passwordLogin: config.passwordLogin.enabled,
      configFile: Boolean(configFile),
      email: config.notifications.smtp.enabled,
      imageDescription: isImageDescriptionEnabled(config.machineLearning),
      nsfwDetection: isNsfwDetectionEnabled(config.machineLearning),
      videoUnderstanding: isVideoUnderstandingEnabled(config.machineLearning),
      nsfwHiding: isNsfwHidingEnabled(config.machineLearning),
      physicalDeduplication: true,
      realtimeTranscoding: config.ffmpeg.realtime.enabled,
      prints: arePrintsAvailable(environment),
      printStore: arePrintStoreAvailable(environment),
      jobCapacity: { value: capacity.value, fromEnvironment: capacity.source === 'environment' },
    };
  }

  async getSystemConfig(via: FrameleafVia | null = null): Promise<ServerConfigDto> {
    const config = await this.getConfig({ withCache: true });
    const isInitialized = !(await this.isSetupAvailable());
    const setupState = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafSetup);
    const geocodingState = await this.systemMetadataRepository.get(SystemMetadataKey.ReverseGeocodingState);
    const { link, linked } = await readCloudLink(this.cloudContext);
    const { publicUrl } = await remoteAccessPublication(config.frameleafCloud.remoteAccess, this.cloudContext);
    // FL-2371: the secure home-network address the sign-in page may switch to, while the edge worker serves it
    const localHttps = config.frameleafCloud.localHttps.enabled
      ? publishedLocalHttps(await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafRemoteAccess), true)
      : null;

    const env = this.configRepository.getEnv();
    const userVisibility = effectiveUserVisibility(config.server);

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
      isOnboarded: setupState?.completed === true,
      isNewServerSetup: setupState?.completed !== true && setupState?.flow === 'new',
      externalDomain: withBasePath(config.server.externalDomain, env.basePath),
      basePath: env.basePath,
      publicUsers: userVisibility === UserVisibility.Everyone,
      userVisibility,
      mapDarkStyleUrl: config.map.darkStyle,
      mapLightStyleUrl: config.map.lightStyle,
      maintenanceMode: false,
      placesRestoring: geocodingState?.restoring === true,
      defaultImageDescriptionRawPromptTemplate: DEFAULT_RAW_PROMPT_TEMPLATE,
      minFaces: config.machineLearning.facialRecognition.minFaces,
      frameleaf: {
        via,
        cloudConfigured: Boolean(env.frameleafCloud.url),
        signInAvailable: Boolean(signInClient(link, linked)),
        signInRequired: isRemoteVia(via) && !config.frameleafCloud.remoteAccess.allowPasswordOverRelay,
        publicUrl,
        localHttps,
      },
    };
  }

  async getConnections(): Promise<RemoteConnectionsResponseDto> {
    const config = await this.getConfig({ withCache: false });
    const publication = await remoteAccessPublication(config.frameleafCloud.remoteAccess, this.cloudContext);

    if (publication.connections.some((candidate) => candidate.kind === 'local')) {
      return publication;
    }

    const fallbackLocal = await homeConnectionCandidates(this.cloudContext);
    return {
      ...publication,
      connections: [...publication.connections, ...fallbackLocal],
    };
  }

  async getStatistics(): Promise<ServerStatsResponseDto> {
    const rows = await this.userRepository.getUserStats();
    const totals = new ServerStatsResponseDto();
    totals.photos = 0;
    totals.videos = 0;
    totals.usage = 0;
    totals.usagePhotos = 0;
    totals.usageVideos = 0;
    totals.usageByUser = [];

    for (const row of rows) {
      const userUsage = toUsageRow(row);
      totals.photos += userUsage.photos - row.copyPhotos;
      totals.videos += userUsage.videos - row.copyVideos;
      totals.usage += userUsage.usage - row.copyUsage;
      totals.usagePhotos += userUsage.usagePhotos - row.copyUsagePhotos;
      totals.usageVideos += userUsage.usageVideos - row.copyUsageVideos;
      totals.usageByUser.push(userUsage);
    }

    return totals;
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

  private get cloudContext() {
    return {
      configRepository: this.configRepository,
      systemMetadataRepository: this.systemMetadataRepository,
    };
  }

  private get identityContext() {
    return {
      ...this.cloudContext,
      databaseRepository: this.databaseRepository,
      instanceIdentityRepository: this.instanceIdentityRepository,
      frameleafCloudRepository: this.frameleafCloudRepository,
    };
  }

  private async markConfigFileSetupComplete(): Promise<void> {
    await this.systemMetadataRepository.set(SystemMetadataKey.AdminOnboarding, {
      isOnboarded: true,
    });

    const setupState = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafSetup);
    if (setupState?.completed) {
      return;
    }

    const nowIso = new Date().toISOString();
    await this.systemMetadataRepository.set(SystemMetadataKey.FrameleafSetup, {
      completed: true,
      completedAt: nowIso,
      flow: setupState?.flow ?? null,
      progress: null,
      updatedAt: nowIso,
    });
  }

  private async emitStartupSummary(): Promise<void> {
    const { database, storage, port } = this.configRepository.getEnv();
    const { machineLearning } = await this.getConfig({ withCache: true });
    const lines = startupSummary({
      worker: this.configRepository.getWorker(),
      version: serverVersion.toString(),
      database: database.config,
      postgresVersion: await this.databaseRepository.getPostgresVersion(),
      mediaLocation: StorageCore.getMediaLocation(),
      importRoots: storage.importRoots,
      machineLearning,
      port,
    });

    for (const line of lines) {
      this.logger.log(line);
    }
  }

  private async resolveIdentitySigners(): Promise<{
    current: FrameleafKeySigner;
    retiring: FrameleafKeySigner | null;
  }> {
    const storedRecord = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafInstance);
    let activeSigner: FrameleafKeySigner | null;
    try {
      activeSigner = this.instanceIdentityRepository.currentSigner();
    } catch {
      activeSigner = null;
    }

    const identity =
      storedRecord && activeSigner?.kid === storedRecord.kid
        ? storedRecord
        : await loadInstanceIdentity(this.identityContext);

    const current = this.instanceIdentityRepository.currentSigner();
    const retiringCandidate = await this.instanceIdentityRepository.retiringSigner(identity);
    const retiring = retiringCandidate && retiringCandidate.kid !== current.kid ? retiringCandidate : null;

    return { current, retiring };
  }

  private async readStorageBreakdown(): Promise<ServerStorageBreakdownDto | undefined> {
    if (this.breakdownCache) {
      const ageMs = Date.now() - this.breakdownCache.capturedAt;
      if (ageMs >= BREAKDOWN_CACHE_TTL_MS) {
        void this.computeStorageBreakdown();
      }
      return this.breakdownCache.value;
    }

    const pending = this.computeStorageBreakdown();
    const timeout = waitWithUnref(BREAKDOWN_COLD_TIMEOUT_MS);
    try {
      return await Promise.race([pending, timeout.promise]);
    } finally {
      timeout.cancel();
    }
  }

  private computeStorageBreakdown(): Promise<ServerStorageBreakdownDto | undefined> {
    if (this.breakdownInFlight) {
      return this.breakdownInFlight;
    }

    const task = (async (): Promise<ServerStorageBreakdownDto | undefined> => {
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

        const originalsBytes = userStats.reduce(
          (sum, entry) => sum + Math.max(0, (entry.usage ?? 0) - (entry.copyUsage ?? 0)),
          0,
        );

        const value: ServerStorageBreakdownDto = {
          originalsBytes: Math.max(0, Math.round(originalsBytes)),
          encodedVideosBytes: Math.max(0, Math.round(encodedVideosBytes)),
          thumbnailsBytes: Math.max(0, Math.round(thumbnailsBytes)),
          backupsBytes: Math.max(0, Math.round(backupsBytes)),
        };

        this.breakdownCache = { capturedAt: Date.now(), value };
        return value;
      } catch (error) {
        this.logger.warn(`Could not compute storage breakdown: ${error}`);
        return undefined;
      } finally {
        this.breakdownInFlight = null;
      }
    })();

    this.breakdownInFlight = task;
    return task;
  }

  private async persistHomeAddress(url: string | null): Promise<void> {
    if (!url) {
      return;
    }

    const now = Date.now();
    if (this.savedHomeAddress?.url === url && now - this.savedHomeAddress.recordedAt < HOME_ADDRESS_SAVE_MS) {
      return;
    }

    await this.systemMetadataRepository.set(FRAMELEAF_HOME_ADDRESS_KEY, {
      url,
      updatedAt: new Date(now).toISOString(),
    });
    this.savedHomeAddress = { url, recordedAt: now };
  }

  private async probeImageCapabilities(): Promise<ImageCapabilitiesDto> {
    const capabilities = createEmptyImageCapabilities();

    try {
      const codec = await this.mediaRepository.getHdrCodecCapabilities();
      if (!codec) {
        return capabilities;
      }

      const unavailable = new Set(capabilities.unavailable);
      const decode: string[] = ['gain-map-jpeg'];
      if (codec.heicDecoder) {
        decode.push('sdr-heic', 'pq-heic', 'hlg-heic');
      }
      if (codec.avifDecoder) {
        decode.push('sdr-avif', 'pq-avif', 'hlg-avif');
      }
      if (codec.heicDecoder && codec.appleGainMapDecoder) {
        decode.push('apple-gain-map-heic');
        unavailable.delete('apple-gain-map-heic');
      }
      if (codec.isoGainMapDecoder && (codec.heicDecoder || codec.avifDecoder)) {
        decode.push('iso-adaptive-heif');
        unavailable.delete('iso-adaptive-heif');
      }

      const exportFormats: string[] = ['sdr-jpeg', 'hdr-jpeg'];
      if (codec.heicPqEncoder) {
        exportFormats.push('hdr-heic');
        unavailable.delete('hdr-heic');
      }

      return {
        experimentalEnabled: true,
        qualified: true,
        renderer: codec.renderer ?? DEFAULT_HDR_RENDERER,
        codecs: { libheif: codec.libheif, libultrahdr: codec.libultrahdr },
        decode,
        render: ['linear-hdr-develop'],
        export: exportFormats,
        unavailable: [...unavailable],
      };
    } catch {
      this.logger.warn('HDR codec capability probe unavailable');
      return capabilities;
    }
  }

  private async resolveCloudFlags() {
    const { linked } = await readCloudLink(this.cloudContext);
    const licenses = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafLicense);
    const entitlements = entitlementFlags([licenses?.key, licenses?.plan]);

    return {
      frameleafCloud: linked,
      remoteAccess: linked && entitlements.remoteAccess,
      cloudMl: linked && entitlements.cloudMl,
      cloudBackup: linked && entitlements.cloudBackup,
      supporter: entitlements.supporter,
    };
  }
}
