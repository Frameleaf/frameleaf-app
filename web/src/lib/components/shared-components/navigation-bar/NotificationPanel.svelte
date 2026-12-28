<script lang="ts">
  import { goto } from '$app/navigation';
  import { focusTrap } from '$lib/actions/focus-trap';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import HouseholdInvitation from '$lib/components/frameleaf/households/HouseholdInvitation.svelte';
  import NotificationItem from '$lib/components/shared-components/navigation-bar/NotificationItem.svelte';
  import { OpenQueryParam } from '$lib/constants';
  import { householdInviteShareId } from '$lib/frameleaf/linked-households';
  import { motionFlip } from '$lib/frameleaf/motion';
  import { backupPageUrl, commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Route } from '$lib/route';
  import { notificationManager } from '$lib/stores/notification-manager.svelte';
  import { withBase } from '$lib/utils/base-path';
  import { handleError } from '$lib/utils/handle-error';
  import {
    getHouseholdShares,
    NotificationType,
    type HouseholdInboundShareDto,
    type NotificationDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import { mdiBellOutline, mdiClose } from '@mdi/js';
  import { untrack } from 'svelte';
  import { t } from 'svelte-i18n';

  interface Props {
    onClose?: () => void;
    onNavigate?: () => void;
  }

  const { onClose, onNavigate }: Props = $props();

  const headingId = 'fl-notifications-title';
  let panelEl = $state<HTMLElement | undefined>();
  let inboundShares = $state<HouseholdInboundShareDto[]>([]);
  let mounted = true;

  const notifications = $derived(notificationManager.notifications);
  const unreadTotal = $derived(notifications.length);
  const isEmpty = $derived(unreadTotal === 0);

  const pendingInviteKey = $derived(
    notifications
      .map((entry) => householdInviteShareId(entry.data))
      .filter(Boolean)
      .join(','),
  );

  const createOwnershipGuard = () => {
    const isSessionValid = authManager.captureSession();
    return () => mounted && isSessionValid();
  };

  $effect(() => {
    panelEl?.focus();
    return () => {
      mounted = false;
    };
  });

  $effect(() => {
    if (!pendingInviteKey) {
      return;
    }
    void untrack(async () => {
      const stillOwned = createOwnershipGuard();
      try {
        const fetched = (await getHouseholdShares()) ?? [];
        if (stillOwned()) {
          inboundShares = fetched;
        }
      } catch {
        // Leave notifications as standard rows if share lookup fails.
      }
    });
  });

  const parseNotificationPayload = (raw: unknown): Record<string, unknown> | null => {
    if (!raw) {
      return null;
    }
    if (typeof raw === 'string') {
      return JSON.parse(raw) as Record<string, unknown>;
    }
    return typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  };

  const navigateForNotification = async (entry: NotificationDto) => {
    switch (entry.type) {
      case NotificationType.AlbumInvite:
      case NotificationType.AlbumUpdate:
      case NotificationType.AlbumMention:
      case NotificationType.AlbumReply: {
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
        const payload = parseNotificationPayload(entry.data);
        const kind = payload?.kind;
        if (kind === 'immich-import-lost-originals') {
          await goto(Route.missingMediaUtility());
        } else if (typeof kind === 'string' && kind.startsWith('legacy-')) {
          await goto(commandCenterUrl('privacy', 'legacy-contact'));
        }
        break;
      }

      case NotificationType.Custom: {
        const payload = parseNotificationPayload(entry.data);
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

  const markSingleRead = async (id: string) => {
    const stillOwned = createOwnershipGuard();
    try {
      await notificationManager.markAsRead(id);
    } catch (error) {
      if (stillOwned()) {
        handleError(error, $t('errors.failed_to_update_notification_status'));
      }
    }
  };

  const handleMarkAllRead = async () => {
    const stillOwned = createOwnershipGuard();
    try {
      await notificationManager.markAllAsRead();
      if (stillOwned()) {
        toastManager.info($t('marked_all_as_read'));
      }
    } catch (error) {
      if (stillOwned()) {
        handleError(error, $t('errors.failed_to_update_notification_status'));
      }
    }
  };

  const dismissNotification = async (entry: NotificationDto) => {
    const stillOwned = createOwnershipGuard();
    try {
      await notificationManager.dismiss(entry.id);
    } catch (error) {
      if (stillOwned()) {
        handleError(error, $t('errors.frameleaf_notification_dismiss_failed'));
      }
    }
  };

  const findPendingShare = (entry: NotificationDto) => {
    const shareId = householdInviteShareId(entry.data);
    return shareId ? inboundShares.find((item) => item.id === shareId && item.state === 'invited') : undefined;
  };

  const handleHouseholdAnswered = async (entry: NotificationDto, share: HouseholdInboundShareDto) => {
    inboundShares = inboundShares.filter((item) => item.id !== share.id);
    await dismissNotification(entry);
  };

  const handleOpenNotification = async (entry: NotificationDto) => {
    const stillOwned = createOwnershipGuard();
    await markSingleRead(entry.id);
    if (!stillOwned()) {
      return;
    }
    try {
      await navigateForNotification(entry);
      onNavigate?.();
    } catch (error) {
      if (stillOwned()) {
        handleError(error, $t('errors.something_went_wrong'));
      }
    }
  };
</script>

<div
  bind:this={panelEl}
  id="notification-panel"
  class="fl-notif-panel"
  role="dialog"
  aria-labelledby={headingId}
  tabindex="-1"
  use:focusTrap
>
  <header class="fl-notif-head">
    <h2 id={headingId}>{$t('notifications')}</h2>
    {#if !isEmpty}
      <button type="button" class="fl-text-button" onclick={handleMarkAllRead}>{$t('mark_all_as_read')}</button>
    {/if}
    {#if onClose}
      <button type="button" class="fl-icon-button" aria-label={$t('frameleaf_notifications_close')} onclick={onClose}>
        <Icon icon={mdiClose} size="18" aria-hidden="true" />
      </button>
    {/if}
  </header>

  <div class="fl-notif-body">
    {#if isEmpty}
      <EmptyState
        compact
        icon={mdiBellOutline}
        title={$t('frameleaf_notifications_empty')}
        message={$t('frameleaf_notifications_empty_help')}
      />
    {:else}
      <ul class="fl-notif-list">
        {#each notifications as entry (entry.id)}
          {@const pendingShare = findPendingShare(entry)}
          <li animate:motionFlip={{ duration: 400 }}>
            {#if pendingShare}
              <HouseholdInvitation
                share={pendingShare}
                createdAt={entry.createdAt}
                onAnswered={() => handleHouseholdAnswered(entry, pendingShare)}
              />
            {:else}
              <NotificationItem notification={entry} onclick={handleOpenNotification} />
            {/if}
            <button
              type="button"
              class="fl-icon-button fl-notif-dismiss"
              aria-label={$t('frameleaf_notifications_dismiss', { values: { title: entry.title } })}
              title={$t('dismiss')}
              onclick={() => void dismissNotification(entry)}
            >
              <Icon icon={mdiClose} size="14" aria-hidden="true" />
            </button>
          </li>
        {/each}
      </ul>
    {/if}
  </div>

  <footer class="fl-notif-foot">
    {unreadTotal > 0
      ? $t('frameleaf_notifications_unread_count', { values: { count: unreadTotal } })
      : $t('frameleaf_notifications_nothing_unread')}
  </footer>
</div>

<style>
  .fl-notif-panel {
    position: relative;
    display: flex;
    flex-direction: column;
    width: min(400px, calc(100vw - 32px));
    max-height: min(640px, calc(100dvh - 80px));
    background: var(--fl-panel);
    color: var(--fl-text);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    box-shadow: var(--fl-shadow-2);
    font-size: var(--fl-font-size);
    line-height: 1.45;
    transform-origin: top right;
    animation: fl-notif-in var(--fl-motion) var(--fl-ease);
  }
  .fl-notif-panel:focus {
    outline: none;
  }
  @keyframes fl-notif-in {
    from {
      opacity: 0;
      transform: translateY(-6px) scale(0.98);
    }
  }
  @keyframes fl-notif-sheet-in {
    from {
      opacity: 0;
      transform: translateY(24px);
    }
  }
  .fl-notif-foot {
    padding: 0.5rem 1rem;
    border-top: 1px solid var(--fl-border);
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
  }
  .fl-notif-head {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    padding: var(--fl-space-3) var(--fl-space-3) var(--fl-space-3) var(--fl-space-4);
    border-bottom: 1px solid var(--fl-border);
  }
  .fl-notif-head h2 {
    flex: 1;
    margin: 0;
    font-size: 15px;
    font-weight: 600;
  }
  .fl-text-button {
    padding: 0.25rem 0.5rem;
    border-radius: var(--fl-radius-control);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .fl-text-button:hover,
  .fl-text-button:focus-visible {
    color: var(--fl-text);
    background: var(--fl-raised);
  }
  .fl-icon-button {
    display: grid;
    place-items: center;
    width: 34px;
    height: 34px;
    border-radius: var(--fl-radius-control);
    color: var(--fl-muted);
  }
  .fl-icon-button:hover,
  .fl-icon-button:focus-visible {
    background: var(--fl-raised);
    color: var(--fl-text);
  }
  .fl-notif-body {
    --fl-empty-compact-padding: 36px var(--fl-space-6);
    min-height: 0;
    overflow: auto;
    overscroll-behavior: contain;
  }
  .fl-notif-list {
    display: grid;
    gap: var(--fl-space-half);
    margin: 0;
    padding: var(--fl-space-2);
    list-style: none;
  }
  .fl-notif-list li {
    position: relative;
  }
  .fl-notif-dismiss {
    position: absolute;
    right: 6px;
    bottom: 6px;
    width: 26px;
    height: 26px;
    min-width: 26px;
    min-height: 26px;
    opacity: 0;
    transition: opacity var(--fl-motion-fast) var(--fl-ease);
  }
  .fl-notif-list li:is(:hover, :focus-within) .fl-notif-dismiss {
    opacity: 1;
  }
  @media (hover: none) {
    .fl-notif-dismiss {
      opacity: 1;
    }
  }
  @media (max-width: 700px) {
    .fl-notif-panel {
      position: fixed;
      z-index: 40;
      top: auto;
      right: 0;
      bottom: 0;
      left: 0;
      width: auto;
      max-height: 82dvh;
      border-bottom: 0;
      border-radius: 14px 14px 0 0;
      transform-origin: bottom center;
      animation-name: fl-notif-sheet-in;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .fl-notif-panel {
      animation: none;
    }
  }
</style>
