import { NotificationType, type NotificationDto } from '@frameleaf/sdk';
import { goto } from '$app/navigation';
import { OpenQueryParam } from '$lib/constants';
import { backupPageUrl, commandCenterUrl } from '$lib/frameleaf/settings-areas';
import { Route } from '$lib/route';
import { withBase } from '$lib/utils/base-path';

/** A notification's data comes as an object, or as JSON text from older handlers. */
export const notificationPayload = (raw: unknown): Record<string, unknown> | null => {
  if (!raw) {
    return null;
  }
  if (typeof raw === 'string') {
    return JSON.parse(raw) as Record<string, unknown>;
  }
  return typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
};

/** Opens what a notification is about. One with nowhere to go stays put. */
export const openNotification = async (entry: NotificationDto) => {
  switch (entry.type) {
    case NotificationType.AlbumInvite:
    case NotificationType.AlbumUpdate: {
      if (typeof entry.data !== 'string') {
        return;
      }
      const payload = JSON.parse(entry.data) as { albumId?: string; space?: boolean } | null;
      if (!payload?.albumId) {
        break;
      }
      // FL-2320: an invitation to a shared space opens the space, which offers Join while it is unanswered;
      // the album page cannot be read before joining.
      await goto(
        payload.space ? Route.viewSharedSpace({ id: payload.albumId }) : Route.viewAlbum({ id: payload.albumId }),
      );
      break;
    }

    case NotificationType.ItemShare: {
      await goto(`${Route.sharing()}?section=shared-with-you`);
      break;
    }

    case NotificationType.ClusterGroupRequest: {
      await goto(Route.userSettings({ isOpen: OpenQueryParam.SHARING }));
      break;
    }

    case NotificationType.SharedSpaceMention:
    case NotificationType.SharedSpaceReply: {
      if (typeof entry.data !== 'string') {
        return;
      }
      const payload = JSON.parse(entry.data) as { albumId?: string; assetId?: string } | null;
      if (!payload?.albumId) {
        return;
      }
      const destination = payload.assetId
        ? Route.viewSharedSpaceAsset({ spaceId: payload.albumId, assetId: payload.assetId })
        : `${Route.viewSharedSpace({ id: payload.albumId })}?panel=activity`;
      await goto(destination);
      break;
    }

    case NotificationType.BackupFailed: {
      const payload = entry.data && typeof entry.data === 'object' ? (entry.data as { kind?: unknown }) : undefined;
      if (payload?.kind === 'library-snapshot-failed') {
        await goto(backupPageUrl('local'));
      }
      break;
    }

    case NotificationType.SystemMessage: {
      const payload = notificationPayload(entry.data);
      const kind = payload?.kind;
      if (kind === 'immich-import-lost-originals') {
        await goto(Route.missingMediaUtility());
      } else if (typeof kind === 'string' && kind.startsWith('legacy-')) {
        await goto(commandCenterUrl('privacy', 'legacy-contact'));
      }
      break;
    }

    case NotificationType.Custom: {
      const payload = notificationPayload(entry.data);
      const link = payload?.link;
      if (typeof link === 'string' && /^\/(?![/\\])/.test(link)) {
        await goto(withBase(link));
      }
      break;
    }

    default: {
      break;
    }
  }
};
