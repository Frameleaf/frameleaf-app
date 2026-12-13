<script lang="ts">
  import { lastViewedLabel } from '$lib/frameleaf/shared-link-badges';
  import type { SharedLinkResponseDto } from '@frameleaf/sdk';
  import { locale, t } from 'svelte-i18n';

  /**
   * FL-915: what a link's owner sees about its use: views, downloads and the last visit, not counting
   * their own (the design's `LinkStats`, SharedLinkForm.jsx). A card on the Shared links page shows the
   * three figures (`compact`); the edit form adds the line saying whose visits are left out. Nothing is
   * shown for a link that carries no figures, as one read by its visitors.
   */
  let {
    link,
    compact = false,
  }: {
    link: Pick<SharedLinkResponseDto, 'stats' | 'allowDownload'>;
    /** On a card: the three figures alone, without the line about whose visits are left out. */
    compact?: boolean;
  } = $props();

  const stats = $derived(link.stats);
  const count = (value: number) => value.toLocaleString($locale ?? undefined);
</script>

{#if stats}
  <div class="sl-stats">
    <dl>
      <div>
        <dt>{$t('frameleaf_sharing.stats_views')}</dt>
        <dd data-testid="link-views">{count(stats.viewCount)}</dd>
      </div>
      <div>
        <dt>{$t('frameleaf_sharing.stats_downloads')}</dt>
        <!-- A link that never allowed a download says so; one that did keeps its count after downloads are turned off. -->
        <dd data-testid="link-downloads">
          {link.allowDownload || stats.downloadCount > 0
            ? count(stats.downloadCount)
            : $t('frameleaf_sharing.stats_downloads_off')}
        </dd>
      </div>
      <div>
        <dt>{$t('frameleaf_sharing.stats_last_viewed')}</dt>
        <dd data-testid="link-last-viewed">
          {stats.lastViewedAt
            ? lastViewedLabel(stats.lastViewedAt, Date.now(), $locale ?? undefined)
            : $t('frameleaf_sharing.stats_not_viewed')}
        </dd>
      </div>
    </dl>
    {#if !compact}<small>{$t('frameleaf_sharing.stats_own_visits')}</small>{/if}
  </div>
{/if}

<style>
  /* Ported from the design's quick-wins.css (.sl-stats). */
  .sl-stats {
    display: grid;
    gap: var(--fl-space-2);
    margin: var(--fl-space-3) 0 0;
  }
  dl {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, auto));
    justify-content: start;
    gap: var(--fl-space-2) var(--fl-space-6);
    margin: 0;
  }
  dl > div {
    display: grid;
    gap: var(--fl-space-half);
    min-width: 0;
  }
  dt {
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
  }
  dd {
    margin: 0;
    font-size: var(--fl-font-small);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  small {
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
  }
</style>
