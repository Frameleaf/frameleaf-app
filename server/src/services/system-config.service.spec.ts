import { BadRequestException, ConflictException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { cloneDeep, get } from 'lodash-es';
import {
  AdminConfigDto,
  LoginPageMessageFormat,
  RestorationStyle,
  SystemConfig,
  UserVisibility,
  defaults,
} from 'src/dtos/config.dto.js';
import { VideoTrimMode } from 'src/dtos/editing.dto.js';
import { mapConfig } from 'src/dtos/system-config.dto.js';
import * as enumMod from 'src/enum.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { LanDiscoveryService } from 'src/services/lan-discovery.service.js';
import { MetadataService } from 'src/services/metadata.service.js';
import * as systemConfigMod from 'src/services/system-config.service.js';
import { DeepPartial } from 'src/types.js';
import { clearConfigCache, getConfigRevision } from 'src/utils/config.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { mlDestinationStub } from 'test/fixtures/ml-destination.stub.js';
import * as configRepoMock from 'test/repositories/config.repository.mock.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const {
  AudioCodec,
  CQMode,
  ClassificationRuleAction,
  Colorspace,
  ConfigCredential,
  DatabaseLock,
  FrameleafWorker,
  HlsVideoResolution,
  ImageFormat,
  LogLevel,
  MachineLearningHardwareAcceleration,
  MailTransportType,
  OAuthTokenEndpointAuthMethod,
  OvernightStepTiming,
  QueueName,
  ReleaseChannel,
  SystemMetadataKey,
  ToneMapping,
  TranscodeHardwareAcceleration,
  TranscodePolicy,
  VersionCheckFrequency,
  VideoCodec,
  VideoContainer,
} = enumMod;
const { SystemConfigService } = systemConfigMod;
const { mockEnvData } = configRepoMock;

const partialConfig = {
  ffmpeg: { crf: 30 },
  oauth: { autoLaunch: true },
  trash: { days: 10 },
  user: { deleteDelay: 15 },
} satisfies DeepPartial<SystemConfig>;

const updatedConfig = Object.freeze<SystemConfig>({
  job: {
    [QueueName.BackgroundTask]: { concurrency: 5 },
    [QueueName.SmartSearch]: { concurrency: 2 },
    [QueueName.VideoDuplicateDetection]: { concurrency: 1 },
    [QueueName.MediaHealth]: { concurrency: 2 },
    [QueueName.MetadataExtraction]: { concurrency: 5 },
    [QueueName.FaceDetection]: { concurrency: 2 },
    [QueueName.Search]: { concurrency: 5 },
    [QueueName.Sidecar]: { concurrency: 5 },
    [QueueName.Library]: { concurrency: 5 },
    [QueueName.Migration]: { concurrency: 5 },
    [QueueName.ThumbnailGeneration]: { concurrency: 3 },
    [QueueName.VideoConversion]: { concurrency: 1 },
    [QueueName.Notification]: { concurrency: 5 },
    [QueueName.Ocr]: { concurrency: 1 },
    [QueueName.ImageEnrichment]: { concurrency: 2 },
    [QueueName.ImageDescription]: { concurrency: 2 },
    [QueueName.NsfwDetection]: { concurrency: 2 },
    [QueueName.Workflow]: { concurrency: 5 },
    [QueueName.IntegrityCheck]: { concurrency: 1 },
    [QueueName.Editor]: { concurrency: 2 },
    [QueueName.PetRecognition]: { concurrency: 1 },
    capacity: 0,
  },
  backup: {
    database: {
      enabled: true,
      cronExpression: '0 02 * * *',
      keepLastAmount: 14,
    },
    schedule: {
      cronExpression: '',
    },
  },
  signInPolicy: { require: 'administrators-away', applyToOlderApps: false },
  connectedApps: { allowMcp: true, allowRegistration: false },
  analytics: {
    enabled: true,
    historyDays: 730,
  },
  localFeatures: {
    askSearch: {
      enabled: true,
      maxResults: 100,
    },
    assistant: {
      enabled: true,
      maxResults: 100,
      planner: false,
    },
  },
  ffmpeg: {
    crf: 30,
    threads: 0,
    preset: 'ultrafast',
    targetAudioCodec: AudioCodec.Aac,
    acceptedAudioCodecs: [AudioCodec.Aac, AudioCodec.Mp3, AudioCodec.Opus],
    targetResolution: '1080',
    targetVideoCodec: VideoCodec.H264,
    acceptedVideoCodecs: [VideoCodec.H264],
    acceptedContainers: [VideoContainer.Mov, VideoContainer.Ogg, VideoContainer.Webm],
    maxBitrate: '0',
    bframes: -1,
    refs: 0,
    gopSize: 0,
    temporalAQ: false,
    cqMode: CQMode.Auto,
    twoPass: false,
    preferredHwDevice: 'auto',
    transcode: TranscodePolicy.Required,
    accel: TranscodeHardwareAcceleration.Disabled,
    accelDecode: true,
    softwareFallback: [],
    tonemap: ToneMapping.Hable,
    realtime: {
      enabled: false,
      videoCodecs: [VideoCodec.H264, VideoCodec.Hevc],
      resolutions: [HlsVideoResolution.p480, HlsVideoResolution.p720, HlsVideoResolution.p1080],
    },
  },
  integrityChecks: {
    untrackedFiles: {
      enabled: true,
      cronExpression: '0 03 * * *',
    },
    missingFiles: {
      enabled: true,
      cronExpression: '0 03 * * *',
    },
    checksumFiles: {
      enabled: true,
      cronExpression: '0 03 * * *',
      timeLimit: 60 * 60 * 1000,
      percentageLimit: 1,
    },
  },
  logging: {
    enabled: true,
    level: LogLevel.Log,
  },
  metadata: {
    faces: {
      import: false,
      write: true,
    },
    dateFromFileName: true,
  },
  machineLearning: {
    enabled: true,
    urls: ['http://frameleaf-machine-learning:3003'],
    availabilityChecks: {
      enabled: true,
      interval: 30_000,
      timeout: 2000,
    },
    clip: {
      enabled: true,
      modelName: 'ViT-B-16-SigLIP-384__webli',
      zeroShotTagging: {
        enabled: true,
        minSimilarity: 0.25,
        maxTags: 6,
      },
      wildlife: {
        enabled: false,
        scope: 'all',
      },
    },
    duplicateDetection: {
      enabled: true,
      maxDistance: 0.01,
      preferOriginalFormat: true,
      enhancedVideo: {
        enabled: true,
        minMatchFraction: 0.7,
        maxHashDistance: 8,
        frameCount: 4,
        minMatchingFrames: 2,
        maxDistance: 0.01,
      },
    },
    facialRecognition: {
      enabled: true,
      modelName: 'buffalo_l',
      minScore: 0.7,
      maxDistance: 0.5,
      minFaces: 3,
    },
    eyeScores: {
      enabled: true,
      closedBelow: 0.35,
      softBelow: 0.3,
    },
    ocr: {
      enabled: true,
      modelName: 'PP-OCRv5_mobile',
      minDetectionScore: 0.5,
      minRecognitionScore: 0.8,
      maxResolution: 736,
      documentFields: false,
    },
    imageDescription: {
      enabled: true,
      acceleration: MachineLearningHardwareAcceleration.Auto,
      modelName: 'Qwen/Qwen2.5-VL-3B-Instruct',
      fallbackModelName: 'microsoft/Florence-2-base-ft',
      device: 'AUTO',
      videoMomentCaptions: false,
      prompt: {
        style: 'balanced',
        sentenceCountTarget: 3,
        lookFor: [
          'brands',
          'signage',
          'screens',
          'documents',
          'uniforms',
          'tools',
          'vehicles',
          'animals',
          'food',
          'landmarks',
        ],
        customVocabulary: [],
        customInstructions: '',
        nsfwIndicators: [
          'adult-nudity',
          'bare-buttocks',
          'bondage',
          'explicit',
          'exposed-genitals',
          'naked',
          'nsfw',
          'nudity',
          'restraint',
          'sex-toy',
          'sexual-activity',
        ],
        medicalIndicators: [
          'bandage',
          'cast',
          'crutches',
          'exam-table',
          'hospital',
          'iv-line',
          'lab-result',
          'medical',
          'medical-monitor',
          'medical-paperwork',
          'mobility-aid',
          'pill-organizer',
          'prescription',
          'syringe',
          'ultrasound',
          'wheelchair',
          'wound',
          'x-ray',
        ],
        forbiddenInferences: ['diagnoses', 'medication names', 'procedures', 'pregnancy', 'disability'],
        identityInjection: { enabled: true, maxNames: 5, minFaceConfidence: 0.7 },
        advanced: { enabled: false, rawPromptTemplate: '', placeholderValidation: 'strict' },
      },
      pendingRequeueAt: null,
      lastConfigChangeAt: null,
    },
    nsfwDetection: {
      enabled: false,
      modelName: 'onnx-community/nsfw_image_detection-ONNX',
      threshold: 0.85,
      device: 'AUTO',
      hideFromLibrary: false,
    },
    videoUnderstanding: { enabled: false },
    petRecognition: { enabled: false },
    speech: { modelName: 'whisper-small' },
    studioAudio: { translateCaptions: false, voiceCleanup: false, movieMusic: false },
  },
  map: {
    enabled: true,
    lightStyle: 'https://tiles.frameleaf.cloud/v1/style/light.json',
    darkStyle: 'https://tiles.frameleaf.cloud/v1/style/dark.json',
  },
  nightlyTasks: {
    startTime: '00:00',
    databaseCleanup: true,
    clusterNewFaces: true,
    missingThumbnails: true,
    reprocessUnfinished: true,
    generateMemories: true,
    syncQuotaUsage: true,
    stopTime: '06:00',
    days: [0, 1, 2, 3, 4, 5, 6],
    emptyTrash: true,
    quietHours: true,
    weeklyDay: 0,
    steps: {
      cleanup: OvernightStepTiming.Nightly,
      folders: OvernightStepTiming.Nightly,
      icloud: OvernightStepTiming.Nightly,
      fileChecks: OvernightStepTiming.Nightly,
    },
  },
  reverseGeocoding: {
    enabled: true,
  },
  oauth: {
    accountManagementUrl: '',
    autoLaunch: true,
    autoRegister: true,
    buttonText: 'Sign in with your provider',
    clientId: '',
    clientSecret: '',
    defaultStorageQuota: null,
    enabled: false,
    issuerUrl: '',
    endSessionEndpoint: '',
    mobileOverrideEnabled: false,
    mobileRedirectUri: '',
    prompt: '',
    scope: 'openid email profile',
    signingAlgorithm: 'RS256',
    profileSigningAlgorithm: 'none',
    tokenEndpointAuthMethod: OAuthTokenEndpointAuthMethod.ClientSecretPost,
    timeout: 30_000,
    allowInsecureRequests: false,
    storageLabelClaim: 'preferred_username',
    storageQuotaClaim: 'frameleaf_quota',
    roleClaim: 'frameleaf_role',
  },
  passwordLogin: {
    enabled: true,
  },
  server: {
    name: '',
    externalDomain: '',
    logo: '',
    loginPageMessage: '',
    loginPageMessageFormat: LoginPageMessageFormat.Plain,
    timeZone: '',
    publicUsers: true,
    userVisibility: UserVisibility.SharedWith,
    lanDiscovery: true,
    automationsLocalNetwork: false,
    accountRequests: false,
  },
  storageTemplate: {
    enabled: false,
    hashVerificationEnabled: true,
    template: '{{y}}/{{y}}-{{MM}}-{{dd}}/{{filename}}',
  },
  image: {
    thumbnail: {
      size: 250,
      format: ImageFormat.Webp,
      quality: 80,
      progressive: false,
    },
    preview: {
      size: 1440,
      format: ImageFormat.Jpeg,
      quality: 80,
      progressive: false,
    },
    fullsize: { enabled: false, format: ImageFormat.Jpeg, quality: 80, progressive: false },
    colorspace: Colorspace.P3,
    extractEmbedded: false,
    enhancedRaw: {
      enabled: true,
    },
  },
  newVersionCheck: {
    enabled: false,
    channel: ReleaseChannel.Stable,
    frequency: VersionCheckFrequency.Daily,
  },
  storageWarning: {
    percent: 90,
  },
  trash: {
    enabled: true,
    days: 10,
  },
  theme: {
    customCss: '',
    customCssEnabled: true,
  },
  library: {
    scan: {
      enabled: true,
      cronExpression: '0 0 * * *',
    },
    watch: {
      enabled: false,
    },
  },
  user: {
    deleteDelay: 15,
    newUserStorageQuota: null,
  },
  notifications: {
    unifiedPush: { allowLocalTargets: false, availability: 'all' },
    smtp: {
      enabled: false,
      from: '',
      replyTo: '',
      transport: {
        type: MailTransportType.Smtp,
        host: '',
        port: 587,
        secure: false,
        username: '',
        password: '',
        ignoreCert: false,
      },
    },
  },
  templates: {
    email: {
      albumInviteTemplate: '',
      welcomeTemplate: '',
      albumUpdateTemplate: '',
      invitationFirstLine: '',
      showBranding: true,
    },
  },
  smartAlbums: {
    enabled: false,
    rules: { visualCategories: true, defaultAction: ClassificationRuleAction.Review },
    builtIn: {
      travel: {
        enabled: true,
        name: 'Travel',
        tagTriggers: ['airport', 'beach', 'mountain', 'landmark', 'hotel', 'passport', 'suitcase', 'tourist'],
        clipQueries: ['vacation travel landscape', 'tourist destination'],
        threshold: 0.28,
      },
      documents: {
        enabled: true,
        name: 'Documents & Receipts',
        tagTriggers: ['receipt', 'document', 'invoice', 'paperwork', 'scan', 'id-card'],
        clipQueries: ['paper document', 'receipt or invoice'],
        threshold: 0.28,
      },
      screenshots: {
        enabled: true,
        name: 'Screenshots',
        tagTriggers: ['screenshot', 'ui', 'screen-capture', 'user-interface'],
        clipQueries: ['phone or computer screenshot'],
        threshold: 0.28,
      },
      food: {
        enabled: true,
        name: 'Food',
        tagTriggers: ['food', 'meal', 'dish', 'restaurant', 'plate', 'cooking'],
        clipQueries: ['plated food meal', 'restaurant dish'],
        threshold: 0.28,
      },
      pets: {
        enabled: true,
        name: 'Pets',
        tagTriggers: ['pet', 'dog', 'cat', 'puppy', 'kitten'],
        clipQueries: ['domestic pet animal'],
        threshold: 0.28,
      },
      nature: {
        enabled: true,
        name: 'Nature',
        tagTriggers: ['nature', 'forest', 'mountain', 'ocean', 'sunset', 'wildlife', 'flower'],
        clipQueries: ['natural landscape', 'wildlife'],
        threshold: 0.28,
      },
    },
  },
  frameleafCloud: {
    signIn: { buttonText: 'Sign in with Frameleaf', showOnLocalLogin: false, invitedStorageQuota: null },
    remoteAccess: {
      enabled: false,
      mode: 'relay',
      directPort: 2443,
      portMapping: true,
      allowOriginalsOverRelay: false,
      allowPasswordOverRelay: false,
      publicUrl: 'frameleaf',
      customHostname: { host: '', status: 'pending', checkedAt: null },
    },
    localHttps: { enabled: true },
    cloudMl: {
      enabled: false,
      routing: {
        descriptions: 'local',
        upscale: 'local',
        restoration: 'local',
        studio: 'local',
        interpolation: 'local',
      },
      startWith: 'local',
      autoDescribe: { enabled: false, dailyBudgetUsd: 2 },
      faces: { enabled: false },
      spenders: [],
    },
    cloudBackup: {
      enabled: false,
      target: 'off',
      s3: { endpoint: '', region: '', bucket: '', accessKeyId: '', secretAccessKey: '' },
      keyMode: 'server',
      include: { thumbs: false, encodedVideo: false },
      schedule: { cronExpression: '0 3 * * *' },
      retention: { keepDaily: 7, keepWeekly: 4, keepMonthly: 12 },
      verifyWeekly: true,
      escrow: false,
      uploadLimit: { enabled: false, mbps: 20 },
      uploadHours: { enabled: false, start: '01:00', stop: '07:00' },
    },
  },
  libraryCare: {
    healthScan: true,
    healthScanCronExpression: '0 02 * * *',
    checksumScan: true,
    integrityAudit: true,
    livePhotoRepair: true,
    rawRecovery: true,
    duplicateReview: true,
    incrementalEnrichment: true,
    manualMetadata: true,
    autoRepair: true,
    askPhones: true,
    putBackFoundFiles: true,
    clearGonePreviews: true,
  },
  editing: {
    trimMode: VideoTrimMode.Precise,
    restoration: {
      style: RestorationStyle.Faithful,
      upscaleModel: null,
      restorationModel: null,
      interpolationModel: null,
      smoothMotionEnabled: true,
    },
  },
  help: { askEnabled: true },
  icloud: { enabled: true },
  sharedLinks: { defaultExpiryDays: null },
});

const sampleOverrides = partialConfig;
const mergedExpectedConfig = updatedConfig;

describe('SystemConfigService', suiteBlock_1);
function suiteBlock_1() {
  let sut: InstanceType<typeof SystemConfigService>, mocks: ServiceMocks;
  let service: InstanceType<typeof SystemConfigService>, deps: ServiceMocks;
  const configWrites = () =>
    mocks.systemMetadata.set.mock.calls
      .filter(([key]) => key === SystemMetadataKey.SystemConfig)
      .map(([, value]) => value);

  const initHarness = () => {
    const harness = newTestService(SystemConfigService);
    sut = service = harness.sut;
    mocks = deps = harness.mocks;
  };
  beforeEach(initHarness);

  it('constructs the service instance', specCase_2);
  function specCase_2() {
    expect(service).toBeDefined();
  }
  describe('getPublicConfig (FL-158)', () => {
    const secret = 'edge-secret-0123456789';

    beforeEach(() => {
      const env = mockEnvData({});
      mocks.config.getEnv.mockReturnValue({
        ...env,
        frameleafCloud: {
          ...env.frameleafCloud,
          url: 'https://cloud.test',
          edge: { ...env.frameleafCloud.edge, secret },
          localUrl: 'http://192.168.1.10:2283',
        },
      });
      mocks.systemMetadata.get.mockImplementation((key) =>
        Promise.resolve(
          (key === SystemMetadataKey.FrameleafCloudLink
            ? {
                status: 'linked',
                cloudUrl: 'https://cloud.test',
                instanceId: 'instance-1',
                oidc: { issuer: 'https://id.cloud.test', clientId: 'instance-1' },
                services: { relayOrigin: 'https://r.label.frameleaf.test' },
              }
            : null) as never,
        ),
      );
    });

    it('offers only Sign in with Frameleaf to a visitor arriving through remote access', async () => {
      await expect(sut.getPublicConfig({ via: 'relay', clientIp: '203.0.113.9' })).resolves.toMatchObject({
        frameleaf: {
          signInAvailable: true,
          signInRequired: true,
          via: 'relay',
          relayHost: 'r.label.frameleaf.test',
          localUrl: null,
          sameNetwork: false,
        },
      });
    });

    it('offers the local address to a remote-access visitor on the home network', async () => {
      await expect(sut.getPublicConfig({ via: 'relay', clientIp: '192.168.1.44' })).resolves.toMatchObject({
        frameleaf: { signInRequired: true, sameNetwork: true, localUrl: 'http://192.168.1.10:2283' },
      });
    });

    it('sends a visitor on a home address through the published public address to sign in (FL-167)', async () => {
      const link = {
        status: 'linked',
        cloudUrl: 'https://cloud.test',
        instanceId: 'instance-1',
        oidc: { issuer: 'https://id.cloud.test', clientId: 'instance-1' },
      };
      let remoteAccess: Record<string, unknown> = { enabled: true };
      const edge = {
        status: 'ready',
        updatedAt: new Date().toISOString(),
        names: { instanceId: 'instance-1', names: { relay: 'r.u225vlzhsdlhwh4l.frameleaf.net' } },
        relay: { connected: true },
        direct: { listening: true, port: 2443, cgnatSuspected: false },
        candidates: [
          { kind: 'local', uri: 'https://192-168-1-10.u225vlzhsdlhwh4l.frameleaf.net:2443', relay: false },
          { kind: 'relay', uri: 'https://r.u225vlzhsdlhwh4l.frameleaf.net', relay: true },
        ],
      };
      mocks.systemMetadata.get.mockImplementation((key) =>
        Promise.resolve(
          (key === SystemMetadataKey.FrameleafCloudLink
            ? link
            : key === SystemMetadataKey.FrameleafRemoteAccess
              ? edge
              : key === SystemMetadataKey.SystemConfig
                ? { frameleafCloud: { remoteAccess } }
                : null) as never,
        ),
      );
      await expect(sut.getPublicConfig({ via: 'lan', clientIp: '192.168.1.44' })).resolves.toMatchObject({
        frameleaf: { signInOrigin: 'https://r.u225vlzhsdlhwh4l.frameleaf.net', signInRequired: false },
      });
      // "Use my domain" with a verified custom hostname: that is the sign-in address
      remoteAccess = {
        enabled: true,
        publicUrl: 'custom',
        customHostname: { host: 'photos.example.com', status: 'verified', checkedAt: null },
      };
      await expect(sut.getPublicConfig({ via: 'lan', clientIp: '192.168.1.44' })).resolves.toMatchObject({
        frameleaf: { signInOrigin: 'https://photos.example.com' },
      });
      // not for a remote visitor (they are on it already), and not while the relay is down
      await expect(sut.getPublicConfig({ via: 'relay', clientIp: '203.0.113.9' })).resolves.toMatchObject({
        frameleaf: { signInOrigin: null },
      });
      edge.relay.connected = false;
      await expect(sut.getPublicConfig({ via: 'lan', clientIp: '192.168.1.44' })).resolves.toMatchObject({
        frameleaf: { signInOrigin: null },
      });
    });

    it('treats an arrival the edge worker did not vouch for as home, and is unavailable when not linked', async () => {
      // FL-161: the via middleware already dropped any client-supplied header; what reaches here is its verdict
      await expect(sut.getPublicConfig({ via: null, clientIp: '203.0.113.9' })).resolves.toMatchObject({
        frameleaf: { signInRequired: false, via: null, signInAvailable: true, localUrl: null },
      });
      mocks.systemMetadata.get.mockResolvedValue(null as never);
      await expect(sut.getPublicConfig()).resolves.toMatchObject({
        frameleaf: { signInAvailable: false, signInRequired: false },
      });
    });

    it('offers the password form away from home once an administrator allowed it (FL-161)', async () => {
      mocks.systemMetadata.get.mockImplementation((key) =>
        Promise.resolve(
          (key === SystemMetadataKey.SystemConfig
            ? { frameleafCloud: { remoteAccess: { allowOriginalsOverRelay: false, allowPasswordOverRelay: true } } }
            : null) as never,
        ),
      );
      await expect(sut.getPublicConfig({ via: 'wan', clientIp: '203.0.113.9' })).resolves.toMatchObject({
        frameleaf: { signInRequired: false, via: 'wan' },
      });
    });

    it('publishes the instance id, public address and sign-in in /.well-known/frameleaf while linked (FL-161)', async () => {
      await expect(sut.getWellKnown()).resolves.toEqual({
        api: { endpoint: '/api' },
        frameleaf: { instanceId: 'instance-1', publicUrl: 'https://r.label.frameleaf.test', signIn: true },
      });

      mocks.systemMetadata.get.mockResolvedValue(null as never);
      await expect(sut.getWellKnown()).resolves.toEqual({
        api: { endpoint: '/api' },
        frameleaf: { instanceId: null, publicUrl: null, signIn: false },
      });
    });
  });

  describe('time zone (FL-426)', () => {
    it("runs every worker's schedules in the chosen time zone, at start and after a change", () => {
      mocks.cron.setTimeZone.mockReturnValue();
      const config = cloneDeep(defaults);
      sut.onConfigInit({ newConfig: config });
      expect(mocks.cron.setTimeZone).toHaveBeenLastCalledWith('');

      config.server.timeZone = 'Europe/London';
      sut.onConfigUpdate({ newConfig: config, oldConfig: defaults });
      expect(mocks.cron.setTimeZone).toHaveBeenLastCalledWith('Europe/London');
    });
  });

  describe('reading defaults and active configuration', suiteBlock_3);
  function suiteBlock_3() {
    it('returns mapped defaults without querying metadata storage', specCase_4);
    function specCase_4() {
      deps.systemMetadata.get.mockResolvedValue(sampleOverrides);
      expect(service.getAdminConfigDefaults()).toEqual(mapConfig(defaults));
      expect(deps.systemMetadata.get).not.toHaveBeenCalled();
    }
    it('returns mapped defaults when stored metadata is empty', specCase_5);
    async function specCase_5() {
      deps.systemMetadata.get.mockResolvedValue({});
      const active = await service.getAdminConfig();
      expect(active).toEqual(mapConfig(defaults));
    }
    it('keeps the saved Frameleaf version-check choice (FL-80; it only asks Frameleaf releases)', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ newVersionCheck: { enabled: true } });
      const config = await sut.getAdminConfig();
      expect(config.newVersionCheck.enabled).toBe(true);
    });

    it('keeps the version-check choice from file configuration', async () => {
      mocks.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'immich-config.json' }));
      mocks.systemMetadata.readFile.mockResolvedValue(JSON.stringify({ newVersionCheck: { enabled: true } }));
      const config = await sut.getAdminConfig();
      expect(config.newVersionCheck.enabled).toBe(true);
    });

    it('keeps the saved update-check frequency and defaults it to daily (FL-71)', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ newVersionCheck: { enabled: true } });
      await expect(sut.getAdminConfig()).resolves.toMatchObject({
        newVersionCheck: { enabled: true, frequency: VersionCheckFrequency.Daily },
      });

      mocks.systemMetadata.get.mockResolvedValue({ newVersionCheck: { frequency: VersionCheckFrequency.Weekly } });
      await expect(sut.getAdminConfig()).resolves.toMatchObject({
        newVersionCheck: { frequency: VersionCheckFrequency.Weekly },
      });
    });

    it('reads the update-check frequency from file configuration (FL-71)', async () => {
      mocks.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'immich-config.json' }));
      mocks.systemMetadata.readFile.mockResolvedValue(
        JSON.stringify({ newVersionCheck: { enabled: true, frequency: 'weekly' } }),
      );
      const config = await sut.getAdminConfig();
      expect(config.newVersionCheck.frequency).toBe(VersionCheckFrequency.Weekly);
    });

    it('rejects an update-check frequency the server does not offer (FL-71)', async () => {
      mocks.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'immich-config.json' }));
      mocks.systemMetadata.readFile.mockResolvedValue(JSON.stringify({ newVersionCheck: { frequency: 'hourly' } }));
      await expect(sut.getAdminConfig()).rejects.toThrow();
    });

    it('keeps a saved welcome message with markup as web formatting until a format is chosen (FL-426)', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ server: { loginPageMessage: 'Hello, <b>family</b>' } });
      await expect(sut.getAdminConfig()).resolves.toMatchObject({
        server: { loginPageMessage: 'Hello, <b>family</b>', loginPageMessageFormat: LoginPageMessageFormat.Html },
      });

      mocks.systemMetadata.get.mockResolvedValue({ server: { loginPageMessage: 'Hello, family' } });
      await expect(sut.getAdminConfig()).resolves.toMatchObject({
        server: { loginPageMessageFormat: LoginPageMessageFormat.Plain },
      });

      mocks.systemMetadata.get.mockResolvedValue({
        server: { loginPageMessage: 'Use <b> for bold', loginPageMessageFormat: LoginPageMessageFormat.Plain },
      });
      await expect(sut.getAdminConfig()).resolves.toMatchObject({
        server: { loginPageMessageFormat: LoginPageMessageFormat.Plain },
      });
    });

    it('keeps what a stored publicUsers switch did until a share-list choice is made (FL-865)', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ server: { publicUsers: false } });
      await expect(sut.getAdminConfig()).resolves.toMatchObject({
        server: { userVisibility: UserVisibility.Nobody },
      });

      mocks.systemMetadata.get.mockResolvedValue({ server: { publicUsers: true } });
      await expect(sut.getAdminConfig()).resolves.toMatchObject({
        server: { userVisibility: UserVisibility.Everyone },
      });

      mocks.systemMetadata.get.mockResolvedValue({
        server: { publicUsers: false, userVisibility: UserVisibility.SharedWith },
      });
      await expect(sut.getAdminConfig()).resolves.toMatchObject({
        server: { userVisibility: UserVisibility.SharedWith },
      });

      mocks.systemMetadata.get.mockResolvedValue({});
      await expect(sut.getAdminConfig()).resolves.toMatchObject({
        server: { userVisibility: UserVisibility.SharedWith },
      });
    });

    it('reads the publicUsers switch from a config file too (FL-865)', async () => {
      mocks.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'immich-config.json' }));
      mocks.systemMetadata.readFile.mockResolvedValue(JSON.stringify({ server: { publicUsers: false } }));
      await expect(sut.getAdminConfig()).resolves.toMatchObject({
        server: { userVisibility: UserVisibility.Nobody },
      });

      mocks.systemMetadata.readFile.mockResolvedValue(
        JSON.stringify({ server: { userVisibility: UserVisibility.SharedWith } }),
      );
      await expect(sut.getAdminConfig()).resolves.toMatchObject({
        server: { userVisibility: UserVisibility.SharedWith },
      });
    });

    it('reads a chosen time zone and rejects one that is not a time zone (FL-426)', async () => {
      mocks.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'immich-config.json' }));
      mocks.systemMetadata.readFile.mockResolvedValue(JSON.stringify({ server: { timeZone: 'America/Edmonton' } }));
      await expect(sut.getAdminConfig()).resolves.toMatchObject({ server: { timeZone: 'America/Edmonton' } });

      mocks.systemMetadata.readFile.mockResolvedValue(JSON.stringify({ server: { timeZone: 'Mars/Olympus' } }));
      await expect(sut.getAdminConfig()).rejects.toThrow();
    });

    it('merges stored partial overrides on top of defaults', specCase_6);
    async function specCase_6() {
      mocks.systemMetadata.get.mockResolvedValue(sampleOverrides);
      await expect(sut.getAdminConfig()).resolves.toEqual(mapConfig(mergedExpectedConfig));
    }
    it('still loads a config file with the retired master-user deduplication keys (universal storage)', async () => {
      mocks.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'immich-config.json' }));
      mocks.systemMetadata.readFile.mockResolvedValue(
        JSON.stringify({
          newVersionCheck: { enabled: true },
          physicalDeduplication: { enabled: true, masterUserId: '9c3c4b8a-6a3e-4d8f-9a39-6f0c3f4b2a11' },
        }),
      );

      const config = await sut.getAdminConfig();

      expect(config.newVersionCheck.enabled).toBe(true);
      expect(config).not.toHaveProperty('physicalDeduplication');
      expect(mocks.logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('Unknown keys'));
    });

    it('still loads saved settings with the retired master-user deduplication keys (universal storage)', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ physicalDeduplication: { enabled: true, masterUserId: null } });

      await expect(sut.getAdminConfig()).resolves.not.toHaveProperty('physicalDeduplication');
    });

    it('reads and merges overrides from a JSON config file', specCase_7);
    async function specCase_7() {
      mocks.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'frameleaf-config.json' }));
      mocks.systemMetadata.readFile.mockResolvedValue(JSON.stringify(sampleOverrides));
      await expect(sut.getAdminConfig()).resolves.toEqual(mapConfig(mergedExpectedConfig));
      expect(mocks.systemMetadata.readFile).toHaveBeenCalledWith('frameleaf-config.json');
    }
    it('coerces stringified booleans from config files', specCase_8);
    async function specCase_8() {
      deps.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'frameleaf-config.json' }));
      deps.systemMetadata.readFile.mockResolvedValue(JSON.stringify({ ffmpeg: { twoPass: 'false' } }));
      const loaded = await service.getAdminConfig();
      expect(loaded).toMatchObject({ ffmpeg: expect.objectContaining({ twoPass: false }) });
    }
    it('coerces stringified numbers from config files', specCase_9);
    async function specCase_9() {
      deps.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'frameleaf-config.json' }));
      deps.systemMetadata.readFile.mockResolvedValue(JSON.stringify({ ffmpeg: { threads: '42' } }));
      const loaded = await service.getAdminConfig();
      expect(loaded).toMatchObject({ ffmpeg: expect.objectContaining({ threads: 42 }) });
    }
    it('accepts valid cron schedules in config files', specCase_10);
    async function specCase_10() {
      const validCron = '0 0 */3 * *';
      const cronJson = JSON.stringify({ library: { scan: { cronExpression: validCron } } });
      deps.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'frameleaf-config.json' }));
      deps.systemMetadata.readFile.mockResolvedValue(cronJson);
      const loaded = await service.getAdminConfig();
      expect(loaded).toMatchObject({ library: { scan: { enabled: true, cronExpression: validCron } } });
    }
    const invalidFileCases = [
      { label: 'malformed OAuth issuer URL', payload: { oauth: { issuerUrl: 'accounts.google.com' } } },
      { label: 'invalid cron expression', payload: { library: { scan: { cronExpression: 'foo' } } } },
    ];
    for (const { label, payload } of invalidFileCases) {
      it(`rejects ${label} from config files`, runInvalidFileCase);
      async function runInvalidFileCase() {
        deps.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'frameleaf-config.json' }));
        deps.systemMetadata.readFile.mockResolvedValue(JSON.stringify(payload));
        await expect(service.getAdminConfig()).rejects.toThrow('effective_config_candidate_invalid');
      }
    }
    it.each([-1, 33, 1.5])('should reject a job capacity of %s (FL-1265)', async (capacity) => {
      mocks.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'immich-config.json' }));
      mocks.systemMetadata.readFile.mockResolvedValue(JSON.stringify({ job: { capacity } }));

      await expect(sut.getAdminConfig()).rejects.toThrow('effective_config_candidate_invalid');
    });

    it.each([0, 1, 32])('should accept a job capacity of %s (FL-1265)', async (capacity) => {
      mocks.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'immich-config.json' }));
      mocks.systemMetadata.readFile.mockResolvedValue(JSON.stringify({ job: { capacity } }));

      await expect(sut.getAdminConfig()).resolves.toMatchObject({ job: { capacity } });
    });

    const fileFormatCases: Array<[string, () => Promise<void>]> = [
      [
        'rejects duplicate-key JSON config files without logging duplicate errors',
        async () => {
          deps.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'frameleaf-config.json' }));
          deps.systemMetadata.readFile.mockResolvedValue('{ "ffmpeg2": true, "ffmpeg2": true }');
          await expect(service.getAdminConfig()).rejects.toBeInstanceOf(Error);
          expect(deps.systemMetadata.readFile).toHaveBeenCalledWith('frameleaf-config.json');
          expect(deps.logger.error).not.toHaveBeenCalled();
          expect(deps.logger.warn).not.toHaveBeenCalled();
        },
      ],
      [
        'reads and merges overrides from a YAML config file',
        async () => {
          deps.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'frameleaf-config.yaml' }));
          const yamlBody = [
            'ffmpeg:',
            '  crf: 30',
            'oauth:',
            '  autoLaunch: true',
            'trash:',
            '  days: 10',
            'user:',
            '  deleteDelay: 15',
          ].join('\n');
          deps.systemMetadata.readFile.mockResolvedValue(yamlBody);
          await expect(service.getAdminConfig()).resolves.toEqual(mapConfig(mergedExpectedConfig));
          expect(deps.systemMetadata.readFile).toHaveBeenCalledWith('frameleaf-config.yaml');
        },
      ],
      [
        'loads defaults when a JSON config file is an empty object',
        async () => {
          deps.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'frameleaf-config.json' }));
          deps.systemMetadata.readFile.mockResolvedValue('{}');
          await expect(service.getAdminConfig()).resolves.toEqual(mapConfig(defaults));
          expect(deps.systemMetadata.readFile).toHaveBeenCalledWith('frameleaf-config.json');
        },
      ],
      [
        'accepts underscores in machine learning hostnames',
        async () => {
          deps.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'frameleaf-config.json' }));
          const mlJson = JSON.stringify({ machineLearning: { urls: ['frameleaf_machine_learning'] } });
          deps.systemMetadata.readFile.mockResolvedValue(mlJson);
          const loaded = await service.getAdminConfig();
          expect(loaded.machineLearning.urls).toEqual(['frameleaf_machine_learning']);
        },
      ],
      [
        'warns when a YAML config file includes unknown keys',
        async () => {
          deps.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'frameleaf-config.yaml' }));
          deps.systemMetadata.readFile.mockResolvedValue('unknownOption: true\n');
          await service.getAdminConfig();
          expect(deps.logger.warn).toHaveBeenCalled();
        },
      ],
    ] as const;
    for (const [label, runCase] of fileFormatCases) it(label, runCase);
    const domainRows = [
      ['with trailing slash', 'https://demo.frameleaf.app/', 'https://demo.frameleaf.app'],
      ['without trailing slash', 'https://demo.frameleaf.app', 'https://demo.frameleaf.app'],
      ['with port', 'https://demo.frameleaf.app:42', 'https://demo.frameleaf.app:42'],
      ['with credentials', 'https://user:password@example.com:123', 'https://user:password@example.com:123'],
    ] as const;
    for (const [label, input, expected] of domainRows)
      it(`normalizes externalDomain ${label}`, async () => {
        deps.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'frameleaf-config.json' }));
        deps.systemMetadata.readFile.mockResolvedValue(JSON.stringify({ server: { externalDomain: input } }));
        const loaded = await service.getAdminConfig();
        expect(loaded.server.externalDomain).toEqual(expected);
      });
    const validationRows = [
      { label: 'invalid number field', payload: { ffmpeg: { crf: 'not-a-number' } }, mode: 'reject' as const },
      { label: 'invalid boolean field', payload: { oauth: { enabled: 'invalid' } }, mode: 'reject' as const },
      { label: 'invalid enum field', payload: { ffmpeg: { transcode: 'unknown' } }, mode: 'reject' as const },
      { label: 'minimal enabled oauth block', payload: { oauth: { enabled: true } }, mode: 'oauth' as const },
      { label: 'top-level unknown key', payload: { unknownOption: true }, mode: 'warn' as const },
      { label: 'nested unknown key', payload: { ffmpeg: { unknownOption: true } }, mode: 'warn' as const },
    ] as const;
    const validationHandlers = new Map<string, () => Promise<void>>([
      [
        'reject',
        async () => {
          await expect(service.getAdminConfig()).rejects.toThrow('effective_config_candidate_invalid');
          expect(deps.logger.error).not.toHaveBeenCalled();
        },
      ],
      [
        'warn',
        async () => {
          await service.getAdminConfig();
          expect(deps.logger.warn).toHaveBeenCalled();
        },
      ],
      [
        'oauth',
        async () => {
          const loaded = await service.getAdminConfig();
          expect(loaded.oauth.enabled).toBe(true);
        },
      ],
    ]);
    for (const { label, payload, mode } of validationRows)
      it(`handles config file validation for ${label}`, async () => {
        deps.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'frameleaf-config.json' }));
        deps.systemMetadata.readFile.mockResolvedValue(JSON.stringify(payload));
        await validationHandlers.get(mode)!();
      });
  }
  describe('updating configuration', suiteBlock_16);
  function suiteBlock_16() {
    it.each([undefined, { allowRegistration: true }])(
      'keeps MCP disabled when an older settings client omits its switch (%j)',
      async (connectedApps) => {
        mocks.systemMetadata.get.mockResolvedValue({ connectedApps: { allowMcp: false } } as never);
        const dto = AdminConfigDto.schema.parse({ ...defaults, connectedApps });

        await sut.updateAdminConfig(dto);

        expect(configWrites().at(-1)).toMatchObject({ connectedApps: { allowMcp: false } });
      },
    );

    it.each(Object.values(UserVisibility))(
      'stores the share-list choice %s beside a stored publicUsers switch, so it reads back the same (FL-865)',
      async (userVisibility) => {
        mocks.systemMetadata.get.mockResolvedValue({ server: { publicUsers: false } } as never);
        const dto = AdminConfigDto.schema.parse({
          ...defaults,
          server: { ...defaults.server, publicUsers: false, userVisibility },
        });

        await sut.updateAdminConfig(dto);

        expect(configWrites().at(-1)).toMatchObject({ server: { publicUsers: false, userVisibility } });
      },
    );

    describe('"Require a passkey or two-step"', () => {
      const everyone = () => ({ ...defaults, signInPolicy: { require: 'everyone' as const } });

      it('keeps the stored choice when an older settings client omits the whole section', async () => {
        mocks.systemMetadata.get.mockResolvedValue({
          signInPolicy: { require: 'everyone', applyToOlderApps: true },
        } as never);
        const { signInPolicy: _omitted, ...dto } = AdminConfigDto.schema.parse(defaults);

        await sut.updateAdminConfig(dto as AdminConfigDto);

        expect(configWrites().at(-1)).toMatchObject({ signInPolicy: { require: 'everyone', applyToOlderApps: true } });
      });

      it('keeps the stored choice when an older settings client omits it', async () => {
        mocks.systemMetadata.get.mockResolvedValue({ signInPolicy: { require: 'everyone-away' } } as never);
        const dto = AdminConfigDto.schema.parse({ ...defaults, signInPolicy: {} });

        await sut.updateAdminConfig(dto);

        expect(configWrites().at(-1)).toMatchObject({ signInPolicy: { require: 'everyone-away' } });
      });

      it('refuses "everyone, everywhere" to an owner with no local authenticator or passkey', async () => {
        mocks.systemMetadata.get.mockResolvedValue(null as never);
        mocks.user.getTwoFactor.mockResolvedValue(undefined);
        mocks.passkey.countByUser.mockResolvedValue(0);

        await expect(sut.updateAdminConfig(everyone(), authStub.admin)).rejects.toThrow('Two-Step Verification');
        expect(configWrites()).toHaveLength(0);
      });

      it('refuses it when the same save turns password sign-in off', async () => {
        mocks.systemMetadata.get.mockResolvedValue(null as never);
        mocks.user.getTwoFactor.mockResolvedValue({ enabledAt: new Date() } as never);
        const dto = { ...everyone(), passwordLogin: { enabled: false } };

        await expect(sut.updateAdminConfig(dto, authStub.admin)).rejects.toThrow('password sign-in on');
        expect(configWrites()).toHaveLength(0);
      });

      it('does not count an authenticator on an owner with no local password', async () => {
        mocks.systemMetadata.get.mockResolvedValue(null as never);
        mocks.user.getTwoFactor.mockResolvedValue({ enabledAt: new Date() } as never);
        mocks.user.getForChangePassword.mockResolvedValue({ id: authStub.admin.user.id, password: '' } as never);
        mocks.passkey.countByUser.mockResolvedValue(0);

        await expect(sut.updateAdminConfig(everyone(), authStub.admin)).rejects.toThrow('Add a passkey');
      });

      it.each([
        ['a local authenticator', { enabledAt: new Date() }, 0],
        ['a local passkey', undefined, 1],
      ])('allows it for an owner with %s', async (_name, twoFactor, passkeys) => {
        mocks.systemMetadata.get.mockResolvedValue(null as never);
        mocks.user.getTwoFactor.mockResolvedValue(twoFactor as never);
        mocks.user.getForChangePassword.mockResolvedValue({ id: authStub.admin.user.id, password: 'hash' } as never);
        mocks.passkey.countByUser.mockResolvedValue(passkeys);

        await sut.updateAdminConfig(everyone(), authStub.admin);

        expect(configWrites().at(-1)).toMatchObject({ signInPolicy: { require: 'everyone' } });
      });
    });

    it('lets an administrator explicitly turn MCP back on', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ connectedApps: { allowMcp: false } } as never);

      await sut.updateAdminConfig(defaults);

      expect(configWrites().at(-1)).not.toHaveProperty('connectedApps.allowMcp');
    });

    it('keeps remote access itself out of a whole-settings save (FL-165)', async () => {
      mocks.systemMetadata.get.mockResolvedValue(null as never);
      await sut.updateAdminConfig({
        ...defaults,
        frameleafCloud: {
          ...defaults.frameleafCloud,
          remoteAccess: {
            ...defaults.frameleafCloud.remoteAccess,
            enabled: true,
            mode: 'relay-and-direct',
            directPort: 4443,
            publicUrl: 'custom',
            customHostname: { host: 'photos.example.com', status: 'verified', checkedAt: null },
          },
        },
      });
      const persisted = configWrites().at(-1) as
        { frameleafCloud?: { remoteAccess?: Record<string, unknown> } } | undefined;
      // every value stayed the stored default, so nothing of remote access was written
      expect(persisted?.frameleafCloud?.remoteAccess).toBeUndefined();
    });

    it('keeps the secure home-network address as it was saved when a settings save leaves it out or sets it (FL-2371)', async () => {
      // the administrator turned it off with its own switch
      mocks.systemMetadata.get.mockResolvedValue({ frameleafCloud: { localHttps: { enabled: false } } } as never);
      // an older client's save has no such section: validation fills the default, which is on
      await sut.updateAdminConfig(defaults);
      const persisted = configWrites().at(-1) as { frameleafCloud?: { localHttps?: { enabled?: boolean } } };
      expect(persisted.frameleafCloud?.localHttps).toEqual({ enabled: false });

      // and stored on, a whole-settings save cannot turn it off either: only its own switch does
      mocks.systemMetadata.get.mockResolvedValue(null as never);
      await sut.updateAdminConfig({
        ...defaults,
        frameleafCloud: { ...defaults.frameleafCloud, localHttps: { enabled: false } },
      });
      const kept = configWrites().at(-1) as { frameleafCloud?: { localHttps?: unknown } } | undefined;
      expect(kept?.frameleafCloud?.localHttps).toBeUndefined();
    });

    it('refuses to allow originals or passwords over remote access on an unlinked server (FL-161)', async () => {
      mocks.systemMetadata.get.mockResolvedValue(null as never);
      for (const remoteAccess of [
        { allowOriginalsOverRelay: true, allowPasswordOverRelay: false },
        { allowOriginalsOverRelay: false, allowPasswordOverRelay: true },
      ]) {
        await expect(
          sut.onConfigValidate({
            newConfig: {
              ...defaults,
              frameleafCloud: {
                ...defaults.frameleafCloud,
                remoteAccess: { ...defaults.frameleafCloud.remoteAccess, ...remoteAccess },
              },
            },
            oldConfig: defaults,
          }),
        ).rejects.toThrow('Link this server to Frameleaf Cloud before allowing');
      }
    });

    it('allows them on a linked server, and always allows turning them off (FL-161)', async () => {
      const env = mockEnvData({});
      mocks.config.getEnv.mockReturnValue({
        ...env,
        frameleafCloud: { ...env.frameleafCloud, url: 'https://cloud.test' },
      });
      mocks.systemMetadata.get.mockResolvedValue({
        status: 'linked',
        cloudUrl: 'https://cloud.test',
        instanceId: 'instance-1',
      } as never);
      const open = {
        ...defaults,
        frameleafCloud: {
          ...defaults.frameleafCloud,
          remoteAccess: {
            ...defaults.frameleafCloud.remoteAccess,
            allowOriginalsOverRelay: true,
            allowPasswordOverRelay: true,
          },
        },
      };

      await expect(sut.onConfigValidate({ newConfig: open, oldConfig: defaults })).resolves.toBeUndefined();

      mocks.systemMetadata.get.mockResolvedValue(null as never);
      await expect(sut.onConfigValidate({ newConfig: defaults, oldConfig: open })).resolves.toBeUndefined();
    });

    it('saves updated settings and emits ConfigUpdate', specCase_17);
    async function specCase_17() {
      deps.systemMetadata.get.mockResolvedValue(sampleOverrides);
      const saved = await service.updateAdminConfig(mergedExpectedConfig);
      expect(saved).toEqual(mapConfig(mergedExpectedConfig));
      const expectedPayload = expect.objectContaining({
        oldConfig: expect.any(Object),
        newConfig: mergedExpectedConfig,
      });
      expect(deps.event.emit).toHaveBeenCalledWith('ConfigUpdate', expectedPayload);
    }
    it('rejects configuration writes while a read-only config file is active', specCase_18);
    async function specCase_18() {
      deps.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'frameleaf-config.json' }));
      deps.systemMetadata.readFile.mockResolvedValue('{}');
      await expect(service.updateAdminConfig(defaults)).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.systemMetadata.set).not.toHaveBeenCalled();
    }

    describe('imageDescription lastConfigChangeAt bump', () => {
      const baselineDescription = defaults.machineLearning.imageDescription;

      it('should bump lastConfigChangeAt when an imageDescription field changes', async () => {
        // Old config has the baseline.
        mocks.systemMetadata.get.mockResolvedValue({});

        const newConfig: SystemConfig = {
          ...defaults,
          machineLearning: {
            ...defaults.machineLearning,
            imageDescription: {
              ...baselineDescription,
              modelName: 'some-new-model',
            },
          },
        };

        const before = Date.now();
        await sut.updateAdminConfig(newConfig);
        const after = Date.now();

        const persisted = configWrites().at(-1);
        expect(persisted).toBeDefined();
        const partial = persisted! as {
          machineLearning?: { imageDescription?: { lastConfigChangeAt?: string | null } };
        };
        const bumped = partial.machineLearning?.imageDescription?.lastConfigChangeAt;
        expect(bumped).toBeTypeOf('string');
        const bumpedTime = Date.parse(bumped!);
        expect(bumpedTime).toBeGreaterThanOrEqual(before);
        expect(bumpedTime).toBeLessThanOrEqual(after);
      });

      it('should NOT bump lastConfigChangeAt when only Describe video moments changes (FL-59)', async () => {
        mocks.systemMetadata.get.mockResolvedValue({});

        await sut.updateAdminConfig({
          ...defaults,
          machineLearning: {
            ...defaults.machineLearning,
            imageDescription: { ...baselineDescription, videoMomentCaptions: true },
          },
        });

        const partial = configWrites().at(-1)! as {
          machineLearning?: {
            imageDescription?: { lastConfigChangeAt?: string | null; videoMomentCaptions?: boolean };
          };
        };
        expect(partial.machineLearning?.imageDescription?.videoMomentCaptions).toBe(true);
        expect(partial.machineLearning?.imageDescription?.lastConfigChangeAt ?? null).toBeNull();
      });

      it('should NOT bump lastConfigChangeAt when only non-imageDescription fields change', async () => {
        const initialLastChange = '2024-01-01T00:00:00.000Z';
        mocks.systemMetadata.get.mockResolvedValue({
          machineLearning: {
            imageDescription: { lastConfigChangeAt: initialLastChange },
          },
        });

        // Change only an FFmpeg setting.
        const newConfig: SystemConfig = {
          ...defaults,
          machineLearning: {
            ...defaults.machineLearning,
            imageDescription: {
              ...baselineDescription,
              lastConfigChangeAt: initialLastChange,
            },
          },
          ffmpeg: { ...defaults.ffmpeg, crf: 42 },
        };

        await sut.updateAdminConfig(newConfig);

        const persisted = configWrites().at(-1);
        const partial = persisted! as {
          machineLearning?: { imageDescription?: { lastConfigChangeAt?: string | null } };
        };
        const lastChange = partial.machineLearning?.imageDescription?.lastConfigChangeAt;
        expect(lastChange).toBe(initialLastChange);
      });

      it('should NOT ratchet on bare timestamp-only diffs (pendingRequeueAt/lastConfigChangeAt are ignored in the compare)', async () => {
        // Old config has timestamps set; client sends back the exact same
        // imageDescription block but with different timestamp values.
        const initialLastChange = '2023-12-31T00:00:00.000Z';
        const initialPendingRequeue = '2024-01-01T00:00:00.000Z';
        mocks.systemMetadata.get.mockResolvedValue({
          machineLearning: {
            imageDescription: {
              pendingRequeueAt: initialPendingRequeue,
              lastConfigChangeAt: initialLastChange,
            },
          },
        });

        // Client tries to send different timestamps — the service must ignore
        // them on input AND must not bump again because the rest of the block
        // is unchanged.
        const newConfig: SystemConfig = {
          ...defaults,
          machineLearning: {
            ...defaults.machineLearning,
            imageDescription: {
              ...baselineDescription,
              pendingRequeueAt: null,
              lastConfigChangeAt: null,
            },
          },
        };

        await sut.updateAdminConfig(newConfig);

        const persisted = configWrites().at(-1);
        const partial = persisted! as {
          machineLearning?: {
            imageDescription?: { lastConfigChangeAt?: string | null; pendingRequeueAt?: string | null };
          };
        };
        expect(partial.machineLearning?.imageDescription?.lastConfigChangeAt).toBe(initialLastChange);
        expect(partial.machineLearning?.imageDescription?.pendingRequeueAt).toBe(initialPendingRequeue);
      });
    });
  }
  describe('playback self-test list (FL-977)', () => {
    it('keeps the kinds the self-test put on the processor, whatever a settings save sends', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ ffmpeg: { softwareFallback: ['hdr10-pq'] } });

      await sut.updateAdminConfig({ ...defaults, ffmpeg: { ...defaults.ffmpeg, crf: 30, softwareFallback: [] } });

      const persisted = configWrites().at(-1) as { ffmpeg?: { crf?: number; softwareFallback?: string[] } };
      expect(persisted.ffmpeg?.crf).toBe(30);
      expect(persisted.ffmpeg?.softwareFallback).toEqual(['hdr10-pq']);
    });

    it('leaves the list out of the revision, so the self-test never makes a draft stale', () => {
      const config = (softwareFallback: string[]) =>
        ({ ...defaults, ffmpeg: { ...defaults.ffmpeg, softwareFallback } }) as unknown as SystemConfig;
      expect(getConfigRevision(config(['hdr10-pq']))).toBe(getConfigRevision(config([])));
    });
  });

  describe('write-only credentials (FL-67)', () => {
    type PersistedSecrets = {
      notifications?: { smtp?: { transport?: { password?: string } } };
      oauth?: { clientSecret?: string };
      frameleafCloud?: { cloudBackup?: { s3?: { secretAccessKey?: string } } };
    };
    const lastPersisted = () => configWrites().at(-1) as PersistedSecrets | undefined;
    const storedSecrets = {
      notifications: { smtp: { transport: { password: 'smtp-secret' } } },
      oauth: { clientSecret: 'oauth-secret' },
    };

    it('should never return the SMTP password or the OAuth client secret, only that they are stored', async () => {
      mocks.systemMetadata.get.mockResolvedValue(storedSecrets);

      const config = await sut.getAdminConfig();

      expect(config.notifications.smtp.transport).toMatchObject({ password: '', passwordConfigured: true });
      expect(config.oauth).toMatchObject({ clientSecret: '', clientSecretConfigured: true });
      expect(JSON.stringify(config)).not.toContain('smtp-secret');
      expect(JSON.stringify(config)).not.toContain('oauth-secret');
    });

    it('should report secrets that are not stored as not configured', async () => {
      mocks.systemMetadata.get.mockResolvedValue({});

      const config = await sut.getAdminConfig();

      expect(config.notifications.smtp.transport.passwordConfigured).toBe(false);
      expect(config.oauth.clientSecretConfigured).toBe(false);
    });

    it('should keep the stored SMTP password and OAuth secret when a redacted configuration is saved back', async () => {
      mocks.systemMetadata.get.mockResolvedValue(storedSecrets);
      const redacted = await sut.getAdminConfig();

      await sut.updateAdminConfig({ ...redacted, trash: { ...redacted.trash, days: 12 } });

      expect(lastPersisted()?.notifications?.smtp?.transport?.password).toBe('smtp-secret');
      expect(lastPersisted()?.oauth?.clientSecret).toBe('oauth-secret');
    });

    it('should never send the stored SMTP password or OAuth secret to a new server', async () => {
      mocks.systemMetadata.get.mockResolvedValue(storedSecrets);
      const redacted = await sut.getAdminConfig();

      await sut.updateAdminConfig({
        ...redacted,
        notifications: {
          ...redacted.notifications,
          smtp: {
            ...redacted.notifications.smtp,
            transport: { ...redacted.notifications.smtp.transport, host: 'mail.elsewhere.example' },
          },
        },
        oauth: { ...redacted.oauth, issuerUrl: 'https://id.elsewhere.example' },
      });

      expect(lastPersisted()?.notifications?.smtp?.transport?.password).toBeUndefined();
      expect(lastPersisted()?.oauth?.clientSecret).toBeUndefined();
      // the configuration validated against the new servers (SMTP is verified there) carries no secret
      const [, validate] = mocks.event.emit.mock.calls.find(([name]) => name === 'ConfigValidate')!;
      const { newConfig } = validate as { newConfig: SystemConfig };
      expect(newConfig.notifications.smtp.transport.password).toBe('');
      expect(newConfig.oauth.clientSecret).toBe('');
    });

    describe('the cloud backup secret access key (FL-160)', () => {
      const s3 = {
        endpoint: 'https://s3.eu-central-2.storage.example',
        region: '',
        bucket: 'family-backup',
        accessKeyId: 'AKIAEXAMPLE',
        secretAccessKey: 's3-secret',
      };
      const storedS3 = { frameleafCloud: { cloudBackup: { s3 } } };

      it('is never returned, only that it is stored', async () => {
        mocks.systemMetadata.get.mockResolvedValue(storedS3);

        const config = await sut.getAdminConfig();

        expect(config.frameleafCloud.cloudBackup.s3).toMatchObject({
          secretAccessKey: '',
          secretAccessKeyConfigured: true,
        });
        expect(JSON.stringify(config)).not.toContain('s3-secret');
      });

      it('is kept when a redacted configuration comes back for the same bucket and access key', async () => {
        mocks.systemMetadata.get.mockResolvedValue(storedS3);
        const redacted = await sut.getAdminConfig();

        await sut.updateAdminConfig({ ...redacted, trash: { ...redacted.trash, days: 12 } });

        expect(lastPersisted()?.frameleafCloud?.cloudBackup?.s3?.secretAccessKey).toBe('s3-secret');
        expect(JSON.stringify(lastPersisted())).not.toContain('secretAccessKeyConfigured');
      });

      it('is never sent to another bucket or access key', async () => {
        mocks.systemMetadata.get.mockResolvedValue(storedS3);
        const redacted = await sut.getAdminConfig();

        await sut.updateAdminConfig({
          ...redacted,
          frameleafCloud: {
            ...redacted.frameleafCloud,
            cloudBackup: {
              ...redacted.frameleafCloud.cloudBackup,
              s3: { ...redacted.frameleafCloud.cloudBackup.s3, bucket: 'someone-elses-bucket' },
            },
          },
        });

        expect(lastPersisted()?.frameleafCloud?.cloudBackup?.s3?.secretAccessKey).toBeUndefined();
      });
    });

    it('should not treat the read-only configured flags as a change or store them', async () => {
      mocks.systemMetadata.get.mockResolvedValue(storedSecrets);
      const redacted = await sut.getAdminConfig();

      await sut.updateAdminConfig({ ...redacted, trash: { ...redacted.trash, days: 12 } });

      const [, validate] = mocks.event.emit.mock.calls.find(([name]) => name === 'ConfigValidate')!;
      const { newConfig, oldConfig } = validate as { newConfig: SystemConfig; oldConfig: SystemConfig };
      expect(newConfig.notifications.smtp).toEqual(oldConfig.notifications.smtp);
      expect(newConfig.oauth).toEqual(oldConfig.oauth);
      expect(JSON.stringify(lastPersisted())).not.toContain('Configured');
    });

    it('should list whether each credential is stored without returning a value', async () => {
      mocks.systemMetadata.get.mockResolvedValue(storedSecrets);

      await expect(sut.getCredentials()).resolves.toEqual([
        { name: ConfigCredential.SmtpPassword, configured: true },
        { name: ConfigCredential.OAuthClientSecret, configured: true },
        { name: ConfigCredential.CloudBackupS3SecretKey, configured: false },
      ]);
    });

    it('should replace one credential through the validation and update events', async () => {
      // read to validate, read again under the settings lock, read back after the write
      mocks.systemMetadata.get
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ oauth: { clientSecret: 'replacement' } });

      await expect(
        sut.setCredential(authStub.admin, ConfigCredential.OAuthClientSecret, { value: 'replacement' }),
      ).resolves.toEqual({ name: ConfigCredential.OAuthClientSecret, configured: true });

      expect(lastPersisted()?.oauth?.clientSecret).toBe('replacement');
      expect(mocks.event.emit).toHaveBeenCalledWith('ConfigValidate', expect.any(Object));
      expect(mocks.event.emit).toHaveBeenCalledWith('ConfigUpdate', expect.any(Object));
    });

    it('should clear one credential and report it as no longer stored', async () => {
      mocks.systemMetadata.get
        .mockResolvedValueOnce(storedSecrets)
        .mockResolvedValueOnce(storedSecrets)
        .mockResolvedValueOnce({ oauth: { clientSecret: 'oauth-secret' } });

      await expect(sut.clearCredential(authStub.admin, ConfigCredential.SmtpPassword)).resolves.toEqual({
        name: ConfigCredential.SmtpPassword,
        configured: false,
      });

      expect(lastPersisted()?.notifications?.smtp?.transport?.password).toBeUndefined();
      expect(lastPersisted()?.oauth?.clientSecret).toBe('oauth-secret');
    });

    it('should not write anything when the credential already has that value', async () => {
      mocks.systemMetadata.get.mockResolvedValue({});

      await expect(sut.clearCredential(authStub.admin, ConfigCredential.OAuthClientSecret)).resolves.toEqual({
        name: ConfigCredential.OAuthClientSecret,
        configured: false,
      });
      expect(configWrites()).toHaveLength(0);
    });

    it('should refuse a credential the validation rejects and keep the stored one', async () => {
      mocks.systemMetadata.get.mockResolvedValue(storedSecrets);
      mocks.event.emit.mockRejectedValueOnce(new Error('Failed to validate SMTP configuration'));

      await expect(
        sut.setCredential(authStub.admin, ConfigCredential.SmtpPassword, { value: 'wrong' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(configWrites()).toHaveLength(0);
    });

    it('should refuse credential changes while a configuration file is in use', async () => {
      mocks.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'immich-config.json' }));

      await expect(
        sut.setCredential(authStub.admin, ConfigCredential.SmtpPassword, { value: 'secret' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(sut.clearCredential(authStub.admin, ConfigCredential.SmtpPassword)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('should never write a credential value to the log', async () => {
      mocks.systemMetadata.get.mockResolvedValueOnce({}).mockResolvedValueOnce({});

      await sut.setCredential(authStub.admin, ConfigCredential.SmtpPassword, { value: 'do-not-log-me' });

      for (const method of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
        for (const call of mocks.logger[method].mock.calls) {
          expect(JSON.stringify(call)).not.toContain('do-not-log-me');
        }
      }
    });
  });

  describe('settings revision (FL-66)', () => {
    it('should return the saved config with the revision of the saved settings', async () => {
      mocks.systemMetadata.get.mockResolvedValue(partialConfig);

      const current = await sut.getAdminConfigWithRevision();

      expect(current.config.trash.days).toBe(10);
      expect(current.revision).toBe(getConfigRevision(await sut.getConfig({ withCache: false })));
    });

    it('should report a different revision once a saved setting changes', async () => {
      mocks.systemMetadata.get.mockResolvedValue(partialConfig);
      const before = await sut.getAdminConfigWithRevision();

      mocks.systemMetadata.get.mockResolvedValue({ ...partialConfig, trash: { days: 11 } });
      const after = await sut.getAdminConfigWithRevision();

      expect(after.revision).not.toBe(before.revision);
    });

    it('should save a draft made against the current revision and return the new revision', async () => {
      mocks.systemMetadata.get.mockResolvedValue(partialConfig);
      const { revision } = await sut.getAdminConfigWithRevision();

      const saved = await sut.updateAdminConfigWithRevision({ config: updatedConfig, expectedRevision: revision });

      expect(saved.revision).toBe(getConfigRevision(await sut.getConfig({ withCache: false })));
      expect(mocks.database.withLock).toHaveBeenCalledWith(DatabaseLock.SystemConfigUpdate, expect.any(Function));
      expect(configWrites().length).toBeGreaterThan(0);
      expect(mocks.event.emit).toHaveBeenCalledWith(
        'ConfigUpdate',
        expect.objectContaining({ newConfig: expect.any(Object) }),
      );
    });

    it('should refuse a draft made against settings that changed since, and change nothing', async () => {
      mocks.systemMetadata.get.mockResolvedValue(partialConfig);
      const { revision } = await sut.getAdminConfigWithRevision();

      // Another administrator saves in between.
      mocks.systemMetadata.get.mockResolvedValue({ ...partialConfig, trash: { days: 30 } });

      await expect(
        sut.updateAdminConfigWithRevision({ config: updatedConfig, expectedRevision: revision }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(configWrites()).toHaveLength(0);
      expect(mocks.event.emit).not.toHaveBeenCalledWith('ConfigUpdate', expect.anything());
    });

    it('should check the revision before validating, so a stale draft never reaches the validators', async () => {
      mocks.systemMetadata.get.mockResolvedValue(partialConfig);

      await expect(
        sut.updateAdminConfigWithRevision({ config: updatedConfig, expectedRevision: 'stale' }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(mocks.event.emit).not.toHaveBeenCalledWith('ConfigValidate', expect.anything());
    });

    it('should refuse a draft when another save lands between validation and the write', async () => {
      mocks.systemMetadata.get.mockResolvedValue(partialConfig);
      const { revision } = await sut.getAdminConfigWithRevision();

      // Validation still sees the loaded settings; under the lock the settings have moved on.
      mocks.systemMetadata.get
        .mockResolvedValueOnce(partialConfig)
        .mockResolvedValue({ ...partialConfig, trash: { days: 30 } });

      await expect(
        sut.updateAdminConfigWithRevision({ config: updatedConfig, expectedRevision: revision }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(mocks.event.emit).toHaveBeenCalledWith('ConfigValidate', expect.anything());
      expect(configWrites()).toHaveLength(0);
      expect(mocks.event.emit).not.toHaveBeenCalledWith('ConfigUpdate', expect.anything());
    });

    it('should prepare and validate a save without a revision again when the settings moved on', async () => {
      mocks.systemMetadata.get
        .mockResolvedValueOnce(partialConfig)
        .mockResolvedValue({ ...partialConfig, trash: { days: 30 } });

      await sut.updateAdminConfig(updatedConfig);

      const validations = mocks.event.emit.mock.calls.filter(([name]) => name === 'ConfigValidate');
      expect(validations).toHaveLength(2);
      expect(configWrites()).toHaveLength(1);
    });

    it('should keep the re-queue reminder saved in between rather than the one seen at validation', async () => {
      mocks.systemMetadata.get.mockResolvedValueOnce(partialConfig).mockResolvedValue({
        ...partialConfig,
        machineLearning: { imageDescription: { pendingRequeueAt: '2026-09-23T10:00:00.000Z' } },
      });

      await sut.updateAdminConfig(cloneDeep(updatedConfig));

      const persisted = configWrites().at(-1)! as SystemConfig;
      expect(persisted.machineLearning.imageDescription.pendingRequeueAt).toBe('2026-09-23T10:00:00.000Z');
    });

    it('should serialize saves without a revision through the same lock', async () => {
      mocks.systemMetadata.get.mockResolvedValue(partialConfig);

      await sut.updateAdminConfig(updatedConfig);

      expect(mocks.database.withLock).toHaveBeenCalledWith(DatabaseLock.SystemConfigUpdate, expect.any(Function));
    });

    it('should write the re-queue reminder under the settings lock from the saved settings', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        ...partialConfig,
        machineLearning: { imageDescription: { enabled: true } },
      });

      await sut.deferDescriptionRequeue();

      expect(mocks.database.withLock).toHaveBeenCalledWith(DatabaseLock.SystemConfigUpdate, expect.any(Function));
    });

    it('should refuse a revisioned save while a config file is in use', async () => {
      mocks.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'immich-config.json' }));
      mocks.systemMetadata.readFile.mockResolvedValue(JSON.stringify({}));

      await expect(
        sut.updateAdminConfigWithRevision({ config: defaults, expectedRevision: 'any' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.database.withLock).not.toHaveBeenCalled();
    });
  });

  describe('concurrent saves and write-only credentials (FL-66)', () => {
    /**
     * A settings store the service really reads and writes, and a settings lock that really
     * serializes: what one save writes is what the next read under the lock sees.
     */
    const useStatefulStore = (initial: DeepPartial<SystemConfig>) => {
      let stored = cloneDeep(initial);
      let queue: Promise<unknown> = Promise.resolve();
      mocks.systemMetadata.get.mockImplementation((key) =>
        Promise.resolve((key === SystemMetadataKey.SystemConfig ? cloneDeep(stored) : null) as never),
      );
      mocks.systemMetadata.set.mockImplementation((key, value) => {
        if (key === SystemMetadataKey.SystemConfig) {
          stored = cloneDeep(value as DeepPartial<SystemConfig>);
        }
        return Promise.resolve();
      });
      mocks.database.withLock.mockImplementation((_lock, fn) => {
        const run = queue.then(() => fn());
        queue = run.catch(() => {});
        return run;
      });
      return { stored: () => stored };
    };

    /** Holds the first validation of the draft save until `release()`, like a slow SMTP check. */
    const holdFirstValidation = () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let reached!: () => void;
      const waiting = new Promise<void>((resolve) => (reached = resolve));
      let held = false;
      mocks.event.emit.mockImplementation(async (...[name]) => {
        if (name !== 'ConfigValidate' || held) {
          return;
        }
        held = true;
        reached();
        await gate;
      });
      return { release, waiting };
    };

    const savedSecrets = {
      notifications: { smtp: { transport: { host: 'mail.example', username: 'frameleaf', password: 'smtp-old' } } },
      oauth: { issuerUrl: 'https://id.example', clientSecret: 'oauth-old' },
    };

    it.each([
      [ConfigCredential.SmtpPassword, 'notifications.smtp.transport.password', 'smtp-new'],
      [ConfigCredential.OAuthClientSecret, 'oauth.clientSecret', 'oauth-new'],
    ])('should keep a %s replaced while a draft save was validating', async (name, path, replacement) => {
      const store = useStatefulStore(savedSecrets);
      const { config, revision } = await sut.getAdminConfigWithRevision();
      const hold = holdFirstValidation();

      // Administrator A saves a draft that changes the trash setting and sends every
      // credential back empty ("keep the stored one").
      const draftSave = sut.updateAdminConfigWithRevision(
        { config: { ...config, trash: { ...config.trash, days: 12 } }, expectedRevision: revision },
        authStub.admin,
      );
      await hold.waiting;

      // Administrator B replaces the credential meanwhile. It stays configured, so the settings
      // revision (which never digests a secret) does not change and A's draft is not stale.
      await sut.setCredential(authStub.admin, name, { value: replacement });
      expect(get(store.stored(), path)).toBe(replacement);

      hold.release();
      await draftSave;

      expect(store.stored().trash?.days).toBe(12);
      expect(get(store.stored(), path)).toBe(replacement);
    });

    it('should keep a credential replaced while a save without a revision was validating', async () => {
      const store = useStatefulStore(savedSecrets);
      const config = await sut.getAdminConfig();
      const hold = holdFirstValidation();

      const save = sut.updateAdminConfig({ ...config, trash: { ...config.trash, days: 12 } }, authStub.admin);
      await hold.waiting;
      await sut.setCredential(authStub.admin, ConfigCredential.OAuthClientSecret, { value: 'oauth-new' });
      hold.release();
      await save;

      expect(store.stored().trash?.days).toBe(12);
      expect(store.stored().oauth?.clientSecret).toBe('oauth-new');
    });

    it('should check a credential again without holding the settings lock when the settings moved (FL-2211)', async () => {
      const store = useStatefulStore(savedSecrets);
      let held = 0;
      const serialized = mocks.database.withLock.getMockImplementation()!;
      mocks.database.withLock.mockImplementation((lock, fn) =>
        serialized(lock, async () => {
          held++;
          try {
            return await fn();
          } finally {
            held--;
          }
        }),
      );
      const validations: number[] = [];
      mocks.event.emit.mockImplementation(async (...[name]) => {
        if (name !== 'ConfigValidate') {
          return;
        }
        validations.push(held);
        if (validations.length === 1) {
          // another save lands while this credential is checked
          await mocks.systemMetadata.set(SystemMetadataKey.SystemConfig, { ...store.stored(), trash: { days: 12 } });
        }
      });

      await sut.setCredential(authStub.admin, ConfigCredential.SmtpPassword, { value: 'smtp-new' });

      expect(validations).toEqual([0, 0]);
      expect(store.stored().trash?.days).toBe(12);
      expect(store.stored().notifications?.smtp?.transport?.password).toBe('smtp-new');
    });

    it('should refuse a draft save when a credential was cleared while it was validating', async () => {
      const store = useStatefulStore(savedSecrets);
      const { config, revision } = await sut.getAdminConfigWithRevision();
      const hold = holdFirstValidation();

      const draftSave = sut.updateAdminConfigWithRevision(
        { config: { ...config, trash: { ...config.trash, days: 12 } }, expectedRevision: revision },
        authStub.admin,
      );
      await hold.waiting;
      await sut.clearCredential(authStub.admin, ConfigCredential.SmtpPassword);
      hold.release();

      // Clearing changes whether the password is set, which is part of the revision: the draft
      // is refused and nothing it carried brings the password back.
      await expect(draftSave).rejects.toBeInstanceOf(ConflictException);
      expect(store.stored().notifications?.smtp?.transport?.password).toBeUndefined();
      expect(store.stored().oauth?.clientSecret).toBe('oauth-old');
    });

    it('should not undo a draft save that landed while a credential change was validating', async () => {
      const store = useStatefulStore(savedSecrets);
      const hold = holdFirstValidation();

      const credentialSave = sut.setCredential(authStub.admin, ConfigCredential.OAuthClientSecret, {
        value: 'oauth-new',
      });
      await hold.waiting;

      // Meanwhile another administrator saves settings.
      const { config, revision } = await sut.getAdminConfigWithRevision();
      await sut.updateAdminConfigWithRevision(
        { config: { ...config, trash: { ...config.trash, days: 12 } }, expectedRevision: revision },
        authStub.admin,
      );

      hold.release();
      await credentialSave;

      expect(store.stored().trash?.days).toBe(12);
      expect(store.stored().oauth?.clientSecret).toBe('oauth-new');
      expect(mocks.database.withLock).toHaveBeenCalledWith(DatabaseLock.SystemConfigUpdate, expect.any(Function));
    });
  });

  describe('settings change history (FL-66)', () => {
    /** Saved settings and history the service really reads back after writing them. */
    const useStore = (initial: DeepPartial<SystemConfig>) => {
      let config = cloneDeep(initial);
      let history: unknown = null;
      mocks.systemMetadata.get.mockImplementation((key) =>
        Promise.resolve(
          cloneDeep(
            key === SystemMetadataKey.SystemConfigHistory
              ? history
              : key === SystemMetadataKey.SystemConfig
                ? config
                : null,
          ) as never,
        ),
      );
      mocks.systemMetadata.set.mockImplementation((key, value) => {
        if (key === SystemMetadataKey.SystemConfigHistory) {
          history = cloneDeep(value);
        } else if (key === SystemMetadataKey.SystemConfig) {
          config = cloneDeep(value as DeepPartial<SystemConfig>);
        }
        return Promise.resolve();
      });
      return { config: () => config, history: () => history };
    };

    it('should record a saved change with the administrator and the values before and after', async () => {
      const store = useStore(partialConfig);
      const { config, revision } = await sut.getAdminConfigWithRevision();

      await sut.updateAdminConfigWithRevision(
        { config: { ...config, trash: { ...config.trash, days: 12 } }, expectedRevision: revision },
        authStub.admin,
      );

      expect(store.history()).toEqual({
        entries: [
          expect.objectContaining({
            actorId: authStub.admin.user.id,
            actorName: authStub.admin.user.name,
            kind: 'settings',
            changes: [{ path: 'trash.days', before: '10', after: '12' }],
            omittedChanges: 0,
          }),
        ],
      });
      await expect(sut.getConfigHistory()).resolves.toEqual(store.history());
    });

    it('should record a credential change without its value', async () => {
      const store = useStore({});

      await sut.setCredential(authStub.admin, ConfigCredential.OAuthClientSecret, { value: 'do-not-record-me' });

      expect(store.history()).toEqual({
        entries: [
          expect.objectContaining({
            // FL-71 (CC-10): the credential's own entry (CommandCenter.jsx:1447).
            kind: 'credential',
            title: 'Updated OAuth client secret',
            changes: [{ path: 'oauth.clientSecret', before: null, after: null, credential: 'replaced' }],
          }),
        ],
      });
      expect(JSON.stringify(store.history())).not.toContain('do-not-record-me');
    });

    it('should title a cleared credential (FL-71 CC-10)', async () => {
      const store = useStore({ notifications: { smtp: { transport: { password: 'smtp_old' } } } } as never);

      await sut.clearCredential(authStub.admin, ConfigCredential.SmtpPassword);

      expect(store.history()).toEqual({
        entries: [expect.objectContaining({ kind: 'credential', title: 'Cleared email server password' })],
      });
      expect(JSON.stringify(store.history())).not.toContain('smtp_old');
    });

    it('should not record a save that changed nothing', async () => {
      const store = useStore(partialConfig);
      const { config, revision } = await sut.getAdminConfigWithRevision();

      await sut.updateAdminConfigWithRevision({ config, expectedRevision: revision }, authStub.admin);

      expect(store.history()).toBeNull();
    });

    it('should keep the save when the history cannot be written', async () => {
      const store = useStore(partialConfig);
      const write = mocks.systemMetadata.set.getMockImplementation()!;
      mocks.systemMetadata.set.mockImplementation((key, value) =>
        key === SystemMetadataKey.SystemConfigHistory ? Promise.reject(new Error('disk full')) : write(key, value),
      );
      const { config, revision } = await sut.getAdminConfigWithRevision();

      await expect(
        sut.updateAdminConfigWithRevision(
          { config: { ...config, trash: { ...config.trash, days: 12 } }, expectedRevision: revision },
          authStub.admin,
        ),
      ).resolves.toEqual(expect.objectContaining({ revision: expect.any(String) }));
      expect(configWrites().length).toBeGreaterThan(0);
      expect(store.config().trash?.days).toBe(12);
      expect(store.history()).toBeNull();
      expect(mocks.logger.error).toHaveBeenCalled();
    });

    it('should read an empty history when nothing was recorded', async () => {
      mocks.systemMetadata.get.mockResolvedValue(null);

      await expect(sut.getConfigHistory()).resolves.toEqual({ entries: [] });
      expect(mocks.systemMetadata.get).toHaveBeenCalledWith(SystemMetadataKey.SystemConfigHistory);
    });
  });

  describe('custom CSS endpoint', suiteBlock_19);
  function suiteBlock_19() {
    it('returns the default empty stylesheet when unconfigured', specCase_20);
    async function specCase_20() {
      const css = await service.getCustomCss();
      expect(css).toEqual(defaults.theme.customCss);
    }

    it('should serve the saved styling while it is in use', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ theme: { customCss: 'body { color: red; }' } });
      await expect(sut.getCustomCss()).resolves.toEqual('body { color: red; }');
    });

    it('should serve nothing when custom styling is turned off, keeping the text in the settings', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        theme: { customCss: 'body { color: red; }', customCssEnabled: false },
      });
      await expect(sut.getCustomCss()).resolves.toEqual('');
      await expect(sut.getAdminConfig()).resolves.toMatchObject({
        theme: { customCss: 'body { color: red; }', customCssEnabled: false },
      });
    });
  }

  describe('estimateDescriptionRequeue', () => {
    it('should fall back to the default rolling average when no telemetry is available', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: {
          imageDescription: {
            enabled: true,
            modelName: 'Qwen/Qwen2.5-VL-3B-Instruct',
            acceleration: MachineLearningHardwareAcceleration.Auto,
          },
        },
      });
      mocks.asset.getDescriptionStats.mockResolvedValue({
        totalAssets: 100,
        withDescription: 40,
        withoutDescription: 60,
      });
      mocks.job.getRollingAvgMs.mockReturnValue(null);

      const result = await sut.estimateDescriptionRequeue();

      expect(result).toMatchObject({
        totalAssets: 100,
        withDescription: 40,
        withoutDescription: 60,
        rollingAvgSeconds: 1.5,
        estimatedTotalSeconds: 100 * 1.5,
        activeModel: 'Qwen/Qwen2.5-VL-3B-Instruct',
      });
      expect(typeof result.activeBackend).toBe('string');
    });

    it('should use the real rolling average when telemetry is available', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: {
          imageDescription: {
            enabled: true,
            modelName: 'Qwen/Qwen2.5-VL-3B-Instruct',
            acceleration: MachineLearningHardwareAcceleration.Auto,
          },
        },
      });
      mocks.asset.getDescriptionStats.mockResolvedValue({
        totalAssets: 50,
        withDescription: 10,
        withoutDescription: 40,
      });
      // 2500 ms / job → 2.5 s
      mocks.job.getRollingAvgMs.mockReturnValue(2500);

      const result = await sut.estimateDescriptionRequeue();

      expect(result.rollingAvgSeconds).toBe(2.5);
      expect(result.estimatedTotalSeconds).toBe(50 * 2.5);
    });
  });

  describe('triggerDescriptionRequeue', () => {
    it('should enqueue the queue-all job and return queued=true when the queue is idle', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { imageDescription: { enabled: true } },
      });
      mocks.job.getJobCounts.mockResolvedValue({
        active: 0,
        completed: 0,
        failed: 0,
        delayed: 0,
        waiting: 0,
        paused: 0,
      });

      await expect(sut.triggerDescriptionRequeue()).resolves.toEqual({
        queued: true,
        cloudBatches: false,
        runId: 'test-run',
      });

      expect(mocks.job.queue).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'ImageDescriptionQueueAll',
          data: { force: true },
        }),
      );
    });

    it('should clear pendingRequeueAt when the requeue successfully enqueues', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: {
          imageDescription: { enabled: true, pendingRequeueAt: '2024-01-01T00:00:00.000Z' },
        },
      });
      mocks.job.getJobCounts.mockResolvedValue({
        active: 0,
        completed: 0,
        failed: 0,
        delayed: 0,
        waiting: 0,
        paused: 0,
      });

      await sut.triggerDescriptionRequeue();

      // The system-config write that clears pendingRequeueAt should be the
      // most-recent persist call.
      const persistCalls = configWrites();
      expect(persistCalls.length).toBeGreaterThan(0);
      const latest = persistCalls.at(-1)! as {
        machineLearning?: { imageDescription?: { pendingRequeueAt?: string | null } };
      };
      // Confirm the cleared value made it into the persisted partial diff.
      expect(latest.machineLearning?.imageDescription?.pendingRequeueAt ?? null).toBeNull();
    });

    it('should return queued=false and not re-enqueue when the queue is already active', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { imageDescription: { enabled: true } },
      });
      mocks.job.getJobCounts.mockResolvedValue({
        active: 1,
        completed: 0,
        failed: 0,
        delayed: 0,
        waiting: 50,
        paused: 0,
      });

      await expect(sut.triggerDescriptionRequeue()).resolves.toEqual({ queued: false, cloudBatches: false });

      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.job.createRun).not.toHaveBeenCalled();
    });

    it('queues nothing and says so while descriptions are routed to Frameleaf Cloud (FL-163)', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { imageDescription: { enabled: true } },
        frameleafCloud: {
          cloudMl: { enabled: true, routing: { ...defaults.frameleafCloud.cloudMl.routing, descriptions: 'cloud' } },
        },
      });
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.frameleafCloudConsented);

      await expect(sut.triggerDescriptionRequeue()).resolves.toEqual({ queued: false, cloudBatches: true });

      expect(mocks.job.getJobCounts).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.job.createRun).not.toHaveBeenCalled();
    });

    it('claims no batches for Frameleaf Cloud while its processing is off (FL-163)', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { imageDescription: { enabled: true } },
        frameleafCloud: { cloudMl: { enabled: false } },
      });
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.frameleafCloudConsented);
      mocks.job.getJobCounts.mockResolvedValue({
        active: 0,
        completed: 0,
        failed: 0,
        delayed: 0,
        waiting: 0,
        paused: 0,
      });

      await expect(sut.triggerDescriptionRequeue()).resolves.toEqual({
        queued: true,
        cloudBatches: false,
        runId: 'test-run',
      });
    });

    it('does not clear the deferred marker or return a run when admission fails', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { imageDescription: { enabled: true, pendingRequeueAt: '2026-10-01T00:00:00.000Z' } },
      });
      mocks.job.getJobCounts.mockResolvedValue({ active: 0, waiting: 0 } as never);
      mocks.job.createRun.mockRejectedValue(new Error('admission rolled back'));

      await expect(sut.triggerDescriptionRequeue()).rejects.toThrow('admission rolled back');
      expect(configWrites()).toEqual([]);
    });

    it('should throw BadRequestException when image description is disabled', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { imageDescription: { enabled: false } },
      });

      await expect(sut.triggerDescriptionRequeue()).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.job.createRun).not.toHaveBeenCalled();
    });

    it('should throw BadRequestException when global machine learning is disabled', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { enabled: false, imageDescription: { enabled: true } },
      });

      await expect(sut.triggerDescriptionRequeue()).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.job.createRun).not.toHaveBeenCalled();
    });
  });

  describe('deferDescriptionRequeue', () => {
    it('should set pendingRequeueAt to an ISO timestamp', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { imageDescription: { enabled: true } },
      });

      const before = Date.now();
      await sut.deferDescriptionRequeue();
      const after = Date.now();

      const persistCalls = configWrites();
      const latest = persistCalls.at(-1)! as {
        machineLearning?: { imageDescription?: { pendingRequeueAt?: string | null } };
      };
      const written = latest.machineLearning?.imageDescription?.pendingRequeueAt;
      expect(written).toBeTypeOf('string');
      const parsed = Date.parse(written!);
      expect(parsed).toBeGreaterThanOrEqual(before);
      expect(parsed).toBeLessThanOrEqual(after);
    });

    it('should throw BadRequestException when image description is disabled', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { imageDescription: { enabled: false } },
      });

      await expect(sut.deferDescriptionRequeue()).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('estimateSmartAlbumReevaluate', () => {
    it('should return the count of assets with a completed description', async () => {
      mocks.asset.getDescriptionStats.mockResolvedValue({
        totalAssets: 200,
        withDescription: 80,
        withoutDescription: 120,
      });

      const result = await sut.estimateSmartAlbumReevaluate();

      expect(result).toEqual({ totalAssets: 80, withDescription: 80 });
    });
  });

  describe('triggerSmartAlbumReevaluate', () => {
    it('should enqueue the re-evaluate job and return queued=true when no dedup job is in flight', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        smartAlbums: { enabled: true },
      });
      mocks.job.hasDedupJob.mockResolvedValue(false);

      const result = await sut.triggerSmartAlbumReevaluate();

      expect(result).toEqual({ queued: true, runId: 'test-run' });
      expect(mocks.job.queue).toHaveBeenCalledWith(expect.objectContaining({ name: 'SmartAlbumReevaluateAll' }));
    });

    it('should return queued=false and not re-enqueue when a dedup job is already in flight', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        smartAlbums: { enabled: true },
      });
      mocks.job.hasDedupJob.mockResolvedValue(true);

      const result = await sut.triggerSmartAlbumReevaluate();

      expect(result).toEqual({ queued: false });
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.job.createRun).not.toHaveBeenCalled();
    });

    it('should enqueue with kind-scoped dedup when a kind is provided', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ smartAlbums: { enabled: true } });
      mocks.job.hasDedupJob.mockResolvedValue(false);

      const result = await sut.triggerSmartAlbumReevaluate({ kind: 'food' });

      expect(result).toEqual({ queued: true, runId: 'test-run' });
      expect(mocks.job.hasDedupJob).toHaveBeenCalledWith(QueueName.BackgroundTask, 'SmartAlbumReevaluateAll:food');
      expect(mocks.job.queue).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'SmartAlbumReevaluateAll', data: { kind: 'food' } }),
      );
    });

    it('propagates failed admission without returning a run identity', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ smartAlbums: { enabled: true } });
      mocks.job.hasDedupJob.mockResolvedValue(false);
      mocks.job.createRun.mockRejectedValue(new Error('admission rolled back'));
      await expect(sut.triggerSmartAlbumReevaluate()).rejects.toThrow('admission rolled back');
    });

    it('should reject an unknown kind', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ smartAlbums: { enabled: true } });

      await expect(sut.triggerSmartAlbumReevaluate({ kind: 'not-a-real-kind' as never })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.job.createRun).not.toHaveBeenCalled();
    });

    it('should throw BadRequestException when smartAlbums is disabled', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        smartAlbums: { enabled: false },
      });

      await expect(sut.triggerSmartAlbumReevaluate()).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.job.createRun).not.toHaveBeenCalled();
    });
  });
}

describe('start-up without the config file the settings came from (FL-2087)', () => {
  // The real handlers in the order the app runs them: the metadata and LAN discovery services read the
  // settings while they start, which used to happen before the settings moved back to the database.
  it.each([
    [FrameleafWorker.Microservices, MetadataService],
    [FrameleafWorker.Api, LanDiscoveryService],
  ])('starts the %s worker on the database settings', async (worker, Reader) => {
    clearConfigCache();
    const system = newTestService(SystemConfigService);
    const { config, database, job, logger, map, systemMetadata } = system.mocks;
    const reader = newTestService(Reader as typeof MetadataService, {
      config: config as never,
      database: database as never,
      job: job as never,
      logger: logger as never,
      map: map as never,
      systemMetadata: systemMetadata as never,
    });
    const stored = new Map<enumMod.SystemMetadataKey, unknown>([
      [SystemMetadataKey.SystemConfig, { trash: { days: 10 }, server: { lanDiscovery: false } }],
      [
        SystemMetadataKey.EffectiveConfigEpoch,
        { format: 1, epoch: 1, sourceKind: 'file', digest: 'a'.repeat(64), trashEnabled: true },
      ],
    ]);
    systemMetadata.get.mockImplementation((key) => Promise.resolve(cloneDeep(stored.get(key)) as never));
    systemMetadata.getEffectiveConfigEpoch.mockImplementation(() =>
      Promise.resolve(cloneDeep(stored.get(SystemMetadataKey.EffectiveConfigEpoch)) as never),
    );
    systemMetadata.set.mockImplementation((key, value) => {
      stored.set(key, cloneDeep(value));
      return Promise.resolve();
    });
    config.getEnv.mockReturnValue(mockEnvData({}));
    config.getWorker.mockReturnValue(worker);
    map.init.mockResolvedValue(false);
    map.setPlacesRestoring.mockResolvedValue();

    const reflector = new Reflector();
    const instances = new Map<unknown, unknown>([
      [Reflector, reflector],
      [SystemConfigService, system.sut],
      [Reader, reader.sut],
    ]);
    const events = new EventRepository(
      { get: (token: unknown) => instances.get(token) } as never,
      config as never,
      logger as never,
    );
    events.setup({ services: [Reader, SystemConfigService] });

    await expect(events.emit('AppBootstrap')).resolves.toBeUndefined();

    expect(stored.get(SystemMetadataKey.EffectiveConfigEpoch)).toMatchObject({ epoch: 2, sourceKind: 'database' });
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('FRAMELEAF_CONFIG_FILE is no longer set'));
    expect(system.mocks.event.emit).toHaveBeenCalledWith('ConfigInit', {
      newConfig: expect.objectContaining({ trash: expect.objectContaining({ days: 10 }) }),
    });
  });
});
