import {
  deleteNotifications,
  getHouseholdShares,
  getNotifications,
  getSharedSpaceInvitations,
  getWorkflowApprovals,
  NotificationType,
  restoreNotifications,
  updateNotifications,
  type NotificationDto,
} from '@frameleaf/sdk';
import { untrack } from 'svelte';
import { householdInviteShareId } from '$lib/frameleaf/linked-households';
import { bellCount, bellItems, type BellItem, type BellSources } from '$lib/frameleaf/look2-bell';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { notificationManager } from '$lib/stores/notification-manager.svelte';

const EMPTY: BellSources = { notifications: [], spaces: [], households: [], approvals: [] };

/**
 * What the 2.0 bell shows (FL-2491): every notification, read or not, with the invitations and automations still
 * waiting for an answer. `notificationManager` says when the server sent something; a change made here shows at once
 * and is taken back when the server refuses it.
 */
class Look2Bell {
  #sources = $state.raw<BellSources>(EMPTY);
  loaded = $state(false);
  items = $derived(bellItems(this.#sources));
  count = $derived(this.loaded ? bellCount(this.items) : notificationManager.notifications.length);
  /** Changes when something here was written or the account changed: an answer read before that is old. */
  #generation = 0;

  constructor() {
    eventManager.on({ AuthLogout: () => this.clear() });
  }

  clear() {
    this.#generation++;
    this.#sources = EMPTY;
    this.loaded = false;
  }

  /** Reads again whenever the unread list does: at sign-in, after a reconnect and on each notification. */
  watch() {
    $effect(() => {
      void notificationManager.notifications;
      untrack(() => void this.load());
    });
  }

  async load() {
    if (!authManager.authenticated) {
      return;
    }
    const mine = ++this.#generation;
    const isCurrentSession = authManager.captureSession();
    try {
      const notifications = await getNotifications({});
      // Asked for only when something says there is one: most accounts have neither.
      const [spaces, households, approvals] = await Promise.all([
        notifications.some(({ type }) => type === NotificationType.AlbumInvite)
          ? getSharedSpaceInvitations().catch(() => [])
          : [],
        notifications.some(({ data }) => householdInviteShareId(data)) ? getHouseholdShares().catch(() => []) : [],
        getWorkflowApprovals().catch(() => []),
      ]);
      if (mine === this.#generation && isCurrentSession()) {
        this.#sources = { notifications, spaces, households: households ?? [], approvals };
        this.loaded = true;
      }
    } catch {
      // The last list stays; `notificationManager` says when notifications cannot be read.
    }
  }

  /** Changes these notifications now (`null` takes one away) and puts them back as they were if the server refuses. */
  async #write(
    ids: readonly string[],
    change: (item: NotificationDto) => NotificationDto | null,
    send: () => Promise<unknown>,
  ) {
    this.#generation++;
    const mine = (item: NotificationDto) => ids.includes(item.id);
    const before = this.#sources.notifications.filter((item) => mine(item));
    const isCurrentSession = authManager.captureSession();
    this.#sources = {
      ...this.#sources,
      notifications: this.#sources.notifications.flatMap((item) => (mine(item) ? (change(item) ?? []) : [item])),
    };
    try {
      await send();
    } catch (error) {
      if (isCurrentSession()) {
        // reading the list again cannot do this: without a connection it stays as it is here
        const others = this.#sources.notifications.filter((item) => !mine(item));
        this.#sources = { ...this.#sources, notifications: [...others, ...before] };
      }
      throw error;
    } finally {
      await notificationManager.refresh();
    }
  }

  setRead(ids: string[], read: boolean) {
    const readAt = read ? new Date().toISOString() : null;
    return this.#write(
      ids,
      (item) => ({ ...item, readAt: readAt ?? undefined }),
      () => updateNotifications({ notificationUpdateAllDto: { ids, readAt } }),
    );
  }

  dismiss(ids: string[]) {
    return this.#write(
      ids,
      () => null,
      () => deleteNotifications({ notificationDeleteAllDto: { ids } }),
    );
  }

  async restore(ids: string[]) {
    try {
      await restoreNotifications({ notificationRestoreDto: { ids } });
    } finally {
      await notificationManager.refresh();
    }
  }

  /** Answered: the row goes, with the notifications it came as. With only some photos answered, it stays for the rest. */
  async answered(item: BellItem, approvalIds: string[] = []) {
    const approvals = this.#sources.approvals.filter(({ id }) => !approvalIds.includes(id));
    this.#generation++;
    this.#sources = { ...this.#sources, approvals };
    const left = approvals.some(({ workflowId }) => workflowId === item.approval?.id);
    const ids = item.notification ? [item.notification.id] : left ? [] : (item.asked ?? []);
    if (ids.length > 0) {
      await this.dismiss(ids);
    }
  }
}

export const look2Bell = new Look2Bell();
