import {
  MaintenanceAction,
  type AlbumUserRole,
  type AssetResponseDto,
  type MaintenanceStatusResponseDto,
  type NotificationDto,
  type ReleaseEventV1,
  type ServerVersionResponseDto,
  type SyncAssetEditV1,
  type SyncAssetV2,
} from '@frameleaf/sdk';
import { io, type Socket } from 'socket.io-client';
import { get, writable } from 'svelte/store';
import { page } from '$app/state';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { Route } from '$lib/route';
import { maintenanceStore } from '$lib/stores/maintenance.store';
import { notificationManager } from '$lib/stores/notification-manager.svelte';
import { withBase } from '$lib/utils/base-path';
import { createEventEmitter } from '$lib/utils/eventemitter';

/** Notification payload for a completed local asset effect batch. */
export interface AssetLocalEffectsV1 {
  streamEpoch: string;
  sequence: string;
  effectId: string;
  assetIds: string[];
  revokedOperationIds: string[];
}

interface AppRestartEvent {
  isMaintenanceMode: boolean;
}

export interface Events {
  AssetLocalEffectsV1: (data: AssetLocalEffectsV1) => void;
  StudioProjectInvalidatedV1: (data: { projectId: string | null }) => void;
  on_upload_success: (asset: AssetResponseDto) => void;
  on_user_delete: (id: string) => void;
  on_asset_delete: (assetId: string) => void;
  on_asset_trash: (assetIds: string[]) => void;
  on_asset_update: (asset: AssetResponseDto) => void;
  on_asset_hidden: (assetId: string) => void;
  AssetHdrReadyV1: (assetId: string) => void;
  on_asset_restore: (assetIds: string[]) => void;
  on_asset_stack_update: (assetIds: string[]) => void;
  on_person_thumbnail: (personId: string) => void;
  on_album_update: (albumId: string) => void;
  on_server_version: (serverVersion: ServerVersionResponseDto) => void;
  on_config_update: () => void;
  on_new_release: (event: ReleaseEventV1) => void;
  on_session_delete: (sessionId: string) => void;
  on_session_lock: () => void;
  on_notification: (notification: NotificationDto) => void;
  on_photography_booking: (bookingId: string) => void;
  on_media_operation_update: (id: string) => void;
  on_queue_progress: () => void;
  on_speech_index_change: () => void;
  on_frameleaf_cloud: (event: { topic: 'link' | 'license' | 'account' }) => void;
  on_user_preferences_update: () => void;
  AppRestartV1: (event: AppRestartEvent, acknowledge?: (ok: 'ok') => void) => void;
  MaintenanceStatusV1: (event: MaintenanceStatusResponseDto) => void;
  AssetEditReadyV2: (data: { asset: SyncAssetV2; edit: SyncAssetEditV1[] }) => void;
  VideoEditVersionFailedV1: (data: { assetId: string; versionId: string | null }) => void;
  AlbumUserUpdateV1: (data: { albumId: string; userId: string; role: AlbumUserRole | null }) => void;
  PartnerRevokeV1: (data: { sharedById: string; sharedWithId: string }) => void;
}

const socket: Socket<Events> = io({
  path: withBase('/api/socket.io'),
  transports: ['websocket'],
  reconnection: true,
  forceNew: true,
  autoConnect: false,
});

export const websocketStore = {
  connected: writable<boolean>(false),
  serverVersion: writable<ServerVersionResponseDto>(),
  serverRestarting: writable<AppRestartEvent | undefined>(undefined),
};

export const websocketEvents = createEventEmitter(socket);

function bindSocketEvents(client: Socket<Events>): void {
  client.on('connect', () => {
    eventManager.emit('WebsocketConnect');
    websocketStore.connected.set(true);
  });

  client.on('disconnect', () => {
    websocketStore.connected.set(false);
    eventManager.emit('WebsocketDisconnect');
  });

  client.on('connect_error', (error) => {
    console.log('Websocket Connect Error', error);
  });

  client.on('on_server_version', (version) => {
    websocketStore.serverVersion.set(version);
  });

  client.on('AppRestartV1', (mode, acknowledge) => {
    websocketStore.serverRestarting.set(mode);
    acknowledge?.('ok');
  });

  client.on('MaintenanceStatusV1', (status) => {
    maintenanceStore.status.set(status);
    if (status.action === MaintenanceAction.End) {
      websocketStore.serverRestarting.set({ isMaintenanceMode: false });
    }
  });

  client.on('on_new_release', (event) => eventManager.emit('ReleaseEvent', event));
  client.on('on_session_delete', () => eventManager.emit('SessionDelete'));
  client.on('on_session_lock', () => eventManager.emit('SessionLockedRemote'));
  client.on('on_user_delete', (id) => eventManager.emit('UserAdminDeleted', { id }));
  client.on('on_asset_delete', (assetId) => eventManager.emit('AssetsDelete', [assetId]));
  client.on('on_asset_trash', (assetIds) => eventManager.emit('AssetsDelete', assetIds));
  client.on('on_asset_update', (asset) => eventManager.emit('AssetRemoteUpdate', asset));
  client.on('AssetHdrReadyV1', (assetId) => eventManager.emit('AssetHdrReady', assetId));
  client.on('on_person_thumbnail', (id) => eventManager.emit('PersonThumbnailReady', { id }));
  client.on('on_album_update', (id) => eventManager.emit('AlbumRemoteUpdate', { id }));
  client.on('on_notification', () => void notificationManager.refresh());
  client.on('on_media_operation_update', (id) => eventManager.emit('MediaOperationUpdate', { id }));
  client.on('on_queue_progress', () => eventManager.emit('QueueProgress'));
  client.on('on_speech_index_change', () => eventManager.emit('SpeechIndexChange'));
  client.on('on_frameleaf_cloud', (event) => eventManager.emit('FrameleafCloudUpdate', event));
  client.on('on_user_preferences_update', () => void authManager.refreshPreferences());
  client.on('PartnerRevokeV1', (data) => eventManager.emit('PartnerRevoke', data));
  client.on('AlbumUserUpdateV1', ({ albumId, userId, role }) => {
    if (role) {
      eventManager.emit('AlbumUserUpdate', { albumId, userId, role });
    } else {
      eventManager.emit('AlbumUserDelete', { albumId, userId });
    }
  });
}

// eslint-disable-next-line unicorn/no-top-level-side-effects
bindSocketEvents(socket);

export function openWebsocketConnection(): void {
  try {
    const canConnect =
      authManager.authenticated ||
      Boolean(get(websocketStore.serverRestarting)) ||
      page.url.pathname.startsWith(Route.maintenanceMode());

    if (canConnect) {
      socket.connect();
    }
  } catch (error) {
    console.log('Cannot connect to websocket', error);
  }
}

export function closeWebsocketConnection(): void {
  socket.disconnect();
}
