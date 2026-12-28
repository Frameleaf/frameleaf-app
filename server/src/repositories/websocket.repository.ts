import { Injectable } from '@nestjs/common';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { randomUUID } from 'node:crypto';
import { Server, Socket } from 'socket.io';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { AlbumUserRole } from 'src/enum.js';
import { AssetResponseDto } from 'src/dtos/asset-response.dto.js';
import { NotificationDto } from 'src/dtos/notification.dto.js';
import { ReleaseEventV1, ServerVersionResponseDto } from 'src/dtos/server.dto.js';
import { SyncAssetEditV1, SyncAssetExifV1, SyncAssetV2 } from 'src/dtos/sync.dto.js';
import { withSocketConfigUpdate, withSocketPublication } from 'src/middleware/websocket.adapter.js';
import { type AppRestartEvent, type ArgsOf, EventRepository } from 'src/repositories/event.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { handlePromiseError } from 'src/utils/misc.js';

const CONFIG_RECONCILIATION_KIND = 'frameleaf-config-reconciliation-v1' as const;

type ConfigPublicationEnvelope = {
  kind: typeof CONFIG_RECONCILIATION_KIND;
  publicationId: string;
  publisherWorkerId: string;
};

type ConfigReconciliationAck = ConfigPublicationEnvelope & {
  workerId: string;
  result: 'ok' | 'error';
};

export const serverEvents = [
  'ConfigUpdate',
  'AppRestart',
  'HlsSegmentRequest',
  'HlsSegmentResult',
  'HlsHeartbeat',
  'HlsSessionRequest',
  'HlsSessionResult',
  'HlsSessionEnd',
  'LibraryWatchUpdate',
  'CloudBackupKeyShare',
  'CloudBackupKeyRequest',
  'CloudBackupKeyUpdate',
  'LockedEncryptionOff',
  'LockedKeyChanged',
  'LegacyClaimReleased',
  'WorkflowRunRequested',
  'ModelDownloadKeyChanged',
  'SpeechIndexWake',
  'LibrarySetupWake',
  'EagleImportWake',
  'PhotoLocationsWake',
] as const;

export type ServerEvents = (typeof serverEvents)[number];

export interface ClientEventMap {
  /** Content-free owner invalidation; discard speech quotes and re-read live authority. */
  on_speech_index_change: [];
  /** Complete local sequence; never translated into broad Trash/Delete handlers. */
  AssetLocalEffectsV1: [
    { streamEpoch: string; sequence: string; effectId: string; assetIds: string[]; revokedOperationIds: string[] },
  ];
  on_upload_success: [AssetResponseDto];
  on_user_delete: [string];
  on_asset_delete: [string];
  on_asset_trash: [string[]];
  on_asset_update: [AssetResponseDto];
  on_asset_hidden: [string];
  on_asset_restore: [string[]];
  on_asset_stack_update: string[];
  on_album_update: [string];
  on_person_thumbnail: [string];
  on_server_version: [ServerVersionResponseDto];
  on_config_update: [];
  on_new_release: [ReleaseEventV1];
  on_notification: [NotificationDto];
  on_session_delete: [string];
  /** Elevated (PIN-unlocked) access of the receiving session(s) was revoked. */
  on_session_lock: [];
  /** Signals that a background media operation owned by the account changed state. */
  on_media_operation_update: [string];
  /** Signals administrators that queue progress changed so the summary can be refreshed. */
  on_queue_progress: [];
  /** Notifies admins or affected users when Frameleaf Cloud link, license, or account state changes. */
  on_frameleaf_cloud: [{ topic: FrameleafCloudTopic }];
  /** Signals that an administrator updated the account's preferences. */
  on_user_preferences_update: [];
  /** Signals that a photography booking arrived or its deposit state changed. */
  on_photography_booking: [string];

  LibraryAssetUpdateV1: [AssetResponseDto];
  AssetUploadReadyV2: [{ asset: SyncAssetV2; exif: SyncAssetExifV1 }];
  /** Signals that HDR renditions are ready for the specified asset id. */
  AssetHdrReadyV1: [string];
  AppRestartV1: [AppRestartEvent];
  AssetEditReadyV2: [{ asset: SyncAssetV2; edit: SyncAssetEditV1[] }];
  /** Signals that a video edit render settled without producing a published version. */
  VideoEditVersionFailedV1: [{ assetId: string; versionId: string | null }];
  /** Signals an album membership or role change (`role: null` when removed). */
  AlbumUserUpdateV1: [{ albumId: string; userId: string; role: AlbumUserRole | null }];
  /** Signals that partner library sharing between `sharedById` and `sharedWithId` was revoked. */
  PartnerRevokeV1: [{ sharedById: string; sharedWithId: string }];
  /** Invalidates studio project outputs for the owner; `null` invalidates all projects. */
  StudioProjectInvalidatedV1: [{ projectId: string | null }];
}

export type FrameleafCloudTopic = 'link' | 'license' | 'account';

export type AuthFn = (client: Socket) => Promise<AuthDto>;

const isValidPublicationEnvelope = (value: unknown): value is ConfigPublicationEnvelope => {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const candidate = value as Partial<ConfigPublicationEnvelope>;
  return (
    candidate.kind === CONFIG_RECONCILIATION_KIND &&
    typeof candidate.publicationId === 'string' &&
    candidate.publicationId.length > 0 &&
    typeof candidate.publisherWorkerId === 'string' &&
    candidate.publisherWorkerId.length > 0
  );
};

@WebSocketGateway({
  path: '/api/socket.io',
  transports: ['websocket'],
})
@Injectable()
export class WebsocketRepository implements OnGatewayConnection, OnGatewayDisconnect, OnGatewayInit {
  private authFn?: AuthFn;

  @WebSocketServer()
  private server?: Server;

  constructor(
    private eventRepository: EventRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(WebsocketRepository.name);
  }

  afterInit(server: Server) {
    this.logger.log('Initialized websocket server');

    for (const event of serverEvents) {
      server.on(event, (...args: ArgsOf<any>) => {
        this.logger.debug(`Server event: ${event} (receive)`);
        if (event === 'ConfigUpdate' && typeof args.at(-1) === 'function') {
          this.handleAcknowledgedConfigUpdate(args);
          return;
        }

        handlePromiseError(this.eventRepository.onEvent({ name: event, args, server: true }), this.logger);
      });
    }
  }

  async handleConnection(client: Socket) {
    try {
      this.logger.log(`Websocket Connect:    ${client.id}`);
      const auth = await this.authenticate(client);
      await client.join(auth.user.id);
      if (auth.session) {
        await client.join(auth.session.id);
      }
      if (auth.apiKey) {
        await client.join(auth.apiKey.id);
      }
      await this.eventRepository.emit('WebsocketConnect', { userId: auth.user.id });
    } catch (error: any) {
      this.logger.error(`Websocket connection error: ${error}`, error?.stack);
      client.emit('error', 'unauthorized');
      client.disconnect();
    }
  }

  async handleDisconnect(client: Socket) {
    this.logger.log(`Websocket Disconnect: ${client.id}`);
    await client.leave(client.nsp.name);
  }

  clientSend<T extends keyof ClientEventMap>(event: T, room: string | string[], ...data: ClientEventMap[T]) {
    if (Array.isArray(room) && room.length === 0) {
      return;
    }
    this.server?.to(room).emit(event, ...data);
  }

  /** Emits to `room` while excluding any sockets joined to rooms in `except`. */
  clientSendExcept<T extends keyof ClientEventMap>(
    event: T,
    room: string,
    except: string[],
    ...data: ClientEventMap[T]
  ) {
    this.server
      ?.to(room)
      .except(except)
      .emit(event, ...data);
  }

  /** Disconnects every socket in `room` when a session or API key is revoked. */
  clientDisconnect(room: string) {
    this.server?.in(room).disconnectSockets(true);
  }

  clientBroadcast<T extends keyof ClientEventMap>(event: T, ...data: ClientEventMap[T]) {
    this.server?.emit(event, ...data);
  }

  async clientBroadcastAndFlush(event: 'AppRestartV1', ...data: ClientEventMap['AppRestartV1']): Promise<void> {
    const server = this.requireServer();
    await withSocketPublication(server, () =>
      server.sockets.adapter.broadcast(
        { type: 2, nsp: server.sockets.name, data: [event, ...data] },
        { rooms: new Set(), except: new Set(), flags: {} },
      ),
    );
  }

  async serverSendAndFlush(event: 'AppRestart', ...args: ArgsOf<'AppRestart'>): Promise<void> {
    const server = this.requireServer();
    await withSocketPublication(server, () => {
      server.serverSideEmit(event, ...args);
    });
  }

  async acknowledgeRestart(ack?: (ok: 'ok') => void): Promise<void> {
    if (ack) {
      await withSocketPublication(this.requireServer(), () => ack('ok'));
    }
  }

  async awaitConfigUpdate(update: ArgsOf<'ConfigUpdate'>[0]): Promise<void> {
    const server = this.requireServer();
    await withSocketConfigUpdate(server, async (expectedWorkers, publisherWorkerId) => {
      const publication: ConfigPublicationEnvelope = {
        kind: CONFIG_RECONCILIATION_KIND,
        publicationId: randomUUID(),
        publisherWorkerId,
      };
      const acknowledgements: ConfigReconciliationAck[] = await server.serverSideEmitWithAck(
        'ConfigUpdate',
        update,
        publication,
      );

      const confirmedWorkers = new Set<string>();
      for (const ack of acknowledgements) {
        const matchesPublication =
          ack?.kind === publication.kind &&
          ack.publicationId === publication.publicationId &&
          ack.publisherWorkerId === publisherWorkerId &&
          typeof ack.workerId === 'string' &&
          ack.result === 'ok';
        if (!matchesPublication) {
          throw new Error('One or more websocket workers failed configuration reconciliation');
        }
        confirmedWorkers.add(ack.workerId);
      }

      if (expectedWorkers.some((workerId) => !confirmedWorkers.has(workerId))) {
        throw new Error('One or more websocket workers failed configuration reconciliation');
      }
    });
  }

  serverSend<T extends ServerEvents>(event: T, ...args: ArgsOf<T>): void {
    this.logger.debug(`Server event: ${event} (send)`);
    this.server?.serverSideEmit(event, ...args);
  }

  setAuthFn(fn: (client: Socket) => Promise<AuthDto>) {
    this.authFn = fn;
  }

  private handleAcknowledgedConfigUpdate(rawArgs: ArgsOf<any>) {
    const ack = rawArgs.pop() as (result: ConfigReconciliationAck) => void;
    const publication = rawArgs.pop();

    const reconcile = async () => {
      if (!isValidPublicationEnvelope(publication)) {
        throw new Error('Configuration publication identity is unavailable');
      }

      const sendAck = (result: 'ok' | 'error') =>
        withSocketPublication(this.requireServer(), (workerId) => ack({ ...publication, workerId, result }));

      try {
        await this.eventRepository.onEvent({ name: 'ConfigUpdate', args: rawArgs, server: true });
      } catch (error) {
        await sendAck('error');
        throw error;
      }

      await sendAck('ok');
    };

    handlePromiseError(reconcile(), this.logger);
  }

  private requireServer(): Server {
    if (!this.server) {
      throw new Error('Websocket server is unavailable for restart publication');
    }
    return this.server;
  }

  private async authenticate(client: Socket) {
    if (!this.authFn) {
      throw new Error('Auth function not set');
    }

    return this.authFn(client);
  }
}
