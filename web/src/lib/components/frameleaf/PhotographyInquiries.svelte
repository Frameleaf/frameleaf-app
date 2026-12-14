<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import { formatDate, formatDateTime } from '$lib/frameleaf/date-format';
  import { siteRequest, type SiteInquiry } from '$lib/frameleaf/photography/workflow-api';
  import { locale } from '$lib/stores/preferences.store';
  import { websocketEvents } from '$lib/stores/websocket';
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertCircleOutline, mdiClockOutline, mdiMessageTextOutline } from '@mdi/js';
  import { onDestroy, onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  /**
   * FL-2116: Clients › Inquiries, laid out as Bookings is. Messages from the studio website and requests for a gallery
   * link, newest first; the bell and the email open this page. A new one arrives with its notification.
   */
  let inquiries = $state<SiteInquiry[]>();
  let failed = $state(false);
  let generation = 0;

  async function load() {
    const request = ++generation;
    try {
      const answer = await siteRequest();
      if (request === generation) {
        inquiries = answer.inquiries;
        failed = false;
      }
    } catch {
      if (request === generation) {
        failed = !inquiries;
      }
    }
  }

  const about = (item: SiteInquiry) =>
    [
      item.type,
      item.date &&
        formatDate(new Date(`${item.date}T12:00:00`), { month: 'short', day: 'numeric', year: 'numeric' }, $locale),
    ]
      .filter(Boolean)
      .join(' · ');

  let unsubscribe: (() => void) | undefined;
  onMount(() => {
    void load();
    unsubscribe = websocketEvents.on('on_notification', () => void load());
  });
  onDestroy(() => {
    unsubscribe?.();
    generation++;
  });
</script>

<div class="inquiries">
  {#if failed}
    <div class="status" role="alert">
      <Icon icon={mdiAlertCircleOutline} size="1.5rem" aria-hidden={true} />
      <h2>{$t('frameleaf_clients_inquiries_load_failed')}</h2>
      <p>{$t('frameleaf_clients_payments_try_again_later')}</p>
      <Button onclick={load}>{$t('frameleaf_clients_payments_try_again')}</Button>
    </div>
  {:else if !inquiries}
    <div class="status" role="status">
      <Icon icon={mdiClockOutline} size="1.5rem" aria-hidden={true} />
      <h2>{$t('frameleaf_clients_inquiries_loading')}</h2>
    </div>
  {:else if inquiries.length === 0}
    <div class="status" role="status">
      <Icon icon={mdiMessageTextOutline} size="1.5rem" aria-hidden={true} />
      <h2>{$t('frameleaf_clients_inquiries_none_title')}</h2>
      <p>{$t('frameleaf_studio_site_inquiries_empty')}</p>
    </div>
  {:else}
    <ul class="list">
      {#each inquiries as item (item.id)}
        <li>
          <div class="who">
            {#if item.kind === 'gallery-link'}
              <strong>{$t('frameleaf_studio_site_gallery_link_request')}</strong>
            {:else}
              <strong>{item.name || item.email}</strong>
              {#if about(item)}<small>{about(item)}</small>{/if}
            {/if}
          </div>
          <time datetime={item.createdAt}
            >{formatDateTime(new Date(item.createdAt), { dateStyle: 'medium', timeStyle: 'short' }, $locale)}</time
          >
          <a href={`mailto:${item.email}`}>{item.email}</a>
          <p>
            {item.kind === 'gallery-link' ? $t('frameleaf_clients_inquiries_gallery_link_hint') : item.message}
          </p>
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .inquiries {
    max-width: 51.25rem;
    margin: 0.75rem auto;
    padding: 1.5rem;
  }
  .status,
  .list {
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .status {
    min-height: 11rem;
    display: grid;
    align-content: center;
    justify-items: start;
    gap: 0.5rem;
    padding: clamp(1.125rem, 5vw, 2rem);
  }
  .status > :global(svg) {
    color: var(--fl-accent);
  }
  h2 {
    margin: 0;
  }
  .status p {
    margin: 0 0 0.5rem;
    color: var(--fl-muted);
  }
  .list {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .list > li {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 0.25rem 1rem;
    padding: 1rem 1.125rem;
  }
  .list > li + li {
    border-top: 1px solid var(--fl-border);
  }
  .who {
    display: grid;
    gap: 0.125rem;
    overflow-wrap: anywhere;
  }
  small,
  time {
    color: var(--fl-muted);
    font-size: 0.8125rem;
  }
  .list a {
    grid-column: 1 / -1;
    justify-self: start;
    color: var(--fl-accent);
    overflow-wrap: anywhere;
  }
  .list p {
    grid-column: 1 / -1;
    margin: 0.25rem 0 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  @media (max-width: 35rem) {
    .inquiries {
      padding: 1rem;
    }
    .list > li {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
