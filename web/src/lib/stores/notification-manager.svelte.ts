import {
  deleteNotification,
  getNotifications,
  updateNotification,
  updateNotifications,
  type NotificationDto,
} from '@frameleaf/sdk';
import { t } from 'svelte-i18n';
import { get } from 'svelte/store';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { handleError } from '$lib/utils/handle-error';

/**
 * Account-scoped reactive store for unread notifications.
 * Coordinates concurrent reads and optimistic writes so stale reads never resurrect
 * dismissed/read items and account switches retire in-flight requests cleanly.
 */
class NotificationManager {
  notifications = $state<NotificationDto[]>([]);
  #activeRefresh: AbortController | undefined;
  #pendingWrites = new Set<Promise<void>>();
  #accountEpoch = 0;
  #activeUserId: string | undefined;
  #loadedOnce = false;

  constructor() {
    eventManager.on({
      AuthLogin: ({ userId }) => {
        this.clear();
        this.#activeUserId = userId;
        return this.refresh();
      },
      AuthLogout: () => {
        this.clear();
      },
      WebsocketConnect: () => {
        if (this.#loadedOnce) {
          void this.refresh();
        }
      },
      AuthUserLoaded: ({ id }) => {
        if (id === this.#activeUserId) {
          return;
        }
        this.clear();
        this.#activeUserId = id;
      },
    });
  }

  /** Fetches notifications once per account; subsequent updates arrive over the websocket. */
  load(): Promise<void> {
    return this.#loadedOnce ? Promise.resolve() : this.refresh();
  }

  /** Cancels any previous read, waits for in-flight writes to settle, and loads unread notifications. */
  async refresh(): Promise<void> {
    this.#loadedOnce = true;
    this.#abortActiveRefresh();

    const controller = new AbortController();
    this.#activeRefresh = controller;

    try {
      if (this.#pendingWrites.size > 0) {
        await Promise.all(this.#pendingWrites);
        if (this.#activeRefresh !== controller) {
          return;
        }
      }

      const unread = await getNotifications({ unread: true }, { signal: controller.signal });
      if (this.#activeRefresh === controller) {
        this.notifications = unread;
      }
    } catch (error) {
      if (this.#activeRefresh === controller) {
        this.#loadedOnce = false;
        handleError(error, get(t)('errors.failed_to_load_notifications'));
      }
    } finally {
      if (this.#activeRefresh === controller) {
        this.#activeRefresh = undefined;
      }
    }
  }

  markAsRead = async (id: string): Promise<void> => {
    const finishWrite = this.#beginMutation();
    this.notifications = this.notifications.filter((item) => item.id !== id);
    try {
      await updateNotification({
        id,
        notificationUpdateDto: { readAt: new Date().toISOString() },
      });
    } finally {
      finishWrite();
    }
  };

  markAllAsRead = async (): Promise<void> => {
    const finishWrite = this.#beginMutation();
    const ids = this.notifications.map((item) => item.id);
    this.notifications = [];
    try {
      await updateNotifications({
        notificationUpdateAllDto: { ids, readAt: new Date().toISOString() },
      });
    } finally {
      finishWrite();
    }
  };

  dismiss = async (id: string): Promise<void> => {
    const originalIndex = this.notifications.findIndex((item) => item.id === id);
    if (originalIndex === -1) {
      return;
    }

    const finishWrite = this.#beginMutation();
    const mutationEpoch = this.#accountEpoch;
    const removed = this.notifications[originalIndex];
    this.notifications = this.notifications.filter((item) => item.id !== id);

    try {
      await deleteNotification({ id });
    } catch (error) {
      if (mutationEpoch === this.#accountEpoch && this.notifications.every((item) => item.id !== id)) {
        const restored = [...this.notifications];
        restored.splice(Math.min(originalIndex, restored.length), 0, removed);
        this.notifications = restored;
      }
      throw error;
    } finally {
      finishWrite();
    }
  };

  clear = (): void => {
    this.#abortActiveRefresh();
    this.#accountEpoch += 1;
    this.#activeUserId = undefined;
    this.#pendingWrites.clear();
    this.#loadedOnce = false;
    this.notifications = [];
  };

  #abortActiveRefresh(): void {
    const active = this.#activeRefresh;
    this.#activeRefresh = undefined;
    active?.abort();
  }

  #beginMutation(): () => void {
    const interruptedRefresh = this.#activeRefresh !== undefined;
    const mutationEpoch = this.#accountEpoch;
    this.#abortActiveRefresh();

    let resolveWrite!: () => void;
    const writeBarrier = new Promise<void>((resolve) => {
      resolveWrite = resolve;
    });
    this.#pendingWrites.add(writeBarrier);

    return () => {
      this.#pendingWrites.delete(writeBarrier);
      resolveWrite();
      if (interruptedRefresh && mutationEpoch === this.#accountEpoch && this.#activeRefresh === undefined) {
        void this.refresh();
      }
    };
  }
}

export const notificationManager = new NotificationManager();
