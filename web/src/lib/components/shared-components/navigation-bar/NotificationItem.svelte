<script lang="ts">
  import { notificationIcon } from '$lib/frameleaf/notification-kind';
  import { NotificationLevel, type NotificationDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { DateTime } from 'luxon';
  import { locale, t } from 'svelte-i18n';

  interface Props {
    notification: NotificationDto;
    onclick: (notification: NotificationDto) => void;
  }

  const { notification, onclick }: Props = $props();

  const LEVEL_TONE: Partial<Record<NotificationLevel, 'tone-danger' | 'tone-warning' | 'tone-success' | 'tone-info'>> =
    {
      [NotificationLevel.Error]: 'tone-danger',
      [NotificationLevel.Warning]: 'tone-warning',
      [NotificationLevel.Success]: 'tone-success',
    };

  const toneClass = $derived(LEVEL_TONE[notification.level] ?? 'tone-info');
  const isUnread = $derived(!notification.readAt);

  const relativeTimestamp = $derived.by(() => {
    const raw = notification.createdAt;
    try {
      const parsed = DateTime.fromISO(raw);
      if (!parsed.isValid) {
        return raw;
      }
      return parsed.setLocale($locale ?? 'en').toRelative() || raw;
    } catch (error) {
      console.error('Error formatting relative time:', error);
      return raw;
    }
  });
</script>

<button
  type="button"
  class={['fl-notif-item', isUnread && 'unread']}
  onclick={() => onclick(notification)}
  title={notification.createdAt}
>
  {#if isUnread}
    <span class="fl-notif-dot" aria-hidden="true"></span>
  {/if}
  <span class={['fl-notif-icon', toneClass]} aria-hidden="true">
    <Icon icon={notificationIcon(notification)} size="18" />
  </span>
  <span class="fl-notif-text">
    <strong>
      {notification.title}
      {#if isUnread}
        <span class="fl-sr-only">, {$t('frameleaf_notifications_unread')}</span>
      {/if}
    </strong>
    {#if notification.description}
      <span>{notification.description}</span>
    {/if}
  </span>
  <time datetime={notification.createdAt}>{relativeTimestamp}</time>
</button>

<style>
  .fl-notif-item {
    position: relative;
    display: grid;
    grid-template-columns: 34px minmax(0, 1fr) auto;
    align-items: start;
    gap: 0.25rem 0.75rem;
    width: 100%;
    min-height: 44px;
    padding: 0.625rem;
    border-radius: var(--fl-radius-control);
    color: inherit;
    text-align: start;
  }
  .fl-notif-item:hover,
  .fl-notif-item:focus-visible {
    background: var(--fl-raised);
  }
  .fl-notif-icon {
    display: grid;
    place-items: center;
    width: 34px;
    height: 34px;
    border-radius: 10px;
    background: var(--fl-raised);
    color: var(--fl-muted);
  }
  .fl-notif-item:hover .fl-notif-icon {
    background: var(--fl-panel);
  }
  .fl-notif-icon.tone-info {
    color: var(--fl-blue);
  }
  .fl-notif-icon.tone-success {
    color: var(--fl-teal);
  }
  .fl-notif-icon.tone-warning {
    color: var(--fl-warning);
  }
  .fl-notif-icon.tone-danger {
    color: var(--fl-danger);
  }
  .fl-notif-text {
    display: grid;
    gap: var(--fl-space-half);
    min-width: 0;
  }
  .fl-notif-text strong {
    font-weight: 500;
    color: var(--fl-muted);
  }
  .fl-notif-item.unread .fl-notif-text strong {
    font-weight: 600;
    color: var(--fl-text);
  }
  .fl-notif-text > span {
    overflow-wrap: anywhere;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  time {
    padding-top: var(--fl-space-half);
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
    white-space: nowrap;
  }
  .fl-notif-dot {
    position: absolute;
    top: 50%;
    left: 2px;
    width: 6px;
    height: 6px;
    margin-top: -3px; /* fl-tokens-allow: half the 6px dot, to centre it */
    border-radius: 50%;
    background: var(--fl-accent);
  }
  .fl-sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px; /* fl-tokens-allow: hairline under the 2px step */
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
    border: 0;
  }
</style>
