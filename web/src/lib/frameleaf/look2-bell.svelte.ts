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
import { Turns } from '$lib/frameleaf/turns';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { notificationManager } from '$lib/stores/notification-manager.svelte';

const EMPTY: BellSources = { notifications: [], spaces: [], households: [], approvals: [] };

/** A change on its way to the server; `null` takes the notification away. */
type Change = (item: NotificationDto) => NotificationDto | null;

/**
 * What the 2.0 bell shows (FL-2491): every notification, read or not, with the invitations and automations still
 * waiting for an answer. `notificationManager` says when the server sent something; a change made here is laid over the
 * server's list at once, and lifted off again when the server refuses it, whatever else was changed meanwhile.
 */
class Look2Bell {
  #sources = $state.raw<BellSources>(EMPTY);
  #changes = $state.raw<readonly Change[]>([]);
  loaded = $state(false);
  /** Some of it could not be read the last time, so what is shown may be old. */
  incomplete = $state(false);
  items = $derived.by(() => {
    let { notifications } = this.#sources;
    for (const change of this.#changes) {
      notifications = this.#apply(notifications, change);
    }
    return bellItems({ ...this.#sources, notifications });
  });
  count = $derived(this.loaded ? bellCount(this.items) : notificationManager.notifications.length);
  #turns = new Turns();
  #started = false;

  constructor() {
    eventManager.on({ AuthLogout: () => this.clear() });
  }

  clear() {
    this.#turns.forget();
    this.#started = false;
    this.#sources = EMPTY;
    this.#changes = [];
    this.loaded = false;
    this.incomplete = false;
  }

  /**
   * Reads again whenever the unread list changes once the bell has started loading. Before first open, `count` already
   * uses `notificationManager.notifications.length`, avoiding a duplicate full-notification storm on cold boot.
   */
  watch() {
    $effect(() => {
      void notificationManager.notifications;
      untrack(() => {
        if (this.#started) {
          void this.load();
        }
      });
    });
  }

  async load() {
    if (!authManager.authenticated) {
      return;
    }
    this.#started = true;
    const isNews = this.#turns.take();
    const isCurrentSession = authManager.captureSession();
    let incomplete = false;
    /** What cannot be read stays as it was. */
    const read = <T>(ask: Promise<T>, last: () => T) =>
      ask.catch(() => {
        incomplete = true;
        return last();
      });
    try {
      const notifications = await getNotifications({});
      // Asked for only when something says there is one: most accounts have neither.
      const [spaces, households, approvals] = await Promise.all([
        notifications.some(({ type }) => type === NotificationType.AlbumInvite)
          ? read(getSharedSpaceInvitations(), () => this.#sources.spaces)
          : [],
        notifications.some(({ data }) => householdInviteShareId(data))
          ? read(getHouseholdShares(), () => this.#sources.households)
          : [],
        read(getWorkflowApprovals(), () => this.#sources.approvals),
      ]);
      if (isCurrentSession() && isNews()) {
        this.#sources = { notifications, spaces, households: households ?? [], approvals };
        this.loaded = true;
        this.incomplete = incomplete;
      }
    } catch {
      if (isCurrentSession() && isNews()) {
        this.incomplete = true;
      }
    }
  }

  #apply = (list: readonly NotificationDto[], change: Change) => list.flatMap((item) => change(item) ?? []);

  async #write(ids: readonly string[], change: Change, send: () => Promise<unknown>) {
    const mine: Change = (item) => (ids.includes(item.id) ? change(item) : item);
    this.#changes = [...this.#changes, mine];
    try {
      await send();
      // signing out dropped it, with the list it was for
      if (this.#changes.includes(mine)) {
        this.#sources = { ...this.#sources, notifications: this.#apply(this.#sources.notifications, mine) };
        this.#turns.forget();
      }
    } finally {
      this.#changes = this.#changes.filter((item) => item !== mine);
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
    this.#turns.forget();
    this.#sources = { ...this.#sources, approvals };
    const left = approvals.some(({ workflowId }) => workflowId === item.approval?.id);
    const ids = item.notification ? [item.notification.id] : left ? [] : (item.asked ?? []);
    if (ids.length > 0) {
      await this.dismiss(ids);
    }
  }
}

export const look2Bell = new Look2Bell();
