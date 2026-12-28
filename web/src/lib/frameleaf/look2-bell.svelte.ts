import {
  deleteNotification,
  getHouseholdShares,
  getNotifications,
  getSharedSpaceInvitations,
  getWorkflowApprovals,
  NotificationType,
  restoreNotifications,
  updateNotifications,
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

  /** Shows `next` now, asks the server, and reads the truth back whatever it answered. */
  async #write(next: BellSources, send: () => Promise<unknown>) {
    this.#generation++;
    this.#sources = next;
    try {
      await send();
    } finally {
      await notificationManager.refresh();
    }
  }

  setRead(ids: string[], read: boolean) {
    const readAt = read ? new Date().toISOString() : null;
    const notifications = this.#sources.notifications.map((item) =>
      ids.includes(item.id) ? { ...item, readAt: readAt ?? undefined } : item,
    );
    return this.#write({ ...this.#sources, notifications }, () =>
      updateNotifications({ notificationUpdateAllDto: { ids, readAt } }),
    );
  }

  dismiss(id: string) {
    const notifications = this.#sources.notifications.filter((item) => item.id !== id);
    return this.#write({ ...this.#sources, notifications }, () => deleteNotification({ id }));
  }

  restore(id: string) {
    return this.#write(this.#sources, () => restoreNotifications({ notificationRestoreDto: { ids: [id] } }));
  }

  /** Answered: the row goes, with the notification it came as. */
  async answered(item: BellItem, approvalIds: string[] = []) {
    if (item.notification) {
      await this.dismiss(item.notification.id);
      return;
    }
    this.#generation++;
    this.#sources = {
      ...this.#sources,
      approvals: this.#sources.approvals.filter(({ id }) => !approvalIds.includes(id)),
    };
  }
}

export const look2Bell = new Look2Bell();
