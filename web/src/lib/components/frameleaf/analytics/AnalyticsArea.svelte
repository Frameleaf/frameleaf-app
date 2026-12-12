<script lang="ts">
  /**
   * The command center's Library analytics area (FL-79): where the template mounts
   * `SettingsAnalytics.jsx`. It reads the scope and range from the address (`?scope=`, `?range=`)
   * and asks the server for that report, so a link to one account or library opens it directly and
   * switching areas never reloads the settings forms.
   */
  import { page } from '$app/state';
  import LibraryAnalytics from '$lib/components/frameleaf/analytics/LibraryAnalytics.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import Skeleton from '$lib/components/frameleaf/Skeleton.svelte';
  import {
    AnalyticsRange,
    getAnalyticsReport,
    getAnalyticsScopes,
    type AnalyticsReportResponseDto,
    type AnalyticsScopeOptionDto,
  } from '@frameleaf/sdk';
  import { untrack } from 'svelte';
  import { t } from 'svelte-i18n';

  let { initialScopes }: { initialScopes?: AnalyticsScopeOptionDto[] } = $props();

  const range = $derived(
    page.url.searchParams.get('range') === AnalyticsRange.$90Days ? AnalyticsRange.$90Days : AnalyticsRange.Year,
  );
  const requested = $derived(page.url.searchParams.get('scope') ?? 'all');

  let scopes = $state<AnalyticsScopeOptionDto[]>();
  let report = $state<AnalyticsReportResponseDto>();
  let failed = $state(false);
  /** True while a changed scope or range is read; the last report stays, dimmed and inert, until it lands. */
  let loading = $state(true);
  /** True between the fast summary landing on initial open and the full insights/breakdowns arriving. */
  let loadingDetails = $state(false);
  let attempt = $state(0);

  $effect(() => {
    const wanted = { scope: requested, range };
    void attempt;
    let cancelled = false;
    const hadReport = untrack(() => !!report);
    loading = true;
    loadingDetails = false;
    failed = false;
    void (async () => {
      try {
        let scope = 'all';
        if (wanted.scope !== 'all') {
          // Read untracked: storing the scopes must not re-run this effect and request the report twice.
          const known = untrack(() => scopes ?? initialScopes) ?? (scopes = (await getAnalyticsScopes()).scopes);
          if (cancelled) {
            return;
          }
          // An unknown or no-longer-available scope falls back to the whole server.
          scope = known.some((option) => option.value === wanted.scope) ? wanted.scope : 'all';
        }
        if (!hadReport) {
          // Progressive open: show Hero, Storage, Growth, Metadata and Views from the fast summary first
          // (or immediately complete if the server already has the full report cached).
          const summary = await getAnalyticsReport({ scope, range: wanted.range, summaryOnly: true });
          if (cancelled) {
            return;
          }
          report = summary;
          loading = false;
          if (summary.insights) {
            loadingDetails = false;
            return;
          }
          loadingDetails = true;
        }
        const next = await getAnalyticsReport({ scope, range: wanted.range });
        if (!cancelled) {
          report = next;
          loading = false;
          loadingDetails = false;
        }
      } catch {
        if (!cancelled) {
          // Another selection's figures never stand in for the one that could not be read.
          report = undefined;
          failed = true;
          loading = false;
          loadingDetails = false;
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  });
</script>

{#if report}
  <!--
    The figures update in place: while the next report is read the last one is dimmed and cannot be
    used (its export would be the previous selection's), then the new values swap in so the rings
    and counts animate between them (design review finding 69).
  -->
  <div class="report" class:busy={loading} aria-busy={loading} inert={loading}>
    <LibraryAnalytics {report} {loadingDetails} />
  </div>
  {#if loading}<p class="sr-only" role="status">{$t('frameleaf_analytics_loading')}</p>{/if}
{:else if failed}
  <InlineError message={$t('frameleaf_analytics_load_failed')} onRetry={() => attempt++} />
{:else}
  <div class="loading" role="status" aria-busy="true">
    <span class="sr-only">{$t('frameleaf_analytics_loading')}</span>
    <Skeleton variant="text" lines={2} width="18rem" />
    <Skeleton variant="block" height="11rem" />
    <Skeleton variant="block" height="18rem" />
  </div>
{/if}

<style>
  .report {
    transition: opacity var(--fl-motion) var(--fl-ease);
  }
  .report.busy {
    opacity: 0.6;
  }
  .loading {
    display: grid;
    gap: var(--fl-space-5);
    padding: var(--fl-space-2) 0;
  }
</style>
