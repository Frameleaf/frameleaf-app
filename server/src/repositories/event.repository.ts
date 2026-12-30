import { Injectable } from '@nestjs/common';
import { ModuleRef, Reflector } from '@nestjs/core';
import { Socket } from 'socket.io';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { AssetLocalEffectBundle } from 'src/repositories/asset-local-effect.repository.js';
import type { JobItem, JobSource, UploadFile } from 'src/types.js';
import type { BackupKeyRequest, BackupKeyShare, BackupKeyUpdate } from 'src/utils/cloud-backup-key-channel.js';
import type { PushNotice } from 'src/utils/frameleaf-push.js';
import type { SystemNotificationTemplate } from 'src/utils/notification-locale.js';
import { Asset } from 'src/database.js';
import { EventConfig } from 'src/decorators.js';
import { SystemConfig } from 'src/dtos/config.dto.js';
import {
  FrameleafWorker,
  JobStatus,
  MetadataKey,
  NotificationLevel,
  NotificationType,
  QueueName,
  UserAvatarColor,
  UserStatus,
} from 'src/enum.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';

export type AdminNotice = {
  type: NotificationType;
  level: NotificationLevel;
  title: string;
  description: string;
  systemTemplate?: SystemNotificationTemplate;
  dedupeKey?: string;
  dedupeDays?: number;
};

export type AppRestartEvent = {
  isMaintenanceMode: boolean;
};

type JobSuccessEvent = { job: JobItem; response?: JobStatus };
type JobErrorEvent = { job: JobItem; error: Error | any };
type QueueStartEvent = { name: QueueName };

type UserEvent = {
  name: string;
  id: string;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
  status: UserStatus;
  email: string;
  profileImagePath: string;
  isAdmin: boolean;
  shouldChangePassword: boolean;
  avatarColor: UserAvatarColor | null;
  oauthId: string | null;
  storageLabel: string | null;
  quotaSizeInBytes: number | null;
  quotaUsageInBytes: number;
  profileChangedAt: Date;
};

type EventMap = {
  AppBootstrap: [];
  AppShutdown: [];
  AppRestart: [AppRestartEvent];

  ConfigInit: [{ newConfig: SystemConfig }];
  ConfigUpdate: [{ newConfig: SystemConfig; oldConfig: SystemConfig }];
  ConfigValidate: [{ newConfig: SystemConfig; oldConfig: SystemConfig }];

  AlbumUpdate: [{ id: string; userIds: string[]; recipientIds: string[]; senderId?: string; senderName?: string }];
  AlbumInvite: [{ id: string; userId: string; senderId?: string; senderName: string }];
  ItemShare: [
    {
      ownerId: string;
      userId: string;
      senderName: string;
      count: number;
      link: string | null;
      fromAutomation?: boolean;
    },
  ];
  AlbumUserRemove: [{ albumId: string; userId: string; removedById: string; viaParent?: boolean }];

  ClusterGroupRequest: [{ clusterGroupId: string; userId: string; senderId?: string; senderName: string }];

  SharedSpaceMention: [
    { id: string; assetId: string | null; activityId: string; userIds: string[]; senderName: string },
  ];
  SharedSpaceReply: [
    {
      id: string;
      assetId: string | null;
      activityId: string;
      parentActivityId: string;
      userId: string;
      senderName: string;
    },
  ];

  AssetLocalEffects: [AssetLocalEffectBundle];
  AssetCreate: [{ asset: Pick<Asset, 'id' | 'ownerId'>; file?: UploadFile }];
  AssetChanged: [{ assetId: string; causation?: string[] }];
  AssetsChanged: [{ assetIds: string[] }];
  AssetAnalysed: [{ assetId: string }];
  PersonChanged: [{ ownerId: string; personGroupId: string }];
  PersonNamed: [{ ownerId: string; personGroupId: string }];
  AssetsFavorited: [{ assetIds: string[]; userId: string }];
  AlbumAssetsAdded: [{ albumId: string; assetIds: string[]; userId: string }];
  AssetTag: [{ assetId: string; userId: string }];
  AssetUntag: [{ assetId: string }];
  AssetHide: [{ assetId: string; userId: string }];
  AssetShow: [{ assetId: string; userId: string }];
  AssetTrash: [{ assetId: string; userId: string }];
  AssetDelete: [{ assetId: string; userId: string }];
  AssetDevelopCurrentChanged: [{ assetId: string }];
  AssetMetadataExtracted: [{ assetId: string; userId: string; source?: JobSource; firstExtraction?: boolean }];
  OnDemandAssetReady: [{ id: string; source?: JobSource }];

  /** `fullScan`: a full health scan found the files, not a file check. */
  IntegrityUntrackedFound: [{ paths: string[]; placed: string[]; manual?: boolean; fullScan?: boolean }];

  AssetTrashAll: [{ assetIds: string[]; userId: string }];
  AssetDeleteAll: [{ assetIds: string[]; userId: string }];
  AssetRestoreAll: [{ assetIds: string[]; userId: string }];
  PartnerCopyPreviewsLinked: [{ sourceAssetId: string }];
  AssetLockAll: [{ assetIds: string[]; userId: string }];
  AssetLocked: [{ assetIds: string[] }];
  HouseholdFeedAssets: [{ assetIds: string[] }];
  HouseholdFeedPerson: [{ albumId: string; personLinkId: string }];
  HouseholdFeedComments: [{ albumId: string; activityIds: string[]; deleted: boolean }];
  LockedRulesChanged: [{ userId: string }];

  JobRun: [QueueName, JobItem];
  JobStart: [QueueName, JobItem];
  JobComplete: [QueueName, JobItem];
  JobSuccess: [JobSuccessEvent];
  JobError: [JobErrorEvent];

  QueueStart: [QueueStartEvent];
  QueueResumed: [{ queue: QueueName }];
  NightlyDatabaseCleanup: [];

  LibraryWatchUpdate: [{ id: string }];
  LibraryScanStop: [{ libraryId: string; reason: 'paths_changed' | 'library_removed' }];

  SessionDelete: [{ sessionId: string }];

  StackCreate: [{ stackId: string; userId: string }];
  StackUpdate: [{ stackId: string; userId: string }];
  StackDelete: [{ stackId: string; userId: string }];
  StackDeleteAll: [{ stackIds: string[]; userId: string }];

  UserSignup: [{ notify: boolean; id: string }];
  UserCreate: [UserEvent];
  UserTrash: [UserEvent];
  UserDelete: [UserEvent];
  UserRestore: [UserEvent];

  AuthChangePassword: [{ userId: string; currentSessionId?: string; invalidateSessions?: boolean }];

  HlsSegmentRequest: [{ sessionId: string; assetId: string; variantIndex: number; segmentIndex: number }];
  HlsSegmentResult: [{ sessionId: string; variantIndex: number; segmentIndex: number; error?: string }];
  HlsHeartbeat: [{ sessionId: string; variantIndex?: number; segmentIndex?: number }];
  HlsSessionRequest: [{ sessionId: string; assetId: string; ownerId: string }];
  HlsSessionResult: [{ sessionId: string; error?: string }];
  HlsSessionEnd: [{ sessionId: string }];

  WebsocketConnect: [{ userId: string }];

  CloudBackupKeyShare: [BackupKeyShare];
  CloudBackupKeyRequest: [BackupKeyRequest];
  CloudBackupKeyUpdate: [BackupKeyUpdate];

  AdminNotify: [AdminNotice];
  /** FL-2491: what administrators were told about works again; every notice whose key starts so goes. */
  AdminNoticeSettled: [{ dedupeKeys: string[] }];
  PushNotify: [PushNotice];

  RestoreDrillFinished: [
    {
      reportId: string;
      result: 'passed' | 'failed';
      target: string;
      startedAt: string;
      backupFrom: string | null;
      sample: number;
      matched: number;
      durationSeconds: number;
      failure: string | null;
      failedStep: string | null;
    },
  ];

  LockedEncryptionOff: [{ userId: string }];
  LockedKeyChanged: [{ userId: string }];
  LegacyClaimReleased: [{ claimId: string; ownerId: string; contactId: string }];
  WorkflowRunRequested: [{ workflowId: string }];
  ModelDownloadKeyChanged: [];
  SpeechIndexWake: [];
  LibrarySetupWake: [];
  EagleImportWake: [];
  PhotoLocationsWake: [];
};

export type EmitEvent = keyof EventMap;
export type ArgsOf<T extends EmitEvent> = EventMap[T];
export type ArgOf<T extends EmitEvent> = EventMap[T][0];
export type EmitHandler<T extends EmitEvent> = (...args: ArgsOf<T>) => Promise<void> | void;

export type EventItem<T extends EmitEvent> = {
  event: T;
  handler: EmitHandler<T>;
  server: boolean;
  label?: string;
};

export type AuthFn = (client: Socket) => Promise<AuthDto>;

type HandlerRegistry = Partial<{ [T in EmitEvent]: Array<EventItem<T>> }>;

type DiscoveredHandler<T extends EmitEvent> = {
  event: T;
  handler: EmitHandler<T>;
  priority: number;
  server: boolean;
  label: string;
};

const ERROR_ISOLATED_EVENTS: ReadonlySet<EmitEvent> = new Set<EmitEvent>([
  'AssetDelete',
  'AssetDevelopCurrentChanged',
  'NightlyDatabaseCleanup',
]);

@Injectable()
export class EventRepository {
  private emitHandlers: HandlerRegistry = {};

  constructor(
    private moduleRef: ModuleRef,
    private configRepository: ConfigRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(EventRepository.name);
  }

  setup({ services }: { services: (new (...args: any[]) => unknown)[] }): void {
    const activeWorker = this.configRepository.getWorker();
    if (!activeWorker) {
      throw new Error('Unable to determine worker type');
    }

    const reflector = this.moduleRef.get(Reflector, { strict: false });
    const knownWorker = Object.values(FrameleafWorker).includes(activeWorker);
    const discovered: DiscoveredHandler<EmitEvent>[] = [];

    for (const ServiceClass of services) {
      const provider = this.moduleRef.get<any>(ServiceClass);
      const proto = Object.getPrototypeOf(provider);

      for (const key of Object.getOwnPropertyNames(proto)) {
        const descriptor = Object.getOwnPropertyDescriptor(proto, key);
        if (!descriptor || descriptor.get || descriptor.set) {
          continue;
        }

        const method = provider[key];
        if (typeof method !== 'function') {
          continue;
        }

        const config = reflector.get<EventConfig>(MetadataKey.EventConfig, method);
        if (!config) {
          continue;
        }

        const matchesWorker = config.workers ? config.workers.includes(activeWorker) : knownWorker;
        if (!matchesWorker) {
          continue;
        }

        discovered.push({
          event: config.name,
          priority: config.priority || 0,
          server: config.server ?? false,
          handler: method.bind(provider),
          label: `${ServiceClass.name}.${method.name}`,
        });
      }
    }

    discovered.sort((a, b) => a.priority - b.priority);
    for (const entry of discovered) {
      this.addHandler(entry);
    }
  }

  emit<T extends EmitEvent>(event: T, ...args: ArgsOf<T>): Promise<void> {
    return this.onEvent({ name: event, args, server: false });
  }

  async onEvent<T extends EmitEvent>(payload: { name: T; args: ArgsOf<T>; server: boolean }): Promise<void> {
    const handlers = this.emitHandlers[payload.name] ?? [];
    const isolateErrors = ERROR_ISOLATED_EVENTS.has(payload.name);
    const trackDuration = payload.name === 'AppShutdown';

    for (const entry of handlers) {
      if (payload.server && !entry.server) {
        continue;
      }

      const startMs = performance.now();
      try {
        await entry.handler(...payload.args);
      } catch (error: any) {
        if (!isolateErrors) {
          throw error;
        }
        this.logger.error(`Event ${payload.name} handler ${entry.label ?? 'unknown'} failed: ${error}`, error?.stack);
      } finally {
        if (trackDuration) {
          const durationMs = Math.round(performance.now() - startMs);
          this.logger.debug(`${payload.name} handler ${entry.label ?? 'unknown'} took ${durationMs} ms`);
        }
      }
    }
  }

  private addHandler<T extends EmitEvent>(entry: DiscoveredHandler<T>): void {
    const key = entry.event;
    if (!Object.hasOwn(this.emitHandlers, key)) {
      this.emitHandlers[key] = [];
    }
    this.emitHandlers[key]!.push(entry);
  }
}
