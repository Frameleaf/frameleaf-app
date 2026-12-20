<script lang="ts">
  import { getAllLibraries, MediaOperationStatus, scanLibrary, type LibraryResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiFolderAlertOutline,
    mdiFolderOutline,
    mdiFolderPlusOutline,
    mdiFolderSyncOutline,
    mdiPlus,
  } from '@mdi/js';
  import { DateTime } from 'luxon';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Said from '$lib/components/frameleaf/settings/kit/Said.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import SettingActions from '$lib/components/frameleaf/settings/SettingActions.svelte';
  import { checkFound, DEFAULT_EXCLUSION_PATTERNS, libraryKey } from '$lib/frameleaf/libraries';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { requireSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';

  const FAILED_SCAN_STATES = new Set<MediaOperationStatus>([
    MediaOperationStatus.Failed,
    MediaOperationStatus.Cancelled,
  ]);

  const draftStore = requireSystemConfigDraft();
  const isLocked = $derived(featureFlagsManager.value.configFile);
  const librarySettings = $derived(draftStore.draft.library);
  // Nightly folder scans use the overnight schedule; library.scan.cronExpression is retained for API compatibility only.
  const nightlyCheckActive = $derived(draftStore.baseline.library.scan.enabled);

  let activeLibraries = $state<LibraryResponseDto[] | null>(null);
  let hasFetchError = $state(false);
  let bannerAnnouncement = $state('');
  let isScanningAll = $state(false);

  let fetchGeneration = 0;

  async function refreshLibraries() {
    const token = ++fetchGeneration;
    try {
      const response = await getAllLibraries({});
      const liveItems = response.filter((item) => !item.deletedAt);
      if (token === fetchGeneration) {
        activeLibraries = liveItems;
        hasFetchError = false;
      }
    } catch {
      if (token === fetchGeneration) {
        hasFetchError = true;
      }
    }
  }

  onMount(() => {
    void refreshLibraries();
    return eventManager.on({
      LibrariesChange: () => {
        void refreshLibraries();
      },
    });
  });

  function formatRelativeTimestamp(isoString: string): string {
    return DateTime.fromISO(isoString, { locale: $locale }).toRelative() ?? '';
  }

  function hasScanFailure(entry: LibraryResponseDto): boolean {
    if (!entry.scan) {
      return false;
    }
    return FAILED_SCAN_STATES.has(entry.scan.status as MediaOperationStatus);
  }

  const failedLibraries = $derived((activeLibraries ?? []).filter((entry) => hasScanFailure(entry)));

  const latestScanTimestamp = $derived.by(() => {
    const timestamps = (activeLibraries ?? [])
      .map((entry) => entry.scan?.finishedAt)
      .filter((value): value is string => Boolean(value))
      .sort();
    return timestamps.at(-1);
  });

  const scanTotals = $derived.by(() => {
    let addedCount = 0;
    let removedCount = 0;
    for (const entry of activeLibraries ?? []) {
      addedCount += entry.scan?.added ?? 0;
      removedCount += entry.scan?.offlined ?? 0;
    }
    return { added: addedCount, removed: removedCount };
  });

  const recentScans = $derived(
    (activeLibraries ?? [])
      .filter((entry) => Boolean(entry.scan?.finishedAt))
      .sort((left, right) => (right.scan?.finishedAt ?? '').localeCompare(left.scan?.finishedAt ?? '')),
  );

  const heroTitle = $derived.by(() => {
    if (failedLibraries.length > 0) {
      return $t('frameleaf_checks_skipped_title', { values: { name: failedLibraries[0].name } });
    }
    return nightlyCheckActive ? $t('frameleaf_checks_nightly_title') : $t('frameleaf_checks_manual_title');
  });

  const heroBody = $derived.by(() => {
    const folderCount = activeLibraries?.length ?? 0;
    const summaryPart = latestScanTimestamp
      ? $t('frameleaf_checks_last', {
          values: {
            ago: formatRelativeTimestamp(latestScanTimestamp),
            count: folderCount,
            added: scanTotals.added,
            removed: scanTotals.removed,
          },
        })
      : $t('frameleaf_checks_never');
    const schedulePart = nightlyCheckActive ? $t('frameleaf_checks_next_tonight') : $t('frameleaf_checks_next_none');
    return `${summaryPart} ${schedulePart}`;
  });

  async function triggerFullScan() {
    isScanningAll = true;
    let queuedCount = 0;
    for (const entry of activeLibraries ?? []) {
      try {
        await scanLibrary({ id: entry.id });
        queuedCount += 1;
      } catch {
        // Individual folder errors surface on the folder item row.
      }
    }
    bannerAnnouncement = $t('frameleaf_checks_started', { values: { count: queuedCount } });
    isScanningAll = false;
    await refreshLibraries();
  }

  function describeExclusions(entry: LibraryResponseDto) {
    const includesDefaults = DEFAULT_EXCLUSION_PATTERNS.every((pattern) => entry.exclusionPatterns.includes(pattern));
    const extraPatternCount = entry.exclusionPatterns.filter(
      (pattern) => !DEFAULT_EXCLUSION_PATTERNS.includes(pattern),
    ).length;

    return {
      status: includesDefaults ? $t('frameleaf_checks_skip_recommended') : $t('frameleaf_checks_skip_own'),
      detail:
        extraPatternCount > 0
          ? $t('frameleaf_checks_skip_more', { values: { count: extraPatternCount } })
          : $t('frameleaf_checks_skip_nothing_more'),
    };
  }

  function computeScanDurationMs(entry: LibraryResponseDto): number | null {
    if (!entry.scan?.startedAt || !entry.scan.finishedAt) {
      return null;
    }
    return Date.parse(entry.scan.finishedAt) - Date.parse(entry.scan.startedAt);
  }

  function formatDurationNote(finishedAt: string, elapsedMs: number | null): string {
    const relativeTime = formatRelativeTimestamp(finishedAt);
    if (elapsedMs === null) {
      return relativeTime;
    }
    if (elapsedMs < 60_000) {
      const clampedSeconds = Math.min(59, Math.max(1, Math.round(elapsedMs / 1000)));
      return $t('frameleaf_checks_recent_took_seconds', {
        values: { ago: relativeTime, seconds: clampedSeconds },
      });
    }
    return $t('frameleaf_checks_recent_took', {
      values: { ago: relativeTime, minutes: Math.round(elapsedMs / 60_000) },
    });
  }

  function formatRecentDetail(entry: LibraryResponseDto): string {
    if (hasScanFailure(entry)) {
      return $t('frameleaf_checks_recent_skipped');
    }
    const scanInfo = entry.scan!;
    return checkFound({
      added: scanInfo.added,
      changed: scanInfo.updated,
      missing: scanInfo.offlined,
    })
      .map((segment) => $t(segment.key, { values: segment.values }))
      .join(' · ');
  }
</script>

<KitPage>
  <Said
    message={bannerAnnouncement}
    onDismiss={() => {
      bannerAnnouncement = '';
    }}
  />

  {#if hasFetchError}
    <InlineError
      title={$t('frameleaf_checks_load_failed_title')}
      message={$t('frameleaf_checks_load_failed_body')}
      onRetry={() => {
        void refreshLibraries();
      }}
    />
  {/if}

  {#if activeLibraries !== null}
    {#if activeLibraries.length === 0}
      <Hero
        label={$t('frameleaf_checks_label')}
        icon={mdiFolderPlusOutline}
        title={$t('frameleaf_checks_none_title')}
        body={$t('frameleaf_checks_none_body')}
      >
        {#snippet actions()}
          <Button variant="primary" onclick={() => goto(commandCenterUrl('libraries', undefined, { new: '1' }))}>
            <Icon icon={mdiPlus} size="16" aria-hidden />
            {$t('frameleaf_libraries_add')}
          </Button>
        {/snippet}
      </Hero>
    {:else}
      <Hero
        label={$t('frameleaf_checks_label')}
        tone={failedLibraries.length > 0 ? 'warn' : 'good'}
        icon={failedLibraries.length > 0 ? mdiFolderAlertOutline : mdiFolderSyncOutline}
        title={heroTitle}
        body={heroBody}
      >
        {#snippet actions()}
          <Button
            variant={failedLibraries.length > 0 ? 'primary' : 'default'}
            disabled={isScanningAll}
            onclick={triggerFullScan}
          >
            {$t('frameleaf_checks_now')}
          </Button>
        {/snippet}
      </Hero>
    {/if}
  {/if}

  {#if activeLibraries && activeLibraries.length > 0}
    <Section title={$t('frameleaf_checks_keeping')}>
      <Row
        label={$t('frameleaf_checks_nightly')}
        help={librarySettings.scan.enabled ? $t('frameleaf_checks_nightly_on') : $t('frameleaf_checks_nightly_off')}
      >
        <Switch
          label={$t('frameleaf_checks_nightly')}
          checked={librarySettings.scan.enabled}
          held={isLocked}
          onChange={(enabled) => {
            draftStore.draft.library.scan.enabled = enabled;
          }}
        />
      </Row>

      {#if librarySettings.scan.enabled}
        <Row label={$t('frameleaf_checks_overnight')} help={$t('frameleaf_checks_overnight_help')}>
          <Button onclick={() => goto(commandCenterUrl('processing', 'nightly-tasks'))}>
            {$t('frameleaf_libraries_checks_overnight_open')}
          </Button>
        </Row>
      {/if}

      <Row
        label={$t('frameleaf_checks_watch')}
        help={librarySettings.watch.enabled ? $t('frameleaf_checks_watch_on') : $t('frameleaf_checks_watch_off')}
      >
        <Switch
          label={$t('frameleaf_checks_watch')}
          checked={librarySettings.watch.enabled}
          held={isLocked}
          onChange={(enabled) => {
            draftStore.draft.library.watch.enabled = enabled;
          }}
        />
      </Row>

      <Notice title={$t('frameleaf_checks_not_backup')}>
        {$t('frameleaf_checks_not_backup_body')}
        {#snippet action()}
          <Button onclick={() => goto(commandCenterUrl('backups'))}>
            {$t('frameleaf_checks_open_backup')}
          </Button>
        {/snippet}
      </Notice>

      <SettingActions keys={['library']} disabled={isLocked} />
    </Section>

    <Section title={$t('frameleaf_checks_skips_title')} description={$t('frameleaf_checks_skips_description')}>
      <ItemList>
        {#each activeLibraries as folder (folder.id)}
          {@const exclusionSummary = describeExclusions(folder)}
          <Item
            icon={mdiFolderOutline}
            quiet
            name={folder.name}
            detail={exclusionSummary.detail}
            tone="good"
            status={exclusionSummary.status}
            note={folder.importPaths.join(' · ')}
          >
            {#snippet action()}
              <Button
                label={$t('frameleaf_checks_change_skips', { values: { name: folder.name } })}
                onclick={() =>
                  goto(commandCenterUrl('libraries', undefined, { selected: libraryKey(folder.id), edit: '1' }))}
              >
                {$t('frameleaf_checks_change')}
              </Button>
            {/snippet}
          </Item>
        {/each}
      </ItemList>
    </Section>

    <Section title={$t('frameleaf_checks_recent')}>
      {#if recentScans.length === 0}
        <p class="empty-note">{$t('frameleaf_checks_recent_none')}</p>
      {:else}
        <ItemList>
          {#each recentScans as folder (folder.id)}
            {@const scanResult = folder.scan!}
            {@const isSkipped = hasScanFailure(folder)}
            <Item
              icon={isSkipped ? mdiFolderAlertOutline : mdiFolderSyncOutline}
              quiet
              name={folder.name}
              detail={formatRecentDetail(folder)}
              tone={isSkipped ? 'warn' : 'good'}
              status={isSkipped
                ? $t('frameleaf_checks_recent_status_skipped')
                : $t('frameleaf_checks_recent_status_done')}
              note={formatDurationNote(scanResult.finishedAt!, computeScanDurationMs(folder))}
            />
          {/each}
        </ItemList>
      {/if}
    </Section>
  {/if}
</KitPage>

<style>
  .empty-note {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
</style>
