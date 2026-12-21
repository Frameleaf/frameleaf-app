import { NotificationLevel, NotificationType } from 'src/enum.js';

function createAlbumInviteNotification() {
  return {
    id: 'notification-album-event',
    type: NotificationType.AlbumInvite,
    level: NotificationLevel.Success,
    title: 'Album Invitation',
    description: 'You have been invited to a shared album',
    data: { albumId: 'album-id' },
    createdAt: new Date('2024-01-01'),
    readAt: null,
  };
}

export const notificationStub = {
  albumEvent: createAlbumInviteNotification(),
};
