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

type EmitHandlers = Partial<{ [T in EmitEvent]: Array<EventItem<T>> }>;

type Item<T extends EmitEvent> = {
  event: T;
  handler: EmitHandler<T>;
  priority: number;
  server: boolean;
  label: string;
};

type EventMap = {
  // app events
  AppBootstrap: [];
  AppShutdown: [];
  AppRestart: [AppRestartEvent];

  ConfigInit: [{ newConfig: SystemConfig }];
  // config events
  ConfigUpdate: [
    {
      newConfig: SystemConfig;
      oldConfig: SystemConfig;
    },
  ];
  ConfigValidate: [{ newConfig: SystemConfig; oldConfig: SystemConfig }];

  // album events
  /** `senderName`: who added the items `recipientIds` are told about, when a member did. */
  AlbumUpdate: [{ id: string; userIds: string[]; recipientIds: string[]; senderName?: string }];
  AlbumInvite: [{ id: string; userId: string; senderName: string }];
  /** FL-83 (AL-30b): `count` more of `ownerId`'s items were shared with `userId`. */
  ItemShare: [
    {
      ownerId: string;
      userId: string;
      senderName: string;
      count: number;
      link: string | null;
      /** FL-1972: shared by an automation, one photo at a time; the recipient hears at most once an hour. */
      fromAutomation?: boolean;
    },
  ];
  /** FL-90: a member left, or was taken out of, an album or shared space; their access ended. */
  /** `removedById` is `userId` when the member left by themselves. */
  /** `viaParent`: a sub-album's access ended with a share of an album above (FL-2068), so nobody is told about it on its own. */
  AlbumUserRemove: [{ albumId: string; userId: string; removedById: string; viaParent?: boolean }];

  // cluster group events
  ClusterGroupRequest: [{ clusterGroupId: string; userId: string; senderName: string }];

  // shared space events (FL-55): members named in a comment
  SharedSpaceMention: [
    { id: string; assetId: string | null; activityId: string; userIds: string[]; senderName: string },
  ];
  // shared space events (FL-55): somebody answered a member's comment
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

  // asset events
  AssetLocalEffects: [AssetLocalEffectBundle];
  AssetCreate: [{ asset: Pick<Asset, 'id' | 'ownerId'>; file?: UploadFile }];
  AssetChanged: [{ assetId: string; causation?: string[] }];
  /** Many assets changed at once (a bulk edit or an album add); each owner's workflows are read once. */
  AssetsChanged: [{ assetIds: string[] }];
  /**
   * FL-2025: something automations wait for may be known now: the faces of an asset were stored (also when none were
   * found; each may still be matched to a person), or a pet suggestion was rejected. The asset itself did not change.
   */
  AssetAnalysed: [{ assetId: string }];
  PersonChanged: [{ ownerId: string; personGroupId: string }];
  // FL-1974: automation triggers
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
  /** `firstExtraction` is false when the details of a photo already in the library were read again. */
  AssetMetadataExtracted: [{ assetId: string; userId: string; source?: JobSource; firstExtraction?: boolean }];

  /**
   * FL-1532: the stray-file check found these files on the drive that nothing in the database lists.
   * A handler that puts one in a library adds its path to `placed`, so it is not reported as a finding.
   */
  IntegrityUntrackedFound: [{ paths: string[]; placed: string[]; manual?: boolean }];

  // asset bulk events
  AssetTrashAll: [{ assetIds: string[]; userId: string }];
  AssetDeleteAll: [{ assetIds: string[]; userId: string }];
  AssetRestoreAll: [{ assetIds: string[]; userId: string }];
  /** Partner copies received linked preview files from a live source; enqueue palette work waiting on previews. */
  PartnerCopyPreviewsLinked: [{ sourceAssetId: string }];
  /** FL-34: assets were locked outside a service's own lock path (the iCloud reconciler); run the follow-up */
  AssetLockAll: [{ assetIds: string[]; userId: string }];
  /** FL-90: a move into the Locked space committed (every lock path); interactive reads must stop. */
  AssetLocked: [{ assetIds: string[] }];
  /** FL-979: these items changed in a way no other event reports (an unlock, a detected or recognised face). */
  HouseholdFeedAssets: [{ assetIds: string[] }];
  /** FL-979: a person was linked to or unlinked from a shared space. */
  HouseholdFeedPerson: [{ albumId: string; personLinkId: string }];
  /** FL-1012: comments or likes of a shared space were written, edited or (`deleted`) removed here. */
  HouseholdFeedComments: [{ albumId: string; activityIds: string[]; deleted: boolean }];
  /** FL-979: this account's Locked rules changed. */
  LockedRulesChanged: [{ userId: string }];

  /** a worker receives a job and emits this event to run it */
  JobRun: [QueueName, JobItem];
  /** job pre-hook */
  JobStart: [QueueName, JobItem];
  /** job post-hook */
  JobComplete: [QueueName, JobItem];
  /** job finishes without error */
  JobSuccess: [JobSuccessEvent];
  /** job finishes with error */
  JobError: [JobErrorEvent];

  // queue events
  QueueStart: [QueueStartEvent];
  /** FL-1265: an administrator resumed a queue (Jobs); its pause and quiet-hours schedule are cleared. */
  QueueResumed: [{ queue: QueueName }];
  /** the nightly jobs ran with database cleanup on; in-process cleanups that are not queue jobs (FL-32) */
  NightlyDatabaseCleanup: [];

  // library events
  /** FL-78: a library's folders, exclusions or existence changed; the watching worker re-reads it. */
  LibraryWatchUpdate: [{ id: string }];
  /** FL-78: stop the library's scan, if it has one: its folders changed or it is being removed. */
  LibraryScanStop: [{ libraryId: string; reason: 'paths_changed' | 'library_removed' }];

  // session events
  SessionDelete: [{ sessionId: string }];

  // stack events
  StackCreate: [{ stackId: string; userId: string }];
  StackUpdate: [{ stackId: string; userId: string }];
  StackDelete: [{ stackId: string; userId: string }];

  // stack bulk events
  StackDeleteAll: [{ stackIds: string[]; userId: string }];

  // user events
  /** FL-1769: never carries the password; the welcome email is queued and queued data is stored in the database. */
  UserSignup: [{ notify: boolean; id: string }];
  UserCreate: [UserEvent];
  /** user is soft deleted */
  UserTrash: [UserEvent];
  /** user is permanently deleted */
  UserDelete: [UserEvent];
  UserRestore: [UserEvent];

  AuthChangePassword: [{ userId: string; currentSessionId?: string; invalidateSessions?: boolean }];

  // hls streaming events
  HlsSegmentRequest: [{ sessionId: string; assetId: string; variantIndex: number; segmentIndex: number }];
  HlsSegmentResult: [{ sessionId: string; variantIndex: number; segmentIndex: number; error?: string }];
  HlsHeartbeat: [{ sessionId: string; variantIndex?: number; segmentIndex?: number }];
  HlsSessionRequest: [{ sessionId: string; assetId: string; ownerId: string }];
  HlsSessionResult: [{ sessionId: string; error?: string }];
  HlsSessionEnd: [{ sessionId: string }];

  // websocket events
  WebsocketConnect: [{ userId: string }];

  /** An authenticated reply encrypted to one live recipient; plaintext keys never enter the bus. */
  CloudBackupKeyShare: [BackupKeyShare];
  /** A signed, expiring request with a recipient's ephemeral public key. */
  CloudBackupKeyRequest: [BackupKeyRequest];
  /** A signed version hint; complete recovery material still requires a private recipient request. */
  CloudBackupKeyUpdate: [BackupKeyUpdate];

  /** FL-155: tell every administrator once per `dedupeDays` (at most 30) for the same `dedupeKey`. */
  AdminNotify: [AdminNotice];

  /** FL-228: something happened that registered devices may be told about by push. */
  PushNotify: [PushNotice];

  /** FL-900: a scheduled restore drill (FL-879) finished; administrators get its email. */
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

  /** FL-721: a person's Locked encryption finished turning off; the API process releases their pinned key. */
  LockedEncryptionOff: [{ userId: string }];
  /** FL-721: a restore changed a person's key file; every process drops the key it holds for them. */
  LockedKeyChanged: [{ userId: string }];
  /** FL-1994: a legacy release was recorded by the job worker. Identifiers only; the receiver re-reads the claim. */
  LegacyClaimReleased: [{ claimId: string; ownerId: string; contactId: string }];
  /** FL-2119: someone asked for a run on their library; the job worker starts it without waiting for its next pass. */
  WorkflowRunRequested: [{ workflowId: string }];
};

export type AdminNotice = {
  type: NotificationType;
  level: NotificationLevel;
  title: string;
  description: string;
  systemTemplate?: SystemNotificationTemplate;
  /** Notices with the same key are sent once per window; omit to always send. */
  dedupeKey?: string;
  dedupeDays?: number;
};

export type AppRestartEvent = {
  isMaintenanceMode: boolean;
};

type JobSuccessEvent = { job: JobItem; response?: JobStatus };
type JobErrorEvent = { job: JobItem; error: Error | any };

type QueueStartEvent = {
  name: QueueName;
};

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

export type EmitEvent = keyof EventMap;
export type EmitHandler<T extends EmitEvent> = (...args: ArgsOf<T>) => Promise<void> | void;
export type ArgOf<T extends EmitEvent> = EventMap[T][0];
export type ArgsOf<T extends EmitEvent> = EventMap[T];

export type EventItem<T extends EmitEvent> = {
  event: T;
  handler: EmitHandler<T>;
  server: boolean;
  label?: string;
};

/**
 * FL-169: events announced after something irreversible, whose handlers each do their own part of
 * the follow-up (revoking Studio access, clearing move history, telling clients, refreshing palettes). Every handler runs
 * even when an earlier one throws; a failure is logged and never reaches the emitter, which could not
 * repeat the change anyway. Other events keep stopping at, and rethrowing, the first failure.
 */
const ISOLATED_EVENTS: ReadonlySet<EmitEvent> = new Set<EmitEvent>([
  'AssetDelete',
  'AssetDevelopCurrentChanged',
  // ~20 independent nightly tidy-ups: one that throws must not skip the others
  'NightlyDatabaseCleanup',
]);

export type AuthFn = (client: Socket) => Promise<AuthDto>;

@Injectable()
export class EventRepository {
  private emitHandlers: EmitHandlers = {};

  constructor(
    private moduleRef: ModuleRef,
    private configRepository: ConfigRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(EventRepository.name);
  }

  setup({ services }: { services: (new (...args: any[]) => unknown)[] }) {
    const reflector = this.moduleRef.get(Reflector, { strict: false });
    const items: Item<EmitEvent>[] = [];
    const worker = this.configRepository.getWorker();
    if (!worker) {
      throw new Error('Unable to determine worker type');
    }
    const defaultWorker = Object.values(FrameleafWorker).includes(worker);

    // discovery
    for (const Service of services) {
      const instance = this.moduleRef.get<any>(Service);
      const ctx = Object.getPrototypeOf(instance);
      for (const property of Object.getOwnPropertyNames(ctx)) {
        const descriptor = Object.getOwnPropertyDescriptor(ctx, property);
        if (!descriptor || descriptor.get || descriptor.set) {
          continue;
        }

        const handler = instance[property];
        if (typeof handler !== 'function') {
          continue;
        }

        const event = reflector.get<EventConfig>(MetadataKey.EventConfig, handler);
        if (!event) {
          continue;
        }

        if (!(event.workers?.includes(worker) ?? defaultWorker)) {
          continue;
        }

        items.push({
          event: event.name,
          priority: event.priority || 0,
          server: event.server ?? false,
          handler: handler.bind(instance),
          label: `${Service.name}.${handler.name}`,
        });
      }
    }

    // register by priority
    for (const handler of items.sort((left, right) => left.priority - right.priority)) {
      this.addHandler(handler);
    }
  }

  private addHandler<T extends EmitEvent>(item: Item<T>): void {
    const event = item.event;

    if (!Object.hasOwn(this.emitHandlers, event)) {
      this.emitHandlers[event] = [];
    }

    this.emitHandlers[event]!.push(item);
  }

  emit<T extends EmitEvent>(event: T, ...args: ArgsOf<T>): Promise<void> {
    return this.onEvent({ name: event, args, server: false });
  }

  async onEvent<T extends EmitEvent>(event: { name: T; args: ArgsOf<T>; server: boolean }): Promise<void> {
    const handlers = this.emitHandlers[event.name] || [];
    const isolated = ISOLATED_EVENTS.has(event.name);
    // FL-299: how long each handler holds a stop, so a slow one can be named from the logs
    const timed = event.name === 'AppShutdown';
    for (const { handler, server, label } of handlers) {
      // exclude handlers that ignore server events
      if (!server && event.server) {
        continue;
      }

      const startedAt = performance.now();
      try {
        await handler(...event.args);
      } catch (error: any) {
        if (!isolated) {
          throw error;
        }
        this.logger.error(`Event ${event.name} handler ${label ?? 'unknown'} failed: ${error}`, error?.stack);
      } finally {
        if (timed) {
          const elapsed = Math.round(performance.now() - startedAt);
          this.logger.debug(`${event.name} handler ${label ?? 'unknown'} took ${elapsed} ms`);
        }
      }
    }
  }
}
