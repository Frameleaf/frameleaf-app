import {
  NotificationLevel,
  NotificationType,
  type HouseholdInboundShareDto,
  type NotificationDto,
  type SharedSpacePreviewResponseDto,
  type WorkflowApprovalResponseDto,
} from '@frameleaf/sdk';
import { approvalGroups, type ApprovalGroup } from '$lib/frameleaf/automations';
import { householdInviteShareId } from '$lib/frameleaf/linked-households';
import { notificationKind, type NotificationKind } from '$lib/frameleaf/notification-kind';
import { notificationPayload } from '$lib/frameleaf/notification-open';

/**
 * The bell in Frameleaf 2.0 (FL-2491): one list for everything that has something to tell you. What waits for an
 * answer (an invitation, an automation that asks first, a backup that did not finish) comes first and stays until it
 * is answered or put away: reading it is not enough.
 */
export type BellItem = {
  id: string;
  kind: NotificationKind | 'approval';
  /** Waits for an answer. */
  needs: boolean;
  read: boolean;
  at: string;
  /** What it was made from; an automation's photos have no notification of their own. */
  notification?: NotificationDto;
  space?: SharedSpacePreviewResponseDto;
  household?: HouseholdInboundShareDto;
  approval?: ApprovalGroup;
};

export type BellSources = {
  notifications: readonly NotificationDto[];
  spaces: readonly SharedSpacePreviewResponseDto[];
  households: readonly HouseholdInboundShareDto[];
  approvals: WorkflowApprovalResponseDto[];
};

const factsOf = ({ data }: NotificationDto) => {
  try {
    return notificationPayload(data) ?? {};
  } catch {
    return {};
  }
};

const TONES: Partial<Record<NotificationLevel, 'warning' | 'danger'>> = {
  [NotificationLevel.Warning]: 'warning',
  [NotificationLevel.Error]: 'danger',
};
export const bellTone = ({ notification }: BellItem) => notification && TONES[notification.level];

export const bellItems = ({ notifications, spaces, households, approvals }: BellSources): BellItem[] => {
  const groups = approvalGroups(approvals, []);
  const asking = new Set<unknown>(groups.map(({ id }) => id));
  const items = notifications.flatMap((notification): BellItem[] => {
    const facts = factsOf(notification);
    // "X is asking first" is the row with its answers instead.
    if (facts.kind === 'automation' && asking.has(facts.workflowId)) {
      return [];
    }
    const shareId = householdInviteShareId(notification.data);
    const household = households.find(({ id, state }) => id === shareId && state === 'invited');
    const space =
      notification.type === NotificationType.AlbumInvite
        ? spaces.find(({ id, accepted }) => id === facts.albumId && !accepted)
        : undefined;
    return [
      {
        id: notification.id,
        kind: notificationKind(notification),
        // The server takes a failed backup's notice away once one succeeds.
        needs: !!household || !!space || notification.type === NotificationType.BackupFailed,
        read: !!notification.readAt,
        at: notification.createdAt,
        notification,
        household,
        space,
      },
    ];
  });
  for (const approval of groups) {
    const at = approval.requests.map(({ askedAt }) => askedAt).sort()[0];
    items.push({ id: `approval:${approval.id}`, kind: 'approval', needs: true, read: false, at, approval });
  }
  return items.sort((a, b) => b.at.localeCompare(a.at));
};

const PEOPLE: ReadonlySet<BellItem['kind']> = new Set(['invitation', 'photos', 'share', 'mention', 'reply']);
const isPeople = (item: BellItem) =>
  PEOPLE.has(item.kind) || !!item.household || !!item.notification?.from || isLegacy(item);
const isLegacy = ({ notification }: BellItem) =>
  !!notification && String(factsOf(notification).kind ?? '').startsWith('legacy-');

/** The number on the bell: anything new, and anything still waiting for an answer. */
export const bellCount = (items: readonly BellItem[]) => items.filter(({ needs, read }) => needs || !read).length;

export const BELL_SHOWS = ['all', 'people', 'server'] as const;
export type BellShow = (typeof BELL_SHOWS)[number];
/** Advanced can show only what is about people, or only the server. */
export const bellShown = (items: readonly BellItem[], show: BellShow) =>
  items.filter((item) => show === 'all' || isPeople(item) === (show === 'people'));

export const bellParts = (items: readonly BellItem[]) =>
  [
    { id: 'needs' as const, items: items.filter(({ needs }) => needs) },
    { id: 'new' as const, items: items.filter(({ needs, read }) => !needs && !read) },
    { id: 'earlier' as const, items: items.filter(({ needs, read }) => !needs && read) },
  ].filter((part) => part.items.length > 0);
