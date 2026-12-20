<script lang="ts">
  import { checkVersionNow, getVersionCheck, ReleaseChannel, VersionCheckFrequency } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAlertCircleOutline,
    mdiCheckDecagramOutline,
    mdiChevronRight,
    mdiCloudSearchOutline,
    mdiOpenInNew,
    mdiPackageVariantClosed,
    mdiRefresh,
    mdiShieldCheckOutline,
    mdiUpdate,
  } from '@mdi/js';
  import { DateTime } from 'luxon';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import Coverage, { type CoverageRow } from '$lib/components/frameleaf/settings/kit/Coverage.svelte';
  import Facts from '$lib/components/frameleaf/settings/kit/Facts.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Promises from '$lib/components/frameleaf/settings/kit/Promises.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import { askInstalledVersion, updateState } from '$lib/components/frameleaf/settings/server-settings/update-status';
  import SettingActions from '$lib/components/frameleaf/settings/SettingActions.svelte';
  import { installedReleaseChannel } from '$lib/frameleaf/release-channel';
  import { backupPageUrl, commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { requireSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { releaseNotesUrl } from '$lib/frameleaf/version-check';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { websocketStore } from '$lib/stores/websocket';
  import { semverToName } from '$lib/utils';

  const { serverVersion } = websocketStore;

  const draftStore = requireSystemConfigDraft();
  const isLocked = $derived(featureFlagsManager.value.configFile);
  const versionCheckDraft = $derived(draftStore.draft.newVersionCheck);

  let lastCheckedIso = $state<string | null>(null);
  let latestReleaseTag = $state<string | null>(null);
  let isCheckingNow = $state(false);
  let lastCheckErrored = $state(false);
  let manualCheckCompleted = $state(false);
  let fetchedInstalledVersion = $state<string | undefined>(undefined);

  onMount(() => {
    void getVersionCheck()
      .then((recorded) => {
        lastCheckedIso = recorded.checkedAt;
        latestReleaseTag = recorded.releaseVersion;
      })
      .catch(() => {
        // Installed version remains visible even when stored check metadata cannot be fetched.
      });

    void askInstalledVersion().then((resolved) => {
      fetchedInstalledVersion = resolved;
    });
  });

  function stripLeadingV(tag?: string | null): string {
    return (tag ?? '').replace(/^v/, '');
  }

  function formatNamedRelease(tag?: string | null): string {
    return $t('frameleaf_server_updates_named', { values: { version: stripLeadingV(tag) } });
  }

  const currentVersionTag = $derived($serverVersion ? semverToName($serverVersion) : fetchedInstalledVersion);

  const statusKind = $derived(
    updateState({
      looking: draftStore.baseline.newVersionCheck.enabled,
      installed: currentVersionTag,
      newest: latestReleaseTag,
      checkedAt: lastCheckedIso,
      failed: lastCheckErrored,
      justChecked: manualCheckCompleted,
    }),
  );

  const relativeCheckedAt = $derived(
    lastCheckedIso ? (DateTime.fromISO(lastCheckedIso).toRelative({ locale: $locale }) ?? '') : '',
  );

  const heroContent = $derived.by(() => {
    const interpolation = {
      installed: stripLeadingV(currentVersionTag),
      newest: stripLeadingV(latestReleaseTag),
      when: relativeCheckedAt,
    };

    if (statusKind === 'available') {
      return {
        tone: 'warn' as const,
        icon: mdiUpdate,
        title: $t('frameleaf_server_updates_available', { values: interpolation }),
        body: $t('frameleaf_server_updates_available_body', { values: interpolation }),
      };
    }

    if (statusKind === 'current') {
      return {
        tone: 'good' as const,
        icon: mdiCheckDecagramOutline,
        title: $t('frameleaf_server_updates_current', { values: interpolation }),
        body: $t('frameleaf_server_updates_current_body', { values: interpolation }),
      };
    }

    if (statusKind === 'failed') {
      return {
        tone: 'warn' as const,
        icon: mdiAlertCircleOutline,
        title: $t('frameleaf_server_updates_failed'),
        body: $t('frameleaf_server_updates_failed_body'),
      };
    }

    return {
      tone: 'quiet' as const,
      icon: mdiUpdate,
      title: currentVersionTag
        ? $t('frameleaf_server_updates_running', { values: interpolation })
        : $t('frameleaf_server_updates_running_unknown'),
      body:
        statusKind === 'off' ? $t('frameleaf_server_updates_off_body') : $t('frameleaf_server_updates_waiting_body'),
    };
  });

  const installedChannel = $derived(installedReleaseChannel($serverVersion));

  const installedChannelLabel = $derived.by(() => {
    if (installedChannel === ReleaseChannel.ReleaseCandidate) {
      return $t('frameleaf_server_updates_build_early');
    }
    if (installedChannel === ReleaseChannel.Stable) {
      return $t('frameleaf_server_updates_build_stable');
    }
    return $t('unknown');
  });

  const summaryRows = $derived.by<CoverageRow[]>(() => {
    const installedEntry: CoverageRow = {
      icon: mdiPackageVariantClosed,
      name: $t('frameleaf_server_updates_fact_installed'),
      detail: installedChannelLabel,
      tone: currentVersionTag ? 'good' : 'off',
      value: currentVersionTag ? formatNamedRelease(currentVersionTag) : $t('unknown'),
    };

    if (latestReleaseTag) {
      return [
        installedEntry,
        {
          icon: mdiCloudSearchOutline,
          name: $t('frameleaf_server_updates_fact_newest'),
          detail: relativeCheckedAt
            ? $t('frameleaf_server_updates_fact_checked', { values: { when: relativeCheckedAt } })
            : undefined,
          tone: statusKind === 'available' ? 'warn' : 'good',
          value: formatNamedRelease(latestReleaseTag),
          note: statusKind === 'available' ? undefined : $t('frameleaf_server_updates_you_have_it'),
        },
      ];
    }

    return [
      installedEntry,
      {
        icon: mdiCloudSearchOutline,
        name: $t('frameleaf_server_updates_fact_newest'),
        detail:
          statusKind === 'failed'
            ? $t('frameleaf_server_updates_failed')
            : $t('frameleaf_server_updates_never_checked'),
        tone: 'off',
        value: $t('frameleaf_server_updates_not_known'),
        note: $t('frameleaf_server_updates_press_check'),
      },
    ];
  });

  const scheduleSelection = $derived(versionCheckDraft.enabled ? versionCheckDraft.frequency : 'never');

  const scheduleHelpText = $derived.by(() => {
    if (scheduleSelection === 'never') {
      return $t('frameleaf_server_updates_look_never_help');
    }
    if (scheduleSelection === VersionCheckFrequency.Weekly) {
      return $t('frameleaf_server_updates_look_weekly_help');
    }
    return $t('frameleaf_server_updates_look_daily_help');
  });

  const scheduleOptions = $derived([
    { value: 'never', label: $t('frameleaf_server_updates_look_never') },
    { value: VersionCheckFrequency.Daily, label: $t('frameleaf_server_updates_look_daily') },
    { value: VersionCheckFrequency.Weekly, label: $t('frameleaf_server_updates_look_weekly') },
  ]);

  const earlyChannelOptions = $derived([
    { value: ReleaseChannel.Stable, label: $t('frameleaf_server_updates_early_off') },
    { value: ReleaseChannel.ReleaseCandidate, label: $t('frameleaf_kit_on') },
  ]);

  const guaranteeRows = $derived([
    {
      icon: mdiShieldCheckOutline,
      text: $t('frameleaf_server_updates_promise_source'),
      detail: $t('frameleaf_server_updates_promise_source_detail'),
    },
    {
      icon: mdiPackageVariantClosed,
      text:
        installedChannel === ReleaseChannel.ReleaseCandidate
          ? $t('frameleaf_server_updates_promise_build_is_early')
          : $t('frameleaf_server_updates_promise_build_is_stable'),
      detail:
        versionCheckDraft.channel === ReleaseChannel.ReleaseCandidate
          ? $t('frameleaf_server_updates_promise_build_early')
          : $t('frameleaf_server_updates_promise_build_detail'),
    },
  ]);

  function applyScheduleSelection(choice: string) {
    if (choice === 'never') {
      draftStore.draft.newVersionCheck.enabled = false;
      return;
    }
    draftStore.draft.newVersionCheck.enabled = true;
    draftStore.draft.newVersionCheck.frequency = choice as VersionCheckFrequency;
  }

  async function runVersionCheck() {
    isCheckingNow = true;
    lastCheckErrored = false;
    try {
      const response = await checkVersionNow();
      lastCheckedIso = response.checkedAt;
      latestReleaseTag = semverToName(response.releaseVersion);
      manualCheckCompleted = true;
    } catch {
      lastCheckErrored = true;
    } finally {
      isCheckingNow = false;
    }
  }
</script>

<KitPage>
  <Hero
    tone={heroContent.tone}
    icon={heroContent.icon}
    title={heroContent.title}
    body={heroContent.body}
    label={$t('frameleaf_server_updates_label')}
  >
    {#snippet actions()}
      {#if statusKind === 'available' && latestReleaseTag}
        <a
          class="fl-control link-btn primary"
          href={releaseNotesUrl(latestReleaseTag)}
          target="_blank"
          rel="noopener noreferrer"
        >
          <Icon icon={mdiOpenInNew} size="16" aria-hidden />
          {$t('frameleaf_server_updates_whats_new')}
        </a>
      {/if}
      <Button
        variant={statusKind === 'available' ? 'default' : 'primary'}
        disabled={isCheckingNow}
        onclick={runVersionCheck}
      >
        <Icon icon={mdiRefresh} size="16" aria-hidden />
        {isCheckingNow ? $t('frameleaf_server_updates_checking') : $t('frameleaf_server_updates_check')}
      </Button>
    {/snippet}

    <Coverage rows={summaryRows} />
  </Hero>

  {#if statusKind === 'available' && latestReleaseTag}
    <Section title={formatNamedRelease(latestReleaseTag)} description={$t('frameleaf_server_updates_new_description')}>
      <Row
        label={$t('frameleaf_server_updates_notes')}
        help={$t('frameleaf_server_updates_notes_body', { values: { newest: stripLeadingV(latestReleaseTag) } })}
      >
        <a
          class="fl-control link-btn"
          href={releaseNotesUrl(latestReleaseTag)}
          target="_blank"
          rel="noopener noreferrer"
        >
          <Icon icon={mdiOpenInNew} size="16" aria-hidden />
          {$t('frameleaf_server_updates_whats_new')}
        </a>
      </Row>

      <Row label={$t('frameleaf_server_updates_before')} help={$t('frameleaf_server_updates_before_help')}>
        <a class="fl-control link-btn" href={backupPageUrl()}>
          {$t('frameleaf_server_updates_open_backup')}
          <Icon icon={mdiChevronRight} size="16" aria-hidden />
        </a>
      </Row>
    </Section>
  {/if}

  <Section title={$t('frameleaf_after_update_last')}>
    <Row label={$t('frameleaf_after_update_title')} help={$t('frameleaf_after_update_last_body')}>
      <a class="link-btn" href={commandCenterUrl('server', 'after-update')}>
        {$t('frameleaf_after_update_last_see')}
      </a>
    </Row>
  </Section>

  <Section
    title={$t('frameleaf_server_updates_looking')}
    description={$t('frameleaf_server_updates_looking_description')}
  >
    <Row label={$t('frameleaf_server_updates_look')} help={scheduleHelpText}>
      <SegmentedControl
        label={$t('frameleaf_server_updates_look')}
        options={scheduleOptions}
        value={scheduleSelection}
        disabled={isLocked}
        onChange={applyScheduleSelection}
      />
    </Row>

    <Row label={$t('frameleaf_server_updates_hear')} help={$t('frameleaf_server_updates_hear_help')}>
      <a class="link-btn" href={commandCenterUrl('notifications', 'signals')}>
        {$t('frameleaf_settings_area_notifications')}
        <Icon icon={mdiChevronRight} size="16" aria-hidden />
      </a>
    </Row>

    <Promises rows={guaranteeRows} />

    <Advanced>
      <Row label={$t('frameleaf_server_updates_early')} help={$t('frameleaf_server_updates_early_help')}>
        <SegmentedControl
          label={$t('frameleaf_server_updates_early')}
          options={earlyChannelOptions}
          value={versionCheckDraft.channel}
          disabled={isLocked}
          onChange={(channel) => {
            draftStore.draft.newVersionCheck.channel = channel as ReleaseChannel;
          }}
        />
      </Row>

      <Facts
        rows={[
          {
            label: $t('frameleaf_server_updates_fact_installed'),
            value: stripLeadingV(currentVersionTag) || $t('unknown'),
            detail: installedChannelLabel,
          },
        ]}
      />
    </Advanced>
  </Section>

  <Section
    title={$t('frameleaf_server_updates_problem')}
    description={$t('frameleaf_server_updates_problem_description')}
  >
    {#snippet action()}
      <a class="fl-control link-btn" href={commandCenterUrl('server', 'logging')}>
        {$t('frameleaf_server_updates_troubleshooting')}
        <Icon icon={mdiChevronRight} size="16" aria-hidden />
      </a>
    {/snippet}
  </Section>

  <SettingActions keys={['newVersionCheck']} disabled={isLocked} />
</KitPage>

<style>
  a.link-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: var(--fl-space-1);
    text-decoration: none;
    white-space: nowrap;
  }

  a.link-btn:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
</style>
